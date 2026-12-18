import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { withRuntime } from './cache-live-runtime.mjs'
import { installPromptCache } from '../lib/prompt-cache/index.js'
import { deepseekPrice } from '../lib/prompt-cache/deepseek-pricing.js'

const desktop = process.argv.includes('--desktop-policy')
const early = desktop || process.argv.includes('--early')
const strategy = early || process.argv.includes('--strategy')
const defaultRepeats = process.argv.includes('--long') ? 8000 : 2250

async function arm(pair, auto, repeats = defaultRepeats, history = 0) {
  return withRuntime(async ({ctx, provider, model, createUserMessage}) => {
    const route = new AbortController()
    // Only the idle scheduling signal is simulated. Neither arm warms the cache.
    if (!early) ctx.provide('agentPlusCacheReplay', { bindRequest: () => ({
      verified: true, ttlMs: 12000, signal: route.signal, current: () => true,
      stream() { throw Error('renewal disabled') },
    }) })
    const rate = deepseekPrice(provider, model, Date.now())
    const cache = installPromptCache(ctx, desktop && auto
      ? JSON.parse(process.env.DSH_TEST_CACHE_POLICY)
      : { mode: auto ? 'refresh' : 'monitor', maxRefreshes: 0,
      currency: 'CNY', deepseekOfficialPricing: early,
      routes: early ? [] : [{ provider, model, ...rate, refresh: true }],
      compaction: { // Force eligibility only for the historical treatment benchmark.
        ...(strategy ? {} : { expectedFollowups: 50 }), mode: auto ? 'auto' : 'off',
        ...(early ? { early: true } : { threshold: 0.001 }), budget: 0.10 } })
    const agent = await ctx.agentLoop.create('trial-' + pair + '-' + auto, {provider, model})
    const answers = []
    async function turn(text, expected) {
      agent.followup(createUserMessage({source:{kind:'user'}, content:[{type:'text', text}]}))
      await agent.whenIdle()
      const last = agent.session.deriveMessages().at(-1)
      answers.push(last.role === 'assistant' && last.content.map(c => c.text).join('').trim() === expected)
    }
    const code = 'CEDAR-' + (720 + pair)
    const site = ['Kyoto', 'Paris', 'Dublin', 'Oslo'][pair]
    const id = randomUUID()
    await turn(id + ' is a disposable test run. Remember project code ' + code +
      ' and deployment city ' + site + ' throughout. Reply only OK.', 'OK')
    for (let i = 0; i < history; i++) await turn('Check ' + i + '. Reply only OK.', 'OK')
    await turn('Discardable data. Reply only OK.\n' + 'blue apple green tree '.repeat(repeats), 'OK')
    await wait(2000)
    await turn('Retain the project code and deployment city. Reply only OK.', 'OK')
    const start = Date.now()
    const measure = () => ctx.tokenMeter.measure(agent.session).totalTokens
    const before = measure()
    await wait(early ? 41000 : 20000)
    for (let i=0; i<60 && cache.report().recent.at(-1)?.reason === 'compact-scheduled'; i++) await wait(500)
    const decision = cache.report().recent.filter(r => r.reason.startsWith('compact-')).at(-1)
    route.abort()
    const after = measure()
    const gap = Date.now()-start
    const turns = strategy && pair === 1 ? 2 : 10
    for (let i=0; i<turns; i++) {
      await turn('Return only the original ' + (i%2 ? 'deployment city.' : 'project code.'), i%2 ? site : code)
    }
    const { recent, compression, compressionBudget } = cache.report()
    const calls = recent.filter(r => r.purpose).map(({time,purpose,reason,usage,firstTokenMs,version}) =>
      ({time,purpose,reason,usage,firstTokenMs,version}))
    console.log(JSON.stringify({pair, auto, repeats, provider, model, before, after, gap, answers, calls,
      ...(desktop ? { outcomes: compression.rows.filter(r => r.sent), compressionBudget } : {}),
      ...(strategy && decision ? { decision: { early: decision.early, reason: decision.reason, followups: decision.followups, breakEven: decision.breakEven,
        historySamples: decision.historySamples, idleMs: decision.idleMs, halfLifeMinutes: decision.halfLifeMinutes } } : {})}))
    cache.stop()
  }, desktop ? {} : undefined)
}
if (strategy) {
  await Promise.all([arm(0,true,2250,8), arm(1,true,8000), arm(2,true,8000,8), arm(2,false,8000,8)])
} else for (let i=0; i<4; i+=2) {
  await Promise.all([arm(i,false),arm(i,true),arm(i+1,true),arm(i+1,false)])
}
