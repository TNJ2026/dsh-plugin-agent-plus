// Read-only analysis of the in-progress cohort. Never contacts a provider.
import { setTimeout as wait } from 'node:timers/promises'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { deepseekPrice } from '../lib/prompt-cache/deepseek-pricing.js'
import { cost } from '../lib/prompt-cache/economics.js'
import { writeText } from '../lib/text-files.js'

const delays = [10,30,60,180,360,720,1440,2880,4320]
const local = ms => new Date(ms + 8*3600000).toISOString().slice(0,19).replace('T',' ')
const label = minutes => minutes < 60 ? minutes + ' 分钟' : minutes/60 + ' 小时'
const usageOk = r => r && r.error === false && Number.isFinite(r.at) && r.end >= r.at &&
  Number.isSafeInteger(r.total) && r.total > 0 && Number.isSafeInteger(r.read) && r.read >= 0 &&
  r.read === r.usage?.cacheReadTokens && r.total === r.read+r.usage.inputTokens+(r.usage.cacheWriteTokens ?? 0)

export function summarize(rows) {
  let spent = 0, unpriced = 0, valid = 0, pending = 0, invalid = 0, longest = 0, misses = 0
  const table = []
  const due = []
  for (const r of rows) {
    const rate = deepseekPrice('deepseek-official','deepseek-flash',r.at)
    const fee = rate?.version === r.version ? cost(rate,r.usage) : undefined
    if (fee === undefined) unpriced++
    else spent += fee
  }
  for (const delay of delays) {
    let read = 0, total = 0, hits = 0
    const gaps = []
    for (const sample of [1,2]) {
      const pair = rows.filter(r => r.delay === delay && r.sample === sample)
      const seed = pair.find(r=>r.phase==='seed')
      const repeat = pair.find(r=>r.phase==='repeat')
      if (!usageOk(seed) || seed.read !== 0 || pair.length !== (repeat ? 2 : 1)) { invalid++; continue }
      if (!repeat) { pending++; due.push(seed.end+delay*60000); continue }
      const gap = repeat.at-seed.end
      if (!usageOk(repeat) || gap < delay*60000) { invalid++; continue }
      valid++
      gaps.push((gap/60000).toFixed(2))
      if (repeat.read > 0) { hits++; longest = Math.max(longest,gap) }
      else misses++
      read += repeat.read
      total += repeat.total
    }
    table.push('| '+[label(delay),gaps.join(' / ') || '—',gaps.length+'/2',hits,
      total ? read+' / '+total : '—',total ? (100*read/total).toFixed(2)+'%' : '—'].join(' | ')+' |')
  }
  const complete = valid === 18 && rows.length === 36
  const status = complete ? '全部完成' : pending ? '进行中' : '样本不完整'
  const lines = ['# Flash 缓存保留与付费续期评估','',
    '状态为'+status+'。有效复测 '+valid+'/18，待复测 '+pending+'，异常或无效 '+invalid+'。已取得价格和用量的请求合计估算 ¥'+spent.toFixed(2)+'，未估价 '+unpriced+' 次。',
    '', '最近记录为北京时间 '+local(Math.max(...rows.map(r=>r.end)))+'。'+
      (due.length ? '下一组原定 '+local(Math.min(...due))+'，最后一组原定 '+local(Math.max(...due))+'。' : ''),
    '', '| 计划空闲 | 实际分钟 | 有效样本 | 有命中样本 | 读取 / 输入 | 加权命中率 |',
    '|---|---|---:|---:|---:|---:|',...table,'',
    longest ? '最长观察到命中的实际间隔为 '+(longest/3600000).toFixed(2)+' 小时。' : '尚未观察到有效命中。',
    '每组使用两个独立随机前缀，首次输入须零命中。每个前缀仅复测一次，计时从首次响应结束到再次发起。部分命中不能证明整个前缀都有同样寿命。不同样本之间无法推断固定到期时间。',
    '', '## 付费续期建议','',
    misses ? '有效样本中有 '+misses+' 次完全未命中。保持付费续期关闭。应先在发生未命中的时间段增加独立重复，并配对对比续期与不续期的总费用。'
      : '保持付费续期关闭。当前有效样本没有出现完全未命中，缺少主动续期能降低总费用的证据。',
    '本实验未执行付费重放，不能直接测量续期净收益。只有同等任务质量下节省的冷读费用超过重放费用和未返回会话的支出，才有依据考虑启用。提前压缩独立运行。','']
  return { complete, valid, invalid, pending, misses, longest, markdown:lines.join('\n') }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const pid = Number(process.argv[2])
  const watch = Number.isSafeInteger(pid) && pid > 0
  let previous
  for (;;) {
    const raw = readFileSync(new URL('../output/long-retention.jsonl',import.meta.url),'utf8')
    let stopped = false
    if (watch) {
      try { process.kill(pid, 0) } catch { stopped = true }
    }
    if (raw !== previous || stopped) {
      const rows = raw.slice(0,raw.lastIndexOf('\n')).split('\n').map(s=>JSON.parse(s))
      const report = summarize(rows)
      const ended = report.complete || stopped || report.pending === 0
      if (ended && report.pending) report.markdown = report.markdown.replace('进行中','已中断，仍有未测样本')
      writeText(fileURLToPath(new URL('../output/retention-assessment.md',import.meta.url)), report.markdown)
      console.log(report.valid, report.pending, report.invalid, report.complete)
      if (ended || !watch) break
      previous = raw
    }
    await wait(30000)
  }
}
