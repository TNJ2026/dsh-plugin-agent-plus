import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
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
    rmSync(cwd, { recursive: true, force: true })
  })
  const frames = () => readFileSync(binary + '.log', 'utf8').trim().split('\n').map(JSON.parse)
  const item = { id: crypto.randomUUID(), direct: true, enabled: true, phase: 'ready' }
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
  return { run, frames, item, records, cwd }
}

test('Claude uses local login and keeps a private thread per agent in the current chat', async t => {
  const { run, frames, item, records, cwd } = await setup(t)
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
  assert.ok(first.includes('--dangerously-skip-permissions'))
  assert.ok(!first.some(arg => ['--safe-mode', '--strict-mcp-config', '--tools', '--allowedTools'].includes(arg)))
  assert.equal(frames().filter(f => f.args).at(-1).cwd, realpathSync(cwd))
  assert.equal(first[first.indexOf('--effort') + 1], 'high')
  assert.ok(!first.join(' ').includes('ROLE_MARKER'))
  const init = frames().find(f => f.request?.appendSystemPrompt?.includes('ROLE_MARKER')).request
  assert.equal(init.systemPrompt, undefined)
  assert.match(init.appendSystemPrompt, /native tools for local work.*dsh_tools.*dsh_call/)
  assert.match(init.appendSystemPrompt, /ROLE_MARKER/)
  process.env.TEST_CLAUDE_LOGOUT = '1'
  await assert.rejects(discoverClaude(AbortSignal.timeout(3000)), /claude auth login/)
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
