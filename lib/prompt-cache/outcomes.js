import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { writeText } from '../text-files.js'
import { hasPrices } from './economics.js'

const amount = z.number().finite().nonnegative()
const entry = z.object({
  key: z.string().regex(/^[a-f0-9]{32}$/), day: z.number().int(), time: amount,
  currency: z.string(), provider: z.string(), model: z.string(), reason: z.string().startsWith('compact-'),
  toolObservation: z.boolean().optional(), toolReads: amount.optional(), activityTurns: amount.optional(),
  baseFollowups: amount.optional(), calibrationSamples: amount.optional(), adjustment: z.number().min(-2).max(2).optional(),
  early: z.boolean().optional(), followups: amount.optional(), breakEven: amount.nullish(),
  contextTokens: amount.optional(), inputTokens: amount.optional(), pressure: amount.optional(),
  span: amount.optional(), cacheReadTokens: amount.optional(), cacheWriteTokens: amount.optional(),
  expected: amount.optional(), removed: amount.optional(), cause: z.string().optional(),
  sent: z.boolean(), estimatedCost: amount.optional(), outputTokens: amount.optional(),
  active: z.boolean(), actual: amount, gross: amount, rebuild: amount, reduction: amount.optional(),
  incomplete: z.boolean(), paidAt: amount.optional(),
})

function net(row) {
  if (!row.sent || row.estimatedCost == null || row.incomplete) return null
  return row.gross - row.rebuild - row.estimatedCost
}

export function outcomes(dir, currency, dayOf, sessionKey) {
  const file = dir && join(dir, 'personal-context', 'prompt-compression-v1.json')
  let rows = [], readFailed = false, writeFailed = false
  if (file) {
    try { rows = z.array(entry).parse(JSON.parse(readFileSync(file, 'utf8'))) }
    catch (e) { readFailed = e.code !== 'ENOENT' }
  }
  function save() {
    if (!file || readFailed) return
    try { writeText(file, JSON.stringify(rows)); writeFailed = false }
    catch { writeFailed = true }
  }
  function prune(today) {
    const before = rows.length
    let decisions = 0
    rows = rows.reverse().filter(r => r.day > today - 30 && (r.sent || ++decisions <= 1000)).reverse()
    if (rows.length !== before) save()
  }
  prune(dayOf(Date.now()))
  function close(id) {
    const key = sessionKey(id)
    let changed = false
    for (const r of rows) if (r.key === key && r.active) {
      r.active = false
      changed = true
    }
    if (changed) save()
  }
  function record(request, reason, detail, time) {
    const { provider, model, sessionId } = request
    const key = sessionKey(sessionId)
    if (!key) return
    const done = reason === 'compact-done'
    const parsed = entry.safeParse({
      ...detail, currency, key, day: dayOf(time), time, provider, model, reason,
      sent: detail.purpose === 'compaction', outputTokens: detail.usage?.outputTokens,
      active: done, actual: 0, gross: 0, rebuild: 0, incomplete: false,
    })
    if (!parsed.success) { writeFailed = true; return }
    if (done) close(sessionId)
    rows.push(parsed.data)
    prune(dayOf(time))
    save()
  }

  // Compare against retaining a warm prefix, never the full cold-input tariff.
  // Fix the reduction on first use so appended turns cannot inflate the estimate.
  function follow(request, usage, finish) {
    const key = sessionKey(request.sessionId)
    const row = rows.findLast(r => r.active && r.key === key)
    if (!row || request.started < row.time) return
    const { provider, model, rate } = request
    if (row.currency !== currency || row.provider !== provider || row.model !== model) return close(request.sessionId)
    if (finish === 'stop') row.actual++
    if (!hasPrices(rate) || usage?.cacheReadTokens == null || row.inputTokens == null ||
        row.removed == null || row.outputTokens == null) row.incomplete = true
    if (!row.incomplete) {
      if (row.reduction === undefined) {
        const input = usage.inputTokens + usage.cacheReadTokens + (usage.cacheWriteTokens ?? 0)
        row.reduction = Math.min(row.removed, Math.max(0, row.inputTokens - input))
        const cold = Math.min(row.outputTokens + 128, input - usage.cacheReadTokens)
        row.rebuild = cold * Math.max(0, rate.input - rate.read, rate.write - rate.read) / 1e6
      }
      if (finish === 'stop') row.gross += row.reduction * rate.read / 1e6
      if (net(row) != null && net(row) >= 0) row.paidAt ??= row.actual
    }
    save()
  }

  function report(today) {
    prune(today)
    const current = rows.filter(r => r.currency === currency && r.day <= today).reverse()
    const periods = {}
    for (const days of [1,7,30]) {
      const selected = current.filter(r => r.day > today - days)
      const billed = selected.filter(r => r.sent)
      const done = billed.filter(r => r.reason === 'compact-done')
      periods[days] = {
        attempts: billed.length, completed: done.length,
        actual: done.reduce((sum,r) => sum + r.actual, 0),
        recovered: done.filter(r => net(r) != null && net(r) >= 0).length,
        net: !billed.length || billed.some(r => net(r) == null) ? null : billed.reduce((sum,r) => sum + net(r), 0),
      }
    }
    return { periods, storageError: readFailed || writeFailed,
      rows: current.map(r => ({ ...r, net: net(r) })) }
  }
  return { record, close, follow, report }
}
