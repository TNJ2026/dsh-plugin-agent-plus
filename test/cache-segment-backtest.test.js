import test from 'node:test'
import assert from 'node:assert/strict'
import { prefixCuts, chooseSegment, segments } from '../scripts/cache-segment-backtest.mjs'

const rate = {read:0.02,input:1,write:1,output:4,fee:0,version:'fixture'}
const call = {rate,usage:{cacheReadTokens:120000,inputTokens:100}}
const row = {...call,id:'root',at:1,input:120100,context:121000,span:100000,activity:9,predicted:9,
  cuts:[{head:10000,span:60000},{head:10000,span:100000}],next:[call],completed:Array(9).fill(call)}

test('cuts preserve system, tool group, final reply and header overhead',()=>{
  const events = ['system/message','assistant/message','tool/result','assistant/message'].map(type=>({type}))
  const nodes = events.map((_,seq)=>({seq,tokens:100}))
  const cuts = prefixCuts({eventAt:i=>events[i]},{nodes,surfaceTokens:400,totalTokens:600},(_,seq)=>seq!==1)
  assert.equal(cuts.length,1)
  assert.equal(cuts[0].head,300)
  assert.equal(cuts[0].span,200)
})

test('segment choice includes margin and peak cold price, regardless of prior hits',()=>{
  assert.equal(chooseSegment(row,71023),undefined)
  assert.equal(chooseSegment(row,71024).span,60000)
  assert.equal(chooseSegment(row,200000).span,60000)
  assert.equal(chooseSegment({...row,rate:{...rate,input:2}},200000),undefined)
  assert.equal(chooseSegment(row,71024,0).estimate.breakEven,null)
})

test('tail rebuild can reverse a win, no lookahead in admission and no overlapping charges',()=>{
  const r = segments([row,row],80000)
  assert.equal(r.attempts,1)
  assert.equal(r.details[0].tail,50000)
  assert.ok(r.net>0 && r.net-r.tail<0)
  assert.equal(r.wins,0)
  const none = segments([{...row,next:[],completed:[]}],80000)
  assert.equal(none.attempts,1)
  assert.equal(none.net,-none.cost)
  assert.equal(none.tail,0)
  assert.equal(segments([row],Infinity,{whole:true}).attempts,0)
  assert.equal(segments(Array.from({length:8},(_,id)=>({...row,id})),80000).attempts,6)
})
