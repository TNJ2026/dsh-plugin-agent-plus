import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { toolGuard } from '../lib/cli-tools.js'
import { openCodex } from '../lib/codex-adapter.js'
import { codexProvider, startServer } from '../lib/codex-server.js'

function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'agent-plus-codex-'))
  const binary = join(cwd, 'mock-codex')
  const log = join(cwd, 'rpc.log')
  copyFileSync(new URL('./fixtures/codex-cli.fixture', import.meta.url), binary)
  chmodSync(binary, 0o700)
  process.env.DSH_CODEX_TEST_LOG = log
  const frames = () => readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse)
  t.after(() => {
    delete process.env.DSH_CODEX_TEST_LOG
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
  })
  const records = { threads: new Map(), catalog: new Map() }
  const item = { id: crypto.randomUUID(), phase: 'ready', enabled: true }
  const managed = { toolDenied: (owner, name) => owner.deny?.includes(name), bySession: sid => ['primary', 'aux'].includes(sid) ? item : undefined, validReady: () => true }
  async function boot(start = signal => startServer(signal, binary), toolLimits) {
    let adapter, fetch, release
    const ctx = {
      storageDomain: { open: spec => ({ close() {}, table: name => ({
        put(key, value) { records[name].set(key, spec.tables[name].valueSchema.parse(value)) },
        get: key => records[name].get(key),
      }) }) },
      inject: (_, cb) => { release = cb({ llm: { registerAdapter: (providers, value) => {
        assert.deepEqual(providers, [codexProvider])
        adapter = value
        return () => {}
      } } }) },
    }
    const bridge = await openCodex(ctx, managed, start, toolLimits)
    bridge.registerRoute({ connection: { fetch: { register: route => { fetch = route.fetch } } } })
    const connect = async () => {
      const response = await fetch(new Request('http://localhost/', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'connect' }),
      }))
      assert.equal(response.status, 200)
      return response.json()
    }
    async function run(id, text, extra = {}) {
      const signal = extra.signal ?? AbortSignal.timeout(5000)
      const message = { role: 'user', id: crypto.randomUUID(), content: [{ type: 'text', text }] }
      bridge.capture(signal, { id, header: { cwd } }, item, [message], 'ROLE_MARKER')
      const call = await adapter.prepareCall(codexProvider, 'codex-test')
      return Array.fromAsync(call.stream({ model: 'codex-test', reasoningEffort: 'high', signal, sessionId: id,
        messages: [{ role: 'user', id: 'past', content: [{ type: 'text', text: 'PRIVATE_HISTORY' }] }, message], ...extra }))
    }
    async function tools(signal = AbortSignal.timeout(5000), text = 'TOOLS') {
      const session = { id: 'primary', header: { cwd } }
      const messages = [{ role: 'user', id: 'prompt', content: [{ type: 'text', text }] }]
      const call = await adapter.prepareCall(codexProvider, 'codex-test')
      async function step(result) {
        if (result) messages.push(result)
        bridge.capture(signal, session, item, result ? [] : messages.slice(), 'ROLE_MARKER')
        return Array.fromAsync(call.stream({ signal, sessionId: session.id, model: 'codex-test', messages,
          tools: ['read', 'write'].map(name => ({ name, description: name, parameters: { type: 'object' } })) }))
      }
      return { step, end: () => bridge.endTurn(session) }
    }
    return { run, connect, tools, close: async () => { release(); await bridge.close() } }
  }
  return { boot, records, item, binary, frames }
}

test('Codex uses private persistent threads, streams new text and rejects native approvals', async t => {
  const { boot, records, frames, item } = setup(t)
  let bridge = await boot()
  t.after(() => bridge.close())
  const result = await bridge.connect()
  assert.equal(result.models.length, 1)
  assert.equal(result.models[0].reasoning.efforts[0].id, 'high')
  assert.doesNotMatch(JSON.stringify(result), /private@example/)
  const reply = await bridge.run('primary', 'first')
  assert.equal(reply.filter(e => e.type === 'text-delta').map(e => e.text).join(''), 'CODEX_OK')
  assert.equal(reply.at(-2).block.text, 'CODEX_OK')
  assert.equal(reply.at(-1).type, 'finish')
  const primary = records.threads.get('primary')
  await bridge.close()
  bridge = await boot()
  await bridge.run('primary', 'second')
  await bridge.run('aux', 'third')
  assert.notEqual(records.threads.get('aux').threadId, primary.threadId)
  const calls = frames()
  assert.ok(calls.some(e => e.id === 999 && e.error))
  assert.equal(calls.filter(e => e.method === 'thread/start').length, 2)
  const resume = calls.find(e => e.method === 'thread/resume')
  assert.equal(resume.params.threadId, primary.threadId)
  assert.equal(resume.params.config.mcp_servers.test.enabled, false)
  assert.match(resume.params.developerInstructions, /ROLE_MARKER/)
  for (const { params } of calls.filter(e => ['thread/start', 'thread/resume'].includes(e.method))) {
    assert.equal(params.sandbox, 'read-only')
    assert.equal(params.approvalPolicy, 'never')
    assert.match(params.developerInstructions, /DSH separately controls tool permissions/)
    assert.match(params.developerInstructions, /dsh_tools.*dsh_call.*edit or write/)
    assert.match(params.developerInstructions, /DSH catalog and actual tool results before reporting a permission blocker/)
    assert.match(params.developerInstructions, /Respect denials/)
  }
  const turns = calls.filter(e => e.method === 'turn/start')
  assert.deepEqual(turns.map(e => e.params.input[0].text), ['first', 'second', 'third'])
  assert.equal(turns[0].params.effort, 'high')
  assert.deepEqual(turns[0].params.sandboxPolicy, { type: 'readOnly', networkAccess: false })
  assert.doesNotMatch(JSON.stringify(calls), /PRIVATE_HISTORY/)
  await assert.rejects(bridge.run('other', 'foreign'), /智能体会话/)
  await assert.rejects(bridge.run('primary', 'review', { purpose: 'summary' }), /智能体会话/)
  item.id = crypto.randomUUID()
  await assert.rejects(bridge.run('primary', 'changed'), /归属/)
})

test('Codex interrupts a pending turn and prevents concurrent writes to one conversation', async t => {
  const { boot, frames } = setup(t)
  const bridge = await boot()
  t.after(() => bridge.close())
  await bridge.connect()
  const controller = new AbortController()
  const waiting = bridge.run('primary', 'WAIT', { signal: controller.signal })
  const until = async predicate => {
    for (let n = 0; n < 150; n++) {
      if (frames().some(predicate)) return
      await delay(20)
    }
    assert.fail('missing protocol message')
  }
  await until(e => e.method === 'turn/start')
  await assert.rejects(bridge.run('primary', 'duplicate'), /仍在运行/)
  controller.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  await until(e => e.method === 'turn/interrupt' && e.params.turnId === 'turn-1')
})

test('Codex fails closed on unsafe sandbox or enabled MCP', async t => {
  const { boot } = setup(t)
  const first = await boot()
  await first.connect()
  await first.close()
  for (const type of ['dangerFullAccess', 'readOnly']) {
    const bridge = await boot(() => ({
      initialize() {}, close() {},
      call(method) {
        if (method === 'config/read') return { config: {} }
        if (method === 'thread/start') return { thread: { id: 'id' }, sandbox: { type, networkAccess: false }, modelProvider: 'openai', approvalPolicy: 'never' }
        if (method === 'mcpServerStatus/list') return { data: [{ runtimeStatus: 'connected' }] }
        assert.fail(method)
      },
    }))
    await assert.rejects(bridge.run('primary', 'secret'), /只读权限|MCP/)
    await bridge.close()
  }
})

test('dynamic tools use native DSH steps, filter the catalog and relay the exact success or denial', async t => {
  const { boot, frames, item } = setup(t)
  item.deny = ['write']
  const bridge = await boot()
  t.after(() => bridge.close())
  await bridge.connect()
  const { step } = await bridge.tools()
  const first = await step()
  assert.equal(first.at(-1).reason.kind, 'tool-calls')
  const block = first.at(-2).block
  assert.equal(block.type, 'tool-call')
  assert.equal(block.name, 'read')
  assert.equal(JSON.parse(block.arguments).file_path, 'demo')
  const result = (toolCallId, text, isError) => ({ role: 'tool', toolCallId, isError, content: [{ type: 'text', text }] })
  const second = await step(result(block.id, 'SAFE_RESULT', false))
  const again = second.at(-2).block
  assert.notEqual(block.id, again.id)
  assert.equal(JSON.parse(again.arguments).file_path, 'again')
  const completed = await step(result(again.id, 'USER_DENIED', true))
  assert.equal(completed.at(-1).reason.kind, 'stop')
  const calls = frames()
  assert.equal(calls.filter(e => e.method === 'turn/start').length, 1)
  assert.ok(calls.some(e => e.id === 888 && e.error))
  assert.deepEqual(calls.find(e => e.method === 'thread/start').params.dynamicTools.map(t => t.name), ['dsh_tools', 'dsh_call'])
  const replies = calls.filter(e => e.id === 800).map(e => e.result)
  assert.deepEqual(replies.map(r => r.success), [true, true, false, false, false, true, false])
  assert.deepEqual(JSON.parse(replies[0].contentItems[0].text), ['read'])
  assert.equal(replies[5].contentItems[0].text, 'SAFE_RESULT')
  assert.equal(replies[6].contentItems[0].text, 'USER_DENIED')
})

test('Codex completes a turn with more than 128 DSH tool executions', async t => {
  const { boot } = setup(t)
  const bridge = await boot()
  t.after(() => bridge.close())
  await bridge.connect()
  const { step } = await bridge.tools(undefined, 'LONG_TOOLS')
  let events = await step()
  for (let i = 0; i < 130; i++) {
    const block = events.at(-2).block
    assert.equal(block.name, 'read')
    events = await step({ role: 'tool', toolCallId: block.id, content: [{ type: 'text', text: 'ok' }] })
  }
  assert.equal(events.at(-1).reason.kind, 'stop')
})

test('Codex enforces separately configured catalog and execution limits across steps', async t => {
  const { boot } = setup(t)
  const bridge = await boot(undefined, { cliMaxToolCalls: 1, cliMaxToolQueries: 2 })
  t.after(() => bridge.close())
  await bridge.connect()
  const { step } = await bridge.tools(undefined, 'LONG_TOOLS')
  const block = (await step()).at(-2).block
  assert.equal(block.name, 'read')
  await assert.rejects(step({ role: 'tool', toolCallId: block.id, content: [] }), /Codex 单轮工具调用已达上限（1 次）/)
  const next = await bridge.tools(undefined, 'LONG_TOOLS')
  assert.equal((await next.step()).at(-2).block.name, 'read')
  next.end()
})

test('CLI guards bound both budgets and reject duplicate IDs across tool types', () => {
  const guard = toolGuard('Claude')
  for (let i = 0; i < 1024; i++) {
    guard({ tool: 'dsh_tools', callId: 'query-' + i })
    guard({ tool: 'dsh_call', callId: 'action-' + i })
  }
  assert.throws(() => guard({ tool: 'dsh_call', callId: 'query-0' }), /工具请求 ID 重复/)
  assert.throws(() => guard({ tool: 'dsh_tools', callId: 'query-extra' }), /查询已达上限（1024 次）/)
  assert.throws(() => guard({ tool: 'dsh_call', callId: 'action-extra' }), /调用已达上限（1024 次）/)
})

test('missing results, cancellation and early turn end release suspended Codex calls', async t => {
  const { boot, frames } = setup(t)
  const bridge = await boot()
  t.after(() => bridge.close())
  await bridge.connect()
  const missing = await bridge.tools()
  await missing.step()
  await assert.rejects(missing.step({ role: 'tool', toolCallId: 'wrong', content: [] }), /结果缺失/)
  const controller = new AbortController()
  const cancelled = await bridge.tools(controller.signal)
  await cancelled.step()
  controller.abort()
  const stopped = await bridge.tools()
  await stopped.step()
  stopped.end()
  await bridge.run('primary', 'next')
  assert.equal(frames().filter(e => e.method === 'turn/interrupt').length, 3)
})

test('legacy Codex threads keep their history and cannot acquire tool permissions on resume', async t => {
  const { boot, records, frames } = setup(t)
  const bridge = await boot()
  t.after(() => bridge.close())
  await bridge.connect()
  await bridge.run('primary', 'first')
  const binding = records.threads.get('primary')
  delete binding.dynamic
  await bridge.run('primary', 'next')
  const resume = frames().find(e => e.method === 'thread/resume')
  assert.equal(resume.params.threadId, binding.threadId)
  assert.equal(resume.params.dynamicTools, undefined)
  assert.match(resume.params.developerInstructions, /Do not invoke tools/)
  assert.doesNotMatch(resume.params.developerInstructions, /dsh_call/)
  const { step } = await bridge.tools()
  await assert.rejects(step(), /线程不支持工具/)
})

test('switching Codex agents in one visible chat keeps thread ownership across restart', async t => {
  const { boot, item, frames, records } = setup(t)
  item.direct = true
  const original = item.id
  let bridge = await boot()
  t.after(() => bridge.close())
  await bridge.connect()
  await bridge.run('primary', 'one')
  item.id = crypto.randomUUID()
  await bridge.run('primary', 'two')
  await bridge.close()
  bridge = await boot()
  item.id = original
  await bridge.run('primary', 'three')
  const turns = frames().filter(f => f.method === 'turn/start').map(f => f.params.threadId)
  assert.equal(turns.length, 3)
  assert.notEqual(turns[0], turns[1])
  assert.equal(turns[0], turns[2])
  assert.equal(records.threads.size, 2)
  assert.equal(records.threads.has('primary'), false)
})
