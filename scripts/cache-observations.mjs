// Offline only. zstd -dc reads all concatenated frames in an append-only DSH log.
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { deepseekPrice } from '../lib/prompt-cache/deepseek-pricing.js'
import { cost } from '../lib/prompt-cache/economics.js'
import { admit } from './cache-policy/renewal.js'
import { tokens } from '../lib/prompt-cache/ledger.js'

const root = process.argv[2] ?? join(homedir(), '.dsh/sessions')
const now = Date.now()
const logs = readdirSync(root, { recursive: true }).filter(name => name.endsWith('.jsonl.zstd'))
const calls = [], windows = []
let errors = 0, roots = 0, sources = 0
const total = u => u.inputTokens + u.cacheReadTokens + (u.cacheWriteTokens ?? 0)
const price = (model, time) => deepseekPrice('deepseek-official', model, time)
for (const file of logs) {
  let events
  try {
    events = execFileSync('zstd', ['-dc', '--', join(root, file)], {
      maxBuffer: 128 * 1024 * 1024, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trimEnd().split('\n').map(s => JSON.parse(s))
  } catch { errors++; continue }
  const header = events[0]
  if (header.type !== 'session' || header.origin || header.delegationDepth || header.isSeeded) continue
  roots++
  let idle, last, start, first, seen = false
  for (const { type, time, data } of events) {
    if (type === 'turn/start') {
      if (idle) idle.end = time
      first = true
      last = undefined
    }
    if (type === 'step/start') start = time
    if (type === 'turn/end') {
      idle = undefined
      if (data.reason.kind === 'completed' && last?.stop) {
        idle = { last, time, end: now }
        windows.push(idle)
      }
    }
    if (['model/selection','system/message','developer/message','request/header','request/context',
      'llm/retry','assistant/attempt'].includes(type) || type.startsWith('compaction/')) {
      if (idle) idle.end = Math.min(idle.end, time)
      idle = undefined
      last = undefined
    }
    if (type !== 'assistant/message') continue
    const { provider, model } = data.message.source
    const kind = data.stream?.at(-1)?.chunk?.reason?.kind
    const u = tokens(data.usage)
    const rate = provider === 'deepseek-official' && price(model, start)
    last = undefined
    if (rate && u?.cacheReadTokens !== undefined && ['stop','tool-calls','max-tokens'].includes(kind)) {
      last = { model, u, start, fee: cost(rate, u), stop: kind === 'stop' }
      calls.push(last)
      seen = true
      if (first && idle && idle.last.model === model && idle.end >= idle.time) idle.next = last
    }
    idle = undefined
    first = false
  }
  if (seen) sources++
}
const sum = (items, fn) => items.reduce((acc, item) => acc + fn(item), 0)
const round = n => Number(n.toFixed(8))
function stats(rows) {
  const read = sum(rows, r => r.u.cacheReadTokens)
  const input = sum(rows, r => total(r.u))
  return { count: rows.length, read, input, hitPct: input ? round(read * 100 / input) : null,
    output: sum(rows, r => r.u.outputTokens), cny: round(sum(rows, r => r.fee)) }
}
const pairs = windows.filter(w => w.next)
const gap = w => (w.end - w.time) / 60000
const eligible = w => w.last.u.cacheReadTokens >= 8000
const policy = { minPrefix: 8000, maxRefreshes: 1, maxTokens: 1, budget: 1 }
console.log('models', [...new Set(calls.map(c => c.model))], 'maxGapMinutes', round(Math.max(0,...pairs.map(gap))))
console.log('returns', stats(pairs.map(w => w.next)))
console.log('longest returns', [...pairs].sort((a,b) => gap(b)-gap(a)).slice(0,3).map(w => ({
  minutes: round(gap(w)), model: w.next.model, read: w.next.u.cacheReadTokens, input: total(w.next.u),
})))
console.log({ files: logs.length, errors, roots, sources, ...stats(calls), windows: windows.length, pairs: pairs.length })
for (const [a,b] of [[0,1],[1,5],[5,30],[30,60],[60,240],[240,1440],[1440,Infinity]]) {
  const rows = pairs.filter(w => gap(w)>=a && gap(w)<b)
  console.log(a,b,stats(rows.map(w => w.next)), 'eligible',rows.filter(eligible).length)
}
// One hypothetical replay per idle period. No assumed TTL or renewal effect.
// Even a perfect replay cannot turn the new suffix into hits on the old request.
for (const delay of [5,25,60,240]) {
  const attempts = windows.filter(w => {
    if (gap(w) < delay) return false
    const rate = price(w.last.model, w.time + delay * 60000)
    return typeof admit(policy, { usage: w.last.u, rate, count: 0, spent: 0, lastCost: 0 }) === 'object'
  })
  const returned = attempts.filter(w => w.next)
  const spend = sum(attempts, w => cost(price(w.last.model, w.time + delay * 60000), { ...w.last.u, outputTokens: 1 }))
  const upper = sum(returned, w => {
    const { input, read } = price(w.next.model, w.next.start)
    return Math.max(0, Math.min(total(w.last.u), total(w.next.u)) - w.next.u.cacheReadTokens) * (input-read) / 1e6
  })
  console.log({ delay, attempts: attempts.length, returns: returned.length, estimatedCny: round(spend), optimisticAvoidableCny: round(upper) })
}
