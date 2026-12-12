import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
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
