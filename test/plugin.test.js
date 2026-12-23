import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { memoryStorage } from './kanban/harness.js'
import { featureSettings, scheduleImEnabled } from '../lib/feature-settings.js'
import { apply } from '../lib/index.js'
import { missingManagedInput } from '../lib/managed-agents.js'
import { SOUL_START, SOUL_END, promptSection } from '../lib/prompt-cache/section.js'

const personalPreset = 'dsh-personal-chat'
const marker = '<!-- dsh-personal-context:start -->'
const legacy = `${marker}\n\n## Memory\n\n旧的个人上下文\n\n<!-- dsh-personal-context:end -->`
const enter = { kind: 'enter', startsRequestSeries: false }

function session(id, preset, system = '', cwd) {
  return {
    id, preset, header: { cwd },
    requestHeader: () => system ? {} : undefined,
    deriveMessages: () => system ? [{ role: 'system', content: [{ type: 'text', text: system }] }] : [],
  }
}

async function mount(t, sessions = [], services = {}, savedSettings) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-plugin-test-'))
  if (savedSettings) {
    mkdirSync(join(dir, 'personal-context'))
    writeFileSync(join(dir, 'personal-context', 'agent-plus.json'), JSON.stringify(savedSettings))
  }
  const skills = new Map()
  const routes = new Map()
  const tools = new Map()
  const events = new Map()
  const cleanup = []
  const sections = new Map()
  let runtime, recallContext, completionContext
  t.after(async () => {
    for (const dispose of cleanup.reverse()) await dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  const ctx = {
    profileContext: { dir },
    get: name => name === 'agentPresets' ? { presetForSession: current => current.preset, ...services.agentPresets } : services[name],
    inject(dependencies, use) {
      if (dependencies.length === 1 && dependencies[0] === 'llm' && services.llm?.registerAdapter) cleanup.push(use({ llm: services.llm }))
      if (dependencies[0] === 'skills') {
        use({
          effect: register => cleanup.push(register()),
          skills: { register(skill) {
            skills.set(skill.name, skill)
            return () => skills.delete(skill.name)
          } },
        })
      }
      if (dependencies.includes('connection') || dependencies[0] === 'tools') use(this)
    },
    async effect(register) {
      const result = register()
      if (typeof result === 'function') cleanup.push(result)
      else for await (const dispose of result) cleanup.push(dispose)
    },
    provide: (name, value) => {
      services[name] = value
      return () => delete services[name]
    },
    connection: { fetch: { register: route => routes.set(route.path, route.fetch) } },
    tools: { register: (tool, options) => {
      tools.set(tool.name, { ...tool, when: options?.when })
      return () => tools.delete(tool.name)
    } },
    systemPrompt: { context: definition => {
      if (definition.name === 'agent-plus-recalled-memory') recallContext = definition
      else if (definition.name === 'agent-plus-user-delegation-completion') completionContext = definition
      else runtime = definition
      if (services.realHost) cleanup.push(services.realHost.systemPrompt.context(definition))
    }, section: definition => {
      sections.set(definition.name, definition)
      if (services.realHost) cleanup.push(services.realHost.systemPrompt.section(definition))
    } },
    on: (event, listener) => {
      const previous = events.get(event)
      events.set(event, ['agent/created', 'session/event'].includes(event) && previous ? async (...args) => {
        await previous(...args)
        await listener(...args)
      } : listener)
      if (services.realHost && ['agent/pre-step', 'agent/request'].includes(event)) cleanup.push(services.realHost.on(event, listener))
      return () => events.delete(event)
    },
    logger: { warn: (_message, error) => assert.fail(error) },
    sessionQuery: { async inspectSession(id, inspect) {
      const current = sessions.find(candidate => candidate.id === id)
      if (!current) throw Object.assign(new Error('Missing session'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
      return inspect(current)
    } },
    storageDomain: { async open({ name, tables }) {
      if (name === 'dsh_plugin_kanban') return memoryStorage().open({ tables })
      const records = new Map()
      if (tables.catalog && services.catalogs?.[name]) {
        records.set('available', tables.catalog.valueSchema.parse(services.catalogs[name]))
      }
      if (tables.agents) {
        for (const agent of services.legacyAgents ?? []) {
          const row = tables.agents.valueSchema.parse(agent)
          records.set(row.id, row)
        }
      }
      if (name === 'dsh_personal_context') {
        for (const [id, snapshot] of Object.entries(services.personalSnapshots ?? {})) {
          records.set(id, tables.snapshots.valueSchema.parse(snapshot))
        }
      }
      return { close: async () => {}, table: name => ({
        get: id => records.get(id), entries: () => records.entries(),
        put: async (id, value) => records.set(id, tables[name].valueSchema.parse(value)),
        delete: async id => records.delete(id),
      }) }
    } },
  }
  const config = Object.fromEntries(Object.entries({ memory: '初始记忆', soul: 'Soul 文本', user: 'User 文本' })
    .map(([field, value]) => [field, { get: () => value }]))
  await apply(ctx, config)
  async function runTool(current, name, args, callId) {
    return JSON.parse(await tools.get(name).execute(args,
      { agent: { session: current }, callId, signal: new AbortController().signal }))
  }
  const renderSections = (agent, signal, modelSelection) => [...sections.values()]
    .sort((a, b) => a.order - b.order)
    .map(definition => ({ name: definition.name, order: definition.order,
      text: definition.text({ agent, signal, modelSelection }) }))
  return {
    dir,
    toolAvailable: (name, agent) => tools.get(name)?.when?.({ agent }),
    hasRoute: path => routes.has('/api/dsh-personal-context/' + path),
    runtime,
    recallContext: (current, signal) => recallContext.text({ agent: { session: current }, signal }),
    completionContext: (current, signal) => completionContext.text({ agent: { session: current }, signal }),
    skills,
    promptSections: (current, signal = new AbortController().signal) => renderSections({ session: current }, signal, {}),
    prompt: (current, signal = new AbortController().signal) => renderSections({ session: current }, signal, {}).map(section => section.text).filter(Boolean).join('\n\n'),
    step: (current, signal, decision = enter, messages = []) => events.get('agent/pre-step')({ agent: { session: current }, signal, messages }, async () => decision),
    prepareRequest: (current, signal) => events.get('agent/request')({ agent: { session: current }, signal, turn: 2, step: 1 }, async () => ({})),
    async activate(agent) { await events.get('agent/created')({ agent }) },
    emitSession: (session, type) => events.get('session/event')(session, { type }),
    assemble(agent, signal) { return renderSections(agent, signal, agent.model.current()).map(section => section.text).filter(Boolean).join('\n\n') },
    managedStep(agent, signal, modelSelection, messages = []) {
      return events.get('agent/pre-step')({ agent, signal, modelSelection, messages }, async () => enter)
    },
    request(path, body, headers = { 'content-type': 'application/json' }) {
      const request = new Request('http://localhost/api/dsh-personal-context/' + path,
        body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body), headers })
      return routes.get(new URL(request.url).pathname)(request)
    },
    async propose(current, content) {
      return runTool(current, 'memory', { action: 'add', target: 'memory', content })
    },
    runTool,
  }
}

test('learn requires explicit user invocation and approval before writing', async t => {
  const { skills } = await mount(t)
  const skill = skills.get('learn')
  assert.deepEqual(skill.invocation, { modelInvocable: false, userInvocable: true })
  assert.match(skill.content, /Wait for a subsequent user message approving that specific path and content/)
  assert.match(skill.content, /\.dsh\/skills\/<name>\/SKILL\.md/)
})

test('Kanban skill follows the board switch and supports a protected chat workflow', async t => {
  const chat = session('planner', personalPreset)
  chat.snapshotEvents = () => [{ type: 'step/start', data: { turn: 1, step: 1 } }]
  const host = await mount(t, [chat], { sessions: new Map([[chat.id, chat]]) })
  const toggle = enabled => host.request('settings', { key: 'kanban', enabled })
  const call = (name, args) => host.runTool(chat, name, args, randomUUID())
  assert.equal(host.skills.has('kanban'), false)
  await toggle(true)
  const skill = host.skills.get('kanban')
  assert.deepEqual(skill.invocation, { modelInvocable: true, userInvocable: true })
  assert.equal(skill.path, join(skill.resourceBase.path, 'SKILL.md'))
  const { board } = await call('kanban_create_board', { name: 'Acceptance' })
  const boardId = board.id
  const { task } = await call('kanban_create', { boardId, title: 'Review', requireHumanReview: true })
  const { task: read } = await call('kanban_show', { boardId, id: task.id })
  assert.equal(read.requireHumanReview, true)
  const result = await call('kanban_request_review', { boardId, id: read.id, revision: read.revision, summary: 'Report' })
  assert.equal(result.task.status, 'review')
  await toggle(false)
  assert.equal(host.skills.has('kanban'), false)
  assert.ok(host.skills.has('learn'))
  assert.ok((await call('kanban_list', { boardId })).error)
  await toggle(true)
  assert.ok(host.skills.has('kanban'))
  assert.equal((await call('kanban_list', { boardId })).tasks[0].status, 'review')
})

test('personal context locks the prompt actually assembled and later sessions use changed files', async t => {
  const current = session('current', personalPreset)
  const { dir, prompt, step, request } = await mount(t, [current])
  const signal = new AbortController().signal
  assert.deepEqual(await (await request('session?id=current')).json(), { mode: 'waiting' })
  const initial = prompt(current, signal)
  assert.match(initial, /## Soul\n\nSoul 文本[\s\S]*## User\n\nUser 文本[\s\S]*## Memory\n\n初始记忆/)
  writeFileSync(join(dir, 'personal-context', 'MEMORY.md'), '后来修改')
  await step(current, signal, { kind: 'enter', startsRequestSeries: true })
  assert.equal(prompt(current), initial)
  assert.match(prompt(session('new', personalPreset)), /后来修改/)
  assert.deepEqual(await (await request('session?id=current')).json(), { mode: 'locked', injection: 'on',
    snapshot: { memory: '初始记忆', soul: 'Soul 文本', user: 'User 文本' } })
  assert.equal((await request('session')).status, 400)
  assert.equal((await request('session?id=missing')).status, 404)
})

test('ordinary Soul precedes the harness identity and shares the locked User and Memory snapshot', async t => {
  const current = session('soul-first', personalPreset)
  const host = await mount(t, [current])
  const signal = new AbortController().signal
  const sections = host.promptSections(current, signal)
  const soul = sections.find(section => section.name === 'personal-soul')
  const context = sections.find(section => section.name === 'personal-context')
  assert.ok(soul.order < -1000)
  assert.equal(soul.text, `${SOUL_START}\n\n## Soul\n\nSoul 文本\n\n${SOUL_END}`)
  assert.doesNotMatch(context.text, /## Soul|Soul 文本/)
  assert.match(context.text, /## User\n\nUser 文本[\s\S]*## Memory\n\n初始记忆/)
  writeFileSync(join(host.dir, 'personal-context', 'SOUL.md'), 'later soul')
  await host.step(current, signal)
  assert.match(host.prompt(current), /Soul 文本/)
  assert.match(host.prompt(session('new-soul', personalPreset)), /later soul/)
  assert.equal(host.prompt(session('standard-soul', 'standard')), '')
})

test('existing structured and legacy Soul snapshots request a host head rebuild only when needed', async t => {
  const locked = { enabled: true, soul: 'old soul', user: 'old user', memory: 'old memory' }
  const old = promptSection(locked)
  const current = session('structured-soul', personalPreset, `Base prompt\n${old}`)
  const historical = session('legacy-soul', personalPreset, `Base prompt\n${old}`)
  const host = await mount(t, [current, historical], { personalSnapshots: { [current.id]: locked } })
  for (const target of [current, historical]) {
    const writes = []
    target.surface = { systemNodes: [] }
    target.append = (...args) => writes.push(args)
    const signal = new AbortController().signal
    const sections = host.promptSections(target, signal)
    const soul = sections.find(section => section.name === 'personal-soul').text
    const context = sections.find(section => section.name === 'personal-context').text
    assert.match(soul, /old soul/)
    assert.doesNotMatch(context, /old soul/)
    assert.match(context, /old user[\s\S]*old memory/)
    assert.equal((await host.step(target, signal)).startsRequestSeries, true)
    assert.equal(writes.length, 0)
    await host.prepareRequest(target, signal)
    assert.equal(writes.length, 1)
    assert.deepEqual(writes[0][1].message.source, { kind: 'system-prompt' })
    assert.deepEqual(writes[0][1].message.content, [])
    await host.prepareRequest(target, signal)
    assert.equal(writes.length, 1)
    // DSH replaces the system head and clears previous admissions on rebuild.
    target.deriveMessages = () => [{ role: 'system', content: [soul, 'Base prompt', context].map(text => ({ type: 'text', text })) }]
    const next = new AbortController().signal
    host.prompt(target, next)
    assert.equal((await host.step(target, next)).startsRequestSeries, false)
    await host.prepareRequest(target, next)
    assert.equal(writes.length, 1)
    const saved = (await (await host.request('session?id=' + target.id)).json()).snapshot
    assert.deepEqual(saved, target === current ? { soul: locked.soul, user: locked.user, memory: locked.memory } : { legacyText: old })
    target.preset = 'standard'
    const switched = new AbortController().signal
    assert.equal(host.prompt(target, switched), '')
    assert.equal((await host.step(target, switched)).startsRequestSeries, true)
    await host.prepareRequest(target, switched)
    assert.equal(writes.length, 2)
  }
  const olderHost = session('older-host', personalPreset, `Base prompt\n${old}`)
  const olderSignal = new AbortController().signal
  olderHost.append = () => assert.fail('older DSH already replaces the prompt on a new series')
  assert.match(host.prompt(olderHost, olderSignal), /old soul/)
  assert.equal((await host.step(olderHost, olderSignal)).startsRequestSeries, true)
  await host.prepareRequest(olderHost, olderSignal)
})

const dshEngine = resolve(process.env.DSH_ROOT ?? '../deepseek-harness', 'packages/compaction/compaction-basic/lib/index.js')
test('real DSH loop rebuilds an old combined prompt with Soul first and preserves conversation history', {
  skip: !existsSync(dshEngine) ? 'requires built DSH_ROOT' : false,
  timeout: 6000,
}, async t => {
  const load = name => import(createRequire(dshEngine).resolve('@deepseek-ai/' + name))
  const { Context } = await load('cordis')
  const { mountAgentLoopTestDependencies } = await load('dsh-agent-loop-testkit')
  const { LlmAdapter, createUserMessage } = await load('dsh-llm')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const provider = 'fixture', model = 'local'
  const requests = []
  class Adapter extends LlmAdapter {
    async resolveModel() { return { provider, id: model, name: model, context: { contextWindow: 100000 } } }
    async *stream(options) {
      requests.push(options.messages)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'answer' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin((await load('dsh-agent-loop')).default, { agents: [] })
  ctx.llm.registerAdapter([provider], new Adapter())
  const locked = { enabled: true, soul: 'old soul', user: 'old user', memory: 'old memory' }
  const dispose = ctx.systemPrompt.section({ name: 'personal-context', order: 11000, text: promptSection(locked) })
  ctx.systemPrompt.section({ name: 'fixture-persona', order: 0, text: 'fixture persona' })
  const agent = await ctx.agentLoop.create('soul-migration', { provider, model })
  const followup = async text => {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
  }
  await followup('before migration')
  assert.equal(requests.length, 1)
  const oldHistory = requests[0].filter(message => message.role !== 'system')
  dispose()
  const host = await mount(t, [agent.session], { realHost: ctx, agentPresets: { presetForSession: () => personalPreset },
    personalSnapshots: { [agent.session.id]: locked } })
  await followup('after migration')
  assert.equal(requests.length, 2)
  const system = requests[1].filter(message => message.role === 'system')
  assert.equal(system.length, 1)
  assert.ok(system[0].content[0].text.startsWith(`${SOUL_START}\n\n## Soul\n\nold soul\n\n${SOUL_END}`))
  const combined = system[0].content.map(block => block.text).join('\n')
  assert.equal(combined.match(/old soul/g).length, 1)
  assert.match(combined, /old soul[\s\S]*fixture persona[\s\S]*old user[\s\S]*old memory/)
  assert.deepEqual(requests[1].filter(message => message.role !== 'system').slice(0, oldHistory.length), oldHistory)
  const resetCount = () => agent.session.snapshotEvents().filter(event => event.type === 'system/message' && event.data.message.source.reset).length
  const resets = resetCount()
  const hasSectionAdmissions = Array.isArray(agent.session.surface?.systemNodes)
  if (hasSectionAdmissions) assert.ok(resets > 0)
  await followup('still locked')
  assert.equal(requests.length, 3)
  assert.equal(resetCount(), resets)
  writeFileSync(join(host.dir, 'personal-context', 'SOUL.md'), 'updated soul')
  await followup('disk edit alone')
  assert.equal(requests[3].find(message => message.role === 'system').content[0].text, system[0].content[0].text)
  assert.equal(resetCount(), resets)
  assert.equal((await host.request('session?id=' + agent.session.id, { action: 'apply' })).status, 200)
  await followup('applied')
  const applied = requests[4].filter(message => message.role === 'system')
  assert.equal(applied.length, 1)
  assert.match(applied[0].content[0].text, /updated soul/)
  assert.doesNotMatch(JSON.stringify(applied), /old soul/)
  assert.equal(resetCount(), resets + Number(hasSectionAdmissions))
  writeFileSync(join(host.dir, 'personal-context', 'SOUL.md'), '')
  assert.equal((await host.request('session?id=' + agent.session.id, { action: 'apply' })).status, 200)
  await followup('cleared')
  const cleared = requests[5].filter(message => message.role === 'system')
  assert.equal(cleared.length, 1)
  assert.doesNotMatch(JSON.stringify(cleared), /soul-start|updated soul|old soul/)
  assert.equal(resetCount(), resets + 2 * Number(hasSectionAdmissions))
})

test('apply reads saved profile fields only for the selected idle personal session and refreshes its prompt', async t => {
  const current = session('current', personalPreset, legacy)
  const other = session('other', personalPreset, legacy)
  const sub = session('child', personalPreset, legacy)
  sub.header.origin = 'subagent'
  const agents = new Map([[current.id, { status: 'running' }]])
  const host = await mount(t, [current, other, sub, session('new', personalPreset), session('std', 'standard', legacy)], { agents })
  const applyLatest = id => host.request('session?id=' + id, { action: 'apply' })
  assert.equal((await (await host.request('session?id=current')).json()).snapshot.legacyText, legacy)
  for (const id of ['current', 'child', 'new', 'std']) assert.equal((await applyLatest(id)).status, 409)
  agents.get('current').status = 'idle'
  assert.equal((await host.request('session?id=current', { action: 'apply', memory: 'override' })).status, 400)
  const file = join(host.dir, 'personal-context', 'MEMORY.md')
  writeFileSync(file, '最新内容')
  const updated = await (await applyLatest('current')).json()
  assert.deepEqual(updated.snapshot, { memory: '最新内容', soul: 'Soul 文本', user: 'User 文本' })
  writeFileSync(file, '尚未应用')
  const signal = new AbortController().signal
  assert.match(host.prompt(current, signal), /最新内容/)
  assert.equal((await host.step(current, signal)).startsRequestSeries, true)
  assert.equal(host.prompt(other), legacy)
  assert.deepEqual(await (await host.request('session?id=current')).json(), updated)
})

test('legacy context is retained in personal chat and replaced for other presets', async t => {
  const oldPersonal = session('legacy-personal', personalPreset, `Base prompt\n${legacy}`)
  const oldStandard = session('legacy-standard', 'standard', `Base prompt\n${legacy}`)
  const cleanStandard = session('clean-standard', 'standard', 'Base prompt')
  const { prompt, step, request } = await mount(t, [oldPersonal, oldStandard, cleanStandard])
  const signal = new AbortController().signal
  assert.equal(prompt(oldPersonal, signal), legacy)
  assert.equal(await step(oldPersonal, signal), enter)
  assert.equal(prompt(oldStandard, signal), '')
  assert.deepEqual(await step(oldStandard, signal), { ...enter, startsRequestSeries: true })
  assert.equal(prompt(cleanStandard, signal), '')
  assert.equal(await step(cleanStandard, signal), enter)
  assert.deepEqual(await (await request('session?id=legacy-standard')).json(), { mode: 'waiting' })
})

test('files API reports reserved markers separately from a stale saved revision', async t => {
  const { request, dir } = await mount(t)
  const response = await request('files')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const { revisions } = await response.json()
  const change = { revision: revisions.memory, field: 'memory' }
  const reserved = await request('files', { ...change, value: '草稿\n  <!-- dsh-memory-record:abcd -->' })
  assert.equal(reserved.status, 400)
  assert.match((await reserved.json()).error, /保留标记.*请移除/)
  assert.equal((await request('files', { ...change, value: '可保存' }, {})).status, 415)
  writeFileSync(join(dir, 'personal-context', 'MEMORY.md'), '外部版本')
  const stale = await request('files', { ...change, value: '过期草稿' })
  assert.equal(stale.status, 409)
  assert.match((await stale.json()).error, /已在外部修改/)
  const latest = await (await request('files')).json()
  const saved = await request('files', { ...change, revision: latest.revisions.memory, value: '编辑后的内容' })
  assert.equal(saved.status, 200)
  assert.equal((await saved.json()).values.memory, '编辑后的内容')
})

test('approvals API lists, approves and rejects pending memory', async t => {
  const current = session('current', personalPreset)
  const { request, propose } = await mount(t, [current])
  const approve = await propose(current, '准备批准的记忆')
  const reject = await propose(current, '准备拒绝的记忆')
  const list = await (await request('approvals')).json()
  assert.deepEqual(new Set(list.items.map(item => item.id)), new Set([approve.approvalId, reject.approvalId]))
  assert.equal((await request('approvals', { id: 'invalid', decision: 'approve' })).status, 400)
  const accepted = await request('approvals', { id: approve.approvalId, decision: 'approve' })
  assert.equal(accepted.status, 200)
  assert.equal((await accepted.json()).outcome, 'approved')
  const rejected = await request('approvals', { id: reject.approvalId, decision: 'reject' })
  const rejectedBody = await rejected.json()
  assert.equal(rejectedBody.outcome, 'rejected')
  assert.deepEqual(rejectedBody.items, [])
  assert.equal(rejectedBody.review.proposals.rejected, 0)
  assert.equal((await request('approvals', { id: reject.approvalId, decision: 'reject' })).status, 404)
  const { values } = await (await request('files')).json()
  assert.match(values.memory, /准备批准的记忆/)
  assert.doesNotMatch(values.memory, /准备拒绝的记忆/)
})

test('approved workspace memories are recalled across sessions only in the same workspace', async t => {
  const { dir, prompt, request, runTool } = await mount(t)
  const workspace = join(dir, 'work-a')
  const other = join(dir, 'work-b')
  const alias = join(dir, 'alias-a')
  mkdirSync(workspace)
  mkdirSync(other)
  symlinkSync(workspace, alias, 'junction')
  const source = session('source', personalPreset, '', workspace)
  const reopened = session('new', personalPreset, '', alias)
  const unrelated = session('unrelated', personalPreset, '', other)
  const noWorkspace = session('no-workspace', personalPreset)
  const remember = { action: 'add', target: 'memory', on_demand: true, content: '甲项目只用青铜端口' }
  const recall = current => runTool(current, 'memory_search', { query: '青铜端口' })
  const pending = await runTool(source, 'memory', remember)
  assert.equal(pending.pending, true)
  assert.deepEqual(await recall(reopened), { results: [] })
  assert.equal((await (await request('approvals')).json()).items[0].workspace, realpathSync.native(workspace))
  assert.equal((await request('approvals', { id: pending.approvalId, decision: 'approve' })).status, 200)
  assert.doesNotMatch(prompt(reopened), /青铜端口/)
  const { results: [entry] } = await recall(reopened)
  assert.equal(entry.scope, 'workspace')
  assert.equal(entry.excerpt, remember.content)
  assert.deepEqual(await recall(unrelated), { results: [] })
  assert.deepEqual(await recall(noWorkspace), { results: [] })
  const remove = { target: 'memory', action: 'remove', scope: 'workspace', old_text: entry.id }
  assert.equal((await runTool(unrelated, 'memory', remove)).success, false)
  assert.equal((await runTool(noWorkspace, 'memory', remember)).success, false)
  const deletion = await runTool(reopened, 'memory', remove)
  assert.equal((await request('approvals', { id: deletion.approvalId, decision: 'approve' })).status, 200)
  assert.deepEqual(await recall(source), { results: [] })
})

test('every admitted personal input recalls matching on-demand memories without changing the system snapshot', async t => {
  const { dir, prompt, step, request, runTool, recallContext } = await mount(t)
  const current = session('recall-personal', personalPreset, '', dir)
  const other = session('recall-other', personalPreset, '', tmpdir())
  const currentSignal = new AbortController().signal
  const remember = async (content, scope, on_demand) => {
    const pending = await runTool(current, 'memory', { action: 'add', target: 'memory', content, scope, on_demand })
    assert.equal((await request('approvals', { id: pending.approvalId, decision: 'approve' })).status, 200)
  }
  await remember('用户只输入天王盖地虎时，' + '约定补充。'.repeat(100) + '直接回复宝塔镇河妖', 'profile', true)
  await remember('天王盖地虎是常驻条目', 'profile', false)
  await remember('青铜端口工作区约定', 'workspace', true)
  const message = (text, source = { kind: 'user' }) => ({ id: randomUUID(), role: 'user', source, content: [{ type: 'text', text }] })
  const run = async (target, input) => {
    const signal = new AbortController().signal
    const system = prompt(target, signal)
    const decision = await step(target, signal, { ...enter, messages: input }, input)
    return { system, decision, context: recallContext(target, signal) }
  }
  const first = await run(current, [message('天王盖地虎')])
  assert.doesNotMatch(first.system, /宝塔镇河妖/)
  assert.match(first.system, /天王盖地虎是常驻条目/)
  assert.equal(first.decision.messages.length, 1)
  assert.match(first.context, /宝塔镇河妖/)
  assert.doesNotMatch(first.context, /天王盖地虎是常驻条目/)
  const second = await run(current, [message('天王盖地虎'), message('青铜端口')])
  assert.equal(second.decision.messages.length, 2)
  assert.match(second.context, /宝塔镇河妖[\s\S]*青铜端口工作区约定/)
  assert.equal((await run(other, [message('青铜端口')])).context, '')
  assert.equal((await run(current, [message('完全无关的xylophone')])).context, '')
  assert.equal((await run(current, [message('天王盖地虎', { kind: 'runtime-context' })])).context, '')
  assert.equal((await run(current, [])).context, '')
  const rejected = await step(current, currentSignal, { kind: 'reject' }, [message('天王盖地虎')])
  assert.equal(rejected.kind, 'reject')
  const profile = await (await request('library', { action: 'list' })).json()
  const recalled = profile.records.find(record => record.content.includes('宝塔镇河妖'))
  assert.equal(recalled.recall.count, 2)
  await request('settings', { key: 'memorySearch', enabled: false })
  assert.equal((await run(current, [message('天王盖地虎')])).context, '')
})

test('new session snapshots bound manually edited profile memory without splitting Unicode', async t => {
  const { dir, prompt } = await mount(t)
  writeFileSync(join(dir, 'personal-context', 'MEMORY.md'), '🌱'.repeat(2200) + '超出上限')
  const text = prompt(session('new', personalPreset))
  assert.equal(Array.from(text.match(/🌱+/u)[0]).length, 2200)
  assert.doesNotMatch(text, /超出上限/)
})

test('skills API reports the disabled default and rejects malformed decisions', async t => {
  const { request } = await mount(t)
  const listed = await (await request('skills')).json()
  assert.deepEqual(listed.items, [])
  assert.equal(listed.review.enabled, false)
  assert.deepEqual(listed.review.budget, { used: 0, dailyRequestLimit: 4 })
  assert.equal((await request('skills', { id: 'not-a-hash', decision: 'approve' })).status, 400)
  assert.equal((await request('skills', { id: 'a'.repeat(64), decision: 'approve' }, { 'content-type': 'text/plain' })).status, 415)
  const missing = await request('skills', { id: 'a'.repeat(64), decision: 'reject' })
  assert.equal(missing.status, 404)
})

test('tool search API stores the switch for later personal chat Sessions and rejects malformed changes', async t => {
  const { request } = await mount(t)
  // The mocked host has no Agent-scope root selection.
  assert.deepEqual(await (await request('tool-search')).json(), { enabled: false, tools: ['mcp__*'], supported: false })
  assert.deepEqual(await (await request('tool-search', { enabled: true })).json(), { enabled: true, tools: ['mcp__*'], supported: false })
  assert.deepEqual(await (await request('tool-search')).json(), { enabled: true, tools: ['mcp__*'], supported: false })
  assert.equal((await request('tool-search', { enabled: 'yes' })).status, 400)
  assert.equal((await request('tool-search', { enabled: true }, { 'content-type': 'text/plain' })).status, 415)
})

test('session tool search overrides stay independent from the global settings endpoint', async t => {
  const { request } = await mount(t, [session('first', 'chat'), session('second', personalPreset), session('third', personalPreset)])
  const state = async id => (await request('tool-search?sessionId=' + id)).json()
  const save = async (sessionId, enabled) => (await request('tool-search', { sessionId, enabled })).json()
  assert.equal((await state('first')).override, null)
  assert.equal((await save('first', true)).enabled, true)
  assert.equal((await state('second')).enabled, false)
  await save('second', false)
  await request('settings', { key: 'toolSearchEnabled', enabled: true })
  assert.equal((await state('second')).enabled, false)
  assert.equal((await state('third')).enabled, true)
  assert.equal((await save('second', null)).enabled, true)
  assert.equal((await state('first')).override, true)
  assert.equal((await state('first')).followsGlobal, false)
  assert.equal((await save('first', null)).enabled, false)
  assert.equal((await state('third')).followsGlobal, true)
  assert.equal((await state('unknown')).enabled, false)
  assert.equal((await request('tool-search', { enabled: null })).status, 400)
  assert.equal((await request('tool-search', { sessionId: '../test', enabled: true })).status, 400)
  assert.equal((await request('tool-search?sessionId=')).status, 400)
})

test('tool loading catalog groups sources, protects internal tools and validates the whole batch', async t => {
  const tools = [
    { name: 'tool_search' }, { name: 'run_code' }, { name: 'read' }, { name: 'todo_write' },
    { name: 'mcp__db__get', description: 'Query\nprivate details' },
    { name: 'kanban_list' }, { name: 'custom', pluginName: 'Calendar' }, { name: 'other' },
  ]
  const host = await mount(t, [], { tools: { getAll: () => tools } })
  await host.request('settings', { key: 'kanban', enabled: true })
  const request = body => host.request('tool-search/tools', body)
  const catalog = async body => (await (await request(body)).json()).items
  const items = await catalog()
  assert.equal(items.filter(t => !t.name.startsWith('kanban_')).length, 3)
  assert.ok(items.some(t => t.name === 'kanban_create'))
  assert.deepEqual(items.find(t => t.name === 'mcp__db__get'), {
    name: 'mcp__db__get', group: 'MCP · db', description: 'Query', defaultDeferred: true, override: null,
  })
  assert.equal(items.find(t => t.name === 'custom').group, 'Calendar')
  assert.equal(items.find(t => t.name === 'kanban_list').group, 'Agent Plus · 看板')
  assert.equal(items.find(t => t.name === 'other').group, '其他工具')
  for (const name of ['missing', 'tool_search', 'run_code', 'read', 'todo_write']) {
    assert.equal((await request({ names: ['custom', name], deferred: true })).status, 409)
  }
  assert.deepEqual(await catalog(), items)
  assert.equal((await request({ names: [], deferred: false })).status, 400)
  assert.equal((await request({ names: ['custom'], deferred: 'yes' })).status, 400)
  const names = ['custom', 'kanban_list']
  const changed = await catalog({ names, deferred: true })
  assert.equal(changed.filter(t => t.override).length, 2)
  assert.deepEqual(await catalog({ names, deferred: null }), items)
})

test('ordinary and personal chat roots follow live overrides without changing tools mid-turn', async t => {
  const agents = new Map()
  const tools = [{ name: 'read_file' }, { name: 'mcp__test' }]
  const host = await mount(t, [], { agents: { get: id => agents.get(id), list: () => agents.values() }, tools: { getAll: () => [] } })
  async function chat(id, preset) {
    const current = session(id, preset)
    let root
    const agent = { session: current, ctx: { tools: {
      getAll: () => tools,
      setRoot(registry) {
        assert.equal(root, undefined)
        root = registry
        root.include({ getAll: () => tools, get: name => tools.find(tool => tool.name === name) })
      },
    } } }
    agents.set(id, agent)
    await host.activate(agent)
    return { current, names: () => root.getAll(agent).map(entry => entry.name) }
  }
  const a = await chat('ordinary', 'standard')
  const b = await chat('personal', personalPreset)
  const all = ['read_file', 'mcp__test']
  const deferred = ['read_file', 'tool_search']
  assert.deepEqual(a.names(), all)
  assert.deepEqual(b.names(), all)
  await host.emitSession(a.current, 'turn/start')
  await host.request('settings', { key: 'toolSearchEnabled', enabled: true })
  assert.deepEqual(a.names(), all)
  assert.deepEqual(b.names(), deferred)
  await host.emitSession(a.current, 'turn/end')
  assert.deepEqual(a.names(), all)
  a.current.preset = personalPreset
  assert.deepEqual(a.names(), deferred)
  a.current.preset = 'standard'
  assert.deepEqual(a.names(), all)
  await host.request('tool-search', { sessionId: 'ordinary', enabled: true })
  assert.deepEqual(a.names(), deferred)
  const response = await host.request('tool-search', { sessionId: 'personal', enabled: false })
  assert.equal((await response.json()).supported, true)
  assert.deepEqual(a.names(), deferred)
  assert.deepEqual(b.names(), all)
  await host.request('tool-search', { sessionId: 'personal', enabled: null })
  assert.deepEqual(b.names(), deferred)
  await host.emitSession(a.current, 'turn/start')
  await host.request('tool-search/tools', { names: ['mcp__test'], deferred: false })
  await host.request('tool-search/tools', { names: ['read_file'], deferred: true })
  assert.deepEqual(a.names(), deferred)
  assert.deepEqual(b.names(), ['mcp__test', 'tool_search'])
  await host.emitSession(a.current, 'turn/end')
  assert.deepEqual(a.names(), b.names())
  await host.request('tool-search/tools', { names: all, deferred: null })
  assert.deepEqual(b.names(), deferred)
})

test('ordinary DSH chat discovers and sends only to live writable Lark bindings', async t => {
  const chat = session('ordinary-lark', 'chat', '', '/project')
  const source = { kind: 'user' }
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'user/message', data: { source } },
    ...['runtime-context', 'skill-catalog', 'time-context'].map(kind => ({ type: 'user/message', data: { source: { kind } } })),
  ]
  chat.snapshotEvents = () => events
  const direct = 'lark:bot|private'
  const group = 'lark:bot|team'
  const bindings = [{ chat: direct, writable: true }, { chat: direct, writable: true },
    { chat: 'qq:bot|other', writable: true }, { chat: 'lark:bot|readonly', writable: false }]
  const rule = { bot: '*', writable: true }
  const calls = []
  const workspace = { path: '/project', sessionIds: [chat.id] }
  const agent = { session: chat }
  const im = {
    sessions: {},
    status: () => ({ bots: [{ id: 'lark:bot', platform: 'lark' }, { id: 'qq:bot', platform: 'qq' }], sessions: [{ bindings }] }),
    chat(key) {
      const [bot, id] = key.split('|')
      return { key, bot, source: 'source', ref: { id, type: key === group ? 'group' : 'direct' } }
    },
    sources: { get: () => rule },
    async send(destination, body, options) { calls.push({ destination, body, options }); return { status: 'confirmed' } },
  }
  const registry = { list: () => [workspace], archivedSessionIds: [] }
  const host = await mount(t, [chat], { im, sessions: new Map([[chat.id, chat]]), agents: new Map([[chat.id, agent]]), workspaceRegistry: registry })
  const available = () => host.toolAvailable('agent_im_send', agent)
  const list = () => host.runTool(chat, 'agent_im_targets', {})
  const send = (destination, current = chat) => host.runTool(current, 'agent_im_send', { destination, text: 'test' }, 'send')
  assert.ok(available())
  assert.ok(host.toolAvailable('agent_im_targets', agent))
  assert.deepEqual(await list(), { destinations: [direct], chatTypes: { [direct]: 'direct' } })
  assert.deepEqual(await send(), { status: 'sent', destination: direct })
  assert.equal(calls[0].body, 'test')
  assert.match(calls[0].options.operationId, /^agent-im-[a-f0-9]{64}$/)
  for (const target of ['qq:bot|other', 'lark:bot|readonly', 'lark:bot|unknown']) {
    assert.equal((await send(target)).status, 'failed')
  }
  bindings.push({ chat: group, writable: true })
  assert.equal((await list()).chatTypes[group], 'group')
  assert.equal((await send()).status, 'failed')
  bindings.splice(0, 2)
  assert.equal((await send(direct)).status, 'failed')
  assert.equal((await send()).status, 'failed', 'a sole group is never an implicit recipient')
  assert.equal(calls.length, 1)
  assert.deepEqual(await send(group), { status: 'sent', destination: group })
  rule.writable = false
  assert.equal(available(), false)
  assert.equal((await send(group)).status, 'failed')
  rule.writable = true
  for (const kind of ['schedule', 'im', 'agent-message', 'retry']) {
    source.kind = kind
    assert.equal((await send(group)).status, 'failed')
  }
  source.kind = 'user'
  source.rpcId = 'kanban-test'
  assert.equal((await send(group)).status, 'failed')
  delete source.rpcId
  assert.equal((await send(group, { ...chat })).status, 'failed')
  chat.header.origin = 'subagent'
  assert.equal(available(), false)
  assert.equal((await send(group)).status, 'failed')
  delete chat.header.origin
  im.sessions.of = () => ({ sessionId: chat.id })
  assert.equal(available(), false)
  delete im.sessions.of
  agent.model = { current: () => ({ provider: 'agent-plus-agents', model: 'missing' }) }
  assert.equal(available(), false)
  delete agent.model
  registry.archivedSessionIds.push(chat.id)
  assert.equal(available(), false)
  assert.equal((await send(group)).status, 'failed')
  assert.equal(calls.length, 2)
})

test('managed agents reuse their fixed sessions and keep approved memory and scheduled tasks scoped', async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'managed-agents-workspace-')))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const sessions = []
  const agents = new Map()
  const taskRows = []
  const workspace = { id: 'work', path: directory,
    async attachSession(id) { (this.sessionIds ??= []).push(id) } }
  const workspaces = [workspace]
  const services = {
    workspaceRegistry: { get: id => workspaces.find(item => item.id === id), list: () => workspaces },
    agents: { get: id => agents.get(id) },
    agentPresets: { list: async () => [{ id: 'dsh-personal-chat' }, { id: 'alternate-preset' }, { id: 'chat' }] },
    schedule: {
      catalog: async () => taskRows,
      view: async ({ id }) => taskRows.find(task => task.id === id),
      history: async ({ id }) => ({ records: taskRows.find(task => task.id === id)?.runs ?? [] }),
      async create(request) {
        const task = { ...request, id: randomUUID(), updatedAt: '2026-12-11T08:00:00Z' }
        taskRows.push(task)
        return task
      },
      async edit({ id, patch, expectedUpdatedAt }) {
        const task = taskRows.find(row => row.id === id)
        if (!task || task.updatedAt !== expectedUpdatedAt) return { id, code: 'schedule_conflict' }
        Object.assign(task, patch)
        return task
      },
    },
    llm: { isModelInCatalog: async () => true, resolveCallConfig: async () => ({}) },
  }
  let host
  let earlyRequest
  let creates = 0
  services.sessionController = {
    async resolveAgent(id) { return { agent: agents.get(id) } },
    async create({ sessionId, agentPreset, workspaceId }) {
      creates += 1
      const targetWorkspace = services.workspaceRegistry.get(workspaceId)
      const current = session(sessionId, agentPreset, '', targetWorkspace.path)
      const log = []
      current.seq = 0
      current.snapshotEvents = (offset = 0) => log.slice(offset)
      current.recordSystem = (text) => {
        log.push({ seq: current.seq++, type: 'system/message', data: {
          message: { content: [{ type: 'text', text }] },
        } })
      }
      current.recordUser = (text) => {
        log.push({ seq: current.seq++, type: 'user/message', data: {
          source: { kind: 'user' }, content: [{ type: 'text', text }],
        } })
      }
      const calls = []
      let selected = { provider: 'test', model: 'default' }
      const agent = { session: current, runMaintenance: fn => fn(), model: { current: () => selected, select: value => { selected = value } },
        inbox: { nextStep: [], nextTurn: [] }, ctx: { effect: register => register(), tools: {
          guard: fn => calls.push(fn), restrict: () => () => {},
        } }, calls }
      sessions.push(current)
      agents.set(sessionId, agent)
      await host.activate(agent)
      if (!earlyRequest) {
        const signal = new AbortController().signal
        assert.equal(host.assemble(agent, signal), '')
        earlyRequest = { signal, selection: selected }
      }
      if (creates > 1) await targetWorkspace.attachSession(sessionId)
      return { sessionId, agentPreset }
    },
  }
  const chat = { id: randomUUID(), name: 'Chat', workspaceId: workspace.id, role: 'Chat role',
    model: null, agentPreset: 'chat', version: 1, enabled: true, memoryGeneration: 0, refresh: 0, drafts: {} }
  const alt = { ...chat, id: randomUUID(), name: 'C', role: 'Alternate role', agentPreset: 'alternate-preset' }
  services.legacyAgents = [chat, alt]
  host = await mount(t, sessions, services)
  services.sessionQuery = { async inspectSession(sessionId, inspect) {
    const current = sessions.find(candidate => candidate.id === sessionId)
    if (!current) throw Object.assign(new Error('Missing session'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
    return inspect(current)
  } }
  const request = async change => {
    const response = await host.request('agents', change)
    const result = await response.json()
    assert.equal(response.status, 200, JSON.stringify(result))
    return result
  }
  const create = name => request({ action: 'create', name, role: name + '角色', model: null })
  const left = await create('A')
  const right = await create('B')
  await t.test('managed agent API defaults new, legacy and copied agents to full access and preserves explicit choices', async () => {
    assert.equal(left.nativeAccess, 'full')
    assert.equal((await request({ action: 'detail', id: chat.id })).nativeAccess, 'full')
    const editable = { name: 'Native policy', role: '', model: null }
    for (const nativeAccess of [null, true, 'danger-full-access']) {
      assert.equal((await host.request('agents', { action: 'create', ...editable, nativeAccess })).status, 400)
    }
    const full = await request({ action: 'create', ...editable, nativeAccess: 'full' })
    assert.equal(full.nativeAccess, 'full')
    const edit = { action: 'edit', ...editable, id: full.id, version: full.version, enabled: true }
    assert.equal((await host.request('agents', { ...edit, nativeAccess: 'always-proceed' })).status, 400)
    assert.equal((await request({ action: 'detail', id: full.id })).nativeAccess, 'full')
    assert.equal((await request({ action: 'copy', id: full.id, version: full.version })).nativeAccess, 'full')
    const saved = await request(edit)
    assert.equal(saved.nativeAccess, 'full', 'an older API client can edit other fields')
    const restricted = await request({ ...edit, version: saved.version, nativeAccess: 'restricted', deny: ['mcp:*'] })
    assert.equal(restricted.nativeAccess, 'restricted')
    assert.deepEqual(restricted.deny, ['mcp:*'])
    const retained = await request({ ...edit, version: restricted.version })
    assert.equal(retained.nativeAccess, 'restricted', 'an older API client preserves an explicit restriction')
    const { items } = await (await host.request('agents')).json()
    assert.equal(items.find(agent => agent.id === full.id).nativeAccess, 'restricted')
  })
  const open = item => request({ action: 'open', id: item.id })
  const [a, reopened] = await Promise.all([open(left), open(left)])
  assert.equal(a.sessionId, reopened.sessionId)
  const b = await open(right)
  assert.equal(creates, 2)
  assert.notEqual(a.sessionId, b.sessionId)
  await t.test('search readiness follows the active DSH provider and agent picker independently', async () => {
    services.web = { searchReady: async provider => provider === 'test' }
    const detail = await request({ action: 'detail', id: left.id })
    assert.equal(detail.primarySearch, true)
    assert.equal(detail.chatSearch, false)
    services.web.searchReady = async () => { throw new Error('unavailable') }
    assert.equal((await request({ action: 'detail', id: left.id })).chatSearch, undefined)
    delete services.web
  })
  const agentA = agents.get(a.sessionId)
  const agentB = agents.get(b.sessionId)
  await t.test('managed IM delivery authorizes only saved, currently writable targets and checks session ownership', async () => {
    const destination = 'lark:test|chat-a'
    const other = 'lark:test|chat-b'
    const source = { id: 'source', bot: 'lark:test', chats: ['chat-a', 'chat-b'], writable: true }
    const calls = []
    let receipt = 'confirmed'
    services.im = {
      chat: key => [destination, other].includes(key) ? { key, bot: 'lark:test', source: 'source', ref: { id: key.split('|')[1] } } : undefined,
      sources: { get: () => source },
      status: () => ({ sessions: [{ bindings: [{ chat: destination }] }] }),
      async send(target, body, options) { calls.push({ target, body, options }); return { status: receipt } },
    }
    const editable = { name: 'IM tester', role: '', model: { provider: 'test', model: 'default' } }
    assert.equal((await host.request('agents', { action: 'create', ...editable, imTargets: ['lark:test|unadmitted'] })).status, 400)
    const item = await request({ action: 'create', ...editable, imTargets: [destination] })
    assert.deepEqual(item.imTargets, [destination])
    const { sessionId } = await open(item)
    const current = agents.get(sessionId).session
    const original = current.snapshotEvents
    current.snapshotEvents = (...args) => [...original(...args), { type: 'step/start', data: { turn: 1, step: 1 } }]
    const detail = await request({ action: 'detail', id: item.id })
    assert.deepEqual(detail.availableImTargets, [destination])
    assert.equal(detail.imAvailable, true)
    assert.deepEqual(await host.runTool(current, 'agent_im_targets', {}), { destinations: [destination] })
    const send = (session, args, callId = 'call') => host.runTool(session, 'agent_im_send', args, callId)
    assert.equal((await send(agentB.session, { destination, text: 'test' })).status, 'failed')
    assert.equal((await send(session('ordinary-im', personalPreset, '', directory), { destination, text: 'test' })).status, 'failed')
    assert.equal((await send(current, { destination: other, text: 'test' })).status, 'failed')
    assert.equal(calls.length, 0)
    assert.deepEqual(await send(current, { text: 'test' }), { status: 'sent', destination })
    assert.equal(calls[0].target, destination)
    assert.match(calls[0].options.operationId, /^agent-im-[a-f0-9]{64}$/)
    receipt = 'uncertain'
    assert.equal((await send(current, { text: 'uncertain' }, 'second')).status, 'unknown')
    const auxiliary = await request({ action: 'newAuxiliary', id: item.id, requestId: randomUUID(), workspaceId: workspace.id })
    const taskSession = agents.get(auxiliary.sessionId).session
    taskSession.snapshotEvents = () => [{ type: 'step/start', data: { turn: 1, step: 1 } }]
    receipt = 'confirmed'
    assert.equal((await send(taskSession, { text: 'task message' })).status, 'sent')
    const directId = randomUUID()
    await services.sessionController.create({ sessionId: directId, agentPreset: personalPreset, workspaceId: workspace.id })
    const directAgent = agents.get(directId)
    directAgent.session.snapshotEvents = () => [{ type: 'step/start', data: { turn: 1, step: 1 } }]
    const alias = { provider: 'agent-plus-agents', model: item.id }
    directAgent.model.select(alias)
    assert.equal((await host.managedStep(directAgent, new AbortController().signal, alias)).kind, 'enter')
    assert.equal((await send(directAgent.session, { text: 'direct message' })).status, 'sent')
    directAgent.model.select(editable.model)
    await host.managedStep(directAgent, new AbortController().signal, editable.model)
    assert.equal((await send(directAgent.session, { text: 'unselected' })).status, 'failed')
    const copy = await request({ action: 'copy', id: item.id, version: item.version })
    assert.deepEqual(copy.imTargets, [])
    source.writable = false
    assert.deepEqual(await host.runTool(current, 'agent_im_targets', {}), { destinations: [] })
    assert.equal((await send(current, { text: 'revoked' })).status, 'failed')
    source.writable = true
    const edit = { action: 'edit', ...editable, id: item.id, version: item.version, enabled: true }
    const multiple = await request({ ...edit, imTargets: [destination, other] })
    assert.equal((await send(current, { text: 'ambiguous' })).status, 'failed')
    assert.equal((await send(current, { destination: other, text: 'explicit' }, 'explicit')).status, 'sent')
    const disabled = await request({ ...edit, version: multiple.version, enabled: false })
    assert.equal((await send(current, { destination, text: 'disabled' })).status, 'failed')
    const denied = await request({ ...edit, version: disabled.version, deny: ['agent_im_send'] })
    assert.deepEqual(denied.imTargets, [destination, other], 'legacy edits preserve the authorization')
    assert.equal((await send(current, { destination, text: 'denied' })).status, 'failed')
    const revoked = await request({ ...edit, version: denied.version, deny: [], imTargets: [] })
    assert.deepEqual(revoked.imTargets, [])
    assert.equal((await send(current, { destination, text: 'removed' })).status, 'failed')
    assert.equal(calls.length, 5)
    delete services.im
  })
  assert.equal((await host.managedStep(agentA, earlyRequest.signal, earlyRequest.selection, [
    { id: 'early', content: [{ type: 'text', text: '尚未发送' }], source: { kind: 'user' } },
  ])).kind, 'reject')
  assert.equal((await request({ action: 'detail', id: left.id })).drafts[0].text, '尚未发送')
  assert.equal(agentB.calls[0]({ name: 'session_search' }).info.code, 'MANAGED_AGENT_TOOL_RESTRICTED')
  assert.equal(agentB.calls[0]({ name: 'schedule_view' }).info.code, 'MANAGED_AGENT_TOOL_RESTRICTED')
  assert.equal(agentB.calls[0]({ name: 'memory_search' }), undefined)

  await t.test('managed turns automatically recall only their own on-demand memories', async () => {
    const pending = await host.runTool(agentA.session, 'memory', { action: 'add', target: 'memory',
      content: '紫色信标表示进入检查流程', on_demand: true, scope: 'profile' })
    assert.equal((await host.request('approvals', { id: pending.approvalId, decision: 'approve' })).status, 200)
    const send = async agent => {
      const signal = new AbortController().signal
      const input = [{ id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '紫色信标' }] }]
      const system = host.assemble(agent, signal)
      assert.doesNotMatch(system, /进入检查流程/)
      const decision = await host.managedStep(agent, signal, agent.model.current(), input)
      return { decision, context: host.recallContext(agent.session, signal) }
    }
    const result = await send(agentA)
    assert.equal(result.decision.kind, 'enter')
    assert.match(result.context, /紫色信标表示进入检查流程/)
    assert.equal((await send(agentB)).context, '')
  })

  const query = { query: 'codeword-741' }
  const pending = await host.propose(agentA.session, query.query)
  assert.equal(pending.pending, true)
  assert.deepEqual((await host.runTool(agentA.session, 'memory_search', query)).results, [])
  const approvals = await (await host.request('approvals')).json()
  assert.equal(approvals.items.find(item => item.id === pending.approvalId).agentName, 'A')
  assert.equal((await host.request('approvals', { id: pending.approvalId, decision: 'approve' })).status, 200)
  assert.equal((await host.runTool(agentA.session, 'memory_search', query)).results.length, 1)
  assert.deepEqual((await host.runTool(agentB.session, 'memory_search', query)).results, [])
  assert.deepEqual((await host.runTool(session('ordinary', personalPreset, '', directory), 'memory_search', query)).results, [])
  assert.match(host.assemble(agentA, new AbortController().signal), /A角色[\s\S]*codeword-741/)
  assert.doesNotMatch(host.assemble(agentB, new AbortController().signal), /A角色|codeword-741/)
  const readAgentText = async () => {
    const response = await host.request('library', { action: 'agentText', agentId: left.id })
    assert.equal(response.status, 200)
    return response.json()
  }
  const textBefore = await readAgentText()
  assert.match(textBefore.text, /codeword-741/)
  const edited = await host.request('library', { action: 'saveAgentText', agentId: left.id,
    revision: textBefore.revision, text: textBefore.text + '\n§\n用户手动填写约定' })
  assert.equal(edited.status, 200)
  const savedText = await edited.json()
  const addedByAgent = await host.propose(agentA.session, '智能体新增约定')
  assert.equal(addedByAgent.pending, true)
  assert.equal((await host.request('approvals', { id: addedByAgent.approvalId, decision: 'approve' })).status, 200)
  const replacedByAgent = await host.runTool(agentA.session, 'memory', { action: 'replace', target: 'memory',
    old_text: '用户手动填写约定', content: '智能体更新手动约定' })
  assert.equal(replacedByAgent.pending, true)
  assert.equal((await host.request('approvals', { id: replacedByAgent.approvalId, decision: 'approve' })).status, 200)
  const afterAgentEdit = await readAgentText()
  assert.match(afterAgentEdit.text, /智能体更新手动约定[\s\S]*智能体新增约定/)
  assert.doesNotMatch(afterAgentEdit.text, /用户手动填写约定/)
  assert.equal((await host.request('library', { action: 'saveAgentText', agentId: left.id,
    revision: savedText.revision, text: '过期草稿' })).status, 409)
  assert.equal((await (await host.request('library', { action: 'agentText', agentId: right.id })).json()).text, '')
  const stale = new AbortController().signal
  host.assemble(agentA, stale)
  const before = agentA.model.current()
  agentA.model.select({ ...before, reasoningEffort: 'high' })
  assert.equal((await host.managedStep(agentA, stale, before)).kind, 'reject')
  const next = new AbortController().signal
  host.assemble(agentA, next)
  assert.equal((await host.managedStep(agentA, next, agentA.model.current())).kind, 'enter')

  const task = { id: 'task-a', target: { kind: 'session', sessionId: a.sessionId }, title: 'A task' }
  taskRows.push(task, { id: 'task-b', target: { kind: 'new_once', sessionId: b.sessionId }, title: 'B task' })
  assert.deepEqual((await request({ action: 'detail', id: left.id })).tasks.map(row => row.id), ['task-a'])
  task.target.sessionId = b.sessionId
  assert.deepEqual((await request({ action: 'detail', id: left.id })).tasks, [])
  assert.deepEqual((await request({ action: 'detail', id: right.id })).tasks.map(row => row.id), ['task-a', 'task-b'])

  const auxRequest = { action: 'newAuxiliary', id: left.id, requestId: randomUUID() }
  const auxiliary = await request(auxRequest)
  assert.deepEqual(await request(auxRequest), auxiliary)
  assert.equal((await host.runTool(agents.get(auxiliary.sessionId).session, 'memory_search', query)).results.length, 1)
  await t.test('the integrated board uses the same primary and auxiliary bindings as Agent Plus', async () => {
    const set = enabled => host.request('settings', { key: 'kanban', enabled })
    const call = (id, name, input) => host.runTool({
      ...agents.get(id).session, snapshotEvents: () => [{ type: 'step/start', data: { turn: 1, step: 1 } }],
    }, name, input, randomUUID())
    await set(true)
    const { task } = await call(a.sessionId, 'kanban_create', { title: 'Review', assignee: left.id })
    const ready = await host.request('kanban', { action: 'transition', id: task.id, revision: task.revision,
      to: 'ready', operationId: randomUUID() })
    assert.equal(ready.status, 200)
    const input = { id: task.id, summary: 'Reviewed' }
    assert.match((await call(b.sessionId, 'kanban_complete', input)).error, /自己/)
    assert.equal((await call(auxiliary.sessionId, 'kanban_complete', input)).task.status, 'done')
    await set(false)
    assert.match((await call(a.sessionId, 'kanban_list', {})).error, /unavailable/)
  })
  await t.test('the companion service resolves owners and reuses auxiliary sessions per operation', async () => {
    const service = services.agentPlusAgents
    assert.ok([left.id, right.id].every(id => service.list().some(row => row.id === id)))
    assert.equal(service.get(left.id).primarySessionId, a.sessionId)
    assert.deepEqual(service.ownerOf(a.sessionId), { agentId: left.id, sessionId: a.sessionId, auxiliary: false, operationId: undefined, ready: true })
    assert.deepEqual(service.ownerOf(auxiliary.sessionId), { agentId: left.id, sessionId: auxiliary.sessionId,
      auxiliary: true, operationId: auxRequest.requestId, ready: true })
    assert.equal(service.ownerOf('ordinary'), undefined)
    assert.deepEqual(await service.openAuxiliary(left.id, auxRequest.requestId), auxiliary)
    const operationId = randomUUID()
    const created = await service.openAuxiliary(right.id, operationId)
    assert.notEqual(created.sessionId, b.sessionId)
    assert.deepEqual(await service.openAuxiliary(right.id, operationId), created)
    assert.equal(service.ownerOf(created.sessionId).agentId, right.id)
    assert.equal(service.ownerOf(created.sessionId).operationId, operationId)
    await assert.rejects(service.openAuxiliary(randomUUID(), randomUUID()), { status: 404 })
  })
  await t.test('unbound agents execute in different workspaces without changing their profile', async () => {
    const secondDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'managed-agents-second-')))
    t.after(() => rmSync(secondDirectory, { recursive: true, force: true }))
    const other = { id: 'other-work', path: secondDirectory, sessionIds: [], async attachSession(id) { this.sessionIds.push(id) } }
    workspaces.push(other)
    try {
      const free = await request({ action: 'create', name: 'Cross-project', role: 'Cross-project role', model: null })
      assert.equal(free.workspaceId, undefined)
      assert.equal(free.agentPreset, undefined)
      const service = services.agentPlusAgents
      assert.equal(service.get(free.id).workspaceId, undefined)
      const firstId = randomUUID()
      const first = await service.openAuxiliary(free.id, firstId, workspace.id)
      const second = await service.openAuxiliary(free.id, randomUUID(), other.id)
      assert.notEqual(first.sessionId, second.sessionId)
      assert.equal(agents.get(first.sessionId).session.header.cwd, directory)
      assert.equal(agents.get(second.sessionId).session.header.cwd, secondDirectory)
      assert.equal(agents.get(second.sessionId).session.preset, 'dsh-personal-chat')
      assert.deepEqual(await service.openAuxiliary(free.id, firstId, workspace.id), first)
      await assert.rejects(service.openAuxiliary(free.id, firstId, other.id), /工作区/)
      assert.equal(service.ownerOf(first.sessionId).agentId, free.id)
      assert.equal(service.ownerOf(second.sessionId).agentId, free.id)
      assert.equal(service.get(free.id).workspaceId, undefined)
    } finally { workspaces.pop() }
  })
  await t.test('managed preparation errors declare retryability and only missing reservations can be discarded', async () => {
    const service = services.agentPlusAgents
    const controller = services.sessionController
    const attach = workspace.attachSession
    const create = controller.create
    try {
      delete services.sessionController
      await assert.rejects(service.openAuxiliary(right.id, randomUUID()), { status: 503, retryable: false })
      services.sessionController = controller
      controller.create = async ({ sessionId }) => ({ sessionId })
      const op = randomUUID()
      await assert.rejects(service.openAuxiliary(right.id, op), { status: 409, retryable: true })
      const reserved = service.sessionFor(right.id, op)
      assert.ok(reserved)
      assert.equal(await service.discardReservation(right.id, randomUUID(), reserved), false)
      assert.equal(await service.discardReservation(right.id, op, reserved), true)
      assert.equal(service.sessionFor(right.id, op), undefined)
      controller.create = create
      workspace.attachSession = async () => {}
      const second = randomUUID()
      await assert.rejects(service.openAuxiliary(right.id, second), { status: 409, retryable: true })
      assert.equal(await service.discardReservation(right.id, second, service.sessionFor(right.id, second)), false)
      workspace.attachSession = attach
      await service.openAuxiliary(right.id, second)
    } finally {
      services.sessionController = controller
      controller.create = create
      workspace.attachSession = attach
    }
  })
  await t.test('only a blank owned conversation can restore the configured preset', async () => {
    const session = agents.get(auxiliary.sessionId).session
    const original = session.preset
    session.preset = 'alternate-preset'
    services.agentPresets.select = async (agent, choice) => { agent.session.preset = choice }
    const restore = { action: 'restorePreset', id: left.id, sessionId: auxiliary.sessionId }
    assert.equal((await host.request('agents', { ...restore, id: right.id })).status, 409)
    assert.equal(session.preset, 'alternate-preset')
    await request(restore)
    assert.equal(session.preset, original)
    delete services.agentPresets.select
  })
  await t.test('native Team and subagent state respect conversation boundaries', async () => {
    const switchTeam = { action: 'team', id: left.id, sessionId: auxiliary.sessionId, enabled: true }
    assert.equal((await host.request('agents', switchTeam)).status, 503)
    const enabled = new Set()
    let disposed = 0
    services.agentTeams = {
      isEnabled: agent => enabled.has(agent.session.id),
      setEnabled: (agent, state) => state ? enabled.add(agent.session.id) : enabled.delete(agent.session.id),
    }
    services.sessionQuery.observeSession = async sid => ({
      projections: { values: {
        agentTeam: { enabled: enabled.has(sid), tasks: enabled.has(sid) ? [
          { id: 't1', subject: 'Review', status: 'pending', ready: false, description: 'private' },
          { id: 't2', subject: 'Write', status: 'deleted' },
        ] : [] },
        subagentTiming: { lastTurnCompleted: true },
      } },
      [Symbol.dispose]() { disposed++ },
    })
    services.subagents = { listDescendants: async sid => sid === auxiliary.sessionId
      ? [{ kind: 'child', id: 'child', mode: 'continuable', label: 'Assistant', activity: 'inactive' },
        { kind: 'diagnostic', id: 'missing' }, { kind: 'child', id: 'external', mode: 'external' }] : [] }
    assert.equal((await host.request('agents', { ...switchTeam, sessionId: b.sessionId })).status, 409)
    assert.deepEqual(await request(switchTeam), { enabled: true })
    agentA.status = 'running'
    const activity = await request({ action: 'activity', id: left.id })
    assert.equal(activity.sessions.length, 2)
    const [primary, aux] = activity.sessions
    assert.equal(primary.enabled, false)
    assert.equal(primary.status, 'running')
    assert.equal((await request({ action: 'statuses' }))[left.id].running, 1)
    assert.equal(aux.enabled, true)
    assert.deepEqual(aux.tasks, [{ id: 't1', subject: 'Review', status: 'blocked' }])
    assert.deepEqual(aux.children.map(c => c.status), ['completed', 'unavailable', 'external'])
    assert.equal(disposed, 3)
    assert.deepEqual(await request({ ...switchTeam, enabled: false }), { enabled: false })
    delete agentA.status
    delete services.agentTeams
    delete services.subagents
    delete services.sessionQuery.observeSession
  })
  await t.test('binding changes only the selected native task target after checking its workspace and revision', async () => {
    const updatedAt = '2026-12-12T09:00:00.000Z'
    const source = { id: 'native', title: 'Test', status: 'paused', updatedAt,
      target: { kind: 'new', create: { cwd: directory } }, timing: { kind: 'every', every_seconds: 600 } }
    const n = taskRows.length
    taskRows.push(source, { ...source, id: 'other', target: { kind: 'new', create: { cwd: '/other' } } },
      { ...source, id: 'taken', target: { kind: 'session', sessionId: b.sessionId } },
      { ...source, id: 'busy', executionActive: true }, { ...source, id: 'ended', status: 'ended' })
    const available = await request({ action: 'availableTasks', id: left.id })
    assert.deepEqual(available.items.map(t => t.id), ['native'])
    const bind = { action: 'bindTask', id: left.id, sessionId: auxiliary.sessionId, taskId: source.id,
      expectedUpdatedAt: updatedAt, kind: 'new', from: null }
    for (const patch of [{ sessionId: b.sessionId }, { expectedUpdatedAt: '2026-12-11T09:00:00.000Z' },
      { taskId: 'other' }, { taskId: 'busy' }, { taskId: 'taken', kind: 'session', from: b.sessionId }]) {
      assert.equal((await host.request('agents', { ...bind, ...patch })).status, 409)
    }
    assert.equal(source.target.kind, 'new')
    await request(bind)
    assert.equal(source.target.sessionId, auxiliary.sessionId)
    assert.equal(source.status, 'paused')
    assert.equal(source.timing.every_seconds, 600)
    assert.deepEqual((await request({ action: 'activity', id: left.id })).tasks.map(t => t.id), ['native'])
    assert.equal((await host.request('agents', bind)).status, 409)
    taskRows.splice(n)
  })
  agentA.session.recordUser('isolated-history-A')
  agentB.session.recordUser('isolated-history-B')
  const history = await host.runTool(agents.get(auxiliary.sessionId).session, 'agent_session_search', { query: 'isolated-history' })
  assert.deepEqual(history.results.map(hit => hit.sessionId), [a.sessionId])
  assert.deepEqual((await host.runTool(agentA.session, 'agent_session_search', {
    query: 'isolated-history', sessionId: b.sessionId,
  })).results, [])
  const owned = await request({ action: 'createTask', id: right.id, sessionId: b.sessionId,
    title: 'Bound task', prompt: 'Run locally.', timing: { kind: 'after', after_seconds: 90 } })
  taskRows.find(row => row.id === owned.id).runs = [
    { messageId: 'owned-run', targetSessionId: b.sessionId, execution: { detail: 'Result https://example.org/owned' } },
    { messageId: 'foreign-run', targetSessionId: a.sessionId, execution: { detail: 'Other agent result' } },
  ]
  const moveRequest = { action: 'replaceFixed', id: right.id, expectedSessionId: b.sessionId, requestId: randomUUID() }
  const newFixed = await request(moveRequest)
  assert.deepEqual(await request(moveRequest), newFixed)
  const entry = (await request({ action: 'directory' })).items.find(item => item.id === right.id)
  assert.equal(entry.primary, newFixed.sessionId)
  assert.ok(entry.auxiliary.includes(b.sessionId))
  for (const field of ['prompt', 'role', 'drafts', 'memory']) assert.equal(field in entry, false)
  const afterReplace = await request({ action: 'detail', id: right.id })
  assert.deepEqual(afterReplace.tasks, [])
  const earlier = afterReplace.auxiliarySessions.find(row => row.sessionId === b.sessionId)
  assert.ok(earlier.tasks.some(row => row.id === owned.id))
  assert.equal(owned.target.sessionId, b.sessionId)
  const invalidMove = await host.request('agents', { action: 'moveTask', id: right.id, taskId: owned.id,
    from: b.sessionId, to: newFixed.sessionId, expectedUpdatedAt: null })
  assert.equal(invalidMove.status, 409)
  const moved = await request({ action: 'moveTask', id: right.id, taskId: owned.id,
    from: b.sessionId, to: newFixed.sessionId, expectedUpdatedAt: owned.updatedAt })
  assert.equal(moved.target.sessionId, newFixed.sessionId)
  const migrated = (await request({ action: 'detail', id: right.id })).tasks.find(row => row.id === owned.id)
  assert.deepEqual(migrated.runs.map(run => [run.messageId, run.targetSessionId, run.links]), [
    ['owned-run', b.sessionId, ['https://example.org/owned']],
  ])
  const conflict = await host.request('agents', { action: 'associateSession', id: left.id, sessionId: b.sessionId })
  assert.equal(conflict.status, 409)
  const alternative = agents.get((await open(alt)).sessionId)
  assert.match(host.assemble(alternative, new AbortController().signal), /Alternate role[\s\S]*Relevant on-demand memories are automatically recalled for each user message/)
  const alternativeFiles = join(host.dir, 'managed-agents', alt.id, 'personal-context')
  writeFileSync(join(alternativeFiles, 'USER.md'), 'alternate user')
  writeFileSync(join(alternativeFiles, 'MEMORY.md'), 'alternate memory')
  const alternativePrompt = host.assemble(alternative, new AbortController().signal)
  assert.match(alternativePrompt, /Alternate role[\s\S]*alternate user[\s\S]*alternate memory[\s\S]*Relevant on-demand memories/)
  const legacyGuidance = promptSection({ enabled: true, soul: 'role', user: 'user', memory: 'memory', guidance: 'guidance', stableGuidance: true })
  assert.match(legacyGuidance, /role[\s\S]*guidance[\s\S]*user[\s\S]*memory/)

  const catalog = await request()
  assert.equal(catalog.presets, undefined)
  assert.ok(catalog.items.every(item => item.workspaceId === undefined && item.agentPreset === undefined))
  const blocked = await host.request('agents', { action: 'create', name: 'New', workspaceId: workspace.id,
    role: 'New role', model: null, agentPreset: 'chat' })
  assert.equal(blocked.status, 400)
  const native = agents.get((await open(chat)).sessionId)
  const signal = new AbortController().signal
  assert.equal(host.assemble(native, signal), '')
  assert.equal(host.runtime.required, true)
  assert.match(host.runtime.text({ agent: native, signal }), /Chat role/)
  assert.equal(host.runtime.text({ agent: alternative, signal }), '')
  assert.equal(host.runtime.text({ agent: { session: { id: 'ordinary' } }, signal }), '')

  const customAgent = await request({ action: 'create', name: 'Agent', role: 'display only', prompt: 'system only',
    avatar: '💻', deny: ['skill:restricted', 'mcp:demo', 'bash'], model: null })
  const live = agents.get((await open(customAgent)).sessionId)
  const text = host.assemble(live, new AbortController().signal)
  assert.match(text, /system only/)
  assert.doesNotMatch(text, /display only/)
  const guard = live.calls[0]
  assert.ok(guard({ name: 'bash' }))
  assert.ok(guard({ name: 'mcp__demo__search' }))
  assert.equal(guard({ name: 'mcp__other__search' }), undefined)
  assert.ok(guard({ name: 'skill', arguments: { name: 'restricted' } }))
  assert.equal(guard({ name: 'skill', arguments: { name: 'allowed' } }), undefined)
  const changedAgent = await request({ action: 'edit', id: customAgent.id, version: 1, name: 'Agent', role: 'display only',
    prompt: 'system only', deny: [], enabled: true, model: null })
  assert.equal(guard({ name: 'bash' }), undefined)
  const lifecycle = (action, row) => request({ action, id: row.id, version: row.version })
  const copy = await lifecycle('copy', changedAgent)
  assert.notEqual(copy.id, customAgent.id)
  assert.equal(copy.sessionId, undefined)
  assert.equal(copy.prompt, 'system only')
  assert.equal((await host.request('agents', { action: 'delete', id: copy.id, version: copy.version })).status, 409)
  const archived = await lifecycle('archive', copy)
  assert.equal(archived.enabled, false)
  assert.equal((await lifecycle('restore', archived)).archived, false)
  await lifecycle('delete', await lifecycle('archive', changedAgent))
  assert.ok(guard({ name: 'read' }))
  assert.equal((await request()).items.some(item => item.id === customAgent.id), false)

  const fixedB = agents.get(newFixed.sessionId)
  const editModel = (version, model, extra = {}) => request({ action: 'edit', id: right.id,
    version, name: 'B', role: 'B角色', enabled: true, model, ...extra })
  const custom = { provider: 'test', model: 'custom', reasoningEffort: 'high' }
  const defaults = { provider: 'test', model: 'current-default' }
  const changed = await editModel(afterReplace.version, custom)
  assert.deepEqual(fixedB.model.current(), custom)
  const missing = await host.request('agents', { action: 'edit', id: right.id, version: changed.version,
    name: 'B', role: 'B角色', enabled: true, model: null })
  assert.equal(missing.status, 400)
  assert.deepEqual(fixedB.model.current(), custom)
  services.agentDefaultModel = { currentSelection: () => defaults }
  const cleared = await editModel(changed.version, null)
  const detail = await request({ action: 'detail', id: right.id })
  assert.equal(detail.model, null)
  assert.deepEqual(detail.currentModel, defaults)
  fixedB.model.select(custom)
  const renamed = await editModel(cleared.version, null, { name: 'B2' })
  assert.deepEqual(fixedB.model.current(), custom)
  await editModel(renamed.version, null, { resetModel: true })
  assert.deepEqual(fixedB.model.current(), defaults)

  const pinned = host.assemble(agentA, new AbortController().signal)
  agentA.session.recordSystem(pinned)
  const style = await host.runTool(agentA.session, 'memory', { action: 'add', target: 'soul', content: 'style-only-A' })
  assert.ok(style.pending)
  assert.doesNotMatch(host.assemble(agentA, new AbortController().signal), /style-only-A/)
  assert.equal((await host.request('approvals', { id: style.approvalId, decision: 'approve' })).status, 200)
  assert.doesNotMatch(host.assemble(agentA, new AbortController().signal), /style-only-A/)
  const update = await host.propose(agentA.session, 'refresh-only-980')
  assert.equal((await host.request('approvals', { id: update.approvalId, decision: 'approve' })).status, 200)
  assert.doesNotMatch(host.assemble(agentA, new AbortController().signal), /refresh-only-980/)
  await request({ action: 'refresh', id: left.id })
  assert.match(host.assemble(agentA, new AbortController().signal), /A角色[\s\S]*style-only-A[\s\S]*refresh-only-980/)
  assert.doesNotMatch(host.assemble(agentB, new AbortController().signal), /style-only-A/)
  const linked = ['restore', 'manual', 'changed', 'moved'].map(id => ({ id, updatedAt: 'v1',
    active: id !== 'manual', target: { kind: 'session', sessionId: a.sessionId } }))
  taskRows.push(...linked)
  const disabledProposal = await host.propose(agentA.session, 'disabled-535')
  const toggle = { action: 'edit', id: left.id, name: 'A', role: 'A角色', model: null }
  const disabled = await request({ ...toggle, version: left.version, enabled: false, pauseTasks: true })
  assert.equal(disabled.warning, undefined)
  assert.deepEqual(linked.map(t => t.active), [false, false, false, false])
  assert.equal((await host.request('approvals', { id: disabledProposal.approvalId, decision: 'approve' })).status, 409)
  assert.equal((await host.runTool(agentA.session, 'memory_search', query)).results.length, 1)
  assert.doesNotMatch(host.assemble(agentA, new AbortController().signal), /refresh-only-980/)
  linked[2].updatedAt = 'v2'
  linked[3].target.sessionId = b.sessionId
  const resumed = await request({ ...toggle, version: disabled.version, enabled: true, resumeTasks: true })
  assert.match(resumed.warning, /2 个任务/)
  assert.deepEqual(linked.map(t => t.active), [true, false, false, false])
  await request({ ...toggle, version: resumed.version, enabled: false })
  assert.equal(linked[0].active, true)

  // A delegated native child uses the target's role, memory and tool policy,
  // and the target need not have a primary session.
  const sender = await create('Sender')
  const recipient = await request({ action: 'create', name: 'Recipient', role: 'Recipient role', model: null, deny: ['write'] })
  const source = await request({ action: 'open', id: sender.id })
  const deliveries = []
  const result = Promise.withResolvers()
  services.sessionController.prompt = async () => assert.fail('regular session prompt is not used')
  services.sessions = { get: id => agents.get(id)?.session, flush: async () => true }
  services.subagents = { async startActivation(spec) {
    deliveries.push(spec)
    const current = session(spec.childId, spec.agentPreset, '', directory)
    current.header = { ...current.header, origin: 'subagent', parentSession: spec.parent.session.id, delegationDepth: 1 }
    current.snapshotEvents = () => []
    const calls = []
    const child = { session: current, model: { current: () => spec.agentOptions },
      ctx: { effect: register => register(), tools: { guard: fn => calls.push(fn), restrict: () => () => {} } }, calls }
    agents.set(current.id, child)
    sessions.push(current)
    await host.activate(child)
    return { childId: current.id, messageId: 'child-task-message', result: result.promise }
  } }
  const delegate = async data => (await host.request('delegation', data)).json()
  const initialCreates = creates
  const listing = await delegate({ action: 'list', sourceId: sender.id })
  assert.ok(listing.targets.some(item => item.id === recipient.id))
  const forward = await delegate({ action: 'mention', sessionId: source.sessionId, sourceId: sender.id, targetId: recipient.id,
    targetSessionId: null, requestKey: randomUUID(), task: 'Review this change' })
  assert.equal(forward.targetId, recipient.id, JSON.stringify(forward))
  assert.equal(forward.native, true)
  assert.equal(forward.userInitiated, true)
  assert.equal(forward.sourceSessionId, source.sessionId)
  assert.equal(creates, initialCreates)
  assert.equal(workspace.sessionIds.includes(forward.targetSessionId), false)
  const child = agents.get(forward.targetSessionId)
  assert.equal(child.calls[0]({ name: 'read' }), undefined)
  assert.ok(child.calls[0]({ name: 'write' }))
  const proposal = await host.runTool(child.session, 'memory', { action: 'add', target: 'memory', content: 'delegated-memory-391', on_demand: true })
  agents.delete(child.session.id)
  assert.equal((await host.request('approvals', { id: proposal.approvalId, decision: 'approve' })).status, 200)
  agents.set(child.session.id, child)
  assert.equal((await host.runTool(child.session, 'memory_search', { query: 'delegated-memory-391' })).results.length, 1)
  assert.equal((await host.runTool(agents.get(source.sessionId).session, 'memory_search', { query: 'delegated-memory-391' })).results.length, 0)
  assert.equal(services.agentPlusAgents.ownerOf(child.session.id), undefined)
  assert.equal(services.agentPlusAgents.delegatedOwnerOf(child.session.id).agentId, recipient.id)
  await host.request('settings', { key: 'kanban', enabled: true })
  assert.equal((await host.runTool(child.session, 'kanban_list', {})).error, undefined)
  await host.request('settings', { key: 'kanban', enabled: false })
  const childSignal = new AbortController().signal
  await host.managedStep(child, childSignal, child.model.current(), [
    { id: 'relay', role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'delegated-memory-391' }] },
  ])
  assert.match(host.recallContext(child.session, childSignal), /delegated-memory-391/)
  result.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Reviewed' }] })
  await new Promise(resolve => setImmediate(resolve))
  const checked = await delegate({ action: 'check', sourceId: sender.id, id: forward.id })
  assert.equal(checked.status, 'completed')
  assert.equal(checked.reply, 'Reviewed')
  const parent = agents.get(source.sessionId)
  const completionSignal = new AbortController().signal
  const notice = {
    id: 'native-completion', role: 'user', source: { kind: 'subagent-settled', form: 'notice',
      senderSessionId: child.session.id, summary: 'Background subagent agent-2 finished', stopReason: 'completed' },
    content: [{ type: 'text', text: 'Its closing message: Reviewed' }],
  }
  await host.request('settings', { key: 'memorySearch', enabled: false })
  host.assemble(parent, completionSignal)
  await host.managedStep(parent, completionSignal, parent.model.current(), [notice])
  const completion = host.completionContext(parent.session, completionSignal)
  assert.match(completion, /explicitly assigned by the human using @/)
  assert.match(completion, /Review this change/)
  assert.match(completion, /Background subagent agent-2 finished/)
  assert.equal(host.completionContext(child.session, completionSignal), '')
  assert.equal(host.recallContext(parent.session, completionSignal), '')
  assert.equal(deliveries.length, 1)

  // The ordinary DSH conversation is the reported regression. The same
  // runtime guidance must be generated without a managed parent identity.
  const ordinaryId = randomUUID()
  await services.sessionController.create({ sessionId: ordinaryId, agentPreset: personalPreset, workspaceId: workspace.id })
  const ordinary = agents.get(ordinaryId)
  const ordinaryTargets = await delegate({ action: 'mentions', sessionId: ordinaryId })
  const listTargets = () => host.runTool(ordinary.session, 'agent_delegation_targets', {})
  const args = { target_id: recipient.id, task: 'Review the diff', request_key: 'review-diff' }
  const dispatch = () => host.runTool(ordinary.session, 'agent_delegate', args, randomUUID())
  assert.ok((await listTargets()).targets.some(item => item.id === recipient.id))
  const automatic = await dispatch()
  assert.equal(automatic.native, true)
  assert.equal(automatic.sourceId, ordinaryTargets.sourceId)
  assert.equal(automatic.userInitiated, false)
  assert.equal(deliveries.at(-1).parent.session, ordinary.session)
  assert.equal(deliveries.at(-1).agentOptions.model, recipient.id)
  assert.equal((await dispatch()).id, automatic.id)
  await new Promise(resolve => setImmediate(resolve))
  const status = current => host.runTool(current, 'agent_delegation_status', { id: automatic.id })
  assert.equal((await status(ordinary.session)).reply, 'Reviewed')
  const otherId = randomUUID()
  await services.sessionController.create({ sessionId: otherId, agentPreset: personalPreset, workspaceId: workspace.id })
  assert.equal((await status(agents.get(otherId).session)).code, 'DELEGATION_NOT_FOUND')
  const autoSignal = new AbortController().signal
  await host.managedStep(ordinary, autoSignal, ordinary.model.current(), [
    { ...notice, source: { ...notice.source, senderSessionId: automatic.targetSessionId } },
  ])
  assert.equal(host.completionContext(ordinary.session, autoSignal), '')
  const ordinaryTask = await delegate({ action: 'mention', sessionId: ordinaryId, sourceId: ordinaryTargets.sourceId,
    targetId: recipient.id, targetSessionId: null, requestKey: randomUUID(), task: 'Calculate 121+87328*2' })
  assert.equal(ordinaryTask.userInitiated, true)
  assert.equal(ordinaryTask.sourceSessionId, ordinaryId)
  const ordinaryNotice = { ...notice, id: 'ordinary-native-completion',
    source: { ...notice.source, senderSessionId: ordinaryTask.targetSessionId },
    content: [{ type: 'text', text: 'Its closing message: 174777' }] }
  // Already started children still report their results after disabling delegation.
  await host.request('settings', { key: 'delegation', enabled: false })
  assert.equal((await dispatch()).code, 'DELEGATION_DISABLED')
  assert.equal((await status(ordinary.session)).reply, 'Reviewed')
  const ordinarySignal = new AbortController().signal
  await host.managedStep(ordinary, ordinarySignal, ordinary.model.current(), [ordinaryNotice])
  assert.match(host.completionContext(ordinary.session, ordinarySignal), /Calculate 121\+87328\*2/)
  assert.match(host.completionContext(ordinary.session, ordinarySignal), /report its actual result to the user/)
  assert.equal(host.completionContext(parent.session, ordinarySignal), '')
  assert.equal(deliveries.length, 3)

})

test('interrupted claims are reconciled from durable splices and ignore resumed or canceled input', () => {
  const message = { id: 'input', source: { kind: 'user' } }
  const append = { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [message] } }
  const start = { type: 'turn/start', data: { turn: 1 } }
  const claim = { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } }
  const end = { type: 'turn/end', data: { reason: { kind: 'interrupted' } } }
  const log = [append, start, claim, end]
  assert.equal(missingManagedInput(log, [], {}), true)
  assert.equal(missingManagedInput(log, [message], {}), false)
  assert.equal(missingManagedInput([...log, append], [], {}), false)
  assert.equal(missingManagedInput(log, [], { input: { content: [] } }), false)
  assert.equal(missingManagedInput([append, start, { ...claim, data: { ...claim.data, outcome: 'canceled' } }, end], [], {}), false)
})

test('Agent Plus switches persist independently, reuse tool search and ignore retired context settings', async t => {
  const host = await mount(t, [], {}, { values: { memory: false, soul: false, user: false, cacheWebPreview: true, cacheTextPreview: true,
    promptCacheAutoCompact: true, promptCacheAutoRenew: true, cacheStablePrefix: true, cacheObserve: true, trainingExport: true },
    cacheOptions: { compressionTokens: 64000, idleMs: 60000 } })
  const state = async () => (await host.request('settings')).json()
  const toggle = async (key, enabled) => {
    const response = await host.request('settings', { key, enabled })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).values[key], enabled)
  }
  const initial = await state()
  assert.equal(Object.keys(initial.values).length, 19)
  assert.equal(initial.values.cleanupWorkspaceMemory, true)
  await toggle('cleanupWorkspaceMemory', false)
  assert.equal(featureSettings(host.dir, {}).enabled('cleanupWorkspaceMemory'), false)
  await toggle('cleanupWorkspaceMemory', true)
  assert.equal(initial.cacheOptions.previewThreshold, 6000)
  for (const key of ['cacheWebPreview', 'cacheTextPreview']) {
    assert.equal(Object.hasOwn(initial.values, key), false)
    assert.equal((await host.request('settings', { key, enabled: true })).status, 400)
  }
  assert.equal(initial.values.cacheContentPreview, false)
  await toggle('cacheContentPreview', true)
  assert.equal(featureSettings(host.dir, {}).enabled('cacheContentPreview'), true)
  await toggle('cacheContentPreview', false)
  assert.equal(initial.values.cacheScheduledOffload, false)
  await toggle('cacheScheduledOffload', true)
  assert.equal(featureSettings(host.dir, {}).enabled('cacheScheduledOffload'), true)
  await toggle('cacheScheduledOffload', false)
  const cache = async () => (await host.request('prompt-cache')).json()
  assert.equal(initial.values.promptCacheEnabled, false)
  for (const key of ['cacheDiagnostics', 'cacheBySession', 'cacheHistory']) assert.equal(initial.values[key], true)
  assert.equal(Object.hasOwn(initial.values, 'cacheShowCosts'), false)
  assert.equal(Object.hasOwn(initial.cacheOptions, 'dailyBudget'), false)
  assert.equal((await host.request('settings', { key: 'cacheShowCosts', enabled: true })).status, 400)
  assert.equal((await host.request('settings', { key: 'dailyBudget', value: 0.25 })).status, 400)
  for (const [key, value] of Object.entries({ previewThreshold: 12000, previewTokens: 8192, historyDays: 90 })) {
    assert.equal((await host.request('settings', { key, value })).status, 200)
    assert.equal(featureSettings(host.dir, {}).option(key), value)
    assert.equal((await host.request('settings', { key, value: -1 })).status, 400)
  }
  for (const key of ['promptCacheAutoCompact', 'promptCacheAutoRenew', 'cacheStablePrefix', 'cacheObserve']) {
    assert.equal(Object.hasOwn(initial.values, key), false)
    assert.equal(featureSettings(host.dir, {}).enabled(key), false)
    assert.equal((await host.request('settings', { key, enabled: true })).status, 400)
  }
  for (const key of ['compressionTokens', 'idleMs']) {
    assert.equal(Object.hasOwn(initial.cacheOptions, key), false)
    assert.equal((await host.request('settings', { key, value: 60000 })).status, 400)
  }
  assert.equal((await cache()).mode, 'off')
  await toggle('promptCacheEnabled', true)
  assert.equal((await cache()).mode, 'monitor')
  assert.equal(featureSettings(host.dir, {}).enabled('promptCacheEnabled'), true)
  await toggle('promptCacheEnabled', false)
  assert.equal((await cache()).mode, 'off')
  assert.equal(featureSettings(host.dir, { promptCache: { mode: 'monitor' } }).enabled('promptCacheEnabled'), false)
  assert.equal(host.hasRoute('agents'), true)
  assert.equal(host.hasRoute('agent-im'), false)
  assert.equal(Object.hasOwn(initial.values, 'agentIm'), false)
  assert.equal(initial.values.scheduleIm, true)
  assert.equal(initial.values.kanban, false)
  assert.equal(initial.values.kanbanAutoDispatch, false)
  assert.deepEqual(await (await host.request('kanban')).json(), { enabled: false })
  await toggle('kanban', true)
  assert.equal((await (await host.request('kanban')).json()).enabled, true)
  await toggle('kanban', false)
  assert.equal((await host.request('settings', { key: 'agentIm', enabled: true })).status, 400)
  assert.equal(initial.values.reviewEnabled, true)
  assert.equal(initial.values.skillReviewEnabled, false)
  assert.equal(initial.values.reviewCorrectionTrigger, false)
  assert.equal((await host.request('settings', { key: 'unknown', enabled: true })).status, 400)
  assert.equal((await host.request('settings', { key: 'memoryWrite', enabled: 1 })).status, 400)
  assert.equal((await host.request('settings', { key: 'memoryWrite', enabled: false }, { 'content-type': 'text/plain' })).status, 415)
  for (const key of ['memory', 'soul', 'user']) {
    assert.equal(Object.hasOwn(initial.values, key), false)
    assert.equal((await host.request('settings', { key, enabled: false })).status, 400)
  }
  const current = session('after', personalPreset)
  assert.match(host.prompt(current), /## Soul\n\nSoul 文本[\s\S]*## User\n\nUser 文本[\s\S]*## Memory\n\n初始记忆/)
  assert.equal((await (await host.request('files')).json()).values.memory, '初始记忆')
  await toggle('memoryWrite', false)
  assert.equal((await host.propose(current, 'blocked')).success, false)
  await toggle('memorySearch', false)
  assert.ok((await host.runTool(current, 'memory_search', { query: '初始' })).error)
  await toggle('learn', false)
  assert.equal(host.skills.has('learn'), false)
  await toggle('learn', true)
  assert.ok(host.skills.has('learn'))
  await toggle('toolSearchEnabled', true)
  assert.equal((await (await host.request('tool-search')).json()).enabled, true)
  await host.request('tool-search', { enabled: false })
  assert.equal((await state()).values.toolSearchEnabled, false)
  await toggle('reviewEnabled', false)
  await toggle('skillReviewEnabled', true)
  assert.equal((await (await host.request('approvals')).json()).review.enabled, false)
  assert.equal((await (await host.request('skills')).json()).review.enabled, true)
  await toggle('scheduleIm', false)
  assert.equal(scheduleImEnabled(host.dir), false)
  assert.equal(Object.hasOwn(initial.values, 'trainingExport'), false)
  assert.equal((await host.request('settings', { key: 'trainingExport', enabled: true })).status, 400)
  assert.equal(host.hasRoute('training'), false)
  const restored = featureSettings(host.dir, { reviewEnabled: true, reviewCorrectionTrigger: true })
  assert.equal(restored.enabled('reviewEnabled'), false)
  assert.equal(restored.enabled('reviewCorrectionTrigger'), true)
  assert.equal(restored.enabled('skillReviewEnabled'), true)
  assert.ok(restored.since('skillReviewEnabled') > 0)
})

test('memory library isolates workspaces, rejects stale writes and restores prior content', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'memory-library-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const workspace = Object.create({ get id() { return 'w' }, get path() { return dir } })
  const agent = { id: randomUUID(), name: 'Memory agent', role: '', model: null, enabled: true, version: 1,
    memoryGeneration: 0, refresh: 0, drafts: {} }
  const host = await mount(t, [], { workspaceRegistry: { list: () => [workspace] }, legacyAgents: [agent] })
  const call = async (op, status = 200) => {
    const response = await host.request('library', op)
    const body = await response.json()
    assert.equal(response.status, status, JSON.stringify(body))
    return body
  }
  const initial = await call({ action: 'list' })
  assert.deepEqual(initial.workspaces, [{ id: 'w', title: dir, path: dir }])
  const agentMemory = await call({ action: 'list', agentId: agent.id })
  assert.deepEqual(agentMemory.workspaces, initial.workspaces)
  const agentWorkspaceMemory = await call({ action: 'list', agentId: agent.id, workspaceId: 'w' })
  assert.deepEqual(agentWorkspaceMemory.records, [])
  const initialAgentText = await call({ action: 'agentText', agentId: agent.id })
  assert.equal(initialAgentText.text, '')
  const seededAgent = await call({ action: 'save', agentId: agent.id, revision: initialAgentText.revision, ids: [],
    entry: { content: '按需条目', onDemand: true, importance: 3, appliesWhen: '相关请求' } })
  const demandRecord = seededAgent.records[0]
  const textEdited = await call({ action: 'saveAgentText', agentId: agent.id, revision: seededAgent.revision,
    text: '按需条目已编辑\n§\n用户常驻记忆' })
  assert.equal(textEdited.text, '按需条目已编辑\n§\n用户常驻记忆')
  assert.equal(textEdited.used, Array.from('用户常驻记忆').length)
  const afterTextEdit = await call({ action: 'list', agentId: agent.id })
  assert.equal(afterTextEdit.records[0].id, demandRecord.id)
  assert.equal(afterTextEdit.records[0].onDemand, true)
  assert.equal(afterTextEdit.records[0].importance, 3)
  assert.equal(afterTextEdit.records[0].appliesWhen, '相关请求')
  assert.equal(afterTextEdit.records[1].onDemand, false)
  const same = await call({ action: 'saveAgentText', agentId: agent.id, revision: textEdited.revision, text: textEdited.text })
  assert.deepEqual(same, textEdited)
  await call({ action: 'saveAgentText', agentId: agent.id, revision: seededAgent.revision, text: '过期文本' }, 409)
  await call({ action: 'saveAgentText', agentId: agent.id, revision: textEdited.revision, workspaceId: 'w', text: '' }, 400)
  await call({ action: 'saveAgentText', agentId: agent.id, revision: textEdited.revision, text: '<!-- dsh-memory-record:bad -->' }, 400)
  await call({ action: 'saveAgentText', agentId: agent.id, revision: textEdited.revision, text: '按需条目已编辑\n§\n' + 'a'.repeat(2201) }, 400)
  const cleared = await call({ action: 'saveAgentText', agentId: agent.id, revision: textEdited.revision, text: '' })
  assert.equal(cleared.text, '')
  assert.deepEqual((await call({ action: 'list', agentId: agent.id, workspaceId: 'w' })).records, [])
  assert.equal((await call({ action: 'list' })).revision, initial.revision)
  const add = { action: 'save', revision: initial.revision, ids: [], entry: { content: 'alpha', importance: 3, expires: '2027-01-01' } }
  const added = await call(add)
  const record = added.records.at(-1)
  assert.equal(record.importance, 3)
  assert.equal(record.expires, '2027-01-01')
  await call(add, 409)
  await call({ ...add, entry: { content: 'untrusted\n§\nentry' } }, 400)
  await call({ ...add, entry: { content: '<!-- dsh-memory-record:bad -->' } }, 400)
  const next = await call({ ...add, ids: [record.id], revision: added.revision, entry: { content: 'beta', onDemand: true } })
  assert.equal(next.used, initial.used)
  const restored = await call({ action: 'restore', revision: next.revision, id: next.history[0].id })
  assert.equal(restored.records.at(-1).content, 'alpha')
  const imported = await call({ action: 'import', revision: restored.revision, entries: [{ content: 'alpha' }, { content: 'gamma' }] })
  assert.equal(imported.records.length, initial.records.length + 2)
  const merged = await call({ ...add, revision: imported.revision, ids: imported.records.slice(-2).map(r => r.id),
    entry: { content: 'alpha gamma' } })
  assert.equal(merged.records.length, initial.records.length + 1)
  await host.runTool(session('id', personalPreset, '', dir), 'memory_search', { query: 'gamma' })
  assert.equal((await call({ action: 'list' })).records.at(-1).recall.count, 1)
  const space = await call({ action: 'list', workspaceId: 'w' })
  assert.deepEqual(space.records, [])
  const scoped = await call({ ...add, workspaceId: 'w', revision: space.revision })
  assert.equal(scoped.records[0].onDemand, true)
  assert.equal((await call({ action: 'list' })).revision, merged.revision)
  await call({ action: 'list', workspaceId: 'missing' }, 404)
  await call({ action: 'list', agentId: randomUUID() }, 404)
})

test('semantic analysis is advisory and only accepts IDs from the current selection', async t => {
  const services = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'mock' }) },
    llm: { async *stream({ messages }) {
      const rows = JSON.parse(messages[0].content[0].text)
      assert.equal(rows.length, 2)
      const tip = { kind: '补充', ids: rows.map(row => row.id), reason: 'same topic', content: 'new' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify([tip, { ...tip, ids: ['foreign', 'id'] }]) } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } },
  }
  const host = await mount(t, [], services)
  const library = async data => (await host.request('library', data)).json()
  const initial = await library({ action: 'list' })
  const added = await library({ action: 'import', revision: initial.revision, entries: [{ content: 'a' }, { content: 'b' }] })
  const result = await library({ action: 'analyze', revision: added.revision, ids: added.records.slice(-2).map(r => r.id) })
  assert.equal(result.suggestions.length, 1)
  assert.equal((await library({ action: 'list' })).revision, added.revision)
})

test('chat advertises agents only while private CLI catalogs validate agent settings and resolve calls', async t => {
  const adapters = new Map()
  const workspace = { id: 'work', title: 'Work', sessionIds: [] }
  const catalogs = {}
  for (const slug of ['codex', 'claude', 'antigravity']) {
    catalogs['dsh_agent_plus_' + slug] = [{ provider: 'agent-plus-' + slug, id: slug + '-model', name: slug }]
  }
  const llm = {
    registerAdapter([id], adapter) {
      adapters.set(id, adapter)
      return () => adapters.delete(id)
    },
    resolveModelInfo: (provider, model) => adapters.get(provider).resolveModel(provider, model),
    resolveCallConfig: choice => llm.resolveModelInfo(choice.provider, choice.model),
    isModelInCatalog: async provider => provider === 'native',
  }
  const { request } = await mount(t, [], { catalogs, llm, sessionController: {}, sessionQuery: {},
    workspaceRegistry: { get: () => workspace, list: () => [workspace] } })
  const keys = ['DSH_CODEX_BIN', 'DSH_CLAUDE_BIN', 'DSH_AGY_BIN']
  for (const key of keys) {
    const old = process.env[key]
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old })
    process.env[key] = join(tmpdir(), randomUUID())
  }
  const available = async () => (await (await request('agents')).json()).cliModels
  assert.deepEqual(await available(), {}, 'stale catalogs cannot expose missing CLIs')
  process.env.DSH_CODEX_BIN = process.execPath
  process.env.DSH_AGY_BIN = tmpdir()
  assert.deepEqual(Object.keys(await available()), ['agent-plus-codex'])
  for (const key of keys) process.env[key] = process.execPath
  const cliModels = await available()
  const create = (provider, model) => request('agents', { action: 'create', role: 'Review', name: provider, model: { provider, model } })
  for (const [{ provider, id }] of Object.values(catalogs)) {
    assert.equal(cliModels[provider][0].id, id)
    assert.deepEqual(await adapters.get(provider).listModels(provider), [])
    assert.equal((await create(provider, 'unknown')).status, 400)
    assert.equal((await create(provider, id)).status, 200)
    assert.equal((await adapters.get(provider).prepareCall(provider, id)).model.id, id)
  }
  const agents = await adapters.get('agent-plus-agents').listModels()
  assert.equal(agents.length, 3)
  assert.ok(agents.every(row => row.provider === 'agent-plus-agents'))
})
