import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { agentA, agentB, memoryStorage, mount, session } from './harness.js'

const op = () => randomUUID()

async function enabled(t, options) {
  const host = await mount(t, options)
  await host.toggle(true)
  return host
}

async function create(host, input) {
  const response = await host.request({ action: 'create', operationId: op(), ...input })
  assert.equal(response.status, 200, JSON.stringify(response.body))
  return response.body.task
}

test('the board stays hidden until enabled and keeps its data when disabled', async t => {
  const host = await mount(t)
  assert.deepEqual((await host.request()).body, { enabled: false })
  assert.equal((await host.request({ action: 'create', operationId: op(), title: 'x' })).status, 404)
  assert.deepEqual(await host.call('kanban_list', session('session-a'), {}), { unavailable: true })
  await host.toggle(true)
  await create(host, { title: 'kept' })
  const { board } = (await host.request({ action: 'createBoard', operationId: op(), name: 'other' })).body
  await host.toggle(false)
  assert.deepEqual(await host.request({ action: 'snapshot', boardId: board.id }), await host.request())
  await host.toggle(true)
  assert.deepEqual((await host.request()).body.tasks.map(row => row.title), ['kept'])
})

test('revisions reject stale edits and return the current record', async t => {
  const host = await enabled(t)
  const task = await create(host, { title: 'draft', assigneeId: agentA })
  const first = await host.request({ action: 'update', operationId: op(), id: task.id, revision: 1, title: 'one' })
  assert.equal(first.body.task.revision, 2)
  const stale = await host.request({ action: 'update', operationId: op(), id: task.id, revision: 1, title: 'two' })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.current.title, 'one')
  const detail = (await host.request({ action: 'detail', id: task.id })).body
  assert.deepEqual(detail.events.map(row => row.changes), [['created'], ['title']])
})

test('operation IDs replay the original result and reject different input', async t => {
  const host = await enabled(t)
  const operationId = op()
  const first = await host.request({ action: 'create', operationId, title: 'once' })
  assert.deepEqual((await host.request({ action: 'create', operationId, title: 'once' })).body, first.body)
  assert.equal((await host.request({ action: 'create', operationId, title: 'other' })).status, 409)
  assert.equal((await host.request()).body.tasks.length, 1)
})

test('operation receipts expire and deleted task payloads are scrubbed', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const host = await enabled(t)
  const operationId = op()
  const input = { action: 'create', operationId, title: 'private', body: 'private body' }
  const first = await host.request(input)
  assert.deepEqual((await host.request(input)).body, first.body)
  const id = first.body.task.id
  const commentId = op()
  await host.request({ action: 'comment', operationId: commentId, id, body: 'private comment' })
  await host.request({ action: 'delete', operationId: op(), id, revision: 2 })
  const receipts = host.storage.data.get('operations')
  assert.deepEqual(receipts.get(operationId).result, { deleted: id })
  assert.deepEqual(receipts.get(commentId).result, { deleted: id })
  assert.deepEqual((await host.request(input)).body, { deleted: id })
  assert.equal((await host.request()).body.tasks.length, 0)
  for (const status of ['pending', 'conflict']) receipts.set(status, { id: status, status, digest: status, result: null, at: now - 8 * 86400000 })
  now += 8 * 86400000
  await host.request()
  assert.ok(!receipts.has(operationId))
  assert.ok(!receipts.has(commentId))
  assert.equal(receipts.get('pending').status, 'pending')
  assert.equal(receipts.get('conflict').status, 'conflict')
})

test('deleting a task removes its card and dependency links without deleting its children', async t => {
  const host = await enabled(t)
  const parent = await create(host, { title: 'parent' })
  const child = await create(host, { title: 'child', parents: [parent.id] })
  await host.request({ action: 'comment', operationId: op(), id: parent.id, body: 'note' })
  const current = (await host.request({ action: 'detail', id: parent.id })).body.task
  const request = { action: 'delete', operationId: op(), id: parent.id, revision: current.revision }
  assert.equal((await host.request({ ...request, operationId: op(), revision: 1 })).status, 409)
  assert.deepEqual((await host.request(request)).body, { deleted: parent.id })
  assert.deepEqual((await host.request(request)).body, { deleted: parent.id })
  assert.equal((await host.request({ action: 'detail', id: parent.id, archived: true })).status, 404)
  const { tasks, links } = (await host.request()).body
  assert.deepEqual(tasks.map(row => row.id), [child.id])
  assert.deepEqual(tasks[0].waiting, [])
  assert.deepEqual(links, [])
  assert.equal(tasks[0].revision, child.revision + 1)
  for (const table of ['events', 'comments']) {
    assert.ok(![...host.storage.data.get(table).values()].some(row => row.taskId === parent.id))
  }
})

test('dependencies gate readiness, reject cycles and return ready children to todo', async t => {
  const host = await enabled(t)
  const parent = await create(host, { title: 'parent' })
  const child = await create(host, { title: 'child', parents: [parent.id] })
  assert.deepEqual(child.waiting, [{ parentId: parent.id, reason: 'unfinished' }])
  const cycle = await host.request({ action: 'link', operationId: op(), parentId: child.id, childId: parent.id, revision: 1 })
  assert.equal(cycle.status, 409)
  assert.equal((await host.request({ action: 'transition', operationId: op(), id: child.id, revision: 1, to: 'ready' })).status, 409)

  let p = (await host.request({ action: 'transition', operationId: op(), id: parent.id, revision: 1, to: 'ready' })).body.task
  assert.equal((await host.request({ action: 'transition', operationId: op(), id: parent.id, revision: p.revision, to: 'done' })).status, 400)
  p = (await host.request({ action: 'transition', operationId: op(), id: parent.id, revision: p.revision, to: 'done', summary: 'parent result' })).body.task
  p = (await host.request({ action: 'transition', operationId: op(), id: parent.id, revision: p.revision, to: 'archived' })).body.task
  assert.equal(p.status, 'archived')
  let c = (await host.request({ action: 'transition', operationId: op(), id: child.id, revision: child.revision, to: 'ready' })).body.task
  assert.equal(c.status, 'ready')

  const late = await create(host, { title: 'late parent' })
  const linked = await host.request({ action: 'link', operationId: op(), parentId: late.id, childId: child.id, revision: c.revision })
  c = linked.body.task
  assert.equal(c.status, 'todo')
  assert.match(linked.body.note, /支持任务/)
  c = (await host.request({ action: 'unlink', operationId: op(), parentId: late.id, childId: child.id, revision: c.revision })).body.task
  assert.equal(c.status, 'todo')
  assert.deepEqual(c.waiting, [])
})

test('unblocking honors dependencies and clears the failure count', async t => {
  const host = await enabled(t)
  const parent = await create(host, { title: 'parent' })
  const child = await create(host, { title: 'child', parents: [parent.id] })
  let c = (await host.request({ action: 'transition', operationId: op(), id: child.id, revision: 1, to: 'blocked' })).body
  assert.equal(c.error, '阻塞任务需要写明原因。')
  c = (await host.request({ action: 'transition', operationId: op(), id: child.id, revision: 1, to: 'blocked', reason: 'need data' })).body.task
  assert.equal((await host.request({ action: 'transition', operationId: op(), id: child.id,
    revision: c.revision, to: 'done', summary: 'premature' })).status, 409)
  c = (await host.request({ action: 'transition', operationId: op(), id: child.id, revision: c.revision, to: 'ready' })).body.task
  assert.equal(c.status, 'todo')
  const detail = (await host.request({ action: 'detail', id: child.id })).body
  assert.deepEqual(detail.comments.map(row => row.body), ['need data'])
})

test('agents only complete or block their own tasks, from their own Sessions', async t => {
  const host = await enabled(t)
  const a = session('session-a')
  const b = session('session-b')
  const created = await host.call('kanban_create', a, { title: 'for B', assignee: agentB })
  assert.equal(created.task.creator.agentId, agentA)
  const id = created.task.id
  await host.request({ action: 'transition', operationId: op(), id, revision: 1, to: 'ready' })
  assert.match((await host.call('kanban_complete', a, { id, summary: 'stolen' })).error, /自己/)
  assert.deepEqual(await host.call('kanban_list', session('ordinary'), {}), { unavailable: true })
  assert.deepEqual(await host.call('kanban_list', session('session-b', { origin: 'subagent' }), {}), { unavailable: true })
  const listed = await host.call('kanban_list', b, { assignee: 'me' })
  assert.deepEqual(listed.tasks.map(row => row.id), [id])
  assert.deepEqual(listed.agents.map(row => row.name), ['A', 'B'])
  const done = await host.call('kanban_complete', b, { id, summary: 'finished' })
  assert.equal(done.task.status, 'done')
  assert.equal(done.task.summary, 'finished')
})

test('tool calls replay by Session, turn, step and call ID', async t => {
  const host = await enabled(t)
  const a = session('session-a')
  const first = await host.call('kanban_create', a, { title: 'one' })
  assert.deepEqual(await host.call('kanban_create', a, { title: 'one' }), first)
  assert.match((await host.call('kanban_create', a, { title: 'changed' })).error, /操作 ID/)
  a.step(2, 1)
  const second = await host.call('kanban_create', a, { title: 'changed' })
  assert.notEqual(second.task.id, first.task.id)
  assert.equal((await host.request()).body.tasks.length, 2)
})

test('an agent cannot assign work to a disabled agent and loses its tools when disabled', async t => {
  const host = await enabled(t)
  const a = session('session-a')
  host.agents.agents.get(agentB).enabled = false
  assert.match((await host.call('kanban_create', a, { title: 'x', assignee: agentB })).error, /已启用/)
  host.agents.agents.get(agentA).enabled = false
  assert.deepEqual(await host.call('kanban_list', a, {}), { unavailable: true })
})

test('an interrupted cross-table write is completed once on reopen', async t => {
  const storage = memoryStorage()
  const host = await enabled(t, { storage })
  const task = await create(host, { title: 'target' })
  storage.fail = (kind, table) => kind === 'put' && table === 'events'
  const operationId = op()
  const failed = await host.request({ action: 'comment', operationId, id: task.id, body: 'hello' })
  assert.equal(failed.status, 500)
  assert.match((await host.request({ action: 'comment', operationId: op(), id: task.id, body: 'later' })).body.error, /暂停/)
  storage.fail = undefined
  await host.unmount()

  const reopened = await mount(t, { storage, dir: host.profile })
  const detail = (await reopened.request({ action: 'detail', id: task.id })).body
  assert.equal(detail.task.revision, 2)
  assert.deepEqual(detail.comments.map(row => row.body), ['hello'])
  assert.deepEqual(detail.events.map(row => row.revision), [1, 2])
  assert.equal((await reopened.request({ action: 'comment', operationId, id: task.id, body: 'hello' })).status, 200)
  assert.equal((await reopened.request({ action: 'detail', id: task.id })).body.comments.length, 1)
  await reopened.unmount()
  const again = await mount(t, { storage, dir: host.profile })
  assert.equal((await again.request({ action: 'detail', id: task.id })).body.task.revision, 2)
})

test('recovery halts instead of overwriting a record changed after the crash', async t => {
  const storage = memoryStorage()
  const host = await enabled(t, { storage })
  const task = await create(host, { title: 'target' })
  storage.fail = (kind, table) => kind === 'put' && table === 'tasks'
  await host.request({ action: 'update', operationId: op(), id: task.id, revision: 1, title: 'new' })
  storage.fail = undefined
  await host.unmount()
  const tasks = storage.data.get('tasks')
  tasks.set(task.id, { ...tasks.get(task.id), title: 'edited elsewhere', revision: 5 })

  const reopened = await mount(t, { storage, dir: host.profile })
  assert.match((await reopened.request()).body.halted, /人工|核对/)
  assert.deepEqual(await reopened.request({ action: 'snapshot', boardId: op() }), await reopened.request())
  assert.equal(storage.data.get('tasks').get(task.id).title, 'edited elsewhere')
  assert.equal(reopened.warnings.length, 1)
})

test('a legacy board switch applies until the user saves an Agent Plus preference', async t => {
  const host = await mount(t)
  const options = { storage: host.storage, dir: host.profile }
  await host.unmount()
  const legacy = join(host.profile, 'dsh-plugin-kanban')
  mkdirSync(legacy)
  writeFileSync(join(legacy, 'settings.json'), JSON.stringify({ enabled: true }))
  const adopted = await mount(t, options)
  assert.equal((await adopted.request()).body.enabled, true)
  await create(adopted, { title: 'Keep me' })
  await adopted.toggle(false)
  await adopted.unmount()
  const reopened = await mount(t, options)
  assert.equal((await reopened.request()).body.enabled, false)
  await reopened.toggle(true)
  assert.equal((await reopened.request()).body.tasks[0].title, 'Keep me')
})

test('a failed commit marker pauses writes and recovery does not duplicate the task', async t => {
  const host = await enabled(t)
  let markers = 0
  host.storage.fail = (kind, table) => kind === 'put' && table === 'operations' && ++markers === 2
  const input = { action: 'create', operationId: op(), title: 'Only once' }
  assert.equal((await host.request(input)).status, 500)
  assert.equal((await host.request({ ...input, operationId: op() })).status, 503)
  await host.unmount()
  host.storage.fail = undefined
  const reopened = await mount(t, { storage: host.storage, dir: host.profile })
  assert.equal((await reopened.request(input)).status, 200)
  assert.equal((await reopened.request()).body.tasks.length, 1)
})

test('ordinary DSH chats plan tasks, with the default agent pinned to their own workspace', async t => {
  const chat = session('chat')
  chat.header.cwd = '/project'
  const managed = session('session-a')
  managed.header.cwd = chat.header.cwd
  const sessions = new Map([[chat.id, chat], [managed.id, managed]])
  const workspaces = [
    { id: 'local', title: 'Local', path: '/project', sessionIds: [chat.id, managed.id] },
    { id: 'other', title: 'Other', path: '/other', sessionIds: [] },
  ]
  const registry = { list: () => workspaces, get: id => workspaces.find(w => w.id === id), archivedSessionIds: [] }
  const host = await enabled(t, { services: { sessions, workspaceRegistry: registry, sessionController: { create() {}, resolveAgent() {} } } })
  const call = (name, args, callId) => host.call('kanban_' + name, chat, args, callId)
  const { board } = (await host.request({ action: 'createBoard', operationId: op(), name: 'Tasks' })).body
  const boardId = board.id
  const listed = await call('list', {})
  assert.ok(listed.boards.some(item => item.id === boardId))
  assert.deepEqual(listed.agents.map(item => item.id), ['default', agentA, agentB])
  const request = { boardId, title: 'Plan', assignee: 'default' }
  const { task } = await call('create', request)
  assert.equal(task.assigneeId, 'default:local')
  assert.deepEqual(task.creator, { kind: 'session', sessionId: chat.id })
  assert.equal((await call('create', request)).task.id, task.id)
  const follow = (await call('create', { boardId, title: 'Follow-up', assignee: agentA, reviewer: agentB }, 'second')).task
  assert.equal(follow.assigneeId, agentA)
  assert.equal(follow.reviewerId, agentB)
  assert.equal((await call('create', { title: 'Manual' }, 'manual')).task.assigneeId, null)
  assert.equal((await call('list', { boardId, assignee: 'default' })).tasks.length, 1)
  await call('link', { boardId, parent: task.id, child: follow.id })
  await call('comment', { boardId, id: follow.id, body: 'Wait for plan' })
  const detail = await call('show', { boardId, id: follow.id })
  assert.equal(detail.parents[0].id, task.id)
  assert.equal(detail.comments[0].author.kind, 'session')
  assert.match((await call('create', { ...request, assignee: 'default:other' }, 'foreign')).error, /当前工作区/)
  assert.match((await call('create', { ...request, assignee: 'default:local', agentId: agentA }, 'fake')).error, /Invalid arguments/)
  const fromManaged = await host.call('kanban_create', managed, request)
  assert.equal(fromManaged.task.assigneeId, 'default:local')
  for (const name of ['kanban_complete', 'kanban_block']) {
    const tool = host.tools.get(name)
    assert.equal(tool.when({ agent: { session: chat } }), false)
    assert.match((await tool.execute({ id: task.id, summary: 'fake' }, { agent: { session: chat } })), /unavailable/)
  }
  registry.archivedSessionIds.push(chat.id)
  assert.deepEqual(await call('list', {}), { unavailable: true })
  registry.archivedSessionIds.pop()
  workspaces[0].sessionIds = []
  assert.match((await call('create', request, 'no-workspace')).error, /工作区/)
  assert.equal((await call('list', {})).agents.some(item => item.defaultAgent), false)
  assert.equal((await call('create', { title: 'Unassigned' }, 'new')).task.assigneeId, null)
  await host.toggle(false)
  assert.deepEqual(await call('list', {}), { unavailable: true })
})

test('detached, child, IM, and former execution sessions cannot fall back to ordinary chat tools', async t => {
  const sessions = new Map()
  const host = await enabled(t, { services: { sessions, im: { sessions: { trigger: id => id === 'im' ? {} : undefined } } } })
  for (const item of [session('a', { origin: 'side' }), session('b', { origin: 'subagent' }), session('im'), session('session-kanban-' + op())]) {
    sessions.set(item.id, item)
    assert.deepEqual(await host.call('kanban_list', item, {}), { unavailable: true })
    assert.match(await host.tools.get('kanban_create').execute({ title: 'bad' }, { agent: { session: item } }), /unavailable/)
  }
  sessions.set('ordinary', session('ordinary'))
  assert.deepEqual(await host.call('kanban_list', session('ordinary'), {}), { unavailable: true })
})

test('DSH scoped registries expose only planning tools to ordinary sessions and recheck cached calls', async t => {
  const chat = session('chat')
  const scope = { session: chat }
  let source
  const host = await enabled(t, {
    services: { sessions: new Map([[chat.id, chat]]) },
    include(registry) { source = registry; return () => { source = undefined } },
  })
  assert.deepEqual(source.getAll(), [])
  const names = ['kanban_list', 'kanban_show', 'kanban_create', 'kanban_comment', 'kanban_link', 'kanban_request_review',
    'kanban_create_board', 'kanban_rename_board', 'kanban_archive_board', 'kanban_delete_board', 'kanban_delete',
    'kanban_update', 'kanban_unlink', 'kanban_stop', 'kanban_retry', 'kanban_transition', 'kanban_execution_sessions',
    'kanban_retry_cleanup', 'kanban_download']
  assert.deepEqual(source.getAll(scope).map(tool => tool.name), names)
  for (const name of names) assert.equal(source.get(name, scope).name, name)
  assert.equal(source.get('kanban_complete', scope), undefined)
  assert.deepEqual(source.getAll({ session: session('child', { origin: 'subagent' }) }), [])
  const create = source.get('kanban_create', scope)
  await host.toggle(false)
  assert.deepEqual(source.getAll(scope), [])
  assert.match(await create.execute({ title: 'cached' }, { agent: scope, callId: '1' }), /unavailable/)
})
