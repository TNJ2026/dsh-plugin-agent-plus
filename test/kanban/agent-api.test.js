import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { agentA, agentB, mount, session } from './harness.js'

async function setup(t) {
  const chat = session('chat')
  const host = await mount(t, { services: { sessions: new Map([[chat.id, chat]]) } })
  await host.toggle(true)
  const call = (name, args = {}, callId = randomUUID()) => host.call('kanban_' + name, chat, args, callId)
  return { host, call }
}

test('chat manages board revisions and safely hands deletion to a human', async t => {
  const { host, call } = await setup(t)
  const created = await call('create_board', { name: 'Test' }, 'first')
  assert.deepEqual(await call('create_board', { name: 'Test' }, 'first'), created)
  const boardId = created.board.id
  const rename = { boardId, revision: 1, name: 'Release' }
  assert.equal((await call('rename_board', rename)).board.name, 'Release')
  assert.match((await call('rename_board', rename)).error, /变化/)
  assert.equal((await call('archive_board', { boardId, revision: 2, archived: true })).board.archived, true)
  assert.match((await call('create', { boardId, title: 'No' })).error, /归档/)
  assert.equal((await call('archive_board', { boardId, revision: 3, archived: false })).board.archived, false)
  assert.match((await call('delete_board', { boardId: 'default', revision: 1 })).error, /默认/)
  const { task } = await call('create', { boardId, title: 'One' })
  const target = { boardId, id: task.id, revision: task.revision }
  assert.match((await call('delete', { ...target, confirm: true })).error, /Invalid/)
  assert.equal((await call('delete', target)).requiresHumanConfirmation, true)
  assert.equal((await call('delete_board', { boardId, revision: 4 })).deleted, false)
  const snapshot = async () => (await host.request({ action: 'snapshot', boardId })).body
  assert.equal((await snapshot()).deletionRequests.length, 2)
  assert.equal((await call('list', { boardId })).tasks.length, 1)
  await call('comment', { boardId, id: task.id, body: 'changed' })
  assert.deepEqual((await snapshot()).deletionRequests, [])
  assert.match((await call('delete', target)).error, /修改/)
  assert.equal((await call('list')).boards.length, 2)
  for (const name of ['create_board', 'delete_board', 'rename_board', 'archive_board', 'delete', 'transition']) {
    assert.deepEqual(await host.call('kanban_' + name, session('session-a'), {}), { unavailable: true })
  }
})

test('chat edits, assigns, links, retries and submits a manual candidate but cannot approve it', async t => {
  const { call, host } = await setup(t)
  const parent = (await call('create', { title: 'Parent' })).task.id
  const { task: { id } } = await call('create', { title: 'Draft', parents: [parent], reviewer: agentB })
  assert.match((await call('request_review', { id, revision: 1, summary: 'too early' })).error, /依赖/)
  assert.match((await call('unlink', { parent, child: id, revision: 2 })).error, /修改/)
  assert.equal((await call('unlink', { parent, child: id, revision: 1 })).task.revision, 2)
  const edited = await call('update', { id, revision: 2, assignee: agentA, title: 'Final', body: 'Check', requireHumanReview: true })
  assert.equal(edited.task.assigneeId, agentA)
  assert.equal(edited.task.requireHumanReview, true)
  assert.match((await call('update', { id, revision: 3, requireHumanReview: false })).error, /Invalid/)
  assert.equal((await call('transition', { id, revision: 3, to: 'blocked', reason: 'wait' })).task.status, 'blocked')
  assert.equal((await call('retry', { id, revision: 4 })).task.status, 'ready')
  assert.match((await host.call('kanban_complete', session('session-a'), { id, summary: 'skip' })).error, /人工审核/)
  const request = { id, revision: 5, summary: 'evidence' }
  const { task } = await call('request_review', request, 'submit')
  assert.equal(task.status, 'review')
  assert.deepEqual((await call('request_review', request, 'submit')).task, task)
  assert.equal((await call('show', { id: task.reviewTaskId })).task.reviewOf.runId, task.candidate.runId)
  for (const to of ['done', 'ready', 'blocked', 'archived']) {
    assert.ok((await call('transition', { id, revision: 6, to, reason: 'override' })).error)
  }
  assert.ok((await call('update', { id, revision: 6, title: 'overwrite' })).error)
  const approved = await host.request({ action: 'transition', operationId: randomUUID(), id, revision: 6, runId: task.candidate.runId, to: 'done' })
  assert.equal(approved.body.task.summary, 'evidence')
  assert.equal((await call('transition', { id, revision: 7, to: 'archived' })).task.status, 'archived')
  assert.equal((await call('show', { id, archived: true })).task.status, 'archived')
})

test('file tools are bounded and scoped to the selected task', async t => {
  const { call } = await setup(t)
  const content = Buffer.alloc(9000, 42).toString('base64')
  const { task } = await call('create', { title: 'File', attachments: [{ name: 'file', content }] })
  const args = { id: task.id, fileId: task.attachments[0].id }
  const part = await call('download', args)
  assert.equal(part.nextOffset, 8192)
  assert.equal(part.content + (await call('download', { ...args, offset: part.nextOffset })).content, content)
  assert.ok((await call('download', { ...args, offset: 1 })).error)
  assert.ok((await call('download', { ...args, id: randomUUID() })).error)
  assert.deepEqual(await call('execution_sessions', { workspaceId: 'missing', assignee: agentA }), { sessions: [] })
  assert.ok((await call('retry_cleanup', { id: task.id, runId: randomUUID() })).error)
})
