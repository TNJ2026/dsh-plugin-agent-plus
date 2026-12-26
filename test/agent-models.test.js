import assert from 'node:assert/strict'
import test from 'node:test'
import { agentModels, agentProvider } from '../lib/agent-models.js'
import { openManagedAgents } from '../lib/managed-agents.js'

async function setup(t) {
  const item = { id: 'writer', name: 'Writer', workspaceId: 'home', enabled: true,
    model: { provider: 'native', model: 'pro', reasoningEffort: 'high' }, deny: ['write', 'skill:private', 'mcp:demo'] }
  const rows = new Map([[item.id, item], ['disabled', { ...item, id: 'disabled', enabled: false }],
    ['missing', { ...item, id: 'missing', model: { provider: 'offline', model: 'x' } }],
    ['loop', { ...item, id: 'loop', model: { provider: agentProvider, model: item.id } }]])
  const calls = [], guards = []
  let adapter
  const llm = {
    registerAdapter(providers, value) {
      assert.deepEqual(providers, [agentProvider])
      adapter = value
      return () => {}
    },
    async resolveModelInfo(provider) {
      if (provider !== 'native') throw new Error('offline')
      return { context: { contextWindow: 32768 } }
    },
    async prepareCall(config) {
      return { config, async *stream(options) {
        calls.push(options)
        yield { type: 'text-delta', index: 0, text: 'reply' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
    },
  }
  const workspace = { id: 'current', path: '/current', sessionIds: ['chat'] }
  const services = { llm, workspaceRegistry: { list: () => [workspace], get: id => id === workspace.id ? workspace : undefined },
    sessionController: { create() { assert.fail('must not create a second session') } },
    agentDefaultModel: { currentSelection: () => ({ provider: 'native', model: 'fallback' }) } }
  const ctx = {
    get: key => services[key],
    inject: (_, register) => register({ llm }),
    storageDomain: { open: () => ({ table: () => ({ get: id => rows.get(id), entries: () => rows.entries(), put: (id, row) => rows.set(id, row) }), close() {} }) },
  }
  const managed = await openManagedAgents(ctx)
  t.after(() => managed.close())
  const bridge = agentModels(ctx, managed)
  const source = { session: { id: 'chat', header: { cwd: workspace.path } },
    ctx: { effect: register => register(), tools: { guard: guard => guards.push(guard) } } }
  const signal = AbortSignal.timeout(3000)
  const messages = [
    { role: 'system', content: [{ type: 'text', text: '<!-- dsh-personal-context:soul-start -->private soul<!-- dsh-personal-context:soul-end -->host<!-- dsh-personal-context:start -->private<!-- dsh-personal-context:end -->' }] },
    { role: 'user', id: 'old', content: [{ type: 'text', text: 'history' }] },
    { role: 'user', id: 'new', content: [{ type: 'text', text: '  raw\n prompt  ' }] },
  ]
  const capture = () => bridge.capture(signal, source, item.id, 'current role')
  async function run(options = {}) {
    const call = await adapter.prepareCall(agentProvider, item.id, signal)
    return Array.fromAsync(call.stream({ signal, provider: agentProvider, model: item.id, sessionId: 'chat',
      messages, tools: ['read', 'write', 'mcp__demo__f', 'session_search'].map(name => ({ name })), ...options }))
  }
  return { adapter, run, source, calls, capture, managed, item, rows, guards, messages, signal, services, workspace, bridge }
}

test('agent selection dispatches on the original session without writing identity into its history', async t => {
  const h = await setup(t)
  const models = await h.adapter.listModels()
  assert.deepEqual(models.map(m => m.name), ['Writer'])
  assert.equal(models[0].context.contextWindow, 32768)
  const before = structuredClone(h.messages)
  h.capture()
  const chunks = await h.run()
  assert.equal(chunks[0].text, 'reply')
  const [request] = h.calls
  assert.equal(request.sessionId, 'chat')
  assert.equal(request.signal, h.signal)
  assert.equal(request.provider, 'native')
  assert.equal(request.model, 'pro')
  assert.equal(request.reasoningEffort, 'high')
  assert.deepEqual(request.messages.slice(1), before.slice(1))
  assert.deepEqual(request.messages[0].content.map(c => c.text), ['host', 'current role'])
  assert.deepEqual(h.messages, before)
  assert.deepEqual(request.tools.map(t => t.name), ['read'])
  assert.equal(h.managed.bySession('chat'), undefined)
  assert.equal(h.managed.effective('chat').id, h.item.id)
  assert.equal(h.item.auxiliary, undefined)
})

test('guards apply through tool steps and release when the turn ends', async t => {
  const h = await setup(t)
  h.capture()
  await h.run()
  h.capture()
  await h.run({ messages: [{ role: 'tool', toolCallId: 'call', content: [] }] })
  assert.equal(h.guards.length, 1)
  const guard = h.guards[0]
  assert.ok(guard({ name: 'write' }))
  assert.ok(guard({ name: 'skill', arguments: { name: 'private' } }))
  assert.ok(guard({ name: 'mcp__demo__run' }))
  assert.equal(guard({ name: 'read' }), undefined)
  h.managed.endStep(h.source.session)
  assert.equal(guard({ name: 'write' }), undefined)
  assert.equal(h.managed.effective('chat'), undefined)
})

test('ordinary chat resolves the workspace environment and rejects directory changes', async t => {
  const h = await setup(t)
  delete h.workspace.path
  h.workspace.defaultEnvironmentId = 'local'
  h.services.workspaceRegistry.environments = {
    mainDirectory: id => id === 'local' ? '/current' : undefined,
  }
  h.capture()
  await h.run()
  h.workspace.defaultEnvironmentId = 'missing'
  await assert.rejects(h.run(), /配置已变化/)
  assert.equal(h.calls.length, 1)
})

test('direct binding rejects background, recursive, unowned, changed and disabled routes', async t => {
  const h = await setup(t)
  await assert.rejects(h.run(), /普通对话/)
  await assert.rejects(h.adapter.prepareCall(agentProvider, 'loop'), /停用|模型/)
  h.source.session.header.origin = 'subagent'
  assert.throws(h.capture, /普通工作区/)
  delete h.source.session.header.origin
  h.capture()
  await assert.rejects(h.run({ purpose: 'summary' }), /普通对话/)
  await assert.rejects(h.run({ sessionId: 'other' }), /普通对话/)
  h.item.model = null
  await assert.rejects(h.run(), /配置已变化/)
  h.capture()
  await h.run()
  assert.equal(h.calls[0].model, 'fallback')
  h.item.enabled = false
  await assert.rejects(h.run(), /停用/)
  assert.ok(h.guards[0]({ name: 'read' }))
  assert.equal(h.calls.length, 1)
})


test('native children use the selected model without becoming managed conversations', async t => {
  const h = await setup(t)
  h.capture()
  const sessions = new Map([['chat', h.source.session]])
  h.services.sessions = sessions
  const child = { session: { id: 'worker', header: { origin: 'subagent', parentSession: 'chat', cwd: '/current' } }, ctx: h.source.ctx }
  sessions.set('worker', child.session)
  await h.managed.activated(child)
  const guard = h.guards.at(-1)
  const owner = h.managed.childOwner(child.session)
  assert.equal(owner.id, h.item.id)
  assert.equal(h.managed.effective('worker'), undefined)
  assert.equal(h.managed.bySession('worker'), undefined)
  assert.equal(h.managed.validReady(child.session, owner), true)
  for (const name of ['memory', 'memory_search', 'agent_session_search', 'agent_delegate', 'agent_delegation_targets', 'agent_delegation_status', 'write', 'mcp__demo__f']) {
    assert.ok(guard({ name }))
    assert.ok(h.managed.toolDenied(owner, name))
  }
  assert.ok(guard({ name: 'skill', arguments: { name: 'private' } }))
  assert.equal(guard({ name: 'read' }), undefined)
  assert.throws(() => h.bridge.capture(h.signal, child, 'disabled', ''), /停用/)
  h.bridge.capture(h.signal, child, h.item.id, 'child role')
  await h.run({ sessionId: 'worker' })
  assert.equal(h.calls[0].sessionId, 'worker')
  assert.deepEqual(h.calls[0].tools.map(tool => tool.name), ['read'])
  const nested = { session: { id: 'nested', header: { ...child.session.header, parentSession: 'worker' } }, ctx: h.source.ctx }
  await h.managed.activated(nested)
  assert.equal(h.managed.childOwner(nested.session).id, h.item.id)
  h.services.workspaceRegistry.archivedSessionIds = ['worker']
  assert.equal(h.managed.childOwner(nested.session), undefined)
  h.services.workspaceRegistry.archivedSessionIds = []
  h.item.enabled = false
  assert.ok(guard({ name: 'read' }))
  await assert.rejects(h.run({ sessionId: 'worker' }), /停用/)
  h.item.enabled = true
  h.managed.endStep(h.source.session)
  assert.equal(h.managed.childOwner(child.session), undefined)
})

test('fixed child ownership fails closed on missing, cyclic or cross-workspace ancestry', async t => {
  const h = await setup(t)
  Object.assign(h.item, { sessionId: 'chat', workspaceId: 'current', phase: 'ready' })
  h.services.sessions = new Map([['chat', h.source.session]])
  h.services.sessionQuery = { inspectSession: () => undefined }
  const child = async (id, parentSession, cwd = '/current') => {
    const session = { id, header: { origin: 'subagent', parentSession, cwd } }
    h.services.sessions.set(id, session)
    await h.managed.activated({ session, ctx: h.source.ctx })
    return session
  }
  const valid = await child('valid', 'chat')
  assert.equal(h.managed.childOwner(valid).id, h.item.id)
  assert.equal(h.managed.childOwner(await child('cycle', 'cycle')), undefined)
  assert.equal(h.managed.childOwner(await child('other', 'chat', '/other')), undefined)
  assert.equal(h.managed.childOwner(await child('missing-child', 'missing')), undefined)
  h.workspace.sessionIds = []
  assert.equal(h.managed.childOwner(valid), undefined)
})

test('explicit delegation binds a native child to the target identity with live permissions', async t => {
  const h = await setup(t)
  const parentIdentity = { ...h.item, id: 'parent', deny: ['read'], model: { provider: 'native', model: 'parent-model' } }
  h.rows.set(parentIdentity.id, parentIdentity)
  h.bridge.capture(h.signal, h.source, parentIdentity.id, 'parent role')
  await h.managed.reserveDelegatedChild(h.item.id, 'delegated', h.source)
  const child = { session: { id: 'delegated', header: { origin: 'subagent', parentSession: 'chat', cwd: '/current' } }, ctx: h.source.ctx }
  h.services.sessions = new Map([['chat', h.source.session], ['delegated', child.session]])
  await h.managed.activated(child)
  const owner = h.managed.childOwner(child.session)
  assert.equal(owner.id, h.item.id)
  assert.equal(owner.delegated, true)
  assert.equal(h.managed.effective('delegated').id, h.item.id)
  assert.equal(h.managed.bySession('delegated'), undefined)
  assert.equal(h.managed.validReady(child.session, owner), true)
  const guard = h.guards.at(-1)
  assert.equal(guard({ name: 'read' }), undefined)
  assert.equal(guard({ name: 'memory_search' }), undefined)
  assert.equal(guard({ name: 'agent_delegate' }), undefined)
  assert.ok(guard({ name: 'write' }))
  assert.ok(guard({ name: 'mcp__demo__f' }))
  assert.throws(() => h.bridge.capture(h.signal, child, parentIdentity.id, 'parent role'), /普通工作区/)
  h.bridge.capture(h.signal, child, h.item.id, 'target role and memory')
  await h.run({ sessionId: child.session.id })
  assert.equal(h.calls[0].model, 'pro')
  assert.equal(h.calls[0].reasoningEffort, 'high')
  assert.deepEqual(h.calls[0].messages[0].content.map(c => c.text), ['host', 'target role and memory'])
  assert.deepEqual(h.calls[0].tools.map(tool => tool.name), ['read'])
  const saved = h.rows.get(h.item.id)
  h.rows.set(h.item.id, { ...saved, deny: [...saved.deny, 'read'] })
  assert.ok(guard({ name: 'read' }))
  h.rows.set(h.item.id, { ...saved, enabled: false })
  assert.ok(guard({ name: 'memory_search' }))
  assert.equal(h.managed.childOwner(child.session), undefined)
  await assert.rejects(h.run({ sessionId: child.session.id }), /配置已变化|已停用/)
})
