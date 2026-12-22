import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { schedulePublishers } from '../lib/feature-settings.js'
import { apply } from '../automation/im-results.js'

const route = { taskId: 'task', bot: 'bot', chat: 'chat', from: '2026-12-11T00:00:00.000Z' }

test('an approved destination receives the saved result as literal text and preserves receipt certainty', async () => {
  const attempts = []
  const dispositions = ['confirmed', 'failed', 'partial', 'uncertain']
  const publishers = new Map()
  const scope = {
    effect: register => register(),
    schedule: { registerResultPublisher: (id, publisher) => publishers.set(id, publisher) },
    im: { async send(chat, body, options) {
      attempts.push({ chat, body, options })
      return { status: dispositions.shift() }
    } },
  }
  apply({ inject: (_services, register) => register(scope), get: () => undefined }, { routes: [route] })
  const publisher = publishers.get(route.taskId)
  assert.equal(publisher.destination, 'im:bot|chat')
  assert.equal(publisher.from, route.from)
  const body = '<mention id="all"/> Result'
  const outcomes = []
  for (const operationId of ['one', 'two', 'three', 'four']) outcomes.push(await publisher.send(body, operationId))
  assert.deepEqual(outcomes, ['sent', 'failed', 'unknown', 'unknown'])
  assert.deepEqual(attempts[0], { chat: 'bot|chat', body, options: { operationId: 'one' } })
})

test('duplicate routes fail before any destination registers', () => {
  assert.throws(() => apply({}, { routes: [route, { ...route, chat: 'other' }] }), /only one IM result destination/)
})

test('scheduled IM publishing checks the profile switch before each attempt', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-plus-schedule-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'personal-context'))
  const save = scheduleIm => writeFileSync(join(dir, 'personal-context', 'agent-plus.json'), JSON.stringify({ values: { scheduleIm } }))
  let publisher
  let sends = 0
  apply({ get: key => key === 'profileContext' ? { dir } : undefined,
    inject: (_, register) => register({
      effect: run => run(),
      schedule: { registerResultPublisher: (_, entry) => { publisher = entry } },
      im: { send: () => { sends++; return { status: 'confirmed' } } },
    }),
  }, { routes: [route] })
  save(false)
  assert.equal(await publisher.send('test', 'one'), 'failed')
  assert.equal(sends, 0)
  save(true)
  assert.equal(await publisher.send('test', 'two'), 'sent')
  assert.equal(sends, 1)
})

test('native automation only forwards a new, attributable result once', async t => {
  const { nativeResults, observeSchedule } = await import('../automation/native-results.js')
  const dir = mkdtempSync(join(tmpdir(), 'native-im-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const time = new Date(Date.now() + 1000).toISOString()
  const run = { messageId: 'm', targetSessionId: 'session', scheduledAt: time, deliveredAt: time, prompt: 'report' }
  const text = ['[SCHEDULE REMINDER]', 'This is a scheduled message from the user', 'schedule_id_json: "task"',
    'occurrence_at: ' + time, 'reminder_prompt_json: "report"'].join('\n')
  const input = (id, text, kind = 'schedule') => ({ type: 'user/message',
    data: { id, content: [{ type: 'text', text }], source: { kind } } })
  const events = [
    { type: 'turn/start', data: { turn: 1 } }, input('m', text),
    { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'result' }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  for (const extra of [input('other', 'private', 'user'), input('other', text)]) {
    assert.equal(observeSchedule([...events.slice(0, 2), extra, ...events.slice(2)], 'task', run).status, 'ambiguous')
  }
  assert.equal(observeSchedule(events, 'task', { ...run, prompt: 'edited' }).status, 'ambiguous')
  const receipts = new Map()
  const sent = []
  const publishers = new Map([['task', { from: route.from, send: async (body, op) => {
    assert.equal(receipts.get(op).status, 'unknown')
    sent.push(body)
    return 'sent'
  } }]])
  const ctx = {
    on: () => () => {}, logger: { warn: assert.fail },
    get: name => name === 'sessions' && { get: () => ({ snapshotEvents: () => events }), flush: async () => true },
    schedule: { history: async () => ({ records: [run, { ...run, deliveredAt: new Date(Date.now() - 8 * 86400000).toISOString(), messageId: 'old' }] }) },
    storageDomain: { open: () => ({ close() {}, table: () => ({
      get: key => receipts.get(key), put: (key, value) => receipts.set(key, value),
      entries: () => receipts.entries(), delete: key => receipts.delete(key),
    }) }) },
  }
  for (let i = 0; i < 2; i++) {
    const close = await nativeResults(ctx, dir, publishers, {})
    await close()
  }
  assert.deepEqual([...receipts.values()].map(row => row.status), ['sent'])
  assert.deepEqual(sent, ['result'])
})

test('route changes invalidate stale edits and retries, confirmed failures can retry, changed suppresses repeats', async t => {
  const { deliveryManager } = await import('../automation/delivery.js')
  const dir = mkdtempSync(join(tmpdir(), 'routing-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sent = []
  const ctx = { get: name => name === 'im' && { send: async (chat, body) => {
    sent.push([chat, body])
    return { status: sent.length === 1 ? 'failed' : 'confirmed' }
  } } }
  const publishers = new Map()
  const manager = deliveryManager(ctx, dir, [], publishers)
  const signal = new AbortController().signal
  const rule = { enabled: true, channel: 'im', condition: 'changed', destination: 'mock|demo' }
  const save = { action: 'save', id: 'one', version: manager.describe('one').version, route: rule }
  await manager.handle(save, signal)
  await assert.rejects(manager.handle(save, signal))
  const publisher = publishers.get('one')
  assert.equal(await publisher.deliver('first', 'op', signal), 'failed')
  const version = manager.describe('one').version
  const retry = { action: 'retry', id: 'one', version, op: 'op' }
  assert.equal(await manager.handle(retry, signal), 'sent')
  await assert.rejects(manager.handle(retry, signal))
  assert.equal(await publisher.deliver('first', 'op2', signal), 'skipped')
  assert.equal(await publisher.deliver('second', 'op3', signal), 'sent')
  assert.equal(sent.length, 3)
  await manager.handle({ ...save, version, route: { ...rule, enabled: false } }, signal)
  assert.equal(await publisher.deliver('new', 'op4', signal), 'skipped')
  const restarted = new Map()
  deliveryManager(ctx, dir, [route], restarted)
  assert.equal(restarted.has('one'), false)
  assert.equal(restarted.has('task'), true)
})

test('importance filter only sends a positive model decision, explicit failures never move to a new chat', async t => {
  const { deliveryManager } = await import('../automation/delivery.js')
  const dir = mkdtempSync(join(tmpdir(), 'priority-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sent = []
  const services = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake' }) },
    llm: { async *stream({ messages }) {
      const { body } = JSON.parse(messages[0].content[0].text)
      yield { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify({ important: body === 'alert' }) } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } },
    im: { send: async (chat, body) => { sent.push([chat, body]); return { status: 'failed' } } },
  }
  const publishers = new Map()
  const manager = deliveryManager({ get: name => services[name] }, dir, [], publishers)
  const signal = new AbortController().signal
  const update = destination => manager.handle({ action: 'save', id: 'r', version: manager.describe('r').version,
    route: { enabled: true, channel: 'im', condition: 'important', destination } }, signal)
  await update('test|a')
  assert.equal(await publishers.get('r').deliver('ok', 'op1', signal), 'skipped')
  assert.equal(await publishers.get('r').deliver('alert', 'op2', signal), 'failed')
  await update('test|b')
  const description = manager.describe('r')
  assert.equal(description.history[0].retryable, false)
  await assert.rejects(manager.handle({ action: 'retry', id: 'r', op: 'op2', version: description.version }, signal))
  assert.deepEqual(sent, [['test|a', 'alert']])
})


test('native delivery needs the complete scheduler API before enabling native routes', () => {
  for (const missing of ['history', 'catalog', 'view', 'edit', null]) {
    const dir = 'test-schedule-' + missing
    const schedule = { history() {}, catalog() {}, view() {}, edit() {} }
    if (missing) delete schedule[missing]
    let release, started = false
    apply({
      get: name => name === 'profileContext' ? { dir } : undefined,
      effect: register => { release = register() },
      inject: (_, register) => register({ schedule, effect: () => { started = true } }),
    }, {})
    try {
      assert.equal(started, !missing)
      const state = schedulePublishers.get(dir)
      if (missing) assert.match(state.reason, /缺少/)
      else assert.equal(state.native, true)
    } finally { release() }
  }
})

test('delivery settings only show current sessions and reject all execution location changes', async t => {
  const { registerDelivery } = await import('../automation/delivery.js')
  const dir = mkdtempSync(join(tmpdir(), 'delivery-binding-'))
  t.after(() => {
    schedulePublishers.delete(dir)
    rmSync(dir, { recursive: true, force: true })
  })
  schedulePublishers.set(dir, { manager: { describe: () => ({}) } })
  const edits = []
  const services = {
    schedule: {
      view: async () => ({ id: 'task' }),
      edit: async op => { edits.push(op); return {} },
      catalog: async () => [{ id: 'task', target: { kind: 'session', sessionId: 'active' } }],
    },
    workspaceRegistry: { list: () => [{ title: '项目', sessionIds: ['active', 'other', 'archived', 'disabled'] }], archivedSessionIds: ['archived'] },
  }
  let handler
  registerDelivery({ connection: { fetch: { register: route => { handler = route.fetch } } } },
    { profileContext: { dir }, get: key => services[key] },
    { bySession: id => id === 'disabled' ? { enabled: false } : undefined })
  const request = body => handler(new Request('http://localhost/delivery', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }))
  const time = '2026-12-21T00:00:00.000Z'
  const next = '2026-12-22T00:00:00.000Z'
  const run = { messageId: 'm', targetSessionId: 'active', scheduledAt: time, prompt: 'report' }
  const reminder = ['[SCHEDULE REMINDER]', 'This is a scheduled message from the user', 'schedule_id_json: "task"',
    'occurrence_at: ' + time, 'reminder_prompt_json: "report"'].join('\n')
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { id: 'm', content: [{ type: 'text', text: reminder }], source: { kind: 'schedule' } } },
    { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'answer' }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: 'private' }] } } },
  ]
  const mode = kind => ({ type: 'user/message', data: { id: kind, source: { kind }, content: [{ type: 'text', text: 'notice' }] } })
  events.splice(2, 0, mode('ptc-mode'), mode('model-selection'))
  let reads = 0
  services.sessions = { get: id => id === 'active' && { snapshotEvents() { reads++; return events } } }
  services.schedule.history = async ({ before }) => before ? { records: [run] }
    : { records: [{ ...run, messageId: 'other', scheduledAt: next }], nextBefore: 'older' }
  const action = { action: 'results', id: 'task', times: [time, next] }
  assert.equal((await request({ ...action, targetSessionId: 'different' })).status, 400)
  assert.deepEqual((await (await request(action)).json()).results, [
    { scheduledAt: next, status: 'unavailable' },
    { scheduledAt: time, status: 'completed', reply: 'answer' },
  ])
  assert.equal(reads, 1)
  events.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0,
    inserted: [{ id: 'other', content: [{ type: 'text', text: 'canceled reminder' }] }] } },
  { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } })
  assert.equal((await (await request(action)).json()).results[0].status, 'canceled')
  events.splice(2, 0, mode('user'))
  const mixed = await (await request(action)).json()
  assert.deepEqual(mixed.results.find(r => r.scheduledAt === time), { scheduledAt: time, status: 'ambiguous' })
  services.schedule.history = async () => ({ records: [run, { ...run, messageId: 'duplicate' }] })
  assert.deepEqual(await (await request(action)).json(), { results: [] })
  const result = await (await request({ action: 'list' })).json()
  assert.deepEqual(result.sessions, [{ sessionId: 'active', label: '项目 · active' }])
  for (const target of [{ kind: 'new' }, { kind: 'new_once' }, { kind: 'session', sessionId: 'other' }]) {
    assert.equal((await request({ action: 'move', id: 'task', expectedUpdatedAt: 'v1', target })).status, 400)
  }
  assert.deepEqual(edits, [])
})

test('delivery history covers a rolling week, prunes idle failures and keeps change detection across restart', async t => {
  const { deliveryManager } = await import('../automation/delivery.js')
  const dir = mkdtempSync(join(tmpdir(), 'delivery-week-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const now = Date.now()
  const week = 7 * 86400000
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now })
  const folder = join(dir, 'personal-context', 'deliveries')
  mkdirSync(folder, { recursive: true })
  const log = join(folder, 'history.json')
  const read = () => JSON.parse(readFileSync(log, 'utf8'))
  const rows = Array.from({ length: 301 }, (_, i) => ({ id: 'a', at: now - i, op: String(i), status: 'sent' }))
  writeFileSync(log, JSON.stringify([...rows, { id: 'a', at: now - week, status: 'failed', body: 'old' }]))
  let stop
  const ctx = { effect(register) { stop = register() }, get: name => name === 'im' && {
    send: async (_, body) => ({ status: body === 'first' ? 'confirmed' : 'failed' }),
  } }
  const signal = new AbortController().signal
  const publishers = new Map()
  const manager = deliveryManager(ctx, dir, [], publishers)
  assert.equal(manager.describe('a').history.length, 301)
  assert.deepEqual(read(), rows)
  await manager.handle({ action: 'save', id: 'b', version: manager.describe('b').version,
    route: { enabled: true, channel: 'im', condition: 'changed', destination: 'mock|demo' } }, signal)
  const publisher = publishers.get('b')
  assert.equal(await publisher.deliver('first', 'ok', signal), 'sent')
  assert.equal(await publisher.deliver('second', 'err', signal), 'failed')
  const retry = { action: 'retry', id: 'b', version: manager.describe('b').version, op: 'err' }
  t.mock.timers.tick(week - 1)
  assert.equal(read()[0].body, 'second')
  t.mock.timers.tick(1)
  assert.deepEqual(read(), [])
  assert.equal(manager.status('ok'), undefined)
  await assert.rejects(manager.handle(retry, signal), /只能重试/)
  stop()
  const restarted = new Map()
  deliveryManager(ctx, dir, [], restarted)
  assert.equal(await restarted.get('b').deliver('first', 'repeat', signal), 'skipped')
  stop()
})
