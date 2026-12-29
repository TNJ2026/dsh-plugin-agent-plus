import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openManagedAgents } from '../lib/managed-agents.js'
import { approvedRecord, editedRecord } from '../lib/memory-records.js'
import { openTextFiles } from '../lib/text-files.js'
import { mount } from './kanban/harness.js'

function textFiles(t) {
  const dir = mkdtempSync(join(tmpdir(), 'review-fixes-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const empty = { get: () => '' }
  return Object.assign(openTextFiles(dir, { memory: empty, soul: empty, user: empty }), { memoryPath: join(dir, 'personal-context') })
}

test('editing an entry on the settings page keeps its metadata', async t => {
  const files = textFiles(t)
  const id = randomUUID()
  const original = { id, content: 'Use metric units', importance: 3, expires: '2030-01-01',
    appliesWhen: 'when converting', source: 'chat', approvedAt: 1 }
  const other = { id: randomUUID(), content: 'Prefer pnpm', source: 'chat', approvedAt: 1 }
  assert.equal(files.saveMemory([original, other], files.readMemory().revision), true)
  const field = files.readField('memory')
  assert.equal(files.save('memory', field.value.replace('Use metric units', 'Use metric units.') + '\n§\nBrand new entry', field.revision), true)
  const records = files.readMemory().records
  const edited = records.find(row => row.content === 'Use metric units.')
  assert.equal(edited.id, id)
  assert.equal(edited.importance, 3)
  assert.equal(edited.expires, '2030-01-01')
  assert.equal(edited.appliesWhen, 'when converting')
  assert.deepEqual(records.find(row => row.id === other.id), other)
  assert.match(records.find(row => row.content === 'Brand new entry').id, /^manual-/)
})

async function managedAgents(t) {
  const agent = { id: randomUUID(), name: 'cli', role: '', model: { provider: 'codex', model: 'gpt' }, enabled: true,
    version: 1, memoryGeneration: 0, refresh: 0, drafts: {} }
  const records = new Map([[agent.id, agent]])
  const managed = await openManagedAgents({
    get: () => undefined,
    logger: { warn() {} },
    storageDomain: { open: () => ({ close() {}, table: () => ({
      get: id => records.get(id), entries: () => records.entries(),
      put: (id, value) => records.set(id, value), delete: id => records.delete(id),
    }) }) },
  }, () => [], new Map([['codex', { revoke() {} }]]))
  t.after(() => managed.close())
  return { agent, records, managed }
}

test('model delegation recognises full-access CLI agents', async t => {
  const { agent, records, managed } = await managedAgents(t)
  assert.equal(managed.fullNativeAccess(agent.id), true, 'missing nativeAccess defaults to full')
  records.set(agent.id, { ...agent, nativeAccess: 'restricted' })
  assert.equal(managed.fullNativeAccess(agent.id), false)
  records.set(agent.id, { ...agent, model: { provider: 'deepseek', model: 'chat' } })
  assert.equal(managed.fullNativeAccess(agent.id), false, 'DSH-model agents keep host approvals')
  assert.equal(managed.fullNativeAccess(randomUUID()), false)
})

test('skill denial reads parsed argument objects and fails closed on other shapes', async t => {
  const { managed } = await managedAgents(t)
  const owner = { deny: ['skill:secret'] }
  assert.equal(managed.toolDenied(owner, 'skill', { name: 'secret' }), true)
  assert.equal(managed.toolDenied(owner, 'skill', { name: 'other' }), false)
  assert.equal(managed.toolDenied(owner, 'skill', '{"name":"other"}'), true, 'raw JSON is not the documented shape')
  assert.equal(managed.toolDenied(owner, 'skill', null), true)
  assert.equal(managed.toolDenied(owner, 'skill', [{ name: 'other' }]), true)
  assert.equal(managed.toolDenied(owner, 'skill', {}), true)
  assert.equal(managed.toolDenied(owner, 'skill'), false, 'tool-list filtering keeps the skill tool')
  assert.equal(managed.toolDenied({ deny: [] }, 'skill', 'not json'), false)
})

async function kanban(t, options) {
  const host = await mount(t, options)
  await host.toggle(true)
  const write = async (action, data) => {
    const response = await host.request({ action, operationId: randomUUID(), ...data })
    assert.equal(response.status, 200, JSON.stringify(response.body))
    return response.body
  }
  return { ...host, write, folder: id => join(host.profile, 'personal-context', 'kanban-files', id) }
}

const exists = path => readdir(path).then(() => true, () => false)

test('deleting a task or board removes its private files', async t => {
  const h = await kanban(t)
  const attachments = [{ name: 'note', content: 'b2s=' }]
  const { task } = await h.write('create', { title: 'one', attachments })
  assert.equal(await exists(h.folder(task.id)), true)
  await h.write('delete', { id: task.id, revision: task.revision })
  assert.equal(await exists(h.folder(task.id)), false)

  const { board } = await h.write('createBoard', { name: 'Temp' })
  const { task: other } = await h.write('create', { boardId: board.id, title: 'two', attachments })
  assert.equal(await exists(h.folder(other.id)), true)
  const { deleteToken } = (await h.request({ action: 'snapshot', boardId: board.id })).body
  await h.write('deleteBoard', { boardId: board.id, revision: board.revision, confirmName: 'Temp', deleteToken })
  assert.equal(await exists(h.folder(other.id)), false)
})

test('startup removes file directories without a task', async t => {
  const h = await kanban(t)
  const { task } = await h.write('create', { title: 'kept', attachments: [{ name: 'note', content: 'b2s=' }] })
  const orphan = randomUUID()
  await mkdir(h.folder(orphan), { recursive: true })
  await writeFile(join(h.folder(orphan), 'leftover'), 'x')
  await h.unmount()
  await mount(t, { storage: h.storage, dir: h.profile })
  assert.equal(await exists(h.folder(orphan)), false)
  assert.equal(await exists(h.folder(task.id)), true)
})

test('editing plain memory and restoring its old text keeps distinct stable IDs', t => {
  const files = textFiles(t)
  const pinned = { id: randomUUID(), content: 'Pinned', importance: 3 }
  files.saveMemory([pinned], files.readMemory().revision)
  const save = text => {
    assert.equal(files.save('memory', 'Pinned\n§\n' + text, files.readField('memory').revision), true)
    return files.readMemory().records.slice(1)
  }
  const [original] = save('Prefer pnpm')
  assert.match(original.id, /^manual-/)
  const [edited] = save('Prefer pnpm 10')
  const [current, restored] = save('Prefer pnpm 10\n§\nPrefer pnpm')
  assert.notEqual(current.id, restored.id)
  assert.equal(restored.id, original.id)
  assert.equal(current.id, edited.id)
  const [plainEdit] = save('Prefer pnpm 11\n§\nPrefer pnpm')
  assert.match(plainEdit.id, /^manual-/, 'a text edit to a plain entry keeps it plain')
  assert.equal(plainEdit.source, undefined)
})

test('editing a plain entry in the raw memory file writes it back without a marker', t => {
  const files = textFiles(t)
  files.saveMemory([{ id: randomUUID(), content: 'Pinned', importance: 3 }], files.readMemory().revision)
  const write = text => assert.equal(files.save('memory', 'Pinned\n§\n' + text, files.readField('memory').revision), true)
  write('likes tea')
  write('likes green tea')
  const raw = readFileSync(join(files.memoryPath, 'MEMORY.md'), 'utf8')
  assert.ok(raw.endsWith('\n§\nlikes green tea'), raw)
  assert.equal(raw.match(/dsh-memory-record:/g).length, 1, 'only the marked record carries a marker')
})

test('giving a plain entry a new ID carries its recall history over', t => {
  const files = textFiles(t)
  const saveText = text => assert.equal(files.save('memory', text, files.readField('memory').revision), true)
  saveText('Prefer pnpm\n§\nUse tabs')
  const [pnpm, tabs] = files.readMemory().records
  files.journal.recall([pnpm.id, pnpm.id, tabs.id])
  const before = files.journal.recalls()

  const edited = editedRecord('Prefer pnpm 10', pnpm)
  assert.equal(files.saveMemory([edited, tabs], files.readMemory().revision), true)
  assert.notEqual(edited.id, pnpm.id)
  assert.deepEqual(files.journal.recalls().get(edited.id), before.get(pnpm.id))
  assert.equal(files.journal.recalls().has(pnpm.id), false)

  const approved = approvedRecord({ content: 'Use tabs, width 4' }, {}, tabs)
  assert.equal(files.saveMemory([edited, approved], files.readMemory().revision), true)
  assert.deepEqual(files.journal.recalls().get(approved.id), before.get(tabs.id))
  assert.equal(files.journal.recalls().size, 2)
})
