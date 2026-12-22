import test from 'node:test'
import assert from 'node:assert/strict'
import {parts,account,totals,report} from '../scripts/cache-input-backtest.mjs'

const rate={version:'test',input:1,write:1,read:0.02,output:4,fee:0}
const usage={inputTokens:2000,cacheReadTokens:8000,outputTokens:50}

test('attribute the cached prefix exactly once and charge transition once',()=>{
  const book=totals(),changed=new Map()
  const nodes=[{group:'system',size:1000},{group:'tools',size:2000},{group:'other',size:7000}]
  account(book,nodes,usage,rate,changed)
  assert.equal(book.metrics.tools.reads,2000)
  assert.equal(book.metrics.other.reads,5000)
  const reset=book.metrics.tools20.reset
  assert.ok(Math.abs(reset-6600*0.98/1e6)<1e-12)
  account(book,nodes,usage,rate,changed)
  assert.equal(book.metrics.tools20.reset,reset)
  assert.equal(book.metrics.combined.tokens,1200)
  const {metrics}=report([book])
  assert.equal(metrics.system.tokens+metrics.tools.tokens+metrics.other.tokens,20000)
})

test('only identical successful text results in the same tool qualify for references',()=>{
  const events=['a','b','a','a','a'].map((id,i)=>({type:'tool/result',data:{message:{
    toolCallId:id,isError:i===3,content:[{type:i===4?'image':'text',text:'private'}]}}}))
  const nodes=events.map((_,seq)=>({seq,tokens:2000}))
  const rows=parts({nodes,surfaceTokens:10000,totalTokens:10000},i=>events[i],new Map([['a','bash'],['b','read']]))
  assert.equal(rows.filter(r=>r.duplicate).length,1)
  const book=totals()
  account(book,rows,usage,rate,new Map())
  assert.equal(book.metrics.exactRepeat.tokens,1936)
  assert.equal(book.metrics.combined.tokens,1936)
  assert.doesNotMatch(JSON.stringify(report([book])),/private/)
})

test('freeze the first reduction across replays and count full reread risk once',()=>{
  const book=totals(),plans=new Map(),changed=new Map()
  const nodes=[{seq:1,group:'results',size:1,text:true,family:'web_fetch'}]
  account(book,nodes,usage,rate,changed,plans)
  account(book,nodes,{...usage,inputTokens:12000},rate,changed,plans)
  assert.equal(book.metrics.limit4096.tokens,3*(10000-4096))
  assert.equal(book.metrics.web_fetch.results,1)
  assert.equal(book.metrics.web_fetch.refetch,0.01)
  assert.equal(book.metrics.combined.tokens,book.metrics.web_fetch.tokens)
})
