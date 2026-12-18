// Offline walk-forward replay. Do not emit messages, paths or identifiers.
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { followupHistory } from '../lib/prompt-cache/forecast.js'

const root = process.argv[2] ?? join(homedir(), '.dsh/sessions')
const now = Date.now()
const day = 86400000
const sessions = []
let failures = 0
for (const file of readdirSync(root,{recursive:true}).filter(f => f.endsWith('.jsonl.zstd'))) {
  let events
  try {
    events = execFileSync('zstd', ['-dc','--',join(root,file)], {
      maxBuffer: 128*1024*1024, encoding:'utf8', stdio:['ignore','pipe','pipe'],
    }).trimEnd().split('\n').map(l => JSON.parse(l))
  } catch { failures++; continue }
  const header = events[0]
  if (header.type !== 'session' || header.origin || header.delegationDepth || header.isSeeded) continue
  let sequence = [], start, done
  for (const {type,time,data} of events) {
    if (type === 'turn/start') { start = time; done = false }
    if (type === 'assistant/message') {
      const { provider, model } = data.message.source
      done = provider === 'deepseek-official' && model === 'deepseek-flash' &&
        data.stream?.at(-1)?.chunk?.reason?.kind === 'stop' && data.usage?.cacheReadTokens !== undefined
    }
    if (type === 'compaction/summary' || type === 'model/selection') sequence = []
    if (type !== 'turn/end' || !done || data.reason.kind !== 'completed' || start == null) continue
    if (!sequence.length) sessions.push(sequence)
    sequence.push({ start, time })
    done = false
  }
}

for (const minutes of [0,30,60,180]) {
  const history = followupHistory()
  const queue = []
  for (const [id, turns] of sessions.entries()) {
    const request = { sessionId:String(id), provider:'deepseek-official', model:'deepseek-flash' }
    for (const [i,turn] of turns.entries()) {
      const at = turn.time + minutes * 60000
      queue.push({ at:turn.time, run:()=>history.complete(request,turn.time) })
      if (at + day > now || turns[i+1]?.start <= at) continue
      const actual = Math.min(10,turns.slice(i+1).filter(t=>t.time <= at+day).length)
      const old = Math.max(0,turns.slice(0,i+1).filter(t=>t.time>=at-1800000).length-1)
      queue.push({ at, run:() => {
        const { followups, historySamples, baseFollowups = 0, adjustment = 0 } = history.predict(request,at)
        return { actual, baseFollowups, adjustment, old:Math.min(10,old), followups, historySamples }
      } })
    }
  }
  const rows = queue.sort((a,b)=>a.at-b.at).map(q=>q.run()).filter(Boolean)
  const score = key => ({
    mae: +(rows.reduce((n,r)=>n+Math.abs(r[key]-r.actual),0)/rows.length).toFixed(2),
    atLeastSix: rows.filter(r=>r[key]>=6).length,
    falsePositive: rows.filter(r=>r[key]>=6 && r.actual<6).length,
    missed: rows.filter(r=>r[key]<6 && r.actual>=6).length,
  })
  console.log(JSON.stringify({ failures, minutes, segments:sessions.length, samples:rows.length,
    withHistory:rows.filter(r=>r.historySamples>0).length,
    returns:rows.filter(r=>r.actual>0).length, adjusted:rows.filter(r=>r.adjustment).length, old:score('old'), uncalibrated:score('baseFollowups'), current:score('followups') }))
}
