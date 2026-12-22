// Offline economic counterfactual; optional on-device extractive control.
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadSessions, replay, evaluate } from './cache-policy-backtest.mjs'
import { prefixCuts } from './cache-segment-backtest.mjs'
import { estimateCompaction, summaryReserve } from '../lib/prompt-cache/compaction.js'
import { earlyDecision } from '../lib/prompt-cache/tool-reads.js'

const day=86400000
const gate={mode:'observe',earlyMinTurns:6,earlyToolReads:true,observeBreakEven:true}
const premium = rate => Math.max(0,rate.input-rate.read,rate.write-rate.read)/1e6
const sum = (rows,key) => rows.reduce((n,r)=>n+r[key],0)

// Admit with information available at decision time. In matched mode keep
// cloud timing, threshold and reservations; only change who pays for inference.
export function simulate(rows,{mode='local',cap=512,window=Infinity,delay=0,headLoss=0,localCost=0,extractions}={}) {
  const active=new Map(), spent=new Map(), details=[]
  const stats={cancelled:0,tooLong:0,budget:0}
  for(const r of rows) {
    if(Math.min(r.input,r.context)<32000 || active.get(r.id)>r.at) continue
    const cut=r.cuts.at(-1)
    if(!cut) continue
    const e=estimateCompaction(r.rate,r.usage,r.span,cap,r.predicted)
    if(mode==='local') {
      // Keep protected instructions and tools outside the local history
      // summarizer. Reserve 1024 for its instructions and output separately.
      if(cut.span+1024+cap>window) {stats.tooLong++;continue}
      const cachedSpan=Math.min(cut.span,Math.max(0,r.usage.cacheReadTokens-cut.head))
      e.removed=Math.max(0,cachedSpan-e.replacement)
      const unit=e.removed*r.rate.read/1e6
      const rebuild=(e.replacement+Math.min(cut.head,r.usage.cacheReadTokens)*headLoss)*premium(r.rate)
      e.breakEven=unit>0?Math.floor((localCost+rebuild)/unit)+1:null
      e.benefit=unit*r.predicted
    }
    const detail={activityTurns:r.activity,followups:r.predicted}
    if(earlyDecision(gate,detail,e,r.samples)) continue
    const date=Math.floor((r.at+8*3600000)/day)
    const used=spent.get(date)??0
    const reserve=mode==='local'?0:summaryReserve(r.rate,r.input,r.context,cap)
    if(reserve>0.10 || reserve+used>0.50) {stats.budget++;continue}
    const sample = extractions?.get(r.id+'/'+r.at)
    // Paired extraction trial: a cancellation is lost work. Do not replace
    // it with an unmeasured later candidate in the same session.
    if (extractions && !sample) continue
    const elapsed = sample ? sample.seconds*1000 : delay
    if(mode!=='cloud' && elapsed>0 && r.until<=r.at+elapsed) {stats.cancelled++;continue}
    const replacement = sample ? sample.units+128 : e.replacement
    spent.set(date,used+(mode==='local'?0:e.expected))
    active.set(r.id,r.at+day)
    const first=r.next[0]
    // One replacement write, plus any previously warm tail following the
    // checkpoint. Only the first subsequent call (including tools) rebuilds.
    const reads=Math.min(r.context,first?.usage.cacheReadTokens??0)
    const tail=Math.max(0,reads-cut.head-cut.span)
    const head=Math.min(reads,cut.head)*headLoss
    const rebuild=first?(replacement+tail+head)*premium(first.rate):0
    const removed=Math.max(0,cut.span-replacement)
    const gross=r.completed.reduce((n,x)=>n+Math.min(removed,Math.max(0,x.usage.cacheReadTokens-cut.head))*x.rate.read/1e6,0)
    const summary=mode==='cloud'?e.expected:localCost
    details.push({id:r.id,at:r.at,span:cut.span,turns:r.completed.length,returned:!!first,
      gross,rebuild,summary,net:gross-rebuild-summary,breakEven:e.breakEven,headRisk:first?Math.min(reads,cut.head)*premium(first.rate):0})
  }
  return {stats,details}
}

export function summarize({stats,details}) {
  const groups=new Map()
  for(const r of details) groups.set(r.id,(groups.get(r.id)??0)+r.net)
  const amounts=[...groups.values()]
  const net=sum(details,'net'), rebuild=sum(details,'rebuild'),summary=sum(details,'summary')
  return {...stats,attempts:details.length,sessions:groups.size,positiveSessions:amounts.filter(n=>n>0).length,
    wins:details.filter(r=>r.net>0).length,losses:details.filter(r=>r.net<0).length,
    noReturn:details.filter(r=>!r.returned).length,gross:sum(details,'gross'),summary,rebuild,net,
    withoutBest:amounts.length?net-Math.max(...amounts):0,roi:summary+rebuild?100*net/(summary+rebuild):null}
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const now=Date.now()
  const {toolPairingBalancedAfter}=await import(resolve(process.env.DSH_ROOT??'../deepseek-harness',
    'packages/compaction/compaction/lib/index.js'))
  const root=process.argv[2]??join(homedir(),'.dsh/sessions')
  // Single snapshot: sessions can be archived while extraction is running.
  const sources=new Map()
  const {sessions,files,failures}=await loadSessions(root,(s,m,meter,id,end)=>{
    const cuts=prefixCuts(s,m,toolPairingBalancedAfter,meter)
    if(process.env.LOCAL_EXTRACTOR && cuts.length && m.totalTokens>=32000) {
      sources.set(id+'/'+(end+30000),{eventAt:s.eventAt,nodes:m.nodes,cut:cuts.at(-1)})
    }
    return cuts
  })
  const deadlines=new Map()
  for(const s of sessions) for(const t of s.turns) deadlines.set(t.sessionId+'/'+(t.end+30000),t.until)
  console.log(JSON.stringify({files:files.length,failures,roots:sessions.length,
    requests:sessions.reduce((n,s)=>n+s.calls.length,0),asOf:new Date(now)}))
  const money=n=>Math.abs(n)<0.005?'0.00':n.toFixed(2)
  for(const provisional of [false,true]) {
    const {rows}=replay(sessions,now,{provisional})
    for(const r of rows) r.until=deadlines.get(r.id+'/'+r.at)
    const base=evaluate(rows,6,gate)
    console.log(JSON.stringify({provisional,windows:rows.length,originalNet:money(base.net),attempts:base.attempts,
      originalROI:base.cost?+(100*base.net/base.cost).toFixed(2):null}))
    const cases={cloud:{mode:'cloud'},matched:{mode:'matched'},local:{},
      cap256:{cap:256},cap1024:{cap:1024},cap2048:{cap:2048},
      window32k:{window:32768},window64k:{window:65536},window128k:{window:131072},
      delay30s:{delay:30000},delay120s:{delay:120000},cost1fen:{localCost:0.01},
      practical:{window:65536,delay:30000}}
    // Measure the same selected spans. Use plain text only, never execute
    // history as commands. Pipe to a local binary without writing messages.
    if(process.env.LOCAL_EXTRACTOR) {
      const jobs = simulate(rows).details
      const extractions = new Map()
      const wanted = new Set(jobs.map(d=>d.id+'/'+d.at))
      for(const key of wanted) {
        const {eventAt,nodes,cut}=sources.get(key)
        const blocks=[]
        let span=0
        for(const n of nodes.slice(0,-1)) {
          const event=eventAt(n.seq)
          if(event.type==='system/message' && n===nodes[0]) continue
          const message=event.data.message??event.data
          for(const part of message.content??[]) if(part.type==='text' && part.text?.trim()) blocks.push(part.text)
          span+=n.tokens
          if(span>=cut.span) break
        }
        const start=performance.now()
        const raw=execFileSync(process.env.LOCAL_EXTRACTOR,[],{input:JSON.stringify(blocks)+'\n',encoding:'utf8'})
        const [units,vectors,selected]=raw.trim().split(/\s+/).map(Number)
        if(!(units>0 && units<=512 && selected>0)) throw new Error('Invalid extraction')
        extractions.set(key,{units,vectors,selected,seconds:+((performance.now()-start)/1000).toFixed(3)})
      }
      console.log(JSON.stringify({provisional,extracts:[...extractions.values()]}))
      if(extractions.size!==wanted.size) throw new Error('Missing extractive control')
      cases.extractive={extractions}
    }
    for(const [name,options] of Object.entries(cases)) {
      const result=simulate(rows,options)
      const metrics=summarize(result)
      const {gross,summary,rebuild,net,withoutBest,roi,...counts}=metrics
      // Hold admission fixed to isolate unexpected prefix invalidation.
      const stress=loss=>net-sum(result.details,'headRisk')*loss
      const sign=Math.sign
      console.log(JSON.stringify({provisional,name,...counts,
        fen:{gross:money(gross*100),summary:money(summary*100),rebuild:money(rebuild*100),net:money(net*100)},
        gross:money(gross),summary:money(summary),
        rebuild:money(rebuild),net:money(net),roi:roi==null?null:+roi.toFixed(2),withoutBest:money(withoutBest),withoutBestSign:sign(withoutBest),netSign:sign(net),
        loss10pctSign:sign(stress(0.1)),breakEvenLossPct:sum(result.details,'headRisk')>0?+(100*net/sum(result.details,'headRisk')).toFixed(2):null,
        loss1pct:money(stress(0.01)),loss10pct:money(stress(0.1)),cold:money(stress(1)),
        details:['local','matched'].includes(name)?result.details.map(r=>({span:r.span,turns:r.turns,
          breakEven:r.breakEven,net:money(r.net),sign:Math.sign(r.net)})):undefined}))
    }
  }
}
