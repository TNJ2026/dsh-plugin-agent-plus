// Shadow accounting only. Never edit the session, request, or tool results.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { writeText } from '../text-files.js'
import { deepseekPrice } from './deepseek-pricing.js'
import { sessionKey, tokens } from './ledger.js'

const count = z.number().int().nonnegative()
const tool = z.enum(['web_fetch', 'web_search'])
const cut = z.object({ seq: count, name: tool, length: count.min(1024) })
const fields = ['requests', 'fetchResults', 'searchResults', 'fetchInput', 'searchInput', 'returns', 'low', 'decisions', 'fetch', 'search', 'affected', 'removed', 'cached', 'rebuild']
const costs = ['gross', 'premium', 'restore', 'carry']
const empty = () => Object.fromEntries([...fields, ...costs].map(k => [k, 0]))
const row = z.object({
  key: z.string().regex(/^[a-f0-9]{32}$/), turn: count, time: count, scheduled: z.boolean(),
  gapMs: count, previousInput: count, reads: count, candidates: count, candidateTokens: count,
  ...Object.fromEntries(fields.map(k => [k, count])),
  ...Object.fromEntries(costs.map(k => [k, z.number().nonnegative()])),
})
const checkpoint = z.object({ key: row.shape.key, last: count, time: count,
  pending: z.array(cut), active: z.array(cut) })
const schema = z.object({ rows: z.array(row), states: z.array(checkpoint) })
const supported = new Set(['stop', 'max-tokens', 'tool-calls'])
const finish = e => e?.data.stream?.at(-1)?.chunk?.reason?.kind

function usage(e) {
  const u = tokens(e?.data.usage)
  if (u?.cacheReadTokens == null || !supported.has(finish(e))) return
  const input = u.inputTokens + u.cacheReadTokens + (u.cacheWriteTokens ?? 0)
  if (input) return { input, reads: u.cacheReadTokens }
}

// A turn may have several injected user messages. A later message cannot
// erase the schedule source. Look past the turn for the last completed step.
function history(session, seq, tracking) {
  let turn, previous, end, step, header, scheduled = false, boundary = false
  for (let i = seq - 1; i >= 0; i--) {
    const e = session.eventAt(i)
    if (e.type === 'request/header') header ??= e.data.header
    if (e.type === 'step/start') step ??= e.time
    if (turn == null && e.type === 'user/message' && e.data.source?.kind === 'schedule') scheduled = true
    if (e.type === 'turn/start') turn ??= i
    if (!previous && (e.type === 'model/selection' || e.type === 'compaction/summary')) boundary = true
    if (!previous && e.type === 'turn/end') end ??= e.data.reason?.kind === 'completed' ? e.time : 0
    if (e.type === 'assistant/message') previous ??= e
    if (turn != null && !tracking && !scheduled) return { scheduled }
    if (turn != null && previous && header) break
  }
  return { turn, scheduled, step, header, previous: boundary ? undefined : previous, end }
}

// Use the host's visible surface, excluding the response that just arrived.
// Match DSH's tool declaration estimate and scale to the billed input.
function surface(session, meter, seq, input, header) {
  const nodes = meter.measure(session).nodes.filter(n => n.seq < seq)
  let units = header?.tools?.length ? Math.ceil(JSON.stringify(header.tools).length / 4) + 4 : 0
  const total = nodes.reduce((n, node) => n + node.tokens, units)
  if (!(total > 0)) throw Error('Missing input surface')
  const names = new Map(), results = []
  for (const n of nodes) {
    const start = Math.round(units * input / total)
    units += n.tokens
    const e = session.eventAt(n.seq), m = e.data.message
    if (e.type === 'assistant/message') {
      for (const c of m.content) if (c.type === 'tool-call') names.set(c.id, c.name)
    }
    if (e.type !== 'tool/result') continue
    const name = names.get(m.toolCallId)
    const ok = !m.isError && m.content.length && m.content.every(p => p.type === 'text')
    results.push({ seq: n.seq, start, length: Math.round(units * input / total) - start,
      name: ok && (name === 'web_fetch' || name === 'web_search') ? name : null })
  }
  return results
}

function charge(sample, state, tools, u, rate) {
  const pending = new Map(state.pending.map(t => [t.seq, t]))
  const active = new Map(state.active.map(t => [t.seq, t]))
  const kept = []
  let marker = Infinity, removed = 0, lost = 0, restored = 0, fresh = 0
  for (const t of tools) {
    const old = active.get(t.seq) ?? pending.get(t.seq)
    if (!old || old.name !== t.name || !t.length) continue
    kept.push(old)
    const size = Math.floor(t.length * (1 - 128 / old.length))
    const hits = Math.max(0, Math.min(t.start + t.length, u.reads) - (t.start + t.length - size))
    const gross = (hits * rate.read + (size - hits) * rate.input) / 1e6
    if (active.has(t.seq)) sample.carry += gross
    else {
      marker = Math.min(marker, t.start)
      sample[t.name === 'web_fetch' ? 'fetch' : 'search']++
      fresh++
      restored += old.length
    }
    if (t.start >= marker) lost += hits
    removed += size
    sample.cached += hits
    sample.gross += gross
  }
  state.active = kept
  state.pending = []
  sample.removed += removed
  if (removed) sample.affected++
  if (!fresh) return
  sample.decisions++
  const rebuild = Math.max(0, u.reads - marker - lost)
  sample.rebuild += rebuild
  sample.premium += rebuild * (rate.input - rate.read) / 1e6
  sample.restore += (fresh * ((u.input - removed) * rate.read + 128 * rate.output + 128 * rate.input)
    + restored * rate.input) / 1e6
}

function summary(rows) {
  const t = empty()
  for (const r of rows) for (const k in t) t[k] += r[k]
  const net = t.gross - t.premium
  const money = n => Math.abs(n) < 0.005 ? '0.00' : n.toFixed(2)
  const at = p => money(net - p * (t.restore + t.carry))
  return { ...t, ...Object.fromEntries(costs.map(k => [k, money(t[k])])),
    sessions: new Set(rows.map(r => r.key)).size, scheduledTurns: rows.filter(r => r.scheduled).length,
    net0: at(0), net10: at(0.1), net25: at(0.25) }
}

export function offloadObserver(dir, features) {
  const file = dir && join(dir, 'personal-context', 'prompt-offload-v1.json')
  const enabled = () => !!file && features?.enabled('promptCacheEnabled') && features.enabled('cacheObserve') !== false
    && features.enabled('cacheHistory') !== false && features.enabled('cacheBySession') !== false
  let rows = [], states = new Map(), loaded = false, errors = 0, skipped = 0, storageError = false
  function load() {
    if (loaded) return
    try {
      const data = schema.parse(JSON.parse(readFileSync(file, 'utf8')))
      rows = data.rows
      states = new Map(data.states.map(s => [s.key, s]))
    } catch (e) {
      if (e.code !== 'ENOENT') { storageError = true; return }
    }
    loaded = true
  }
  function prune() {
    const cutoff = Date.now() - (features.option?.('historyDays') ?? 30) * 86400000
    rows = rows.filter(r => r.time >= cutoff).slice(-1000)
    const keys = new Set(rows.map(r => r.key))
    for (const key of states.keys()) if (!keys.has(key)) states.delete(key)
  }
  function record(session, event, getMeter) {
    if (event.type !== 'assistant/message' || !enabled() || !session.id || session.header?.origin || session.header?.delegationDepth) return
    load()
    if (!loaded) return
    const key = sessionKey(session.id), seq = event.seq
    let state = states.get(key)
    if (state && state.last >= seq) return
    const h = history(session, seq, state?.active.length || state?.pending.length)
    if (!h.scheduled && !state?.active.length && !state?.pending.length) return
    const u = usage(event), source = event.data.message.source
    const rate = Number.isFinite(h.step) && deepseekPrice(source.provider, source.model, h.step)
    if (!u || !rate || h.turn == null) { skipped++; return }
    const prev = h.previous, prevSource = prev?.data.message.source
    const prior = prevSource?.provider === source.provider && prevSource.model === source.model && usage(prev)
    if (!prior || state?.last !== prev.seq) state = { key, active: [], pending: [] }
    if (!h.scheduled && !state.active.length && !state.pending.length) return
    const tools = surface(session, getMeter(), seq, u.input, h.header)
    const gapMs = prior && h.end && finish(prev) === 'stop' ? Math.max(0, h.step - h.end) : 0
    const sample = rows.findLast(r => r.key === key && r.turn === h.turn) ?? {
      ...empty(), key, turn: h.turn, time: event.time, scheduled: h.scheduled, gapMs,
      previousInput: prior?.input ?? 0, reads: u.reads, candidates: 0, candidateTokens: 0,
    }
    if (!sample.requests) rows.push(sample)
    sample.requests++
    for (const t of tools) {
      if (!t.name) continue
      const family = t.name === 'web_fetch' ? 'fetch' : 'search'
      sample[family + 'Input'] += t.length
      if (t.seq > (h.previous?.seq ?? h.turn) && t.seq > h.turn) sample[family + 'Results']++
    }
    sample.scheduled ||= h.scheduled
    charge(sample, state, tools, u, rate)
    if (h.scheduled && gapMs >= 3600000) {
      sample.returns++
      const used = new Set(state.active.map(t => t.seq))
      const candidates = tools.filter(t => t.seq < prev.seq).slice(0, -2)
        .filter(t => t.name && t.length >= 1024 && !used.has(t.seq))
        .map(({ name, seq, length }) => ({ name, seq, length }))
      sample.candidates += candidates.length
      sample.candidateTokens += candidates.reduce((n, t) => n + t.length, 0)
      if (u.reads <= prior.input * 0.1) {
        sample.low++
        state.pending = candidates
      }
    }
    states.set(key, { ...state, last: seq, time: event.time })
    prune()
    try {
      writeText(file, JSON.stringify({ rows, states: [...states.values()] }))
      storageError = false
    } catch { storageError = true }
  }
  return {
    observe(...args) { try { record(...args) } catch { errors++ } },
    report() {
      const on = !!enabled()
      if (on) { load(); prune() }
      return { mode: on ? 'observe' : 'off', currency: 'CNY', storageError, errors, skipped,
        ...summary(on ? rows : []) }
    },
  }
}
