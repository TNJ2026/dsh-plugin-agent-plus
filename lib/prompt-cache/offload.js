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
const arms = ['after', 'idle', 'value']
const byArm = make => Object.fromEntries(arms.map(k => [k, make(k)]))
const counters = z.object({
  ...Object.fromEntries(fields.map(k => [k, count])),
  ...Object.fromEntries(costs.map(k => [k, z.number().nonnegative()])),
})
const metrics = counters.extend({
  tp: count, fp: count, tn: count, fn: count,
  falsePremium: z.number().nonnegative(), falseLoss: z.number().nonnegative(),
  missedGain: z.number().nonnegative(),
})
const position = z.object({ pending: z.array(cut), active: z.array(cut) })
const freshPosition = () => ({ pending: [], active: [] })
const row = counters.extend({
  key: z.string().regex(/^[a-f0-9]{32}$/), turn: count, time: count, scheduled: z.boolean(),
  gapMs: count, previousInput: count, reads: count, candidates: count, candidateTokens: count,
  parallel: z.object(byArm(() => metrics)).optional(),
  prepared: count.optional(), eligible: count.optional(),
})
const checkpoint = z.object({ key: row.shape.key, last: count, time: count,
  parallel: z.object(byArm(() => position)).optional(),
  labels: z.array(z.boolean()).optional(),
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
  let turn, previous, end, step, stepSeq, header, scheduled = false, boundary = false
  for (let i = seq - 1; i >= 0; i--) {
    const e = session.eventAt(i)
    if (e.type === 'request/header') header ??= e.data.header
    if (e.type === 'step/start' && stepSeq == null) { step = e.time; stepSeq = i }
    if (turn == null && e.type === 'user/message' && e.data.source?.kind === 'schedule') scheduled = true
    if (e.type === 'turn/start') turn ??= i
    if (!previous && (e.type === 'model/selection' || e.type === 'compaction/summary')) boundary = true
    if (!previous && e.type === 'turn/end') end ??= e.data.reason?.kind === 'completed' ? e.time : 0
    if (e.type === 'assistant/message') previous ??= e
    if (turn != null && !tracking && !scheduled) return { scheduled }
    if (turn != null && previous && header) break
  }
  return { turn, scheduled, step, stepSeq, header, previous: boundary ? undefined : previous, end }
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

// Use only the preceding measured surface. Freeze all arms on the schedule
// message, before the provider request, never on its assistant response.
function forecast(tools, prior, state, rate) {
  const candidates = tools.slice(0, -2).filter(t => t.name && t.length >= 1024)
  const labels = state?.labels ?? []
  return byArm(name => {
    const position = state?.parallel?.[name] ?? freshPosition()
    const used = new Map([...position.active, ...position.pending].map(t => [t.seq, t.length]))
    const fresh = candidates.filter(t => !used.has(t.seq))
    const cuts = fresh.map(({ seq, name, length }) => ({ seq, name, length }))
    if (name !== 'value') return { cuts, predict: name === 'idle' }
    if (!fresh.length || labels.length < 2) return { cuts, predict: false }
    const p = (1 + labels.filter(Boolean).length) / (2 + labels.length)
    const marker = fresh[0].start
    let input = prior.input, suffix = input - marker
    for (const t of tools) {
      if (!used.has(t.seq)) continue
      const removed = Math.floor(t.length * (1 - 128 / used.get(t.seq)))
      input -= removed
      if (t.start >= marker) suffix -= removed
    }
    const size = fresh.reduce((n, t) => n + t.length - 128, 0)
    const warm = size * rate.read - Math.max(0, suffix - size) * (rate.input - rate.read)
    const restore = cuts.length * (Math.max(0, input - size) * rate.read + 128 * rate.output + 256 * rate.input)
      + size * rate.input
    return { cuts, predict: p * size * rate.input + (1 - p) * warm > 0.1 * restore }
  })
}

const active = state => state?.active.length || state?.pending.length ||
  arms.some(k => state?.parallel?.[k].active.length || state?.parallel?.[k].pending.length)

// Delta for just this request relative to retaining this batch. Existing
// simulated cuts and any pending earlier action are shared by both paths.
function score(sample, state, plan, tools, u, rate, low) {
  sample.parallel ??= byArm(() => ({ ...empty(), tp: 0, fp: 0, tn: 0, fn: 0,
    falsePremium: 0, falseLoss: 0, missedGain: 0 }))
  state.parallel ??= byArm(freshPosition)
  const eligible = plan && arms.some(k => plan[k].cuts.length)
  if (eligible) {
    sample.eligible = (sample.eligible ?? 0) + 1
    state.labels = [...(state.labels ?? []), low].slice(-100)
  }
  for (const name of arms) {
    const stats = sample.parallel[name], pos = state.parallel[name]
    const { cuts, predict } = plan?.[name] ?? { cuts: [], predict: false }
    stats.requests++
    if (cuts.length && name !== 'after') {
      stats[predict ? (low ? 'tp' : 'fp') : (low ? 'fn' : 'tn')]++
      if (predict !== low) {
        const hold = empty(), edit = empty()
        charge(hold, { ...pos }, tools, u, rate)
        charge(edit, { ...pos, pending: [...pos.pending, ...cuts] }, tools, u, rate)
        const premium = edit.premium - hold.premium
        const gain = edit.gross - hold.gross - premium - 0.1 * (edit.restore - hold.restore)
        if (predict) {
          stats.falsePremium += Math.max(0, premium)
          stats.falseLoss += Math.max(0, -gain)
        } else stats.missedGain += Math.max(0, gain)
      }
    }
    if (predict) pos.pending.push(...cuts)
    charge(stats, pos, tools, u, rate)
    if (name === 'after' && low) pos.pending = cuts.filter(c => !pos.active.some(t => t.seq === c.seq))
  }
}

const money = n => Math.abs(n) < 0.005 ? '0.00' : n.toFixed(2)
function comparison(rows) {
  const paired = rows.filter(r => r.parallel)
  const total = key => paired.reduce((n, r) => n + (r[key] ?? 0), 0)
  return { prepared: total('prepared'), eligible: total('eligible'),
    sessions: new Set(paired.filter(r => r.eligible).map(r => r.key)).size,
    ...byArm(name => {
      const sum = key => paired.reduce((n, r) => n + r.parallel[name][key], 0)
      const tp = sum('tp'), tn = sum('tn'), fp = sum('fp'), fn = sum('fn')
      const n = tp + tn + fp + fn
      const net = sum('gross') - sum('premium')
      const at = p => money(net - p * (sum('restore') + sum('carry')))
      return { requests: sum('requests'), decisions: sum('decisions'), predictions: n, tp, tn, fp, fn,
        accuracyPct: n ? +(100 * (tp + tn) / n).toFixed(2) : null,
        rebuild: sum('rebuild'), premium: money(sum('premium')), gross: money(sum('gross')),
        falsePremium: money(sum('falsePremium')), falseLoss: money(sum('falseLoss')),
        missedGain: money(sum('missedGain')), net0: at(0), net10: at(0.1), net25: at(0.25) }
    }) }
}

function summary(rows) {
  const t = empty()
  for (const r of rows) for (const k in t) t[k] += r[k]
  const net = t.gross - t.premium
  const at = p => money(net - p * (t.restore + t.carry))
  return { ...t, ...Object.fromEntries(costs.map(k => [k, money(t[k])])),
    sessions: new Set(rows.map(r => r.key)).size, scheduledTurns: rows.filter(r => r.scheduled).length,
    net0: at(0), net10: at(0.1), net25: at(0.25) }
}

export function offloadObserver(dir, features) {
  const file = dir && join(dir, 'personal-context', 'prompt-offload-v1.json')
  const enabled = () => !!file && features?.enabled('promptCacheEnabled')
    && features.enabled('cacheHistory') !== false && features.enabled('cacheBySession') !== false
  let rows = [], states = new Map(), loaded = false, lastLoadAttempt = 0, errors = 0, skipped = 0, storageError = false
  function load() {
    // Retry a failed read after a minute; until then nothing is recorded, so a
    // damaged file is never overwritten with partial history.
    if (loaded || Date.now() - lastLoadAttempt < 60000) return
    lastLoadAttempt = Date.now()
    try {
      const data = schema.parse(JSON.parse(readFileSync(file, 'utf8')))
      rows = data.rows
      states = new Map(data.states.map(s => [s.key, s]))
    } catch (e) {
      if (e.code !== 'ENOENT') { storageError = true; return }
    }
    storageError = false
    loaded = true
  }
  function prune() {
    const cutoff = Date.now() - (features.option?.('historyDays') ?? 30) * 86400000
    rows = rows.filter(r => r.time >= cutoff).slice(-1000)
    const keys = new Set(rows.map(r => r.key))
    for (const key of states.keys()) if (!keys.has(key)) states.delete(key)
  }
  const plans = new WeakMap()
  function prepare(session, event, getMeter, state) {
    const h = history(session, event.seq + 1, true)
    if (!h.scheduled || h.turn == null || !Number.isFinite(h.step)) return
    const prev = h.previous
    let prediction
    if (h.end && h.step - h.end >= 3600000 && finish(prev) === 'stop') {
      const prior = usage(prev), source = prev.data.message.source
      const rate = deepseekPrice(source.provider, source.model, h.step)
      if (prior && rate) {
        const tools = surface(session, getMeter(), prev.seq, prior.input, h.header)
        prediction = forecast(tools, prior, state?.last === prev.seq ? state : undefined, rate)
      }
    }
    plans.set(session, { turn: h.turn, stepSeq: h.stepSeq, previous: prev?.seq, prediction })
  }
  function record(session, event, getMeter) {
    const schedule = event.type === 'user/message' && event.data?.source?.kind === 'schedule'
    if (!schedule && event.type !== 'assistant/message') return
    const plan = plans.get(session)
    plans.delete(session)
    if (!enabled() || !session.id || session.header?.origin || session.header?.delegationDepth) return
    load()
    if (!loaded) return
    const key = sessionKey(session.id), seq = event.seq
    let state = states.get(key)
    if (state && state.last >= seq) return
    if (schedule) {
      prune()
      return prepare(session, event, getMeter, states.get(key))
    }
    const h = history(session, seq, active(state))
    if (!h.scheduled && !active(state)) return
    const u = usage(event), source = event.data.message.source
    const rate = Number.isFinite(h.step) && deepseekPrice(source.provider, source.model, h.step)
    if (!u || !rate || h.turn == null) { skipped++; return }
    const prev = h.previous, prevSource = prev?.data.message.source
    const prior = prevSource?.provider === source.provider && prevSource.model === source.model && usage(prev)
    if (!prior || state?.last !== prev.seq) state = { key, active: [], pending: [] }
    if (!h.scheduled && !active(state)) return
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
    const prepared = plan && h.scheduled && plan.turn === h.turn && plan.stepSeq === h.stepSeq && plan.previous === prev?.seq
    if (prepared || state.parallel) {
      const low = !!prior && u.reads <= prior.input * 0.1
      const prediction = prepared && prior && gapMs >= 3600000 ? plan.prediction : undefined
      score(sample, state, prediction, tools, u, rate, low)
      if (prepared) sample.prepared = (sample.prepared ?? 0) + 1
    }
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
    flush() {},
    report() {
      const on = !!enabled()
      if (on) { load(); prune() }
      return { mode: on ? 'observe' : 'off', currency: 'CNY', storageError, errors, skipped,
        comparison: comparison(on ? rows : []), ...summary(on ? rows : []) }
    },
  }
}
