import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openMemoryApprovals, reviewCleanupIntervalMs, reviewRetentionMs } from '../lib/memory-approvals.js'
import { openReviewMetrics } from '../lib/review-metrics.js'
import { installMemoryReview, reviewDefaults } from '../lib/memory-review.js'
import { registerMemorySearch, registerMemoryTool } from '../lib/memory-tool.js'
import { openTextFiles } from '../lib/text-files.js'

async function setup(t, memory = '已有记忆') {
  const dir = mkdtempSync(join(tmpdir(), 'personal-memory-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const files = openTextFiles(dir, Object.fromEntries(Object.entries({ memory, user: '已有偏好', soul: '现有设定' })
    .map(([field, value]) => [field, { get: () => value }])))
  const stores = new Map()
  const storageDomain = { open: async ({ tables }) => ({
    table: name => {
      if (!stores.has(name)) stores.set(name, new Map())
      const records = stores.get(name)
      return {
        get: id => records.get(id), entries: () => records.entries(),
        put: async (id, record) => records.set(id, tables[name].valueSchema.parse(record)),
        delete: async id => records.delete(id),
      }
    },
    close: async () => {},
  }) }
  const context = { profileContext: { dir }, storageDomain }
  const metrics = await openReviewMetrics(context)
  t.after(() => metrics.close())
  const reopen = () => openMemoryApprovals(context, files, metrics)
  const approvals = await reopen()
  t.after(() => approvals.close())
  const signal = new AbortController().signal
  const tools = new Map()
  const ctx = { tools: { register: tool => tools.set(tool.name, tool) } }
  registerMemoryTool(ctx, approvals, session => session.personal)
  registerMemorySearch(ctx, files, session => session.personal)
  const execute = async (name, args, personal = true, rpcId, events = []) => {
    const session = { id: 'session-1', personal, snapshotEvents: () => events, deriveMessages: () => [{
      id: 'message-1', role: 'user', source: { kind: 'user', rpcId },
      content: [{ type: 'text', text: 'Web 启动失败时检查环境变量' }],
    }] }
    return JSON.parse(await tools.get(name).execute(args, { agent: { session }, signal }))
  }
  return {
    files,
    approvals,
    approve: ({ approvalId }) => approvals.resolve(approvalId, 'approve', signal, approvals.list().find(item => item.id === approvalId)?.request),
    propose: args => execute('memory', { target: 'memory', ...args }),
    search: async query => (await execute('memory_search', { query })).results,
    execute, reopen, stores, metrics, dir,
  }
}

test('on-demand memory requires approval, retains evidence and stays out of the snapshot', async t => {
  const { files, approvals, propose, approve, search, execute } = await setup(t)
  const pending = await propose({ action: 'add', content: '排查 Web 启动失败要检查环境变量',
    scope: 'profile', on_demand: true, applies_when: 'DSH 0.2.2-rc.5', evidence: '启动失败时检查环境变量' })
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

test('English memory search supports common word forms while retaining word boundaries', async t => {
  const passwords = 'Passwords rotate monthly'
  const deployment = 'Use pnpm for deployment'
  const database = 'The production database password rotation happens in March'
  const { search } = await setup(t, [passwords, deployment, database].join('\n§\n'))
  assert.ok((await search('password')).some(result => result.excerpt === passwords))
  assert.ok((await search('passwords')).some(result => result.excerpt === database))
  for (const query of ['deploy', 'How do I deploy?', 'deployed', 'deploying']) {
    assert.deepEqual((await search(query)).map(result => result.excerpt), [deployment])
  }
  for (const query of ['what is the weather in Paris today', 'a', 'data', 'word', 'duct']) {
    assert.deepEqual(await search(query), [], query)
  }
})

test('record IDs survive replacement, stale approvals conflict, and deletion removes search hits', async t => {
  const { files, propose, approve, search } = await setup(t, 'x'.repeat(2300))
  const add = await propose({ action: 'add', content: 'Web 启动经验', scope: 'profile', on_demand: true, evidence: '并未说过' })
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
  await approve(await propose({ action: 'add', content: '按需条目', scope: 'profile', on_demand: true, applies_when: '仅 Web' }))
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

function turnEvents(count, { providers = [], user = index => `项目 ${index} 使用 8080 端口`, assistant = '收到' } = {}) {
  return Array.from({ length: count }, (_, index) => [
    { type: 'turn/start' },
    { type: 'user/message', data: { source: { kind: 'user' }, id: `user-${index}`,
      content: [{ type: 'text', text: user(index) }] } },
    { type: 'request/header', data: { header: { config: { provider: providers[index] ?? 'test', model: 'm' } } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: assistant }] } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ]).flat().map((event, seq) => ({ ...event, seq }))
}

async function reviewHarness(t, events, {
  files, output = () => [], failedObservation = false, failedModel = false, checkpoints = new Map(), approvalStore, settings, metrics, usage,
} = {}) {
  let listener
  let cleanup
  const requests = []
  const wire = []
  const observations = []
  const proposals = []
  const warnings = []
  const warningWaiters = new Map()
  const completed = new Map()
  const review = {
    storageDomain: { open: async ({ tables }) => ({ table: () => ({ get: id => checkpoints.get(id), entries: () => checkpoints.entries(),
      put: async (id, value) => {
        checkpoints.set(id, tables.sessions.valueSchema.parse(value))
        if (!value.release) completed.get(`${id}:${value.through}`)?.resolve()
      } }), close: async () => {} }) },
    sessionQuery: { observeSession: async id => {
      observations.push(id)
      if (failedObservation) {
        failedObservation = false
        throw new Error('observation unavailable')
      }
      return { events, inheritedEventCount: 0, [Symbol.dispose]() {} }
    } },
    llm: { async *stream(input) {
      const encoded = input.messages[0].content[0].text
      wire.push({ bytes: Buffer.byteLength(input.system) + Buffer.byteLength(encoded), maxTokens: input.maxTokens, provider: input.provider })
      const request = JSON.parse(encoded)
      requests.push(request)
      if (failedModel) {
        failedModel = false
        throw new Error('model unavailable')
      }
      const result = await output(request, input.model, input.signal)
      const text = typeof result === 'string' ? result : JSON.stringify(result)
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      if (usage) yield { type: 'usage', usage }
    } },
    on: (_type, handler) => { listener = handler },
    async effect(run) {
      const effect = run()
      await effect.next()
      cleanup = (await effect.next()).value
      await effect.next()
    },
    logger: { warn: (format, ...args) => {
      const message = `${format} ${args.join(' ')}`
      warnings.push(message)
      warningWaiters.get(warnings.length)?.resolve(message)
    } },
  }
  let setupReview
  const ctx = { inject: (_dependencies, apply) => { setupReview = apply(review) } }
  const approvals = approvalStore ?? { stage: async (...args) => proposals.push(args), releaseReview: async () => {} }
  const input = files ?? { readField: () => ({ value: '', revision: 'rev' }), readMemory: () => ({ records: [], revision: 'rev' }) }
  installMemoryReview(ctx, input, () => true, approvals, settings, metrics)
  await setupReview
  t.after(cleanup)
  return {
    notify: (turn, id = 'session', cwd) => listener?.({ id, header: { cwd },
      requestHeader: () => ({ config: { provider: events[turn * 5 - 3].data.header.config.provider, model: id } }) }, events[turn * 5 - 1]),
    through(turn, id = 'session') {
      const seq = turn * 5 - 1
      const state = checkpoints.get(id)
      if (state?.through === seq && !state.release) return Promise.resolve()
      const completion = Promise.withResolvers()
      completed.set(`${id}:${seq}`, completion)
      return completion.promise
    },
    warning(number = 1) {
      if (number <= warnings.length) return Promise.resolve(warnings[number - 1])
      const warning = Promise.withResolvers()
      warningWaiters.set(number, warning)
      return warning.promise
    },
    close: cleanup, checkpoints, requests, wire, observations, proposals,
  }
}

test('background review pins a verified quote to the original user message', { timeout: 3000 }, async t => {
  const runner = await reviewHarness(t, turnEvents(10), { output: () => [{ action: 'add', target: 'memory',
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
  assert.match(await runner.warning(), /observation unavailable/)
  assert.deepEqual(runner.checkpoints.get('session'), { through: -1, firstEnd: 9 })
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
  assert.match(await runner.warning(), /model unavailable/)
  assert.deepEqual(runner.checkpoints.get('session'), { through: -1, pending: { phase: 'model', through: 49, attempts: 1 } })
  runner.notify(11)
  await runner.through(10)
  assert.deepEqual(runner.requests[0].turns, runner.requests[1].turns)
})

test('review caps a permanently broken batch across restart and continues to later batches', { timeout: 3000 }, async t => {
  const events = turnEvents(21)
  // Each turn is reviewed with its own recorded model, so tell the sessions apart by phase.
  let healthy = false
  const output = ({ turns }) => !healthy && turns[0].user.startsWith('项目 0 ')
    ? 'Here is the review: []' : []
  const first = await reviewHarness(t, events, { output })
  first.notify(1)
  first.notify(10)
  assert.match(await first.warning(), /invalid JSON/)
  first.notify(11)
  await first.warning(2)
  assert.equal(first.checkpoints.get('session').pending.attempts, 2)
  await first.close()

  const next = await reviewHarness(t, events, { output, checkpoints: first.checkpoints })
  healthy = true
  next.notify(1, 'another-session')
  next.notify(10, 'another-session')
  await next.through(10, 'another-session')
  healthy = false
  assert.equal(next.checkpoints.get('session').pending.attempts, 2)
  next.notify(21)
  await next.through(20)
  assert.match(await next.warning(), /跳过.*3.*invalid JSON/)
  assert.equal(first.requests.length, 2)
  assert.deepEqual(next.requests.map(({ turns }) => turns[0].user), [
    '项目 0 使用 8080 端口', '项目 0 使用 8080 端口', '项目 10 使用 8080 端口',
  ])
  assert.deepEqual(next.checkpoints.get('session'), { through: 99 })
})

test('review salvages valid operations from mixed output and caps the number staged', { timeout: 3000 }, async t => {
  const valid = Array.from({ length: 6 }, (_, index) => ({ action: 'add', target: 'memory', content: `有效 ${index}` }))
  const runner = await reviewHarness(t, turnEvents(10), { output: () => [
    { ...valid[0], content: '长'.repeat(401) }, valid[0], { ...valid[0], extra: true },
    { ...valid[0], action: 'replace' }, ...valid.slice(1),
  ] })
  runner.notify(1)
  runner.notify(10)
  await runner.through(10)
  assert.equal(runner.requests.length, 1)
  assert.deepEqual(runner.proposals.map(([change]) => change), valid.slice(0, 5))
})

test('startup resumes staging without a new turn, reading history, or recreating a rejected proposal', { timeout: 3000 }, async t => {
  const { files, approvals } = await setup(t)
  const events = turnEvents(11)
  const changes = ['第一条', '第二条'].map(content => ({ action: 'add', target: 'memory', content }))
  const first = await reviewHarness(t, events, { files, output: () => changes, approvalStore: {
    stage(...args) {
      if (args[0].content === '第二条') throw new Error('staging interrupted')
      return approvals.stage(...args)
    },
    releaseReview: approvals.releaseReview,
  } })
  first.notify(1)
  first.notify(10)
  assert.match(await first.warning(), /staging interrupted/)
  const [item] = approvals.list()
  assert.equal(item.request.content, '第一条')
  assert.equal((await approvals.resolve(item.id, 'reject', new AbortController().signal)).outcome, 'rejected')
  assert.deepEqual(approvals.list(), [])
  await first.close()

  const next = await reviewHarness(t, [], { files, checkpoints: first.checkpoints, approvalStore: approvals })
  await next.through(10)
  assert.equal(first.requests.length, 1)
  assert.equal(next.requests.length, 0)
  assert.deepEqual(next.observations, [])
  assert.deepEqual(approvals.list().map(proposal => proposal.request.content), ['第二条'])
  assert.deepEqual(next.checkpoints.get('session'), { through: 49 })
})

test('hourly scan retries idle staging after a transient failure and leaves model work alone', { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const id = randomUUID()
  const change = { action: 'add', target: 'memory', content: '待续办' }
  const staging = { through: -1, pending: {
    phase: 'staging', through: 49, attempts: 0, expiresAt: Date.now() + reviewRetentionMs,
    revisions: { memory: 'old', user: 'old' }, operations: [{ id, change }],
  } }
  const model = { through: -1, pending: { phase: 'model', through: 49, attempts: 1 } }
  const checkpoints = new Map([['session', staging], ['needs-model', model]])
  const staged = []
  const runner = await reviewHarness(t, [], { checkpoints, approvalStore: {
    stage: async (...args) => {
      staged.push(args[5].id)
      if (staged.length === 1) throw new Error('queue temporarily unavailable')
    },
    releaseReview: async () => {},
  } })
  assert.match(await runner.warning(), /queue temporarily unavailable/)
  await new Promise(setImmediate)
  t.mock.timers.tick(reviewCleanupIntervalMs - 1)
  assert.deepEqual(staged, [id])
  t.mock.timers.tick(1)
  await runner.through(10)
  assert.deepEqual(staged, [id, id])
  assert.deepEqual(runner.observations, [])
  assert.deepEqual(runner.requests, [])
  assert.deepEqual(checkpoints.get('needs-model'), model)
})

test('normal shutdown restores the attempt reserved for an interrupted model call', { timeout: 3000 }, async t => {
  const events = turnEvents(11)
  const started = Promise.withResolvers()
  const first = await reviewHarness(t, events, { output: async (_request, _model, signal) => {
    started.resolve()
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    signal.throwIfAborted()
  } })
  first.notify(1)
  first.notify(10)
  await started.promise
  await first.close()
  assert.deepEqual(first.checkpoints.get('session').pending, { phase: 'model', through: 49, attempts: 0 })

  const next = await reviewHarness(t, events, { checkpoints: first.checkpoints })
  next.notify(11)
  await next.through(10)
  assert.equal(next.requests.length, 1)
})

test('expired review receipts are cleaned without removing outstanding approvals or recreating old operations', async t => {
  const { files, approvals, reopen, stores } = await setup(t)
  const now = Date.now()
  const signal = new AbortController().signal
  const first = { id: randomUUID(), expiresAt: now + reviewRetentionMs }
  const second = { id: randomUUID(), expiresAt: first.expiresAt }
  const change = { action: 'add', target: 'memory', content: '第一条' }
  const revision = files.readMemory().revision
  await approvals.stage(change, 'review', signal, revision, undefined, first)
  await approvals.stage({ ...change, content: '第二条' }, 'review', signal, revision, undefined, second)
  await approvals.resolve(first.id, 'reject', signal)
  assert.equal(stores.get('operations').size, 2)
  assert.deepEqual(Object.keys(stores.get('proposals').get(second.id)).sort(), ['createdAt', 'request', 'source'])
  await approvals.close()

  t.mock.method(Date, 'now', () => first.expiresAt)
  const reopened = await reopen()
  t.after(() => reopened.close())
  assert.equal(stores.get('operations').size, 0)
  assert.deepEqual(reopened.list().map(item => item.id), [second.id])
  assert.equal((await reopened.stage(change, 'review', signal, revision, undefined, first)).success, false)
  await reopened.resolve(second.id, 'reject', signal)
  assert.equal(stores.get('proposals').size, 0)
  assert.equal(stores.get('operations').size, 0)
})

test('startup drops an expired staging checkpoint for an idle session without calling the model', { timeout: 3000 }, async t => {
  const id = randomUUID()
  const checkpoint = { through: -1, pending: {
    phase: 'staging', through: 49, attempts: 1, expiresAt: Date.now() - 1,
    revisions: { memory: 'old', user: 'old' },
    operations: [{ id, change: { action: 'add', target: 'memory', content: '已过期' } }],
  } }
  const released = []
  const runner = await reviewHarness(t, [], { checkpoints: new Map([['session', checkpoint]]), approvalStore: {
    stage: () => assert.fail('expired suggestions must not be staged'),
    releaseReview: async ids => released.push(...ids),
  } })
  await runner.through(10)
  assert.deepEqual(runner.checkpoints.get('session'), { through: 49 })
  assert.deepEqual(released, [id])
  assert.equal(runner.requests.length, 0)
})

test('interim approval markers migrate out of the original approval domain on startup', async t => {
  const { approvals, reopen, stores } = await setup(t)
  await approvals.close()
  const original = { source: 'review', createdAt: Date.now(), request: { action: 'add', target: 'memory', content: '待审批' } }
  const active = randomUUID()
  const handled = randomUUID()
  stores.get('proposals').set(active, { ...original, reviewOperation: true })
  stores.get('proposals').set(handled, { resolvedReview: true })
  const reopened = await reopen()
  t.after(() => reopened.close())
  assert.deepEqual([...stores.get('proposals')], [[active, original]])
  assert.equal(stores.get('operations').get(active).handled, false)
  assert.equal(stores.get('operations').get(handled).handled, true)
})

test('delayed staging revalidates additions and only replaces entries that still match the reviewed snapshot', { timeout: 3000 }, async t => {
  const { files, approvals, approve } = await setup(t, '仍然适用的旧条目\n§\n已经过时的旧条目')
  const events = turnEvents(11)
  const output = () => [
    { action: 'add', target: 'memory', content: '先批准的提议' },
    { action: 'add', target: 'memory', content: '可以续办的新增' },
    { action: 'replace', target: 'memory', old_text: '仍然适用', content: '可以续办的替换' },
    { action: 'replace', target: 'memory', old_text: '已经过时', content: '需要跳过的替换' },
  ]
  const first = await reviewHarness(t, events, { files, output, approvalStore: {
    stage(...args) {
      if (args[0].content !== '先批准的提议') throw new Error('staging interrupted')
      return approvals.stage(...args)
    },
    releaseReview: approvals.releaseReview,
  } })
  first.notify(1)
  first.notify(10)
  await first.warning()
  const [item] = approvals.list()
  assert.equal((await approve({ approvalId: item.id })).outcome, 'approved')
  const memory = files.readField('memory')
  assert.equal(files.save('memory', memory.value.replace('已经过时的旧条目', '已经过时且被手动更正'), memory.revision), true)
  await first.close()

  const next = await reviewHarness(t, [], { files, checkpoints: first.checkpoints, approvalStore: approvals })
  await next.through(10)
  assert.equal(next.requests.length, 0)
  assert.deepEqual(approvals.list().map(proposal => proposal.request.content), ['可以续办的新增', '可以续办的替换'])
  assert.match(await next.warning(), /source file changed/)
})

test('review sees on-demand entries and truncates inputs without splitting emoji', { timeout: 3000 }, async t => {
  const memory = 'm'.repeat(2199) + '😀尾'
  const user = 'u'.repeat(1374) + '😀尾'
  const archived = '启动端口冲突的处理方法'
  const files = { readField: field => ({ value: field === 'soul' ? '简洁' : user, revision: 'rev' }), readMemory: () => ({ revision: 'rev', records: [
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
  assert.deepEqual(existing, { memory: memory.slice(0, -1), user: user.slice(0, -1), soul: '简洁',
    onDemandMemory: [{ id: 'on-demand', content: archived, appliesWhen: '仅 Web' }] })
  assert.deepEqual(turns[0], { user: turnUser.slice(0, -1), assistant: turnAssistant.slice(0, -1) })
})

test('background review reads and stages only the originating workspace memory', { timeout: 3000 }, async t => {
  const { files, approvals, approve } = await setup(t)
  const signal = new AbortController().signal
  const workspaces = mkdtempSync(join(tmpdir(), 'personal-review-workspaces-'))
  t.after(() => rmSync(workspaces, { recursive: true, force: true }))
  const workspace = join(workspaces, 'source')
  const other = join(workspaces, 'other')
  mkdirSync(workspace)
  mkdirSync(other)
  for (const [cwd, content] of [[workspace, '原工作区端口'], [other, '其他工作区端口']]) {
    await approve(await approvals.stage({ action: 'add', target: 'memory', scope: 'workspace', content },
      'chat', signal, undefined, undefined, undefined, realpathSync.native(cwd)))
  }
  const runner = await reviewHarness(t, turnEvents(10), {
    files, approvalStore: approvals, output: () => [{ action: 'add', target: 'memory', scope: 'workspace',
      content: '本次复盘结果' }],
  })
  runner.notify(1, 'session', workspace)
  runner.notify(10, 'session', workspace)
  await runner.through(10)
  assert.deepEqual(runner.requests[0].existing.onDemandMemory.map(entry => [entry.scope, entry.content]),
    [['workspace', '原工作区端口']])
  const [proposal] = approvals.list()
  assert.equal(proposal.workspace, realpathSync.native(workspace))
  assert.equal((await approve({ approvalId: proposal.id })).outcome, 'approved')
  assert.equal(files.workspaceMemory(realpathSync.native(other)).readMemory().records.length, 1)
})

test('background review enforces its payload budget and counts provider usage and proposal decisions', { timeout: 3000 }, async t => {
  const { approvals, files, approve, metrics } = await setup(t)
  const discardedEvidence = '来源文本不会传给模型'
  const runner = await reviewHarness(t, turnEvents(2, { user: () => '🌱'.repeat(1500) + discardedEvidence }), {
    files, metrics, approvalStore: approvals,
    settings: { ...reviewDefaults, batchTurns: 2, maxInputBytes: 4096, maxOutputTokens: 512 },
    usage: { inputTokens: 150, cacheReadTokens: 250, outputTokens: 20 },
    output: () => [
      { action: 'add', target: 'memory', content: '重复候选', evidence: discardedEvidence },
      { action: 'add', target: 'memory', content: '重复候选' },
      { action: 'add', target: 'user', content: '会被拒绝的偏好' },
      { action: 'add', target: 'memory', content: '需要工作区', scope: 'workspace' },
    ],
  })
  runner.notify(1)
  runner.notify(2)
  await runner.through(2)
  assert.equal(runner.wire.length, 1)
  assert.ok(runner.wire[0].bytes <= 4096)
  assert.equal(runner.wire[0].maxTokens, 512)
  assert.match(runner.requests[0].turns[0].user, /^🌱*$/u)
  const [approved, rejected] = approvals.list()
  assert.equal(approved.origin.excerpt, undefined)
  assert.equal((await approve({ approvalId: approved.id })).outcome, 'approved')
  assert.equal((await approvals.resolve(rejected.id, 'reject', new AbortController().signal)).outcome, 'rejected')
  assert.deepEqual(metrics.summary(true), {
    enabled: true,
    calls: { started: 0, completed: 1, failed: 0, withUsage: 1,
      inputTokens: 150, cacheReadTokens: 250, cacheWriteTokens: 0, outputTokens: 20 },
    proposals: { queued: 0, duplicate: 1, blocked: 1, approved: 1, rejected: 1 },
  })
})

test('disabling background review suppresses new model requests', { timeout: 3000 }, async t => {
  const runner = await reviewHarness(t, turnEvents(10), { settings: { ...reviewDefaults, enabled: false } })
  runner.notify(10)
  await runner.close()
  assert.deepEqual(runner.observations, [])
  assert.deepEqual(runner.requests, [])
})

test('background review batches two explicit corrections before reaching the normal threshold', { timeout: 3000 }, async t => {
  const runner = await reviewHarness(t, turnEvents(3, {
    user: index => index === 0 ? '纠正：项目名称是 Atlas' : index === 2 ? '更正：生成报告前先核对时区' : '继续',
  }), { settings: { ...reviewDefaults, correctionTrigger: true } })
  runner.notify(1)
  runner.notify(3)
  await runner.through(3)
  assert.equal(runner.requests.length, 1)
  assert.equal(runner.requests[0].turns.length, 3)
})

test('a profile atomically reserves its daily review budget across concurrent sessions', async t => {
  const { metrics } = await setup(t)
  const reserved = await Promise.all([metrics.startRequest(1), metrics.startRequest(1), metrics.startRequest(1)])
  assert.equal(reserved.filter(Boolean).length, 1)
  assert.equal(metrics.canStart(1), false)
  const admitted = reserved.find(Boolean)
  await metrics.finishRequest(admitted, 'failed')
  assert.equal(await metrics.startRequest(1), undefined)
  assert.deepEqual(metrics.summary(true, 1).budget, { used: 1, dailyRequestLimit: 1 })
})

test('defers unread turns until the UTC review budget renews', { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-10T23:59:00.000Z') })
  const { metrics } = await setup(t)
  const runner = await reviewHarness(t, turnEvents(3), {
    metrics, settings: { ...reviewDefaults, batchTurns: 1, dailyRequestLimit: 1 },
  })
  runner.notify(1)
  await runner.through(1)
  assert.equal(metrics.canStart(1), false)
  t.mock.timers.tick(60_000)
  runner.notify(3)
  await runner.through(2)
  assert.equal(runner.requests.length, 2)
  assert.equal(metrics.summary(true, 1).budget.used, 1)
})

test('delegation tasks and receipts cannot supply chat evidence or background review turns', { timeout: 3000 }, async t => {
  const { execute, approvals } = await setup(t)
  const events = turnEvents(12)
  for (const [index, rpcId] of ['delegate-' + 'a'.repeat(64), 'delegate-reply-' + randomUUID()].entries()) {
    events[index * 5 + 1].data.source.rpcId = rpcId
    const active = await execute('memory', { action: 'add', target: 'user', content: 'agent claim' },
      true, rpcId, events.slice(index * 5, index * 5 + 2))
    assert.equal(active.success, false)
    await execute('memory', { action: 'add', target: 'memory', content: 'proposal ' + index,
      evidence: '启动失败时检查环境变量' }, true, rpcId)
  }
  assert.deepEqual(approvals.list().map(item => item.origin), [{ sessionId: 'session-1' }, { sessionId: 'session-1' }])
  const runner = await reviewHarness(t, events)
  runner.notify(1)
  runner.notify(12)
  await runner.through(12)
  assert.deepEqual(runner.requests[0].turns.map(turn => turn.user),
    Array.from({ length: 10 }, (_, i) => `项目 ${i + 2} 使用 8080 端口`))
})

test('live review toggles skip turns from the disabled interval', { timeout: 3000 }, async t => {
  const events = turnEvents(3).map(event => ({ ...event, time: event.seq + 100 }))
  const settings = { ...reviewDefaults, enabled: true, batchTurns: 1 }
  const runner = await reviewHarness(t, events, { settings })
  runner.notify(1)
  await runner.through(1)
  settings.enabled = false
  runner.notify(2)
  settings.since = 108
  settings.enabled = true
  runner.notify(3)
  await runner.through(3)
  assert.deepEqual(runner.requests.map(request => request.turns[0].user), ['项目 0 使用 8080 端口', '项目 2 使用 8080 端口'])
})

test('only a committed project removal clears its exact memory, journals and approvals', async t => {
  const { watchWorkspaceRemoval } = await import('../lib/workspace-cleanup.js')
  const { dir, files, approvals, approve } = await setup(t)
  const agentId = randomUUID()
  const agent = openTextFiles(join(dir, 'managed-agents', agentId),
    Object.fromEntries(['memory', 'user', 'soul'].map(key => [key, { get: () => 'agent' }])))
  const workspace = join(dir, 'a')
  const other = join(dir, 'ab')
  const signal = new AbortController().signal
  const add = (path, content) => approvals.stage({ action: 'add', target: 'memory', scope: 'workspace', content },
    'chat', signal, undefined, undefined, undefined, path)
  for (const path of [workspace, other]) {
    await approve(await add(path, '测试记忆'))
    await add(path, '待审批')
    const store = files.workspaceMemory(path)
    store.journal.recall(['a'])
    const owned = agent.workspaceMemory(path)
    owned.saveMemory(store.readMemory().records, owned.readMemory().revision)
  }
  let enabled = false
  const items = new Map([['one', workspace], ['two', other]])
  const get = id => ({ id, path: items.get(id) })
  const ctx = { profileContext: { dir }, logger: { warn: assert.fail },
    workspaceRegistry: { get, list: () => [...items.keys()].map(get) },
    on(name, handler) { assert.equal(name, 'domain/changed'); return handler } }
  const emit = watchWorkspaceRemoval(ctx, { enabled: () => enabled }, { list: () => [{ id: agentId }] }, approvals, approvals)
  const remove = key => emit({ domain: 'workspace', table: 'workspaces', key, operation: 'deleted' })
  items.delete('one')
  remove('one')
  enabled = true
  remove('one')
  emit({ domain: 'workspace', table: 'workspaces', key: 'rollback', operation: 'put', value: { path: workspace } })
  remove('rollback')
  items.set('new', workspace)
  emit({ domain: 'workspace', table: '', operation: 'put', value: { workspaceIds: [...items.keys()] } })
  emit({ domain: 'workspace', table: '', operation: 'put', value: { workspaceIds: ['two'] } })
  assert.equal(files.workspaceMemory(workspace).readMemory().records.length, 1)
  assert.equal(approvals.list().length, 2)
  items.delete('new')
  remove('new')
  await new Promise(resolve => setImmediate(resolve))
  for (const owner of [files, agent]) {
    const target = owner.workspaceMemory(workspace)
    assert.deepEqual(target.readMemory().records, [])
    assert.deepEqual(target.journal.history(), [])
    assert.equal(target.journal.recalls().size, 0)
    assert.equal(owner.workspaceMemory(other).readMemory().records.length, 1)
  }
  assert.deepEqual(approvals.list().map(p => p.workspace), [other])
  assert.deepEqual(files.read(), { memory: '已有记忆', user: '已有偏好', soul: '现有设定' })
})

test('Soul chat edits use User limits and require approval for every operation', async t => {
  const { files, propose, approve, approvals } = await setup(t)
  const style = change => propose({ target: 'soul', ...change })
  const original = files.read()
  const add = await style({ action: 'add', content: '先说结论' })
  assert.equal(add.pending, true)
  assert.equal(add.limit, 1375)
  assert.deepEqual(files.read(), original)
  assert.equal((await approve(add)).outcome, 'approved')
  const replace = await style({ action: 'replace', old_text: '先说结论', content: '先说风险' })
  assert.match(files.read().soul, /先说结论/)
  assert.equal((await approvals.resolve(replace.approvalId, 'reject', new AbortController().signal)).outcome, 'rejected')
  assert.match(files.read().soul, /先说结论/)
  assert.equal((await style({ action: 'add', content: 'x'.repeat(1376) })).success, false)
  const remove = await style({ action: 'remove', old_text: '先说结论' })
  assert.match(files.read().soul, /先说结论/)
  assert.equal((await approve(remove)).outcome, 'approved')
  assert.deepEqual(files.read(), original)
})

test('Soul review proposes replacements and protects intervening manual edits', { timeout: 3000 }, async t => {
  const { files, approvals, approve } = await setup(t)
  const runner = await reviewHarness(t, turnEvents(10, { user: () => '请改为简洁风格' }), {
    files, approvalStore: approvals,
    output: () => [
      { action: 'replace', target: 'soul', old_text: '现有设定', content: '简洁风格' },
      { action: 'add', target: 'soul', content: '重点先行' },
      { action: 'remove', target: 'soul', old_text: '现有设定' },
    ],
  })
  runner.notify(1)
  runner.notify(10)
  await runner.through(10)
  assert.equal(runner.requests[0].existing.soul, '现有设定')
  assert.equal(approvals.list().length, 2)
  const proposal = approvals.list().find(p => p.request.action === 'replace')
  const addition = approvals.list().find(p => p.request.action === 'add')
  assert.equal(proposal.source, 'review')
  assert.equal(proposal.request.target, 'soul')
  assert.equal(files.read().soul, '现有设定')
  files.save('soul', '现有设定已修改', files.readField('soul').revision)
  assert.equal((await approve({ approvalId: proposal.id })).status, 409)
  assert.equal(files.read().soul, '现有设定已修改')
  assert.equal((await approve({ approvalId: addition.id })).outcome, 'approved')
  assert.equal(files.read().soul, '现有设定已修改\n§\n重点先行')
  assert.equal(files.read().user, '已有偏好')
})

test('memory review after restart sends each backlog run to its own provider and skips CLI turns', { timeout: 3000 }, async t => {
  const events = turnEvents(4, { providers: ['agent-plus-codex', 'other', 'test', 'test'] })
  const settings = { ...reviewDefaults, batchTurns: 2 }
  const first = await reviewHarness(t, events, { settings })
  first.notify(1)
  await first.close()
  assert.equal(first.requests.length, 0)
  const next = await reviewHarness(t, events, { settings, checkpoints: first.checkpoints })
  next.notify(4)
  await next.through(4)
  assert.deepEqual(next.requests.map(r => r.turns.map(turn => turn.user)),
    [['项目 1 使用 8080 端口'], ['项目 2 使用 8080 端口', '项目 3 使用 8080 端口']])
  assert.deepEqual(next.wire.map(request => request.provider), ['other', 'test'])
})

test('a switched-away backlog is reviewed with its own provider instead of being skipped', { timeout: 3000 }, async t => {
  const providers = [...Array(3).fill('a'), ...Array(2).fill('b')]
  const runner = await reviewHarness(t, turnEvents(5, { providers }), { settings: { ...reviewDefaults, batchTurns: 2 } })
  runner.notify(1)
  runner.notify(5)
  await runner.through(5)
  // The provider change closes the "a" run early, so its last turn is not left behind.
  assert.deepEqual(runner.wire.map(request => request.provider), ['a', 'a', 'b'])
  assert.deepEqual(runner.requests.map(r => r.turns.length), [2, 1, 2])
})

test('turns no reviewer may read advance the checkpoint instead of being rescanned', { timeout: 3000 }, async t => {
  const events = turnEvents(4, { providers: [...Array(3).fill('agent-plus-codex'), 'test'] })
  const runner = await reviewHarness(t, events)
  runner.notify(1)
  runner.notify(4)
  // Turns 1-3 used a CLI model; the checkpoint moves past them in one scan.
  await runner.through(3)
  assert.equal(runner.requests.length, 0)
})

test('a batch saved before per-turn targets is split by provider when it resumes', { timeout: 3000 }, async t => {
  const providers = ['a', 'b', ...Array(9).fill('a'), 'b']
  const events = turnEvents(12, { user: index => `${providers[index]}-turn-${index}`, providers })
  // The older release filtered by the latest provider and saved A0..A10 as one batch.
  const checkpoints = new Map([['session', { through: -1, pending: { phase: 'model', through: 54, attempts: 1 } }]])
  const runner = await reviewHarness(t, events, { checkpoints })
  runner.notify(12)
  await runner.through(11)
  assert.deepEqual(runner.wire.map(request => request.provider), ['a', 'b', 'a'])
  assert.deepEqual(runner.requests.map(r => r.turns.map(turn => turn.user)),
    [['a-turn-0'], ['b-turn-1'], Array.from({ length: 9 }, (_, index) => `a-turn-${index + 2}`)])
})
