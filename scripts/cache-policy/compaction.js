// Historical offline policy estimates used by the cache backtest scripts.
import { cost, hasPrices } from '../../lib/prompt-cache/economics.js'

// Reserve room for the summary instruction and the replacement wrapper.
// Meter and provider token counts are estimates of the next serialized prompt.
const margin = 1024
const wrapper = 128

// A warm continuation only saves read-priced tokens. Charge for writing the
// replacement into the next prompt once, even if later turns reuse it.
export function estimateCompaction(rate, usage, span, cap, followups) {
  if (!hasPrices(rate) || !Number.isFinite(span)) return
  const read = usage.cacheReadTokens
  const replacement = cap + wrapper
  const removed = Math.max(0, Math.min(span, read) - replacement)
  const perTurn = removed * rate.read / 1e6
  const expected = cost(rate, { inputTokens: usage.inputTokens + wrapper, cacheReadTokens: read,
    cacheWriteTokens: usage.cacheWriteTokens, outputTokens: cap })
  if (expected === undefined) return
  const rebuild = replacement * Math.max(0, rate.input - rate.read, rate.write - rate.read) / 1e6
  const benefit = perTurn * followups
  const breakEven = perTurn > 0 ? Math.floor((expected + rebuild) / perTurn) + 1 : null
  return { expected, rebuild, benefit, breakEven, removed, replacement }
}

export function summaryReserve(rate, input, context, cap) {
  const prompt = Math.max(context, input) + margin
  return (prompt * Math.max(rate.input, rate.read, rate.write) + cap * rate.output) / 1e6 + rate.fee
}
