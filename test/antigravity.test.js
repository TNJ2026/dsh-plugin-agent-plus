import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { antigravityProvider, openAntigravity } from '../lib/antigravity.js'

async function setup(t, limits) {
  const cwd = mkdtempSync(join(tmpdir(), 'test-agy-'))
  const binary = join(cwd, 'agy.cjs')
  copyFileSync(new URL('./fixtures/agy-cli.fixture', import.meta.url), binary)
  chmodSync(binary, 0o700)
  const old = process.env.DSH_AGY_BIN
  process.env.DSH_AGY_BIN = binary
  t.after(() => {
    if (old == null) delete process.env.DSH_AGY_BIN
    else process.env.DSH_AGY_BIN = old
    delete process.env.AGY_TEST_WRONG_AGENT
    delete process.env.AGY_TEST_MISMATCH
    delete process.env.AGY_TEST_WRONG_MODE
    delete process.env.AGY_TEST_WRONG_CWD
    rmSync(cwd, { recursive: true, force: true })
  })
  const frames = () => readFileSync(binary + '.log', 'utf8').trim().split('\n').map(JSON.parse)
  const item = { id: crypto.randomUUID(), direct: true, enabled: true, phase: 'ready', nativeAccess: 'restricted' }
  const session = { id: 'current', header: { cwd } }
  let childOwner, worktree
  const records = { catalog: new Map(), threads: new Map() }
  let adapter, route
  const bridge = await openAntigravity({
    get: name => name === 'workingDirectory' ? { get: value => value === session ? worktree : undefined } : undefined,
    storageDomain: { open(spec) {
      assert.equal(spec.name, 'dsh_agent_plus_antigravity')
      return { close() {}, table: name => ({
        put: (key, value) => records[name].set(key, spec.tables[name].valueSchema.parse(value)),
        get: key => records[name].get(key),
      }) }
    } },
    inject: (_, cb) => cb({ llm: { registerAdapter(ids, value) {
      assert.deepEqual(ids, [antigravityProvider])
      adapter = value
    } } }),
  }, { effective: () => item, childOwner: () => childOwner, validReady: () => true, toolDenied: () => !!item.deny }, limits)
  t.after(() => bridge.close())
  bridge.registerRoute({ connection: { fetch: { register: value => { route = value } } } })
  assert.equal(route.path, '/api/dsh-personal-context/antigravity')
  const res = await route.fetch(new Request('http://localhost/', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'connect' }),
  }))
  assert.equal(res.status, 200)
  assert.deepEqual((await res.json()).models.map(m => m.id), ['gemini-low', 'gemini-high'])
  const call = await adapter.prepareCall(antigravityProvider, 'gemini-low')
  function run(text, signal = AbortSignal.timeout(5000), result) {
    const messages = [{ role: 'user', id: text, content: [{ type: 'text', text }] }]
    bridge.capture(signal, session, item, result ? [] : messages, item.context ?? 'DYNAMIC_MEMORY', item.prompt ?? 'PRIVATE_ROLE')
    return Array.fromAsync(call.stream({ model: 'gemini-low', sessionId: session.id, signal,
      tools: [{ name: 'lookup' }, { name: 'write' }], messages: result ? [...messages, result] : messages }))
  }
  return { run, frames, item, records, cwd, session, setChildOwner: value => { childOwner = value },
    setWorktree: value => { worktree = value } }
}

test('agy defaults to a private sandbox with denied tools and binds only verified conversations', async t => {
  const { run, frames, records, item, cwd } = await setup(t)
  await assert.rejects(run('fail'), err => /额度/.test(err.message) && !/secret-sentinel/.test(err.message))
  await assert.rejects(run('invalid'), /结构化/)
  assert.equal(records.threads.size, 0)
  const first = await run('hello')
  assert.equal(first.find(e => e.type === 'text-delta').text, 'OK')
  const { threadId } = [...records.threads.values()][0]
  await run('again')
  const { args, cwd: dir } = frames().filter(f => f.args).at(-1)
  assert.notEqual(dir, realpathSync(cwd))
  assert.equal(args[args.indexOf('--conversation') + 1], threadId)
  assert.equal(args[args.indexOf('--model') + 1], 'gemini-low')
  assert.ok(!args.includes('--dangerously-skip-permissions') && !args.includes('--add-dir'))
  assert.ok(args.includes('--sandbox') && args.includes('--disable-slash-commands'))
  const settings = JSON.parse(args[args.indexOf('--settings') + 1])
  assert.equal(settings.toolPermission, 'strict')
  assert.equal(settings.agentMode, '')
  assert.deepEqual(settings.permissions.allow, [])
  assert.deepEqual(settings.permissions.ask, [])
  for (const tool of ['read_file', 'write_file', 'command', 'read_url', 'execute_url', 'mcp']) {
    assert.ok(settings.permissions.deny.includes(tool + '(*)'))
  }
  assert.doesNotMatch(args.join(' '), /PRIVATE_ROLE/)
  assert.match(args[args.indexOf('--agent') + 1], /^dsh-[0-9a-f-]{36}$/)
  assert.notEqual(args[args.indexOf('--agent') + 1], 'dsh-' + item.id)
  assert.ok(!args.includes('--json-schema'))
  const file = frames().filter(f => f.args).at(-1)
  assert.equal(file.mode, 0o600)
  assert.match(file.role, /mainAgent: true[\s\S]*PRIVATE_ROLE/)
  assert.match(file.role, /Use the DSH bridge for actions/)
  assert.match(file.role, /inheritMcp: false\ninheritCustomizations: false\ncommandExecutionPolicy: "off"\ntools: \[finish\]/)
  assert.doesNotMatch(file.role, /DYNAMIC_MEMORY/)
  assert.doesNotMatch(frames().at(-1).content, /PRIVATE_ROLE/)
  assert.match(frames().at(-1).content, /DYNAMIC_MEMORY/)
  process.env.AGY_TEST_MISMATCH = '1'
  await assert.rejects(run('do not send'), /校验失败/)
  assert.doesNotMatch(JSON.stringify(frames()), /do not send/)
  item.id = crypto.randomUUID()
  await run('other')
  assert.equal(records.threads.size, 2)
})

test('agy rejects a restricted init reporting full permission or a different working directory before sending text', async t => {
  const { run, frames, records } = await setup(t)
  process.env.AGY_TEST_WRONG_MODE = '1'
  await assert.rejects(run('do not send this'), /权限校验失败/)
  delete process.env.AGY_TEST_WRONG_MODE
  process.env.AGY_TEST_WRONG_CWD = '1'
  await assert.rejects(run('do not send this'), /权限校验失败/)
  assert.doesNotMatch(JSON.stringify(frames()), /do not send this/)
  assert.equal(records.threads.size, 0)
})

test('agy accepts the CLI tool catalog, bridges a DSH write and stops on native tool events in restricted mode', async t => {
  const { run, records } = await setup(t)
  await assert.rejects(run('unexpected-native-tool'), /未授权的原生工具/)
  assert.equal(records.threads.size, 0)
  assert.equal((await run('finish')).at(-2).block.text, 'OK')
  const signal = AbortSignal.timeout(5000)
  const write = (await run('bridge-write', signal)).at(-2).block
  assert.equal(write.name, 'write')
  assert.deepEqual(JSON.parse(write.arguments), { text: 'probe' })
  const events = await run('bridge-write', signal, { role: 'tool', toolCallId: write.id,
    content: [{ type: 'text', text: 'DSH wrote the file' }] })
  assert.equal(events.at(-2).block.text, 'DSH wrote the file')
})

test('agy stops native subagent steps after revocation without binding the rejected thread', async t => {
  const { run, item, records } = await setup(t)
  await assert.rejects(run('native-child'), /未授权的原生工具/)
  assert.equal(records.threads.size, 0)
  item.nativeAccess = 'full'
  assert.equal((await run('native-child')).at(-2).block.text, 'OK')
  const previous = [...records.threads.values()][0]
  item.nativeAccess = 'restricted'
  await assert.rejects(run('native-child'), /未授权的原生工具/)
  assert.equal([...records.threads.values()][0], previous)
  await run('finish')
  assert.notEqual([...records.threads.values()][0].threadId, previous.threadId)
})

test('agy default full access retains its native capabilities and bridge, then starts a sandboxed conversation after revocation', async t => {
  const { run, item, frames, records, cwd } = await setup(t)
  delete item.nativeAccess
  const signal = AbortSignal.timeout(5000)
  const block = (await run('tool', signal)).at(-2).block
  assert.equal(block.name, 'lookup')
  const old = [...records.threads.values()][0]
  const full = frames().filter(f => f.args).at(-1)
  assert.equal(full.cwd, realpathSync(cwd))
  assert.ok(full.args.includes('--dangerously-skip-permissions') && !full.args.includes('--sandbox'))
  assert.match(full.role, /commandExecutionPolicy: eager\ninheritMcp: true\ninheritCustomizations: true/)
  item.nativeAccess = 'restricted'
  // The adapter also checks the live owner when a bridge result arrives, independently of the settings notification.
  await assert.rejects(run('tool', signal, { role: 'tool', toolCallId: block.id, content: [{ type: 'text', text: 'old result' }] }), /权限已变化/)
  await run('restricted next')
  assert.notEqual([...records.threads.values()][0].threadId, old.threadId)
  const restricted = frames().filter(f => f.args).at(-1)
  assert.ok(restricted.args.includes('--sandbox') && !restricted.args.includes('--conversation'))
  assert.doesNotMatch(JSON.stringify(frames()), /old result/)
})

test('agy returns approved tool results, enforces DSH denial and supports cancellation', async t => {
  const { run, item } = await setup(t)
  const signal = AbortSignal.timeout(5000)
  const events = await run('tool', signal)
  const block = events.at(-2).block
  assert.equal(block.name, 'lookup')
  assert.equal(events.at(-1).reason.kind, 'tool-calls')
  const answer = await run('tool', signal, { role: 'tool', toolCallId: block.id, content: [{ type: 'text', text: 'GREEN' }] })
  assert.equal(answer.at(-2).block.text, 'GREEN')
  item.deny = true
  assert.equal((await run('tool')).at(-2).block.text, 'DENIED')
  await assert.rejects(run('wait', AbortSignal.timeout(300)), { name: 'TimeoutError' })
})


test('agy changes native threads only for role changes and upgrades unversioned threads safely', async t => {
  const { run, records, item, frames } = await setup(t)
  const thread = () => [...records.threads.values()][0]
  await run('first')
  const first = thread().threadId
  item.context = 'new memory'
  await run('continued')
  assert.equal(thread().threadId, first)
  item.prompt = 'NEW_ROLE'
  await assert.rejects(run('invalid'), /结构化/)
  assert.equal(thread().threadId, first)
  await run('second')
  assert.notEqual(thread().threadId, first)
  assert.match(frames().filter(f => f.args).at(-1).role, /NEW_ROLE/)
  const second = thread().threadId
  delete thread().roleHash
  await run('legacy')
  assert.notEqual(thread().threadId, second)
  assert.equal(records.threads.size, 1)
  assert.doesNotMatch(JSON.stringify(thread()), /NEW_ROLE/)
})

test('agy rejects incorrect agent identities and ambiguous or malformed tool actions', async t => {
  const { run, records, frames } = await setup(t)
  process.env.AGY_TEST_WRONG_AGENT = 'yes'
  await assert.rejects(run('never send this'), /校验失败/)
  assert.doesNotMatch(JSON.stringify(frames()), /never send this/)
  delete process.env.AGY_TEST_WRONG_AGENT
  const call = { action: 'dsh_call', name: 'lookup', args: '{}', text: '' }
  const valid = JSON.stringify(call)
  for (const raw of [valid + valid, 'prefix ' + valid, JSON.stringify({ ...call, extra: true }),
    JSON.stringify({ ...call, args: '[]' }), JSON.stringify({ ...call, text: 'also an answer' })]) {
    await assert.rejects(run('raw:' + raw), /结构化/)
  }
  assert.equal(records.threads.size, 0)
})


test('a child cannot borrow a parent thread or fall back to the ordinary model picker', async t => {
  const { run, item, session, records, frames, setChildOwner } = await setup(t)
  await run('parent')
  const parent = [...records.threads.values()][0].threadId
  session.id = 'child-session'
  session.header.origin = 'subagent'
  await assert.rejects(run('unbound'), /已启用/)
  setChildOwner({ ...item, direct: false, child: true })
  await run('child')
  const child = records.threads.get(session.id).threadId
  assert.notEqual(child, parent)
  await run('resume')
  const args = frames().filter(f => f.args).at(-1).args
  assert.equal(args[args.indexOf('--conversation') + 1], child)
  assert.ok(args.includes('--sandbox') && !args.includes('--dangerously-skip-permissions'))
  setChildOwner(undefined)
  await assert.rejects(run('revoked'), /已启用/)
  assert.doesNotMatch(JSON.stringify(frames()), /unbound|revoked/)
})

test('Antigravity applies the configured generation deadline and allows ten seconds for its result', async t => {
  for (const seconds of [1800, 123]) {
    const { run, frames } = await setup(t, seconds === 1800 ? undefined : { cliGenerationTimeoutSeconds: seconds })
    const set = globalThis.setTimeout
    const timers = []
    const mock = t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
      timers.push(ms)
      return set(fn, ms, ...args)
    })
    await assert.rejects(run('timeout'), { message: 'Antigravity 生成超时（' + seconds + ' 秒）。' })
    mock.mock.restore()
    const { args } = frames()[0]
    assert.equal(args[args.indexOf('--print-timeout') + 1], seconds + 's')
    assert.ok(timers.includes((seconds + 10) * 1000))
  }
})

test('agy keeps a thread per directory, so leaving a worktree resumes the original thread', async t => {
  const { run, records, item, frames, cwd, setWorktree } = await setup(t)
  const worktree = mkdtempSync(join(tmpdir(), 'test-agy-worktree-'))
  t.after(() => rmSync(worktree, { recursive: true, force: true }))
  const threadIn = dir => [...records.threads.entries()].find(([, entry]) => entry.cwd === dir)
  const last = () => frames().filter(f => f.args).at(-1)
  const resumed = () => {
    const { args } = last()
    return args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : undefined
  }
  const workspace = () => JSON.parse(frames().at(-1).content).workspace

  await run('first')
  const [mainKey, { threadId: original }] = threadIn(cwd)
  assert.ok(!mainKey.startsWith('cwd-'), 'the session directory keeps the original storage key')
  await run('same directory')
  assert.equal(resumed(), original)

  setWorktree(worktree)
  await run('entered worktree')
  const inWorktree = threadIn(worktree)[1].threadId
  assert.notEqual(inWorktree, original, 'a saved thread from another directory is not resumed')
  assert.equal(resumed(), undefined)
  assert.equal(workspace(), worktree)
  assert.equal(threadIn(cwd)[1].threadId, original, 'entering a worktree keeps the original thread')
  await run('still in worktree')
  assert.equal(resumed(), inWorktree)

  setWorktree(undefined)
  await run('left worktree')
  assert.equal(resumed(), original, 'leaving the worktree resumes the original thread')
  assert.equal(records.threads.size, 2)

  setWorktree(worktree)
  await run('back in worktree')
  assert.equal(resumed(), inWorktree)

  delete item.nativeAccess
  setWorktree(worktree)
  await run('full access worktree')
  assert.equal(last().cwd, realpathSync(worktree), 'full access runs the CLI inside the worktree')
  assert.equal(resumed(), undefined)
})
