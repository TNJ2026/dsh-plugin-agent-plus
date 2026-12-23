import Schema from '@deepseek-ai/schemastery'

const price = () => Schema.number().min(0)
export const promptCacheConfig = Schema.object({
  // Legacy profiles with mode: refresh now use monitoring only.
  mode: Schema.union(['off', 'monitor', Schema.transform(Schema.const('refresh'), () => 'monitor').hidden()]).default('off'),
  deepseekOfficialPricing: Schema.boolean().default(false),
  currency: Schema.string().pattern(/^[A-Z]{3}$/),
  routes: Schema.array(Schema.object({
    provider: Schema.string().required(),
    model: Schema.string().required(),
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
