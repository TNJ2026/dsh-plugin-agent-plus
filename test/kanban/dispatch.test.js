import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { boardIm, agentA, agentB, agentPlus, mount, session } from './harness.js'
import { freezePrompt } from '../../lib/kanban/prompt.js'

async function until(fn) {
  for (let n = 0; n < 300; n++) {
    const value = await fn()
    if (value) return value
    await delay(10)
  }
  assert.fail('Timed out: ' + fn)
}

async function setup(t, config = {}) {
  const agents = agentPlus()
  const sessions = new Map()
  sessions.flush = async () => true
  const live = new Map()
  const deliveries = []
  const registry = {
    archivedSessionIds: [],
    async archiveSession(id, options) {
      assert.deepEqual(options, { stopActivity: true })
      this.archivedSessionIds.push(id)
      live.get(id)?.end('interrupted')
    },
  }
  const services = { agents: live, sessions, workspaceRegistry: registry, sessionController: {
    async prompt({ sessionId, content, requestId }) {
      const agent = live.get(sessionId)
      const message = { id: randomUUID(), content, source: { kind: 'user', rpcId: requestId } }
      deliveries.push({ sessionId, message })
      agent.start(message)
    },
  } }
  agents.openAuxiliary = async (agentId, operationId) => {
    const sessionId = 's-' + operationId
    agents.owners.set(sessionId, { agentId, operationId, sessionId, ready: true, auxiliary: true })
    return openSession(sessionId)
  }
  function openSession(sessionId, header = {}) {
    if (sessions.has(sessionId)) return { sessionId }
    const events = []
    const current = { id: sessionId, header, snapshotEvents: () => events.slice(), get seq() { return events.length } }
    sessions.set(sessionId, current)
    let idle, turn = 0
    live.set(sessionId, {
      session: current, events, status: 'idle', whenIdle: () => idle?.promise,
      start(message) {
        idle = Promise.withResolvers()
        this.status = 'running'
        events.push({ type: 'turn/start', data: { turn: ++turn } }, { type: 'user/message', data: message },
          { type: 'step/start', data: { turn, step: 1 } })
      },
      end(kind = 'completed', error) {
        if (this.status === 'idle') return
        events.push({ type: 'turn/end', data: { turn, reason: { kind, error } } })
        this.status = 'idle'
        idle.resolve()
      },
    })
    return { sessionId }
  }
  const host = await mount(t, { agents, config, services })
  await host.toggle(true)
  const write = async (action, input) => (await host.request({ action, operationId: randomUUID(), ...input })).body
  const create = async (title, assigneeId = agentA, parents = []) => (await write('create', { title, assigneeId, parents })).task.id
  const detail = async id => (await host.request({ action: 'detail', id, archived: true })).body
  const task = id => host.storage.data.get('tasks').get(id)
  const current = id => host.storage.data.get('runs').get(task(id).currentRunId)
  const running = id => until(() => current(id)?.status === 'running' && live.get(current(id).sessionId))
  const auto = enabled => host.toggle(enabled, 'kanbanAutoDispatch')
  return { ...host, auto, services, openSession, live, sessions, registry, deliveries, create, detail, task, current, running, write }
}

test('automatic dispatch leaves unassigned tasks in Todo until they are assigned', async t => {
  const h = await setup(t)
  const unassigned = await h.create('Manual task', null)
  const assigned = await h.create('Assigned task')
  await h.auto(true)
  await h.running(assigned)

  assert.equal(h.task(unassigned).status, 'todo')
  assert.equal(h.deliveries.length, 1)

  const updated = await h.write('update', { id: unassigned, revision: h.task(unassigned).revision, assigneeId: agentB })
  assert.equal(updated.task.assigneeId, agentB)
  await h.scan()
  await h.running(unassigned)
  assert.equal(h.deliveries.length, 2)
})

test('a managed agent without a workspace runs tasks in their selected workspaces', async t => {
  const h = await setup(t)
  const workspaces = [{ id: 'one', path: '/one' }, { id: 'two', path: '/two' }]
  h.registry.list = () => workspaces
  h.registry.get = id => workspaces.find(item => item.id === id)
  h.agents.agents.get(agentA).workspaceId = undefined
  const open = h.agents.openAuxiliary
  const opened = []
  h.agents.openAuxiliary = async (agentId, operationId, workspaceId) => {
    opened.push(workspaceId)
    return open(agentId, operationId)
  }
  assert.match((await h.write('create', { title: 'Missing workspace', assigneeId: agentA })).error, /执行工作区/)
  const first = (await h.write('create', { title: 'First', assigneeId: agentA, workspaceId: 'one' })).task.id
  const second = (await h.write('create', { title: 'Second', assigneeId: agentA, workspaceId: 'two' })).task.id
  await h.auto(true)
  const a = await h.running(first)
  assert.equal(h.current(first).workspaceId, 'one')
  await h.call('kanban_complete', a.session, { id: first, summary: 'finished' })
  a.end()
  await until(() => !h.task(first).currentRunId)
  await h.scan()
  await h.running(second)
  assert.equal(h.current(second).workspaceId, 'two')
  assert.deepEqual(opened, ['one', 'two'])
})

test('reusing a managed conversation serializes runs and stopping preserves the existing session', async t => {
  const h = await setup(t, { kanbanMaxRunsPerAgent: 2 })
  const sessionId = 'session-a'
  const ws = { id: 'w', path: '/project', sessionIds: [sessionId] }
  h.registry.get = id => id === ws.id ? ws : undefined
  h.registry.list = () => [ws]
  h.openSession(sessionId, { cwd: ws.path })
  const agent = h.live.get(sessionId)
  h.services.sessionController.resolveAgent = async id => ({ agent: h.live.get(id) })
  h.services.sessionController.list = async () => ({ items: [{ sessionId, cwd: ws.path, projections: { values: { title: 'Existing chat' } } }] })
  h.services.sessionController.cancel = async ({ sessionId: id }) => h.live.get(id).end('interrupted')
  h.agents.openAuxiliary = () => assert.fail('existing task must not create another session')
  const options = await h.request({ action: 'executionSessions', workspaceId: ws.id, assigneeId: agentA })
  assert.equal(options.body[0].title, 'Existing chat')
  assert.equal((await h.request({ action: 'executionSessions', workspaceId: ws.id, assigneeId: agentB })).body.length, 0)
  assert.match((await h.write('create', { title: 'wrong owner', assigneeId: agentB, workspaceId: ws.id, executionSessionId: sessionId })).error, /负责人/)
  assert.match((await h.write('create', { title: 'worktree', assigneeId: agentA, workspaceId: ws.id, executionSessionId: sessionId, worktree: true })).error, /worktree|工作树/)
  const create = title => h.write('create', { title, assigneeId: agentA, workspaceId: ws.id, executionSessionId: sessionId }).then(result => result.task.id)
  const first = await create('First')
  const second = await create('Second')
  // Existing unrelated work must finish before the dispatcher can enqueue anything.
  agent.start({ id: 'unrelated', source: { kind: 'user' }, content: [{ type: 'text', text: 'previous question' }] })
  await h.auto(true)
  await h.scan()
  assert.equal(h.deliveries.length, 0)
  agent.end()
  const tree = Promise.withResolvers()
  let treeBusy = true, treeWaits = 0
  h.services.subagents = { waitForTreeWork: () => treeBusy ? (treeWaits++, tree.promise) : false }
  await h.scan()
  await until(() => treeWaits > 0)
  for (let i = 0; i < 3; i++) await h.scan()
  assert.equal(treeWaits, 1)
  assert.equal(h.deliveries.length, 0)
  assert.equal((await h.detail(first)).runs.length, 0)
  assert.equal((await h.detail(first)).comments.length, 0)
  treeBusy = false
  tree.resolve(true)
  await h.scan()
  await h.running(first)
  assert.equal(h.current(first).sessionId, sessionId)
  assert.equal(h.current(first).reusedSession, true)
  assert.equal(h.deliveries.length, 1)
  assert.equal(h.task(second).currentRunId, null)
  const completed = await h.call('kanban_complete', agent.session, { id: first, summary: 'done' }, 'first')
  assert.equal(completed.task.status, 'done')
  agent.end()
  await until(() => !h.task(first).currentRunId)
  await h.scan()
  await h.running(second)
  assert.equal(h.current(second).sessionId, sessionId)
  assert.equal(h.deliveries.length, 2)
  const secondRun = h.current(second).id
  await h.write('stop', { id: second, runId: secondRun })
  await until(() => !h.task(second).currentRunId)
  const [run] = (await h.detail(second)).runs
  assert.equal(run.cleanupConfirmed, true)
  assert.equal(run.status, 'interrupted')
  assert.equal(h.task(second).pendingVerificationRunId, null)
  assert.deepEqual(h.registry.archivedSessionIds, [])
  assert.equal(h.live.get(sessionId), agent)
})

test('a delayed idle tree check allows dispatch without repeatedly checking the same candidate', async t => {
  const h = await setup(t)
  const sessionId = 'session-a'
  const ws = { id: 'w', path: '/project', sessionIds: [sessionId] }
  h.registry.get = id => id === ws.id ? ws : undefined
  h.registry.list = () => [ws]
  h.openSession(sessionId, { cwd: ws.path })
  h.services.sessionController.resolveAgent = async id => ({ agent: h.live.get(id) })
  let checks = 0
  h.services.subagents = { async waitForTreeWork() {
    checks++
    await delay(5)
    return false
  } }
  const { task } = await h.write('create', { title: 'Delayed idle tree', assigneeId: agentA,
    workspaceId: ws.id, executionSessionId: sessionId })
  await h.auto(true)
  await h.running(task.id)
  assert.equal(h.deliveries.length, 1)
  assert.equal(h.deliveries[0].sessionId, sessionId)
  assert.ok(checks <= 4, 'unexpected tree checks: ' + checks)
  assert.equal((await h.detail(task.id)).runs.length, 1)
})

function registerExecutionSessions(h) {
  const ws = { id: 'w', path: '/project', sessionIds: ['session-a'] }
  h.registry.get = id => id === ws.id ? ws : undefined
  h.registry.list = () => [ws]
  const open = h.agents.openAuxiliary
  const opened = []
  h.agents.openAuxiliary = async (...args) => {
    const result = await open(...args)
    ws.sessionIds.push(result.sessionId)
    opened.push(result.sessionId)
    return result
  }
  h.services.sessionController.resolveAgent = async id => ({ agent: h.live.get(id) })
  return { ws, opened }
}

test('a prompt-created task chain resolves the first new conversation and reuses it in sequence', async t => {
  const h = await setup(t, { kanbanMaxRunsPerAgent: 3 })
  const { ws, opened } = registerExecutionSessions(h)
  const planner = session('session-a')
  const first = (await h.call('kanban_create', planner, { title: 'Plan', assignee: agentA, workspaceId: ws.id }, 'plan')).task.id
  const next = async (title, source) => (await h.call('kanban_create', planner, {
    title, assignee: agentA, workspaceId: ws.id, executionSourceTaskId: source,
  }, title)).task.id
  const second = await next('Implement', first)
  const third = await next('Verify', second)
  assert.equal(opened.length, 0)
  assert.equal((await h.detail(second)).parents[0].id, first)
  assert.equal((await h.detail(third)).parents[0].id, second)
  assert.match((await h.write('update', { id: first, revision: h.task(first).revision, executionSourceTaskId: third })).error, /循环/)
  assert.match((await h.write('create', { title: 'Wrong owner', assigneeId: agentB, workspaceId: ws.id, executionSourceTaskId: first })).error, /负责人/)
  assert.match((await h.write('unlink', { parentId: first, childId: second, revision: h.task(second).revision })).error, /来源任务/)
  await h.auto(true)
  await h.running(first)
  const sessionId = h.current(first).sessionId
  const agent = h.live.get(sessionId)
  for (const [index, id] of [first, second, third].entries()) {
    await h.running(id)
    assert.equal(h.current(id).sessionId, sessionId)
    assert.equal(Boolean(h.current(id).reusedSession), index > 0)
    assert.equal(h.deliveries.length, index + 1)
    assert.equal((await h.call('kanban_complete', agent.session, { id, summary: 'done' }, id)).task.status, 'done')
    if (index < 2) {
      await h.scan()
      assert.equal(h.deliveries.length, index + 1)
    }
    agent.end()
    await until(() => !h.task(id).currentRunId)
    await h.scan()
  }
  assert.deepEqual(opened, [sessionId])
  assert.deepEqual(h.registry.archivedSessionIds, [])
})

test('consecutive failures and manual recovery keep one session and three independent runs', async t => {
  const h = await setup(t)
  const { opened } = registerExecutionSessions(h)
  const id = await h.create('Retry after provider error')
  await h.auto(true)
  const first = await h.running(id)
  first.end('error')
  await until(() => h.task(id).status === 'ready')
  await h.scan()
  const second = await h.running(id)
  second.end('error')
  await until(() => h.task(id).status === 'blocked' && !h.task(id).currentRunId)
  await h.write('transition', { id, revision: h.task(id).revision, to: 'ready' })
  await h.scan()
  const third = await h.running(id)
  assert.equal((await h.call('kanban_complete', third.session, { id, summary: 'recovered' })).task.status, 'done')
  third.end()
  await until(() => !h.task(id).currentRunId)
  const { runs } = await h.detail(id)
  assert.deepEqual(opened, [first.session.id])
  assert.deepEqual(runs.map(run => run.status), ['failed', 'failed', 'completed'])
  assert.deepEqual(runs.map(run => run.firstTurn), [1, 2, 3])
  assert.equal(new Set(runs.map(run => run.requestId)).size, 3)
})

test('agent tools persist the fresh session preference and reject conflicting bindings', async t => {
  const h = await setup(t)
  registerExecutionSessions(h)
  const planner = session('session-a')
  const { task } = await h.call('kanban_create', planner, { title: 'Fresh', assignee: agentA, freshSession: true }, 'fresh')
  assert.equal(task.freshSession, true)
  const conflict = await h.write('update', { id: task.id, revision: task.revision, executionSessionId: planner.id })
  assert.match(conflict.error, /每次新建会话/)
  const updated = await h.call('kanban_update', planner, { id: task.id, revision: task.revision, freshSession: false }, 'auto')
  assert.equal(updated.task.freshSession, false)
})

for (const mode of ['auto', 'fresh', 'archived', 'deleted', 'reassigned', 'workspace']) {
  test('unblocking a task chooses the correct session: ' + mode, async t => {
    const h = await setup(t)
    const { ws, opened } = registerExecutionSessions(h)
    const id = await h.create('Resume')
    await h.auto(true)
    const first = await h.running(id)
    await h.call('kanban_block', first.session, { id, reason: 'waiting' })
    first.end()
    await until(() => !h.task(id).currentRunId)
    if (mode === 'archived') await h.registry.archiveSession(first.session.id, { stopActivity: true })
    if (mode === 'deleted') ws.sessionIds = ws.sessionIds.filter(value => value !== first.session.id)
    if (mode === 'workspace') {
      const other = { id: 'other', path: '/other', sessionIds: [] }
      h.registry.list = () => [ws, other]
      h.registry.get = key => h.registry.list().find(item => item.id === key)
      const result = await h.write('update', { id, revision: h.task(id).revision, workspaceId: other.id })
      assert.equal(result.task.workspaceId, other.id)
    }
    if (mode === 'fresh' || mode === 'reassigned') {
      const patch = mode === 'fresh' ? { freshSession: true } : { assigneeId: agentB }
      const result = await h.write('update', { id, revision: h.task(id).revision, ...patch })
      assert.equal(result.error, undefined)
    }
    await h.write('transition', { id, revision: h.task(id).revision, to: 'ready' })
    await h.scan()
    const second = await h.running(id)
    assert.equal(second.session.id === first.session.id, mode === 'auto')
    assert.equal(opened.length, mode === 'auto' ? 1 : 2)
    assert.equal((await h.call('kanban_complete', second.session, { id, summary: 'done' })).task.status, 'done')
    second.end()
    await until(() => !h.task(id).currentRunId)
  })
}

test('a manually completed source with no execution session blocks the continuation', async t => {
  const h = await setup(t)
  const first = await h.create('Manual completion')
  const second = (await h.write('create', { title: 'Continue', assigneeId: agentA, executionSourceTaskId: first })).task.id
  await h.write('transition', { id: first, revision: h.task(first).revision, to: 'ready' })
  await h.write('transition', { id: first, revision: h.task(first).revision, to: 'done', summary: 'done manually' })
  assert.equal(h.task(first).status, 'done')
  await h.auto(true)
  await until(() => h.task(second).status === 'blocked')
  assert.match((await h.detail(second)).comments.at(-1).body, /没有可复用/)
  assert.equal(h.deliveries.length, 0)
})

test('stopping a queued run retracts only its own message from the existing conversation', async t => {
  const h = await setup(t)
  const sessionId = 'session-a'
  const ws = { id: 'w', path: '/project', sessionIds: [sessionId] }
  h.registry.get = id => id === ws.id ? ws : undefined
  h.registry.list = () => [ws]
  h.openSession(sessionId, { cwd: ws.path })
  const agent = h.live.get(sessionId)
  h.services.sessionController.resolveAgent = async id => ({ agent: h.live.get(id) })
  h.services.sessionController.prompt = async ({ requestId, content }) => {
    agent.events.push({ type: 'agent/inbox/spliced', data: {
      target: 'next-turn', start: 0, inserted: [{ id: 'queued-task', source: { kind: 'user', rpcId: requestId }, content }],
    } })
  }
  h.services.sessionController.updateQueue = async input => {
    assert.deepEqual(input, { sessionId, itemId: 'queued-task', action: { kind: 'remove' } })
    agent.events.push({ type: 'agent/inbox/spliced', data: {
      target: 'next-turn', start: 0, inserted: [], removedCount: 1, outcome: 'canceled',
    } })
  }
  h.services.sessionController.cancel = () => assert.fail('must not cancel unrelated turns')
  const { task } = await h.write('create', { title: 'Queued run', assigneeId: agentA, workspaceId: ws.id, executionSessionId: sessionId })
  await h.auto(true)
  await until(() => h.current(task.id)?.status === 'queued')
  await h.write('stop', { id: task.id, runId: h.current(task.id).id })
  await until(() => !h.task(task.id).currentRunId)
  const [run] = (await h.detail(task.id)).runs
  assert.equal(run.cleanupConfirmed, true)
  assert.equal(run.status, 'interrupted')
  assert.deepEqual(h.registry.archivedSessionIds, [])
})

test('an ordinary existing conversation can execute a default-agent task and return to normal chat', async t => {
  const h = await setup(t)
  const sessionId = 'ordinary-existing', ws = { id: 'project', path: '/project', sessionIds: [sessionId] }
  h.registry.get = id => id === ws.id ? ws : undefined
  h.registry.list = () => [ws]
  h.openSession(sessionId, { cwd: ws.path })
  h.services.sessionController.create = () => assert.fail('must reuse existing conversation')
  h.services.sessionController.resolveAgent = async id => ({ agent: h.live.get(id) })
  const agent = h.live.get(sessionId)
  const result = await h.write('create', { title: 'Use chat', assigneeId: 'default:project', executionSessionId: sessionId })
  const id = result.task.id
  await h.auto(true)
  await h.running(id)
  assert.equal(h.current(id).sessionId, sessionId)
  assert.equal((await h.call('kanban_complete', agent.session, { id, summary: 'done' })).task.status, 'done')
  agent.end()
  await until(() => !h.task(id).currentRunId)
  assert.ok((await h.call('kanban_list', agent.session, {})).tasks)
  assert.deepEqual(await h.call('kanban_complete', agent.session, { id, summary: 'second' }), { unavailable: true })
})

test('ordinary chats using the selected managed agent are eligible for existing-session runs', async t => {
  const h = await setup(t)
  const sessionId = 'selected-agent-chat', ws = { id: 'w', path: '/project', sessionIds: [sessionId] }
  h.registry.list = () => [ws]
  h.registry.get = id => id === ws.id ? ws : undefined
  h.openSession(sessionId, { cwd: ws.path })
  const agent = h.live.get(sessionId)
  agent.model = { current: () => ({ provider: 'agent-plus-agents', model: agentA }) }
  h.services.sessionController.resolveAgent = async id => ({ agent: h.live.get(id) })
  h.services.sessionController.list = async () => ({ items: [{ sessionId, cwd: ws.path, projections: { values: { title: 'Agent chat' } } }] })
  h.agents.openAuxiliary = () => assert.fail('must reuse original conversation')
  const options = await h.request({ action: 'executionSessions', workspaceId: ws.id, assigneeId: agentA })
  assert.equal(options.body[0].id, sessionId)
  const result = await h.write('create', { title: 'Use selected agent', workspaceId: ws.id, assigneeId: agentA, executionSessionId: sessionId })
  const id = result.task.id
  await h.auto(true)
  await h.running(id)
  assert.equal(h.current(id).sessionId, sessionId)
  assert.equal((await h.call('kanban_complete', agent.session, { id, summary: 'done' })).task.status, 'done')
  agent.end()
  await until(() => !h.task(id).currentRunId)
  assert.equal(h.agents.ownerOf(sessionId), undefined)
})

test('review stays bound to the run, waits for the tree and releases archived dependencies only after settlement', async t => {
  const h = await setup(t)
  const tree = Promise.withResolvers()
  h.services.subagents = { waitForTreeWork: () => tree.promise }
  const id = await h.create('parent')
  const child = await h.create('child', agentB, [id])
  await h.auto(true)
  const a = await h.running(id)
  const runId = h.current(id).id
  assert.match((await h.call('kanban_complete', session('session-a'), { id, summary: 'wrong' })).error, /当前执行/)
  a.end()
  a.start({ id: 'other', source: { kind: 'user' } })
  h.agents.agents.get(agentA).enabled = false
  assert.deepEqual(await h.call('kanban_list', a.session, {}), { unavailable: true })
  const result = await h.call('kanban_request_review', a.session, { id, summary: 'approved' })
  assert.equal(result.task.status, 'review')
  assert.equal((await h.write('transition', { id, revision: h.task(id).revision, to: 'done', runId })).task.summary, 'approved')
  await h.write('transition', { id, revision: h.task(id).revision, to: 'archived' })
  a.end()
  await h.scan()
  assert.equal(h.task(child).status, 'todo')
  tree.resolve(false)
  await until(() => !h.task(id).currentRunId)
  await h.scan()
  await h.running(child)
  assert.match(h.deliveries[1].message.content[0].text, /approved/)
  assert.equal((await h.detail(id)).runs[0].status, 'completed')
})

test('incomplete and failed attempts count once, keep distinct snapshots and stop at the limit', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const h = await setup(t)
  registerExecutionSessions(h)
  const id = await h.create('work')
  await h.auto(true)
  const a = await h.running(id)
  a.events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Previously completed analysis ' + 'x'.repeat(5000) }] } } })
  a.end()
  await until(() => h.task(id).status === 'ready')
  assert.equal(h.task(id).retryAt, now + 60000)
  assert.equal(h.task(id).lastFailure.length, 2000)
  await h.scan()
  assert.equal(h.task(id).currentRunId, null)
  assert.equal((await h.detail(id)).runs.length, 1)
  now = h.task(id).retryAt
  await h.scan()
  const b = await h.running(id)
  assert.match(h.current(id).prompt, /Previously completed analysis/)
  assert.equal(a.session.id, b.session.id)
  assert.equal(h.current(id).reusedSession, true)
  assert.equal(h.deliveries.length, 2)
  b.end('error')
  await until(() => h.task(id).status === 'blocked')
  const detail = await h.detail(id)
  assert.equal(detail.task.failures, 2)
  assert.deepEqual(detail.runs.map(row => row.status), ['incomplete', 'failed'])
  assert.equal(detail.comments.length, 2)
  await h.auto(false)
  await h.write('transition', { id, revision: detail.task.revision, to: 'ready' })
  assert.match((await h.call('kanban_block', a.session, { id, reason: 'old' })).error, /当前执行/)
  assert.equal(h.task(id).failures, 0)
})

test('board reports CLI limits without copying arbitrary provider messages into comments', async t => {
  const h = await setup(t, { kanbanFailureLimit: 1 })
  await h.auto(true)
  for (const message of ['Codex 单轮工具调用已达上限（1024 次）。', 'Antigravity 生成超时（1800 秒）。', 'Claude Code 原生工具响应超时（1800 秒）。', 'Codex App Server 响应超时（1800 秒）。', 'private provider payload']) {
    const id = await h.create('work')
    await h.scan()
    const agent = await h.running(id)
    agent.end('error', { message, code: 'UNKNOWN' })
    await until(() => h.task(id).status === 'blocked')
    const detail = await h.detail(id)
    const expected = '执行未成功：' + (!message.startsWith('private') ? message : '请打开执行会话查看错误详情。')
    assert.equal(detail.task.lastFailure, expected)
    assert.equal(detail.runs[0].endReason, expected)
    assert.equal(detail.comments[0].body, expected)
  }
})

test('user stop archives only the run session and does not count a failure', async t => {
  const h = await setup(t)
  const id = await h.create('stop')
  await h.auto(true)
  const a = await h.running(id)
  const { revision, currentRunId: runId } = h.task(id)
  await h.call('kanban_comment', a.session, { id, body: 'progress' })
  assert.ok(h.task(id).revision > revision)
  assert.ok((await h.write('stop', { id, runId: randomUUID() })).error)
  assert.ok((await h.write('stop', { id, revision, runId })).task)
  await until(() => !h.task(id).currentRunId)
  assert.deepEqual(h.registry.archivedSessionIds, [a.session.id])
  assert.equal(h.task(id).failures, 0)
  assert.equal((await h.detail(id)).runs[0].status, 'interrupted')
  assert.equal(h.task(id).status, 'blocked')
  await h.scan()
  const done = await h.write('transition', { id, revision: h.task(id).revision, to: 'done', summary: 'manual' })
  assert.equal(done.task.status, 'done')
  await h.scan()
  assert.equal(h.deliveries.length, 1)
})

test('a running task can only be deleted after stopping and settling its execution', async t => {
  const h = await setup(t)
  const id = await h.create('delete after stop')
  await h.auto(true)
  const a = await h.running(id)
  const runId = h.current(id).id
  const remove = () => h.request({ action: 'delete', operationId: randomUUID(), id, revision: h.task(id).revision })
  assert.equal((await remove()).status, 409)
  await h.write('stop', { id, runId })
  await until(() => !h.task(id).currentRunId)
  assert.equal(h.task(id).status, 'blocked')
  assert.deepEqual((await remove()).body, { deleted: id })
  assert.equal(h.task(id), undefined)
  assert.equal(h.storage.data.get('runs').get(runId).sessionId, a.session.id)
  assert.equal((await h.request({ action: 'detail', id })).status, 404)
  await h.scan()
  assert.equal(h.deliveries.length, 1)
})

test('restart follows the delivered message without another prompt and refuses edited content', async t => {
  const h = await setup(t)
  const id = await h.create('edit')
  await h.auto(true)
  const a = await h.running(id)
  const runId = h.current(id).id
  await h.unmount()
  const { message } = h.deliveries[0]
  const insert = text => ({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0,
    inserted: [{ ...message, content: [{ type: 'text', text }] }], removedCount: 1 } })
  a.events.unshift(insert('changed'), insert(message.content[0].text))
  const reopened = await mount(t, { ...h, dir: h.profile })
  await until(() => h.task(id).pendingVerificationRunId)
  assert.equal(h.deliveries.length, 1)
  assert.equal(h.task(id).status, 'blocked')
  await reopened.toggle(false, 'kanbanAutoDispatch')
  const verify = revision => reopened.request({ action: 'verify', operationId: randomUUID(), id, runId, revision })
  assert.equal((await reopened.request({ action: 'transition', operationId: randomUUID(), id,
    revision: h.task(id).revision, to: 'done', summary: 'unverified' })).status, 409)
  assert.equal((await verify(1)).status, 409)
  assert.equal((await verify(h.task(id).revision)).body.task.status, 'ready')
})

test('frozen prompts retain feedback and recent whole comments within both limits', () => {
  const task = { id: 'id', title: '标题', feedback: '请重做' }
  const comments = ['旧'.repeat(900), '请重做', '最新🙂'].map(body => ({ body }))
  const snapshot = freezePrompt(task, [], comments, { available: 500 }, 500)
  assert.match(snapshot.prompt, /请重做.*最新🙂.*省略 1/s)
  assert.equal(snapshot.estimate.tokens, Buffer.byteLength(snapshot.prompt))
  assert.match(freezePrompt({ ...task, body: '中'.repeat(300) }, [], [], { available: 500 }, 500).error, /正文.*Token/)
})

test('timeout releases capacity independently of a hung tree and preserves an early result for verification', async t => {
  const h = await setup(t, { kanbanRunTimeoutSeconds: 1 })
  const tree = Promise.withResolvers()
  h.services.subagents = { waitForTreeWork: agent => agent.session.id === first.session.id ? tree.promise : false }
  const id = await h.create('stuck')
  const next = await h.create('next')
  await h.auto(true)
  const first = await h.running(id)
  const runId = h.current(id).id
  await h.call('kanban_complete', first.session, { id, summary: 'draft' })
  first.end()
  await h.scan()
  assert.equal(h.task(next).status, 'ready')
  await until(() => h.task(id).pendingVerificationRunId === runId)
  assert.equal(h.task(id).status, 'done')
  await h.scan()
  await h.running(next)
  tree.resolve(false)
  await delay(10)
  assert.equal((await h.detail(id)).runs[0].status, 'timed_out')
  assert.equal(h.task(id).pendingVerificationRunId, runId)
})

test('review return requires settlement and the next snapshot includes the feedback', async t => {
  const h = await setup(t)
  registerExecutionSessions(h)
  const id = await h.create('review')
  await h.auto(true)
  const first = await h.running(id)
  const runId = h.current(id).id
  await h.call('kanban_request_review', first.session, { id, summary: 'first' })
  const reject = () => h.write('transition', { id, revision: h.task(id).revision, to: 'ready', runId, reason: 'add sources' })
  assert.match((await reject()).error, /结算/)
  first.end()
  await until(() => !h.task(id).currentRunId)
  await reject()
  await h.scan()
  const second = await h.running(id)
  assert.equal(second.session.id, first.session.id)
  assert.notEqual(h.current(id).id, runId)
  assert.match(h.current(id).prompt, /add sources/)
  await h.call('kanban_request_review', second.session, { id, summary: 'second' })
  assert.match((await h.write('transition', { id, revision: h.task(id).revision, to: 'done', runId })).error, /变化/)
  assert.equal(h.task(id).candidate.summary, 'second')
})

test('model recheck blocks a frozen prompt before sending and archives the empty session', async t => {
  const h = await setup(t)
  h.services.agentDefaultModel = { currentSelection: () => ({ provider: 'p', model: 'large' }) }
  h.services.llm = { resolveModelInfo: async (_, model) => ({ context: { contextWindow: model === 'large' ? 128000 : 1024 } }) }
  const open = h.agents.openAuxiliary
  h.agents.openAuxiliary = async (...args) => {
    const result = await open(...args)
    h.live.get(result.sessionId).model = { current: () => ({ provider: 'p', model: 'small' }) }
    return result
  }
  const id = await h.create('resize')
  await h.auto(true)
  await until(() => h.task(id).status === 'blocked')
  assert.equal(h.deliveries.length, 0)
  assert.equal(h.registry.archivedSessionIds.length, 1)
  assert.equal(h.task(id).failures, 0)
  assert.equal((await h.detail(id)).runs[0].status, 'canceled')
})

test('a late prompt acknowledgement cannot revive a stopped attempt', async t => {
  const h = await setup(t)
  const gate = Promise.withResolvers()
  const send = h.services.sessionController.prompt
  h.services.sessionController.prompt = async request => { await send(request); await gate.promise }
  const id = await h.create('sending')
  await h.auto(true)
  await until(() => h.deliveries.length)
  const runId = h.current(id).id
  await h.write('stop', { id, revision: h.task(id).revision, runId })
  await until(() => !h.task(id).currentRunId)
  gate.resolve()
  await delay(10)
  assert.equal(h.task(id).status, 'blocked')
  assert.equal(h.task(id).failures, 0)
  assert.equal((await h.detail(id)).comments.length, 1)
})

test('claim and settlement survive partial writes without duplicate prompts or failure counts', async t => {
  const h = await setup(t)
  const id = await h.create('recover')
  h.storage.fail = (_, table) => table === 'tasks' && h.storage.data.get('runs').size === 1
  await h.auto(true)
  await until(() => h.storage.data.get('runs').size)
  assert.equal(h.deliveries.length, 0)
  await h.unmount()
  h.storage.fail = undefined
  const options = { ...h, dir: h.profile }
  const host = await mount(t, options)
  const a = await h.running(id)
  await host.toggle(false, 'kanbanAutoDispatch')
  h.storage.fail = (_, table) => table === 'events'
  a.end()
  await until(() => h.task(id).failures === 1)
  await host.unmount()
  h.storage.fail = undefined
  for (let i = 0; i < 2; i++) {
    const reopened = await mount(t, options)
    const { body } = await reopened.request({ action: 'detail', id })
    assert.equal(body.task.failures, 1)
    assert.equal(body.comments.length, 1)
    assert.equal(body.runs.length, 1)
    assert.equal(body.events.at(-1).revision, body.task.revision)
    assert.equal(h.deliveries.length, 1)
    await reopened.unmount()
  }
})

test('recovery blocks unconfirmed child work without charging another failure', async t => {
  const h = await setup(t)
  const id = await h.create('children')
  await h.auto(true)
  const a = await h.running(id)
  await h.unmount()
  a.events.push({ type: 'subagent/catalog', data: { childId: 'child', mode: 'continuable' } })
  a.end()
  h.live.delete(a.session.id)
  await mount(t, { ...h, dir: h.profile })
  await until(() => h.task(id).pendingVerificationRunId)
  assert.equal(h.task(id).failures, 0)
  assert.equal(h.task(id).status, 'blocked')
  assert.match([...h.storage.data.get('runs').values()][0].endReason, /restart_unconfirmed.*child/)
})

test('disabling dispatch cancels preparation but preserves the binding of a delivered run', async t => {
  const h = await setup(t)
  const gate = Promise.withResolvers()
  const open = h.agents.openAuxiliary
  h.agents.openAuxiliary = async (agentId, operationId) => {
    if (agentId === agentB) await gate.promise
    return open(agentId, operationId)
  }
  const id = await h.create('delivered')
  const other = await h.create('preparing', agentB)
  await h.auto(true)
  const agent = await h.running(id)
  await h.auto(false)
  gate.resolve()
  await until(() => !h.task(other).currentRunId)
  assert.equal(h.task(other).status, 'ready')
  assert.equal(h.task(other).failures, 0)
  assert.equal(h.deliveries.length, 1)
  assert.equal((await h.call('kanban_complete', agent.session, { id, summary: 'delivered' })).task.status, 'done')
  agent.end()
  await until(() => !h.task(id).currentRunId)
  assert.equal((await h.detail(id)).runs[0].status, 'completed')
})

test('cold queued delivery stays pending through restart and stops without activating an agent', async t => {
  const h = await setup(t)
  h.services.sessionController.prompt = async ({ sessionId, requestId, content }) => {
    h.live.get(sessionId).events.push({ type: 'agent/inbox/spliced', data: {
      target: 'next-turn', start: 0, inserted: [{ id: 'queued', source: { kind: 'user', rpcId: requestId }, content }],
    } })
    h.live.delete(sessionId)
  }
  const id = await h.create('queued')
  await h.auto(true)
  await until(() => h.current(id)?.status === 'queued')
  await h.unmount()
  const host = await mount(t, { ...h, dir: h.profile })
  await host.scan()
  assert.equal(h.task(id).status, 'running')
  const { revision, currentRunId } = h.task(id)
  await host.request({ action: 'stop', id, revision, runId: currentRunId, operationId: randomUUID() })
  await until(() => !h.task(id).currentRunId)
  assert.equal(h.live.size, 0)
  assert.equal(h.task(id).pendingVerificationRunId, null)
  assert.equal(h.task(id).failures, 0)
})

test('oversized required content blocks before claim and leaves the original body intact', async t => {
  const h = await setup(t, { kanbanPromptMaxChars: 250 })
  const body = '中文🙂'.repeat(200)
  const { task } = await h.write('create', { title: 'too big', body, assigneeId: agentA })
  await h.auto(true)
  await until(() => h.task(task.id).status === 'blocked')
  const detail = await h.detail(task.id)
  assert.equal(detail.runs.length, 0)
  assert.equal(detail.task.body, body)
  assert.match(detail.comments[0].body, /正文.*字符/)
})

test('restart after delivery before acknowledgement reuses the original session and request', async t => {
  const h = await setup(t)
  const gate = Promise.withResolvers()
  const prompt = h.services.sessionController.prompt
  h.services.sessionController.prompt = async request => {
    await prompt(request)
    await gate.promise
  }
  const id = await h.create('lost acknowledgement')
  await h.auto(true)
  await until(() => h.deliveries.length === 1)
  const row = h.current(id)
  assert.equal(row.status, 'sending')
  await h.unmount()
  const host = await mount(t, { ...h, dir: h.profile })
  const agent = await h.running(id)
  gate.resolve()
  await host.scan()
  assert.equal(h.current(id).requestId, row.requestId)
  assert.equal(agent.session.id, row.sessionId)
  assert.equal(h.deliveries.length, 1)
  assert.equal(h.sessions.size, 1)
  await host.call('kanban_complete', agent.session, { id, summary: 'done' })
  agent.end()
  await until(() => !h.task(id).currentRunId)
  assert.equal(h.task(id).status, 'done')
  assert.equal(h.storage.data.get('runs').size, 1)
})

test('execution sessions stay scoped to their board across restarts, including creates and comments', async t => {
  const h = await setup(t)
  const { board } = await h.write('createBoard', { name: 'Private' })
  const boardId = board.id
  const { task: other } = await h.write('create', { title: 'default' })
  const { task } = await h.write('create', { boardId, title: 'private', assigneeId: agentA })
  assert.deepEqual((await h.request()).body.tasks.map(t => t.id), [other.id])
  assert.equal((await h.request({ action: 'detail', id: task.id })).status, 404)
  assert.match((await h.write('link', { boardId, parentId: other.id, childId: task.id, revision: 1 })).error, /不存在/)
  assert.match((await h.write('create', { boardId, title: 'bad', parents: [other.id] })).error, /不存在/)
  await h.auto(true)
  const a = await h.running(task.id)
  assert.equal(h.current(task.id).boardId, boardId)
  assert.match((await h.call('kanban_list', a.session, { boardId: 'default' })).error, /跨看板/)
  assert.equal((await h.call('kanban_list', a.session, {})).boards, undefined)
  assert.deepEqual((await h.call('kanban_list', a.session, {})).tasks.map(t => t.id), [task.id])
  assert.match((await h.call('kanban_show', a.session, { id: other.id })).error, /不存在/)
  assert.match((await h.call('kanban_comment', a.session, { id: other.id, body: 'bad' })).error, /不存在/)
  const child = await h.call('kanban_create', a.session, { title: 'follow up', parents: [task.id] })
  assert.equal(child.task.boardId, boardId)
  const { comment } = await h.call('kanban_comment', a.session, { id: child.task.id, body: 'note' })
  assert.equal(comment.boardId, boardId)
  await h.unmount()
  const host = await mount(t, { ...h, dir: h.profile })
  assert.deepEqual((await host.call('kanban_list', a.session, {})).tasks.map(t => t.title), ['private', 'follow up'])
  assert.equal((await host.request({ action: 'snapshot', boardId })).body.links[0].boardId, boardId)
  assert.match((await host.call('kanban_show', session('session-a'), { id: task.id })).error, /不存在/)
  await host.call('kanban_complete', a.session, { id: task.id, summary: 'ok' })
  a.end()
  await until(() => !h.task(task.id).currentRunId)
  await host.scan()
  assert.equal(h.task(child.task.id).status, 'todo')
  assert.deepEqual((await host.request({ action: 'detail', boardId, id: child.task.id })).body.task.waiting, [])
})

test('agent review is an independent task, comments on the current candidate and cannot approve it', async t => {
  const h = await setup(t)
  const { task: { id } } = await h.write('create', { title: 'proof', body: 'verify', assigneeId: agentA, reviewerId: agentB })
  await h.auto(true)
  const a = await h.running(id)
  const request = { id, summary: 'proposal' }
  const { task } = await h.call('kanban_request_review', a.session, request)
  const review = h.task(task.reviewTaskId)
  assert.deepEqual(review.reviewOf, { taskId: id, runId: h.current(id).id })
  assert.equal(review.assigneeId, agentB)
  assert.deepEqual((await h.detail(review.id)).parents, [])
  assert.deepEqual((await h.call('kanban_request_review', a.session, request)).task, task)
  await h.scan()
  const b = await h.running(review.id)
  assert.match(h.current(review.id).prompt, /verify.*proposal/s)
  assert.equal((await h.request({ action: 'delete', operationId: randomUUID(), id, revision: h.task(id).revision })).status, 409)
  const result = { id: review.id, summary: 'needs revision' }
  await h.call('kanban_complete', b.session, result)
  await h.call('kanban_complete', b.session, result)
  assert.equal(h.task(id).status, 'review')
  assert.deepEqual((await h.detail(id)).comments.map(c => c.body), ['needs revision'])
  assert.equal(h.task(id).candidate.summary, 'proposal')
})

test('deleting an original task cancels its settled outstanding review without losing the review context', async t => {
  const h = await setup(t)
  const { task: { id } } = await h.write('create', { title: 'original', assigneeId: agentA, reviewerId: agentB })
  await h.auto(true)
  const a = await h.running(id)
  const { task } = await h.call('kanban_request_review', a.session, { id, summary: 'candidate' })
  a.end()
  await until(() => !h.task(id).currentRunId)
  await h.scan()
  const reviewId = task.reviewTaskId
  await h.running(reviewId)
  assert.equal((await h.request({ action: 'delete', operationId: randomUUID(), id, revision: h.task(id).revision })).status, 409)
  await h.write('stop', { id: reviewId, runId: h.current(reviewId).id })
  await until(() => !h.task(reviewId).currentRunId)
  assert.deepEqual(await h.write('delete', { id, revision: h.task(id).revision }), { deleted: id })
  assert.equal(h.task(id), undefined)
  assert.equal(h.task(reviewId).status, 'archived')
  assert.equal(h.task(reviewId).reviewCanceled, true)
  assert.equal(h.task(reviewId).reviewContext.summary, 'candidate')
})

test('a late review cannot append comments to a new submission', async t => {
  const h = await setup(t)
  const { task: { id } } = await h.write('create', { title: 'draft', assigneeId: agentA, reviewerId: agentB })
  await h.auto(true)
  const a = await h.running(id)
  await h.call('kanban_request_review', a.session, { id, summary: 'old' })
  const { reviewTaskId, currentRunId } = h.task(id)
  a.end()
  await until(() => !h.task(id).currentRunId)
  await h.scan()
  const b = await h.running(reviewTaskId)
  const child = await h.create('waiting for reviewer', null, [reviewTaskId])
  await h.write('transition', { id, runId: currentRunId, revision: h.task(id).revision, to: 'ready', reason: 'redo' })
  await h.scan()
  await until(() => !h.task(reviewTaskId).currentRunId)
  assert.equal(h.task(reviewTaskId).status, 'archived')
  assert.match(h.task(reviewTaskId).summary, /退回/)
  assert.ok(h.registry.archivedSessionIds.includes(b.session.id))
  assert.equal(b.status, 'idle')
  assert.deepEqual((await h.detail(child)).task.waiting, [])
  const next = await h.running(id)
  await h.call('kanban_request_review', next.session, { id, summary: 'new' })
  const before = h.task(id)
  assert.notEqual(before.reviewTaskId, reviewTaskId)
  await h.call('kanban_complete', b.session, { id: reviewTaskId, summary: 'late' })
  assert.deepEqual(h.task(id), before)
  assert.deepEqual((await h.detail(id)).comments.map(c => c.body), ['redo'])
})

test('worktree preparation precedes delivery, and completion copies files from the retained checkout', async t => {
  const { mkdir, writeFile, readFile } = await import('node:fs/promises')
  const h = await setup(t)
  const path = h.profile + '/checkout'
  const source = path + '/report.txt'
  let created = 0
  h.services.worktrees = { async create(agent, { name }) {
    created++
    assert.equal(h.deliveries.length, 0)
    await mkdir(path)
    await writeFile(source, 'frozen')
    const data = { path, branch: name, baseCommit: '1234', repositoryRoot: h.profile }
    agent.events.push({ type: 'plugin:worktree/created', data })
    return data
  } }
  const { task } = await h.write('create', { assigneeId: agentA, title: 'produce', worktree: true,
    attachments: [{ name: 'spec.txt', content: Buffer.from('input').toString('base64') }] })
  await h.auto(true)
  const a = await h.running(task.id)
  const run = h.current(task.id)
  assert.equal(run.worktree.branch, 'kanban-' + run.id)
  assert.match(run.prompt, /spec.txt/)
  const args = { id: task.id, summary: 'report', artifacts: ['report.txt'] }
  const done = await h.call('kanban_complete', a.session, args)
  assert.equal(done.task.artifacts[0].name, 'report.txt')
  await writeFile(source, 'later')
  assert.deepEqual(await h.call('kanban_complete', a.session, args), done)
  a.end()
  await until(() => !h.task(task.id).currentRunId)
  assert.equal(created, 1)
  assert.equal(await readFile(source, 'utf8'), 'later')
  assert.deepEqual(h.registry.archivedSessionIds, [])
  await h.unmount()
  const host = await mount(t, { ...h, dir: h.profile })
  for (const [file, expected] of [[task.attachments[0], 'input'], [done.task.artifacts[0], 'frozen']]) {
    const { body } = await host.request({ action: 'download', id: task.id, fileId: file.id })
    assert.equal(Buffer.from(body.content, 'base64').toString(), expected)
  }
})

test('worktree failure never falls back to the original checkout', async t => {
  const h = await setup(t)
  h.services.worktrees = { create: async () => { throw new Error('not a repository') } }
  const { task } = await h.write('create', { title: 'no git', assigneeId: agentA, worktree: true })
  await h.auto(true)
  await until(() => h.task(task.id).status === 'blocked')
  assert.equal(h.deliveries.length, 0)
  assert.equal(h.task(task.id).failures, 0)
  assert.match((await h.detail(task.id)).comments[0].body, /工作树/)
})

test('notifications are opt-in, post-commit and idempotent, and addresses are not exposed to models', async t => {
  const h = await setup(t)
  const sent = []
  h.services.im = boardIm(['bot|creator'], async (chat, body, options) => {
    sent.push({ chat, body, options })
    return { status: 'confirmed' }
  })
  const { task: { id } } = await h.write('create', { title: 'notify', notify: 'bot|creator', assigneeId: agentA })
  const block = { action: 'transition', id, operationId: randomUUID(), revision: 1, to: 'blocked', reason: 'missing' }
  await h.request(block)
  await h.request(block)
  await until(() => sent.length === 1)
  assert.equal(sent[0].chat, 'bot|creator')
  assert.match(sent[0].body, /已阻塞/)
  await h.write('transition', { id, revision: 2, to: 'ready' })
  await h.auto(true)
  const a = await h.running(id)
  assert.doesNotMatch(JSON.stringify(await h.call('kanban_show', a.session, { id })), /bot\|creator/)
  const result = await h.call('kanban_request_review', a.session, { id, summary: 'review' })
  await h.write('transition', { id, revision: result.task.revision, to: 'done', runId: result.task.candidate.runId })
  await until(() => sent.length === 3)
  assert.match(sent[1].body, /待审阅/)
  assert.match(sent[2].body, /已完成/)
  assert.equal(new Set(sent.map(row => row.options.operationId)).size, 3)
  await h.unmount()
  await mount(t, { ...h, dir: h.profile })
  await delay(10)
  assert.equal(sent.length, 3)
})

test('stop reconciles a late durable cancellation even when no prompt was visible on the first read', async t => {
  const h = await setup(t, { kanbanStopTimeoutSeconds: 2 })
  const gate = Promise.withResolvers()
  let request
  h.services.sessionController.prompt = async args => { request = args; await gate.promise }
  const id = await h.create('in flight')
  await h.auto(true)
  await until(() => request)
  const runId = h.current(id).id
  await h.write('stop', { id, revision: h.task(id).revision, runId })
  await until(() => h.registry.archivedSessionIds.includes(request.sessionId))
  // The controller returns before the session journal exposes the splice.
  gate.resolve()
  await delay(600)
  assert.equal(h.task(id).currentRunId, runId)
  const a = h.live.get(request.sessionId)
  const message = { id: 'late', content: request.content, source: { kind: 'user', rpcId: request.requestId } }
  a.events.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [message] } },
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [], removedCount: 1, outcome: 'canceled' } })
  await until(() => !h.task(id).currentRunId)
  assert.equal((await h.detail(id)).runs[0].status, 'interrupted')
  assert.equal(h.task(id).pendingVerificationRunId, null)
})

test('recovery pairs each activation with its own consumed notice and child turn', async () => {
  const { checkChildren } = await import('../../lib/kanban/observe.js')
  const notices = ['first', 'second'].map((id, seq) => ({ seq, type: 'user/message', data: {
    id, source: { kind: 'subagent-settled', senderSessionId: 'child' },
  } }))
  const events = [{ type: 'subagent/catalog', data: { mode: 'continuable', childId: 'child' } }, ...notices]
  const sessions = new Map([['child', { snapshotEvents: () => [1, 2].map(seq => ({ type: 'turn/end', seq })) }]])
  sessions.flush = async () => true
  const epochs = [0, 1].map(i => ({ id: 'child', parentSessionId: 'root', runId: 'run-' + i,
    start: 1, end: 2, parentStart: i + 1, parentEnd: i + 2, childStart: i }))
  const read = () => checkChildren({ get: () => sessions }, events, new AbortController().signal, epochs, 'root')
  assert.deepEqual((await read()).map(ref => ref.runId), ['run-0', 'run-1'])
  epochs[1].end = undefined
  await assert.rejects(read(), /child\/run-1/)
  epochs[1].end = 3
  notices[1].data.id = 'first'
  await assert.rejects(read(), /child\/run-1/)
})

test('stop waits for an in-flight auxiliary session and archives it before settlement', async t => {
  const h = await setup(t)
  const gate = Promise.withResolvers()
  const open = h.agents.openAuxiliary
  let runId
  h.agents.openAuxiliary = async (agent, id) => {
    runId = id
    await gate.promise
    return open(agent, id)
  }
  const id = await h.create('stop during preparation')
  await h.auto(true)
  await until(() => runId)
  await h.write('stop', { id, revision: h.task(id).revision, runId })
  await delay(30)
  assert.ok(h.current(id)?.stop)
  gate.resolve()
  await until(() => !h.task(id).currentRunId)
  const [run] = (await h.detail(id)).runs
  assert.equal(run.sessionId, 's-' + runId)
  assert.equal(run.status, 'interrupted')
  assert.deepEqual(h.registry.archivedSessionIds, [run.sessionId])
  assert.equal(h.deliveries.length, 0)
})

test('default agent uses the selected workspace and grants tools only to its active run across reload', async t => {
  const h = await setup(t)
  const ws = { id: 'project', path: '/test', title: 'Test' }
  h.registry.list = () => [ws]
  h.registry.get = id => id === ws.id ? ws : undefined
  const created = []
  h.services.sessionController.create = async request => {
    created.push(request)
    ws.sessionIds = [request.sessionId]
    return h.openSession(request.sessionId, { cwd: ws.path })
  }
  h.services.sessionController.resolveAgent = async id => ({ agent: h.live.get(id) })
  assert.match((await h.write('create', { title: 'bad', assigneeId: 'default:missing' })).error, /不存在/)
  const manual = await h.create('manual', null)
  const id = await h.create('native', 'default:project')
  await h.auto(true)
  const a = await h.running(id)
  assert.deepEqual(created, [{ sessionId: a.session.id, workspaceId: ws.id }])
  assert.equal(h.task(manual).status, 'todo')
  assert.equal(h.agents.ownerOf(a.session.id), undefined)
  assert.deepEqual(await h.call('kanban_show', session('ordinary'), { id }), { unavailable: true })
  assert.match((await h.call('kanban_show', a.session, { id: manual })).error, /unavailable/)
  assert.deepEqual(await h.call('kanban_create', a.session, { title: 'other' }), { unavailable: true })
  await h.unmount()
  const host = await mount(t, { ...h, dir: h.profile })
  await host.scan()
  assert.equal((await host.call('kanban_show', a.session, { id })).task.id, id)
  assert.equal((await host.call('kanban_complete', a.session, { id, summary: 'verified' })).task.status, 'done')
  a.end()
  await until(() => !h.task(id).currentRunId)
  assert.deepEqual(await host.call('kanban_show', a.session, { id }), { unavailable: true })
  assert.equal(h.deliveries.length, 1)
  assert.equal(created.length, 1)
})

test('running tasks require an explicit user stop and still accept results from the active agent', async t => {
  const h = await setup(t)
  const id = await h.create('running')
  await h.auto(true)
  const a = await h.running(id)
  const revision = h.task(id).revision
  for (const change of [{ to: 'done', summary: 'premature' }, { to: 'blocked', reason: 'wait' }]) {
    const response = await h.request({ action: 'transition', operationId: randomUUID(), id, revision, ...change })
    assert.equal(response.status, 409)
    assert.match(response.body.error, /停止执行/)
    assert.equal(h.task(id).revision, revision)
  }
  assert.equal((await h.call('kanban_complete', a.session, { id, summary: 'finished' })).task.status, 'done')
  a.end()
  await until(() => !h.task(id).currentRunId)
  assert.equal(h.task(id).summary, 'finished')
})

test('an empty workspace without sessionIds can fail preparation without requiring verification', async t => {
  const h = await setup(t)
  const ws = { id: 'empty', path: '/empty' }
  h.registry.get = () => ws
  h.services.sessionController.create = async () => { throw new Error('workspace unavailable') }
  h.services.sessionController.resolveAgent = async () => assert.fail('no session created')
  const id = await h.create('cannot open', 'default:empty')
  await h.auto(true)
  await until(() => h.task(id).status === 'blocked')
  const { task, runs } = await h.detail(id)
  assert.equal(task.currentRunId, null)
  assert.equal(task.pendingVerificationRunId, null)
  assert.equal(task.failures, 0)
  assert.equal(runs[0].stop.kind, 'workspace')
  assert.match(runs[0].endReason, /workspace unavailable/)
  assert.equal(h.deliveries.length, 0)
})

for (const to of ['done', 'ready', 'blocked']) {
  test('leaving review for ' + to + ' archives only the pending review for this candidate', async t => {
    const h = await setup(t)
    const { task: { id } } = await h.write('create', { title: 'proposal', assigneeId: agentA, reviewerId: agentB })
    await h.auto(true)
    const a = await h.running(id)
    await h.auto(false)
    const { task } = await h.call('kanban_request_review', a.session, { id, summary: 'candidate' })
    const reviewId = task.reviewTaskId
    a.end()
    await until(() => !h.task(id).currentRunId)
    const child = await h.create('depends on review', null, [reviewId])
    if (to === 'ready') await h.write('transition', { id: reviewId, revision: 1, to: 'ready' })
    if (to === 'blocked') await h.write('transition', { id: reviewId, revision: 1, to: 'blocked', reason: 'missing' })
    const result = await h.write('transition', { id, revision: h.task(id).revision, runId: task.candidate.runId, to, reason: 'feedback' })
    assert.equal(result.task.status, to)
    assert.equal(result.task.reviewTaskId, undefined)
    const review = await h.detail(reviewId)
    assert.equal(review.task.status, 'archived')
    assert.match(review.task.summary, /审阅已取消/)
    assert.deepEqual((await h.detail(child)).task.waiting, [])
    assert.equal(review.events.at(-1).to, 'archived')
    assert.equal(review.runs.length, 0)
    if (to === 'done') {
      delete h.task(reviewId).summary
      assert.deepEqual((await h.detail(child)).task.waiting, [])
      assert.match((await h.detail(reviewId)).task.summary, /审阅已取消/)
    }
  })
}

test('stop while opening fails without a session needs no verification', async t => {
  const h = await setup(t)
  const gate = Promise.withResolvers()
  let runId
  h.agents.openAuxiliary = async (_, operationId) => {
    runId = operationId
    return gate.promise
  }
  const id = await h.create('stop before create')
  await h.auto(true)
  await until(() => runId)
  assert.ok((await h.write('stop', { id, runId })).task)
  await delay(30)
  gate.reject(new Error('busy'))
  await until(() => !h.task(id).currentRunId)
  assert.equal(h.task(id).pendingVerificationRunId, null)
  assert.equal(h.task(id).failures, 0)
  assert.equal(h.task(id).status, 'blocked')
  assert.equal(h.deliveries.length, 0)
})

test('a reserved managed session that was never created can retry a transient failure', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const h = await setup(t)
  const open = h.agents.openAuxiliary
  let attempts = 0
  h.agents.openAuxiliary = async (agentId, operationId) => {
    if (++attempts > 1) return open(agentId, operationId)
    h.agents.sessionFor = (_, op) => op === operationId ? 'reserved' : undefined
    h.agents.owners.set('reserved', { agentId, operationId, ready: false })
    throw Object.assign(new Error('awaiting confirmation'), { status: 409, retryable: true })
  }
  h.services.sessionQuery = { async inspectSession() {
    throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
  } }
  h.agents.discardReservation = async (agentId, op, sessionId) => {
    assert.equal(h.agents.sessionFor(agentId, op), sessionId)
    return h.agents.owners.delete(sessionId)
  }
  const id = await h.create('retry creation')
  await h.auto(true)
  await until(() => h.task(id).failures === 1)
  assert.equal(h.task(id).status, 'ready')
  assert.equal(h.task(id).pendingVerificationRunId, null)
  assert.deepEqual(h.registry.archivedSessionIds, [])
  assert.equal(h.agents.owners.has('reserved'), true)
  assert.equal(h.task(id).retryAt, now + 60000)
  await h.scan()
  assert.equal(attempts, 1)
  now += 31000
  await h.scan()
  await until(() => !h.agents.owners.has('reserved'))
  now += 29000
  await h.scan()
  const a = await h.running(id)
  assert.equal(h.task(id).retryAt, undefined)
  assert.equal(h.deliveries.length, 1)
  assert.equal((await h.detail(id)).runs[0].status, 'failed')
  await h.call('kanban_complete', a.session, { id, summary: 'retry succeeded' })
  a.end()
  await until(() => !h.task(id).currentRunId)
  assert.equal(h.task(id).failures, 0)
})

test('transient open failures respect the failure limit', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const h = await setup(t, { kanbanFailureLimit: 3 })
  h.agents.openAuxiliary = async () => { throw Object.assign(new Error('overloaded'), { code: 'EBUSY' }) }
  const id = await h.create('overloaded')
  await h.auto(true)
  await until(() => h.task(id).failures === 1)
  now = h.task(id).retryAt
  await h.scan()
  await until(() => h.task(id).failures === 2)
  assert.equal(h.task(id).retryAt, now + 120000)
  now += 120000
  await h.scan()
  await until(() => h.task(id).failures === 3)
  assert.equal(h.task(id).status, 'blocked')
  assert.equal(h.task(id).pendingVerificationRunId, null)
  await h.scan()
  assert.equal((await h.detail(id)).runs.length, 3)
})

test('configuration failures do not consume retries even with a 503 status', async t => {
  const h = await setup(t)
  h.agents.openAuxiliary = async () => { throw Object.assign(new Error('missing service'), { status: 503, retryable: false }) }
  const id = await h.create('configuration')
  await h.auto(true)
  await until(() => h.task(id).status === 'blocked')
  await h.scan()
  const detail = await h.detail(id)
  assert.equal(detail.task.failures, 0)
  assert.equal(detail.runs.length, 1)
  assert.equal(detail.comments.length, 1)
})

for (const failure of ['error', 'timeout']) {
  test('stopped reservations retain their session through inspection ' + failure + ' and restart', async t => {
    const h = await setup(t, { kanbanStopTimeoutSeconds: 1 })
    const gate = Promise.withResolvers()
    const sessionId = 'late-session'
    let runId
    h.agents.openAuxiliary = async (agentId, op) => {
      runId = op
      h.agents.owners.set(sessionId, { agentId, operationId: op, ready: false })
      h.agents.sessionFor = (_, id) => id === op ? sessionId : undefined
      return gate.promise
    }
    h.services.sessionQuery = { async inspectSession(id, read, signal) {
      assert.equal(h.current(taskId).reservationId, sessionId)
      if (failure === 'timeout') await delay(2000, null, { signal })
      throw new Error('inspection unavailable')
    } }
    const taskId = await h.create('late creation')
    await h.auto(true)
    await until(() => runId)
    await h.write('stop', { id: taskId, runId })
    await until(() => h.current(taskId)?.reservationId === sessionId)
    gate.reject(new Error('not ready'))
    await until(() => h.task(taskId).pendingVerificationRunId === runId)
    const [run] = (await h.detail(taskId)).runs
    assert.equal(run.sessionId, undefined)
    assert.equal(run.reservationId, sessionId)
    assert.equal(run.status, 'unknown')
    await h.unmount()
    h.openSession(sessionId)
    const reopened = await mount(t, { ...h, dir: h.profile })
    await reopened.scan()
    await until(() => h.registry.archivedSessionIds.includes(sessionId))
    assert.equal(h.deliveries.length, 0)
    assert.equal(h.task(taskId).pendingVerificationRunId, runId)
  })
}

test('archived canceled reviews retain the audit flag without blocking dependents', async t => {
  const h = await setup(t)
  const { task: { id } } = await h.write('create', { title: 'draft', assigneeId: agentA, reviewerId: agentB })
  await h.auto(true)
  const a = await h.running(id)
  const { task } = await h.call('kanban_request_review', a.session, { id, summary: 'ready' })
  const review = task.reviewTaskId
  await h.scan()
  await h.running(review)
  const child = await h.create('follow up', null, [review])
  h.registry.archiveSession = async () => { throw new Error('archive unavailable') }
  await h.write('transition', { id, runId: task.candidate.runId, revision: h.task(id).revision, to: 'done' })
  await until(() => h.task(review).pendingVerificationRunId)
  assert.equal(h.task(review).status, 'archived')
  await h.scan()
  assert.equal(h.task(child).status, 'todo')
  assert.deepEqual((await h.detail(child)).task.waiting, [])
})

test('reviews canceled before the audit flag existed still release dependents', async t => {
  const h = await setup(t)
  const { task: { id } } = await h.write('create', { title: 'draft', assigneeId: agentA, reviewerId: agentB })
  await h.auto(true)
  const a = await h.running(id)
  const { task } = await h.call('kanban_request_review', a.session, { id, summary: 'ready' })
  const review = task.reviewTaskId
  await h.scan()
  await h.running(review)
  const child = await h.create('follow up', null, [review])
  h.registry.archiveSession = async () => { throw new Error('archive unavailable') }
  await h.write('transition', { id, runId: task.candidate.runId, revision: h.task(id).revision, to: 'done' })
  await until(() => h.task(review).pendingVerificationRunId)
  // Simulate a row written before `reviewCanceled` was recorded.
  delete h.task(review).reviewCanceled
  assert.deepEqual((await h.detail(child)).task.waiting, [])
})

test('expired reviews explain automatic archival in history and comments', async t => {
  const h = await setup(t)
  const id = await h.create('obsolete review')
  h.task(id).reviewOf = { taskId: randomUUID(), runId: randomUUID() }
  await h.auto(true)
  await until(() => h.task(id).status === 'archived')
  const { task, comments, events } = await h.detail(id)
  assert.match(task.summary, /已过期/)
  assert.equal(events.at(-1).reason, task.summary)
  assert.equal(comments[0].body, task.summary)
})

for (const [field, error] of [['title', { status: 503 }], ['body', { statusCode: 429 }], ['title', { message: 'service busy' }]]) {
  test('unmarked host overload ' + JSON.stringify(error) + ' retries immediately after editing ' + field, async t => {
    const h = await setup(t)
    const ws = { id: 'local', path: '/local', sessionIds: [] }
    h.registry.get = () => ws
    h.registry.list = () => [ws]
    let attempts = 0
    h.services.sessionController.create = async ({ sessionId }) => {
      if (!attempts++) throw Object.assign(new Error('unavailable'), error)
      ws.sessionIds.push(sessionId)
      return h.openSession(sessionId, { cwd: ws.path })
    }
    h.services.sessionController.resolveAgent = async id => ({ agent: h.live.get(id) })
    const id = await h.create('initial', 'default:local')
    await h.auto(true)
    await until(() => h.task(id).retryAt)
    await h.write('comment', { id, body: 'wait' })
    await h.scan()
    assert.equal(attempts, 1)
    await h.write('update', { id, revision: h.task(id).revision, [field]: 'corrected' })
    assert.equal(h.task(id).retryAt, undefined)
    await h.scan()
    await h.running(id)
    assert.match(h.current(id).prompt, /corrected/)
    assert.equal(attempts, 2)
  })
}

test('archiving a completed review cannot bypass verification', async t => {
  const h = await setup(t)
  const { task: { id } } = await h.write('create', { title: 'proposal', assigneeId: agentA, reviewerId: agentB })
  await h.auto(true)
  const a = await h.running(id)
  const { task } = await h.call('kanban_request_review', a.session, { id, summary: 'candidate' })
  const review = task.reviewTaskId
  await h.scan()
  const b = await h.running(review)
  const child = await h.create('after review', null, [review])
  await h.call('kanban_complete', b.session, { id: review, summary: 'review result' })
  const runId = h.current(review).id
  h.registry.archivedSessionIds.push(b.session.id)
  b.end('interrupted')
  await until(() => h.task(review).pendingVerificationRunId)
  await h.write('transition', { id: review, revision: h.task(review).revision, to: 'archived' })
  assert.equal(h.task(review).status, 'archived')
  assert.equal((await h.detail(child)).task.waiting[0].reason, 'verification-pending')
  await h.write('verify', { id: review, revision: h.task(review).revision, runId })
  assert.deepEqual((await h.detail(child)).task.waiting, [])
})

test('independent copies include original instructions and the exact reviewed candidate', async t => {
  const h = await setup(t)
  const { task: { id } } = await h.write('create', { title: 'Original', body: 'First instructions', assigneeId: agentA, reviewerId: agentB })
  await h.auto(true)
  const a = await h.running(id)
  await h.auto(false)
  const { task } = await h.call('kanban_request_review', a.session, { id, summary: 'candidate one' })
  a.end()
  await until(() => !h.task(id).currentRunId)
  await h.write('transition', { id, revision: h.task(id).revision, to: 'ready', runId: task.candidate.runId, reason: 'redo' })
  await h.write('update', { id, revision: h.task(id).revision, body: 'Changed instructions' })
  const reviewSourceId = task.reviewTaskId
  const { task: copy } = await h.write('create', { title: 'Copy', reviewSourceId, assigneeId: agentB })
  assert.equal(copy.reviewOf, undefined)
  await h.auto(true)
  await h.running(copy.id)
  assert.match(h.current(copy.id).prompt, /Original.*First instructions.*candidate one/s)
  const second = await h.running(id)
  await h.call('kanban_request_review', second.session, { id, summary: 'candidate two' })
  delete h.task(reviewSourceId).reviewContext
  // The original body changed after the review, so a legacy copy cannot be rebuilt.
  const legacy = await h.detail(reviewSourceId)
  assert.equal(legacy.task.reviewContext, undefined)
  assert.match((await h.write('create', { title: 'Legacy', reviewSourceId })).error, /无法还原/)
})

test('missing reservations survive negative reads and cleanup only accepts explicit removal', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const h = await setup(t)
  const sid = 'reserved-late'
  let attempts = 0
  h.agents.openAuxiliary = async (agentId, operationId) => {
    h.agents.owners.set(sid, { agentId, operationId, ready: false })
    h.agents.sessionFor = () => sid
    throw new Error('creation not confirmed')
  }
  h.services.sessionQuery = { async inspectSession() {
    throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
  } }
  h.agents.discardReservation = async () => {
    attempts++
    if (attempts === 1) return false
    if (attempts === 2) return undefined
    return h.agents.owners.delete(sid)
  }
  const id = await h.create('missing')
  await h.auto(true)
  await until(() => h.task(id).status === 'blocked')
  assert.equal(attempts, 0)
  assert.equal(h.task(id).pendingVerificationRunId, null)
  now += 31000
  for (const count of [1, 2, 3]) {
    now += 3600000
    await h.scan()
    await until(() => attempts === count)
    assert.deepEqual(h.registry.archivedSessionIds, [])
  }
  const [run] = (await h.detail(id)).runs
  assert.equal(run.reservationReleased, true)
  assert.equal(run.sessionId, undefined)
  h.openSession(sid)
  assert.deepEqual(await h.call('kanban_list', h.sessions.get(sid), {}), { unavailable: true })
  await h.scan()
  await until(() => h.registry.archivedSessionIds.includes(sid))
  assert.equal((await h.detail(id)).runs[0].sessionId, sid)
})

test('recovery after reservation deletion never archives a missing session', async t => {
  const h = await setup(t)
  const id = await h.create('interrupted stop')
  await h.auto(true)
  await h.running(id)
  await h.unmount()
  const run = h.current(id)
  h.agents.owners.delete(run.sessionId)
  h.sessions.delete(run.sessionId)
  h.live.delete(run.sessionId)
  Object.assign(run, { status: 'preparing', stop: { kind: 'user', deadline: Date.now() - 1, reason: 'stop' } })
  delete run.messageId
  h.services.sessionQuery = { async inspectSession() {
    throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
  } }
  const reopened = await mount(t, { ...h, dir: h.profile })
  await until(() => !h.task(id).currentRunId)
  assert.equal(h.task(id).pendingVerificationRunId, null)
  assert.equal(h.storage.data.get('runs').get(run.id).status, 'interrupted')
  await reopened.scan()
  assert.deepEqual(h.registry.archivedSessionIds, [])
})

test('a failed inspection is reconciled when a later scan confirms no session was created', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const h = await setup(t)
  const sid = 'uncreated'
  const gate = Promise.withResolvers()
  h.agents.openAuxiliary = async (agentId, operationId) => {
    h.agents.owners.set(sid, { agentId, operationId, ready: false })
    h.agents.sessionFor = () => sid
    return gate.promise
  }
  let unavailable = true
  h.services.sessionQuery = { async inspectSession() {
    if (unavailable) throw new Error('query failed')
    throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
  } }
  h.agents.discardReservation = async () => h.agents.owners.delete(sid)
  const id = await h.create('no session')
  await h.auto(true)
  const { operationId: runId } = await until(() => h.agents.owners.get(sid))
  await h.write('stop', { id, runId })
  gate.reject(new Error('failed'))
  await until(() => h.task(id).pendingVerificationRunId)
  unavailable = false
  now += 31000
  await h.scan()
  await until(() => !h.task(id).pendingVerificationRunId)
  const [run] = (await h.detail(id)).runs
  assert.equal(run.status, 'interrupted')
  assert.equal(run.sessionId, undefined)
  assert.equal(h.agents.owners.has(sid), false)
  assert.equal(h.task(id).status, 'blocked')
  assert.deepEqual(h.registry.archivedSessionIds, [])
})

for (const dependency of [false, true]) test('reconciled transient failure respects dependencies: ' + dependency, async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const h = await setup(t)
  const sid = 'uncreated-transient'
  h.agents.openAuxiliary = async (agentId, operationId) => {
    h.agents.owners.set(sid, { agentId, operationId, ready: false })
    h.agents.sessionFor = () => sid
    throw Object.assign(new Error('host busy'), { retryable: true })
  }
  let unavailable = true
  h.services.sessionQuery = { async inspectSession() {
    if (unavailable) throw new Error('query failed')
    throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
  } }
  h.agents.discardReservation = async () => h.agents.owners.delete(sid)
  const id = await h.create('transient')
  await h.auto(true)
  await until(() => h.task(id).pendingVerificationRunId)
  assert.equal(h.task(id).status, 'blocked')
  if (dependency) {
    const parentId = await h.create('required', null)
    const result = await h.write('link', { parentId, childId: id, revision: h.task(id).revision })
    assert.equal(result.task.waiting[0].reason, 'unfinished')
  }
  unavailable = false
  now += 31000
  await h.scan()
  await until(() => !h.task(id).pendingVerificationRunId)
  assert.equal(h.task(id).status, dependency ? 'todo' : 'ready')
  if (dependency) assert.equal(h.task(id).retryAt, undefined)
  else assert.ok(h.task(id).retryAt > now)
  assert.equal((await h.detail(id)).runs[0].status, 'failed')
})

test('repeated archive errors never report success and cleanup resumes after reload', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const h = await setup(t)
  const archive = h.registry.archiveSession
  let calls = 0
  h.registry.archiveSession = async () => { calls++; throw new Error('offline') }
  const id = await h.create('archive outage')
  await h.auto(true)
  const agent = await h.running(id)
  const runId = h.current(id).id
  const run = () => h.storage.data.get('runs').get(runId)
  await h.write('stop', { id, runId })
  await until(() => run().endedAt)
  for (let attempt = 1; attempt <= 8; attempt++) {
    await h.scan()
    await until(() => run().reconcileAttempts === attempt)
    assert.ok(!run().archived)
    assert.equal(run().reconcileAfter, now + Math.min(30000 * 2 ** attempt, 3600000))
    await h.scan()
    assert.equal(calls, attempt + 1)
    now = run().reconcileAfter
  }
  assert.equal(agent.status, 'running')
  await h.unmount()
  h.registry.archiveSession = archive
  const reopened = await mount(t, { ...h, dir: h.profile })
  await reopened.scan()
  await until(() => run().archived)
  assert.equal(agent.status, 'idle')
  assert.deepEqual(h.registry.archivedSessionIds, [agent.session.id])
  assert.equal(run().reconcileAfter, undefined)
  assert.equal(h.deliveries.length, 1)
})

test('hung cleanup backs off once per timeout and manual retry only archives the selected run', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const h = await setup(t, { kanbanStopTimeoutSeconds: 0.08 })
  const archive = h.registry.archiveSession
  const gate = Promise.withResolvers()
  let calls = 0
  h.registry.archiveSession = async () => { calls++; await gate.promise }
  const id = await h.create('hung stop')
  const other = await h.create('unrelated', null)
  await h.auto(true)
  const agent = await h.running(id)
  const runId = h.current(id).id
  const run = () => h.storage.data.get('runs').get(runId)
  await h.write('stop', { id, runId })
  await until(() => run().endedAt)
  await h.scan()
  await until(() => run().reconcileAttempts === 1)
  assert.equal(run().reconcileAfter, now + 60000)
  await h.scan()
  assert.equal(calls, 2)
  now += 60000
  await h.scan()
  await until(() => run().reconcileAttempts === 2)
  assert.equal(run().reconcileAfter, now + 120000)
  gate.resolve()
  await delay(10)
  assert.ok(!run().archived)
  assert.equal(run().reconcileAttempts, 2)
  assert.ok((await h.write('retryCleanup', { id: other, runId })).error)
  h.registry.archiveSession = archive
  assert.equal((await h.write('retryCleanup', { id, runId })).runId, runId)
  await until(() => run().archived)
  assert.deepEqual(h.registry.archivedSessionIds, [agent.session.id])
  assert.equal(h.task(id).pendingVerificationRunId, runId)
  assert.equal(h.deliveries.length, 1)
  assert.ok((await h.write('retryCleanup', { id, runId })).error)
})

test('a failed backoff write is attempted once and releases the cleanup monitor', async t => {
  const h = await setup(t)
  const id = await h.create('cleanup write fault')
  await h.auto(true)
  await h.running(id)
  const runId = h.current(id).id
  const run = () => h.storage.data.get('runs').get(runId)
  h.registry.archiveSession = async () => { throw new Error('offline') }
  await h.write('stop', { id, runId })
  await until(() => run().endedAt)
  let writes = 0
  h.storage.fail = (op, name) => {
    if (op !== 'put' || name !== 'operations') return false
    writes++
    return true
  }
  await h.scan()
  await until(() => writes > 0)
  await delay(20)
  assert.equal(writes, 1)
  assert.equal(run().reconcileAttempts, undefined)
  h.storage.fail = undefined
  await h.scan()
  await until(() => run().reconcileAttempts === 1)
  assert.ok(!run().archived)
})

test('a visible reservation backs off even if the session query returns NOT_FOUND', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const h = await setup(t)
  const ws = { id: 'local', path: '/local', sessionIds: [] }
  h.registry.get = () => ws
  h.registry.list = () => [ws]
  h.services.sessionController.create = async ({ sessionId }) => {
    ws.sessionIds.push(sessionId)
    return { sessionId }
  }
  h.services.sessionController.resolveAgent = async () => { throw new Error('not ready') }
  let reads = 0
  h.services.sessionQuery = { async inspectSession() {
    reads++
    throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
  } }
  const id = await h.create('visible', 'default:local')
  await h.auto(true)
  await until(() => h.task(id).status === 'blocked')
  const run = () => [...h.storage.data.get('runs').values()][0]
  now += 31000
  for (let n = 1; n <= 7; n++) {
    await h.scan()
    await until(() => run().reconcileAttempts === n)
    const count = reads
    await h.scan()
    assert.equal(reads, count)
    assert.ok(!run().archived && !run().reconcileRetired)
    now = run().reconcileAfter
  }
  h.openSession(ws.sessionIds[0], { cwd: ws.path })
  await h.scan()
  await until(() => run().archived)
  assert.deepEqual(h.registry.archivedSessionIds, ws.sessionIds)
})

test('legacy exhausted reservations retire separately, release verification and still catch late sessions', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const h = await setup(t)
  const sid = 'legacy-missing'
  h.agents.openAuxiliary = async (agentId, operationId) => {
    h.agents.owners.set(sid, { agentId, operationId, ready: false })
    h.agents.sessionFor = () => sid
    throw Object.assign(new Error('host busy'), { retryable: true })
  }
  h.services.sessionQuery = { async inspectSession() { throw new Error('offline') } }
  const id = await h.create('legacy')
  await h.auto(true)
  const runId = await until(() => h.task(id).pendingVerificationRunId)
  const run = () => h.storage.data.get('runs').get(runId)
  await h.auto(false)
  await h.unmount()
  Object.assign(run(), { archived: true, reconcileAttempts: 6, reconcileAfter: now })
  h.services.sessionQuery.inspectSession = async () => {
    throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
  }
  let discards = 0
  h.agents.discardReservation = async () => { discards++; return false }
  now += 31000
  const host = await mount(t, { ...h, dir: h.profile })
  for (let n = 1; n <= 6; n++) {
    await host.scan()
    await until(() => n === 6 ? run().reconcileRetired : run().reservationMisses === n)
    if (n < 6) {
      assert.equal(h.task(id).pendingVerificationRunId, runId)
      now = run().reconcileAfter
    }
  }
  assert.equal(h.task(id).pendingVerificationRunId, null)
  assert.equal(h.task(id).status, 'ready')
  assert.ok(!run().archived && !run().reservationReleased)
  await host.scan()
  assert.equal(discards, 6)
  const detail = (await host.request({ action: 'detail', id })).body
  assert.equal(detail.comments.filter(c => c.body.includes('已停止尝试释放预留')).length, 1)
  h.openSession(sid)
  await host.scan()
  await until(() => run().archived)
  assert.deepEqual(h.registry.archivedSessionIds, [sid])
  assert.ok(!run().reconcileRetired)
})

test('legacy review copies ignore edits before the matching run even without its submission event', async t => {
  const h = await setup(t)
  const { task: { id } } = await h.write('create', { title: 'draft', assigneeId: agentA, reviewerId: agentB })
  await h.write('update', { id, revision: 1, title: 'final', body: 'edited before claim' })
  await h.auto(true)
  const a = await h.running(id)
  const { task } = await h.call('kanban_request_review', a.session, { id, summary: 'candidate' })
  const reviewSourceId = task.reviewTaskId
  const review = h.task(reviewSourceId)
  delete review.reviewContext
  const events = h.storage.data.get('events')
  for (const [key, event] of events) if (event.taskId === id && event.candidate) events.delete(key)
  await h.write('transition', { id: reviewSourceId, revision: review.revision, to: 'ready' })
  await h.write('transition', { id: reviewSourceId, revision: h.task(reviewSourceId).revision, to: 'done', summary: 'ok' })
  await h.write('transition', { id: reviewSourceId, revision: h.task(reviewSourceId).revision, to: 'archived' })
  const { task: copy } = await h.write('create', { title: 'copy', reviewSourceId })
  assert.deepEqual(copy.reviewContext, { title: 'final', body: 'edited before claim', summary: 'candidate' })
})

for (const alreadyArchived of [false, true]) {
  test('remount verifies legacy session archives at the old retry limit, host archived: ' + alreadyArchived, async t => {
    const h = await setup(t)
    const archive = h.registry.archiveSession.bind(h.registry)
    h.registry.archiveSession = async () => { throw new Error('host offline') }
    const id = await h.create('legacy session')
    await h.auto(true)
    const agent = await h.running(id)
    const runId = h.current(id).id
    const run = () => h.storage.data.get('runs').get(runId)
    await h.write('stop', { id, runId })
    await until(() => run().endedAt)
    await h.unmount()
    const sessionId = agent.session.id
    const endedAt = run().endedAt
    assert.equal(run().sessionId, sessionId)
    Object.assign(run(), { archived: true, reconcileAttempts: 6, reconcileAfter: Date.now() + 60000 })
    if (alreadyArchived) await archive(sessionId, { stopActivity: true })
    h.registry.archiveSession = archive
    const reopened = await mount(t, { ...h, dir: h.profile })
    await reopened.scan()
    await until(() => run().archived && run().reconcileAttempts == null)
    assert.equal(run().reconcileAfter, undefined)
    assert.equal(run().endedAt, endedAt)
    assert.equal(agent.status, 'idle')
    assert.deepEqual(h.registry.archivedSessionIds, [sessionId])
    assert.equal(h.task(id).pendingVerificationRunId, runId)
    assert.equal(h.deliveries.length, 1)
    await reopened.scan()
    assert.deepEqual(h.registry.archivedSessionIds, [sessionId])
  })
}

test('archived boards pause dispatch, restore resumes it and an active run prevents deletion', async t => {
  const h = await setup(t)
  const { board: { id: boardId } } = await h.write('createBoard', { name: 'Paused' })
  const { task } = await h.write('create', { boardId, title: 'work', assigneeId: agentA })
  await h.write('archiveBoard', { boardId, revision: 1, archived: true })
  await h.auto(true)
  await h.scan()
  assert.equal(h.task(task.id).status, 'todo')
  assert.equal(h.deliveries.length, 0)
  await h.write('archiveBoard', { boardId, revision: 2, archived: false })
  await h.scan()
  await h.running(task.id)
  const { deleteToken } = (await h.request({ action: 'snapshot', boardId })).body
  assert.match((await h.write('deleteBoard', { boardId, revision: 3, confirmName: 'Paused', deleteToken })).error, /正在运行/)
  assert.equal(h.task(task.id).status, 'running')
})

test('a protected final run must request review and can only control its own execution', async t => {
  const h = await setup(t)
  const chat = session('planner')
  h.sessions.set(chat.id, chat)
  const { task: { id } } = await h.call('kanban_create', chat, { title: 'Final', assignee: agentA, requireHumanReview: true })
  const other = await h.create('Other', agentB)
  await h.auto(true)
  const a = await h.running(id)
  await h.running(other)
  assert.match(h.current(id).prompt, /必须使用 kanban_request_review/)
  assert.deepEqual(await h.call('kanban_create_board', a.session, { name: 'No' }), { unavailable: true })
  assert.match((await h.call('kanban_complete', a.session, { id, summary: 'bypass' })).error, /人工审核/)
  assert.ok((await h.call('kanban_request_review', chat, { id, revision: h.task(id).revision, summary: 'fake' })).error)
  assert.ok((await h.call('kanban_delete', chat, { id, revision: h.task(id).revision })).error)
  for (const name of ['kanban_stop', 'kanban_retry']) {
    const denied = await h.call(name, a.session, { id: other, runId: h.current(other).id, revision: h.task(other).revision })
    assert.match(denied.error, /unavailable/)
  }
  const runId = h.current(other).id
  assert.ok((await h.call('kanban_stop', chat, { id: other, runId })).task)
  await until(() => !h.task(other).currentRunId)
  assert.equal(h.task(other).status, 'blocked')
  assert.equal((await h.call('kanban_request_review', a.session, { id, summary: 'result' })).task.status, 'review')
  a.end()
  await until(() => !h.task(id).currentRunId)
  assert.equal(h.task(id).status, 'review')
})

test('active retry waits for stop settlement and rejects stale run IDs', async t => {
  const h = await setup(t)
  const chat = session('planner')
  h.sessions.set(chat.id, chat)
  const id = await h.create('Retry')
  await h.auto(true)
  await h.running(id)
  const args = { id, runId: h.current(id).id, revision: h.task(id).revision }
  assert.ok((await h.call('kanban_retry', chat, args)).task)
  await until(() => h.task(id).currentRunId !== args.runId)
  await h.scan()
  const next = await h.running(id)
  assert.notEqual(h.current(id).id, args.runId)
  assert.ok((await h.call('kanban_stop', chat, { id, runId: args.runId })).error)
  assert.ok((await h.call('kanban_stop', next.session, { id, runId: h.current(id).id })).task)
  await until(() => !h.task(id).currentRunId)
  assert.equal(h.task(id).status, 'blocked')
})

test('ordinary chat builds a three-agent fan-in and only human approval releases its final result', async t => {
  const h = await setup(t)
  const chat = session('planner')
  h.sessions.set(chat.id, chat)
  const agentC = randomUUID()
  h.agents.agents.set(agentC, { id: agentC, name: 'C', enabled: true, workspaceId: 'w' })
  const { board: { id: boardId } } = await h.call('kanban_create_board', chat, { name: 'Acceptance' })
  const create = async (title, assignee, extra = {}) => {
    const result = await h.call('kanban_create', chat, { boardId, title, assignee, ...extra }, title)
    assert.ok(result.task, result.error)
    return result.task.id
  }
  const parents = await Promise.all([agentA, agentB, agentC].map((agent, index) => create('Branch ' + index, agent)))
  const id = await create('Final', agentA, { parents, requireHumanReview: true })
  await h.auto(true)
  const actors = await Promise.all(parents.map(h.running))
  assert.equal(h.deliveries.length, 3)
  for (const [index, parent] of parents.entries()) {
    assert.equal(h.task(id).status, 'todo')
    const result = await h.call('kanban_complete', actors[index].session, { id: parent, summary: 'Evidence ' + index })
    assert.equal(result.task.status, 'done')
    actors[index].end()
    await until(() => !h.task(parent).currentRunId)
    await h.scan()
  }
  const final = await h.running(id)
  for (const index of parents.keys()) assert.ok(h.current(id).prompt.includes('Evidence ' + index))
  const runId = h.current(id).id
  const submitted = await h.call('kanban_request_review', final.session, { id, summary: 'Report' })
  assert.equal(submitted.task.status, 'review')
  final.end()
  await until(() => !h.task(id).currentRunId)
  await h.scan()
  assert.equal(h.task(id).status, 'review')
  assert.equal(h.deliveries.length, 4)
  const approved = await h.write('transition', { boardId, id, revision: h.task(id).revision, to: 'done', runId })
  assert.equal(approved.task.summary, 'Report')
})
