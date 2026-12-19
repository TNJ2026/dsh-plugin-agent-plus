import { promptSection } from '../lib/prompt-cache/section.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { installPromptCache } from '../lib/prompt-cache/index.js'

const root = resolve(process.env.DSH_ROOT ?? '../deepseek-harness', 'packages/llm')
const runtime = resolve(root, 'llm/lib/index.js')
const deepseek = resolve(root, 'llm-deepseek/lib/index.js')
test('DSH Messages loopback preserves the wire prefix, caps replay and observes disjoint usage', {
  skip: !existsSync(runtime) || !existsSync(deepseek) ? 'requires built DSH_ROOT' : false, timeout: 6000,
}, async t => {
  const { Context } = await import(createRequire(runtime).resolve('@deepseek-ai/cordis'))
  const { default: LlmRuntime, createUserMessage, createDeveloperMessage } = await import(runtime)
  const { DeepSeekAdapter, resolveAdapterOptions } = await import(deepseek)
  const ctx = new Context()
  const requests = []
  const model = 'deepseek-v4-flash'
  const provider = 'deepseek-official'
  const server = createServer(async (req, res) => {
    const parts = []
    for await (const part of req) parts.push(part)
    requests.push({ path: req.url, key: req.headers['x-api-key'], beta: req.headers['anthropic-beta'], body: JSON.parse(Buffer.concat(parts)) })
    res.setHeader('content-type', 'text/event-stream')
    res.end([
      { type: 'message_start', message: { id: 'msg_1', model, usage: {
        input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 9000, cache_creation_input_tokens: 5,
      } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ].map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join(''))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => { server.close(); await ctx.fiber.dispose() })
  const baseURL = 'http://127.0.0.1:' + server.address().port + '/anthropic'
  const adapter = new DeepSeekAdapter({
    options: () => resolveAdapterOptions({ baseURL }),
    resolveAuth: async () => ({ headers: { 'x-api-key': 'fixture' } }),
    resolveUserId: () => 'test-user',
    prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
  })
  await ctx.plugin(LlmRuntime)
  ctx.llm.registerAdapter([provider], adapter)
  const agent = { session: { id: 's', header: {} }, status: 'idle' }
  const tools = [{ name: 'example', description: 'test', parameters: { type: 'object', properties: {} } }]
  const added = { name: 'search', description: 'lookup', parameters: {} }
  const update = createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', toolName: 'search' }] })
  const options = { provider, model, sessionId: 's', system: 'test system', tools: [...tools, added],
    toolHistory: { tools, updates: [{ messageId: update.id, additions: [added] }] },
    messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }), update] }
  const run = () => Array.fromAsync(ctx.llm.stream(options))
  const baseline = await run()
  assert.equal(baseline.at(-1).reason.kind, 'stop', JSON.stringify(baseline))
  const monitor = installPromptCache(ctx, { mode: 'monitor' })
  ctx.emit('agent/created', { agent })
  assert.deepEqual(await run(), baseline)
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[1], requests[0])
  assert.equal(monitor.report().totals.normal.measuredPromptTokens, 9017)
  monitor.stop()
  // Dedicated test context, fixed local endpoint and synthetic credential.
  ctx.provide('agentPlusCacheReplay', { bindRequest: () => ({
    verified: true, ttlMs: 600, signal: new AbortController().signal, current: () => true,
    stream: request => ctx.llm.stream(request),
  }) })
  const cache = installPromptCache(ctx, { mode: 'refresh', maxRefreshes: 1, budget: 1,
    routes: [{ provider, model, refresh: true, version: 'test', input: 1, read: 0.01, write: 1, output: 1, fee: 0 }] })
  ctx.emit('agent/created', { agent })
  await run()
  await new Promise(resolve => setTimeout(resolve, 800))
  const { totals, recent } = cache.report()
  assert.equal(totals.cache_warm.measuredPromptTokens, 9017, JSON.stringify(recent))
  assert.equal(totals.normal.requests, 1)
  assert.equal(requests.length, 4)
  assert.equal(requests[3].key, 'fixture')
  assert.ok(requests[3].body.tools.some(tool => tool.name === 'search'))
  assert.ok(requests[3].body.system)
  assert.deepEqual(requests[3], { ...requests[2], body: { ...requests[2].body, max_tokens: 1 } })

  cache.stop()
  // Compare actual Messages serialization across two approved memory revisions.
  const snapshot = { enabled: true, soul: 'Analyst', user: 'concise', guidance: 'Always verify previous decisions.' }
  const versions = []
  for (const stableGuidance of [false, true]) {
    for (const memory of ['alpha', 'beta']) {
      const system = promptSection({ ...snapshot, stableGuidance, memory })
      await Array.fromAsync(ctx.llm.stream({ ...options, system }))
      const body = requests.at(-1).body
      assert.deepEqual(body.tools, requests[0].body.tools)
      assert.deepEqual(body.messages, requests[0].body.messages)
      const text = JSON.stringify(body.system)
      for (const value of [snapshot.soul, snapshot.guidance, snapshot.user, memory]) assert.ok(text.includes(value))
      versions.push(text)
    }
  }
  function common(a, b) {
    let i = 0
    while (i < a.length && a[i] === b[i]) i++
    return i
  }
  const before = common(versions[0], versions[1])
  const after = common(versions[2], versions[3])
  t.diagnostic('Shared serialized system prefix: ' + before + ' → ' + after + ' characters')
  assert.ok(after >= before + snapshot.guidance.length)
  const liveCache = installPromptCache(ctx, { mode: 'refresh', maxRefreshes: 1, budget: 1,
    routes: [{ provider, model, refresh: true, version: 'test', input: 1, read: 0.01, write: 1, output: 1, fee: 0 }] })
  const load = name => import(createRequire(deepseek).resolve('@deepseek-ai/dsh-' + name))
  for (const name of ['session-store', 'session-data-persisted', 'session-projection', 'system-prompt', 'tools',
    'tool-registry-native', 'agent', 'agent-loop']) {
    const mod = await load(name)
    await ctx.plugin(mod.default ?? mod, name === 'agent-loop' ? { agents: [] } : undefined)
  }
  const live = await ctx.agentLoop.create('live', { provider, model })
  live.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }))
  await live.whenIdle()
  await new Promise(resolve => setTimeout(resolve, 800))
  assert.equal(requests.length, 10, JSON.stringify(liveCache.report().recent))
  assert.equal(requests[9].body.max_tokens, 1)
  assert.deepEqual(requests[9].body.messages, requests[8].body.messages)
  assert.equal(live.session.snapshotEvents().filter(e => e.type === 'assistant/message').length, 1)
})

const enginePath = resolve(root, '../compaction/compaction-basic/lib/index.js')
const registryPath = resolve(root, '../preset/agent-preset-registry/lib/index.js')
for (const mode of ['expiry','early','preset']) test(mode + ' ' + 'P2 real DSH maintenance aborts on queued input, preserves history and processes the followup', {
  skip: !existsSync(enginePath) || (mode === 'preset' && !existsSync(registryPath)) ? 'requires built DSH_ROOT' : false, timeout: 6000,
}, async t => {
  const early = mode !== 'expiry'
  const load = name => import(createRequire(enginePath).resolve('@deepseek-ai/' + name))
  const { Context } = await load('cordis')
  const { mountAgentLoopTestDependencies } = await load('dsh-agent-loop-testkit')
  const { LlmAdapter, createUserMessage } = await load('dsh-llm')
  const { BasicCompactionEngine } = await import(enginePath)
  const ctx = new Context()
  const entered = Promise.withResolvers()
  const provider = 'fixture', model = 'local'
  class Adapter extends LlmAdapter {
    async resolveModel() { return { provider, id: model, name: model, context: { contextWindow: 100000 } } }
    async *stream(options) {
      if (options.purpose === 'compaction') {
        entered.resolve(options.signal)
        await once(options.signal, 'abort')
        options.signal.throwIfAborted()
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'answer' } }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 9500 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin((await load('dsh-agent-loop')).default, { agents: [] })
  await ctx.plugin((await load('dsh-token-meter')).default)
  ctx.llm.registerAdapter([provider], new Adapter())
  if (mode === 'preset') {
    const presetLoad = name => import(createRequire(registryPath).resolve('@deepseek-ai/' + name))
    ctx.baseUrl = pathToFileURL(registryPath).href
    await ctx.plugin((await presetLoad('cordis-plugin-loader')).default)
    ctx.loader.builtins.group = (await presetLoad('cordis-plugin-group')).default
    await ctx.plugin((await import(registryPath)).default, { default:'standard' })
    await ctx.plugin({ inject:['agentPresets'], async *apply(child) {
      yield await child.agentPresets.register({ id:'standard', plugins:[
        { name:'cordis:group', group:true, isolate:{ compaction:true },
          config:[{ name:pathToFileURL(enginePath).href, config:{auto:false,maxTokens:128} }] },
      ] })
    } })
  } else new BasicCompactionEngine(ctx, { auto: false, maxTokens: 128 })
  if (!early) ctx.provide('agentPlusCacheReplay', { bindRequest: () => ({
    verified: true, ttlMs: 600, signal: new AbortController().signal, current: () => true,
    stream() { assert.fail('unexpected renewal') },
  }) })
  const cache = installPromptCache(ctx, { mode: 'refresh', maxRefreshes: 0,
    routes: [{ provider, model, refresh: !early, input: 1, read: 0.01, write: 1, output: 1, fee: 0, version: 'test' }],
    compaction: { early, earlyIdleMs: 500, earlyMinTokens: 5000, earlyMinTurns: 1, expectedFollowups: 50, mode: 'auto', threshold: 0.01, budget: 1 } })
  t.after(async () => { cache.stop(); await ctx.fiber.dispose() })
  const agent = await ctx.agentLoop.create('compact-cancel', { provider, model })
  if (mode === 'preset') {
    await ctx.agentPresets.mount(agent.ctx)
    assert.equal(ctx.get('compaction'),undefined)
    assert.equal(agent.ctx.get('compaction'),undefined)
    assert.ok(ctx.agentPresets.serviceFor(agent,'compaction') instanceof BasicCompactionEngine)
  }
  const send = text => agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
  send('start')
  await agent.whenIdle()
  send('synthetic '.repeat(3500))
  await agent.whenIdle()
  const timeout = new Promise((_, reject) => setTimeout(() => reject(Error(cache.report().recent.map(r => r.reason).join(','))), 2500).unref())
  const signal = await Promise.race([entered.promise, timeout])
  send('next turn')
  await agent.whenIdle()
  assert.ok(signal.aborted)
  const messages = JSON.stringify(agent.session.deriveMessages())
  assert.match(messages, /synthetic/)
  assert.match(messages, /next turn/)
  assert.ok(cache.report().recent.some(r => r.reason === 'compact-cancelled'))
  assert.equal(cache.report().totals.normal.requests, 3)
})
