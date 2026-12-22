import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openKanban } from '../../lib/kanban/index.js'
import { featureSettings } from '../../lib/feature-settings.js'

/** In-memory Storage Domain whose data survives reopening, with an optional write fault. */
export function memoryStorage() {
  const data = new Map()
  const storage = {
    data,
    fail: undefined,
    async open(spec) {
      const tables = {}
      for (const [name, { valueSchema }] of Object.entries(spec.tables)) {
        if (!data.has(name)) data.set(name, new Map())
        const rows = data.get(name)
        for (const value of rows.values()) valueSchema.parse(value)
        const check = (op, key) => {
          if (!/^[a-zA-Z0-9_-]+$/.test(key)) throw new Error('unsafe key ' + key)
          if (storage.fail?.(op, name, key)) throw new Error('injected fault')
        }
        tables[name] = {
          get: key => rows.get(key),
          entries: () => rows.entries(),
          async put(key, value) {
            check('put', key)
            rows.set(key, JSON.parse(JSON.stringify(valueSchema.parse(value))))
          },
          async delete(key) {
            check('delete', key)
            rows.delete(key)
          },
        }
      }
      return { table: name => tables[name], async close() {} }
    },
  }
  return storage
}

export const agentA = '11111111-1111-4111-8111-111111111111'
export const agentB = '22222222-2222-4222-8222-222222222222'

/** Agent Plus service double. */
export function agentPlus() {
  const agents = new Map([
    [agentA, { id: agentA, name: 'A', enabled: true, workspaceId: 'w', primarySessionId: 'session-a' }],
    [agentB, { id: agentB, name: 'B', enabled: true, workspaceId: 'w', primarySessionId: 'session-b' }],
  ])
  const owners = new Map([
    ['session-a', { agentId: agentA, sessionId: 'session-a', auxiliary: false, ready: true }],
    ['session-b', { agentId: agentB, sessionId: 'session-b', auxiliary: false, ready: true }],
  ])
  return {
    agents, owners,
    list: () => [...agents.values()],
    get: id => agents.get(id),
    ownerOf: id => owners.get(id),
    async openAuxiliary() { throw new Error('not used in P0') },
  }
}

/** A Session double whose log ends in the given step. */
export function session(id, { turn = 1, step = 1, origin } = {}) {
  const events = [{ type: 'turn/start', data: { turn } }, { type: 'step/start', data: { turn, step } }]
  return { id, header: origin ? { origin } : {}, events, snapshotEvents: () => events,
    step(nextTurn, nextStep) { events.push({ type: 'step/start', data: { turn: nextTurn, step: nextStep } }) } }
}

/**
 * Mount the plugin on a mock context.
 *
 * @returns the mounted host and its doubles.
 */
export async function mount(t, { storage = memoryStorage(), agents = agentPlus(), services = {}, config = {}, dir, include } = {}) {
  const profile = dir ?? mkdtempSync(join(tmpdir(), 'kanban-'))
  mkdirSync(join(profile, 'personal-context'), { recursive: true })
  const cleanup = []
  const tools = new Map()
  const routes = new Map()
  const warnings = []
  const ctx = {
    storageDomain: storage,
    profileContext: { dir: profile },
    logger: { warn: (...args) => warnings.push(args) },
    get: name => services[name],
    connection: { fetch: { register: route => routes.set(route.path, route.fetch) } },
    effect: register => cleanup.push(register()),
    tools: { include, register(tool, options) {
      tools.set(tool.name, { ...tool, when: options.when })
      return () => tools.delete(tool.name)
    } },
  }
  const features = featureSettings(profile, {})
  features.register(ctx, {}, () => ({ tools: [], enabled: false }), {})
  const kanban = await openKanban(ctx, agents, features, config)
  cleanup.push(kanban.close)
  kanban.registerTools(ctx)
  kanban.registerRoute(ctx)
  kanban.start()
  const unmount = async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose()
  }
  t.after(async () => {
    await unmount()
    if (!dir) rmSync(profile, { recursive: true, force: true })
  })
  async function request(body) {
    const fetch = routes.get('/api/dsh-personal-context/kanban')
    const response = await fetch(body
      ? new Request('http://host/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      : new Request('http://host/api'))
    return { status: response.status, body: await response.json() }
  }
  async function call(name, current, args, callId = 'call-1') {
    const agent = { session: current }
    const tool = tools.get(name)
    if (!tool.when({ agent })) return { unavailable: true }
    return JSON.parse(await tool.execute(args, { agent, callId, signal: new AbortController().signal }))
  }
  const route = request => routes.get(new URL(request.url).pathname)(request)
  async function toggle(enabled, key = 'kanban') {
    const response = await route(new Request('http://host/api/dsh-personal-context/settings', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, enabled }),
    }))
    if ((await response.json()).values[key] !== enabled) throw new Error('Board setting was not saved')
  }
  return { ctx, tools, scan: kanban.scan, toggle, request, route, call, storage, agents, profile, warnings, unmount }
}

// A native IM host with real binding and source checks, but no network transport.
export function boardIm(keys, send = async () => ({ status: 'confirmed' })) {
  const bindings = keys.map(chat => ({ chat, writable: true }))
  return {
    send, bindings,
    status: () => ({ bots: [...new Set(keys.map(key => key.split('|')[0]))].map(id => ({ id, platform: 'lark' })),
      sessions: [{ bindings }] }),
    sources: { get: () => ({ bot: '*', writable: true }) },
    chat(key) {
      const [bot, id] = key.split('|')
      return { key, bot, source: 'test', ref: { id, type: id === 'team' ? 'group' : 'direct' } }
    },
  }
}
