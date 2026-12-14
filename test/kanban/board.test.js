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
  await host.toggle(false)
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
