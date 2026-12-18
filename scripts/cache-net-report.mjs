import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { deepseekPrice } from '../lib/prompt-cache/deepseek-pricing.js'
import { cost } from '../lib/prompt-cache/economics.js'

const read = name => readFileSync('output/'+name+'.jsonl','utf8').trim().split('\n').map(s=>JSON.parse(s))
const sum = (rows, fn) => rows.reduce((s,x)=>s+fn(x),0)
const prompt = u => u.inputTokens+u.cacheReadTokens+(u.cacheWriteTokens??0)
const hits = rows => (100*sum(rows,c=>c.usage.cacheReadTokens)/sum(rows,c=>prompt(c.usage))).toFixed(2)+'%'
const price = c => {
  const rate = deepseekPrice('deepseek-official','deepseek-flash',c.time ?? c.at)
  if (c.version) assert.equal(c.version,rate.version)
  const fee = cost(rate,c.usage)
  assert.ok(Number.isFinite(fee))
  return fee
}
const money = rows => sum(rows,price).toFixed(2)
const runs = read(process.argv.includes('--long') ? 'cache-net-long' : 'cache-net')
const ordered = auto => runs.filter(r=>r.auto===auto).sort((a,b)=>a.pair-b.pair)
const base = ordered(false), auto = ordered(true)
for (const group of [base,auto]) {
  assert.deepEqual(group.map(r=>r.pair),[0,1,2,3])
  for (const r of group) {
    assert.equal(r.calls.length,13+Number(r.auto))
    assert.equal(r.answers.length,13)
    assert.equal(r.model,'deepseek-flash')
    assert.equal(r.provider,'deepseek-official')
    assert.ok(r.calls.slice(0,2).every(c=>c.usage.cacheReadTokens===0))
    assert.ok(r.calls.every(c=>c.purpose==='normal'||c===r.calls[3] && r.auto && c.reason==='compact-done'))
    if (r.auto) assert.equal(r.calls[3].reason,'compact-done')
  }
  const later = group.flatMap(r=>r.calls.slice(-10))
  console.log(group===auto?'P2':'control', 'answers',sum(group,r=>r.answers.slice(3).filter(Boolean).length),
    'context',sum(group,r=>r.after)/4,'followup hit',hits(later),'mean TTFT',Math.round(sum(later,c=>c.firstTokenMs)/40),
    'setup CNY',money(group.flatMap(r=>r.calls.slice(0,3))))
}
console.log('summary hit',hits(auto.map(r=>r.calls[3])))
for(let n=0;n<=10;n++){
  const amount = r=>sum(r.calls.slice(0,3+Number(r.auto)+n),price)
  const a=sum(base,amount), b=sum(auto,amount)
  const setup = group => sum(group,r=>sum(r.calls.slice(0,3),price))
  const remaining = a-setup(base)
  console.log(n,'control',a.toFixed(2),'auto',b.toFixed(2),'saved%',((a-b)*100/a).toFixed(2),
    'post-decision%',n?((remaining-(b-setup(auto)))*100/remaining).toFixed(2):'—','wins',auto.filter((r,i)=>amount(r)<amount(base[i])).length)
}
const probes=read('retention')
for (const seconds of [15,60,180]) {
  const rows=probes.filter(r=>r.seconds===seconds && r.phase==='return')
  if (!rows.length) continue
  for(const r of rows) {
    const seed=probes.find(s=>s.seconds===seconds && s.phase==='seed' && s.sample===r.sample)
    assert.equal(seed.usage.cacheReadTokens,0)
    assert.ok(r.gap>=seconds*1000)
    assert.equal(r.finish,'stop')
  }
  console.log(seconds,rows.length,hits(rows),sum(rows,r=>r.usage.cacheReadTokens),sum(rows,r=>prompt(r.usage)))
}
console.log('paired CNY',money(runs.flatMap(r=>r.calls)),'short CNY',money(probes))
