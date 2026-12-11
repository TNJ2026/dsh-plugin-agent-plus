import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../lib/index.js'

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

async function mount(t, sessions = []) {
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
    get: () => ({ presetForSession: current => current.preset }),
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
      for await (const dispose of register()) cleanup.push(dispose)
    },
    connection: { fetch: { register: route => routes.set(route.path, route.fetch) } },
    tools: { register: tool => tools.set(tool.name, tool) },
    systemPrompt: { section: definition => { section = definition } },
    on: (event, listener) => events.set(event, listener),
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
