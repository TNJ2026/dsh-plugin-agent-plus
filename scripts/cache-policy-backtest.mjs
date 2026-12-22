// Offline only. Retain timing, route and token counts, never message content.
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { followupHistory } from '../lib/prompt-cache/forecast.js'
import { estimateCompaction, summaryReserve } from '../lib/prompt-cache/compaction.js'
import { deepseekPrice } from '../lib/prompt-cache/deepseek-pricing.js'
import { earlyDecision, observeRead } from '../lib/prompt-cache/tool-reads.js'
import { tokens } from '../lib/prompt-cache/ledger.js'

const day = 86400000
const policy = { earlyMinTokens: 32000, earlyIdleMs: 30000, earlyMaxTokens: 512, budget: 0.10, dailyBudget: 0.50 }
const total = u => u.inputTokens + u.cacheReadTokens + (u.cacheWriteTokens ?? 0)
const resets = new Set(['model/selection','compaction/summary'])
const interrupts = new Set(['turn/start','user/message','agent/inbox/inserted','agent/inbox/spliced',
  'request/header','request/context','system/message','developer/message','agent-preset/selected','tool/result'])

export function trace(events, sessionId, meter, measureCuts) {
  const header = events[0]
  if (header?.type !== 'session' || header.origin || header.delegationDepth || header.isSeeded) return
  const session = { eventAt: seq => events[seq + 1] }
  const calls = [], turns = [], boundaries = []
  let start, turn, last, idle, reads = {}
  for (const {type, time, data, seq} of events) {
    if (idle && (interrupts.has(type) || resets.has(type) || type.startsWith('compaction/'))) {
      idle.until = time
      idle = undefined
    }
    if (resets.has(type)) {
      boundaries.push(time)
      reads = {}
      last = undefined
    }
    if (type === 'turn/start') {
      turn = time
      last = start = undefined
      reads.pending = 0
    }
    if (type === 'step/start') start = time
    if (type === 'assistant/message') {
      const {provider, model} = data.message.source
      const usage = tokens(data.usage)
      const rate = Number.isFinite(start) && deepseekPrice(provider,model,start)
      const kind = data.stream?.at(-1)?.chunk?.reason?.kind
      last = undefined
      if (!rate || usage?.cacheReadTokens == null ||
          !['stop','tool-calls','max-tokens'].includes(kind)) {
        boundaries.push(time)
        reads = {}
        continue
      }
      last = {sessionId, provider, model, usage, rate, start, time, kind}
      calls.push(last)
      observeRead(reads,last,kind,usage.cacheReadTokens,time)
    }
    if (type === 'turn/end') {
      if (turn != null && last?.kind === 'stop' && data.reason.kind === 'completed') {
        session.seq = seq + 1
        const measured = meter.measure(session)
        const span = measured.nodes.slice(1,-1).reduce((n,x)=>n+x.tokens,0)
        idle = { ...last, cuts:measureCuts?.(session,measured,meter,sessionId,time), samples:reads.samples.slice(), turn, end: time, until: Infinity, span, context:measured.totalTokens }
        turns.push(idle)
      }
      turn = last = undefined
    }
  }
  return {calls, turns, boundaries}
}

export function replay(sessions, now, { provisional=false }={}) {
  const history = followupHistory()
  const queue = [], rows = []
  let immature = 0, interrupted = 0
  for (const {turns, calls, boundaries} of sessions) {
    if (!turns.length) continue
    const id = turns[0].sessionId
    for (const at of boundaries) queue.push({at, run() {
      history.discard(id,at)
      history.reset(id)
    }})
    for (const t of turns) {
      queue.push({at:t.time, run:()=>history.complete(t,t.time)})
      const at = t.end + policy.earlyIdleMs
      if (at + day > now) immature++
      if (at > now || (at + day > now) !== provisional) continue
      if (t.until <= at) { interrupted++; continue }
      const changed = x => x.provider !== t.provider || x.model !== t.model
      const stop = Math.min(now, at + day, boundaries.find(b=>b>at) ?? Infinity,
        calls.find(x=>x.start>at && changed(x))?.start ?? Infinity)
      const next = calls.filter(x=>x.start>at && x.time<stop && !changed(x))
      const completed = turns.filter(x=>x.turn>at && x.end<stop && !changed(x))
      let initial
      queue.push({at:t.end, run:()=>{ initial = history.predict(t,t.end) }})
      queue.push({at, run() {
        const forecast = history.predict(t,at)
        const input = total(t.usage)
        const rate = deepseekPrice(t.provider,t.model,at)
        if (!initial || rate?.version !== t.rate.version) return
        rows.push({id, at, input, cuts:t.cuts, samples:t.samples, span:t.span, context:t.context, usage:t.usage, rate, next, completed,
          activity:Math.min(initial.activityTurns,forecast.activityTurns),
          predicted:Math.min(initial.followups,forecast.followups)})
      }})
    }
  }
  queue.sort((a,b)=>a.at-b.at).forEach(q=>q.run())
  return {rows, immature, interrupted}
}

// Offline sensitivity only. Discount only previously observed reads. The
// metering margin, unseen input and output are always reserved at full price.
export function reserveScenario(row, cap, retention) {
  if (!(Number.isFinite(retention) && retention >= 0 && retention <= 1)) throw new RangeError('invalid retention')
  const {rate,input,context,usage} = row
  const cold = summaryReserve(rate,input,context,cap)
  const reads = Math.floor(Math.min(input,context,usage.cacheReadTokens ?? 0)*retention)
  const discount = reads*(Math.max(rate.input,rate.write,rate.read)-rate.read)/1e6
  return {cold, reserve:cold-discount}
}

export function evaluate(rows, threshold, {earlyToolReads=false, observeBreakEven=false, spanFraction=1, cap=policy.earlyMaxTokens,
    budget=policy.budget, dailyBudget=policy.dailyBudget, retention=0, enforceCold=true}={}) {
  const active = new Map(), spent = new Map()
  const coldSpent = new Map()
  const result = {threshold, earlyToolReads, observeBreakEven, short:0, inactive:0, uneconomic:0, budget:0, overlapping:0, attempts:0,
    retention,enforceCold,unsafeJobs:0,unsafeDays:0,maxCold:0,maxReserve:0,stressNet:0,
    wins:0, cost:0, net:0, withTools:0, fullMiss:0, flatPrice:0, details:[]}
  for (const r of rows) {
    if (Math.min(r.input,r.context) < policy.earlyMinTokens) { result.short++; continue }
    if (active.get(r.id)>r.at) { result.overlapping++; continue }
    const e = estimateCompaction(r.rate,r.usage,Math.floor(r.span*spanFraction),cap,r.predicted)
    const detail = { activityTurns:r.activity, followups:r.predicted }
    const reason = earlyDecision({mode:'observe', earlyMinTurns:threshold, earlyToolReads, observeBreakEven}, detail, e, r.samples)
    if (reason) { result[reason==='inactive' ? 'inactive' : 'uneconomic']++; continue }
    const {cold,reserve} = reserveScenario(r,cap,retention)
    const key = Math.floor((r.at+8*3600000)/day)
    const used = spent.get(key) ?? 0
    const required = enforceCold ? cold : reserve
    if (required>budget || required+used>dailyBudget) { result.budget++; continue }
    if (cold>budget) result.unsafeJobs++
    coldSpent.set(key,(coldSpent.get(key) ?? 0)+cold)
    result.maxCold = Math.max(result.maxCold,cold)
    result.maxReserve = Math.max(result.maxReserve,reserve)
    spent.set(key,used+e.expected)
    active.set(r.id,r.at+day)
    // First post-summary prompt pays the uncached replacement premium once.
    const first = r.next[0]?.rate
    const rebuild = first ? (cap+128)*(first.input-first.read)/1e6 : 0
    const saved = xs => xs.reduce((sum,x)=>sum+Math.min(e.removed,x.usage.cacheReadTokens)*x.rate.read/1e6,0)
    const cost = e.expected+rebuild
    const net = saved(r.completed)-cost
    result.attempts++
    result.cost+=cost
    result.net+=net
    result.withTools+=saved(r.next)-cost
    result.fullMiss+=saved(r.completed)-rebuild-cold
    result.stressNet+=saved(r.completed)-rebuild-reserve
    result.flatPrice+=r.completed.length * e.removed * r.rate.read / 1e6-e.expected-(first ? e.rebuild : 0)
    result.details.push({input:r.input, span:r.span, activity:r.activity, forecast:r.predicted,
      minimum:detail.observedMinTurns ?? threshold, breakEven:e.breakEven, bonus:detail.toolReads ?? 0, actual:r.completed.length, calls:r.next.length})
    if (net>0) result.wins++
  }
  result.unsafeDays = [...coldSpent.values()].filter(total=>total>dailyBudget).length
  return result
}

export async function loadSessions(root, measureCuts) {
  const files = readdirSync(root,{recursive:true}).filter(f=>f.endsWith('.jsonl.zstd'))
  const filePath = resolve(process.env.DSH_ROOT ?? '../deepseek-harness','packages/llm/token-meter/lib/index.js')
  const { TokenMeter } = await import(filePath)
  const { Context } = await import(createRequire(filePath).resolve('@deepseek-ai/cordis'))
  const ctx = new Context()
  const meter = new TokenMeter(ctx)
  const sessions = []
  let failures = 0
  for (const file of files) {
    try {
      const raw = execFileSync('zstd',['-dc','--',join(root,file)],{
        encoding:'utf8',maxBuffer:128*1024*1024,stdio:['ignore','pipe','pipe']})
      const session = trace(raw.trimEnd().split('\n').map(s=>JSON.parse(s)),String(sessions.length),meter,measureCuts)
      if (session) sessions.push(session)
    } catch { failures++ }
  }
  await ctx.fiber.dispose()
  if (failures) throw new Error('Failed to read or meter '+failures+' session logs')
  return {sessions,files,failures}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const now = Date.now()
  const root = process.argv[2] ?? join(homedir(),'.dsh/sessions')
  const {sessions,files,failures} = await loadSessions(root)
  const {rows, immature, interrupted} = replay(sessions,now)
  console.log(JSON.stringify({policy,files:files.length,failures,roots:sessions.length,
    sources:sessions.filter(s=>s.calls.length).length,requests:sessions.reduce((n,s)=>n+s.calls.length,0),
    immature,interrupted,mature:rows.length,longSessions:new Set(rows.filter(r=>Math.min(r.input,r.context)>=policy.earlyMinTokens).map(r=>r.id)).size}))
  // Currency is rounded only for display. Preserve the sign and ROI of sub-cent outcomes.
  function print(label, result) {
    const {cost, net, withTools, fullMiss, flatPrice, stressNet, maxCold, maxReserve, ...rest} = result
    const money = n => Math.abs(n)<0.005 ? '0.00' : n.toFixed(2)
    const roi = n => cost ? +(100*n/cost).toFixed(2) : null
    console.log(JSON.stringify({label,...rest, cost:money(cost), net:money(net), roi:roi(net),
      maxCold:money(maxCold), maxReserve:money(maxReserve), stressNet:money(stressNet), withTools:money(withTools), fullMiss:money(fullMiss), flatPrice:money(flatPrice), flatPriceRoi:roi(flatPrice)}))
  }
  for (let threshold=1;threshold<=10;threshold++) print('fixed',evaluate(rows,threshold))
  for (const threshold of [4,5,6]) print('budget-0.15', evaluate(rows,threshold,{budget:0.15}))
  for (const [name,options] of Object.entries({adaptive:{}, shorterSpan:{spanFraction:0.9},
      smallerCap:{cap:384}, largerCap:{cap:640}})) {
    print(name,evaluate(rows,6,{earlyToolReads:true,...options}))
  }
  // Change only the gate, holding budget, cap, tools and observation time constant.
  // Truncated windows are diagnostic only, never pooled with settled returns.
  const pending = replay(sessions,now,{provisional:true}).rows
  for (const earlyToolReads of [false,true]) {
    for (const observeBreakEven of [false,true]) {
      const options = { earlyToolReads, observeBreakEven }
      print('comparison',evaluate(rows,6,options))
      print('pending-only',evaluate(pending,6,options))
      print('budget-sensitivity-0.50',evaluate(rows,6,{...options,budget:0.50}))
      print('pending-only-budget-0.50',evaluate(pending,6,{...options,budget:0.50}))
    }
  }
  for (const [label,windows] of [['reserve-mature',rows],['reserve-pending',pending]]) {
    const options = {earlyToolReads:true,observeBreakEven:true}
    for (const retention of [0,0.8,0.9,1]) {
      print(label,evaluate(windows,6,{...options,retention,enforceCold:retention===0}))
    }
    print(label,evaluate(windows,6,{...options,retention:1,enforceCold:true}))
  }
  const recent = rows.filter(r=>r.at>=now-8*day)
  print('last-7-mature-days',evaluate(recent,6,{earlyToolReads:true}))
}
