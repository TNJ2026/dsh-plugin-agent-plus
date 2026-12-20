import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { offloadObserver } from '../lib/prompt-cache/offload.js'

function fixture(t, { scheduled = true, gap = 3600000, reads = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ap-offload-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'personal-context'))
  const file = join(dir, 'personal-context/prompt-offload-v1.json')
  const disabled = new Set()
  const start = Date.now() - gap - 1000
  const events = [], nodes = []
  const session = { id: 'secret-id', eventAt: i => events[i] }
  const make = () => offloadObserver(dir, { enabled: k => !disabled.has(k) })
  const observer = make()
  function add(type, data = {}, time = start) {
    const e = { seq: events.length, data, type, time }
    events.push(e)
    return e
  }
  function answer(hit, content = []) {
    add('step/start', {}, start + gap)
    return add('assistant/message', { message: { source: { provider: 'deepseek-official', model: 'deepseek-flash' }, content },
      usage: { inputTokens: 10000 - hit, cacheReadTokens: hit, outputTokens: 20 },
      stream: [{ chunk: { reason: { kind: 'stop' } } }] }, start + gap)
  }
  add('request/header', { header: {} })
  add('turn/start')
  const calls = ['web_fetch','web_search','bash','web_fetch','web_search'].map((name, id) => ({ type: 'tool-call', id, name }))
  nodes.push({ seq: answer(0, calls).seq, tokens: 1000 })
  for (const c of calls) {
    const result = add('tool/result', { message: { toolCallId: c.id, isError: c.id === 2,
      content: [{ type: 'text', text: 'private-url' }] } })
    nodes.push({ seq: result.seq, tokens: 1800 })
  }
  answer(9000)
  add('turn/end', { reason: { kind: 'completed' } })
  add('turn/start')
  if (scheduled) add('user/message', { source: { kind: 'schedule' } })
  add('user/message')
  const first = answer(reads)
  const run = (e, instance = observer) => instance.observe(session, e, () => ({ measure: () => ({ nodes }) }))
  return { make, run, first, file, observer, answer, add, disabled, events }
}

test('scheduled signal is prospective, private, idempotent and survives restart', t => {
  const f = fixture(t)
  const before = JSON.stringify(f.events)
  f.run(f.first)
  assert.equal(JSON.stringify(f.events), before)
  assert.equal(f.observer.report().low, 1)
  assert.equal(f.observer.report().removed, 0)
  const next = f.make()
  const e = f.answer(9000)
  f.run(e, next)
  f.run(e, next)
  f.run(f.answer(0), next)
  const v = next.report()
  assert.equal(v.requests, 3)
  assert.equal(v.decisions, 1)
  assert.equal(v.fetch, 1)
  assert.equal(v.search, 1)
  assert.equal(v.rebuild, 9000 - 1000 - 2 * 1672)
  assert.equal(v.removed, 4 * 1672)
  assert.equal(v.cached, 2 * 1672)
  const text = readFileSync(f.file, 'utf8')
  assert.doesNotMatch(text, /secret-id|private-url|toolCallId/)
  const [r] = JSON.parse(text).rows
  assert.ok(r.premium > 0 && r.carry > 0 && r.restore > 0)
  assert.equal(v.net10, (r.gross - r.premium - 0.1 * (r.carry + r.restore)).toFixed(2).replace('-0.00', '0.00'))
})

test('manual turns, warm cache, short gaps and disabled settings never cut', t => {
  for (const options of [{ scheduled: false }, { reads: 1001 }, { gap: 3599999 }]) {
    const f = fixture(t, options)
    f.run(f.first)
    f.run(f.answer(0))
    assert.equal(f.observer.report().decisions, 0)
    assert.equal(f.observer.report().requests, options.scheduled === false ? 0 : 2)
  }
  const f = fixture(t)
  for (const flag of ['cacheHistory', 'cacheBySession', 'cacheObserve', 'promptCacheEnabled']) {
    f.disabled.add(flag)
    f.run(f.first)
    assert.equal(f.observer.report().mode, 'off')
    f.disabled.clear()
  }
  assert.equal(f.observer.report().requests, 0)
})

test('compaction, model selection and missing usage invalidate pending cuts', t => {
  for (const type of ['model/selection', 'compaction/summary', 'missing']) {
    const f = fixture(t)
    f.run(f.first)
    if (type === 'missing') {
      const e = f.answer(0)
      delete e.data.usage
      f.run(e)
    } else f.add(type)
    f.run(f.answer(0))
    assert.equal(f.observer.report().decisions, 0)
  }
})

test('damaged storage is not overwritten and meter failures stay isolated', t => {
  const f = fixture(t)
  writeFileSync(f.file, 'bad')
  f.run(f.first)
  assert.equal(f.observer.report().storageError, true)
  assert.equal(readFileSync(f.file, 'utf8'), 'bad')
  rmSync(f.file)
  const instance = f.make()
  instance.observe({ id: 'x', eventAt: i => f.events[i] }, f.first, () => { throw Error('meter') })
  assert.equal(instance.report().errors, 1)
})
