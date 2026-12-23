import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { installToolSearch, openToolSearchSettings, toolSearchDefaults } from '../lib/tool-search.js'

const root = resolve(process.env.DSH_ROOT ?? '../deepseek-harness')
const forkPath = resolve(root, 'packages/subagent/subagent-fork-in-process/lib/index.js')
const enginePath = resolve(root, 'packages/compaction/compaction-basic/lib/index.js')
const names = tools => tools.map(tool => tool.name)

function callTool(id, name, args) {
  const text = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: text },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}
function answer() {
  return [{ type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } },
    { type: 'finish', reason: { kind: 'stop' } }]
}

test('real DSH spawn and fork preserve deferred catalogs and append only newly loaded definitions', {
  skip: !existsSync(forkPath) || !existsSync(enginePath) ? 'requires built DSH_ROOT' : false,
  timeout: 12000,
}, async t => {
  const load = name => import(createRequire(enginePath).resolve('@deepseek-ai/' + name))
  const { Context } = await load('cordis')
  const { mountAgentLoopTestDependencies } = await load('dsh-agent-loop-testkit')
  const { LlmAdapter, createUserMessage } = await load('dsh-llm')
  const { defineTool } = await load('dsh-tools')
  const ctx = new Context()
  const dir = mkdtempSync(join(tmpdir(), 'agent-plus-tool-fork-'))
  t.after(async () => { await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }) })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(await import(resolve(root, 'packages/session/session-persistence-jsonl/lib/index.js')), { root: dir })
  await ctx.plugin((await load('dsh-agent-loop')).default, { agents: [] })
  await ctx.plugin((await import(resolve(root, 'packages/subagent/subagent/lib/index.js'))).default)
  await ctx.plugin(await import(forkPath), { providerName: 'fork' })
  await ctx.plugin(await import(resolve(root, 'packages/subagent/subagent-spawn-in-process/lib/index.js')), { providerName: 'spawn' })

  const tables = { settings: new Map(), policies: new Map(), sessions: new Map() }
  const settings = await openToolSearchSettings({ profileContext: { dir }, storageDomain: { open: async spec => ({
    close() {}, table(name) {
      const table = tables[name]
      return { get: id => table.get(id), put: (id, record) => {
        assert.match(id, /^[a-zA-Z0-9_-]+$/)
        return table.set(id, spec.tables[name].valueSchema.parse(record))
      }, delete: id => table.delete(id) }
    },
  }) } }, true)
  t.after(() => settings.close())
  const catalog = installToolSearch(ctx, session => !session.header.origin, settings, toolSearchDefaults)
  const executed = []
  for (const name of ['read_file', 'mcp__example__first', 'mcp__example__second', 'mcp__example__third']) {
    ctx.tools.register(defineTool({ name, description: 'Fixture ' + name, environment: 'independent', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, result) => [{ type: 'text', text: result }] },
      execute: (_args, { agent }) => { executed.push([agent.session.id, name]); return 'ok' } }))
  }
  const requests = []
  const scripted = [callTool('p1', 'tool_search', { names: ['mcp__example__first'] }), answer(),
    callTool('s1', 'tool_search', { names: ['mcp__example__second'] }), answer(),
    callTool('f1', 'tool_search', { names: ['mcp__example__third'] }),
    callTool('f2', 'mcp__example__third', {}), answer()]
  class Adapter extends LlmAdapter {
    async resolveModel() { return { provider: 'fixture', id: 'local', name: 'local', context: { contextWindow: 100000 } } }
    async *stream(options) {
      requests.push(options)
      const response = scripted.shift()
      assert.ok(response, 'unexpected request')
      yield* response
    }
  }
  ctx.llm.registerAdapter(['fixture'], new Adapter())
  const parent = await ctx.agentLoop.create('tool-parent', { provider: 'fixture', model: 'local' }, { cwd: dir })
  parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'load the first tool' }] }))
  await parent.whenIdle()
  assert.equal(requests.length, 2)
  assert.deepEqual(names(requests[1].tools), ['mcp__example__first', 'read_file', 'tool_search'])
  // Use the actual native continuable providers and their inherited cut.
  const start = provider => ctx.subagents.startActivation({ provider, parent, label: provider,
    prompt: [{ type: 'text', text: 'child work' }], signal: new AbortController().signal, delivery: 'caller' })
  const spawn = await start('spawn')
  const spawnAgent = ctx.agents.get(spawn.childId)
  assert.ok(spawnAgent && catalog.supports(spawnAgent))
  assert.equal((await spawn.result).stopReason, 'completed')
  await spawn.dispose()
  assert.deepEqual(names(requests[2].tools), ['read_file', 'tool_search'])
  assert.deepEqual(names(requests[3].tools), ['mcp__example__second', 'read_file', 'tool_search'])
  assert.deepEqual(names(requests[3].toolHistory.updates.at(-1).additions), ['mcp__example__second'])

  const fork = await start('fork')
  const child = ctx.agents.get(fork.childId)
  assert.ok(child && catalog.supports(child))
  assert.equal((await fork.result).stopReason, 'completed')
  await fork.dispose()
  assert.equal(requests.length, 7)
  assert.deepEqual(requests[4].tools, requests[1].tools)
  assert.deepEqual(requests[4].toolHistory, requests[1].toolHistory)
  assert.deepEqual(names(requests[5].tools), ['mcp__example__first', 'mcp__example__third', 'read_file', 'tool_search'])
  assert.deepEqual(requests[5].toolHistory.tools, requests[4].toolHistory.tools)
  assert.deepEqual(names(requests[5].toolHistory.updates.at(-1).additions), ['mcp__example__third'])
  assert.deepEqual(executed, [[fork.childId, 'mcp__example__third']])
  const systemText = options => options.messages.filter(message => message.role === 'system')
    .flatMap(message => message.content).filter(block => block.type === 'text' && block.text.includes('### Searchable tools')).map(block => block.text)
  assert.deepEqual(systemText(requests[4]), systemText(requests[1]))
  assert.deepEqual(systemText(requests[5]), systemText(requests[4]))
  assert.deepEqual(names(parent.session.requestHeader().tools), names(requests[1].tools))
})
