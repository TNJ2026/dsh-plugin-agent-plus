// Legacy renewal policy for offline observation analysis only.
import { cost } from '../../lib/prompt-cache/economics.js'

const amount = n => Number.isFinite(n) && n >= 0
export function admit(config, window) {
  const { usage, rate, spent, count, lastCost } = window
  const prefix = usage.cacheReadTokens
  if (prefix < config.minPrefix) return 'small-prefix'
  if (count >= config.maxRefreshes) return 'count-limit'
  const estimate = cost(rate, { ...usage, outputTokens: config.maxTokens })
  if (estimate === undefined) return 'unknown-price'
  const refresh = Math.max(estimate, lastCost)
  const penalty = prefix * (rate.write - rate.read) / 1e6
  if (!amount(penalty) || refresh >= penalty || spent + refresh > penalty) return 'uneconomic'
  // A miss can bill the whole prompt again. Reserve that exposure against
  // the hard user cap, independently of the expected break-even test.
  const total = prefix + usage.inputTokens + (usage.cacheWriteTokens ?? 0)
  const worst = (total * Math.max(rate.input, rate.write, rate.read) + config.maxTokens * rate.output) / 1e6 + rate.fee
  if (!(spent + worst <= config.budget)) return 'budget'
  return { refresh, penalty, worst }
}
