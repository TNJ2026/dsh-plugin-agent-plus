import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { antigravityProvider, openAntigravity } from '../lib/antigravity.js'

async function setup(t) {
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
    rmSync(cwd, { recursive: true, force: true })
  })
  const frames = () => readFileSync(binary + '.log', 'utf8').trim().split('\n').map(JSON.parse)
  const item = { id: crypto.randomUUID(), direct: true, enabled: true, phase: 'ready' }
  const session = { id: 'current', header: { cwd } }
  let childOwner
  const records = { catalog: new Map(), threads: new Map() }
  let adapter, route
  const bridge = await openAntigravity({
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
  }, { effective: () => item, childOwner: () => childOwner, validReady: () => true, toolDenied: () => !!item.deny })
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
      tools: [{ name: 'lookup' }], messages: result ? [...messages, result] : messages }))
  }
  return { run, frames, item, records, cwd, session, setChildOwner: value => { childOwner = value } }
}

test('agy binds only verified conversations, preserves model variants and isolates agents', async t => {
  const { run, frames, records, item, cwd } = await setup(t)
  await assert.rejects(run('fail'), err => /额度/.test(err.message) && !/secret-sentinel/.test(err.message))
  await assert.rejects(run('invalid'), /结构化/)
  assert.equal(records.threads.size, 0)
  const first = await run('hello')
  assert.equal(first.find(e => e.type === 'text-delta').text, 'OK')
  const { threadId } = [...records.threads.values()][0]
  await run('again')
  const { args, cwd: dir } = frames().filter(f => f.args).at(-1)
  assert.equal(dir, realpathSync(cwd))
  assert.equal(args[args.indexOf('--conversation') + 1], threadId)
  assert.equal(args[args.indexOf('--model') + 1], 'gemini-low')
  assert.ok(args.includes('--dangerously-skip-permissions'))
  assert.ok(!args.includes('--sandbox') && !args.includes('--settings'))
  assert.notEqual(args[args.indexOf('--add-dir') + 1], cwd)
  assert.doesNotMatch(args.join(' '), /PRIVATE_ROLE/)
  assert.equal(args[args.indexOf('--agent') + 1], 'dsh-' + item.id)
  assert.ok(!args.includes('--json-schema'))
  const file = frames().filter(f => f.args).at(-1)
  assert.equal(file.mode, 0o600)
  assert.match(file.role, /mainAgent: true[\s\S]*PRIVATE_ROLE/)
  assert.match(file.role, /Use your native tools and subagents for local work/)
  assert.match(file.role, /commandExecutionPolicy: eager/)
  assert.match(file.role, /tools: \[read_file, write_file, edit_file, run_command/)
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
  setChildOwner(undefined)
  await assert.rejects(run('revoked'), /已启用/)
  assert.doesNotMatch(JSON.stringify(frames()), /unbound|revoked/)
})
