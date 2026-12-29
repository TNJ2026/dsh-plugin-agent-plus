import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { openManagedAgents } from '../lib/managed-agents.js'

async function setup(t) {
  const owner = { id: randomUUID(), name: 'owner', role: '', model: null, enabled: true, version: 1,
    memoryGeneration: 0, refresh: 0, drafts: {} }
  const records = new Map([[owner.id, owner]])
  const persisted = new Set()
  const live = new Map()
  const revoked = []
  const workspace = { id: 'workspace', path: '/tmp', sessionIds: ['root'] }
  const parent = { session: { id: 'root', header: { cwd: workspace.path } } }
  const services = {
    sessions: { get: id => live.get(id) },
    sessionPersistence: { stat: async id => persisted.has(id) ? {} : undefined },
    workspaceRegistry: { list: () => [workspace], archivedSessionIds: [] },
    sessionController: {},
    sessionQuery: {},
  }
  const managed = await openManagedAgents({
    get: name => services[name],
    logger: { warn: (...args) => assert.fail(args.join(' ')) },
    storageDomain: { open: spec => ({ close() {}, table: () => ({
      get: id => records.get(id), entries: () => records.entries(),
      put: (id, value) => records.set(id, spec.tables.agents.valueSchema.parse(value)),
      delete: id => records.delete(id),
    }) }) },
  }, () => [], new Map(['codex', 'claude'].map(name => [name, { revoke: id => revoked.push([name, id]) }])))
  t.after(() => managed.close())
  let fetch
  managed.registerRoute({ connection: { fetch: { register: route => { fetch = route.fetch } } },
    logger: { warn: (...args) => assert.fail(args.join(' ')) } })
  async function change(data) {
    const response = await fetch(new Request('http://localhost', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: owner.id, ...data }),
    }))
    assert.equal(response.status, 200, await response.clone().text())
    return response.json()
  }
  return { owner, managed, records, persisted, live, parent, revoked, change }
}

test('delegated bindings are reclaimed only when the child no longer exists', async t => {
  const { owner, managed, records, persisted, live, parent } = await setup(t)
  for (let index = 0; index < 10; index++) {
    const child = randomUUID()
    await managed.reserveDelegatedChild(owner.id, child, parent)
    assert.equal(managed.isDelegatedChild(child), true)
    await managed.releaseDelegatedChild(owner.id, child)
    assert.equal(managed.isDelegatedChild(child), false)
  }
  const child = randomUUID()
  await managed.reserveDelegatedChild(owner.id, child, parent)
  persisted.add(child)
  await managed.releaseDelegatedChild(owner.id, child)
  assert.equal(managed.isDelegatedChild(child), true, 'cold durable children retain ownership')
  persisted.delete(child)
  live.set(child, { id: child })
  await managed.releaseDelegatedChild(owner.id, child)
  assert.equal(managed.isDelegatedChild(child), true, 'resident children retain ownership')
  live.delete(child)
  const descendant = randomUUID()
  await managed.reserveDelegatedChild(owner.id, descendant, { session: { id: child,
    header: { origin: 'subagent', parentSession: 'root', cwd: '/tmp' } } })
  persisted.add(descendant)
  await managed.releaseDelegatedChild(owner.id, child)
  assert.equal(managed.isDelegatedChild(child), true, 'a surviving descendant retains its creation ancestry')
  persisted.delete(descendant)
  await managed.releaseDelegatedChild(owner.id, descendant)
  await managed.releaseDelegatedChild(owner.id, child)
  assert.equal(managed.isDelegatedChild(child), false)
  assert.equal(Object.keys(records.get(owner.id).delegatedChildren).length, 0)
})

test('managed agent disable, archive and delete revoke every CLI backend after persistence', async t => {
  const { owner, managed, revoked, change, records, parent, persisted } = await setup(t)
  const child = randomUUID()
  await managed.reserveDelegatedChild(owner.id, child, parent)
  persisted.add(child)
  const disabled = await change({ action: 'edit', version: 1, name: owner.name, role: '', model: null, enabled: false })
  assert.equal(disabled.enabled, false)
  const archived = await change({ action: 'archive', version: disabled.version })
  assert.equal(archived.archived, true)
  const deleted = await change({ action: 'delete', version: archived.version })
  assert.equal(deleted.deleted, true)
  assert.equal(records.get(owner.id).deleted, true)
  assert.equal(managed.isDelegatedChild(child), true)
  assert.deepEqual(revoked, Array.from({ length: 3 }, () => ['codex', 'claude'].map(name => [name, owner.id])).flat())
})

test('model delegations recheck CLI policy at reservation and cannot gain full access later', async t => {
  const { owner, managed, records, parent } = await setup(t)
  const model = { provider: 'codex', model: 'gpt' }
  const session = id => ({ id, header: { origin: 'subagent', parentSession: 'root', cwd: '/tmp' } })
  records.set(owner.id, { ...owner, model, nativeAccess: 'full' })
  await assert.rejects(managed.reserveDelegatedChild(owner.id, 'blocked', parent, false), { status: 403 })
  assert.equal(managed.isDelegatedChild('blocked'), false)
  records.set(owner.id, { ...owner, model, nativeAccess: 'restricted' })
  await managed.reserveDelegatedChild(owner.id, 'auto', parent, false)
  records.set(owner.id, { ...records.get(owner.id), nativeAccess: 'full' })
  await managed.reserveDelegatedChild(owner.id, 'manual', parent, true)
  assert.equal(managed.childOwner(session('auto')).nativeAccess, 'restricted')
  assert.equal(managed.childOwner(session('manual')).nativeAccess, 'full')
})
