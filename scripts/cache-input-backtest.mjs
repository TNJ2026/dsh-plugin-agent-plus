// Read-only cost attribution. No prompt text, arguments, paths or IDs in output.
import {execFileSync} from 'node:child_process'
import {readdirSync} from 'node:fs'
import {createRequire} from 'node:module'
import {homedir} from 'node:os'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {deepseekPrice} from '../lib/prompt-cache/deepseek-pricing.js'
import {tokens} from '../lib/prompt-cache/ledger.js'
import {cost} from '../lib/prompt-cache/economics.js'

const groups=['tools','system','results','other']
const families=['bash','read','web_search','web_fetch','job_output','otherTools']
const strategies=[...families,'tools20','system20','exactRepeat','limit4096','limit8192','combined']
const counter=()=>({tokens:0,reads:0,cost:0,reset:0,affected:0,results:0,refetch:0})
export function totals(){
  return {requests:0,input:0,read:0,cost:0,outputCost:0,unmapped:0,
    metrics:Object.fromEntries([...groups,...strategies].map(k=>[k,counter()]))}
}

// Keep complete first results and match only successful, identical text
// from the same tool while the source is still on the visible surface.
export function parts(measured,eventAt,names){
  const out=[],seen=new Set()
  for(const n of measured.nodes){
    const e=eventAt(n.seq)
    let group='other', duplicate=false, text=false, family
    if(e.type==='system/message') group='system'
    if(e.type==='tool/result'){
      group='results'
      const m=e.data.message
      const name=names.get(m.toolCallId)
      family=families.includes(name)?name:'otherTools'
      text=!!name && !m.isError && m.content.length>0 && m.content.every(p=>p.type==='text')
      if(text){
        const key=JSON.stringify([name,m.content.map(p=>p.text)])
        duplicate=seen.has(key)
        seen.add(key)
      }
    }
    out.push({group,size:n.tokens,duplicate,text,family,seq:n.seq})
  }
  // DSH's unanchored meter prices tool declarations outside surface nodes.
  const tools=measured.totalTokens-measured.surfaceTokens
  const head=out[0]?.group==='system'?1:0
  out.splice(head,0,{group:'tools',size:tools})
  return out
}

// Calibrate the heuristic node lengths to provider input. Assume a contiguous
// cached prefix; output costs are unchanged. Each scenario is independent.
export function account(book,nodes,u,rate,changed,plans=new Map()){
  const input=u.inputTokens+u.cacheReadTokens+(u.cacheWriteTokens??0)
  const size=nodes.reduce((s,n)=>s+n.size,0)
  if(!size||!input){book.unmapped++;return}
  const full=rate.input, hit=rate.read
  if(u.cacheWriteTokens && full!==rate.write) throw new Error('different cache write price')
  book.requests++
  book.input+=input
  book.read+=u.cacheReadTokens
  book.cost+=cost(rate,{...u,outputTokens:0})-rate.fee
  book.outputCost+=rate.output*u.outputTokens/1e6+rate.fee
  const counts=new Set(),removedReads=new Map()
  let position=0,units=0
  for(const node of nodes){
    units+=node.size
    const end=Math.round(units*input/size)
    const length=end-position
    const read=Math.max(0,Math.min(end,u.cacheReadTokens)-position)
    const n=book.metrics[node.group]
    n.tokens+=length
    n.reads+=read
    n.cost+=(read*hit+(length-read)*full)/1e6
    // Freeze reductions on first appearance. A later provider usage anchor
    // changes our estimate of token density, never the historical payload.
    const fresh=node.text && length>0 && !plans.has(node.seq)
    if(fresh) plans.set(node.seq,length)
    const initial=plans.get(node.seq)
    const cap=limit=>node.text && initial>limit ? Math.floor(length*(1-limit/initial)):0
    const dup=node.duplicate && initial>=256?cap(64):0
    const tools=node.group==='tools'?Math.floor(length/5):0
    const system=node.group==='system'?Math.floor(length/5):0
    const cuts={tools20:tools,system20:system,exactRepeat:dup,limit4096:cap(4096),
      limit8192:cap(8192),combined:tools+system+Math.max(dup,cap(4096))}
    if(node.family) cuts[node.family]=cap(4096)
    for(const key of strategies){
      const cut=cuts[key]
      if(!cut) continue
      const s=book.metrics[key]
      // Contract the end of the block. Never count a duplicate twice.
      const cached=Math.max(0,read-(length-cut))
      if(fresh) {
        s.results++
        // Sensitivity: one immediate full reread at the original input rate.
        // Additional tool-turn and output charges would reduce the gain further.
        s.refetch+=length*full/1e6
      }
      s.tokens+=cut
      s.reads+=cached
      s.cost+=(cached*hit+(cut-cached)*full)/1e6
      counts.add(key)
      removedReads.set(key,(removedReads.get(key)??0)+cached)
      if(!changed.has(key)) changed.set(key,position)
    }
    position=end
  }
  for(const key of counts){
    const s=book.metrics[key]
    s.affected++
    const marker=changed.get(key)
    if(typeof marker==='number'){
      const suffix=Math.max(0,u.cacheReadTokens-marker)
      // Exclude tokens removed on this request from the rewarm premium.
      s.reset+=Math.max(0,suffix-removedReads.get(key))*(full-hit)/1e6
      changed.set(key,true)
    }
  }
}

export function analyze(events,meter){
  const h=events[0]
  if(h?.type!=='session'||h.origin||h.delegationDepth||h.isSeeded) return
  const book=totals(),names=new Map(),changed=new Map(),plans=new Map()
  // Suppress usage anchors to separate schema cost from message sizes.
  const session={eventAt(seq){
    const e=events[seq+1]
    return e.type==='assistant/message'?{...e,data:{...e.data,usage:undefined}}:e
  }}
  let start,route
  for(const e of events){
    if(e.type==='step/start') start=e.time
    if(e.type==='model/selection'||e.type==='compaction/summary') changed.clear()
    if(e.type!=='assistant/message') continue
    const {message,stream}=e.data
    const {provider,model}=message.source
    const rate=Number.isFinite(start)&&deepseekPrice(provider,model,start)
    const u=tokens(e.data.usage)
    if(rate && u?.cacheReadTokens!=null && ['stop','tool-calls','max-tokens'].includes(stream?.at(-1)?.chunk?.reason?.kind)){
      if(route!==model) changed.clear()
      route=model
      session.seq=e.seq
      const nodes=parts(meter.measure(session),session.eventAt,names)
      account(book,nodes,u,rate,changed,plans)
    }
    for(const c of message.content) if(c.type==='tool-call') names.set(c.id,c.name)
  }
  return book
}

const money=n=>n.toFixed(2)
export function report(books){
  const sum=f=>books.reduce((v,b)=>v+f(b),0)
  const input=sum(b=>b.input)
  const price=sum(b=>b.cost)
  const metrics={}
  for(const k of [...groups,...strategies]){
    const field=f=>sum(b=>b.metrics[k][f])
    const value=field('cost')
    const contributions=books.map(b=>b.metrics[k].cost)
    metrics[k]={tokens:field('tokens'),sharePct:input?+(100*field('tokens')/input).toFixed(2):null,
      reads:field('reads'),inputValue:money(value),costPct:price?+(100*value/price).toFixed(2):null,
      sessions:contributions.filter(n=>n>0).length,...(strategies.includes(k)?{
        requests:field('affected'),results:field('results'),refetchCost:money(field('refetch')),
        afterRefetch:money(value-field('reset')-field('refetch')),reset:money(field('reset')),afterReset:money(value-field('reset')),
        withoutBest:money(value-Math.max(0,...contributions))}: {})}
  }
  return {requests:sum(b=>b.requests),unmapped:sum(b=>b.unmapped),input,reads:sum(b=>b.read),
    inputCost:money(price),outputCost:money(sum(b=>b.outputCost)),metrics}
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const root=process.argv[2]??join(homedir(),'.dsh/sessions')
  const files=readdirSync(root,{recursive:true}).filter(f=>f.endsWith('.jsonl.zstd'))
  const file=resolve(process.env.DSH_ROOT??'../deepseek-harness','packages/llm/token-meter/lib/index.js')
  const {TokenMeter}=await import(file)
  const {Context}=await import(createRequire(file).resolve('@deepseek-ai/cordis'))
  const ctx=new Context(),meter=new TokenMeter(ctx),books=[]
  let failures=0
  try{
    for(const f of files){
      try{
        const data=execFileSync('zstd',['-dc','--',join(root,f)],{encoding:'utf8',maxBuffer:128*1024*1024,stdio:['ignore','pipe','pipe']})
        const book=analyze(data.trimEnd().split('\n').map(s=>JSON.parse(s)),meter)
        if(book) books.push(book)
      }catch{failures++}
    }
  }finally{await ctx.fiber.dispose()}
  if(failures) throw new Error(failures+' unreadable traces')
  console.log(JSON.stringify({files:files.length,failures,roots:books.length,sources:books.filter(b=>b.requests).length,...report(books)},null,2))
}
