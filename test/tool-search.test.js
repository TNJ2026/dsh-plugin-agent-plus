import assert from 'node:assert/strict'
import test from 'node:test'
import { DeferringToolRoot, hostSupportsToolSearch, installToolSearch, rankTools, searchTerms, TOOL_SEARCH_NAME, toolSearchDefaults } from '../lib/tool-search.js'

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

function installation({ preset = 'dsh-personal-chat', header, locked, enabled = true, tools = FIXTURES, setRoot } = {}) {
  const listeners = new Map()
  const warnings = []
  const locks = new Map(locked === undefined ? [] : [['s1', locked]])
  let section
  const ctx = {
    on: (name, listener) => listeners.set(name, listener),
    systemPrompt: { section: definition => { section = definition } },
    logger: { warn: (...args) => warnings.push(args) },
  }
  const settings = {
    enabled: () => enabled,
    session: id => locks.get(id),
    lockSession: async (id, value) => { locks.set(id, value) },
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
    current, roots, warnings, locks,
    created: () => listeners.get('agent/created')({ agent: current }),
    catalog: assembled => section.text({ agent: assembled }),
  }
}

test('a new personal chat Session locks the switch and its Agent gets the deferring root and catalog', async () => {
  const setup = installation()
  await setup.created()
  assert.equal(setup.locks.get('s1'), true)
  assert.equal(setup.roots.length, 1)
  assert.match(setup.catalog(setup.current), /### Searchable tools/)
  assert.equal(setup.catalog(undefined), '')
  assert.equal(setup.catalog({}), '')
})

test('the switch, the locked decision, and the preset decide whether a root is installed', async () => {
  const off = installation({ enabled: false })
  await off.created()
  assert.equal(off.locks.get('s1'), false)
  assert.equal(off.roots.length, 0)
  const started = installation({ header: { tools: [] } })
  await started.created()
  assert.equal(started.locks.get('s1'), false)
  assert.equal(started.roots.length, 0)
  const resumed = installation({ header: { tools: [] }, locked: true, enabled: false })
  await resumed.created()
  assert.equal(resumed.roots.length, 1)
  const other = installation({ preset: 'standard' })
  await other.created()
  assert.equal(other.locks.size, 0)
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
