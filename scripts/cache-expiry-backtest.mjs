// Local traces only. No cache probes or API calls. Elapsed time is a risk
// proxy, never proof of expiry. The first returning request is a sunk cost
// when its reported usage is the signal.
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadSessions, replay, evaluate } from './cache-policy-backtest.mjs'
import { prefixCuts, segments } from './cache-segment-backtest.mjs'
import { summaryReserve } from '../lib/prompt-cache/compaction.js'
import { deepseekPrice } from '../lib/prompt-cache/deepseek-pricing.js'

const hour = 3600000, day = 24*hour
const total = u => u.inputTokens+u.cacheReadTokens+(u.cacheWriteTokens??0)
const long = t => Math.min(total(t.usage),t.context)>=32000
const same = (x,t) => x.model===t.model && x.provider===t.provider
const changed = (s,t) => Math.min(s.boundaries.find(b=>b>t.end)??Infinity,
  s.calls.find(x=>x.start>t.end && !same(x,t))?.start??Infinity)

// Anchor to a completed turn, not a later tool step. A route reset, a
// shorter request or different prefix can also explain a low read count.
export function windows(sessions, now, delay, mode, low=0.1) {
  const rows = []
  for (const s of sessions) for (const t of s.turns) {
    if (!long(t)) continue
    const boundary = changed(s,t)
    const first = s.calls.find(x=>x.start>t.end && x.start<boundary)
    const gap = first ? first.start-t.end : Infinity
    const hit = first ? first.usage.cacheReadTokens / total(t.usage) : null
    let base = t, at = t.end+delay
    if (mode==='timer') {
      if (t.until<=at || boundary<=at || gap<=delay) continue
    } else {
      if (!first || gap<delay) continue
      at = first.start
      if (mode==='after') {
        if (!(hit<=low)) continue
        base = s.turns.find(x=>x.turn>t.end && x.turn<=first.start && x.end>=first.time && x.end<boundary)
        if (!base || !long(base)) continue
        at = base.end+30000
        if (base.until<=at || boundary<=at) continue
      }
    }
    if (at>now) continue
    const rate = deepseekPrice(base.provider,base.model,at)
    const cut = base.cuts.at(-1)
    if (!rate || !cut || cut.span<=640) continue
    const stop = Math.min(now,at+day,boundary)
    const next = s.calls.find(x=>x.start>=at && x.time<stop)
    const completed = s.turns.filter(x=>x.turn>=at && x.end<stop)
    rows.push({at,id:t.sessionId,rate,cut,context:Math.max(base.context,total(base.usage)),
      mature:at+day<=now, hit:mode==='timer'?null:hit, priorReads:base.usage.cacheReadTokens, next,completed})
  }
  return rows.sort((a,b)=>a.at-b.at)
}

// Reprice the removed portion of the first prompt at its original mixed
// tariff. A cold summary must itself read the old prefix. Subsequent warm
// savings use completed turns only, excluding the first turn even with tools.
export function score(r, scenario='cold') {
  const {head,span} = r.cut
  const prefix = head+span
  const x = r.next
  // In a forced expiry both the original prompt and the summary start cold.
  // Optimistically credit immediate warming of the unchanged system/tools.
  const forced = scenario==='expired'
  const reads = forced ? 0 : x?.usage.cacheReadTokens ?? 0
  const reused = scenario==='warm' ? Math.min(prefix,r.priorReads)
    : scenario==='matched' ? Math.min(prefix,reads) : 0
  const cost = (reused*r.rate.read+(prefix-reused+256)*r.rate.input+512*r.rate.output)/1e6+r.rate.fee
  if (!x) return {cost,net:-cost}
  const covered = Math.min(span,Math.max(0,total(x.usage)-head))
  const cached = Math.min(covered,Math.max(0,reads-head))
  const tail = Math.max(0,Math.min(reads,r.context)-prefix)
  const warmedHead = forced ? Math.min(head,total(x.usage))*(x.rate.input-x.rate.read) : 0
  const saved = (cached*x.rate.read+(covered-cached)*x.rate.input+warmedHead)/1e6
  const rebuild = (640*x.rate.input+tail*(x.rate.input-x.rate.read))/1e6
  const later = r.completed.filter(t=>t.turn>x.time).reduce((n,t)=>
    n+Math.min(span-640,t.usage.cacheReadTokens)*t.rate.read/1e6,0)
  return {cost:cost+rebuild,net:saved+later-rebuild-cost}
}

export function compare(rows, scenario='cold') {
  const spent = new Map(), active = new Map()
  const out = {eligible:rows.length,low:0,blocked:0,overlap:0,attempts:0,noReturn:0,wins:0,cost:0,net:0}
  for (const r of rows) {
    if (r.hit!=null && r.hit<=0.10) out.low++
    if (active.get(r.id)>r.at) {out.overlap++;continue}
    const reserve = summaryReserve(r.rate,r.context,0,512)
    const date = Math.floor((r.at+8*hour)/day)
    const used = spent.get(date)??0
    if (reserve>0.10 || used+reserve>0.50) {out.blocked++;continue}
    spent.set(date,used+reserve)
    active.set(r.id,r.at+day)
    const {cost,net} = score(r,scenario)
    out.attempts++
    if (!r.next) out.noReturn++
    if (net>0) out.wins++
    out.cost+=cost
    out.net+=net
  }
  return out
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const now = Date.now()
  const {toolPairingBalancedAfter} = await import(resolve(process.env.DSH_ROOT??'../deepseek-harness',
    'packages/compaction/compaction/lib/index.js'))
  const {sessions,files,failures} = await loadSessions(process.argv[2]??join(homedir(),'.dsh/sessions'),
    (s,m,meter)=>prefixCuts(s,m,toolPairingBalancedAfter,meter))
  console.log(JSON.stringify({files:files.length,failures,roots:sessions.length,
    requests:sessions.reduce((n,s)=>n+s.calls.length,0),asOf:new Date(now)}))
  const money = n => Math.abs(n)<0.005?'0.00':n.toFixed(2)
  const roi = r => r.cost ? +(100*r.net/r.cost).toFixed(2) : null
  for (const mature of [true,false]) {
    const {rows} = replay(sessions,now,{provisional:!mature})
    function emit(mode,r,extra={}) {
      const {attempts,wins,cost,net} = r
      console.log(JSON.stringify({mature,mode,attempts,wins,cost:money(cost),net:money(net),roi:roi(r),...extra}))
    }
    emit('early',evaluate(rows,6,{earlyToolReads:true,observeBreakEven:true}))
    for (const limit of [64000,96000]) {
      const r = segments(rows,limit)
      emit('segment',{...r,net:r.net-r.tail,cost:r.cost+r.tail},{limit})
    }
    for (const mode of ['timer','return','after']) for (const minutes of [10,60,180,360,720,1440,2880]) {
      const samples = windows(sessions,now,minutes*60000,mode).filter(r=>r.mature===mature)
      const r = compare(samples)
      const {eligible,blocked,overlap,noReturn,low} = r
      const warm = compare(samples,'warm')
      const expired = compare(samples,'expired')
      const matched = compare(samples,'matched')
      const lowOnly = compare(samples.filter(s=>s.hit!=null && s.hit<=0.10))
      const risk = {matchedNet:money(matched.net),matchedRoi:roi(matched),expiredNet:money(expired.net),expiredRoi:roi(expired),expiredWins:expired.wins,
        lowAttempts:lowOnly.attempts,lowBudgetBlocks:lowOnly.blocked}
      emit(mode,r,{minutes,eligible,blocked,overlap,noReturn,low,...risk,warmNet:money(warm.net),warmRoi:roi(warm)})
    }
  }
}
