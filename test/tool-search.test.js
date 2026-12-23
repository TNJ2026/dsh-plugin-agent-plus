import assert from 'node:assert/strict'
import test from 'node:test'
import { DeferringToolRoot, hostSupportsToolSearch, installToolSearch, openToolSearchSettings, rankTools, searchTerms, toolLoadingCatalog, TOOL_SEARCH_NAME, toolSearchDefaults } from '../lib/tool-search.js'

function tool(name, description = `tool ${name}`, properties = {}) {
  return { name, description, parameters: { type: 'object', properties }, execute: async () => `ran:${name}` }
}

const FIXTURES = [
  tool('read_file', 'Read a file from the workspace.'),
  tool('mcp__github__create_issue', 'Open a new issue in a GitHub repository.', { repo: { type: 'string', description: 'Repository in owner/name form' } }),
  tool('mcp__slack__send_message', 'Post a message into a Slack channel.', { channel: { type: 'string', description: 'Channel name' } }),
  tool('mcp__calendar__evt_create', 'Add an event to the connected calendar. Used for scheduling meetings.'),
  tool('mcp__db__query', '运行只读 SQL 查询。\nSecond line is never shown.'),
]
const names = tools => tools.map(entry => entry.name)
const options = (overrides = {}) => ({ ...toolSearchDefaults, ...overrides })

/** A registrations source like the one `ctx.tools.setRoot()` includes. */
function source(tools = FIXTURES) {
  return { get: name => tools.find(entry => entry.name === name), getAll: () => tools }
}

function agent(declared) {
  const header = declared === undefined ? undefined : { tools: declared.map(name => ({ name })) }
  return { session: { id: 's1', requestHeader: () => header } }
}

function root(current = agent(), overrides) {
  const instance = new DeferringToolRoot(current, options(overrides))
  instance.include(source())
  return instance
}

const search = (instance, args, caller = instance.agent) => instance.get(TOOL_SEARCH_NAME, caller).execute(args, { agent: caller })

test('search terms split identifiers, camelCase, and CJK prose and drop function words', () => {
  assert.deepEqual(searchTerms('github_create-issue'), ['github', 'creat', 'issu'])
  assert.deepEqual(searchTerms('sendSlackMessage'), ['send', 'slack', 'messag'])
  assert.deepEqual(searchTerms('meetings meeting scheduling schedule created'), ['meet', 'meet', 'schedul', 'schedul', 'creat'])
  assert.deepEqual(searchTerms('entries pass news api'), ['entry', 'pass', 'new', 'api'])
  assert.ok(searchTerms('运行只读 SQL').includes('sql'))
  assert.deepEqual(searchTerms('Use the tool for a task'), ['tool', 'task'])
})

test('ranking uses names, descriptions, and parameters and puts an exact name first', () => {
  assert.equal(names(rankTools(FIXTURES, 'schedule meetings'))[0], 'mcp__calendar__evt_create')
  assert.equal(names(rankTools(FIXTURES, 'schedule a meeting'))[0], 'mcp__calendar__evt_create')
  assert.equal(names(rankTools(FIXTURES, 'posting messages'))[0], 'mcp__slack__send_message')
  assert.deepEqual(names(rankTools(FIXTURES, 'channel')), ['mcp__slack__send_message'])
  assert.equal(names(rankTools(FIXTURES, 'mcp__db__query'))[0], 'mcp__db__query')
  assert.deepEqual(rankTools(FIXTURES, 'unrelated words'), [])
  assert.deepEqual(rankTools([], 'issue'), [])
  assert.deepEqual(names(rankTools([{ ...tool('odd'), parameters: { properties: { flag: true, mode: { description: 7 } } } }, { ...tool('bare'), parameters: {} }], 'flag')), ['odd'])
  assert.deepEqual(names(rankTools([tool('x1', 'alpha'), tool('x2', 'alpha')], 'alpha')), ['x1', 'x2'])
})

test('fixed DSH tools stay resident and outside the settings list despite wildcard and legacy overrides', () => {
  const fixed = ['ask_user_question', 'todo_write', 'exit_plan_mode', 'read', 'glob', 'grep', 'bash', 'edit', 'write']
  const tools = [...fixed, 'web_search', 'mcp__db__read'].map(name => tool(name))
  const rules = new Map(fixed.map(name => [name, { deferred: true, changedAt: 1 }]))
  const instance = new DeferringToolRoot(agent(), options({ tools: ['*'] }), () => true, () => rules)
  instance.include(source(tools))
  assert.deepEqual(names(instance.getAll(instance.agent)), [...fixed, TOOL_SEARCH_NAME])
  for (const name of fixed) assert.equal(instance.get(name, instance.agent).name, name)
  assert.deepEqual(names(toolLoadingCatalog(tools, ['*'], rules)).sort(), ['mcp__db__read', 'web_search'])
  assert.deepEqual(names(toolLoadingCatalog(tools, [], new Map())).sort(), ['mcp__db__read', 'web_search'])
})

test('the Agent declares undeferred tools plus tool_search, while the unscoped view lists everything', () => {
  const instance = root()
  assert.deepEqual(names(instance.getAll(instance.agent)), ['read_file', TOOL_SEARCH_NAME])
  assert.deepEqual(names(instance.getAll()), [...names(FIXTURES), TOOL_SEARCH_NAME])
  assert.equal(instance.get('mcp__slack__send_message', instance.agent), undefined)
  assert.equal(instance.get('mcp__slack__send_message').name, 'mcp__slack__send_message')
  assert.equal(instance.get('read_file', instance.agent).name, 'read_file')
  assert.equal(instance.get('missing', instance.agent), undefined)
})

test('without a visible deferred tool there is no tool_search', () => {
  const instance = new DeferringToolRoot(agent(), options())
  instance.include(source([tool('read_file')]))
  assert.deepEqual(names(instance.getAll(instance.agent)), ['read_file'])
  assert.equal(instance.get(TOOL_SEARCH_NAME, instance.agent), undefined)
  assert.equal(instance.catalog(), '')
})

test('a search makes matches available from the next lookup and reports present and missing tools', async () => {
  const instance = root()
  assert.equal(await search(instance, { query: 'post a slack message' }),
    'Available from your next step:\n- mcp__slack__send_message: Post a message into a Slack channel.')
  assert.deepEqual(names(instance.getAll(instance.agent)), ['read_file', 'mcp__slack__send_message', TOOL_SEARCH_NAME])
  assert.equal(await search(instance, { names: ['mcp__slack__send_message', 'read_file'] }), 'Already available: mcp__slack__send_message, read_file.')
  assert.match(await search(instance, { names: ['mcp__db__query', 'mcp__db__query'] }), /- mcp__db__query: 运行只读 SQL 查询。$/)
  assert.equal(await search(instance, { query: 'zzz' }), 'No tools matched "zzz". Try other words for the capability.')
  await assert.rejects(search(instance, { names: ['nope'] }), /No tool is named "nope"/)
  await assert.rejects(search(instance, {}), /requires a query or tool names/)
  await assert.rejects(search(instance, { query: 1 }), /at most 240 characters/)
  await assert.rejects(search(instance, { query: 'issue' }, agent()), /outside its conversation/)
})

test('one query adds at most the configured number of tools', async () => {
  const instance = root(agent(), { maxResults: 1 })
  const result = await search(instance, { query: 'message channel issue repository' })
  assert.equal(result.split('\n').filter(line => line.startsWith('- ')).length, 1)
})

test('tools the Session already declared stay available after resume', () => {
  const instance = root(agent(['read_file', 'mcp__db__query', TOOL_SEARCH_NAME]))
  assert.deepEqual(names(instance.getAll(instance.agent)), ['read_file', 'mcp__db__query', TOOL_SEARCH_NAME])
})

test('resuming a chat discards resident declarations from before a rule change or reset', () => {
  const current = agent(['read_file', 'mcp__db__query', 'mcp__slack__send_message', TOOL_SEARCH_NAME])
  current.session.snapshotEvents = () => [
    { seq: 1, type: 'turn/start', time: 100 }, { seq: 2, type: 'request/header', time: 150 },
  ]
  const rules = new Map([
    ['read_file', { deferred: true, changedAt: 120 }],
    ['mcp__db__query', { deferred: null, changedAt: 200 }],
    ['mcp__slack__send_message', { deferred: true, changedAt: 90 }],
  ])
  const instance = new DeferringToolRoot(current, options(), () => true, () => rules)
  instance.include(source())
  assert.deepEqual(names(instance.getAll(current)), ['mcp__slack__send_message', TOOL_SEARCH_NAME])
})

test('the catalog follows the disclosure and stays unchanged when a tool becomes available', async () => {
  const instance = root(agent(), { summaryMaxLength: 20 })
  const catalog = instance.catalog()
  assert.equal(catalog, [
    '### Searchable tools',
    'These tools are not in your tool list. Make one available with tool_search before calling it.',
    '- mcp__calendar__evt_create: Add an event to t...\n- mcp__db__query: 运行只读 SQL 查询。\n- mcp__github__create_issue: Open a new issue...\n- mcp__slack__send_message: Post a message in...',
  ].join('\n\n'))
  await search(instance, { names: ['mcp__db__query'] })
  assert.equal(instance.catalog(), catalog)
  assert.match(root(agent(), { disclosure: 'name' }).catalog(), /\n\n- mcp__calendar__evt_create\n- mcp__db__query\n/)
  assert.equal(root(agent(), { disclosure: 'none' }).catalog(), '')
  const blank = new DeferringToolRoot(agent(), options())
  blank.include(source([tool('mcp__x', '   ')]))
  assert.ok(blank.catalog().endsWith('\n\n- mcp__x'))
})

test('own registrations and inclusions are removable and duplicates fail', () => {
  const instance = new DeferringToolRoot(agent(), options())
  const remove = instance.register(tool('own'))
  assert.throws(() => instance.register(tool('own')), /already registered/)
  const exclude = instance.include(source([tool('mcp__a')]))
  assert.deepEqual(names(instance.getAll()), ['own', 'mcp__a', TOOL_SEARCH_NAME])
  assert.equal(instance.get('own', instance.agent).name, 'own')
  remove()
  remove()
  exclude()
  exclude()
  assert.deepEqual(instance.getAll(), [])
})

function installation({ preset = 'dsh-personal-chat', header, enabled = true, tools = FIXTURES, setRoot } = {}) {
  const listeners = new Map()
  const warnings = []
  const overrides = new Map()
  let section
  const ctx = {
    on: (name, listener) => listeners.set(name, listener),
    systemPrompt: { section: definition => { section = definition } },
    logger: { warn: (...args) => warnings.push(args) },
  }
  const settings = {
    enabled: () => enabled,
    session: id => overrides.get(id),
  }
  installToolSearch(ctx, session => session.preset === preset, settings, options())
  const roots = []
  const current = {
    session: { id: 's1', preset: 'dsh-personal-chat', requestHeader: () => header },
    ctx: { tools: {
      getAll: () => tools,
      setRoot: setRoot ?? (registry => { registry.include(source(tools)); roots.push(registry) }),
    } },
  }
  return {
    current, roots, warnings, overrides,
    global(value) { enabled = value },
    turn(type) { listeners.get('session/event')(current.session, { type }) },
    created: () => listeners.get('agent/created')({ agent: current }),
    catalog: assembled => section.text({ agent: assembled }),
  }
}

test('a live session follows the profile unless overridden and keeps one policy per turn', async () => {
  const setup = installation({ enabled: false, header: { tools: FIXTURES } })
  await setup.created()
  const [registry] = setup.roots
  const visible = () => names(registry.getAll(setup.current))
  assert.deepEqual(visible(), names(FIXTURES))
  assert.equal(setup.catalog(setup.current), '')
  setup.turn('turn/start')
  setup.global(true)
  assert.deepEqual(visible(), names(FIXTURES))
  setup.turn('turn/end')
  setup.turn('turn/start')
  assert.deepEqual(visible(), ['read_file', TOOL_SEARCH_NAME])
  assert.match(setup.catalog(setup.current), /### Searchable tools/)
  assert.equal(registry.get('mcp__db__query', setup.current), undefined)
  await search(registry, { names: ['mcp__db__query'] })
  setup.overrides.set('s1', false)
  assert.ok(visible().includes(TOOL_SEARCH_NAME))
  setup.turn('turn/end')
  assert.deepEqual(visible(), names(FIXTURES))
  assert.equal(registry.get(TOOL_SEARCH_NAME, setup.current), undefined)
  assert.equal(setup.catalog(setup.current), '')
  setup.overrides.delete('s1')
  assert.deepEqual(visible(), ['read_file', 'mcp__db__query', TOOL_SEARCH_NAME])
  setup.global(false)
  setup.overrides.set('s1', true)
  assert.equal(visible().at(-1), TOOL_SEARCH_NAME)
  assert.equal(setup.roots.length, 1)
  const other = installation({ preset: 'standard' })
  await other.created()
  assert.equal(other.roots.length, 0)
})

test('old automatic locks follow global and explicit settings persist independently across reopen', async () => {
  const tables = { settings: new Map(), policies: new Map(), sessions: new Map([['legacy', { enabled: false }]]) }
  const ctx = { profileContext: { dir: '/demo' }, storageDomain: { open: async spec => ({
    close() {}, table(name) {
      const table = tables[name]
      return { get: id => table.get(id), put: (id, data) => table.set(id, spec.tables[name].valueSchema.parse(data)), delete: id => table.delete(id) }
    },
  }) } }
  const settings = await openToolSearchSettings(ctx, true)
  assert.equal(settings.session('legacy'), null)
  await settings.setSession('a', false)
  await settings.setSession('b', true)
  await settings.setEnabled(false)
  await Promise.all([settings.updateRules(['mcp__db'], false), settings.updateRules(['read_file'], true)])
  await settings.close()
  const reopened = await openToolSearchSettings(ctx, true)
  assert.deepEqual([...reopened.rules()].map(([name, rule]) => [name, rule.deferred]), [['mcp__db', false], ['read_file', true]])
  assert.equal(reopened.enabled(), false)
  assert.equal(reopened.session('a'), false)
  assert.equal(reopened.session('b'), true)
  await reopened.setSession('b', null)
  assert.equal(reopened.session('b'), null)
  assert.equal(reopened.session('a'), false)
})

test('a host without Agent-scope root selection keeps every tool declared with a warning', async () => {
  assert.equal(hostSupportsToolSearch({ getAll: () => [], setRoot: () => {} }), true)
  assert.equal(hostSupportsToolSearch({ getAll: () => [] }), false)
  assert.equal(hostSupportsToolSearch(undefined), false)
  const old = installation()
  delete old.current.ctx.tools.setRoot
  await old.created()
  assert.equal(old.roots.length, 0)
  assert.match(old.warnings[0][0], /DSH 版本不支持/)
})

test('a PTC root or an existing Agent root is kept with a warning', async () => {
  const ptc = installation({ tools: [tool('run_code')] })
  await ptc.created()
  assert.equal(ptc.roots.length, 0)
  assert.match(ptc.warnings[0][0], /程序化工具调用/)
  const taken = installation({ setRoot: () => { throw new Error('Only one root tool registry may be installed in each scope') } })
  await taken.created()
  assert.match(taken.warnings[0][0], /已有工具注册表/)
  assert.equal(taken.catalog(taken.current), '')
})

function settingsStore() {
  const tables = { settings: new Map(), policies: new Map(), sessions: new Map() }
  return { profileContext: { dir: '/tool-inheritance-test' }, storageDomain: { open: async spec => ({
    close() {}, table(name) {
      const table = tables[name]
      return { get: id => table.get(id), put: (id, value) => {
        assert.match(id, /^[a-zA-Z0-9_-]+$/)
        return table.set(id, spec.tables[name].valueSchema.parse(value))
      }, delete: id => table.delete(id) }
    },
  }) } }
}

function inheritanceHarness(settings) {
  const events = new Map()
  const roots = new Map()
  let section
  const ctx = { on: (name, listener) => events.set(name, listener), systemPrompt: { section: value => { section = value } },
    logger: { warn: (...args) => assert.fail(args.join(' ')) }, get: () => undefined }
  const catalog = installToolSearch(ctx, session => !session.header.origin, settings, options(), session => session.preset === 'personal')
  function child(id, header = {}, seed = [], currentHeader, visible = FIXTURES) {
    const session = { id, header, preset: 'personal', inheritedEventCount: seed.length,
      snapshotEvents: () => seed, readEvents: async (start, end) => seed.slice(start, end),
      requestHeader: () => currentHeader ?? seed.findLast(event => event.type === 'request/header')?.data.header }
    const agent = { session, ctx: { tools: { getAll: () => visible, setRoot(root) { root.include(source(visible)); roots.set(id, root) } } } }
    return { agent, session, root: () => roots.get(id), create: () => events.get('agent/created')({ agent }),
      emit: event => events.get('session/event')(session, event), catalog: () => section.text({ agent }),
      names: () => names(roots.get(id).getAll(agent)), state: () => catalog.state(session) }
  }
  return { child }
}

test('spawn inherits the effective parent policy, while fork uses the saved policy and declarations at the cut', async () => {
  const store = settingsStore()
  let settings = await openToolSearchSettings(store, true)
  const host = inheritanceHarness(settings)
  const parent = host.child('parent')
  await parent.create()
  parent.emit({ type: 'turn/start' })
  await search(parent.root(), { names: ['mcp__github__create_issue'] })
  const header = { type: 'request/header', seq: 2, time: 1000,
    data: { header: { tools: parent.root().getAll(parent.agent).map(({ name, description, parameters }) => ({ name, description, parameters })) } } }
  const assistant = { type: 'assistant/message', seq: 3, data: { message: { id: 'parent-turn-one' } } }
  const seed = [{ type: 'turn/start', seq: 0, time: 900 }, { type: 'step/start', seq: 1 }, header, assistant, { type: 'turn/end', seq: 4 }]
  parent.emit(header)
  parent.emit(assistant)
  const forkCatalog = parent.catalog()
  parent.emit({ type: 'turn/end' })
  // The parent changes rules and loads another tool after the fork point.
  await settings.updateRules(['mcp__calendar__evt_create'], false)
  parent.emit({ type: 'turn/start' })
  await search(parent.root(), { names: ['mcp__db__query'] })
  const currentCatalog = parent.catalog()
  assert.notEqual(currentCatalog, forkCatalog)

  const spawn = host.child('spawn', { origin: 'subagent', parentSession: 'parent', delegationDepth: 1 })
  await spawn.create()
  assert.deepEqual(spawn.names(), ['read_file', 'mcp__calendar__evt_create', TOOL_SEARCH_NAME])
  assert.equal(spawn.catalog(), currentCatalog)

  // A later global toggle does not change a running parent's pinned policy.
  await settings.setEnabled(false)
  const pinnedSpawn = host.child('pinned-spawn', { origin: 'subagent', parentSession: 'parent', delegationDepth: 1 })
  await pinnedSpawn.create()
  assert.deepEqual(pinnedSpawn.names(), spawn.names())
  parent.emit({ type: 'turn/end' })
  const disabledSpawn = host.child('disabled-spawn', { origin: 'subagent', parentSession: 'parent', delegationDepth: 1 })
  await disabledSpawn.create()
  assert.deepEqual(disabledSpawn.names(), names(FIXTURES))
  assert.equal(disabledSpawn.catalog(), '')
  assert.equal((await disabledSpawn.state()).inheritedEnabled, false)
  const nested = host.child('nested-spawn', { origin: 'subagent', parentSession: 'spawn', delegationDepth: 2 })
  await nested.create()
  assert.deepEqual(nested.names(), spawn.names())
  assert.equal(nested.catalog(), currentCatalog)

  const fork = host.child('fork', { origin: 'subagent', parentSession: 'parent', isSeeded: true, delegationDepth: 1 }, seed)
  await fork.create()
  assert.deepEqual(fork.names(), ['read_file', 'mcp__github__create_issue', TOOL_SEARCH_NAME])
  assert.equal(fork.catalog(), forkCatalog)
  assert.deepEqual(fork.root().get(TOOL_SEARCH_NAME, fork.agent).parameters, parent.root().search.parameters)
  assert.equal(fork.root().get('mcp__github__create_issue', fork.agent).parameters, FIXTURES[1].parameters)
  assert.equal((await fork.state()).inheritedEnabled, true)
  await search(fork.root(), { names: ['mcp__slack__send_message'] })
  assert.deepEqual(fork.names(), ['read_file', 'mcp__github__create_issue', 'mcp__slack__send_message', TOOL_SEARCH_NAME])
  assert.equal(fork.catalog(), forkCatalog)
  await settings.setEnabled(true)
  assert.ok(!parent.names().includes('mcp__slack__send_message'))
  await settings.setEnabled(false)
  assert.ok(!spawn.names().includes('mcp__slack__send_message'))

  // Ordinary UI forks do not store parentSession. Their inherited assistant
  // message ID identifies the same policy, independent of the current switch.
  const ordinary = host.child('ordinary-fork', { isSeeded: true }, seed)
  await ordinary.create()
  assert.deepEqual(ordinary.names(), ['read_file', 'mcp__github__create_issue', TOOL_SEARCH_NAME])
  assert.equal(ordinary.catalog(), forkCatalog)

  // A pre-upgrade fork lacks a stored policy, but its system prompt still
  // carries the old searchable catalog even when current defaults changed.
  const legacySeed = [seed[0], { type: 'system/message', seq: 1, data: { message: {
    content: [{ type: 'text', text: forkCatalog }], source: { sections: [{ name: 'personal-tool-search', state: 'active', contentIndex: 0 }] },
  } } }, { ...header, time: 1100 }, { ...assistant, data: { message: { id: 'legacy-message' } } }, seed[4]]
  const oldFork = host.child('legacy-fork', { isSeeded: true }, legacySeed)
  await oldFork.create()
  assert.deepEqual(oldFork.names(), ordinary.names())
  assert.equal(oldFork.catalog(), forkCatalog)

  const restricted = host.child('restricted', { origin: 'subagent', parentSession: 'parent', isSeeded: true }, seed, undefined,
    FIXTURES.filter(tool => tool.name !== 'mcp__github__create_issue'))
  await restricted.create()
  assert.equal(restricted.root().get('mcp__github__create_issue', restricted.agent), undefined)
  assert.doesNotMatch(restricted.catalog(), /mcp__github__create_issue/)
  await assert.rejects(search(restricted.root(), { names: ['mcp__github__create_issue'] }), /No tool/)

  const ownHeader = { tools: fork.root().getAll(fork.agent).map(({ name, description, parameters }) => ({ name, description, parameters })) }
  await settings.close()
  settings = await openToolSearchSettings(store, false)
  const resumed = inheritanceHarness(settings).child('fork', fork.session.header, seed, ownHeader)
  await resumed.create()
  assert.equal(resumed.catalog(), forkCatalog)
  assert.deepEqual(resumed.names(), fork.names())
  await settings.close()
})
