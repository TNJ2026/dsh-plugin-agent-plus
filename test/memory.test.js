import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openMemoryApprovals } from '../lib/memory-approvals.js'
import { installMemoryReview } from '../lib/memory-review.js'
import { registerMemorySearch, registerMemoryTool } from '../lib/memory-tool.js'
import { openTextFiles } from '../lib/text-files.js'

async function setup(t, memory = '已有记忆') {
  const dir = mkdtempSync(join(tmpdir(), 'personal-memory-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const files = openTextFiles(dir, Object.fromEntries(Object.entries({ memory, user: '已有偏好', soul: '现有设定' })
    .map(([field, value]) => [field, { get: () => value }])))
  const records = new Map()
  const storageDomain = { open: async ({ tables }) => ({
    table: () => ({
      get: id => records.get(id),
      entries: () => records.entries(),
      put: async (id, record) => records.set(id, tables.proposals.valueSchema.parse(record)),
      delete: async id => records.delete(id),
    }),
    close: async () => {},
  }) }
  const approvals = await openMemoryApprovals({ profileContext: { dir }, storageDomain }, files)
  const signal = new AbortController().signal
  const tools = new Map()
  const ctx = { tools: { register: tool => tools.set(tool.name, tool) } }
  registerMemoryTool(ctx, approvals, session => session.personal)
  registerMemorySearch(ctx, files, session => session.personal)
  const execute = async (name, args, personal = true) => {
    const session = { id: 'session-1', personal, deriveMessages: () => [{
      id: 'message-1', role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: 'Web 启动失败时检查环境变量' }],
    }] }
    return JSON.parse(await tools.get(name).execute(args, { agent: { session }, signal }))
  }
  return {
    files,
    approvals,
    approve: ({ approvalId }) => approvals.resolve(approvalId, 'approve', signal),
    propose: args => execute('memory', { target: 'memory', ...args }),
    search: async query => (await execute('memory_search', { query })).results,
    execute,
  }
}

test('on-demand memory requires approval, retains evidence and stays out of the snapshot', async t => {
  const { files, approvals, propose, approve, search, execute } = await setup(t)
  const pending = await propose({ action: 'add', content: '排查 Web 启动失败要检查环境变量',
    on_demand: true, applies_when: 'DSH 0.2.2-rc.5', evidence: '启动失败时检查环境变量' })
  assert.ok(pending.pending)
  assert.deepEqual(await search('Web'), [])
  assert.deepEqual(approvals.list()[0].origin, {
    sessionId: 'session-1', messageId: 'message-1', excerpt: '启动失败时检查环境变量',
  })
  assert.equal((await approve(pending)).outcome, 'approved')
  assert.deepEqual(files.read(), { memory: '已有记忆', user: '已有偏好', soul: '现有设定' })
  const [result] = await search('如何解决启动失败')
  assert.equal(result.appliesWhen, 'DSH 0.2.2-rc.5')
  assert.equal(result.source.messageId, 'message-1')
  assert.ok(result.onDemand)
  assert.equal(files.save('memory', '更新常驻内容', files.readField('memory').revision), true)
  assert.equal((await search('Web'))[0].id, result.id)
  assert.ok((await execute('memory_search', { query: 'Web' }, false)).error)
})

test('record IDs survive replacement, stale approvals conflict, and deletion removes search hits', async t => {
  const { files, propose, approve, search } = await setup(t, 'x'.repeat(2300))
  const add = await propose({ action: 'add', content: 'Web 启动经验', on_demand: true, evidence: '并未说过' })
  assert.equal((await approve(add)).outcome, 'approved')
  const [record] = await search('Web')
  assert.deepEqual(record.source, { sessionId: 'session-1' })
  const change = await propose({ action: 'replace', old_text: record.id, content: 'Web 更新后的经验' })
  const stale = await propose({ action: 'replace', old_text: record.id, content: 'Web 另一种改法' })
  assert.equal((await approve(change)).outcome, 'approved')
  assert.equal((await approve(stale)).status, 409)
  assert.equal((await search('Web'))[0].id, record.id)
  assert.equal(files.readMemory().records.find(entry => entry.id === record.id).history.length, 1)
  assert.equal((await approve(await propose({ action: 'remove', old_text: record.id }))).outcome, 'approved')
  assert.deepEqual(await search('Web'), [])
})

test('saving the Memory editor preserves metadata for unchanged records and keeps on-demand entries', async t => {
  const { files, propose, approve } = await setup(t)
  await approve(await propose({ action: 'add', content: '常驻条目', applies_when: '所有项目' }))
  await approve(await propose({ action: 'add', content: '按需条目', on_demand: true, applies_when: '仅 Web' }))
  const before = files.readMemory().records
  const pinned = before.find(record => record.content === '常驻条目')
  const onDemand = before.find(record => record.onDemand)
  assert.equal(files.save('memory', '常驻条目\n§\n新草稿', files.readField('memory').revision), true)
  assert.equal(files.readField('memory').value, '常驻条目\n§\n新草稿')
  const after = files.readMemory().records
  assert.deepEqual(after.find(record => record.id === pinned.id), pinned)
  assert.deepEqual(after.find(record => record.id === onDemand.id), onDemand)
  assert.equal(after.some(record => record.content === '已有记忆'), false)
  assert.ok(after.find(record => record.content === '新草稿').id.startsWith('manual-'))
})

function turnEvents(count, { user = index => `项目 ${index} 使用 8080 端口`, assistant = '收到' } = {}) {
  return Array.from({ length: count }, (_, index) => [
    { type: 'turn/start' },
    { type: 'user/message', data: { source: { kind: 'user' }, id: `user-${index}`,
      content: [{ type: 'text', text: user(index) }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: assistant }] } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ]).flat().map((event, seq) => ({ ...event, seq }))
}

async function reviewHarness(t, events, { files, changes = [], failedObservation = false, failedModel = false } = {}) {
  let listener
  let cleanup
  const checkpoints = new Map()
  const requests = []
  const proposals = []
  const warning = Promise.withResolvers()
  const completed = new Map()
  const review = {
    storageDomain: { open: async () => ({ table: () => ({ get: id => checkpoints.get(id),
      put: async (id, value) => { checkpoints.set(id, value); completed.get(value.through)?.resolve() } }), close: async () => {} }) },
    sessionQuery: { observeSession: async () => {
      if (failedObservation) {
        failedObservation = false
        throw new Error('observation unavailable')
      }
      return { events, inheritedEventCount: 0, [Symbol.dispose]() {} }
    } },
    llm: { async *stream(input) {
      requests.push(JSON.parse(input.messages[0].content[0].text))
      if (failedModel) {
        failedModel = false
        throw new Error('model unavailable')
      }
      const text = JSON.stringify(changes)
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } },
    on: (_type, handler) => { listener = handler },
    async effect(run) {
      const effect = run()
      await effect.next()
      cleanup = (await effect.next()).value
      await effect.next()
    },
    logger: { warn: (_format, error) => warning.resolve(error) },
  }
  let setupReview
  const ctx = { inject: (_dependencies, apply) => { setupReview = apply(review) } }
  const approvals = { stage: async (...args) => proposals.push(args) }
  const input = files ?? { readField: () => ({ value: '', revision: 'rev' }), readMemory: () => ({ records: [], revision: 'rev' }) }
  installMemoryReview(ctx, input, () => true, approvals)
  await setupReview
  t.after(cleanup)
  const session = { id: 'session', header: {}, requestHeader: () => ({ config: { provider: 'test', model: 'test' } }) }
  return {
    notify: turn => listener(session, events[turn * 4 - 1]),
    through(turn) {
      const seq = turn * 4 - 1
      if (checkpoints.get('session')?.through === seq) return Promise.resolve()
      const completion = Promise.withResolvers()
      completed.set(seq, completion)
      return completion.promise
    },
    warning: warning.promise, checkpoints, requests, proposals,
  }
}

test('background review pins a verified quote to the original user message', { timeout: 3000 }, async t => {
  const runner = await reviewHarness(t, turnEvents(10), { changes: [{ action: 'add', target: 'memory',
    content: '项目 9 使用 8080 端口', evidence: '项目 9 使用 8080 端口', applies_when: '仅项目 9', on_demand: true }] })
  runner.notify(1)
  runner.notify(10)
  await runner.through(10)
  const [change, source, , , origin] = runner.proposals[0]
  assert.equal(source, 'review')
  assert.equal(change.applies_when, '仅项目 9')
  assert.deepEqual(origin, { sessionId: 'session', messageId: 'user-9', excerpt: '项目 9 使用 8080 端口' })
})

test('review recovers the earliest live turns and drains complete batches in order after an observation failure', { timeout: 3000 }, async t => {
  const runner = await reviewHarness(t, turnEvents(22), { failedObservation: true })
  runner.notify(2)
  assert.match(await runner.warning, /observation unavailable/)
  assert.deepEqual(runner.checkpoints.get('session'), { through: -1, firstEnd: 7 })
  runner.notify(22)
  await runner.through(21)
  assert.deepEqual(runner.requests.map(({ turns }) => turns.map(turn => turn.user)), [
    Array.from({ length: 10 }, (_, index) => `项目 ${index + 1} 使用 8080 端口`),
    Array.from({ length: 10 }, (_, index) => `项目 ${index + 11} 使用 8080 端口`),
  ])
})

test('review retries a failed model batch on the next event', { timeout: 3000 }, async t => {
  const runner = await reviewHarness(t, turnEvents(11), { failedModel: true })
  runner.notify(1)
  runner.notify(10)
  assert.match(await runner.warning, /model unavailable/)
  assert.deepEqual(runner.checkpoints.get('session'), { through: -1 })
  runner.notify(11)
  await runner.through(10)
  assert.deepEqual(runner.requests[0].turns, runner.requests[1].turns)
})

test('review sees on-demand entries and truncates inputs without splitting emoji', { timeout: 3000 }, async t => {
  const memory = 'm'.repeat(2199) + '😀尾'
  const user = 'u'.repeat(1374) + '😀尾'
  const archived = '启动端口冲突的处理方法'
  const files = { readField: () => ({ value: user, revision: 'rev' }), readMemory: () => ({ revision: 'rev', records: [
    { id: 'pinned', content: memory },
    { id: 'on-demand', content: archived, onDemand: true, appliesWhen: '仅 Web' },
  ] }) }
  const turnUser = 'a'.repeat(1999) + '😀尾'
  const turnAssistant = 'b'.repeat(999) + '😀尾'
  const runner = await reviewHarness(t, turnEvents(10, { user: () => turnUser, assistant: turnAssistant }), { files })
  runner.notify(1)
  runner.notify(10)
  await runner.through(10)
  const [{ existing, turns }] = runner.requests
  assert.deepEqual(existing, { memory: memory.slice(0, -1), user: user.slice(0, -1),
    onDemandMemory: [{ id: 'on-demand', content: archived, appliesWhen: '仅 Web' }] })
  assert.deepEqual(turns[0], { user: turnUser.slice(0, -1), assistant: turnAssistant.slice(0, -1) })
})
