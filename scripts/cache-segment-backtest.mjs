// Compare a single leading segment per attribution window with today's policy.
// No prompts, session identifiers or completions leave the in-memory trace.
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { evaluate, loadSessions, replay } from './cache-policy-backtest.mjs'
import { estimateCompaction, summaryReserve } from '../lib/prompt-cache/compaction.js'
import { earlyDecision } from '../lib/prompt-cache/tool-reads.js'

const cap = 512, budget = 0.10, daily = 0.50, day = 86400000
const gate = {mode:'observe', earlyMinTurns:6, earlyToolReads:true, observeBreakEven:true}

// Separate the actual header heuristic from the unallocated usage residual.
// A second meter view suppresses usage anchors without changing the source.
const views = new WeakMap()
function heuristicTotal(session,meter) {
  if (!views.has(session)) views.set(session,{eventAt(seq) {
    const event = session.eventAt(seq)
    return event.type === 'assistant/message' ? {...event,data:{...event.data,usage:undefined}} : event
  }})
  const view = views.get(session)
  view.seq = session.seq
  return meter.measure(view).totalTokens
}

export function prefixCuts(session, measured, balanced, meter) {
  const {nodes, totalTokens, surfaceTokens} = measured
  if (nodes.length < 2) return []
  const surface = {nodes:nodes.map(n=>n.seq), replaceGeneration:session.seq}
  const snapshot = {surface, eventAt:session.eventAt}
  const system = session.eventAt(nodes[0].seq).type === 'system/message'
  const head = Math.max(0,totalTokens-surfaceTokens) + (system ? nodes[0].tokens : 0)
  const raw = meter ? heuristicTotal(session,meter) : totalTokens
  const scale = totalTokens/Math.max(1,raw)
  const cuts = []
  let span = 0
  // Keep at least the final reply. End only after an assistant or a complete
  // tool group; never slice text, tool arguments or results to fit the cap.
  for (const node of nodes.slice(system ? 1 : 0,-1)) {
    span += node.tokens
    const type = session.eventAt(node.seq).type
    if ((type==='assistant/message' || type==='tool/result') && balanced(snapshot,node.seq)) {
      cuts.push({head,span,scaledHead:Math.ceil((head-totalTokens+raw)*scale),scaledSpan:Math.ceil(span*scale)})
    }
  }
  return cuts
}

export function chooseSegment(r, limit, retention=1, proportional=false) {
  // Include system, tool schemas and the same 1024-token safety margin as
  // production. summaryReserve prices all input cold even on a warm trace.
  const cuts = proportional ? r.cuts.map(c=>({head:c.scaledHead,span:c.scaledSpan})) : r.cuts
  const cut = cuts.findLast(c => c.head+c.span+1024 <= limit &&
    summaryReserve(r.rate,c.head+c.span,0,cap) <= budget)
  if (!cut) return
  const prefix = cut.head+cut.span
  const read = Math.floor(Math.min(prefix,r.usage.cacheReadTokens)*retention)
  const usage = {cacheReadTokens:read,inputTokens:prefix-read+128,cacheWriteTokens:0}
  // estimateCompaction adds another 128: 256 uncached instruction tokens total.
  const estimate = estimateCompaction(r.rate,usage,Math.min(cut.span,Math.max(0,read-cut.head)),cap,r.predicted)
  return {prefix,span:cut.span,estimate,reserve:summaryReserve(r.rate,prefix,0,cap)}
}

const premium = rate => Math.max(0,rate.input-rate.read,rate.write-rate.read)/1e6
export function segments(rows, limit, {retention=1, fallback=false, proportional=false, whole=false}={}) {
  const active = new Map(), spent = new Map()
  const result = {limit,retention,fallback,proportional,whole,noFit:0,fit:0,attempts:0,wins:0,cost:0,net:0,cold:0,tail:0,details:[]}
  for (const r of rows) {
    if (Math.min(r.input,r.context)<32000 || active.get(r.id)>r.at) continue
    const full = summaryReserve(r.rate,r.input,r.context,cap)
    const segment = !fallback || full>budget
    const plan = segment ? chooseSegment(whole ? {...r,cuts:r.cuts.slice(-1)} : r,limit,retention,proportional) : {
      estimate:estimateCompaction(r.rate,r.usage,r.span,cap,r.predicted),
      reserve:full,prefix:Math.max(r.input,r.context),span:r.span,
    }
    if (!plan) {result.noFit++;continue}
    const {estimate:e,reserve,prefix,span} = plan
    if (segment) result.fit++
    const detail = {activityTurns:r.activity,followups:r.predicted}
    if (earlyDecision(gate,detail,e,r.samples)) continue
    const key = Math.floor((r.at+8*3600000)/day)
    const used = spent.get(key) ?? 0
    if (reserve>budget || used+reserve>daily) continue
    spent.set(key,used+reserve)
    active.set(r.id,r.at+day)
    const first = r.next[0]
    const rebuild = first ? e.replacement*premium(first.rate) : 0
    // Stress only the tail that would have hit on the first continuation.
    // Its cache can be lost when the preceding messages become a checkpoint.
    const tail = first && segment ? Math.max(0,Math.min(r.context,first.usage.cacheReadTokens)-prefix) : 0
    const extra = tail ? tail*premium(first.rate) : 0
    const saved = r.completed.reduce((sum,x)=>sum+Math.min(e.removed,x.usage.cacheReadTokens)*x.rate.read/1e6,0)
    const cost = e.expected+rebuild
    result.attempts++
    result.cost += cost
    result.net += saved-cost
    result.cold += saved-reserve-rebuild-extra
    result.tail += extra
    if (saved>cost+extra) result.wins++
    result.details.push({segment,context:r.context,inputBound:prefix+1024,span,tail,
      breakEven:e.breakEven,forecast:r.predicted,actual:r.completed.length})
  }
  return result
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const now = Date.now()
  const engine = resolve(process.env.DSH_ROOT ?? '../deepseek-harness','packages/compaction/compaction/lib/index.js')
  const {toolPairingBalancedAfter} = await import(engine)
  const {sessions,files,failures} = await loadSessions(process.argv[2] ?? join(homedir(),'.dsh/sessions'),
    (session,measured,meter)=>prefixCuts(session,measured,toolPairingBalancedAfter,meter))
  const {rows,immature,interrupted} = replay(sessions,now)
  const pending = replay(sessions,now,{provisional:true}).rows
  console.log(JSON.stringify({files:files.length,failures,roots:sessions.length,requests:sessions.reduce((n,s)=>n+s.calls.length,0),
    mature:rows.length,immature,interrupted,pending:pending.length}))
  const money = n => Math.abs(n)<0.005 ? '0.00' : n.toFixed(2)
  const roi = (net,cost)=>cost ? +(100*net/cost).toFixed(2) : null
  for (const [period,windows] of [['mature',rows],['pending',pending]]) {
    const base = evaluate(windows,6,gate)
    console.log(JSON.stringify({period,baseline:true,attempts:base.attempts,net:money(base.net),roi:roi(base.net,base.cost)}))
    for (const limit of [null,32000,48000,64000,80000,96000,100000]) {
      for (const options of limit===null ? [{whole:true}] : [{},{retention:0.99},{fallback:true},{proportional:true}]) {
        const {cost,net,cold,tail,...rest} = segments(windows,limit ?? Infinity,options)
        console.log(JSON.stringify({period,...rest,cost:money(cost),optimistic:money(net),optimisticRoi:roi(net,cost),
          tail:money(tail),net:money(net-tail),roi:roi(net-tail,cost+tail),cold:money(cold)}))
      }
    }
  }
}
