import Schema from '@deepseek-ai/schemastery'

const price = () => Schema.number().min(0)
export const promptCacheConfig = Schema.object({
  mode: Schema.union(['off', 'monitor', 'refresh']).default('off'),
  compaction: Schema.object({
    mode: Schema.union(['off', 'observe', 'auto']).default('off'),
    early: Schema.boolean().default(false),
    observeBreakEven: Schema.boolean().default(false),
    earlyToolReads: Schema.boolean().default(false),
    earlyMaxTokens: Schema.natural().min(1),
    dailyBudget: price(),
    earlyMinTokens: Schema.natural().min(1).default(32000),
    earlyMinTurns: Schema.natural().min(1).max(10).default(6),
    earlyIdleMs: Schema.natural().min(500).max(3600000).default(30000),
    expectedFollowups: Schema.natural().max(100),
    threshold: Schema.number().min(0.001).max(1).default(0.75),
    budget: price().default(0),
  }).default({}),
  minPrefix: Schema.natural().min(1).default(8000),
  maxRefreshes: Schema.natural().max(3).default(3),
  maxTokens: Schema.natural().min(1).max(1024).default(1),
  budget: price().default(0),
  deepseekOfficialPricing: Schema.boolean().default(false),
  currency: Schema.string().pattern(/^[A-Z]{3}$/),
  routes: Schema.array(Schema.object({
    provider: Schema.string().required(),
    model: Schema.string().required(),
    refresh: Schema.boolean().default(false),
    version: Schema.string(),
    input: price(), read: price(), write: price(), output: price(), fee: price(),
  })).default([]),
})

const amount = n => Number.isFinite(n) && n >= 0
export function hasPrices(rate) {
  return Boolean(rate?.version) && [rate.input, rate.read, rate.write, rate.output, rate.fee].every(amount)
}

export function cost(rate, usage) {
  if (!hasPrices(rate) || usage?.cacheReadTokens === undefined) return
  const value = (usage.inputTokens * rate.input + usage.cacheReadTokens * rate.read
    + (usage.cacheWriteTokens ?? 0) * rate.write + usage.outputTokens * rate.output) / 1e6 + rate.fee
  if (amount(value)) return value
}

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
