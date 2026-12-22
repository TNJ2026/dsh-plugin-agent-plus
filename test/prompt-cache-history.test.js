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

test('compression tracks real followups across midnight and restart without leaking session data', t => {
  const { dir } = profile(t)
  t.mock.timers.enable({ apis:['Date'], now:Date.parse('2026-12-17T15:59:59Z') })
  const book = ledger(dir,'CNY')
  const paid = book.charge(request,'compaction','compact-done',u,
    { inputTokens:32000, removed:30000, followups:8, early:true, snapshot:'secret' })
  book.record(request,'compact-cancelled',{cause:'input'})
  book.flush()
  t.mock.timers.tick(2000)
  const restored = ledger(dir,'CNY')
  const call = {...request,started:Date.now()}
  restored.tracking.follow({...call,sessionId:'other'},u,'stop')
  restored.tracking.follow(call,u,'tool-calls')
  restored.tracking.follow(call,u,'stop')
  restored.tracking.follow(call,{...u,inputTokens:5000},'stop')
  restored.flush()
  const { rows,periods } = ledger(dir,'CNY').report().compression
  assert.equal(rows.length,2)
  assert.equal(rows[0].cause,'input')
  assert.equal(rows[1].actual,2)
  assert.equal(rows[1].paidAt,1)
  assert.equal(rows[1].reduction,30000)
  assert.equal(periods[1].attempts,0)
  assert.equal(periods[7].recovered,1)
  assert.ok(Math.abs(periods[7].net - (2*30000*0.04/1e6 - 10*1.96/1e6 - paid))<1e-12)
  assert.doesNotMatch(readFileSync(join(dir,'personal-context','prompt-compression-v1.json'),'utf8'),/private-id|secret|sessionId|snapshot/)
  assert.equal(ledger(dir,'USD').report().compression.rows.length,0)
  t.mock.timers.tick(30*86400000)
  assert.equal(restored.report().compression.rows.length,0)
})

test('new compaction and route changes end attribution; unpriced failures block aggregate net', t => {
  const {dir}=profile(t)
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-18T04:00:00Z') })
  const book=ledger(dir,'CNY')
  const done=()=>book.charge(request,'compaction','compact-done',u,{inputTokens:1000,removed:500})
  done()
  t.mock.timers.tick(1)
  const call={...request,started:Date.now()}
  book.tracking.follow(call,u,'stop')
  t.mock.timers.tick(30)
  done()
  // A late result from before the second compaction cannot close its tracking window.
  book.tracking.follow({...call,model:'other'},u,'stop')
  assert.deepEqual(book.report().compression.rows.map(r=>r.active),[true,false])
  t.mock.timers.tick(1)
  book.tracking.follow({...request,model:'other',started:Date.now()},u,'stop')
  assert.ok(book.report().compression.rows.every(r=>!r.active))
  t.mock.timers.tick(1)
  book.tracking.follow({...request,started:Date.now()},u,'stop')
  book.charge(request,'compaction','compact-failed',undefined)
  const {rows,periods}=book.report().compression
  assert.deepEqual(rows.map(r=>r.actual),[0,0,1])
  assert.equal(periods[1].attempts,3)
  assert.equal(periods[1].completed,2)
  assert.equal(periods[1].net,null)
  assert.ok(rows.every(r=>!r.active))
})

test('broken decision journal leaves billing intact and never overwrites invalid data', t => {
  const {dir}=profile(t)
  const path=join(dir,'personal-context','prompt-compression-v1.json')
  writeFileSync(path,'broken')
  const book=ledger(dir,'CNY')
  book.record(request,'compact-short')
  assert.equal(book.report().compression.storageError,true)
  assert.equal(book.report().storageError,false)
  assert.equal(readFileSync(path,'utf8'),'broken')
})

test('observe decisions overlap independently across restart, charge one rebuild and never affect spend', t => {
  const { dir } = profile(t)
  t.mock.timers.enable({ apis:['Date'], now:Date.parse('2026-12-17T15:59:59Z') })
  const book = ledger(dir,'CNY')
  const detail = { simulate:true, expected:0.002, removed:100, replacement:640 }
  book.record(request,'compact-short',detail)
  t.mock.timers.tick(2000)
  const call = { ...request, started:Date.now() }
  book.tracking.follow({ ...call, sessionId:'different' },u,'stop')
  book.tracking.follow(call,u,'tool-calls')
  book.tracking.follow(call,u,'stop')
  book.record(request,'compact-observe',detail)
  book.flush()
  const restored = ledger(dir,'CNY')
  restored.tracking.follow(call,{...u,cacheReadTokens:400},'stop')
  restored.flush()
  const { rows, periods } = ledger(dir,'CNY').report().compression
  assert.deepEqual(rows.map(r=>[r.actual,r.simulation.requests,r.simulation.reads]),[[1,1,400],[2,3,580]])
  assert.equal(rows[1].simulation.rebuild,640*(2-0.04)/1e6)
  assert.ok(Math.abs(rows[1].simulation.net - (190*0.04/1e6-640*1.96/1e6-0.002))<1e-12)
  assert.equal(periods[7].net,null)
  assert.equal(restored.report().totals.compaction.requests,0)
  assert.ok(rows.every(r=>r.net===null && !r.sent))
  t.mock.timers.tick(86400000-2000)
  restored.tracking.follow({...call,started:Date.now()},u,'stop')
  assert.deepEqual(restored.report().compression.rows.map(r=>[r.actual,r.simulation.status]),[[2,'pending'],[2,'complete']])
  restored.tracking.close(request.sessionId)
  restored.flush()
  assert.deepEqual(ledger(dir,'CNY').report().compression.rows.map(r=>r.simulation.status),['closed','complete'])
})

test('simulation handles unknown usage, missing estimates, model changes and old records', t => {
  const book = ledger(profile(t).dir,'CNY')
  book.record(request,'compact-short')
  book.record(request,'compact-service',{simulate:true})
  book.record(request,'compact-observe',{simulate:true,expected:0.01,removed:90,replacement:30})
  const call = {...request,started:Date.now()}
  const initial = book.report().compression.rows
  assert.equal(initial[0].simulation.net,-0.01)
  assert.equal(initial[1].simulation.net,null)
  assert.equal(initial[2].simulation,undefined)
  book.tracking.follow(call,undefined,'stop')
  book.tracking.follow({...call,model:'other'},u,'stop')
  book.tracking.follow(call,u,'stop')
  const [r] = book.report().compression.rows
  assert.equal(r.actual,1)
  assert.equal(r.simulation.status,'closed')
  assert.equal(r.simulation.incomplete,true)
  assert.equal(r.simulation.net,null)
})

test('history settings apply live without persisting paused requests while retaining compression records', t => {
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
  assert.equal(restored.report().compression.rows.length, 1)
  values.cacheHistory = true
  book.charge(request, 'normal', 'monitor', u)
  assert.deepEqual(Object.keys(book.report().periods), ['1', '7'])
  assert.equal(book.report().periods[1].sessions, undefined)
  values.cacheBySession = true
  retention = 90
  assert.equal(book.report().periods[90].sessions[0].key, 'legacy')
  book.flush()
})
