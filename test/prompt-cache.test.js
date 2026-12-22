import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { installPromptCache } from '../lib/prompt-cache/index.js'
import { admit, cost } from '../lib/prompt-cache/economics.js'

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

test('idle replay uses detached snapshots, ignores tool calls, and stops after three charges', async t => {
  const h = setup(t)
  h.agent.status = 'running'
  const input = request()
  await h.run(input)
  input.toolHistory.updates.length = 0
  await h.tick(450)
  h.agent.status = 'idle'
  h.handlers['agent/status']({ agent: h.agent, status: 'idle' })
  await h.tick(49)
  assert.equal(h.calls.length, 0)
  await h.tick(1)
  h.calls[0].messages.length = 0
  for (let i = 0; i < 3; i++) await h.tick()
  assert.equal(h.calls.length, 3)
  const { signal, ...replay } = h.calls[1]
  assert.deepEqual(replay, { ...request(), maxTokens: 1, purpose: 'cache_warm' })
  assert.equal(h.report().totals.normal.requests, 1)
  assert.equal(h.report().totals.cache_warm.estimatedCost, 3 * cost(rate, usage))
  assert.equal(h.report().recent.at(-1).reason, 'count-limit')
})

test('new request never waits for cancellation, late usage is charged and cannot restart old window', async t => {
  const h = setup(t)
  const gate = Promise.withResolvers()
  h.binding.reply = async function* () { await gate.promise; yield* chunks() }
  await h.run()
  await h.tick()
  await h.run()
  assert.ok(h.calls[0].signal.aborted)
  await h.tick()
  assert.equal(h.calls.length, 1)
  gate.resolve()
  await setImmediate()
  assert.equal(h.report().totals.cache_warm.estimatedCost, cost(rate, usage))
  assert.ok(h.report().recent.some(r => r.reason === 'late'))
  await h.tick(1)
  assert.equal(h.calls.length, 2)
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

test('only live idle root sessions are eligible, compaction and shutdown cancel timers', async t => {
  const h = setup(t)
  h.add('child', { origin: 'subagent' })
  const disposed = h.add('disposed')
  h.add('other')
  for (const id of ['s', 'child', 'other', 'disposed']) await h.run(request(id))
  h.handlers['agent/disposed']({ agent: disposed })
  h.handlers['session/event'](h.agent.session, { type: 'compaction/start' })
  await h.tick()
  assert.deepEqual(h.calls.map(c => c.sessionId), ['other'])
  h.cleanup()
  await h.tick()
  assert.equal(h.calls.length, 1)
})

for (const [reason, change] of [
  ['unverified-route', h => { h.adapter.bindRequest = () => undefined }],
  ['identity-changed', h => { h.binding.current = () => false }],
  ['cancelled', h => h.route.abort()],
  ['miss', h => { h.binding.reply = () => chunks({ ...usage, cacheReadTokens: 0 }) }],
  ['output-limit', h => { h.binding.reply = () => chunks({ ...usage, outputTokens: 2 }) }],
  ['failed', h => { h.binding.reply = async function* () { yield chunks()[1]; throw Error('failure') } }],
]) test('stops on ' + reason, async t => {
  const h = setup(t)
  if (reason === 'unverified-route') change(h)
  await h.run()
  if (reason !== 'unverified-route') change(h)
  await h.tick()
  await h.tick()
  assert.ok(h.report().recent.some(r => r.reason === reason))
  assert.equal(h.calls.length, ['miss', 'output-limit', 'failed'].includes(reason) ? 1 : 0)
  if (h.calls.length) assert.ok(h.report().totals.cache_warm.estimatedCost > 0)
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

test('input immediately aborts a pending replay and stale callbacks never create timers', async t => {
  const h = setup(t)
  const gate = Promise.withResolvers()
  h.binding.reply = async function* () { await gate.promise; yield* chunks() }
  await h.run()
  await h.tick()
  h.handlers['agent/inbox/inserted']({ agent: h.agent })
  assert.equal(h.calls[0].signal.aborted, true)
  h.cleanup()
  gate.resolve()
  await setImmediate()
  await h.tick()
  assert.equal(h.calls.length, 1)
  assert.equal(h.report().totals.cache_warm.requests, 1)
  assert.equal(h.report().recent.at(-1).reason, 'late')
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

test('settings stop replay immediately, preserve charges and require fresh traffic on re-enable', async t => {
  let active = true, notify
  const h = setup(t, config, {
    enabled: () => active,
    subscribe: cb => { notify = cb; cb(); return () => { notify = null } },
  })
  const gate = Promise.withResolvers()
  h.binding.reply = async function* () { await gate.promise; yield* chunks() }
  await h.run()
  await h.tick()
  active = false
  notify()
  assert.equal(h.calls[0].signal.aborted, true)
  assert.equal(h.report().mode, 'off')
  await h.run()
  gate.resolve()
  await setImmediate()
  active = true
  notify()
  await h.tick()
  assert.equal(h.report().totals.normal.requests, 1)
  assert.equal(h.report().totals.cache_warm.requests, 1)
  assert.equal(h.calls.length, 1)
  h.handlers['agent/pre-step']({ agent: h.agent }, () => {})
  await h.run()
  await h.tick()
  assert.equal(h.calls.length, 2)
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
  req.system += '<!-- dsh-personal-context:start -->private memory<!-- dsh-personal-context:end -->'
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

function compactFixture(t, options = {}, features) {
  const h = setup(t, { ...config, maxRefreshes: 0, compaction: { expectedFollowups: 50, mode: 'auto', budget: 1 }, ...options }, features)
  const meter = { totalTokens: 9200, nodes: [100, 9000, 100].map(tokens => ({ tokens })) }
  const summaries = []
  const engine = { config: { maxTokens: 256 }, async compactNow(agent, signal) {
    summaries.push(signal)
    const event = type => h.handlers['session/event'](agent.session, { type })
    event('compaction/start')
    await h.run({ ...request(), purpose: 'compaction', maxTokens: 256, signal: AbortSignal.any([signal]) })
    event('compaction/summary')
    event('user/message')
    event('compaction/end')
    return {}
  } }
  h.agent.session.requestContext = () => ({ provider: 'p', model: 'm', contextWindow: 10000 })
  h.agent.ctx = { get: key => key === 'tokenMeter' ? { measure: () => meter } : engine }
  return { ...h, meter, engine, summaries }
}

test('P2 only compacts near expiry, attributes one summary and retires the old prefix', async t => {
  const h = compactFixture(t)
  await h.run()
  await h.tick(499)
  assert.equal(h.summaries.length, 0)
  await h.tick(1)
  h.handlers['agent/status']({ agent: h.agent, status: 'idle' })
  await h.tick(1000)
  assert.equal(h.summaries.length, 1)
  assert.equal(h.summaries[0].aborted, false)
  await h.run({ ...request(), purpose: 'compaction' })
  const { totals, periods, recent } = h.report()
  assert.equal(totals.compaction.requests, 1)
  assert.equal(totals.cache_warm.requests, 0)
  assert.equal(totals.normal.requests, 1)
  assert.ok(recent.some(r => r.reason === 'compact-done'))
  const period = periods[7]
  assert.equal(period.models[0].compaction.requests, 1)
  assert.equal(period.daily.at(-1).compaction.requests, 1)
  assert.equal(period.sessions[0].cost, 2 * cost(rate, usage))
  assert.equal(period.sessions[0].saved, totals.normal.baseline - totals.normal.comparedCost - totals.compaction.estimatedCost)
})

for (const [reason, options, change] of [
  ['pressure', {}, h => { h.meter.totalTokens = 1200 }],
  ['route', {}, h => { h.engine.config.summarizationModel = 'other' }],
  ['uneconomic', {}, h => { h.engine.config.maxTokens = 9000 }],
  ['followups', { compaction: { expectedFollowups: 0, mode: 'auto', budget: 1 } }],
  ['budget', { compaction: { expectedFollowups: 50, mode: 'auto' } }],
  ['unverified', { mode: 'monitor' }],
  ['observe', { compaction: { expectedFollowups: 50, mode: 'observe', budget: 1 } }],
]) test('P2 skip ' + reason, async t => {
  const h = compactFixture(t, options)
  await h.run()
  change?.(h)
  await h.tick()
  assert.equal(h.summaries.length, 0)
  assert.ok(h.report().recent.some(r => r.reason === 'compact-' + reason))
})

test('P2 cancels in-flight maintenance on inbox insertion and counts late usage', async t => {
  const h = compactFixture(t)
  h.engine.compactNow = async (agent, signal) => {
    const source = (async function* () {
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      yield* chunks()
    })()
    await h.run({ ...request(), purpose: 'compaction', maxTokens: 256, signal }, source)
    signal.throwIfAborted()
  }
  await h.run()
  await h.tick()
  h.handlers['agent/inbox/inserted']({ agent: h.agent })
  await h.tick()
  assert.equal(h.report().totals.compaction.requests, 1)
  assert.equal(h.report().recent.at(-1).reason, 'compact-cancelled')
})

test('P2 prefers renewal, then abandons queued compaction on route loss', async t => {
  const h = compactFixture(t, { maxRefreshes: 1 })
  await h.run()
  await h.tick()
  assert.equal(h.calls.length, 1)
  assert.equal(h.report().recent.at(-1).reason, 'compact-scheduled')
  h.route.abort()
  await h.tick()
  assert.equal(h.summaries.length, 0)
})

test('warm pricing distinguishes short and long contexts, free reads and expensive summaries', async () => {
  const { estimateCompaction } = await import('../lib/prompt-cache/compaction.js')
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

test('forecast excludes tools, remembers activity past 30 minutes and resets after a day', async t => {
  const h = compactFixture(t, { compaction: { mode: 'auto', budget: 1 } })
  await h.run()
  await h.run(request(), chunks(usage, 'tool-calls'))
  await h.run()
  const latest = () => h.report().recent.filter(r => r.followups !== undefined).at(-1)
  assert.equal(latest().followups, 1)
  for (let i=0; i<12; i++) await h.run()
  assert.equal(latest().followups, 10)
  assert.equal(latest().reason, 'compact-scheduled')
  await h.tick(1800001)
  await h.run()
  assert.ok(latest().followups > 0)
  await h.tick(86400001)
  await h.run()
  assert.equal(latest().followups, 0)
  assert.equal(latest().reason, 'compact-followups')
})

test('decision rechecks forecast when the timer fires', async t => {
  const h = compactFixture(t, { compaction: { mode: 'auto', budget: 1 } })
  h.binding.ttlMs = 2400000
  for (let i=0; i<8; i++) await h.run()
  assert.equal(h.report().recent.at(-1).reason, 'compact-scheduled')
  await h.tick(2000000)
  assert.equal(h.summaries.length, 0)
  assert.equal(h.report().recent.at(-2).reason, 'compact-followups')
})

function earlyFixture(t, policy = {}, options = {}, features) {
  const h = compactFixture(t, {
    routes: [{ ...rate, refresh: false }],
    compaction: { early: true, mode: 'auto', budget: 1, earlyMinTokens: 9000, earlyIdleMs: 500, ...policy },
    ...options,
  }, features)
  h.agent.session.requestContext = () => ({ provider: 'p', model: 'm', contextWindow: 1000000 })
  h.prime = async (n=9) => { for (let i=0;i<n;i++) await h.run() }
  return h
}

test('early compaction requires no expiry, replay binding, renewal or pressure threshold', async t => {
  const h = earlyFixture(t)
  h.adapter.bindRequest = () => assert.fail('must not bind a replay')
  await h.prime()
  assert.equal(h.report().recent.at(-1).reason, 'compact-scheduled')
  await h.tick(499)
  assert.equal(h.summaries.length, 0)
  await h.tick(1)
  assert.equal(h.summaries.length, 1)
  const { totals, recent } = h.report()
  assert.ok(recent.some(r => r.early && r.reason === 'compact-done'))
  assert.equal(totals.compaction.requests, 1)
  assert.equal(totals.cache_warm.requests, 0)
  assert.equal(h.calls.length,0)
})

for (const [reason, policy, count, options] of [
  ['short', { earlyMinTokens: 9100 }, 9],
  ['inactive', { expectedFollowups: 100 }, 2],
  ['inactive', { expectedFollowups: 0 }, 9],
  ['budget', { budget: 0 }, 9],
  ['budget', { budget: 0.01 }, 9],
  ['observe', {}, 9, { mode: 'monitor' }],
  ['observe', { mode:'observe' }, 9],
  ['followups', {}, 9, { routes:[{ ...rate, refresh:false, output:100 }] }],
]) test('early skips ' + reason + JSON.stringify(policy), async t => {
  const h = earlyFixture(t,policy,options)
  await h.prime(count)
  await h.tick()
  assert.equal(h.summaries.length,0)
  assert.ok(h.report().recent.some(r=>r.early && r.reason==='compact-'+reason))
})

for (const event of ['llm/adapters-updated','credentials/reference-updated','credentials/record-updated','agent/inbox/inserted']) {
  test('early timer aborts on ' + event, async t => {
    const h = earlyFixture(t)
    await h.prime()
    assert.equal(h.report().recent.at(-1).reason,'compact-scheduled')
    h.handlers[event]({agent:h.agent})
    await h.tick()
    assert.equal(h.summaries.length,0)
  })
}
test('early compaction takes precedence over a pending renewal and rechecks cost', async t => {
  const h = earlyFixture(t,{}, {routes:[rate],maxRefreshes:1})
  await h.prime()
  assert.equal(h.report().recent.at(-1).reason,'compact-scheduled')
  h.engine.config.maxTokens = 8000
  await h.tick()
  assert.equal(h.summaries.length,0)
  assert.equal(h.calls.length,0)
})

test('early cap limits only the plugin summary with DSH default headroom', async t => {
  const h = earlyFixture(t, { earlyMaxTokens: 512 })
  h.engine.config.maxTokens = 65536
  const opts = { ...request(), purpose: 'compaction', maxTokens: 65536, signal: new AbortController().signal }
  await h.run(opts)
  assert.equal(opts.maxTokens, 65536)
  const dispatched = []
  h.engine.compactNow = async (agent, signal) => {
    const call = { ...opts, signal }
    await Array.fromAsync(h.handlers['llm/stream'](call, () => {
      dispatched.push(call.maxTokens)
      return chunks()
    }))
    return {}
  }
  await h.prime()
  await h.tick()
  assert.deepEqual(dispatched, [512])
  assert.equal(h.report().totals.compaction.requests, 1)
  assert.equal(h.engine.config.maxTokens, 65536)
})

test('legacy daily cap no longer blocks compression and the per-request limit still applies', async t => {
  const h = earlyFixture(t, { dailyBudget: 0 })
  await h.prime()
  await h.tick()
  assert.equal(h.summaries.length, 1)
  assert.equal(Object.hasOwn(h.report(), 'compressionBudget'), false)
})

for (const [scenario, settings, expected] of [
  ['default policy', {}, 0],
  ['repeated tool reads', { earlyToolReads: true }, 1],
  ['interrupted', { earlyToolReads: true }, 0],
  ['no tool reuse', { earlyToolReads: true }, 0],
  ['fixed override', { earlyToolReads: true, expectedFollowups: 5 }, 0],
  ['single summary budget', { earlyToolReads: true, budget: 0.01 }, 0],
]) test('early request after the idle forecast falls from six to five: '+scenario, async t => {
  const h = earlyFixture(t, { earlyIdleMs: 60000, ...settings })
  for (let i=0; i<7; i++) {
    h.handlers['session/event'](h.agent.session, { type:'turn/start' })
    if (scenario !== 'no tool reuse') await h.run(request(), chunks(usage, 'tool-calls'))
    await h.run()
  }
  if (scenario === 'interrupted') h.handlers['agent/inbox/inserted']({agent:h.agent})
  await h.tick(60000)
  assert.equal(h.summaries.length,expected)
  if (expected) {
    const row = h.report().compression.rows.find(r=>r.sent)
    assert.deepEqual([row.activityTurns,row.followups,row.toolReads],[6,5,1])
  }
})

test('tool observation rechecks at idle, excludes cancelled timers and never pays', async t => {
  const h = earlyFixture(t, { earlyToolReads:true, mode:'observe', earlyIdleMs:60000 }, {mode:'monitor'})
  const complete = async () => {
    await h.run(request(), chunks(usage,'tool-calls'))
    await h.run()
  }
  for (let i=0;i<7;i++) await complete()
  const rows = () => h.report().compression.rows.filter(r=>r.toolObservation)
  assert.equal(rows().length,6)
  h.handlers['agent/inbox/inserted']({agent:h.agent})
  await h.tick(60000)
  assert.equal(rows().length,6)
  await complete()
  await h.tick(60000)
  assert.equal(rows().length,7)
  assert.equal(rows()[0].reason,'compact-observe')
  assert.equal(rows()[0].sent,false)
  assert.equal(rows()[0].simulation.requests,0)
  await complete()
  const prior = rows().find(r => r.reason === 'compact-observe')
  assert.equal(prior.actual,1)
  assert.equal(prior.simulation.reads,18000)
  assert.equal(prior.simulation.requests,2)
  assert.ok(Number.isFinite(prior.simulation.net))
  assert.ok(h.report().compression.rows.filter(r=>r.reason==='compact-scheduled').every(r=>!r.simulation))
  assert.equal(h.summaries.length,0)
  assert.equal(h.calls.length,0)
  assert.equal(h.report().compression.periods[1].net,null)
})

test('observe counts the extra tool-read opportunity only after the idle delay', async t => {
  const h = earlyFixture(t, { earlyToolReads:true, mode:'observe', earlyIdleMs:60000 }, {mode:'monitor'})
  for (let i=0;i<7;i++) {
    await h.run(request(),chunks(usage,'tool-calls'))
    await h.run()
  }
  await h.tick(60000)
  const [r] = h.report().compression.rows
  assert.deepEqual([r.reason,r.toolObservation,r.toolReads,r.sent],['compact-observe',true,1,false])
  assert.equal(h.summaries.length,0)
  assert.equal(h.report().totals.compaction.requests,0)
})

test('a missing preset engine after idle never falls back to a direct engine', async t => {
  const h = earlyFixture(t)
  h.adapter.composedPreset = () => 'standard'
  h.adapter.serviceFor = (agent, name) => agent === h.agent && name === 'compaction' ? h.engine : undefined
  await h.prime()
  assert.equal(h.report().recent.at(-1).reason, 'compact-scheduled')
  h.adapter.serviceFor = () => undefined
  await h.tick()
  assert.equal(h.summaries.length, 0)
  assert.ok(h.report().compression.rows.some(r => r.reason === 'compact-service' &&
    r.span === 9000 && r.cacheReadTokens === 9000 && r.cacheWriteTokens === 50))
})

test('break-even observation waits for idle, respects cancellation and does not change paid gates', async t => {
  const h = earlyFixture(t, { mode:'observe', observeBreakEven:true, earlyMaxTokens:64 }, {mode:'monitor'})
  await h.prime(5)
  assert.equal(h.report().recent.at(-1).reason,'compact-scheduled')
  h.handlers['agent/inbox/inserted']({agent:h.agent})
  await h.tick()
  assert.ok(!h.report().compression.rows.some(r=>r.reason==='compact-observe'))
  await h.run()
  await h.tick()
  const [r] = h.report().compression.rows
  assert.equal(r.reason,'compact-observe')
  assert.ok(r.observedMinTurns < 6 && r.activityTurns < 6)
  assert.equal(r.sent,false)
  assert.equal(h.summaries.length,0)
  assert.equal(h.calls.length,0)
})

function cacheSwitches() {
  const flags = { promptCacheEnabled: true }
  let notify
  return {
    enabled: key => flags[key] ?? false,
    subscribe(cb) { notify = cb; cb(); return () => {} },
    set(key, value) { flags[key] = value; notify() },
  }
}

test('automatic renewal requires opt-in even on verified routes and revocation cancels timers', async t => {
  const switches = cacheSwitches()
  const h = setup(t, config, switches)
  await h.run()
  await h.tick()
  assert.equal(h.report().mode, 'monitor')
  assert.equal(h.calls.length, 0)
  switches.set('promptCacheAutoRenew', true)
  await h.run()
  switches.set('promptCacheAutoRenew', false)
  await h.tick()
  assert.equal(h.calls.length, 0)
  switches.set('promptCacheAutoRenew', true)
  await h.run()
  await h.tick()
  assert.equal(h.calls.length, 1)
  assert.equal(h.report().compaction, 'off')
})

test('monitor supports independent early compression opt-in and revocation returns to observe', async t => {
  const switches = cacheSwitches()
  const h = earlyFixture(t, { mode: 'observe' }, { mode: 'monitor' }, switches)
  assert.equal(h.report().compaction, 'off')
  switches.set('cacheObserve', true)
  await h.prime()
  await h.tick()
  assert.equal(h.report().compaction, 'observe')
  assert.equal(h.summaries.length, 0)
  switches.set('promptCacheAutoCompact', true)
  assert.equal(h.report().compaction, 'auto')
  await h.run()
  switches.set('promptCacheAutoCompact', false)
  await h.tick()
  assert.equal(h.report().compaction, 'observe')
  assert.equal(h.summaries.length, 0)
  switches.set('promptCacheAutoCompact', true)
  await h.run()
  await h.tick()
  assert.equal(h.summaries.length, 1)
  assert.equal(h.calls.length, 0)
})

test('live cache settings stop diagnostics and revalidate the minimum length of pending jobs', async t => {
  const switches = cacheSwitches()
  const options = { compressionTokens: 9000 }
  switches.option = key => options[key]
  const h = earlyFixture(t, {}, { mode: 'monitor' }, switches)
  await h.run()
  assert.equal(h.report().totals.normal.misses, 0)
  switches.set('cacheDiagnostics', true)
  switches.set('promptCacheAutoCompact', true)
  await h.prime()
  assert.ok(h.report().totals.normal.misses > 0)
  assert.equal(h.report().recent.at(-1).reason, 'compact-scheduled')
  options.compressionTokens = 32000
  switches.set('cacheDiagnostics', false)
  await h.tick()
  await h.run()
  await h.tick()
  assert.equal(h.summaries.length, 0)
  assert.ok(h.report().recent.some(r => r.reason === 'compact-short'))
})
