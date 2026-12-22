import test from 'node:test'
import assert from 'node:assert/strict'
import {windows, compare, score} from '../scripts/cache-expiry-backtest.mjs'

const start = Date.parse('2026-12-19T00:00:00Z')
const hour = 3600000
const t = {provider:'deepseek-official',model:'deepseek-flash',sessionId:'s',
  context:40000,cuts:[{head:8000,span:31000}],usage:{inputTokens:1000,cacheReadTokens:39000},
  turn:start-10000,time:start-10,end:start,until:start+hour}
const rate = {input:1,read:0.02,output:4,write:1,fee:0}
const first = {...t,rate,start:start+hour+10,time:start+hour+100,usage:{inputTokens:40000,cacheReadTokens:0}}
const later = {...t,turn:start+hour,time:first.time,end:first.time+10,until:Infinity,usage:first.usage,rate}
const session = {turns:[t,later],calls:[first],boundaries:[]}
const run = (mode,s=session)=>windows([s],start+30*hour,hour,mode)

test('after-miss observation cannot claim the already paid first turn',()=>{
  const [r] = run('after')
  assert.equal(r.at,later.end+30000)
  assert.equal(r.next,undefined)
  assert.equal(score(r).net,-score(r).cost)
  assert.equal(run('after',{...session,calls:[{...first,usage:t.usage}]}).length,0)
  assert.equal(run('after',{...session,turns:[t,{...later,until:later.end+100}]}).length,0)
})

test('return admission ignores future usage, excludes resets, and bills first turn once',()=>{
  const [r] = run('return')
  const [warm] = run('return',{...session,calls:[{...first,usage:t.usage}]})
  assert.equal(compare([warm]).attempts,compare([r]).attempts)
  assert.deepEqual(score(r),score({...r,completed:[]}))
  assert.ok(score(warm).net<score(r).net)
  assert.ok(score(warm,'expired').net<0)
  assert.equal(run('return',{...session,boundaries:[start+10]}).length,0)
  assert.equal(run('return',{...session,calls:[{...first,model:'changed'}]}).length,0)
  assert.equal(windows([session],start+2*hour,hour,'return')[0].mature,false)
})

test('timer loses summary cost on abandonment; attribution and both budgets are bounded',()=>{
  const [r] = run('timer')
  assert.equal(r.at,later.end+hour)
  assert.equal(compare([r]).noReturn,1)
  assert.equal(compare([r,r]).overlap,1)
  assert.equal(compare([{...r,context:500000}]).blocked,1)
  const many = Array.from({length:30},(_,id)=>({...r,id}))
  const result = compare(many)
  assert.ok(result.attempts>0 && result.blocked>0)
  assert.ok(result.cost<=0.50)
})
