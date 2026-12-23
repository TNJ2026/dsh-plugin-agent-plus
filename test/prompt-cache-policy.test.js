import test from 'node:test'
import assert from 'node:assert/strict'
import { observeRead, earlyDecision } from '../scripts/cache-policy/tool-reads.js'
import { trace, replay, evaluate, reserveScenario } from '../scripts/cache-policy-backtest.mjs'
import { deepseekPrice } from '../lib/prompt-cache/deepseek-pricing.js'

const route = {provider:'deepseek-official',model:'deepseek-flash'}
const start = Date.parse('2026-12-07T00:00:00Z')
const day = 86400000
const usage = {cacheReadTokens:62976,inputTokens:296,outputTokens:368}
const rate = deepseekPrice(route.provider,route.model,start)
const sample = {id:'root',at:start,rate,usage,input:63272,context:63640,span:40782,
  samples:[44000,52000,62000],activity:6,predicted:5,next:[],completed:[]}

test('tool reads are bounded by completed turns and reset on route or idle gap',()=>{
  const state = {}
  const read = (kind,n,at=start,source=route) => observeRead(state,source,kind,n,at)
  for(let i=0;i<12;i++) read('tool-calls',i)
  assert.deepEqual(state.samples,[])
  read('stop',100)
  read('stop',100)
  assert.deepEqual(state.samples,[11,0])
  read('tool-calls',50000)
  read('stop',100,start+3600001)
  assert.deepEqual(state.samples,[0])
  read('tool-calls',50000,start+3600001)
  read('stop',100,start+3600001,{...route,model:'other'})
  assert.deepEqual(state.samples,[0])
})

test('one extra read cannot replace actual activity or cover two missing returns',()=>{
  const decision = (activityTurns,followups,breakEven,samples=sample.samples) =>
    earlyDecision({earlyMinTurns:6,earlyToolReads:true},{activityTurns,followups},
      {removed:40142,breakEven,benefit:1},samples)
  assert.equal(decision(6,5,6),undefined)
  assert.equal(decision(5,5,6),'inactive')
  assert.equal(decision(6,4,4),'inactive')
  assert.equal(decision(6,5,7),'inactive')
  assert.equal(decision(6,5,6,[50000,100,50000]),'inactive')
  assert.equal(decision(6,6,null),'uneconomic')
})

test('replay excludes children, interrupted windows and incomplete observation periods',()=>{
  const meter = {measure:()=>({nodes:[1,40782,1].map(tokens=>({tokens})),totalTokens:63640})}
  assert.equal(trace([{type:'session',origin:'subagent'}],'child',meter),undefined)
  const events = [{type:'session'}]
  for (const t of [start,start+5000,start+day]) {
    const add = (type,data) => events.push({seq:events.length-1,time:t,type,data})
    add('turn/start')
    add('step/start')
    add('assistant/message',{message:{source:route},usage,stream:[{chunk:{reason:{kind:'stop'}}}]})
    add('turn/end',{reason:{kind:'completed'}})
  }
  const session = trace(events,'test',meter)
  const {rows,interrupted,immature} = replay([session],start+day+60000)
  assert.deepEqual([interrupted,immature,rows.length],[1,1,1])
  assert.equal(rows[0].activity,1)
  assert.equal(rows[0].completed.length,1)
  assert.equal(rows[0].span,40782)
})

test('one charge per attribution window, no-return loss and independent budget guards',()=>{
  const run = (options={})=>evaluate([sample,{...sample,at:start+1000}],6,{earlyToolReads:true,...options})
  assert.equal(run({earlyToolReads:false}).attempts,0)
  assert.equal(run({budget:0.05}).attempts,0)
  assert.equal(run({dailyBudget:0.05}).attempts,0)
  assert.equal(run({spanFraction:0.9}).attempts,0)
  const result=run()
  assert.equal(result.attempts,1)
  assert.equal(result.overlapping,1)
  assert.equal(result.net,-result.cost)
  assert.ok(result.net<0)
})

test('break-even gate is observe-only, bounded, and independent of tool credit',()=>{
  function check(activityTurns,followups,breakEven,options={}) {
    const detail = {activityTurns,followups}
    const reason = earlyDecision({earlyMinTurns:6,earlyToolReads:true,mode:'observe',observeBreakEven:true,...options},
      detail,{removed:40142,breakEven,benefit:1},sample.samples)
    return [reason,detail.observedMinTurns,detail.toolReads]
  }
  assert.deepEqual(check(3,3,2),[undefined,3,undefined])
  assert.equal(check(2,4,2)[0],'inactive')
  assert.equal(check(4,3,4)[0],'inactive')
  assert.equal(check(5,5,6)[0],'inactive')
  assert.deepEqual(check(6,5,6),[undefined,6,1])
  assert.equal(check(6,6,8)[0],'followups')
  assert.equal(check(6,6,null)[0],'uneconomic')
  for (const option of [{mode:'auto'},{observeBreakEven:false},{expectedFollowups:4}]) {
    assert.deepEqual(check(4,4,4,option),['inactive',undefined,undefined])
  }
})

test('matched replay admits an earlier profitable window only within both budget limits',()=>{
  const call = {rate,usage}
  const row = {...sample,activity:4,predicted:4,span:62000,next:Array(6).fill(call),completed:Array(6).fill(call)}
  const dynamic = options=>evaluate([row],6,{observeBreakEven:true,...options})
  assert.equal(evaluate([row],6).attempts,0)
  assert.equal(dynamic().wins,1)
  assert.equal(dynamic({budget:0.05}).attempts,0)
  assert.equal(dynamic({dailyBudget:0.05}).attempts,0)
})

test('reserve discount applies only to known cache reads and keeps the cold bound',()=>{
  const cold = reserveScenario(sample,512,0)
  const warm = reserveScenario(sample,512,1)
  assert.equal(cold.reserve,cold.cold)
  assert.equal(warm.cold,cold.cold)
  assert.equal(warm.reserve,cold.cold-usage.cacheReadTokens*(rate.input-rate.read)/1e6)
  assert.deepEqual(reserveScenario({...sample,usage:{}},512,1),cold)
  for (const fraction of [-1,1.01,NaN]) assert.throws(()=>reserveScenario(sample,512,fraction),RangeError)
})

test('offline discounted admission exposes both job and daily full-miss risk; hard guard stays on by default',()=>{
  const rows = [sample,{...sample,id:'another'}]
  const options = {earlyToolReads:true,retention:0.9,budget:0.05,dailyBudget:0.10}
  assert.equal(evaluate(rows,6,options).attempts,0)
  const relaxed = evaluate(rows,6,{...options,enforceCold:false})
  assert.equal(relaxed.attempts,2)
  assert.equal(relaxed.unsafeJobs,2)
  assert.equal(relaxed.unsafeDays,1)
  assert.ok(relaxed.fullMiss < relaxed.stressNet && relaxed.stressNet < relaxed.net)
  assert.equal(evaluate(rows,6,{...options,budget:1,dailyBudget:0.05}).attempts,0)
})
