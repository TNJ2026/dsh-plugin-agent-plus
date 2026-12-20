import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { offloadObserver } from '../lib/prompt-cache/offload.js'

function fixture(t, { scheduled = true, gap = 3600000, reads = 0, prepare = false } = {}) {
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
  function answer(hit, content = [], started = false) {
    if (!started) add('step/start', {}, start + gap)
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
  if (prepare) add('step/start', {}, start + gap)
  const schedule = scheduled && add('user/message', { source: { kind: 'schedule' } })
  if (prepare) observer.observe(session, schedule, () => ({ measure: () => ({ nodes }) }))
  add('user/message')
  const first = answer(reads, [], prepare)
  const run = (e, instance = observer) => instance.observe(session, e, () => ({ measure: () => ({ nodes }) }))
  return { make, run, first, file, observer, answer, add, disabled, events, nodes }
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

test('parallel arms use a frozen pre-request plan and survive restart independently', t => {
  const f = fixture(t, { prepare: true })
  const before = structuredClone(f.events)
  f.run(f.first)
  const c = f.observer.report().comparison
  assert.equal(c.prepared, 1)
  assert.equal(c.eligible, 1)
  assert.equal(c.after.accuracyPct, null)
  assert.equal(c.after.decisions, 0)
  assert.equal(c.idle.decisions, 1)
  assert.equal(c.idle.accuracyPct, 100)
  assert.equal(c.value.fn, 1)
  assert.equal(c.value.decisions, 0)
  assert.deepEqual(f.events, before)
  const next = f.make()
  const e = f.answer(9000)
  f.run(e, next)
  f.run(e, next)
  const paired = next.report().comparison
  assert.equal(paired.after.rebuild, 9000 - 1000 - 2 * 1672)
  assert.equal(paired.idle.rebuild, 0)
  for (const k of ['after', 'idle', 'value']) assert.equal(paired[k].requests, 2)
  assert.doesNotMatch(readFileSync(f.file, 'utf8'), /private-url|secret-id|toolCallId/)
})

test('warm false alarm loss includes restore cost and excludes previously retained savings', t => {
  const f = fixture(t, { prepare: true, reads: 9000 })
  f.run(f.first)
  const c = f.observer.report().comparison
  assert.equal(c.idle.fp, 1)
  assert.equal(c.idle.accuracyPct, 0)
  assert.equal(c.value.tn, 1)
  assert.equal(c.after.decisions, 0)
  const { idle } = JSON.parse(readFileSync(f.file, 'utf8')).rows[0].parallel
  assert.equal(idle.falsePremium, idle.premium)
  assert.equal(idle.falseLoss, idle.premium - idle.gross + 0.1 * idle.restore)
  assert.ok(idle.falseLoss > 0)
})

test('no retrospective prediction after missed preflight, interrupted step or short gap', t => {
  for (const options of [{}, { prepare: true, gap: 1000 }, { prepare: true, retry: true }]) {
    const f = fixture(t, options)
    if (options.retry) f.run(f.answer(0))
    else f.run(f.first)
    const c = f.observer.report().comparison
    assert.equal(c.eligible, 0)
    assert.equal(c.idle.predictions, 0)
    assert.equal(c.value.accuracyPct, null)
  }
})

test('legacy rows are readable but excluded from paired estimates', t => {
  const f = fixture(t)
  f.run(f.first)
  const data = JSON.parse(readFileSync(f.file, 'utf8'))
  assert.equal(data.rows[0].parallel, undefined)
  const restored = f.make().report()
  assert.equal(restored.requests, 1)
  assert.equal(restored.comparison.after.requests, 0)
  assert.equal(restored.storageError, false)
})

test('value arm learns only from earlier eligible turns and charges a batch once', t => {
  const f = fixture(t, { prepare: true })
  f.run(f.first)
  for (let i = 1; i <= 2; i++) {
    const at = f.first.time + i * 3600001
    f.add('turn/end', { reason: { kind: 'completed' } }, at - 3600001)
    f.add('turn/start', {}, at)
    f.add('step/start', {}, at)
    f.run(f.add('user/message', { source: { kind: 'schedule' } }, at))
    f.run(f.answer(0, [], true))
  }
  const c = f.observer.report().comparison
  assert.equal(c.value.fn, 2)
  assert.equal(c.value.tp, 1)
  assert.equal(c.value.accuracyPct, 33.33)
  assert.equal(c.idle.decisions, 1)
  assert.equal(c.after.decisions, 1)
})
