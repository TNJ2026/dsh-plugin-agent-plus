import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { installPromptCache } from '../lib/prompt-cache/index.js'

const root = resolve(process.env.DSH_ROOT ?? '../deepseek-harness', 'packages/llm')
const runtime = resolve(root, 'llm/lib/index.js')
const deepseek = resolve(root, 'llm-deepseek/lib/index.js')
test('DSH Messages loopback preserves the wire request and ignores retired maintenance settings', {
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
  // Legacy paid settings and a replay binding must be inert.
  ctx.provide('agentPlusCacheReplay', { bindRequest: () => assert.fail('retired replay binding') })
  const liveCache = installPromptCache(ctx, { mode: 'refresh', maxRefreshes: 1, budget: 1,
    compaction: { mode: 'auto', early: true, budget: 1, earlyIdleMs: 500 },
    routes: [{ provider, model, refresh: true, version: 'test', input: 1, read: 0.01, write: 1, output: 1, fee: 0 }] })
  ctx.emit('agent/created', { agent })
  await run()
  await new Promise(resolve => setTimeout(resolve, 800))
  assert.equal(requests.length, 3)
  assert.deepEqual(requests[2], requests[0])
  assert.equal(liveCache.report().mode, 'monitor')
  assert.equal(liveCache.report().totals.cache_warm.requests, 0)
  assert.equal(liveCache.report().totals.compaction.requests, 0)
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
  assert.equal(requests.length, 4, JSON.stringify(liveCache.report().recent))
  assert.equal(liveCache.report().totals.normal.requests, 2)
  assert.equal(live.session.snapshotEvents().filter(e => e.type === 'assistant/message').length, 1)
})
