import test from 'node:test'
import assert from 'node:assert/strict'
import { compare, predictors, isolated, stress } from '../scripts/cache-offload-predict.mjs'

const rate = { input: 2, read: 0.04, output: 8 }
const tools = Array.from({ length: 4 }, (_, seq) => ({
  family: 'web_fetch', start: 5000 + seq * 5000, length: 5000, seq, text: true,
}))
function trace(reads) {
  let time = 0
  const call = (gap, hits) => ({ epoch: 1, scheduled: true, time: ++time, input: 50000, reads: hits, gap, tools, rate })
  return [call(0, 0), ...reads.flatMap(hit => [call(4, hit), call(0, 50000)])]
}

test('prediction cannot see return usage or future labels', () => {
  const inputs = []
  for (const hit of [0, 50000]) {
    const v = compare([trace([hit])], { policy: 'predict', predict: info => { inputs.push(info); return true } })
    assert.equal(v.predicted, 1)
    assert.equal(v.wrong, hit ? 1 : 0)
    assert.equal(v.rebuild, hit ? 35256 : 0)
  }
  assert.deepEqual(inputs[0], inputs[1])
  assert.deepEqual(inputs[0].history, [])
})

test('fallback waits for the next request, and cannot charge twice', () => {
  const calls = trace([0])
  const config = { policy: 'hybrid', predict: predictors.last }
  assert.equal(compare([calls.slice(0, 2)], config).edits, 0)
  const result = compare([calls], config)
  assert.equal(result.edits, 1)
  assert.equal(result.affected, 1)
  assert.equal(result.rebuild, 35256)
})

test('streak needs two earlier observations and resets on model change', () => {
  const calls = trace([0, 0, 50000])
  const config = { policy: 'predict', predict: predictors.streak }
  assert.equal(compare([calls], config).wrong, 1)
  for (const c of calls.slice(4)) c.epoch++
  assert.equal(compare([calls], config).predicted, 0)
})

test('isolated windows start without past cuts and warm stress reruns the control', () => {
  const calls = trace([0, 50000, 0])
  assert.deepEqual(isolated(calls).map(r => r.candidates), [2,2,2])
  const r = stress([calls])
  assert.equal(r.always.trials, 2)
  assert.equal(r.after.worstGain10, '0.00')
  assert.equal(compare([calls.map(c => ({ ...c, scheduled: false }))], { policy: 'idle' }).edits, 0)
})
