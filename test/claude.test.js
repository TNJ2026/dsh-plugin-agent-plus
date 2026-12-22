import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { claudeProvider, discoverClaude, openClaude } from '../lib/claude.js'

async function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'agent-plus-claude-'))
  const binary = join(cwd, 'claude.cjs')
  copyFileSync(new URL('./fixtures/claude-cli.fixture', import.meta.url), binary)
  chmodSync(binary, 0o700)
  const old = process.env.DSH_CLAUDE_BIN
  process.env.DSH_CLAUDE_BIN = binary
  t.after(() => {
    if (old == null) delete process.env.DSH_CLAUDE_BIN
    else process.env.DSH_CLAUDE_BIN = old
    delete process.env.TEST_CLAUDE_LOGOUT
    delete process.env.TEST_CLAUDE_WRONG_MODE
    rmSync(cwd, { recursive: true, force: true })
  })
  const frames = () => readFileSync(binary + '.log', 'utf8').trim().split('\n').map(JSON.parse)
  const item = { id: crypto.randomUUID(), direct: true, enabled: true, phase: 'ready', nativeAccess: 'restricted' }
  const session = { id: 'current', header: { cwd } }
  const records = { catalog: new Map(), threads: new Map() }
  let adapter, route
  const bridge = await openClaude({
    storageDomain: { open(spec) {
      assert.equal(spec.name, 'dsh_agent_plus_claude')
      return { close() {}, table: name => ({
        put: (key, value) => records[name].set(key, spec.tables[name].valueSchema.parse(value)),
        get: key => records[name].get(key),
      }) }
    } },
    inject: (_, cb) => cb({ llm: { registerAdapter(ids, value) {
      assert.deepEqual(ids, [claudeProvider])
      adapter = value
    } } }),
  }, { effective: () => item, validReady: () => true, toolDenied: (_, name) => name === 'write' })
  t.after(() => bridge.close())
  bridge.registerRoute({ connection: { fetch: { register: value => { route = value } } } })
  assert.equal(route.path, '/api/dsh-personal-context/claude')
  const res = await route.fetch(new Request('http://localhost/', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'connect' }),
  }))
  assert.equal(res.status, 200)
  assert.doesNotMatch(await res.text(), /private@example/)
  const call = await adapter.prepareCall(claudeProvider, 'sonnet')
  assert.equal(call.model.reasoning.efforts[0].id, 'high')
  function run(text, signal = AbortSignal.timeout(5000), result) {
    const messages = [{ role: 'user', id: text, content: [{ type: 'text', text }] }]
    bridge.capture(signal, session, item, result ? [] : messages, 'ROLE_MARKER')
    return Array.fromAsync(call.stream({ model: 'sonnet', reasoningEffort: 'high', sessionId: session.id, signal,
      tools: [{ name: 'read' }, { name: 'write' }], messages: result ? [...messages, result] : messages }))
  }
  return { run, frames, item, records, cwd, bridge }
}

test('Claude defaults to DSH-only tools and keeps a private thread per agent in the current chat', async t => {
  const { run, frames, item, records } = await setup(t)
  await assert.rejects(run('missing-bridge'), /校验失败/)
  assert.equal(records.threads.size, 0)
  const events = await run('first')
  assert.equal(events.find(e => e.type === 'text-delta').text, 'OK')
  await run('next')
  item.id = crypto.randomUUID()
  await run('third')
  assert.equal(records.threads.size, 2)
  const [first, second, third] = frames().filter(f => f.args).slice(-3).map(f => f.args)
  assert.equal(first[first.indexOf('--session-id') + 1], second[second.indexOf('--resume') + 1])
  assert.ok(third.includes('--session-id'))
  assert.ok(!first.includes('--dangerously-skip-permissions'))
  assert.ok(['--safe-mode', '--strict-mcp-config', '--disable-slash-commands'].every(arg => first.includes(arg)))
  assert.equal(first[first.indexOf('--tools') + 1], '')
  assert.equal(first[first.indexOf('--permission-mode') + 1], 'dontAsk')
  assert.equal(first[first.indexOf('--allowedTools') + 1], 'mcp__dsh__dsh_tools,mcp__dsh__dsh_call')
  assert.equal(frames().filter(f => f.args).at(-1).cwd, realpathSync(homedir()))
  assert.equal(first[first.indexOf('--effort') + 1], 'high')
  assert.ok(!first.join(' ').includes('ROLE_MARKER'))
  const init = frames().find(f => f.request?.appendSystemPrompt?.includes('ROLE_MARKER')).request
  assert.equal(init.systemPrompt, undefined)
  assert.match(init.appendSystemPrompt, /Use only dsh_tools and dsh_call/)
  assert.match(init.appendSystemPrompt, /ROLE_MARKER/)
  process.env.TEST_CLAUDE_LOGOUT = '1'
  await assert.rejects(discoverClaude(AbortSignal.timeout(3000)), /claude auth login/)
})

test('Claude rejects restricted startup with bypass mode, native tools or missing init', async t => {
  const { run, frames, records } = await setup(t)
  process.env.TEST_CLAUDE_WRONG_MODE = '1'
  await assert.rejects(run('never sent'), /权限配置校验失败/)
  assert.ok(!frames().some(frame => frame.type === 'user'))
  delete process.env.TEST_CLAUDE_WRONG_MODE
  await assert.rejects(run('extra-native-tool'), /工具校验失败/)
  await assert.rejects(run('missing-init'), /尚未校验/)
  assert.equal(records.threads.size, 0)
})

test('Claude default full access retains the bridge and revocation discards the process and thread', async t => {
  const { run, frames, item, records, cwd, bridge } = await setup(t)
  await run('restricted first')
  const first = [...records.threads.values()][0].threadId
  delete item.nativeAccess
  const signal = AbortSignal.timeout(5000)
  const events = await run('read', signal)
  const block = events.at(-2).block
  assert.equal(block.name, 'read')
  const thread = [...records.threads.values()][0]
  assert.equal(thread.nativeAccess, 'full')
  assert.notEqual(thread.threadId, first)
  const full = frames().filter(f => f.args).at(-1)
  assert.ok(full.args.includes('--dangerously-skip-permissions') && !full.args.includes('--safe-mode'))
  assert.equal(full.cwd, realpathSync(cwd))
  item.nativeAccess = 'restricted'
  bridge.invalidateNativeAccess(item.id, item.nativeAccess)
  await assert.rejects(run('read', signal, { role: 'tool', toolCallId: block.id, content: [{ type: 'text', text: 'old result' }] }), /权限已变化/)
  await run('restricted again')
  assert.notEqual([...records.threads.values()][0].threadId, thread.threadId)
  const restricted = frames().filter(f => f.args).at(-1).args
  assert.ok(restricted.includes('--safe-mode') && !restricted.includes('--resume'))
  assert.ok(!frames().some(f => f.response?.request_id === 'tools/call'))
})

test('Claude pauses for DSH tool results, denies forbidden actions and supports abort', async t => {
  const { run, frames } = await setup(t)
  const signal = AbortSignal.timeout(5000)
  const events = await run('read', signal)
  const block = events.at(-2).block
  assert.equal(block.name, 'read')
  assert.equal(events.at(-1).reason.kind, 'tool-calls')
  const result = await run('read', signal, { role: 'tool', toolCallId: block.id, content: [{ type: 'text', text: 'approved' }] })
  assert.equal(result.at(-2).block.text, 'OK')
  assert.equal((await run('write')).at(-1).reason.kind, 'stop')
  const replies = frames().filter(f => f.response?.request_id === 'tools/call').map(f => f.response.response.mcp_response.result)
  assert.equal(replies[0].content[0].text, 'approved')
  assert.equal(replies[1].isError, true)
  await assert.rejects(run('wait', AbortSignal.timeout(300)), { name: 'TimeoutError' })
})

test('Claude reports provider restrictions without exposing raw API errors', async t => {
  const { run, records } = await setup(t)
  for (const [error, hint] of [['400 专用渠道限制', '客户端类型'], ['400 模型配置不存在', '完整模型 ID'], ['429 rate limit', '额度']]) {
    await assert.rejects(run('API Error: ' + error), err => {
      assert.ok(err.message.includes('HTTP ' + error.slice(0, 3)))
      assert.ok(err.message.includes(hint))
      assert.doesNotMatch(err.message, /secret-sentinel/)
      return true
    })
  }
  assert.equal(records.threads.size, 0)
})

test('Claude enforces the generation idle timeout and identifies native tool waits', async t => {
  const { run, item } = await setup(t)
  item.nativeAccess = 'full'
  const set = globalThis.setTimeout
  const timeouts = []
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 1800000) timeouts.push(ms)
    return set(fn, ms === 1800000 ? 750 : ms, ...args)
  })
  assert.equal((await run('native-slow')).at(-1).reason.kind, 'stop')
  await assert.rejects(run('native-stuck'), /原生工具响应超时（1800 秒）/)
  await assert.rejects(run('native-result-stuck'), /Claude Code 响应超时（1800 秒）/)
  assert.deepEqual(timeouts.slice(-2), [1800000, 1800000])
  item.nativeAccess = 'restricted'
  await assert.rejects(run('native-stuck'), /Claude Code 响应超时（1800 秒）/)
})

test('Claude owner revocation interrupts a silent native turn promptly', async t => {
  const { run, frames, item, bridge } = await setup(t)
  item.nativeAccess = 'full'
  const waiting = run('wait')
  const rejection = assert.rejects(waiting, /智能体或工作区已变化/)
  for (let i = 0; i < 100 && !frames().some(frame => frame.type === 'user'); i++) await delay(20)
  assert.ok(frames().some(frame => frame.type === 'user'))
  const start = Date.now()
  item.archived = true
  bridge.revoke(item.id)
  await rejection
  assert.ok(Date.now() - start < 2000)
})
