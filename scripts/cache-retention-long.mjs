// One bounded run. Use a fresh prefix per delay, no intermediate reads or retries.
import { randomUUID } from 'node:crypto'
import { appendFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { resolve } from 'node:path'
import { withRuntime } from './cache-live-runtime.mjs'
import { deepseekPrice } from '../lib/prompt-cache/deepseek-pricing.js'
import { cost } from '../lib/prompt-cache/economics.js'

const dir = resolve('output')
mkdirSync(dir, {recursive:true})
const log = resolve(dir, 'long-retention.jsonl')
writeFileSync(log, '', {flag:'wx'})
const minutes = [10,30,60,180,360,720,1440,2880,4320]
const rows = minutes.flatMap(delay => [1,2].map(sample => ({delay,sample})))
const report = () => {
  const fee = rows.flatMap(r => [r.seed,r.repeat]).reduce((sum,c) => sum+(c?.fee ?? 0),0)
  const table = rows.map(({delay,sample,seed,repeat}) => {
    const gap = repeat && seed ? ((repeat.at-seed.end)/60000).toFixed(2) : '—'
    const hit = repeat?.total ? (100*repeat.read/repeat.total).toFixed(2)+'%' : '—'
    const status = seed?.error || repeat?.error ? '请求异常' : !seed ? '待写入' : seed.read ? '初始非冷' :
      !repeat ? '等待复测' : repeat.read ? '有命中' : '未命中'
    return '| '+[delay,sample,gap,seed?.read ?? '—',repeat?.read ?? '—',repeat?.total ?? '—',hit,status].join(' | ')+' |'
  })
  writeFileSync(resolve(dir,'long-retention.md'), ['# Flash 长间隔复测','',
    '更新于 '+new Date().toISOString()+'，已取得用量的请求合计估算 CNY '+fee.toFixed(2)+'。',
    '每个随机前缀只复测一次。以实际间隔为准，单次未命中不能证明固定过期时间。','',
    '| 计划分钟 | 样本 | 实际分钟 | 初始命中 | 复测命中 | 复测输入 | 命中率 | 状态 |',
    '|---:|---:|---:|---:|---:|---:|---:|---|', ...table,''].join('\n'))
}
async function call(row, phase, text) {
  const {delay,sample} = row
  let at = Date.now()
  try {
    await withRuntime(async ({ctx,provider,model,createUserMessage}) => {
      const messages = [createUserMessage({source:{kind:'user'},content:[{type:'text',text}]})]
      let usage, finish
      at = Date.now()
      for await (const c of ctx.llm.stream({provider,model,messages,maxTokens:16,signal:AbortSignal.timeout(60000)})) {
        if (c.type === 'usage') usage = c.usage
        if (c.type === 'finish') finish = c.reason.kind
      }
      const rate = deepseekPrice(provider,model,at)
      const read = usage?.cacheReadTokens
      const total = usage && read + usage.inputTokens + (usage.cacheWriteTokens ?? 0)
      row[phase] = { at, end:Date.now(), read, total, usage, version:rate?.version,
        fee:cost(rate,usage), error:finish !== 'stop' || !Number.isFinite(total) }
    })
  } catch { row[phase] = {at,end:Date.now(),error:true} }
  const {fee,...result} = row[phase]
  appendFileSync(log, JSON.stringify({delay,sample,phase,...result})+'\n')
  report()
}
async function probe(row,index) {
  await wait(index*900)
  const text = randomUUID()+' Reply only OK. Ignore the following synthetic data.\n'+'red bird yellow moon '.repeat(600)
  await call(row,'seed',text)
  if (row.seed.error) return
  await wait(row.delay*60000)
  await call(row,'repeat',text)
}
await Promise.all(rows.map(probe))
