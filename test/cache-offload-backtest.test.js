import test from 'node:test'
import assert from 'node:assert/strict'
import { locate, previewCalls, priceEdit, replay } from '../scripts/cache-offload-backtest.mjs'

const rate = { input: 1, read: 0.02, output: 4 }
const tools = [1, 2, 3].map(seq => ({ seq, family: 'read', start: seq * 2000, length: 2000, text: true }))
const call = (gap = 0, reads = 9000, epoch = 1) => ({ tools, rate, input: 10000, reads, gap, epoch })

test('calibrate tools to total input without moving the starting prefix', () => {
  assert.deepEqual(locate([{ size: 1 }, { size: 2, group: 'results', text: false, seq: 4 }],
    100, new Map([[4, 'bash']])), [{ seq: 4, text: false, family: 'bash', start: 33, length: 67 }])
})

test('only retained hits from the earliest changed block need rebuilding', () => {
  const cuts = new Map([[1, 0.5], [2, 0.5]])
  const v = priceEdit(call(1, 5500), cuts, 4000)
  assert.equal(v.removed, 2000)
  assert.equal(v.cached, 1500)
  assert.equal(v.rebuild, 1000)
  assert.equal(v.premium, 980 / 1e6)
  assert.equal(priceEdit(call(1, 0), cuts, 2000).rebuild, 0)
})

test('protect last two, charge once, carry restored results, stop at epoch change', () => {
  const v = replay([call(), call(1), call(), call(0, 9000, 2)])
  assert.equal(v.results, 1)
  assert.equal(v.removed, 1872 * 2)
  assert.equal(v.rebuild, 7000 - 1872)
  assert.equal(v.carry, 1872 * rate.read / 1e6)
  assert.ok(v.reread > 0)
})

test('a measured miss cannot retroactively save its own input', () => {
  const calls = [call(), call(2, 0)]
  const config = { policy: 'after' }
  assert.equal(replay(calls, config).edits, 0)
  assert.equal(replay([...calls, call(0, 0, 2)], config).edits, 0)
  assert.equal(replay([...calls, call()], config).affected, 1)
  assert.equal(replay([call(), call(2), call()], config).edits, 0)
  assert.equal(replay(calls, { policy: 'oracle' }).edits, 1)
})

test('ignore non-text and unavailable tools, filter on triggering turn', () => {
  const start = { ...call(), tools: [{ ...tools[0], text: false }, ...tools.slice(1)] }
  assert.equal(replay([start, call(1)]).results, 0)
  assert.equal(replay([call(), { ...call(1), tools: tools.slice(1) }]).results, 0)
  const calls = [call(), { ...call(1, 0), scheduled: true }, call()]
  assert.equal(replay(calls, { scheduled: true, policy: 'after' }).results, 1)
  assert.equal(replay(calls, { family: 'web' }).results, 0)
})

test('preview removes only the cached portion of the discarded tail from reads', () => {
  const original = { ...call(1, 3500), tools: [{ ...tools[0], preview: 0.5 }, ...tools.slice(1)] }
  const [v] = previewCalls([original])
  assert.equal(v.input, 9000)
  assert.equal(v.reads, 3000)
  assert.equal(v.tools[1].start, 3000)
  assert.equal(original.tools[1].start, 4000)
})
