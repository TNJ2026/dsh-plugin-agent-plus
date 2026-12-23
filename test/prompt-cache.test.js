import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { installPromptCache } from '../lib/prompt-cache/index.js'
import { cost } from '../lib/prompt-cache/economics.js'
import { admit } from '../scripts/cache-policy/renewal.js'

const rate = { provider: 'p', model: 'm', input: 2, output: 4, write: 2, read: 0.1, fee: 0, version: 'v1', refresh: true }
const usage = { inputTokens: 10, outputTokens: 1, cacheReadTokens: 9000, cacheWriteTokens: 50 }
const config = { mode: 'refresh', budget: 0.1, routes: [rate] }
const chunks = (value = usage, kind = 'stop') => [
  { type: 'text-delta', text: 'private answer' }, { type: 'usage', usage: value }, { type: 'finish', reason: { kind } },
]
const request = (sessionId = 's') => ({ provider: 'p', model: 'm', sessionId, messages: [{ content: 'private' }],
  system: 'secret', tools: [{ name: 'tool' }], toolHistory: { tools: [], updates: [{ messageId: 'a', additions: [] }] } })

function setup(t, settings = config, features) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 })
  const handlers = {}
  const calls = []
  const route = new AbortController()
  const binding = { verified: true, ttlMs: 600, signal: route.signal, current: () => true,
    stream: options => {
      calls.push(options)
      return handlers['llm/stream'](options, () => binding.reply(options))
    },
    reply: () => [{ type: 'tool-call-delta', name: 'tool', argumentsDelta: '{}' }, ...chunks(usage, 'tool-calls')],
  }
  const adapter = { bindRequest: () => binding }
  let cleanup, endpoint
  const ctx = {
    on: (name, fn) => { handlers[name] = fn }, get: () => adapter,
    effect: fn => { cleanup = fn() },
    inject: (_, fn) => fn({ connection: { fetch: { register: route => { endpoint = route } } } }),
  }
  const cache = installPromptCache(ctx, settings, features)
  const add = (id, header = {}) => {
    const agent = { status: 'idle', session: { id, header } }
    handlers['agent/created']?.({ agent })
    return agent
  }
  const agent = add('s')
  const run = (options = request(), source = chunks()) => Array.fromAsync(handlers['llm/stream'](options, () => source))
  const tick = async (ms = 500) => { t.mock.timers.tick(ms); await setImmediate() }
  return { ...cache, handlers, calls, binding, route, adapter, cleanup, endpoint, agent, add, run, tick }
}

test('off installs nothing', t => assert.deepEqual(setup(t, {}).handlers, {}))

test('monitor passes through exact chunks, excludes auxiliary calls and keeps missing reads unknown', async t => {
  const h = setup(t, { ...config, mode: 'monitor' })
  h.adapter.bindRequest = () => assert.fail()
  const input = request()
  const source = chunks()
  assert.equal((await h.run(input, source))[0], source[0])
  assert.deepEqual(input, request())
  await h.run({ ...input, purpose: 'summary' })
  await h.tick()
  await h.run(input, chunks({ inputTokens: 2, outputTokens: 3 }))
  await h.tick(10000)
  assert.equal(h.calls.length, 0)
  const report = await h.endpoint.fetch().json()
  assert.equal(report.totals.normal.requests, 2)
  assert.equal(report.totals.normal.unknownCache, 1)
  assert.equal(report.totals.normal.measuredPromptTokens, 9060)
  assert.equal(report.recent[1].gapMs, 500)
  assert.doesNotMatch(JSON.stringify(report), /private|secret|messageId/)
})

test('legacy refresh and automatic compression configuration and switches cannot dispatch maintenance', async t => {
  const features = { enabled: () => true, subscribe: callback => { callback(); return () => {} } }
  const h = setup(t, { ...config, compaction: { mode: 'auto', early: true, budget: 1 }, maxRefreshes: 3 }, features)
  h.adapter.bindRequest = () => assert.fail('retired replay adapter must not be called')
  h.agent.ctx = { get: () => ({ compactNow: () => assert.fail('retired automatic compaction must not execute') }) }
  for (let i = 0; i < 8; i++) await h.run()
  h.handlers['agent/status']({ agent: h.agent, status: 'idle' })
  await h.tick(3600000)
  assert.equal(h.calls.length, 0)
  assert.equal(h.report().mode, 'monitor')
  assert.equal(h.report().totals.normal.requests, 8)
  assert.equal(h.report().totals.cache_warm.requests, 0)
  assert.equal(h.report().totals.compaction.requests, 0)
  assert.equal(Object.hasOwn(h.report(), 'compression'), false)
  await h.run({ ...request(), purpose: 'compaction' })
  await h.run({ ...request(), purpose: 'cache_warm' })
  assert.equal(h.report().totals.normal.requests, 8)
})

test('overlapping ordinary responses cannot overwrite newer observations', async t => {
  const h = setup(t)
  const gate = Promise.withResolvers()
  const pending = h.run(request(), (async function* () { await gate.promise; yield* chunks() })())
  await setImmediate()
  await h.run(request(), chunks(usage, 'error'))
  gate.resolve()
  await pending
  await h.tick()
  assert.equal(h.calls.length, 0)
  assert.equal(h.report().totals.normal.requests, 2)
})

test('zero price is valid, fee, last cost, cumulative spend and worst-case miss cap apply', () => {
  const w = { usage, rate, spent: 0, lastCost: 0, count: 0 }
  const settings = { ...config, minPrefix: 8000, maxRefreshes: 3, maxTokens: 1 }
  assert.equal(cost({ ...rate, read: 0 }, usage), 124 / 1e6)
  assert.equal(admit(settings, { ...w, rate: { ...rate, fee: undefined } }), 'unknown-price')
  assert.equal(admit(settings, { ...w, rate: { ...rate, fee: 1 } }), 'uneconomic')
  assert.equal(admit(settings, { ...w, lastCost: 1 }), 'uneconomic')
  assert.equal(admit(settings, { ...w, spent: 0.017 }), 'uneconomic')
  assert.equal(admit({ ...settings, budget: 0.01 }, w), 'budget')
})

test('route observations combine sessions and never infer expiry from a miss', async t => {
  const h = setup(t, { mode: 'monitor' })
  h.add('two')
  await h.run()
  await h.tick()
  h.handlers['session/event'](h.agent.session, { type: 'user/message' })
  await h.run()
  await h.run(request('two'))
  await h.tick(1000)
  await h.run(request('two'), chunks({ ...usage, cacheReadTokens: 0 }))
  const [route] = h.report().observations
  assert.equal(route.samples, 4)
  assert.equal(route.hitRate, 27000 / (9060 * 3 + 60))
  assert.deepEqual(route.gapsMs, [500, 1000])
  assert.equal(route.longestRepeatHitMs, 500)
})

test('monitor settings stop new observations and allow fresh traffic on re-enable', async t => {
  let active = true, notify
  const h = setup(t, config, {
    enabled: () => active,
    subscribe: cb => { notify = cb; cb(); return () => { notify = null } },
  })
  await h.run()
  active = false
  notify()
  assert.equal(h.report().mode, 'off')
  await h.run()
  active = true
  notify()
  h.handlers['agent/pre-step']({ agent: h.agent }, () => {})
  await h.run()
  assert.equal(h.report().totals.normal.requests, 2)
  assert.equal(h.calls.length, 0)
  h.cleanup()
  assert.equal(notify, null)
})

test('DeepSeek official CNY tariffs follow Beijing time, weekends, breaks and legacy Flash names', async () => {
  const { deepseekPrice } = await import('../lib/prompt-cache/deepseek-pricing.js')
  const at = (time, model = 'deepseek-flash', provider = 'deepseek-official') =>
    deepseekPrice(provider, model, Date.parse(time + '+08:00'))
  const peak = '2026-12-18T10:00'
  for (const [time, value] of [['08:59', 1], ['09:00', 2], ['11:59', 2], ['12:00', 1],
    ['14:00', 2], ['17:59', 2], ['18:00', 1]]) assert.equal(at('2026-12-18T' + time).input, value)
  for (const name of ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']) {
    assert.equal(cost(at(peak, name), usage), (60 * 2 + 9000 * 0.04 + 8) / 1e6)
    assert.equal(cost(at('2026-12-19T10:00', name), usage), 244 / 1e6)
  }
  assert.equal(cost(at(peak, 'deepseek-v4-pro'), usage), 3267 / 1e6)
  assert.equal(cost(at('2027-02-08T10:00', 'deepseek-v4-pro'), usage), 1633.5 / 1e6)
  assert.equal(at('2026-10-01T10:00').input, 1)
  assert.equal(at('2028-01-04T10:00'), undefined)
  assert.equal(at(peak, 'custom'), undefined)
  assert.equal(at(peak, 'deepseek-flash', 'deepseek-account'), undefined)
})

test('DeepSeek built-in prices only affect opted-in CNY monitoring and never authorize replay', async t => {
  const h = setup(t, { mode: 'refresh', deepseekOfficialPricing: true, budget: 1 })
  t.mock.timers.setTime(Date.parse('2026-12-18T02:00:00Z'))
  await h.run({ ...request(), provider: 'deepseek-official', model: 'deepseek-flash' })
  await h.tick()
  const report = h.report()
  assert.equal(h.calls.length, 0)
  assert.equal(report.currency, 'CNY')
  assert.equal(report.totals.normal.estimatedCost, 488 / 1e6)
  assert.match(report.recent[0].version, /-peak$/)
})

test('DeepSeek pricing cannot mix CNY into another currency', async t => {
  const h = setup(t, { mode: 'monitor', deepseekOfficialPricing: true, currency: 'USD' })
  await h.run({ ...request(), provider: 'deepseek-official', model: 'deepseek-flash' })
  assert.equal(h.report().totals.normal.unpriced, 1)
  assert.equal(h.report().hasPrices, false)
})

test('diagnostics separate append-only traffic and concurrent prefix changes without exposing content', async t => {
  const h = setup(t, { ...config, mode: 'monitor' })
  const req = request()
  await h.run(req)
  req.messages.push({ role: 'user', content: 'more' })
  await h.run(req)
  req.system = '<!-- dsh-personal-context:soul-start -->private soul<!-- dsh-personal-context:soul-end -->' +
    req.system + '<!-- dsh-personal-context:start -->private memory<!-- dsh-personal-context:end -->'
  await h.run(req)
  req.system = 'changed'
  req.tools = []
  req.messages[0].content = 'edited'
  await h.run(req)
  await h.run(req)
  h.handlers['session/event'](h.agent.session, { type: 'compaction/start' })
  req.model = 'other'
  await h.run(req)
  await h.run(req, chunks({ ...usage, inputTokens: 0, cacheWriteTokens: 0 }))
  await h.run(req, chunks(usage, 'error'))
  const report = h.report()
  assert.deepEqual(report.recent.map(r => r.changes), [
    ['first'], ['append'], ['personal'], ['system', 'personal', 'tools', 'history'],
    ['stable'], ['compaction', 'route'], undefined, undefined,
  ])
  assert.equal(report.periods[1].totals.normal.misses, 6)
  assert.equal(report.periods[7].totals.normal.change_personal, 2)
  assert.doesNotMatch(JSON.stringify(report), /private memory|secret|edited|[a-f0-9]{64}/)
})

test('warm pricing distinguishes short and long contexts, free reads and expensive summaries', async () => {
  const { estimateCompaction } = await import('../scripts/cache-policy/compaction.js')
  const flash = { ...rate, read: 0.04, output: 8 }
  const estimate = (n, cap, r = flash) => estimateCompaction(r,
    { cacheReadTokens: n, inputTokens: 140 }, n, cap, 10)
  const short = estimate(8960, 512)
  const long = estimate(32000, 512)
  assert.equal(short.breakEven, 19)
  assert.equal(long.breakEven, 6)
  assert.ok(short.benefit < short.expected + short.rebuild)
  assert.ok(long.benefit > long.expected + long.rebuild)
  assert.ok(estimate(32000, 2048).breakEven > 10)
  assert.equal(estimate(32000, 512, { ...flash, read: 0 }).breakEven, null)
})

test('live diagnostic setting controls prefix comparison without modifying requests', async t => {
  let diagnose = false, notify
  const h = setup(t, { mode: 'monitor' }, {
    enabled: key => key === 'promptCacheEnabled' || (key === 'cacheDiagnostics' && diagnose),
    subscribe: cb => { notify = cb; cb(); return () => {} },
  })
  await h.run()
  assert.equal(h.report().totals.normal.misses, 0)
  diagnose = true
  notify()
  await h.run()
  assert.equal(h.report().totals.normal.misses, 1)
  diagnose = false
  notify()
  await h.run()
  assert.equal(h.report().totals.normal.misses, 1)
})
