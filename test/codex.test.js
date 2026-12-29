import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { toolGuard } from '../lib/cli-tools.js'
import { openCodex } from '../lib/codex-adapter.js'
import { codexProvider, restrictedFeatures, startServer } from '../lib/codex-server.js'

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
  const workingDirectories = new Map()
  const item = { id: crypto.randomUUID(), phase: 'ready', enabled: true, nativeAccess: 'restricted' }
  const managed = { toolDenied: (owner, name) => owner.deny?.includes(name), bySession: sid => ['primary', 'aux'].includes(sid) ? item : undefined, validReady: () => true }
  async function boot(start = (signal, _, nativeAccess) => startServer(signal, binary, nativeAccess), toolLimits) {
    let adapter, fetch, release
    const ctx = {
      get: name => name === 'workingDirectory' ? { get: session => workingDirectories.get(session.id) } : undefined,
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
      const { onEvent, ...options } = extra
      const signal = options.signal ?? AbortSignal.timeout(5000)
      const message = { role: 'user', id: crypto.randomUUID(), content: [{ type: 'text', text }] }
      bridge.capture(signal, { id, header: { cwd } }, item, [message], 'ROLE_MARKER')
      const call = await adapter.prepareCall(codexProvider, 'codex-test')
      return Array.fromAsync(call.stream({ model: 'codex-test', reasoningEffort: 'high', signal, sessionId: id,
        messages: [{ role: 'user', id: 'past', content: [{ type: 'text', text: 'PRIVATE_HISTORY' }] }, message], ...options }), event => {
        onEvent?.(event)
        return event
      })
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
    return { run, connect, tools, invalidateNativeAccess: bridge.invalidateNativeAccess, revoke: bridge.revoke,
      close: async () => { release(); await bridge.close() } }
  }
  return { boot, records, item, binary, frames, workingDirectories }
}

test('Codex defaults to private read-only threads, disables native tools and rejects native approvals', async t => {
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
  assert.ok(calls.filter(e => e.args).every(e => e.args.includes('sandbox_mode="read-only"') &&
    e.args.includes('web_search="disabled"') && restrictedFeatures.every(name => e.args.includes('features.' + name + '=false'))))
  assert.match(resume.params.developerInstructions, /ROLE_MARKER/)
  for (const { params } of calls.filter(e => ['thread/start', 'thread/resume'].includes(e.method))) {
    assert.equal(params.sandbox, 'read-only')
    assert.equal(params.approvalPolicy, 'never')
    assert.deepEqual(params.config.mcp_servers, { 'user.local': { enabled: false }, workspace: { enabled: false } })
    assert.equal(params.config.web_search, 'disabled')
    assert.ok(restrictedFeatures.every(name => params.config.features[name] === false))
    assert.match(params.developerInstructions, /DSH separately controls bridged tool permissions/)
    assert.match(params.developerInstructions, /Use dsh_tools and dsh_call for actions/)
    assert.match(params.developerInstructions, /Respect denials/)
  }
  const turns = calls.filter(e => e.method === 'turn/start')
  assert.deepEqual(turns.map(e => e.params.input[0].text), ['first', 'second', 'third'])
  assert.equal(turns[0].params.effort, 'high')
  assert.deepEqual(turns[0].params.sandboxPolicy, { type: 'readOnly', networkAccess: false })
  assert.equal(calls.filter(e => e.method === 'mcpServerStatus/list').length, 3)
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
  const started = Promise.withResolvers()
  const waiting = bridge.run('primary', 'WAIT', { signal: controller.signal, onEvent: event => {
    if (event.type === 'text-delta') started.resolve()
  } })
  const until = async predicate => {
    for (let n = 0; n < 150; n++) {
      if (frames().some(predicate)) return
      await delay(20)
    }
    assert.fail('missing protocol message')
  }
  await until(e => e.method === 'turn/start')
  await Promise.race([started.promise, waiting])
  await assert.rejects(bridge.run('primary', 'duplicate'), /仍在运行/)
  controller.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  await until(e => e.method === 'turn/interrupt' && e.params.turnId === 'turn-1')
})

test('Codex fails closed on mismatched sandbox, network, approval policy or MCP runtime status', async t => {
  const { boot, item } = setup(t)
  const first = await boot()
  await first.connect()
  await first.close()
  for (const [nativeAccess, sandbox, approvalPolicy, mcp, error] of [
    ['restricted', { type: 'dangerFullAccess' }, 'never', null, /权限配置校验/],
    ['restricted', { type: 'readOnly', networkAccess: true }, 'never', null, /权限配置校验/],
    ['restricted', { type: 'readOnly', networkAccess: false }, 'on-request', null, /权限配置校验/],
    ['restricted', { type: 'readOnly', networkAccess: false }, 'never', { data: [{ runtimeStatus: 'connected' }] }, /MCP 服务/],
    ['restricted', { type: 'readOnly', networkAccess: false }, 'never', { nextCursor: 'more', data: [] }, /MCP 服务/],
    [undefined, { type: 'readOnly', networkAccess: false }, 'never', null, /权限配置校验/],
  ]) {
    item.nativeAccess = nativeAccess
    const bridge = await boot(() => ({
      initialize() {}, close() {},
      call(method) {
        if (method === 'config/read') return { config: { web_search: 'disabled' } }
        if (method === 'thread/start') return { thread: { id: 'id' }, sandbox, modelProvider: 'openai', approvalPolicy }
        if (method === 'experimentalFeature/list') return { data: [{ name: 'shell_tool', enabled: false }] }
        if (method === 'mcpServerStatus/list') return mcp
        assert.fail(method)
      },
    }))
    await assert.rejects(bridge.run('primary', 'secret'), error)
    await bridge.close()
  }
})

test('Codex fails closed when inherited config leaves native web search or a native feature enabled', async t => {
  const { boot } = setup(t)
  const first = await boot()
  await first.connect()
  await first.close()
  for (const web of ['live', 'disabled']) {
    const bridge = await boot(() => ({
      initialize() {}, close() {},
      call(method) {
        if (method === 'config/read') return { config: { web_search: web } }
        if (method === 'thread/start') return { thread: { id: 'id' }, sandbox: { type: 'readOnly', networkAccess: false },
          modelProvider: 'openai', approvalPolicy: 'never' }
        if (method === 'experimentalFeature/list') return { data: [{ name: 'shell_tool', enabled: true }] }
        assert.fail(method)
      },
    }))
    await assert.rejects(bridge.run('primary', 'secret'), web === 'live' ? /网页搜索/ : /原生工具功能/)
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

test('legacy Codex dynamic=false threads with deny rules are rebuilt restricted with DSH bridge writes', async t => {
  const { boot, records, frames, item } = setup(t)
  item.deny = ['mcp:*']
  const bridge = await boot()
  t.after(() => bridge.close())
  await bridge.connect()
  await bridge.run('primary', 'first')
  const binding = records.threads.get('primary')
  binding.dynamic = false
  delete binding.nativeAccess
  const { step } = await bridge.tools()
  const events = await step()
  const edit = events.at(-2).block
  assert.equal(edit.name, 'write')
  const next = await step({ role: 'tool', toolCallId: edit.id, content: [{ type: 'text', text: 'approved DSH write' }] })
  assert.equal(next.at(-2).block.name, 'read')
  assert.ok(frames().some(frame => frame.result?.success && JSON.stringify(frame.result).includes('approved DSH write')))
  assert.notEqual(records.threads.get('primary').threadId, binding.threadId)
  assert.equal(records.threads.get('primary').nativeAccess, 'restricted')
  assert.ok(!frames().some(frame => frame.method === 'thread/resume'))
  const fresh = frames().filter(frame => frame.method === 'thread/start').at(-1)
  assert.equal(fresh.params.sandbox, 'read-only')
  assert.deepEqual(fresh.params.dynamicTools.map(t => t.name), ['dsh_tools', 'dsh_call'])
})

test('Codex default full access retains dynamic tools and revocation rebuilds primary and auxiliary worktree threads', async t => {
  const { boot, records, frames, item, binary, workingDirectories } = setup(t)
  const bridge = await boot()
  t.after(() => bridge.close())
  await bridge.connect()
  const worktree = join(binary, '..', 'task-worktree')
  workingDirectories.set('aux', worktree)
  // Threads for a worktree are stored apart from the session directory's thread.
  const auxThread = () => [...records.threads.values()].find(entry => entry.cwd === worktree)
  delete item.nativeAccess
  await bridge.run('aux', 'full auxiliary')
  const signal = AbortSignal.timeout(5000)
  const { step } = await bridge.tools(signal)
  const block = (await step()).at(-2).block
  assert.equal(block.name, 'write')
  const primary = records.threads.get('primary')
  const aux = auxThread()
  assert.equal(primary.nativeAccess, 'full')
  const full = frames().filter(frame => frame.method === 'thread/start')
  assert.ok(full.every(f => f.params.sandbox === 'danger-full-access' && f.params.config === undefined))
  const fullArgs = frames().filter(frame => frame.args).at(-1).args
  assert.ok(fullArgs.includes('sandbox_mode="danger-full-access"') && !fullArgs.some(arg => arg.startsWith('features.')))
  assert.deepEqual(frames().filter(f => f.method === 'turn/start').at(-1).params.sandboxPolicy, { type: 'dangerFullAccess' })
  assert.ok(!frames().some(f => f.method === 'mcpServerStatus/list'))
  item.nativeAccess = 'restricted'
  bridge.invalidateNativeAccess(item.id, item.nativeAccess)
  await assert.rejects(step({ role: 'tool', toolCallId: block.id, content: [{ type: 'text', text: 'old result' }] }), /权限已变化/)
  await bridge.run('primary', 'restricted primary')
  await bridge.run('aux', 'restricted auxiliary')
  assert.notEqual(records.threads.get('primary').threadId, primary.threadId)
  assert.notEqual(auxThread().threadId, aux.threadId)
  assert.equal(auxThread().cwd, worktree)
  assert.ok(frames().some(f => f.method === 'thread/start' && f.params.cwd === worktree && f.params.sandbox === 'read-only'))
  assert.ok(!frames().some(frame => frame.method === 'thread/resume'))
  assert.doesNotMatch(JSON.stringify(frames()), /old result/)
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

test('Codex idle timeout refreshes on turn events and pauses over native DSH steps', async t => {
  const { boot, item } = setup(t)
  item.deny = ['write']
  const set = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => set(fn, ms === 1800000 ? 300 : ms, ...args))
  const bridge = await boot()
  t.after(() => bridge.close())
  await bridge.connect()
  assert.equal((await bridge.run('primary', 'HEARTBEAT')).at(-1).reason.kind, 'stop')
  await assert.rejects(bridge.run('primary', 'WAIT'), /响应超时（1800 秒）/)
  const { step } = await bridge.tools()
  let events = await step()
  assert.equal(events.at(-1).reason.kind, 'tool-calls')
  await delay(450)
  for (let i = 0; i < 2; i++) {
    const block = events.at(-2).block
    assert.equal(block.name, 'read')
    events = await step({ role: 'tool', toolCallId: block.id, content: [{ type: 'text', text: 'approved' }] })
  }
  assert.equal(events.at(-1).reason.kind, 'stop')
})

test('Codex owner revocation interrupts a silent native turn promptly', async t => {
  const { boot, frames, item } = setup(t)
  const bridge = await boot()
  t.after(() => bridge.close())
  await bridge.connect()
  const started = Promise.withResolvers()
  const waiting = bridge.run('primary', 'WAIT', { signal: AbortSignal.timeout(5000), onEvent: event => {
    if (event.type === 'text-delta') started.resolve()
  } })
  const rejection = assert.rejects(waiting, /智能体或工作区已变化/)
  for (let n = 0; n < 100 && !frames().some(e => e.method === 'turn/start'); n++) await delay(20)
  assert.ok(frames().some(e => e.method === 'turn/start'))
  await Promise.race([started.promise, waiting])
  const start = Date.now()
  item.enabled = false
  bridge.revoke(item.id)
  await rejection
  assert.ok(Date.now() - start < 2000)
  for (let n = 0; n < 50 && !frames().some(e => e.method === 'turn/interrupt'); n++) await delay(20)
  assert.ok(frames().some(e => e.method === 'turn/interrupt'))
})
