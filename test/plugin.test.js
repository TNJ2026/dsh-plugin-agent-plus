import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { featureSettings, scheduleImEnabled } from '../lib/feature-settings.js'
import { apply } from '../lib/index.js'
import { missingManagedInput } from '../lib/managed-agents.js'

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

async function mount(t, sessions = [], services = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-plugin-test-'))
  const skills = new Map()
  const routes = new Map()
  const tools = new Map()
  const events = new Map()
  const cleanup = []
  let section
  t.after(async () => {
    for (const dispose of cleanup.reverse()) await dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  const ctx = {
    profileContext: { dir },
    get: name => name === 'agentPresets' ? { presetForSession: current => current.preset, ...services.agentPresets } : services[name],
    inject(dependencies, use) {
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
    connection: { fetch: { register: route => routes.set(route.path, route.fetch) } },
    tools: { register: tool => {
      tools.set(tool.name, tool)
      return () => tools.delete(tool.name)
    } },
    systemPrompt: { section: definition => { section = definition } },
    on: (event, listener) => {
      events.set(event, listener)
      return () => events.delete(event)
    },
    logger: { warn: (_message, error) => assert.fail(error) },
    sessionQuery: { async inspectSession(id, inspect) {
      const current = sessions.find(candidate => candidate.id === id)
      if (!current) throw Object.assign(new Error('Missing session'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
      return inspect(current)
    } },
    storageDomain: { async open({ tables }) {
      const records = new Map()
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
  async function runTool(current, name, args) {
    return JSON.parse(await tools.get(name).execute(args,
      { agent: { session: current }, signal: new AbortController().signal }))
  }
  return {
    dir,
    skills,
    prompt: (current, signal = new AbortController().signal) => section.text({ agent: { session: current }, signal, modelSelection: {} }),
    step: (current, signal, decision = enter) => events.get('agent/pre-step')({ agent: { session: current }, signal }, async () => decision),
    async activate(agent) { await events.get('agent/created')({ agent }) },
    assemble(agent, signal) { return section.text({ agent, signal, modelSelection: agent.model.current() }) },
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
  assert.deepEqual(await (await request('session?id=current')).json(), { mode: 'locked', injection: 'on' })
  assert.equal((await request('session')).status, 400)
  assert.equal((await request('session?id=missing')).status, 404)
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

test('managed agents reuse their fixed sessions and keep approved memory and scheduled tasks scoped', async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'managed-agents-workspace-')))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const sessions = []
  const agents = new Map()
  const taskRows = []
  const workspace = { id: 'work', path: directory, sessionIds: [],
    async attachSession(id) { this.sessionIds.push(id) } }
  const services = {
    workspaceRegistry: { get: id => id === workspace.id ? workspace : undefined, list: () => [workspace] },
    agents: { get: id => agents.get(id) },
    agentPresets: { list: async () => [{ id: 'dsh-personal-chat' }, { id: 'alternate-preset' }] },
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
    async create({ sessionId, agentPreset }) {
      creates += 1
      const current = session(sessionId, agentPreset, '', directory)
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
      await workspace.attachSession(sessionId)
      return { sessionId, agentPreset }
    },
  }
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
  const create = name => request({ action: 'create', name, role: name + '角色', model: null, workspaceId: workspace.id })
  const left = await create('A')
  const right = await create('B')
  const open = item => request({ action: 'open', id: item.id })
  const [a, reopened] = await Promise.all([open(left), open(left)])
  assert.equal(a.sessionId, reopened.sessionId)
  const b = await open(right)
  assert.equal(creates, 2)
  assert.notEqual(a.sessionId, b.sessionId)
  const agentA = agents.get(a.sessionId)
  const agentB = agents.get(b.sessionId)
  assert.equal((await host.managedStep(agentA, earlyRequest.signal, earlyRequest.selection, [
    { id: 'early', content: [{ type: 'text', text: '尚未发送' }], source: { kind: 'user' } },
  ])).kind, 'reject')
  assert.equal((await request({ action: 'detail', id: left.id })).drafts[0].text, '尚未发送')
  assert.equal(agentB.calls[0]({ name: 'session_search' }).info.code, 'MANAGED_AGENT_TOOL_RESTRICTED')
  assert.equal(agentB.calls[0]({ name: 'schedule_view' }).info.code, 'MANAGED_AGENT_TOOL_RESTRICTED')
  assert.equal(agentB.calls[0]({ name: 'memory_search' }), undefined)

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
  const alt = await request({ action: 'create', name: 'C', workspaceId: workspace.id, role: 'Alternate role',
    model: null, agentPreset: 'alternate-preset' })
  const alternative = agents.get((await open(alt)).sessionId)
  assert.match(host.assemble(alternative, new AbortController().signal), /Alternate role[\s\S]*Use memory_search/)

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
  const update = await host.propose(agentA.session, 'refresh-only-980')
  assert.equal((await host.request('approvals', { id: update.approvalId, decision: 'approve' })).status, 200)
  assert.doesNotMatch(host.assemble(agentA, new AbortController().signal), /refresh-only-980/)
  await request({ action: 'refresh', id: left.id })
  assert.match(host.assemble(agentA, new AbortController().signal), /refresh-only-980/)
  const disabledProposal = await host.propose(agentA.session, 'disabled-535')
  await request({ action: 'edit', id: left.id, version: left.version, name: 'A', role: 'A角色', enabled: false, model: null })
  assert.equal((await host.request('approvals', { id: disabledProposal.approvalId, decision: 'approve' })).status, 409)
  assert.equal((await host.runTool(agentA.session, 'memory_search', query)).results.length, 1)
  assert.doesNotMatch(host.assemble(agentA, new AbortController().signal), /refresh-only-980/)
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

test('Agent Plus switches persist independently, reuse tool search and preserve locked snapshots', async t => {
  const host = await mount(t)
  const original = session('before', personalPreset)
  const signal = new AbortController().signal
  const pinned = host.prompt(original, signal)
  await host.step(original, signal)
  const state = async () => (await host.request('settings')).json()
  const toggle = async (key, enabled) => {
    const response = await host.request('settings', { key, enabled })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).values[key], enabled)
  }
  const initial = await state()
  assert.equal(Object.keys(initial.values).length, 14)
  assert.equal(initial.values.reviewEnabled, true)
  assert.equal(initial.values.skillReviewEnabled, false)
  assert.equal(initial.values.reviewCorrectionTrigger, false)
  assert.equal((await host.request('settings', { key: 'unknown', enabled: true })).status, 400)
  assert.equal((await host.request('settings', { key: 'soul', enabled: 1 })).status, 400)
  assert.equal((await host.request('settings', { key: 'user', enabled: false }, { 'content-type': 'text/plain' })).status, 415)
  await toggle('memory', false)
  await toggle('user', false)
  assert.equal(host.prompt(original), pinned)
  const current = session('after', personalPreset)
  assert.match(host.prompt(current), /Soul 文本/)
  assert.doesNotMatch(host.prompt(current), /初始记忆|User 文本/)
  await toggle('soul', false)
  assert.equal(host.prompt(current), '')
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
  await toggle('trainingExport', false)
  assert.equal((await host.request('training')).status, 403)
  const restored = featureSettings(host.dir, { reviewEnabled: true, reviewCorrectionTrigger: true })
  assert.equal(restored.enabled('reviewEnabled'), false)
  assert.equal(restored.enabled('reviewCorrectionTrigger'), true)
  assert.equal(restored.enabled('skillReviewEnabled'), true)
  assert.ok(restored.since('skillReviewEnabled') > 0)
  assert.equal(restored.enabled('soul'), false)
})
