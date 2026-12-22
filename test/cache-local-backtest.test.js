import test from 'node:test'
import assert from 'node:assert/strict'
import {simulate,summarize} from '../scripts/cache-local-backtest.mjs'

const rate={input:1,read:0.02,write:1,output:4,fee:0,version:'test'}
const call={rate,usage:{inputTokens:128,cacheReadTokens:70000}}
const r={...call,at:1000,id:'root',input:70128,context:73000,span:50000,
  cuts:[{head:18000,span:50000}],samples:[],activity:8,predicted:8,
  next:[call,call,call],completed:[call,call],until:31000}

test('matched control changes only the summary cost and rebuilds once across tool calls',()=>{
  const cloud=simulate([r],{mode:'cloud'}).details[0]
  const local=simulate([r],{mode:'matched'}).details[0]
  assert.ok(cloud.summary>0)
  assert.equal(local.summary,0)
  assert.equal(local.rebuild,cloud.rebuild)
  assert.ok(Math.abs(local.rebuild-2640*0.98/1e6)<1e-12)
  assert.ok(Math.abs(local.net-cloud.net-cloud.summary)<1e-12)
  assert.ok(Math.abs(local.gross-2*(50000-640)*0.02/1e6)<1e-12)
})

test('local history and time limits are enforced, no future use is needed for admission',()=>{
  assert.equal(simulate([r],{window:51535}).details.length,0)
  assert.equal(simulate([r],{window:51536}).details.length,1)
  assert.equal(simulate([r],{delay:30000}).stats.cancelled,1)
  const result=simulate([{...r,completed:[],next:[]},r])
  assert.equal(result.details.length,1)
  assert.equal(result.details[0].net,0)
  assert.equal(summarize(result).noReturn,1)
  assert.equal(simulate([{...r,context:500000}],{mode:'matched'}).details.length,0)
})

test('measured extraction changes replacement length after admission and groups repeated sessions',()=>{
  const extractions=new Map([['root/1000',{units:256,seconds:1}]])
  const result=simulate([r],{extractions})
  assert.ok(result.details[0].net>simulate([r]).details[0].net)
  const report=summarize({stats:{},details:[...result.details,...result.details]})
  assert.equal(report.sessions,1)
  assert.equal(report.withoutBest,0)
  assert.equal(simulate([r],{extractions:new Map()}).details.length,0)
})
