import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { boardIm, agentA, mount, session } from './harness.js'
import { prepareWorktree } from '../../lib/kanban/worktree.js'

async function manual(t, services = {}) {
  const host = await mount(t, { services })
  await host.toggle(true)
  const write = async (action, data) => {
    const response = await host.request({ action, operationId: randomUUID(), ...data })
    assert.equal(response.status, 200, JSON.stringify(response.body))
    return response.body
  }
  return { ...host, write, services }
}

test('legacy tasks, links and comments are visible only on the default board', async t => {
  const h = await manual(t)
  const { task: parent } = await h.write('create', { title: 'one' })
  const { task } = await h.write('create', { title: 'two', parents: [parent.id] })
  await h.write('comment', { id: task.id, body: 'old' })
  const { board } = await h.write('createBoard', { name: 'new' })
  await h.unmount()
  for (const table of ['tasks', 'events', 'links', 'comments']) {
    for (const row of h.storage.data.get(table).values()) delete row.boardId
  }
  const next = await mount(t, { storage: h.storage, dir: h.profile })
  assert.equal((await next.request()).body.tasks.length, 2)
  const legacy = (await next.request({ action: 'detail', id: task.id })).body
  assert.equal(legacy.comments[0].body, 'old')
  assert.equal(legacy.parents[0].title, 'one')
  const fresh = (await next.request({ action: 'snapshot', boardId: board.id })).body
  assert.deepEqual(fresh.tasks, [])
  assert.deepEqual(fresh.links, [])
  assert.equal((await next.request({ action: 'detail', boardId: board.id, id: task.id })).status, 404)
})

test('manual output paths cannot escape the workspace and simultaneous replays retain only one copy', async t => {
  const h = await manual(t)
  const root = join(h.profile, 'project')
  await mkdir(root)
  await writeFile(join(root, 'report'), 'ok')
  await writeFile(join(h.profile, 'outside'), 'private')
  await symlink(join(h.profile, 'outside'), join(root, 'alias'))
  h.services.workspaceRegistry = { get: () => ({ path: root }) }
  const { task: { id } } = await h.write('create', { title: 'manual', assigneeId: agentA })
  await h.write('transition', { id, revision: 1, to: 'ready' })
  const a = session('session-a')
  const complete = name => h.call('kanban_complete', a, { id, summary: 'ok', artifacts: [name] })
  for (const name of ['../outside', join(root, 'report'), 'alias', 'missing', '.']) {
    assert.ok((await complete(name)).error)
  }
  const [one, two] = await Promise.all([complete('report'), complete('report')])
  assert.equal(one.task.status, 'done')
  assert.deepEqual(one, two)
  const folder = join(h.profile, 'personal-context', 'kanban-files', id)
  assert.deepEqual(await readdir(folder), [one.task.artifacts[0].id])
  const { board } = await h.write('createBoard', { name: 'other' })
  const payload = { action: 'download', id, fileId: one.task.artifacts[0].id }
  assert.equal((await h.request({ ...payload, boardId: board.id })).status, 404)
  await writeFile(join(folder, payload.fileId), 'altered')
  assert.equal((await h.request(payload)).status, 409)
})

test('a pending attachment operation keeps the file available for recovery', async t => {
  const h = await manual(t)
  h.storage.fail = (_, table) => table === 'events'
  const input = { action: 'create', operationId: randomUUID(), title: 'file', attachments: [{ name: 'test', content: 'b2s=' }] }
  assert.equal((await h.request(input)).status, 500)
  await h.unmount()
  h.storage.fail = undefined
  const next = await mount(t, { storage: h.storage, dir: h.profile })
  const { task } = (await next.request(input)).body
  const result = await next.request({ action: 'download', id: task.id, fileId: task.attachments[0].id })
  assert.deepEqual(result.body, { name: 'test', content: 'b2s=' })
})

test('an ambiguous IM receipt is recorded without another send on restart', async t => {
  let sends = 0
  const h = await manual(t, { im: boardIm(['bot|chat'], async () => { sends++; throw new Error('lost') }) })
  const { task } = await h.write('create', { title: 'notify', notify: 'bot|chat' })
  await h.write('transition', { id: task.id, revision: 1, to: 'blocked', reason: 'waiting' })
  await setImmediate()
  const detail = { action: 'detail', id: task.id }
  assert.equal((await h.request(detail)).body.notifications[0].status, 'unknown')
  await h.unmount()
  const host = await mount(t, { ...h, dir: h.profile })
  assert.equal((await host.request(detail)).body.notifications[0].status, 'unknown')
  assert.equal(sends, 1)
})

test('recovered DSH worktrees must match the run and active working directory', async () => {
  const data = { branch: 'kanban-run', path: '/work', baseCommit: 'abc', repositoryRoot: '/repo' }
  const events = [{ type: 'plugin:worktree/created', ignorable: true, data }]
  let cwd = data.path
  const services = { agents: new Map([['s', { session: {} }]]), workingDirectory: { get: () => cwd },
    worktrees: { create() { assert.fail('must reuse existing checkout') } } }
  const prepare = () => prepareWorktree({ get: key => services[key] }, {}, { id: 'run', sessionId: 's' }, events, new AbortController().signal)
  assert.deepEqual(await prepare(), data)
  cwd = '/other'
  await assert.rejects(prepare(), /未进入/)
})

test('concurrent comments append without revision conflicts and old comments are reachable without gaps', async t => {
  const h = await manual(t)
  const { task: { id } } = await h.write('create', { title: 'long thread' })
  const write = body => h.request({ action: 'comment', operationId: randomUUID(), id, body })
  assert.equal((await h.request({ action: 'comment', operationId: randomUUID(), id, revision: 1, body: 'obsolete' })).status, 400)
  const results = await Promise.all([write('one'), write('two')])
  assert.deepEqual(results.map(r => r.status), [200, 200])
  assert.deepEqual(results.map(r => r.body.revision).sort(), [2, 3])
  assert.equal((await h.write('comment', { id, body: 'three' })).revision, 4)
  for (let revision = 4; revision <= 63; revision++) {
    await h.write('comment', { id, body: String(revision) })
  }
  const agent = session('session-a')
  const comments = []
  let before
  do {
    const page = await h.call('kanban_show', agent, { id, before })
    assert.ok(page.comments.length <= 30)
    comments.unshift(...page.comments)
    before = page.nextBefore
  } while (before)
  assert.equal(comments.length, 63)
  assert.deepEqual(comments, (await h.request({ action: 'detail', id })).body.comments)
  assert.match((await h.call('kanban_show', agent, { id, before: randomUUID() })).error, /游标/)
})

test('manual managed sessions can explicitly address a board without changing the default', async t => {
  const h = await manual(t)
  const { board: { id: boardId } } = await h.write('createBoard', { name: 'secondary' })
  const a = session('session-a')
  const listed = await h.call('kanban_list', a, {})
  assert.ok(listed.boards.some(row => row.id === boardId))
  const { task } = await h.call('kanban_create', a, { boardId, title: 'secondary', assignee: agentA })
  assert.equal(task.boardId, boardId)
  assert.deepEqual((await h.call('kanban_list', a, {})).tasks, [])
  await h.write('transition', { boardId, id: task.id, revision: 1, to: 'ready' })
  const done = await h.call('kanban_complete', a, { boardId, id: task.id, summary: 'ready' })
  assert.equal(done.task.status, 'done')
})

test('only opted-in, host-attributed direct messages inherit the private creator chat', async t => {
  const sent = []
  const trigger = { via: 'platform', addressed: true, sender: { id: 'creator', self: false },
    chat: { bot: 'bot', key: 'bot|creator', ref: { type: 'direct', id: 'creator' } } }
  const h = await manual(t, { im: {
    sessions: { trigger: id => id === 'session-a' && trigger },
    async send(chat) { sent.push(chat); return { status: 'confirmed' } },
  } })
  const a = session('session-a')
  const block = async title => {
    const { task } = await h.call('kanban_create', a, { title }, title)
    assert.ok(!Object.hasOwn(task, 'notify'))
    await h.write('transition', { id: task.id, revision: 1, to: 'blocked', reason: 'waiting' })
    await setImmediate()
  }
  await block('disabled')
  await h.toggle(true, 'kanbanDirectIm')
  await block('direct')
  trigger.chat.ref.type = 'group'
  await block('group')
  trigger.chat.ref.type = 'direct'
  trigger.sender.self = true
  await block('self')
  assert.deepEqual(sent, ['bot|creator'])
})

test('live budget includes scoped system text, tools and existing messages without committing a step', async () => {
  const { modelBudget } = await import('../../lib/kanban/prompt.js')
  const session = { deriveMessages: () => ['prior'] }
  const agent = { session, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  const services = { agents: new Map([['s', agent]]),
    llm: { resolveModelInfo: async () => ({ context: { contextWindow: 40000 }, defaultMaxTokens: 1024 }) },
    systemPrompt: { assemble: async args => {
      assert.equal(args.agent, agent)
      assert.equal(args.session, session)
      return { systemUpdates: () => [{ message: '中'.repeat(5000) }], tools: ['t'.repeat(30000)] }
    } },
  }
  const budget = await modelBudget({ get: key => services[key] }, undefined, 's', new AbortController().signal)
  assert.equal(budget.basis, 'assembly')
  assert.ok(budget.available < 0)
  assert.equal(budget.reply, 1024)
  assert.ok(budget.context > 0)
})

test('board management persists legacy and default names, validates revisions and protects the default board', async t => {
  const h = await manual(t)
  const { board } = await h.write('createBoard', { name: 'Legacy' })
  delete h.storage.data.get('boards').get(board.id).revision
  const input = { action: 'renameBoard', boardId: board.id, revision: 1, operationId: randomUUID() }
  assert.equal((await h.request({ ...input, name: '  ' })).status, 400)
  const renamed = await h.request({ ...input, name: '  Research  ' })
  assert.equal(renamed.body.board.name, 'Research')
  assert.deepEqual(await h.request({ ...input, name: '  Research  ' }), renamed)
  assert.equal((await h.request({ ...input, operationId: randomUUID(), name: 'Old' })).status, 409)
  await h.write('renameBoard', { revision: 1, name: 'Home' })
  await h.write('archiveBoard', { boardId: board.id, revision: 2, archived: true })
  await h.unmount()
  const next = await mount(t, { storage: h.storage, dir: h.profile })
  const { boards, deleteToken } = (await next.request()).body
  assert.deepEqual(boards.map(item => item.name), ['Home', 'Research'])
  assert.equal(boards[1].archived, true)
  const deletion = { action: 'deleteBoard', revision: 2, operationId: randomUUID(), confirmName: 'Home', deleteToken }
  assert.match((await next.request(deletion)).body.error, /默认看板/)
  assert.equal((await next.request({ action: 'create', boardId: board.id, title: 'test', operationId: randomUUID() })).status, 409)
  assert.match((await next.call('kanban_create', session('session-a'), { boardId: board.id, title: 'blocked' })).error, /已归档/)
})

test('board deletion requires current confirmation and recovers atomically without touching other boards', async t => {
  const h = await manual(t)
  const { board: { id: boardId } } = await h.write('createBoard', { name: 'Research' })
  const { task: kept } = await h.write('create', { title: 'keep' })
  const { task } = await h.write('create', { boardId, title: 'parent' })
  const snapshot = async () => (await h.request({ action: 'snapshot', boardId })).body
  const deletion = { action: 'deleteBoard', boardId, operationId: randomUUID(), revision: 1 }
  assert.equal((await h.request(deletion)).status, 400)
  deletion.deleteToken = (await snapshot()).deleteToken
  assert.equal((await h.request({ ...deletion, confirmName: 'Wrong' })).status, 409)
  deletion.confirmName = 'Research'
  await h.write('create', { boardId, title: 'child', parents: [task.id] })
  await h.write('comment', { boardId, id: task.id, body: 'test' })
  assert.equal((await h.request(deletion)).status, 409)
  deletion.deleteToken = (await snapshot()).deleteToken
  h.storage.fail = (kind, table) => kind === 'delete' && table === 'links'
  assert.equal((await h.request(deletion)).status, 500)
  h.storage.fail = undefined
  await h.unmount()
  const next = await mount(t, { storage: h.storage, dir: h.profile })
  assert.deepEqual((await next.request(deletion)).body, { deleted: boardId })
  assert.equal((await next.request({ action: 'snapshot', boardId })).status, 404)
  assert.deepEqual((await next.request()).body.tasks.map(row => row.id), [kept.id])
  for (const table of ['tasks', 'links', 'comments', 'events', 'notifications']) {
    assert.ok(![...h.storage.data.get(table).values()].some(row => row.boardId === boardId))
  }
})

test('board defaults apply only to new tasks and can be overridden or disabled by chat', async t => {
  const sent = []
  const chat = session('planner')
  const im = boardIm(['bot|private', 'bot|team'], async target => { sent.push(target); return { status: 'confirmed' } })
  const h = await manual(t, { im, sessions: new Map([[chat.id, chat]]),
    imConnector: { list: () => [{ satoriId: 'bot', label: 'LarkDot' }] } })
  const { board } = await h.write('createBoard', { name: 'Notify' })
  const boardId = board.id
  const call = (title, options = {}) => h.call('kanban_create', chat, { boardId, title, ...options }, title)
  const before = await call('before')
  const { notificationTargets } = await h.call('kanban_list', chat, { boardId })
  assert.deepEqual(notificationTargets.map(target => target.label), ['Lark · LarkDot 私聊', 'Lark · LarkDot 群聊'])
  assert.doesNotMatch(JSON.stringify(notificationTargets), /bot\|/)
  const [direct, group] = notificationTargets
  const set = (revision, defaultNotify) => h.write('setBoardNotification', { boardId, revision, defaultNotify })
  await set(1, direct.id)
  assert.match((await call('invalid', { notifyTarget: 'a'.repeat(64) })).error, /未授权/)
  const inherited = await call('inherited')
  const none = await call('none', { notifyTarget: null })
  const override = await call('override', { notifyTarget: group.id })
  const otherBoard = await h.write('create', { title: 'other board' })
  await set(2, null)
  const after = await call('after')
  for (const { task } of [before, inherited, none, override, otherBoard, after]) {
    assert.ok(!Object.hasOwn(task, 'notify'))
    await h.write('transition', { boardId: task.boardId, id: task.id, revision: 1, to: 'blocked', reason: 'waiting' })
    await setImmediate()
  }
  assert.deepEqual(sent, ['bot|private', 'bot|team'])
  im.bindings[0].writable = false
  const denied = await h.request({ action: 'setBoardNotification', boardId, revision: 3, defaultNotify: direct.id, operationId: randomUUID() })
  assert.equal(denied.status, 403)
})

test('managed notification choices honor grants at discovery, creation and delivery', async t => {
  const sent = []
  const im = boardIm(['bot|private', 'bot|team'], async key => { sent.push(key); return { status: 'confirmed' } })
  const h = await manual(t, { im })
  const a = session('session-a')
  const owner = h.agents.get(agentA)
  owner.imTargets = ['bot|private']
  const [direct, group] = (await h.request()).body.notificationTargets
  assert.deepEqual((await h.call('kanban_list', a, {})).notificationTargets, [direct])
  const create = (title, target) => h.call('kanban_create', a, { title, notifyTarget: target.id }, title)
  assert.match((await create('denied', group)).error, /未授权/)
  const block = async ({ task }) => {
    await h.write('transition', { id: task.id, revision: 1, to: 'blocked', reason: 'waiting' })
    await setImmediate()
  }
  await block(await create('allowed', direct))
  const revoked = await create('revoked', direct)
  owner.imTargets = []
  await block(revoked)
  assert.deepEqual(sent, ['bot|private'])
  assert.equal((await h.request({ action: 'detail', id: revoked.task.id })).body.notifications[0].status, 'failed')
  owner.imTargets = ['bot|private']
  owner.deny = ['agent_im_send']
  assert.deepEqual((await h.call('kanban_list', a, {})).notificationTargets, [])
})
