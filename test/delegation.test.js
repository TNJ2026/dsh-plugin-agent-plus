import assert from 'node:assert/strict'
import test from 'node:test'
import { delegationTrace, observeDelegation, openAgentDelegation, promptDigest } from '../lib/agent-delegation.js'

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

test('conversation trace shows only attributed assistant text and tool outcomes', () => {
  const prefix = [insert, turn, claim, input]
  const tool = event('assistant/message', { turn: 4, message: { content: [
    { type: 'thinking', text: 'private reasoning' }, { type: 'text', text: 'Checking files.' },
    { type: 'tool-call', id: 'call', name: 'read', arguments: 'private arguments' },
  ] } })
  const result = event('tool/result', { turn: 4, message: { toolCallId: 'call', isError: false } })
  assert.deepEqual(delegationTrace([...prefix, tool], requestId).items, [
    { kind: 'text', text: 'Checking files.' }, { kind: 'tool', name: 'read', status: 'running' },
  ])
  const later = event('assistant/message', { turn: 5, message: { content: [{ type: 'text', text: 'Unrelated' }] } })
  assert.deepEqual(delegationTrace([...prefix, ...context, tool, result, assistant, completed, later], requestId).items, [
    { kind: 'text', text: 'Checking files.' }, { kind: 'tool', name: 'read', status: 'completed' },
    { kind: 'text', text: 'Final result.' },
  ])
  const mixed = event('user/message', { id: 'other', source: { kind: 'user' } })
  assert.deepEqual(delegationTrace([...prefix, mixed, tool, result], requestId), { items: [], mixed: true })
  assert.deepEqual(delegationTrace([...prefix, tool], requestId, promptDigest('different')), { items: [], mixed: true })
  assert.deepEqual(delegationTrace([insert], requestId).items, [])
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

test('unknown checks preserve their fast budget across restarts, reconcile slowly and never resend', async t => {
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
  const task = { id: 'legacy-task', replyId: 'legacy-reply', sourceId, targetId,
    sourceName: 'source', targetName: 'target', sourceSessionId: sourceId, targetSessionId: targetId,
    task: 'demo', createdAt: 1000, status: 'unknown', checks: 1 }
  records.set(task.id, task)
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
  const exhausted = await api({ action: 'list' })
  assert.equal(exhausted.items.find(item => item.id === task.id).checksExhausted, true)
  assert.equal(exhausted.items.find(item => item.id === receipt.id).checksExhausted, true)
  await plugin.close()
  plugin = await start()
  await tick(60000)
  assert.equal(reads, 13)
  events.push(event('agent/inbox/spliced', { ...insert.data, inserted: [task.id, receipt.replyId].map(rpcId =>
    ({ ...inbound, id: rpcId, source: { kind: 'user', rpcId } })) }))
  assert.equal((await api({ action: 'check', id: task.id })).status, 'queued')
  assert.equal((await api({ action: 'check', id: receipt.id })).returnStatus, 'delivered')
  assert.equal(sends, 0)

  await plugin.close()
  const crashed = { ...task, id: 'crashed', status: 'sending', native: true, targetSessionId: 'absent', checks: undefined }
  records.set(crashed.id, crashed)
  const getSession = services.sessions.get
  services.sessions.get = id => id === 'absent' ? undefined : getSession(id)
  services.sessionQuery = { async inspectSession() {
    throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
  } }
  plugin = await start()
  await tick(1)
  for (const delay of [1000, 2000, 4000, 8000, 16000, 32000]) await tick(delay)
  const failed = records.get(crashed.id)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.endReason, 'unverified')
  assert.equal(failed.messageId, undefined)
  assert.equal(sends, 0)

  await plugin.close()
  const delayed = { ...task, id: 'delayed', status: 'unknown', checks: 7, nextCheckAt: Date.now() + 900000 }
  records.set(delayed.id, delayed)
  events.push(event('agent/inbox/spliced', { ...insert.data, inserted: [{ ...inbound, id: delayed.id, source: { kind: 'user', rpcId: delayed.id } }] }))
  plugin = await start()
  await tick(60000)
  assert.equal(records.get(delayed.id).status, 'unknown')
  await tick(840000)
  assert.equal(records.get(delayed.id).status, 'queued', 'an exhausted record still reconciles without a manual check')
  assert.equal(sends, 0)
})

test('chat mentions and mutual delegation work by default, recheck bindings and deduplicate submissions', async t => {
  const agent = sessionId => ({ id: crypto.randomUUID(), name: sessionId, sessionId, phase: 'ready', enabled: true })
  const a = agent('primary')
  const b = agent('target')
  const agents = [a, b]
  const children = new Map()
  const managed = {
    async reserveDelegatedChild(targetId, id, parent, userInitiated) {
      children.set(id, { userInitiated, ...agents.find(agent => agent.id === targetId), sessionId: id, phase: 'ready', delegated: true, child: true, parent: parent.session.id })
    },
    async releaseDelegatedChild(targetId, id) {
      if (children.get(id)?.id === targetId && !sends.some(spec => spec.childId === id)) children.delete(id)
    },
    delegatedOwner: session => children.get(session.id),
    effective: id => children.get(id) ?? managed.bySession(id),
    list: () => agents,
    get: id => agents.find(item => item.id === id),
    bySession: id => id === 'aux' ? { ...a, sessionId: id, auxiliaryBinding: true } : agents.find(item => item.sessionId === id),
  }
  const workspace = { sessionIds: ['primary', 'target', 'aux', 'ordinary', 'child'] }
  const sends = []
  const logs = new Map()
  const savedRequests = new Map()
  const eventsOf = id => {
    if (!logs.has(id)) logs.set(id, [])
    return logs.get(id)
  }
  const services = {
    sessions: { get: id => ({ id, header: id === 'child' || children.has(id) ? { origin: 'subagent' } : {}, snapshotEvents: () => eventsOf(id) }), flush: async () => true },
    workspaceRegistry: { list: () => [workspace], archivedSessionIds: [] },
    sessionController: { prompt: async () => assert.fail('native delegations must not prompt a regular session'), resolveAgent: async id => ({ agent: { session: { id } } }) },
    subagents: { async startActivation(spec) {
      assert.equal(spec.provider, 'spawn')
      assert.equal(spec.delivery, 'parent')
      assert.equal(spec.agentOptions.provider, 'agent-plus-agents')
      assert.equal(spec.agentOptions.model, children.get(spec.childId).id)
      assert.equal(spec.parent.session.id, children.get(spec.childId).parent)
      sends.push(spec)
      return { childId: spec.childId, messageId: 'native-' + spec.childId, result: new Promise(() => {}) }
    } },
  }
  const ctx = {
    get: name => services[name], logger: { warn() {} },
    storageDomain: { open: spec => ({ close() {}, table(name) {
      const table = name === 'requests' ? savedRequests : new Map()
      return { get: id => table.get(id), entries: () => table.entries(),
        put: (id, value) => table.set(id, spec.tables[name].valueSchema.parse(value)) }
    } }) },
  }
  const plugin = await openAgentDelegation(ctx, managed)
  t.after(() => plugin.close())
  let command, commandRuns = 0
  const unregisterCommand = plugin.registerCommands({
    register: definition => { command = definition; return () => { command = undefined } },
    async execute(agent, line, attachments, signal) {
      assert.ok(line.startsWith('/agent-plus-delegate '))
      assert.deepEqual(attachments, [])
      const commandId = 'command-' + ++commandRuns
      eventsOf(agent.session.id).push(event('command/run', { commandId, name: 'agent-plus-delegate' }))
      const result = await command.handler({ commandId, agent, rawInput: line.slice(line.indexOf(' ')), signal })
      eventsOf(agent.session.id).push(event('command/done', { commandId, kind: result.kind }))
      return { commandId, result }
    },
  })
  t.after(unregisterCommand)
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
  assert.equal((await api({ ...task, sessionId: 'aux' })).code, 'DELEGATION_CHANGED')
  assert.equal(sends.length, 0)
  managed.fullNativeAccess = id => id === b.id
  const result = await api({ ...task, targetSessionId: 'previous' })
  delete managed.fullNativeAccess
  assert.equal(children.get(result.targetSessionId).userInitiated, true)
  assert.equal(result.sourceSessionId, 'ordinary')
  assert.ok(result.sourceCommandId)
  assert.equal(result.userInitiated, true)
  const notification = (delegation, id = 'settled-' + delegation.id, stopReason = 'completed') => ({
    id, role: 'user', source: { kind: 'subagent-settled', senderSessionId: delegation.targetSessionId,
      summary: 'Background subagent agent-2 finished', stopReason },
    content: [{ type: 'text', text: 'Background subagent agent-2 finished' }, { type: 'text', text: '95' }],
  })
  const parentSession = services.sessions.get('ordinary')
  const manualNotice = notification(result)
  const context = plugin.manualCompletionContext(parentSession, [manualNotice])
  assert.match(context, /explicitly assigned by the human using @/)
  assert.match(context, /report its actual result to the user/)
  assert.match(context, /Background subagent agent-2 finished/)
  assert.ok(context.includes(result.targetSessionId))
  assert.equal(savedRequests.get(result.id).status, 'queued', 'the notice can arrive before the result callback')
  assert.equal(plugin.manualCompletionContext(services.sessions.get('aux'), [manualNotice]), '')
  assert.equal(plugin.manualCompletionContext(parentSession, [{ ...manualNotice, source: { kind: 'user' } }]), '')
  const saved = savedRequests.get(result.id)
  savedRequests.set(result.id, { ...saved, userInitiated: undefined })
  assert.equal(plugin.manualCompletionContext(parentSession, [manualNotice]), context, 'pre-upgrade native command records retain human origin')
  savedRequests.set(result.id, saved)
  eventsOf('ordinary').push(event('turn/start', {}), event('user/message', manualNotice))
  assert.equal(plugin.manualCompletionContext(parentSession), context, 'guidance stays active during the notification turn')
  eventsOf('ordinary').push(event('turn/end', {}))
  assert.equal(plugin.manualCompletionContext(parentSession), '')
  assert.equal(plugin.manualCompletionContext(parentSession, [notification(result, 'resumed-child')]), '',
    'later executions of the same child do not refer to the original manual assignment')
  const recordedCommands = commandRuns
  assert.equal((await api(task)).id, result.id)
  assert.equal(commandRuns, recordedCommands)
  const card = (sessionId, anchor, anchorId) => api({ action: 'historyCard', sessionId, anchor, anchorId })
  assert.equal((await card('ordinary', 'command', result.sourceCommandId)).item.id, result.id)
  assert.equal((await card('aux', 'command', result.sourceCommandId)).item, null)
  assert.deepEqual(await card('ordinary', 'receipt', savedRequests.get(result.id).replyId),
    { item: null, receiptKnown: true }, 'new command cards do not reappear at the result receipt')
  assert.deepEqual(await card('aux', 'receipt', savedRequests.get(result.id).replyId),
    { item: null, receiptKnown: false }, 'a receipt without a record in this conversation must remain accessible')
  assert.equal(sends.length, 1)
  assert.equal((await targets('aux')).targets[0].id, b.id)
  const aux = { ...task, sessionId: 'aux', sourceId: a.id, requestKey: crypto.randomUUID() }
  a.deny = ['agent_delegate']
  assert.equal((await api(aux)).code, 'DELEGATION_CHANGED')
  a.deny = []
  assert.equal((await api(aux)).sourceSessionId, 'aux')
  assert.equal(sends.length, 2)
  const scoped = await api({ ...aux, sessionId: a.sessionId })
  assert.notEqual(scoped.id, (await api(aux)).id, 'identical keys in different source sessions have distinct identities')
  assert.equal(scoped.sourceSessionId, a.sessionId)
  assert.equal((await api({ ...aux, task: 'different' })).code, 'REQUEST_KEY_CONFLICT')
  savedRequests.set(scoped.id, { ...savedRequests.get(scoped.id), status: 'completed' })
  assert.equal((await api({ ...aux, sessionId: a.sessionId })).reused, true, 'terminal receipts are explicitly marked as reused')
  const preUpgradeKey = crypto.randomUUID()
  const preUpgradeId = 'delegate-' + promptDigest(a.id + '/' + preUpgradeKey)
  savedRequests.set(preUpgradeId, { ...savedRequests.get(scoped.id), id: preUpgradeId })
  const original = await api({ ...aux, requestKey: preUpgradeKey, sessionId: a.sessionId })
  assert.equal(original.id, preUpgradeId, 'previously persisted IDs are still recognized in the original conversation')
  assert.equal(original.reused, true)
  const other = await api({ ...aux, requestKey: preUpgradeKey })
  assert.notEqual(other.id, preUpgradeId)
  assert.equal(other.status, 'queued')
  const send = (from, to) => api({ action: 'send', sourceId: from.id, targetId: to.id, task: 'test', requestKey: crypto.randomUUID() })
  assert.equal((await send(a, a)).code, 'DELEGATION_SELF')
  const legacyRequestKey = crypto.randomUUID()
  const legacyTask = await api({ action: 'send', sourceId: a.id, targetId: b.id, task: 'legacy', requestKey: legacyRequestKey })
  eventsOf(a.sessionId).push(event('tool/call', { name: 'agent_delegate', callId: 'legacy-call', arguments: JSON.stringify({ target_id: b.id, task: 'legacy', request_key: legacyRequestKey }) }))
  eventsOf(a.sessionId).push(event('tool/call', { name: 'agent_delegate', callId: 'legacy-retry', arguments: JSON.stringify({ target_id: b.id, task: 'legacy', request_key: legacyRequestKey }) }))
  assert.notEqual(legacyTask.targetSessionId, b.sessionId)
  assert.equal(legacyTask.native, true)
  assert.equal((await card(a.sessionId, 'tool', 'legacy-call')).item.id, legacyTask.id)
  assert.equal((await card(a.sessionId, 'tool', 'legacy-retry')).item, null)
  assert.deepEqual(await card(a.sessionId, 'receipt', savedRequests.get(legacyTask.id).replyId), {item: null, receiptKnown: true})
  const legacyManual = await send(b, a)
  assert.notEqual(legacyManual.targetSessionId, a.sessionId)
  const legacyReceipt = await card(b.sessionId, 'receipt', savedRequests.get(legacyManual.id).replyId)
  assert.equal(legacyReceipt.item.id, legacyManual.id)
  assert.equal(legacyReceipt.receiptKnown, true)
  const c = { id: crypto.randomUUID(), name: 'C', enabled: true }
  agents.push(c)
  managed.openPrimary = async () => assert.fail('must not create a regular target session')
  const fresh = (await targets('ordinary')).targets.find(t => t.id === c.id)
  assert.equal(fresh.sessionId, null)
  assert.equal((await api({ ...task, requestKey: crypto.randomUUID(), targetId: c.id, targetSessionId: null })).native, true)
  assert.equal(c.sessionId, undefined)
  const tools = new Map()
  plugin.registerTools({ effect: fn => fn(), tools: { register: tool => tools.set(tool.name, tool) } })
  const listFor = async (id, model) => JSON.parse(await tools.get('agent_delegation_targets').execute({}, {
    agent: { session: services.sessions.get(id), model }, signal: new AbortController().signal,
  }))
  for (const id of ['child', 'missing']) assert.equal((await listFor(id)).code, 'DELEGATION_FORBIDDEN')
  assert.equal((await listFor('ordinary', { current: () => ({ provider: 'agent-plus-agents', model: 'missing' }) })).code,
    'DELEGATION_FORBIDDEN')
  services.workspaceRegistry.archivedSessionIds.push('ordinary')
  assert.equal((await listFor('ordinary')).code, 'DELEGATION_FORBIDDEN')
  services.workspaceRegistry.archivedSessionIds.pop()
  services.im = { sessions: { trigger: id => id === 'ordinary' } }
  assert.equal((await listFor('ordinary')).code, 'DELEGATION_FORBIDDEN')
  delete services.im
  b.enabled = false
  assert.deepEqual((await listFor('ordinary')).targets.map(item => item.id), [a.id, c.id])
  b.enabled = true
  const run = async (owner, target, parent) => JSON.parse(await tools.get('agent_delegate').execute({
    target_id: target.id, task: 'subtask', request_key: crypto.randomUUID(),
  }, { callId: crypto.randomUUID(), signal: new AbortController().signal, agent: { session: { id: owner.sessionId, header: owner.delegated ? { origin: 'subagent' } : {}, snapshotEvents: () => parent
    ? [{ type: 'user/message', data: { source: { rpcId: parent } } }] : [] } } }))
  const chat = { sessionId: 'ordinary' }
  b.enabled = false
  assert.equal((await run(chat, b)).code, 'DELEGATION_NOT_READY')
  b.enabled = true
  await t.test('a permission change during history flush prevents model delegation', async () => {
    const flush = services.sessions.flush
    const count = sends.length
    let full = false
    managed.fullNativeAccess = id => id === b.id && full
    services.sessions.flush = async () => { full = true; return true }
    try {
      assert.equal((await run(chat, b)).code, 'DELEGATION_REQUIRES_USER')
      assert.equal(sends.length, count)
      assert.equal((await listFor('ordinary')).targets.find(row => row.id === b.id).userMentionOnly, true)
    } finally {
      services.sessions.flush = flush
      delete managed.fullNativeAccess
    }
  })
  await t.test('permission changes after reservation release the child before activation', async () => {
    const reserve = managed.reserveDelegatedChild
    const count = sends.length
    let reserved
    managed.fullNativeAccess = () => Boolean(reserved)
    managed.reserveDelegatedChild = async (...args) => {
      await reserve(...args)
      reserved = args[1]
    }
    try {
      assert.equal((await run(chat, b)).code, 'DELEGATION_REQUIRES_USER')
      assert.ok(reserved)
      assert.equal(children.has(reserved), false)
      assert.equal(sends.length, count)
    } finally {
      managed.reserveDelegatedChild = reserve
      delete managed.fullNativeAccess
    }
  })
  await t.test('repeating a request key returns the existing request after the target gains full access', async () => {
    const call = request_key => tools.get('agent_delegate').execute({ target_id: b.id, task: 'subtask', request_key },
      { callId: crypto.randomUUID(), signal: new AbortController().signal, agent: { session: { id: chat.sessionId, header: {}, snapshotEvents: () => [] } } })
    const key = crypto.randomUUID()
    const first = JSON.parse(await call(key))
    assert.ok(first.id)
    const count = sends.length
    managed.fullNativeAccess = id => id === b.id
    try {
      const again = JSON.parse(await call(key))
      assert.equal(again.code, undefined)
      assert.equal(again.id, first.id)
      assert.equal(sends.length, count, 'reading the request starts nothing')
      assert.equal(JSON.parse(await call(crypto.randomUUID())).code, 'DELEGATION_REQUIRES_USER')
    } finally {
      delete managed.fullNativeAccess
    }
  })
  const fromChat = await run(chat, b)
  assert.equal(children.get(fromChat.targetSessionId).userInitiated, false)
  assert.equal(fromChat.sourceName, '当前对话')
  const nested = await run(children.get(fromChat.targetSessionId), c)
  assert.equal(nested.targetId, c.id)
  assert.equal((await run(children.get(nested.targetSessionId), b)).code, 'DELEGATION_CYCLE')
  a.deny = ['agent_delegate']
  assert.equal((await run(a, b)).code, 'DELEGATION_FORBIDDEN')
  a.deny = []
  const first = await run(a, b)
  assert.equal(first.targetId, b.id)
  const second = await run(children.get(first.targetSessionId), c, first.id)
  assert.equal(second.targetId, c.id)
  assert.equal((await run(children.get(second.targetSessionId), a, second.id)).code, 'DELEGATION_CYCLE')
  assert.equal((await run(children.get(first.targetSessionId), a, first.id)).code, 'DELEGATION_CYCLE')
  assert.equal((await run(b, a, 'delegate-reply-' + crypto.randomUUID())).code, 'DELEGATION_RECEIPT')
  assert.equal((await run(b, a)).targetId, a.id)
  const direct = { ...a, sessionId: 'ordinary', direct: true }
  managed.effective = id => id === 'ordinary' ? direct : children.get(id) ?? managed.bySession(id)
  const fromTool = await run(direct, b)
  assert.equal(fromTool.sourceSessionId, 'ordinary')
  assert.ok(fromTool.sourceCallId)
  assert.equal(plugin.manualCompletionContext(parentSession, [notification(fromTool)]), '',
    'automatic delegation settlements must not be attributed to the human')
  assert.equal((await card('ordinary', 'tool', fromTool.sourceCallId)).item.id, fromTool.id)
  assert.equal((await card('aux', 'tool', fromTool.sourceCallId)).item, null)
  assert.equal((await card('ordinary', 'receipt', savedRequests.get(fromTool.id).replyId)).item, null)
  const conversation = await api({ action: 'conversation', sessionId: 'ordinary' })
  assert.ok(conversation.items.some(item => item.id === result.id), 'manual task belongs to its originating conversation')
  assert.ok(conversation.items.some(item => item.id === fromTool.id), 'tool task belongs to the same conversation')
  assert.ok(conversation.items.every(item => item.sourceSessionId === 'ordinary'))
  assert.equal((await api({ action: 'trace', sessionId: 'aux', id: fromTool.id })).code, 'DELEGATION_NOT_FOUND')
  assert.equal((await api({ action: 'conversation', sessionId: 'missing' })).code, 'SESSION_NOT_FOUND')
  assert.deepEqual((await api({ action: 'trace', sessionId: 'ordinary', id: fromTool.id })).items, [])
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
  assert.notEqual(delegated.targetSessionId, 'cross-project')
  assert.equal(delegated.native, true)
  assert.equal(execution, undefined)
  assert.equal(b.sessionId, 'target')
  workspace.sessionIds = originalSessions
  services.workspaceRegistry.list = () => [workspace]
  const startChild = services.subagents.startActivation
  let failures = 0
  services.subagents.startActivation = async () => { failures++; throw new Error('capacity exceeded') }
  const rejectedTask = { ...task, requestKey: crypto.randomUUID(), sourceId: cross.sourceId }
  const rejected = await api(rejectedTask)
  assert.equal(rejected.status, 'failed')
  assert.equal(children.has(rejected.targetSessionId), false, 'failed startup releases its reservation')
  assert.equal(failures, 1)
  services.subagents.startActivation = startChild
  const retried = await api(rejectedTask)
  assert.equal(retried.id, rejected.id)
  assert.equal(retried.targetSessionId, rejected.targetSessionId)
  assert.equal(retried.status, 'queued')
  assert.equal(children.has(retried.targetSessionId), true)
  const opens = []
  managed.openPrimary = async id => {
    opens.push(id)
    if (opens.length === 1) throw new Error('workspace unavailable')
    agents[agents.indexOf(c)] = { ...c, sessionId: 'new-primary', phase: 'ready' }
    workspace.sessionIds.push('new-primary')
  }
  c.enabled = false
  assert.equal((await send(c, b)).code, 'DELEGATION_NOT_READY')
  assert.deepEqual(opens, [])
  c.enabled = true
  assert.equal((await send(c, b)).code, 'DELEGATION_NOT_READY')
  assert.equal((await send(c, b)).sourceSessionId, 'new-primary')
  assert.equal(sends.at(-1).parent.session.id, 'new-primary')
  assert.equal((await send(c, b)).status, 'queued')
  assert.deepEqual(opens, [c.id, c.id])
  agents[agents.findIndex(item => item.id === c.id)] = c
  c.archived = true
  services.workspaceRegistry.archivedSessionIds.push('target')
  assert.deepEqual((await targets('aux')).targets.map(t => t.id), [b.id])
})

const day = 24 * 60 * 60 * 1000

function retentionHost(records, events = []) {
  let sends = 0
  const services = {
    sessions: { get: () => ({ snapshotEvents: () => events }), flush: async () => true },
    sessionController: { async prompt() { sends++; throw new Error('unavailable') } },
  }
  const ctx = {
    get: name => services[name], logger: { warn() {} },
    storageDomain: { open: spec => ({ close() {}, table(name) {
      const table = name === 'requests' ? records : new Map()
      return { get: id => table.get(id), entries: () => table.entries(), delete: id => table.delete(id),
        put: (id, value) => table.set(id, spec.tables[name].valueSchema.parse(value)) }
    } }) },
  }
  const managed = { get: id => ({ id, name: id, enabled: true, phase: 'ready', sessionId: id }), bySession: () => undefined }
  return { ctx, managed, sends: () => sends }
}

const retentionSource = crypto.randomUUID()
const retentionTarget = crypto.randomUUID()

function delegationRecord(id, fields) {
  const sourceId = retentionSource
  const targetId = retentionTarget
  return [id, { id, replyId: 'reply-' + id, sourceId, targetId, sourceName: 'source', targetName: 'target',
    sourceSessionId: sourceId, targetSessionId: targetId, task: 'demo', ...fields }]
}

test('startup drops settled delegations past 90 days but keeps lineage and unfinished returns', async t => {
  const now = 200 * day
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now })
  const old = now - 91 * day
  const records = new Map([
    delegationRecord('expired', { createdAt: old, status: 'completed', returnStatus: 'delivered' }),
    delegationRecord('expired-failed', { createdAt: old, status: 'failed', returnStatus: 'unavailable' }),
    delegationRecord('boundary', { createdAt: now - 90 * day, status: 'completed', returnStatus: 'delivered' }),
    delegationRecord('recent', { createdAt: now - day, status: 'completed', returnStatus: 'delivered' }),
    delegationRecord('return-pending', { createdAt: old, status: 'completed', returnStatus: 'pending' }),
    delegationRecord('return-sending', { createdAt: old, status: 'completed', returnStatus: 'sending' }),
    delegationRecord('active', { createdAt: old, status: 'running', messageId: 'running-message' }),
    delegationRecord('native-older', { createdAt: old - day, status: 'completed', native: true, targetSessionId: 'child-a' }),
    delegationRecord('native-newest', { createdAt: old, status: 'completed', native: true, targetSessionId: 'child-a' }),
    delegationRecord('native-other', { createdAt: old - 2 * day, status: 'failed', native: true, targetSessionId: 'child-b' }),
  ])
  const { ctx, managed } = retentionHost(records)
  managed.isDelegatedChild = id => ['child-a', 'child-b'].includes(id)
  const plugin = await openAgentDelegation(ctx, managed)
  t.after(() => plugin.close())
  assert.deepEqual([...records.keys()].sort(), [
    'active', 'boundary', 'native-newest', 'native-other', 'recent', 'return-pending', 'return-sending',
  ])
})

test('records unverifiable for more than seven days stop reconciling and settle', async t => {
  const now = 30 * day
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now })
  const stale = now - 8 * day
  const records = new Map([
    delegationRecord('stale-status', { createdAt: stale, status: 'unknown', checks: 7, nextCheckAt: now, uncertainSince: stale }),
    delegationRecord('stale-native', { createdAt: stale, status: 'unknown', native: true, targetSessionId: 'child',
      checks: 7, nextCheckAt: now, uncertainSince: stale }),
    delegationRecord('stale-return', { createdAt: stale, status: 'completed', returnStatus: 'unknown',
      checks: 7, nextCheckAt: now, uncertainSince: stale }),
    delegationRecord('young', { createdAt: stale, status: 'unknown', checks: 7, nextCheckAt: now, uncertainSince: now - 6 * day }),
    delegationRecord('legacy', { createdAt: stale, status: 'unknown', checks: 7, nextCheckAt: now }),
    delegationRecord('fast-budget', { createdAt: stale, status: 'unknown', checks: 2, nextCheckAt: now }),
  ])
  const { ctx, managed, sends } = retentionHost(records)
  const released = []
  managed.releaseDelegatedChild = async (targetId, childId) => { released.push(childId) }
  const plugin = await openAgentDelegation(ctx, managed, () => true)
  t.after(() => plugin.close())
  plugin.start()
  t.mock.timers.tick(1000)
  for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve))

  const status = records.get('stale-status')
  assert.equal(status.status, 'failed')
  assert.equal(status.endReason, 'unverified')
  assert.equal(status.checks, undefined)
  assert.equal(status.nextCheckAt, undefined)
  assert.equal(status.returnStatus, 'unavailable', 'the failure receipt is attempted once, not left unknown')

  const native = records.get('stale-native')
  assert.equal(native.status, 'failed')
  assert.equal(native.endReason, 'unverified')
  assert.equal(native.returnStatus, undefined, 'native results return through the subagent runtime')
  assert.ok(released.includes('child'), 'settling an unverified native record releases its child binding')

  const returned = records.get('stale-return')
  assert.equal(returned.status, 'completed')
  assert.equal(returned.returnStatus, 'unavailable')
  assert.equal(returned.checks, undefined)

  const young = records.get('young')
  assert.equal(young.status, 'unknown', 'an old request unverifiable for under seven days keeps reconciling')
  assert.equal(young.checks, 8)
  assert.ok(young.nextCheckAt > now)

  const legacy = records.get('legacy')
  assert.equal(legacy.status, 'unknown', 'a legacy record without uncertainSince starts its clock now')
  assert.equal(legacy.uncertainSince, now + 1000)

  const fast = records.get('fast-budget')
  assert.equal(fast.status, 'unknown', 'an old record still uses its fast retry budget first')
  assert.equal(fast.checks, 3)
  assert.equal(sends(), 0, 'settling an unverified record never resends the task')
})

test('retention counts from the last update, so a long request finished recently is kept', async t => {
  const now = 200 * day
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now })
  const records = new Map([
    delegationRecord('finished-today', { createdAt: now - 91 * day, updatedAt: now - 1000, status: 'completed', returnStatus: 'delivered' }),
    delegationRecord('finished-long-ago', { createdAt: now - 120 * day, updatedAt: now - 91 * day, status: 'completed', returnStatus: 'delivered' }),
  ])
  const { ctx, managed } = retentionHost(records)
  const plugin = await openAgentDelegation(ctx, managed)
  t.after(() => plugin.close())
  assert.deepEqual([...records.keys()], ['finished-today'])
})

test('retention drops unique expired native requests without surviving child bindings', async t => {
  const old = Date.now() - 91 * day
  const records = new Map(Array.from({ length: 100 }, (_, i) => delegationRecord('request-' + i, {
    createdAt: old, status: 'completed', native: true, targetSessionId: 'child-' + i,
  })))
  const { ctx, managed } = retentionHost(records)
  const bindings = new Set(['child-0', 'child-1'])
  managed.isDelegatedChild = id => bindings.has(id)
  managed.releaseDelegatedChild = async (_, id) => {
    if (id === 'child-1') bindings.delete(id)
  }
  const plugin = await openAgentDelegation(ctx, managed)
  t.after(() => plugin.close())
  assert.deepEqual([...records.keys()], ['request-0'])
})
