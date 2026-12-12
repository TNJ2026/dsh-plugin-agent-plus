import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { managedAgentImPath, openManagedAgentIm } from '../lib/managed-agent-im.js'

const owner = { id: '020e3777-d312-4312-851a-6a397a0562b6', enabled: true, phase: 'ready', sessionId: 'fixed' }
const source = { id: 'trusted-rule', bot: 'fixture:bot', writable: true, users: ['member'] }
const chat = { key: 'fixture:bot|private-channel', bot: 'fixture:bot', source: source.id,
  ref: { id: 'private-channel', type: 'direct' } }
const base = { via: 'platform', addressed: true, sender: { id: 'member', self: false }, chat }

async function setup(t, enabled) {
  const tables = new Map()
  const sessions = new Map()
  const delivered = []
  const published = []
  let listener
  let fetch
  let conflicting = []
  let publicationStatus = 'confirmed'
  const im = {
    chat: key => key === chat.key ? chat : undefined,
    sources: { get: id => id === source.id ? source : undefined },
    sessions: { forChat: () => conflicting },
    async send(key, element, options) {
      published.push({ key, element, options })
      return { status: publicationStatus }
    },
  }
  const services = {
    im,
    sessions: { get: id => sessions.has(id) ? { snapshotEvents: () => sessions.get(id) } : undefined, flush: async () => true },
    sessionController: { async prompt(value) {
      delivered.push(value)
      const message = { id: 'message-' + delivered.length, source: { kind: 'user', rpcId: value.requestId }, content: value.content }
      sessions.set(value.sessionId, [
        { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [message] } },
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
        { type: 'user/message', data: message },
        { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '<img src="https://fixture.invalid/image"> is plain text.' }] } } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      ])
      return { accepted: true }
    } },
  }
  const host = {
    get: service => services[service],
    inject: (deps, apply) => { if (deps.includes('im')) apply({ im, on: (_event, hook) => { listener = hook } }) },
    storageDomain: { async open(spec) {
      return { table(name) {
        if (!tables.has(name)) tables.set(name, new Map())
        const table = tables.get(name)
        return {
          get: id => table.get(id), entries: () => table.entries(), delete: async id => table.delete(id),
          put: async (id, value) => table.set(id, spec.tables[name].valueSchema.parse(structuredClone(value))),
        }
      }, async close() {} }
    } },
    logger: { warn: (message, detail) => assert.fail(message + ' ' + detail) },
  }
  const managed = { get: id => id === owner.id ? owner : undefined }
  let bridge
  async function start() {
    bridge = await openManagedAgentIm(host, managed, enabled)
    bridge.start()
    bridge.registerRoute({ logger: host.logger, connection: { fetch: { register: route => { fetch = route.fetch } } } })
  }
  await start()
  t.after(() => bridge.close())
  async function api(action) {
    const response = await fetch(new Request('http://fixture.invalid' + managedAgentImPath, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId: owner.id, action }),
    }))
    return { status: response.status, ...await response.json() }
  }
  const receive = (message, admission = source) => listener({ message: { ...base, ...message }, source: admission },
    () => ({ kind: 'handled', by: 'next' }))
  async function pair() {
    const challenge = await api('pair')
    const [, rawInput] = challenge.command.split(' ')
    const message = { key: 'fixture:bot|pair', command: { name: 'agent.bind', rawInput }, text: challenge.command }
    return { challenge, message }
  }
  async function waitStatus(status) {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const item = (await api('detail')).items.find(row => row.status === status)
      if (item) return item
      await sleep(35)
    }
    assert.fail('Missing IM status ' + status)
  }
  return { api, pair, receive, waitStatus, delivered, published, sessions,
    setConflicting: records => { conflicting = records },
    setPublicationStatus: value => { publicationStatus = value },
    async reopen() { await bridge.close(); await start() },
  }
}

test('only an admitted writable private chat can consume the one-time pairing code', async t => {
  const bridge = await setup(t)
  const first = await bridge.pair()
  const current = await bridge.pair()
  assert.notEqual(first.challenge.command, current.challenge.command)
  assert.equal((await bridge.receive(first.message)).kind, 'ignored')
  assert.equal((await bridge.receive(current.message, { ...source, writable: false })).kind, 'ignored')
  assert.equal((await bridge.receive({ ...current.message, chat: { ...chat, ref: { ...chat.ref, type: 'group' } } })).kind, 'ignored')
  assert.equal((await bridge.receive({ ...current.message, sender: { id: 'another-user', self: false } })).kind, 'ignored')
  bridge.setConflicting([{ sessionId: 'native-route' }])
  assert.equal((await bridge.receive(current.message)).kind, 'ignored')
  bridge.setConflicting([])
  assert.equal((await bridge.receive(current.message)).kind, 'handled')
  assert.equal((await bridge.receive(current.message)).kind, 'ignored')
  assert.equal((await bridge.api('detail')).binding.chat, chat.key)
  assert.equal((await bridge.api('detail')).pendingUntil, undefined)
})

test('paired text and reply are delivered once, including after reloading the plugin', async t => {
  const bridge = await setup(t)
  const { message } = await bridge.pair()
  await bridge.receive(message)
  const incoming = { key: 'fixture:bot|text-1', text: 'Hello from a verified private conversation.' }
  assert.equal((await bridge.receive({ ...incoming, sender: { id: 'another-user', self: false } })).kind, 'ignored')
  const duplicates = await Promise.all([bridge.receive(incoming), bridge.receive(incoming)])
  assert.ok(duplicates.every(outcome => outcome.sessions[0] === owner.sessionId))
  const receipt = await bridge.waitStatus('replied')
  assert.equal(receipt.turn, 1)
  assert.equal(bridge.delivered.length, 1)
  assert.equal(bridge.published.length, 1)
  assert.equal(bridge.published[0].key, chat.key)
  assert.equal(bridge.published[0].options.quote, incoming.key)
  assert.match(bridge.published[0].options.operationId, /^reply-agent-im-/)
  assert.deepEqual(bridge.published[0].element,
    { type: 'text', attrs: { content: '<img src="https://fixture.invalid/image"> is plain text.' }, children: [] })

  await bridge.reopen()
  assert.equal((await bridge.receive(incoming)).kind, 'handled')
  assert.equal(bridge.delivered.length, 1)
  assert.equal(bridge.published.length, 1)
})

test('revocation stops pending publication and uncertain results are not sent again', async t => {
  const bridge = await setup(t)
  const { message } = await bridge.pair()
  await bridge.receive(message)
  bridge.setPublicationStatus('uncertain')
  const uncertain = { key: 'fixture:bot|text-unknown', text: 'Unknown outbound outcome.' }
  await bridge.receive(uncertain)
  await bridge.waitStatus('unknown')
  await bridge.reopen()
  await bridge.receive(uncertain)
  assert.equal(bridge.delivered.length, 1)
  assert.equal(bridge.published.length, 1)
  await bridge.receive({ key: 'fixture:bot|to-revoke', text: 'Input before revocation.' })
  assert.equal((await bridge.api('unbind')).bound, false)
  await bridge.waitStatus('revoked')
  assert.equal(bridge.published.length, 1)
  assert.equal((await bridge.receive({ key: 'fixture:bot|after-unbind', text: 'After revocation' })).by, 'next')
})

test('editing an IM prompt locally prevents publishing the local answer after restart', async t => {
  const bridge = await setup(t)
  await bridge.receive((await bridge.pair()).message)
  await bridge.receive({ key: 'fixture:bot|edit', text: 'Remote question' })
  const events = bridge.sessions.get(owner.sessionId)
  const local = { ...events[3].data, content: [{ type: 'text', text: 'Private local question' }] }
  events[3].data = local
  events.splice(1, 0, { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0,
    removedCount: 1, outcome: 'canceled', inserted: [local] } })
  await bridge.reopen()
  await bridge.waitStatus('finished')
  assert.equal(bridge.published.length, 0)
})

test('switching off private chat preserves bindings while stopping incoming and pending replies', async t => {
  let enabled = true
  const bridge = await setup(t, () => enabled)
  await bridge.receive((await bridge.pair()).message)
  await bridge.receive({ key: 'fixture:bot|first', text: 'pending' })
  enabled = false
  assert.equal((await bridge.api('pair')).status, 403)
  assert.equal((await bridge.receive({ key: 'fixture:bot|second', text: 'blocked' })).kind, 'ignored')
  await bridge.waitStatus('revoked')
  assert.equal(bridge.published.length, 0)
  assert.equal(bridge.delivered.length, 1)
  enabled = true
  assert.equal((await bridge.api('detail')).binding.chat, chat.key)
})
