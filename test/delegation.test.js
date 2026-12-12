import assert from 'node:assert/strict'
import test from 'node:test'
import { observeDelegation, openAgentDelegation, promptDigest } from '../lib/agent-delegation.js'

const messageId = 'delegate-message'
const requestId = 'request-key'
const inbound = { id: messageId, content: [{ type: 'text', text: 'original' }], source: { kind: 'user', rpcId: requestId } }
const event = (type, data) => ({ type, data })
const insert = event('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [inbound] })
const turn = event('turn/start', { turn: 4 })
const claim = event('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [], removedCount: 1 })
const input = event('user/message', inbound)
const context = ['runtime-context', 'skill-catalog', 'time-context'].map(kind =>
  event('user/message', { id: kind, source: { kind } }))
const assistant = event('assistant/message', { turn: 4, message: { content: [{ type: 'text', text: 'Final result.' }] } })
const completed = event('turn/end', { turn: 4, reason: { kind: 'completed' } })

test('delegation status follows its durable message through the destination turn', () => {
  assert.equal(observeDelegation([], requestId), undefined)
  assert.deepEqual(observeDelegation([insert], requestId), { status: 'queued', messageId })
  assert.deepEqual(observeDelegation([insert, turn, claim, input], requestId), { status: 'running', messageId, turn: 4 })
  assert.deepEqual(observeDelegation([insert, turn, claim, input, ...context, assistant, completed], requestId), {
    status: 'completed', messageId, turn: 4, endReason: 'completed', reply: 'Final result.',
  })
})

test('mixed input, failed turns, and canceled inputs do not publish an unattributed reply', () => {
  const mixed = event('user/message', { id: 'steer', source: { kind: 'user', rpcId: 'other' } })
  const prefix = [insert, turn, claim, input]
  assert.deepEqual(observeDelegation([...prefix, mixed, assistant, completed], requestId), {
    status: 'ambiguous', messageId, turn: 4, endReason: 'completed',
  })
  assert.deepEqual(observeDelegation([...prefix, assistant, event('turn/end', { turn: 4, reason: { kind: 'error' } })], requestId), {
    status: 'failed', messageId, turn: 4, endReason: 'error',
  })
  assert.deepEqual(observeDelegation([insert, event('agent/inbox/spliced', { ...claim.data, outcome: 'canceled' })], requestId), {
    status: 'interrupted', messageId, endReason: 'canceled',
  })
})

test('an unopened step that requeues its claim stays queued rather than returning a failure', () => {
  const ended = event('turn/end', { turn: 4, reason: { kind: 'aborted' } })
  assert.deepEqual(observeDelegation([insert, turn, claim, insert, ended], requestId), { status: 'queued', messageId })
})

test('in-place edits and mismatched delivered content suppress automatic replies', () => {
  const local = { ...inbound, content: [{ type: 'text', text: 'local edit' }] }
  const edit = event('agent/inbox/spliced', { ...claim.data, outcome: 'canceled', inserted: [local] })
  for (const [events, digest] of [
    [[insert, edit, turn, claim, event('user/message', local)], undefined],
    [[insert, turn, claim, input], promptDigest('different original')],
    [[insert, turn, claim, event('user/message', local)], promptDigest('original')],
  ]) {
    const result = observeDelegation([...events, assistant, completed], requestId, digest)
    assert.equal(result.status, 'ambiguous')
    assert.equal(result.reply, undefined)
  }
})

test('unknown task and receipt checks stop across restarts and manual checks never resend', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1000 })
  const sourceId = crypto.randomUUID()
  const targetId = crypto.randomUUID()
  const records = new Map()
  const access = new Map([[sourceId, { targets: [targetId] }], [targetId, { accept: true }]])
  const events = []
  let reads = 0
  let sends = 0
  let enabled = false
  let fetch
  const services = {
    sessions: { get: () => ({ snapshotEvents: () => { reads++; return events } }), flush: async () => true },
    sessionController: { async prompt() { sends++; throw new Error('unavailable') } },
  }
  const ctx = {
    get: name => services[name], logger: { warn() {} },
    storageDomain: { open: spec => ({ close() {}, table(name) {
      const table = name === 'requests' ? records : access
      return { get: id => table.get(id), entries: () => table.entries(),
        put: (id, value) => table.set(id, spec.tables[name].valueSchema.parse(value)) }
    } }) },
  }
  const managed = { get: id => ({ id, name: id, enabled: true, phase: 'ready', sessionId: id }) }
  async function start() {
    const plugin = await openAgentDelegation(ctx, managed, () => enabled)
    plugin.registerRoute({ logger: { warn: (...args) => assert.fail(args.join(' ')) }, connection: { fetch: { register: route => { fetch = route.fetch } } } })
    plugin.start()
    return plugin
  }
  const api = async data => (await fetch(new Request('http://localhost/', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sourceId, ...data }),
  }))).json()
  let plugin = await start()
  t.after(() => plugin.close())
  const denied = await api({ action: 'send', targetId, requestKey: 'demo', task: 'demo' })
  assert.equal(denied.code, 'DELEGATION_DISABLED')
  assert.equal(sends, 0)
  enabled = true
  const task = await api({ action: 'send', targetId, requestKey: 'demo', task: 'demo' })
  assert.equal(task.status, 'unknown')
  const receipt = { ...records.get(task.id), id: 'second', status: 'completed', returnStatus: 'unknown',
    replyId: 'reply-2', checks: undefined, nextCheckAt: undefined }
  records.set(receipt.id, receipt)
  const tick = async ms => {
    t.mock.timers.tick(ms)
    await new Promise(resolve => setImmediate(resolve))
  }
  for (let i = 0; i < 10; i++) await tick(32000)
  assert.equal(reads, 13)
  await plugin.close()
  plugin = await start()
  await tick(60000)
  assert.equal(reads, 13)
  events.push(event('agent/inbox/spliced', { ...insert.data, inserted: [task.id, receipt.replyId].map(rpcId =>
    ({ ...inbound, id: rpcId, source: { kind: 'user', rpcId } })) }))
  assert.equal((await api({ action: 'check', id: task.id })).status, 'queued')
  assert.equal((await api({ action: 'check', id: receipt.id })).returnStatus, 'delivered')
  assert.equal(sends, 1)
})
