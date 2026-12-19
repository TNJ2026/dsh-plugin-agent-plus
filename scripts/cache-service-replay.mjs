// Read-only replay for Desktop's six-turn observe policy. No prompts in output.
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { trace } from './cache-policy-backtest.mjs'
import { estimateCompaction, summaryReserve } from '../lib/prompt-cache/compaction.js'
import { deepseekPrice } from '../lib/prompt-cache/deepseek-pricing.js'
import { sessionKey } from '../lib/prompt-cache/ledger.js'
import { earlyDecision } from '../lib/prompt-cache/tool-reads.js'

const ledger = process.argv[2] ?? join(homedir(), '.dsh/profiles/desktop/personal-context/prompt-compression-v1.json')
const root = process.argv[3] ?? join(homedir(), '.dsh/sessions')
const records = JSON.parse(readFileSync(ledger, 'utf8')).sort((a,b) => a.time - b.time)
const failures = records.filter(r => r.reason === 'compact-service' && r.early && r.toolObservation && !r.sent)
const keys = new Set(failures.map(r => r.key))
const file = resolve(process.env.DSH_ROOT ?? '../deepseek-harness', 'packages/llm/token-meter/lib/index.js')
const { TokenMeter } = await import(file)
const { Context } = await import(createRequire(file).resolve('@deepseek-ai/cordis'))
const ctx = new Context()
const sessions = new Map()
try {
  const meter = new TokenMeter(ctx)
  for (const path of readdirSync(root, { recursive:true })) {
    if (!path.endsWith('.jsonl.zstd')) continue
    const key = sessionKey(path.split('/').at(-2))
    if (!keys.has(key)) continue
    const raw = execFileSync('zstd', ['-dc','--',join(root,path)], { encoding:'utf8', maxBuffer:128*1024*1024 })
    const events = raw.trimEnd().split('\n').map(line => JSON.parse(line))
    const session = trace(events, key, meter)
    if (session && sessionKey(events[0].id) === key) sessions.set(key, session)
  }
} finally { await ctx.fiber.dispose() }

// Same warm-read counterfactual as cache-policy-backtest, limited to the
// history actually available. No savings credited for intermediate tools.
function observed(session, turn, estimate) {
  const at = turn.end + 30000
  const changed = x => x.provider !== turn.provider || x.model !== turn.model
  const stop = Math.min(Date.now(), at + 86400000,
    session.boundaries.find(time => time > at) ?? Infinity,
    session.calls.find(x => x.start > at && changed(x))?.start ?? Infinity)
  const first = session.calls.find(x => x.start > at && x.time < stop && !changed(x))?.rate
  const later = session.turns.filter(t => t.turn > at && t.end < stop && !changed(t))
  const saved = later.reduce((sum,t) =>
    sum + Math.min(estimate.removed,t.usage.cacheReadTokens)*t.rate.read/1e6, 0)
  const cost = estimate.expected + (first ? (cap+128)*(first.input-first.read)/1e6 : 0)
  return [later.length, (100*(saved/cost-1)).toFixed(2)+'%']
}

const cap = 512
const when = time => new Date(time + 8*3600000).toISOString().slice(0,19).replace('T',' ')
console.log('# Desktop 压缩服务失败回放\n')
console.log('截至 ' + when(Date.now()) + '（北京时间），共 ' + failures.length + ' 条。仅使用历史计量，不发送摘要请求。')
console.log('按当时价格、512 tokens 摘要上限和一次缓存重建计算。预测净收益率为预计节省除以预计总成本再减一。')
console.log('缺少计量时，假设全部输入均命中且可压缩，给出不计工具奖励的乐观上界。每行单独试算，同一会话不可累加。')
console.log('空闲列只检查 30 秒内是否有中断证据。未发现中断不能证明可执行。\n')
console.log('回看列按空闲后最多 24 小时内已完成的同模型续聊估算，遇模型切换或摘要即止。未满 24 小时的记录仍可变化。仅计算用户轮次，首次复用时计入重建成本。\n')
console.log('|时间|会话|依据|可压缩 tokens|预测续聊|回本轮数|预测净收益率|空闲|初评|已续聊|回看净收益率|')
console.log('|---|---|---|---:|---:|---:|---:|---|---|---:|---:|')
for (const r of failures) {
  const session = sessions.get(r.key)
  const turn = session?.turns.find(t => Math.abs(t.end-r.time)<1000 && t.context === r.contextTokens &&
    t.provider === r.provider && t.model === r.model &&
    t.usage.inputTokens + t.usage.cacheReadTokens + (t.usage.cacheWriteTokens ?? 0) === r.inputTokens)
  const measured = turn || (r.span != null && r.cacheReadTokens != null)
  const read = r.cacheReadTokens ?? r.inputTokens
  const write = r.cacheWriteTokens ?? 0
  const usage = turn?.usage ?? { cacheReadTokens:read, cacheWriteTokens:write, inputTokens:r.inputTokens-read-write }
  const span = turn?.span ?? r.span ?? r.inputTokens
  const rate = deepseekPrice(r.provider,r.model,r.time)
  const estimate = estimateCompaction(rate,usage,span,cap,r.followups)
  const detail = { activityTurns:r.activityTurns, followups:r.followups }
  const reason = earlyDecision({earlyMinTurns:6,earlyToolReads:true},detail,estimate,turn?.samples)
  const reserve = summaryReserve(rate,r.inputTokens,r.contextTokens,cap)
  const roi = 100*((detail.benefit ?? estimate.benefit)/(estimate.expected+estimate.rebuild)-1)
  const interrupted = turn ? turn.until <= turn.end+30000 :
    records.some(x => x.key === r.key && x.time > r.time && x.time <= r.time+30000)
  const decision = !measured ? '缺数据' : reason ?? (reserve > 0.10 ? 'budget' : '候选')
  const result = turn && !interrupted ? observed(session,turn,estimate) : ['—','—']
  console.log('|'+[when(r.time), r.key.slice(0,6), turn ? '日志' : measured ? '计量' : '上界',
    measured ? span : '—',r.followups,detail.breakEven ?? estimate.breakEven ?? '—',
    roi.toFixed(2)+'%',interrupted ? '中断' : turn ? '满 30 秒' : '未知', decision,...result].join('|')+'|')
}
