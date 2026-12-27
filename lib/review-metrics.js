import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'

const dayMs = 24 * 60 * 60 * 1000
const retentionMs = 30 * dayMs
const tokens = z.number().int().min(0)
const modelUsage = z.object({
  inputTokens: tokens,
  outputTokens: tokens,
  cacheReadTokens: tokens.optional(),
  cacheWriteTokens: tokens.optional(),
})
const requestRecord = z.object({
  time: tokens,
  status: z.enum(['started', 'completed', 'failed']),
  usage: modelUsage.optional(),
})
const candidateRecord = z.object({
  time: tokens,
  status: z.enum(['queued', 'duplicate', 'blocked', 'approved', 'rejected']),
})

export async function openReviewMetrics(ctx, kind = 'memory') {
  const profile = createHash('sha256').update(ctx.profileContext.dir).digest('hex')
  const domain = await ctx.storageDomain.open({
    name: 'dsh_personal_' + kind + '_review_metrics_' + profile,
    version: 1,
    layout: 'per-record',
    tables: { requests: { valueSchema: requestRecord }, candidates: { valueSchema: candidateRecord } },
  })
  const requests = domain.table('requests')
  const candidates = domain.table('candidates')
  const withinWindow = record => record.time > Date.now() - retentionMs
  let queue = Promise.resolve()
  const serialize = task => {
    const pending = queue.then(task)
    queue = pending.then(() => undefined, () => undefined)
    return pending
  }
  function usedToday(now) {
    const day = Math.floor(now / dayMs)
    return Array.from(requests.entries()).filter(([, { time }]) => Math.floor(time / dayMs) >= day).length
  }
  const prune = () => serialize(async () => {
    for (const table of [requests, candidates]) {
      for (const [id, record] of [...table.entries()]) {
        if (!withinWindow(record)) await table.delete(id)
      }
    }
  })
  const cleanup = setInterval(() => {
    void prune().catch(error => ctx.logger?.warn?.('清理过期的复盘统计失败：%s', String(error)))
  }, 60 * 60 * 1000)
  cleanup.unref()

  return {
    close: async () => { clearInterval(cleanup); await queue; await domain.close() },
    prune,
    canStart(limit) { return usedToday(Date.now()) < limit },
    startRequest(limit = Number.POSITIVE_INFINITY) {
      return serialize(async () => {
        const time = Date.now()
        if (usedToday(time) >= limit) return undefined
        const id = randomUUID()
        await requests.put(id, { time, status: 'started' })
        return id
      })
    },
    finishRequest(id, status, usage) {
      return serialize(async () => {
        const request = requests.get(id)
        const parsed = modelUsage.safeParse(usage)
        if (request) await requests.put(id, { ...request, status, ...(parsed.success && { usage: parsed.data }) })
      })
    },
    hasCandidate(id) { return candidates.get(id) !== undefined },
    candidate(id, status) {
      return serialize(async () => {
        if (!candidates.get(id)) await candidates.put(id, { time: Date.now(), status })
      })
    },
    decide(id, status) {
      return serialize(async () => {
        const candidate = candidates.get(id)
        if (candidate?.status === 'queued') await candidates.put(id, { ...candidate, status })
      })
    },
    summary(enabled, dailyRequestLimit) {
      const calls = {
        started: 0, completed: 0, failed: 0, withUsage: 0,
        inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
      }
      for (const [, request] of requests.entries()) {
        if (!withinWindow(request)) continue
        calls[request.status]++
        if (!request.usage) continue
        calls.withUsage++
        for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
          calls[field] += request.usage[field] ?? 0
        }
      }
      const proposals = { queued: 0, duplicate: 0, blocked: 0, approved: 0, rejected: 0 }
      for (const [, candidate] of candidates.entries()) {
        if (withinWindow(candidate)) proposals[candidate.status]++
      }
      return { enabled, calls, proposals, ...(dailyRequestLimit !== undefined && { budget: { used: usedToday(Date.now()), dailyRequestLimit } }) }
    },
  }
}
