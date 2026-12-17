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
  // External fixtures enter the pending index when persisted state is reopened.
  await plugin.close()
  plugin = await start()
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

test('chat mentions and mutual delegation work by default, recheck bindings and deduplicate submissions', async t => {
  const agent = sessionId => ({ id: crypto.randomUUID(), name: sessionId, sessionId, phase: 'ready', enabled: true })
  const a = agent('primary')
  const b = agent('target')
  const agents = [a, b]
  const managed = {
    list: () => agents,
    get: id => agents.find(item => item.id === id),
    bySession: id => id === 'aux' ? { ...a, sessionId: id, auxiliaryBinding: true } : agents.find(item => item.sessionId === id),
  }
  const workspace = { sessionIds: ['primary', 'target', 'aux', 'ordinary', 'child'] }
  const sends = []
  const services = {
    sessions: { get: id => ({ header: id === 'child' ? { origin: 'subagent' } : {}, snapshotEvents: () => [] }), flush: async () => true },
    workspaceRegistry: { list: () => [workspace], archivedSessionIds: [] },
    sessionController: { prompt: async input => sends.push(input) },
  }
  const ctx = {
    get: name => services[name], logger: { warn() {} },
    storageDomain: { open: spec => ({ close() {}, table(name) {
      const table = new Map()
      return { get: id => table.get(id), entries: () => table.entries(),
        put: (id, value) => table.set(id, spec.tables[name].valueSchema.parse(value)) }
    } }) },
  }
  const plugin = await openAgentDelegation(ctx, managed)
  t.after(() => plugin.close())
  let fetch
  plugin.registerRoute({ logger: { warn: (...args) => assert.fail(args.join(' ')) },
    connection: { fetch: { register: route => { fetch = route.fetch } } } })
  const api = async data => (await fetch(new Request('http://localhost/', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
  }))).json()
  const targets = sessionId => api({ action: 'mentions', sessionId })
  for (const id of ['child', 'missing']) assert.deepEqual((await targets(id)).targets, [])
  assert.deepEqual((await targets('primary')).targets.map(t => t.id), [b.id])
  assert.deepEqual((await targets('target')).targets.map(t => t.id), [a.id])
  const ordinary = await targets('ordinary')
  assert.deepEqual(ordinary.targets.map(item => item.id), [a.id, b.id])
  const task = { action: 'mention', sourceId: ordinary.sourceId, sessionId: 'ordinary', targetId: b.id,
    targetSessionId: b.sessionId, task: 'test', requestKey: crypto.randomUUID() }
  b.enabled = false
  assert.equal((await api(task)).code, 'DELEGATION_NOT_READY')
  b.enabled = true
  assert.equal((await api({ ...task, targetSessionId: 'previous' })).code, 'DELEGATION_CHANGED')
  assert.equal((await api({ ...task, sessionId: 'aux' })).code, 'DELEGATION_CHANGED')
  assert.equal(sends.length, 0)
  const result = await api(task)
  assert.equal(result.sourceSessionId, 'ordinary')
  assert.equal((await api(task)).id, result.id)
  assert.equal(sends.length, 1)
  assert.equal((await targets('aux')).targets[0].id, b.id)
  const aux = { ...task, sessionId: 'aux', sourceId: a.id, requestKey: crypto.randomUUID() }
  a.deny = ['agent_delegate']
  assert.equal((await api(aux)).code, 'DELEGATION_CHANGED')
  a.deny = []
  assert.equal((await api(aux)).sourceSessionId, 'aux')
  assert.equal(sends.length, 2)
  const send = (from, to) => api({ action: 'send', sourceId: from.id, targetId: to.id, task: 'test', requestKey: crypto.randomUUID() })
  assert.equal((await send(a, a)).code, 'DELEGATION_SELF')
  assert.equal((await send(a, b)).targetSessionId, b.sessionId)
  assert.equal((await send(b, a)).targetSessionId, a.sessionId)
  const c = { id: crypto.randomUUID(), name: 'C', enabled: true }
  agents.push(c)
  managed.openPrimary = async id => {
    assert.equal(id, c.id)
    Object.assign(c, { sessionId: 'third', phase: 'ready' })
  }
  const fresh = (await targets('ordinary')).targets.find(t => t.id === c.id)
  assert.equal(fresh.sessionId, null)
  assert.equal((await api({ ...task, requestKey: crypto.randomUUID(), targetId: c.id, targetSessionId: null })).targetSessionId, 'third')
  const tools = new Map()
  plugin.registerTools({ effect: fn => fn(), tools: { register: tool => tools.set(tool.name, tool) } })
  const run = async (owner, target, parent) => JSON.parse(await tools.get('agent_delegate').execute({
    target_id: target.id, task: 'subtask', request_key: crypto.randomUUID(),
  }, { signal: new AbortController().signal, agent: { session: { id: owner.sessionId, snapshotEvents: () => parent
    ? [{ type: 'user/message', data: { source: { rpcId: parent } } }] : [] } } }))
  const first = await run(a, b)
  assert.equal(first.targetId, b.id)
  const second = await run(b, c, first.id)
  assert.equal(second.targetId, c.id)
  assert.equal((await run(c, a, second.id)).code, 'DELEGATION_CYCLE')
  assert.equal((await run(b, a, first.id)).code, 'DELEGATION_CYCLE')
  assert.equal((await run(b, a, 'delegate-reply-' + crypto.randomUUID())).code, 'DELEGATION_RECEIPT')
  assert.equal((await run(b, a)).targetId, a.id)
  const direct = { ...a, sessionId: 'ordinary', direct: true }
  managed.effective = id => id === 'ordinary' ? direct : managed.bySession(id)
  assert.equal((await run(direct, b)).sourceSessionId, 'ordinary')
  assert.deepEqual((await targets('ordinary')).targets.map(t => t.id), [b.id, c.id])
  workspace.id = 'first'
  const originalSessions = workspace.sessionIds
  workspace.sessionIds = originalSessions.filter(id => id !== b.sessionId)
  const secondWorkspace = { id: 'second', sessionIds: [b.sessionId] }
  services.workspaceRegistry.list = () => [workspace, secondWorkspace]
  const beforeBySession = managed.bySession
  let execution
  managed.openAuxiliary = async (agentId, operationId, workspaceId) => {
    assert.equal(agentId, b.id)
    assert.equal(workspaceId, 'first')
    execution = { ...b, sessionId: 'cross-project', auxiliaryBinding: true }
    workspace.sessionIds.push(execution.sessionId)
    return { sessionId: execution.sessionId }
  }
  managed.bySession = id => id === execution?.sessionId ? execution : beforeBySession(id)
  const cross = await targets('ordinary')
  const delegated = await api({ ...task, sourceId: cross.sourceId, requestKey: crypto.randomUUID() })
  assert.equal(delegated.targetSessionId, 'cross-project')
  assert.equal(b.sessionId, 'target')
  workspace.sessionIds = originalSessions
  services.workspaceRegistry.list = () => [workspace]
  c.archived = true
  services.workspaceRegistry.archivedSessionIds.push('target')
  assert.deepEqual((await targets('aux')).targets.map(t => t.id), [b.id])
})
