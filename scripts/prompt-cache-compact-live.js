// Explicitly opt into billable DeepSeek requests on synthetic in-memory history.
import assert from 'node:assert/strict'
import { withRuntime } from './cache-live-runtime.mjs'
import { setTimeout as wait } from 'node:timers/promises'
import { installPromptCache } from '../lib/prompt-cache/index.js'
import { deepseekPrice } from '../lib/prompt-cache/deepseek-pricing.js'

await withRuntime(async ({ ctx, provider, model, createUserMessage }) => {
  // Synthetic expiry only, never exported to a Desktop profile.
  const route = new AbortController()
  ctx.provide('agentPlusCacheReplay', { bindRequest: () => ({
    verified: true, ttlMs: 12000, signal: route.signal, current: () => true,
    stream() { throw Error('renewal disabled') },
  }) })
  const cache = installPromptCache(ctx, { mode: 'refresh', maxRefreshes: 0, minPrefix: 512,
    currency: 'CNY', routes: [{ provider, model, ...deepseekPrice(provider, model, Date.now()), refresh: true }],
    compaction: { expectedFollowups: 50, mode: 'auto', threshold: 0.001, budget: 0.10 } })
  const agent = await ctx.agentLoop.create('compact-test', { provider, model })
  const turn = async text => {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
    const messages = agent.session.deriveMessages()
    return messages.at(-1).content.map(c => c.text).join('')
  }
  const total = () => ctx.tokenMeter.measure(agent.session).totalTokens
  const sentinel = 'CEDAR-724'
  const ok = await turn('Remember the project identifier ' + sentinel + ' for later. Reply only OK.')
  assert.match(ok, /^OK/i)
  const ack = await turn('Discardable synthetic data. Reply only OK.\n' + 'blue apple green tree '.repeat(1700))
  assert.match(ack, /^OK/i)
  await wait(1800)
  assert.match(await turn('Retain the project identifier. Reply only OK.'), /^OK/i)
  const before = total()
  for (let i = 0; i < 160 && cache.report().recent.at(-1)?.reason === 'compact-scheduled'; i++) await wait(500)
  const after = total()
  console.log({ before, after, decisions: cache.report().recent.map(r => r.reason) })
  assert.ok(after < before)
  assert.equal(cache.report().totals.compaction.requests, 1)
  route.abort()
  assert.equal((await turn('Return only the original project identifier.')).trim(), sentinel)
  const { totals, periods } = cache.report()
  for (const [purpose, c] of Object.entries(totals)) console.log(purpose, c.requests, c.cacheReadTokens,
    c.measuredPromptTokens, c.outputTokens, 'CNY', c.estimatedCost.toFixed(2))
  console.log('recall passed, total CNY', periods[1].sessions[0].cost.toFixed(2))
  assert.equal(totals.compaction.unpriced, 0)
  assert.equal(totals.cache_warm.requests, 0)
  cache.stop()
})
