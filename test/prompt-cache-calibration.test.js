import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { calibration } from '../scripts/cache-policy/calibration.js'
import { followupHistory } from '../scripts/cache-policy/forecast.js'
import { sessionKey } from '../lib/prompt-cache/ledger.js'
import { summarize } from '../scripts/cache-retention-report.mjs'

const day = 86400000
const route = sessionKey('private-route')
const id = i => sessionKey('private-session-'+i)
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'calibration-'))
  mkdirSync(join(dir,'personal-context'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('calibration waits a full day and excludes unrelated routes, bands, same sessions and stale data', () => {
  const c = calibration()
  for (let i=0;i<5;i++) c.complete(id(i),route,8,0)
  const correction = (time,raw=8) => c.correction(id(99),route,raw,time)
  assert.equal(correction(day-1).bias,0)
  assert.ok(correction(day).bias < -1)
  assert.equal(correction(day,4).calibrationSamples,0)
  assert.equal(c.correction(id(0),route,8,day).bias,0)
  assert.equal(c.correction(id(99),id(98),8,day).bias,0)
  assert.equal(correction(day*30).bias,0)
  c.complete(id(0),route,8,day)
  assert.equal(correction(day*2).calibrationSamples,5)
})

test('underestimates increase forecasts by at most two, early cutoffs do not train, no raw ids on disk', t => {
  const dir = fixture(t)
  const now=Date.now()
  const c = calibration(dir)
  for(let i=0;i<14;i++) {
    for(let j=0;j<14;j++) c.complete(id(i),route,3,now-day+j)
  }
  assert.equal(c.report(now).mature,14)
  c.flush()
  const reloaded=calibration(dir)
  assert.equal(reloaded.correction(id(100),route,3,now).bias,2)
  const path=join(dir,'personal-context','prompt-calibration-v1.json')
  assert.doesNotMatch(readFileSync(path,'utf8'),/private/)
  reloaded.complete(id(15),route,3,now)
  reloaded.discard(id(15),now+100)
  assert.equal(reloaded.report(now+100).pending,0)
  reloaded.flush()
  writeFileSync(path,'{invalid')
  const broken=calibration(dir)
  broken.complete(id(0),route,2,now)
  assert.equal(broken.report().storageError,true)
  assert.equal(readFileSync(path,'utf8'),'{invalid')
})

test('negative adjustment changes an actual forecast without changing measured activity', t => {
  const dir=fixture(t)
  const now=Date.now()
  const req={provider:'p',model:'m',sessionId:'target'}
  const c=calibration(dir)
  for (let i=0;i<10;i++) c.complete(id(i),sessionKey(JSON.stringify(['p','m'])),8,now-day)
  c.flush()
  const h=followupHistory(dir)
  for(let j=0;j<9;j++) h.complete(req,now)
  const v=h.predict(req,now)
  assert.deepEqual([v.baseFollowups,v.followups,v.adjustment,v.activityTurns],[8,6,-2,8])
  assert.equal(h.predict(req,now+day).followups,0)
  h.flush()
  assert.equal(followupHistory(dir,false).predict(req,now).followups,8)
})

test('retention report validates cold seeds and elapsed time; mixed 72h results do not imply a fixed expiry',()=>{
  const rows=[]
  for(const delay of [10,30,60,180,360,720,1440,2880,4320]) for(const sample of [1,2]) {
    for(const phase of ['seed','repeat']) {
      const read=phase==='seed'||(sample===1 && delay===4320)?0:900
      const at=Date.UTC(2026,11,18)+(phase==='seed'?0:delay*60000+1000)
      rows.push({delay,sample,phase,at,end:at+1000,read,total:1000,error:false,
        usage:{inputTokens:1000-read,cacheReadTokens:read,outputTokens:1}})
    }
  }
  const full=summarize(rows)
  assert.equal(full.complete,true)
  assert.equal(full.misses,1)
  assert.equal(full.longest,72*3600000)
  assert.match(full.markdown,/保持付费续期关闭/)
  assert.equal(summarize(rows.slice(0,-1)).pending,1)
  rows[0].read=1
  rows[3].at--
  assert.equal(summarize(rows).invalid,2)
  assert.equal(summarize(rows).complete,false)
})
