import { webCounters, accountWeb } from './web-pages.js'
import { outcomes } from './outcomes.js'
import { batchedPersistence } from './persistence.js'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { writeText } from '../text-files.js'
import { signals } from './diagnostics.js'
import { cost } from './economics.js'

const valid = n => Number.isSafeInteger(n) && n >= 0
export function tokens(value) {
  if (!valid(value?.inputTokens) || !valid(value.outputTokens)) return
  const result = { inputTokens: value.inputTokens, outputTokens: value.outputTokens }
  for (const key of ['cacheReadTokens', 'cacheWriteTokens']) {
    if (value[key] === undefined) continue
    if (!valid(value[key])) return
    result[key] = value[key]
  }
  return result
}

const extra = { ...webCounters, baseline: 0, comparedCost: 0, compared: 0, misses: 0,
  ...Object.fromEntries(signals.map(key => ['change_' + key, 0])) }

function counters() {
  return { ...extra, requests: 0, unknownUsage: 0, unknownCache: 0, unpriced: 0, estimatedCost: 0,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, measuredPromptTokens: 0 }
}

const dayMs = 86400000
const dayOf = time => Math.floor((time + 8 * 3600000) / dayMs)
const dateOf = day => new Date(day * dayMs).toISOString().slice(0, 10)
export function sessionKey(id) {
  return id ? createHash('sha256').update('agent-plus-cache:' + id).digest('hex').slice(0, 32) : undefined
}

const rowSchema = z.object({
  sessionKey: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  day: z.number().int(), provider: z.string(), model: z.string(), currency: z.string(),
  purpose: z.enum(['normal', 'cache_warm', 'compaction']),
  ...Object.fromEntries(Object.keys(counters()).map(k => [k, k in extra ? z.number().nonnegative().default(0) : z.number().nonnegative()])),
})

function add(target, source) {
  for (const key of Object.keys(counters())) target[key] += source[key]
}

function period(rows, today, days, byId) {
  const models = new Map()
  const sessions = new Map()
  const daily = Array.from({ length: days }, (_, i) => ({
    date: dateOf(today - days + 1 + i), normal: counters(), cache_warm: counters(), compaction: counters(),
  }))
  const totals = { normal: counters(), cache_warm: counters(), compaction: counters() }
  for (const row of rows) {
    const index = row.day - today + days - 1
    if (index < 0 || index >= days) continue
    const { provider, model, purpose } = row
    const key = JSON.stringify([provider, model])
    if (!models.has(key)) models.set(key, { provider, model, normal: counters(), cache_warm: counters(), compaction: counters() })
    add(models.get(key)[purpose], row)
    if (byId) {
      const id = row.sessionKey ?? 'legacy'
      if (!sessions.has(id)) sessions.set(id, { key: id, normal: counters(), cache_warm: counters(), compaction: counters() })
      add(sessions.get(id)[purpose], row)
    }
    add(daily[index][purpose], row)
    add(totals[purpose], row)
  }
  const bySession = Array.from(sessions.values(), ({ key, normal, cache_warm: warm, compaction: c }) => ({
    key, requests: normal.requests + warm.requests + c.requests, read: normal.cacheReadTokens, input: normal.measuredPromptTokens,
    cost: normal.estimatedCost + warm.estimatedCost + c.estimatedCost, unpriced: normal.unpriced + warm.unpriced + c.unpriced,
    saved: normal.compared && !warm.unpriced && !c.unpriced ? normal.baseline - normal.comparedCost - warm.estimatedCost - c.estimatedCost : null,
    compared: normal.compared, ordinary: normal.requests,
  })).sort((a, b) => b.cost - a.cost || b.requests - a.requests)
  return { totals, daily, sessions: byId ? bySession : undefined, models: [...models.values()].sort((a,b) => b.normal.requests - a.normal.requests) }
}

export function ledger(dir, currency = '', features) {
  const keep = () => features?.enabled('cacheHistory') !== false
  const byId = () => features?.enabled('cacheBySession') !== false
  const retention = () => features?.option?.('historyDays') ?? 30
  const path = dir && join(dir, 'personal-context', 'prompt-cache-v1.json')
  let rows = [], readFailed = false, writeFailed = false
  if (path) {
    try {
      rows = z.array(rowSchema).parse(JSON.parse(readFileSync(path, 'utf8')))
    } catch (error) {
      readFailed = error.code !== 'ENOENT'
    }
  }
  const persistence = batchedPersistence(() => {
    try {
      writeText(path, JSON.stringify(rows))
      writeFailed = false
    } catch { writeFailed = true }
    return !writeFailed
  })
  const save = () => { if (path && !readFailed) persistence.schedule() }
  const rowKey = ({ sessionKey, day, provider, model, currency, purpose }) =>
    JSON.stringify([sessionKey, day, provider, model, currency, purpose])
  const index = new Map()
  let prunedDay, prunedDays
  function prune(today) {
    const days = keep() ? retention() : undefined
    if (today === prunedDay && days === prunedDays) return
    prunedDays = days
    prunedDay = today
    const old = rows.length
    if (days !== undefined) rows = rows.filter(r => r.day > today - days)
    index.clear()
    for (const row of rows) if (!index.has(rowKey(row))) index.set(rowKey(row), row)
    if (old !== rows.length) save()
  }
  prune(dayOf(Date.now()))
  const totals = { normal: counters(), cache_warm: counters(), compaction: counters() }
  const recent = []
  const tracking = outcomes(dir, currency, dayOf, sessionKey)
  function record(request, reason, detail = {}) {
    const { sessionId, provider, model, rate } = request
    const time = Date.now()
    if (reason.startsWith('compact-')) tracking.record(request, reason, detail, time)
    recent.push({ time, sessionId, provider, model, version: rate?.version, reason, ...detail })
    if (recent.length > 500) recent.shift()
  }
  function charge(request, purpose, reason, usage, detail) {
    const c = counters()
    c.requests++
    if (!usage) c.unknownUsage++
    else {
      for (const [key, value] of Object.entries(usage)) c[key] += value
      if (usage.cacheReadTokens === undefined) c.unknownCache++
      else c.measuredPromptTokens += usage.inputTokens + usage.cacheReadTokens + (usage.cacheWriteTokens ?? 0)
    }
    const estimatedCost = cost(request.rate, usage)
    if (estimatedCost === undefined) c.unpriced++
    else c.estimatedCost += estimatedCost
    if (purpose === 'normal' && estimatedCost !== undefined) {
      // Same output and service fee, but every prompt token at the uncached input tariff.
      const baseline = cost(request.rate, { inputTokens: c.measuredPromptTokens,
        cacheReadTokens: 0, outputTokens: usage.outputTokens })
      if (baseline !== undefined) {
        c.baseline = baseline
        c.comparedCost = estimatedCost
        c.compared = 1
      }
    }
    if (detail?.changes?.length) {
      c.misses = 1
      for (const key of detail.changes) c['change_' + key] = 1
    }
    if (purpose === 'normal' && usage) accountWeb(c, request.web, usage, request.rate, estimatedCost)
    add(totals[purpose], c)
    const day = dayOf(Date.now())
    prune(day)
    const { provider, model } = request
    if (!keep()) {
      record(request, reason, { purpose, usage, estimatedCost, ...detail })
      return estimatedCost
    }
    const id = byId() ? sessionKey(request.sessionId) : undefined
    const identity = { sessionKey: id, day, provider, model, currency, purpose }
    const key = rowKey(identity)
    let row = index.get(key)
    if (!row) {
      row = { ...identity, ...counters() }
      rows.push(row)
      index.set(key, row)
    }
    add(row, c)
    save()
    record(request, reason, { purpose, usage, estimatedCost, ...detail })
    return estimatedCost
  }
  function report() {
    const today = dayOf(Date.now())
    prune(today)
    const current = rows.filter(r => r.currency === currency)
    const periods = keep() ? Object.fromEntries([1, 7, 30, 90].filter(days => days <= retention())
      .map(days => [days, period(current, today, days, byId())])) : undefined
    return { ...structuredClone({ totals, recent }), observations: observations(recent), periods, compression: tracking.report(today),
      storageError: readFailed || writeFailed }
  }
  return { record, charge, report, tracking,
    flush() { persistence.flush(); tracking.flush() } }
}

// Group observed reuse across root sessions without retaining prompt hashes
// in the report. Even an identical request is not proof of a provider TTL.
function observations(recent) {
  const routes = new Map()
  for (const row of recent) {
    if (row.purpose !== 'normal' || !['monitor', 'observed', 'unverified-route'].includes(row.reason)) continue
    const { provider, model, usage, gapMs } = row
    const key = JSON.stringify([provider, model])
    if (!routes.has(key)) routes.set(key, { provider, model, samples: 0, read: 0, prompt: 0,
      gapsMs: [], repeated: 0, longestRepeatHitMs: null })
    const r = routes.get(key)
    r.samples++
    r.read += usage.cacheReadTokens
    r.prompt += usage.inputTokens + usage.cacheReadTokens + (usage.cacheWriteTokens ?? 0)
    if (gapMs === undefined) continue
    r.gapsMs.push(gapMs)
    if (row.sameRequest) {
      r.repeated++
      if (usage.cacheReadTokens > 0) r.longestRepeatHitMs = Math.max(r.longestRepeatHitMs ?? 0, gapMs)
    }
  }
  return Array.from(routes.values(), r => ({ ...r, hitRate: r.prompt ? r.read / r.prompt : null }))
}
