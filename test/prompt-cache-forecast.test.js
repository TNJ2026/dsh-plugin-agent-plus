import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { followupHistory } from '../scripts/cache-policy/forecast.js'

const hour = 3600000
const day = 24 * hour
const request = { sessionId:'private-session', provider:'private-provider', model:'private-model', text:'private-content' }
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'forecast-'))
  mkdirSync(join(dir,'personal-context'))
  t.after(() => rmSync(dir,{recursive:true,force:true}))
  return { dir, path:join(dir,'personal-context','prompt-followups-v1.json') }
}

test('regular hourly visits persist beyond 30 minutes and decay to zero without another request', () => {
  const h = followupHistory()
  for (let i=0;i<12;i++) h.complete(request,i*hour)
  const forecast = minutes => h.predict(request,11*hour+minutes*60000).followups
  const values = [0,15,30,31,60,90,120,360,1440].map(forecast)
  assert.deepEqual(values,[...values].sort((a,b)=>b-a))
  assert.ok(forecast(60)>0)
  assert.equal(forecast(1440),0)
})

test('completed same-route sessions influence expectations, other routes and fresh sessions do not', () => {
  const h = followupHistory()
  const history = (count, model, time) => {
    for (let j=0;j<10;j++) {
      for (let i=0;i<count;i++) h.complete({ ...request, sessionId:model+j, model },time)
    }
  }
  history(12,'other',0)
  history(12,request.model,day)
  h.complete(request,day)
  assert.equal(h.predict(request,day).historySamples,0)
  h.complete(request,day)
  h.complete(request,day)
  assert.equal(h.predict(request,day).followups,2)
  const next = { ...request, sessionId:'next' }
  h.complete(next,2*day)
  assert.equal(h.predict(next,2*day).followups,0)
  h.complete(next,2*day)
  h.complete(next,2*day)
  const estimate = h.predict(next,2*day)
  assert.equal(estimate.historySamples,11)
  assert.ok(estimate.followups > 2 && estimate.followups <= 4)
  assert.equal(h.predict({...next,model:'different'},2*day).followups,0)
})

test('anonymous history survives restart, resets and expires without retaining messages', t => {
  const {dir,path} = fixture(t)
  const h = followupHistory(dir)
  const now = Date.now()
  for (let i=0;i<9;i++) h.complete(request,now)
  h.flush()
  assert.doesNotMatch(readFileSync(path,'utf8'),/private|content|token|snapshot/i)
  const restored = followupHistory(dir)
  assert.equal(restored.predict(request,now+60000).followups,7)
  restored.reset(request.sessionId)
  restored.flush()
  assert.equal(followupHistory(dir).predict(request,now).followups,0)
  restored.complete(request,now)
  restored.complete({...request,sessionId:'new'},now+31*day)
  restored.flush()
  assert.equal(JSON.parse(readFileSync(path,'utf8')).length,1)
})

test('unreadable history stays intact, recent session remains usable in memory', t => {
  const {dir,path} = fixture(t)
  writeFileSync(path,'{invalid')
  const h = followupHistory(dir)
  h.complete(request,0)
  h.complete(request,1)
  assert.equal(h.predict(request,1).followups,1)
  assert.equal(h.storageError(),true)
  assert.equal(readFileSync(path,'utf8'),'{invalid')
})
