// Offline only. Never export tool content, session identifiers, paths or call arguments.
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deepseekPrice } from '../lib/prompt-cache/deepseek-pricing.js'
import { tokens } from '../lib/prompt-cache/ledger.js'
import { webTokens } from '../lib/prompt-cache/web-pages.js'
import { parts } from './cache-input-backtest.mjs'

const hour = 3600000
const sum = (rows, f) => rows.reduce((n, x) => n + f(x), 0)
const money = n => Math.abs(n) < 0.005 ? '0.00' : n.toFixed(2)
const pct = (a, b) => b ? +(100 * a / b).toFixed(2) : null
const families = ['bash', 'read', 'web_fetch', 'web_search', 'web_read', 'job_output', 'tool_search', 'read_image', 'other']
const family = name => families.includes(name) ? name : 'other'
const empty = () => ({ input: 0, reads: 0, cost: 0, results: 0, eligibleText: 0 })
const initial = () => ({ logs: 0, sources: 0, messages: 0, unpriced: 0, missing: 0, requests: 0,
  input: 0, reads: 0, inputCost: 0, outputCost: 0, tools: Object.fromEntries(families.map(k => [k, empty()])) })

// Apportion reported tokens over the unanchored DSH surface, conserving the exact input total.
export function locate(nodes, input, names) {
  const size = sum(nodes, n => n.size)
  if (!size || !input) throw Error('Empty measured input')
  let units = 0, end = 0
  const tools = []
  for (const n of nodes) {
    const start = end
    units += n.size
    end = Math.round(units * input / size)
    if (n.group === 'results') tools.push({ seq: n.seq, text: n.text, family: family(names.get(n.seq)),
      start, length: end - start })
  }
  return tools
}

function trace(events, meter, book) {
  const calls = [], previews = new Map(), names = new Map(), bySeq = new Map(), seen = new Set()
  const session = { eventAt(seq) {
    const e = events[seq + 1]
    return e.type === 'assistant/message' ? { ...e, data: { ...e.data, usage: undefined } } : e
  } }
  let step, completed, previous, epoch = 0, scheduled = false, first = false
  book.logs++
  for (const { type, data, time, seq } of events.slice(1)) {
    if (type === 'model/selection' || type === 'compaction/summary') { epoch++; previous = completed = null }
    if (type === 'turn/end') completed = data.reason?.kind === 'completed' && previous?.kind === 'stop' ? time : null
    if (type === 'turn/start') { step = undefined; first = true; scheduled = false }
    if (type === 'user/message') scheduled ||= data.source?.kind === 'schedule'
    if (type === 'step/start') step = time
    if (type === 'tool/result') bySeq.set(seq, names.get(data.message.toolCallId))
    if (type !== 'assistant/message') continue
    book.messages++
    const { provider, model } = data.message.source
    const kind = data.stream?.at(-1)?.chunk?.reason?.kind
    const u = tokens(data.usage)
    const rate = Number.isFinite(step) && deepseekPrice(provider, model, step)
    if (rate && u?.cacheReadTokens != null && ['stop', 'tool-calls', 'max-tokens'].includes(kind)) {
      if (rate.input !== rate.write || rate.fee) throw Error('Unsupported tariff')
      if (previous && previous.model !== model) { epoch++; completed = null }
      const reads = u.cacheReadTokens, input = u.inputTokens + reads + (u.cacheWriteTokens ?? 0)
      session.seq = seq
      const tools = locate(parts(meter.measure(session), session.eventAt, names), input, bySeq)
      for (const t of tools) {
        if (t.family === 'web_fetch' && t.text) {
          if (!previews.has(t.seq)) {
            const raw = session.eventAt(t.seq).data.message.content.map(p => p.text).join('')
            previews.set(t.seq, raw.startsWith('WebPage preview ') ? 1 : Math.min(1, 4096 / webTokens(raw)))
          }
          t.preview = previews.get(t.seq)
        }
        const b = book.tools[t.family], hit = Math.min(t.length, Math.max(0, reads - t.start))
        b.input += t.length
        b.reads += hit
        b.cost += (hit * rate.read + (t.length - hit) * rate.input) / 1e6
        if (t.text) b.eligibleText += t.length
        if (!seen.has(t.seq)) { seen.add(t.seq); b.results++ }
      }
      book.requests++
      book.input += input
      book.reads += reads
      book.inputCost += (reads * rate.read + (input - reads) * rate.input) / 1e6
      book.outputCost += u.outputTokens * rate.output / 1e6
      previous = { input, reads, rate, tools, epoch, scheduled, model, kind, time: step,
        gap: first && completed ? (step - completed) / hour : 0 }
      calls.push(previous)
    } else {
      if (!rate) book.unpriced++
      else book.missing++
      epoch++
      previous = null
    }
    completed = null
    first = false
    for (const c of data.message.content) if (c.type === 'tool-call') names.set(c.id, c.name)
  }
  if (calls.length) book.sources++
  return calls
}

// Counterfactual baseline with 4096-token previews from the very first inclusion.
export function previewCalls(calls) {
  return calls.map(call => {
    let removed = 0, cached = 0
    const tools = call.tools.map(t => {
      const length = Math.round(t.length * (t.preview ?? 1))
      const start = t.start - removed
      removed += t.length - length
      cached += Math.max(0, Math.min(call.reads, t.start + t.length) - t.start - length)
      return { ...t, start, length }
    })
    return { ...call, input: call.input - removed, reads: call.reads - cached, tools }
  })
}

// The retained stub replaces the beginning of each result. Lost hits on *retained*
// bytes after the first edit are a one-time premium, never charged on removed bytes.
export function priceEdit(call, cuts, marker, reads = call.reads) {
  let removed = 0, cached = 0, cachedAfter = 0
  for (const t of call.tools) {
    const ratio = cuts.get(t.seq)
    if (!ratio) continue
    const cut = Math.floor(t.length * ratio)
    const start = t.start + t.length - cut
    const hits = Math.max(0, Math.min(t.start + t.length, reads) - start)
    removed += cut
    cached += hits
    cachedAfter += Math.max(0, Math.min(t.start + t.length, reads) - Math.max(start, marker))
  }
  const rebuild = Math.max(0, reads - marker - cachedAfter)
  const { input, read } = call.rate
  return { removed, cached, rebuild, gross: (cached * read + (removed - cached) * input) / 1e6,
    premium: rebuild * (input - read) / 1e6 }
}

const blank = () => ({ returns: 0, low: 0, edits: 0, lowEdits: 0, results: 0, affected: 0, removed: 0, cached: 0,
  rebuild: 0, gross: 0, premium: 0, reread: 0, carry: 0, firstNet: 0, coldDelta: 0, hotDelta: 0, immediateLoss: 0 })

// Freeze eligibility before the return. Only "oracle" may use that request's
// reported cache reads to decide whether to edit its own input.
export function replay(calls, { delay = 1, policy = 'idle', minimum = 1024, keep = 2,
  family = 'all', stub = 128, scheduled, low = 0.1, predict, audit } = {}) {
  const b = blank(), cuts = new Map()
  let pending = [], prev, history = []
  for (const call of calls) {
    if (!prev || prev.epoch !== call.epoch) { cuts.clear(); pending = []; history = []; prev = call; continue }
    const selected = pending
    pending = []
    let prediction, decision
    const poor = call.reads <= low * prev.input
    if (call.gap >= delay && (scheduled == null || scheduled === call.scheduled)) {
      b.returns++
      if (poor) b.low++
      const old = prev.tools.slice(0, Math.max(0, prev.tools.length - keep)).filter(t =>
        t.text && t.length >= minimum && t.length > stub && !cuts.has(t.seq) &&
        (family === 'all' || t.family === family || (family === 'web' && ['web_fetch', 'web_search'].includes(t.family))))
      // A forecaster sees only the previous request and completed observations.
      // Never pass this call's usage, calibrated lengths, or reaction to a change.
      if (predict && old.length) {
        const removed = t => Math.floor(t.length * (cuts.get(t.seq) ?? 0))
        prediction = predict({ history: history.slice(), gap: call.gap, rate: call.rate, candidates: old,
          input: prev.input - sum(prev.tools, removed),
          suffix: prev.input - old[0].start - sum(prev.tools.filter(t => t.start >= old[0].start), removed) })
      }
      if (old.length) history.push(poor)
      if (policy === 'idle' || (policy === 'oracle' && poor) || prediction === true) selected.push(...old)
      if ((policy === 'after' || (policy === 'hybrid' && !prediction)) && poor) pending = old
      if (audit && old.length) {
        decision = { time: call.time, gap: call.gap, poor, prediction, candidates: old.length }
        audit(decision)
      }
    }
    const fresh = new Map(selected.map(t => [t.seq, t]))
    // Restored results can remain in later prompts until they leave the original surface.
    if (cuts.size) b.carry += priceEdit(call, cuts, Infinity).gross
    let marker = Infinity, restored = 0, count = 0
    for (const t of call.tools) {
      const old = fresh.get(t.seq)
      if (!old || cuts.has(t.seq) || !t.length) continue
      cuts.set(t.seq, 1 - stub / old.length)
      marker = Math.min(marker, t.start)
      restored += old.length
      count++
    }
    prev = call
    if (!cuts.size) continue
    const result = priceEdit(call, cuts, marker)
    if (result.removed) b.affected++
    for (const key of ['removed', 'cached', 'rebuild', 'gross', 'premium']) b[key] += result[key]
    if (!count) continue
    if (decision && prediction) decision.premium = result.premium
    b.edits++
    if (poor) b.lowEdits++
    b.results += count
    const net = result.gross - result.premium
    b.firstNet += net
    if (net < 0) b.immediateLoss++
    // Stress only the edit request, with the same history and subsequent calls.
    b.coldDelta += result.removed * call.rate.input / 1e6 - net
    const hot = priceEdit(call, cuts, marker, call.input)
    b.hotDelta += hot.gross - hot.premium - net
    // One independent tool round trip per restored result. Replay the shortened
    // prefix at the read rate, result and call markup cold, charge extra output.
    const rate = call.rate
    b.reread += (count * ((call.input - result.removed) * rate.read + 128 * rate.output + 128 * rate.input)
      + restored * rate.input) / 1e6
  }
  return b
}

export function summarize(sessions, config) {
  const rows = sessions.map(calls => replay(calls, config))
  const t = blank()
  for (const k in t) t[k] = sum(rows, r => r[k])
  const net = t.gross - t.premium
  const values = rows.filter(r => r.edits).map(r => r.gross - r.premium - 0.1 * (r.reread + r.carry))
  const restore = t.reread + t.carry
  return { ...t, carry: money(t.carry), gross: money(t.gross), premium: money(t.premium), firstNet: money(t.firstNet),
    coldDelta: undefined, hotDelta: undefined, reread: money(t.reread), net: money(net),
    at5: money(net - 0.05 * restore), at10: money(net - 0.1 * restore), at25: money(net - 0.25 * restore),
    cold10: money(net + t.coldDelta - 0.1 * restore), hot10: money(net + t.hotDelta - 0.1 * restore),
    breakEvenPct: pct(net, restore), sessions: values.length, wins10: values.filter(v => v > 0).length,
    withoutBest10: money(net - 0.1 * restore - Math.max(0, ...values)) }
}

function report(book) {
  const tools = Object.fromEntries(Object.entries(book.tools).map(([k, v]) => [k,
    { ...v, hitPct: pct(v.reads, v.input), cost: money(v.cost) }]))
  return { ...book, tools, toolInput: sum(Object.values(tools), t => t.input),
    toolCost: money(sum(Object.values(book.tools), t => t.cost)),
    inputCost: money(book.inputCost), outputCost: money(book.outputCost) }
}

export async function loadHistory(root) {
  const files = readdirSync(root, { recursive: true }).filter(f => f.endsWith('.jsonl.zstd')).sort()
  const file = resolve(process.env.DSH_ROOT ?? '../deepseek-harness', 'packages/llm/token-meter/lib/index.js')
  const { TokenMeter } = await import(file)
  const { Context } = await import(createRequire(file).resolve('@deepseek-ai/cordis'))
  const ctx = new Context(), meter = new TokenMeter(ctx)
  const books = { root: initial(), child: initial() }, sessions = []
  try {
    for (const f of files) {
      const raw = execFileSync('zstd', ['-dc', '--', join(root, f)], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'] })
      const events = raw.trimEnd().split('\n').map(line => JSON.parse(line))
      const h = events[0]
      if (h.type !== 'session') throw Error('Unknown log format')
      sessions.push(trace(events, meter, h.origin || h.delegationDepth || h.isSeeded ? books.child : books.root))
    }
  } finally { await ctx.fiber.dispose() }
  const combined = initial()
  for (const book of Object.values(books)) {
    for (const k in combined) if (k !== 'tools') combined[k] += book[k]
    for (const k of families) for (const field in combined.tools[k]) combined.tools[k][field] += book.tools[k][field]
  }
  return { sessions, files: files.length, combined: report(combined), root: report(books.root), child: report(books.child) }
}

export async function backtest(root) {
  const { sessions, ...coverage } = await loadHistory(root)
  const preview = sessions.map(previewCalls)
  const scenarios = data => ({
    all: summarize(data, {}), after: summarize(data, { policy: 'after' }),
    scheduled: summarize(data, { scheduled: true }), manual: summarize(data, { scheduled: false }),
    scheduledWeb: summarize(data, { scheduled: true, family: 'web' }),
    scheduledWebAfter: summarize(data, { scheduled: true, family: 'web', policy: 'after' }),
    noScheduleSessions: summarize(data.filter(calls => !calls.some(c => c.scheduled)), {}),
  })
  const byType = Object.fromEntries(families.map(family => [family, summarize(sessions, { family })]))
  const grid = {}
  for (const policy of ['idle', 'after', 'oracle']) {
    grid[policy] = {}
    for (const delay of [1/6, 0.5, 1, 3, 6, 12, 24, 48, 72]) {
      grid[policy][Math.round(delay * 60)] = summarize(sessions, { policy, delay })
    }
  }
  const sensitivity = {}
  for (const minimum of [512, 1024, 2048, 4096, 8192]) for (const keep of [0, 2, 5, 10]) {
    sensitivity[minimum + '/' + keep] = summarize(sessions, { minimum, keep })
  }
  const times = sessions.flat().map(c => c.time)
  const afterByType = Object.fromEntries(families.map(family => [family, summarize(sessions, { family, policy: 'after' })]))
  return { ...coverage, from: new Date(Math.min(...times)), to: new Date(Math.max(...times)),
    scopes: scenarios(sessions), preview: scenarios(preview), afterByType, byType, grid, sensitivity }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await backtest(process.argv[2] ?? join(homedir(), '.dsh/sessions')), null, 2))
}
