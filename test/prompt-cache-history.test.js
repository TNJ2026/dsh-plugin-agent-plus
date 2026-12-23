import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ledger } from '../lib/prompt-cache/ledger.js'

const request = { sessionId: 'private-id', snapshot: 'secret', model: 'flash', provider: 'test',
  rate: { read: 0.04, input: 2, write: 2, output: 8, fee: 0, version: 'a' } }
const u = { inputTokens: 10, outputTokens: 1, cacheReadTokens: 90 }
function profile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cache-history-'))
  t.after(() => rmSync(dir, { recursive: true }))
  mkdirSync(join(dir, 'personal-context'))
  return { dir, file: join(dir, 'personal-context/prompt-cache-v1.json') }
}
test('calendar windows survive reload, isolate currencies and exclude private fields', t => {
  const { dir, file } = profile(t)
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-17T15:59:59Z') })
  const book = ledger(dir, 'CNY')
  book.charge(request, 'normal', 'monitor', u)
  t.mock.timers.tick(1000)
  book.charge({ ...request, model: 'pro' }, 'cache_warm', 'late', u)
  book.charge(request, 'normal', 'failed', undefined)
  book.flush()
  assert.doesNotMatch(readFileSync(file, 'utf8'), /private-id|secret|sessionId|snapshot/)
  assert.equal(ledger(dir, 'USD').report().periods[30].models.length, 0)
  const restored = ledger(dir, 'CNY')
  const { periods, recent } = restored.report()
  assert.deepEqual(recent, [])
  assert.equal(periods[1].totals.normal.unknownUsage, 1)
  assert.equal(periods[1].totals.normal.measuredPromptTokens, 0)
  assert.equal(periods[7].totals.normal.measuredPromptTokens, 100)
  assert.equal(periods[7].totals.cache_warm.estimatedCost, 0.0000316)
  assert.equal(periods[7].models.length, 2)
  assert.equal(periods[7].daily.at(-1).date, '2026-12-18')
  t.mock.timers.tick(6 * 86400000)
  assert.equal(restored.report().periods[7].totals.normal.requests, 1)
  t.mock.timers.tick(24 * 86400000)
  assert.equal(restored.report().periods[30].models.length, 0)
  restored.flush()
  assert.equal(readFileSync(file, 'utf8'), '[]')
})
test('unreadable history is preserved and live usage remains visible', t => {
  const { dir, file } = profile(t)
  writeFileSync(file, 'bad')
  const book = ledger(dir)
  book.charge(request, 'normal', 'monitor', u)
  assert.equal(book.report().storageError, true)
  assert.equal(book.report().periods[1].totals.normal.requests, 1)
  assert.equal(readFileSync(file, 'utf8'), 'bad')
})

test('baseline uses ordinary input price and original output and fee, excluding unpriced and legacy rows', t => {
  const { dir, file } = profile(t)
  const book = ledger(dir)
  book.charge(request, 'normal', 'monitor', u)
  book.flush()
  const [old] = JSON.parse(readFileSync(file))
  for (const key of ['baseline','comparedCost','compared']) delete old[key]
  writeFileSync(file, JSON.stringify([old]))
  const fresh = ledger(dir)
  fresh.charge({ ...request, rate: { ...request.rate, fee: 1, write: 3 } }, 'normal', 'monitor',
    { ...u, cacheWriteTokens: 10 }, { changes: ['tools'] })
  fresh.charge({ ...request, rate: undefined }, 'normal', 'monitor', u)
  fresh.charge(request, 'cache_warm', 'late', u)
  fresh.flush()
  const { normal, cache_warm } = ledger(dir).report().periods[30].totals
  assert.equal(normal.requests, 3)
  assert.equal(normal.compared, 1)
  assert.equal(normal.baseline, 1.000228)
  assert.equal(normal.comparedCost, 1.0000616)
  assert.equal(normal.change_tools, 1)
  assert.equal(cache_warm.compared, 0)
})

test('session totals span models, account for warm costs and isolate anonymous historical rows', t => {
  const { dir, file } = profile(t)
  const book = ledger(dir)
  book.charge(request, 'normal', 'monitor', u)
  book.charge({ ...request, model: 'pro' }, 'normal', 'monitor', u)
  book.charge(request, 'cache_warm', 'late', u)
  book.charge({ ...request, sessionId: 'second-private', rate: undefined }, 'normal', 'monitor', u)
  book.charge({ ...request, sessionId: undefined }, 'normal', 'monitor', u)
  book.flush()
  const { sessions, totals } = ledger(dir).report().periods[30]
  assert.equal(sessions.length, 3)
  assert.equal(sessions[0].requests, 3)
  assert.equal(sessions[0].read, 180)
  assert.equal(sessions[0].input, 200)
  assert.equal(sessions[0].saved.toFixed(7), '0.0003212')
  assert.equal(sessions[1].key, 'legacy')
  assert.equal(sessions[2].saved, null)
  assert.equal(totals.normal.requests, 4)
  book.flush()
  assert.doesNotMatch(readFileSync(file, 'utf8'), /private|secret|sessionId/)
})

test('historical compression and forecast journals are left untouched by monitoring', t => {
  const { dir } = profile(t)
  const paths = ['prompt-compression-v1.json', 'prompt-followups-v1.json', 'prompt-calibration-v1.json']
  for (const file of paths) writeFileSync(join(dir, 'personal-context', file), 'historical data')
  const book = ledger(dir, 'CNY')
  book.charge(request, 'normal', 'monitor', u)
  book.flush()
  assert.equal(Object.hasOwn(book.report(), 'compression'), false)
  for (const file of paths) assert.equal(readFileSync(join(dir, 'personal-context', file), 'utf8'), 'historical data')
})

test('history settings apply live without persisting paused requests', t => {
  const { dir } = profile(t)
  const values = { cacheHistory: false, cacheBySession: false }
  let retention = 7
  const book = ledger(dir, 'CNY', { enabled: k => values[k], option: () => retention })
  book.charge(request, 'normal', 'monitor', u)
  book.charge(request, 'compaction', 'compact-done', u)
  book.flush()
  assert.equal(book.report().periods, undefined)
  const restored = ledger(dir, 'CNY')
  assert.equal(restored.report().periods[1].totals.normal.requests, 0)
  assert.equal(restored.report().periods[1].totals.compaction.requests, 0)
  values.cacheHistory = true
  book.charge(request, 'normal', 'monitor', u)
  assert.deepEqual(Object.keys(book.report().periods), ['1', '7'])
  assert.equal(book.report().periods[1].sessions, undefined)
  values.cacheBySession = true
  retention = 90
  assert.equal(book.report().periods[90].sessions[0].key, 'legacy')
  book.flush()
})
