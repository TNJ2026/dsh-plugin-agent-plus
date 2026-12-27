import { hasPrices } from './economics.js'
import { deepseekPrice } from './deepseek-pricing.js'

// Estimate the reusable fraction from earlier scheduled first calls in the same
// idle bucket. A neutral prior prevents a single cold run dominating the decision.
export function history(session, seq, idle) {
  let end, pending, lastInput = 0, samples = 0, fraction = 0
  const metadata = new Map()
  for (let i = 0; i < seq; i++) {
    const e = session.eventAt(i)
    if (e.type === 'model/selection' || e.type.startsWith('compaction/')) { end = undefined; pending = false }
    if (e.type === 'turn/end') {
      end = e.data?.reason?.kind === 'completed' || !e.data?.reason ? e.time : undefined
      pending = false
    }
    if (e.type === 'user/message' && e.data.source?.kind === 'schedule' && end != null) {
      const gap = e.time - end
      pending = gap >= 3600000 && (gap >= 6 * 3600000) === (idle >= 6 * 3600000)
    }
    if (e.type === 'tool/result') metadata.set(e.data.message.id, e.data.meta)
    if (e.type !== 'assistant/message') continue
    const u = e.data.usage
    const validUsage = u && Number.isFinite(u.inputTokens) && Number.isFinite(u.cacheReadTokens) &&
      u.inputTokens >= 0 && u.cacheReadTokens >= 0 && (u.cacheWriteTokens === undefined || (Number.isFinite(u.cacheWriteTokens) && u.cacheWriteTokens >= 0))
    const input = validUsage ? u.inputTokens + u.cacheReadTokens + (u.cacheWriteTokens ?? 0) : 0
    if (input > 0) {
      lastInput = input
      if (pending) { fraction += u.cacheReadTokens / input; samples++ }
    }
    pending = false
  }
  return { metadata, lastInput, warm: (1 + fraction) / (2 + samples) }
}

export function forecast(config, time, warm, saved, suffix, pricing) {
  const routes = pricing?.routes.filter(r => r.provider === config?.provider && r.model === config?.model) ?? []
  const price = routes.length === 1 ? routes[0]
    : !routes.length && (!pricing || pricing.deepseekOfficialPricing) && deepseekPrice(config?.provider, config?.model, time)
  if (!hasPrices(price) || price.input < price.read || !(saved > 0)) return
  const gross = saved * ((1 - warm) * price.input + warm * price.read)
  const rebuild = Math.max(0, suffix - saved) * warm * (price.input - price.read)
  // Reserve one full 4K read and a short tool call. Avoid marginal rewrites.
  const reserve = 4096 * price.input + 128 * price.output + price.fee * 1e6
  return { warm, saved, rebuild: rebuild / 1e6, net: (gross - rebuild - reserve) / 1e6 }
}
