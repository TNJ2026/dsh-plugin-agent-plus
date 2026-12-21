import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chunk, installWebPages } from '../lib/prompt-cache/web-pages.js'
import { scheduledOffload } from '../lib/prompt-cache/scheduled-offload.js'
import { featureSettings } from '../lib/feature-settings.js'

import { forecast, history } from '../lib/prompt-cache/offload-cost.js'
import { digest, checkCitations, recordEvidence } from '../lib/prompt-cache/web-evidence.js'

import { newsReview, outsideWindow } from '../lib/prompt-cache/news-review.js'

const config = { provider: 'deepseek-official', model: 'deepseek-flash' }
const now = Date.UTC(2026, 11, 20)
const text = text => ({ type: 'text', text })
const body = 'river blue garden '.repeat(6000) + ' END-MARKER-海🌊'
function setup(t, { gap = 3600000, kind = 'schedule', enabled = true, header = {}, read = true, mixed = false, prompt = 'new' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ap-archive-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const events = [], messages = []
  const session = { id: 's', header, deriveMessages: () => messages.slice(), eventAt: i => events[i],
    requestHeader: () => ({ config, tools: read ? [{ name: 'web_read' }] : [] }) }
  const original = session.deriveMessages
  const api = scheduledOffload(dir, () => enabled)
  let tool
  installWebPages({ profileContext: {dir}, inject(_, f) {
    f({ tools: { register(v) { tool = v } }, on() {} })
  } }, () => true, undefined, api.read)
  const send = (type, data = {}, time = 0) => {
    const e = { seq: events.length, type, time, data }
    events.push(e)
    api.observe(session, e)
  }
  const add = (name, content, error = false) => {
    const id = String(messages.length)
    messages.push({ role: 'assistant', content: [{ type: 'tool-call', id, name }] })
    const m = { id, role: 'tool', toolCallId: id, isError: error, content }
    messages.push(m)
    return m
  }
  const folder = join(dir, 'personal-context/web-pages', createHash('sha256').update('s').digest('hex'))
  function begin(previous = true) {
    if (previous) messages.push({ role:'user', id:'last', source:{kind:'schedule'}, content:[text('last')] })
    send('assistant/message', { stream: [{ chunk: { reason: { kind: 'stop' } } }] })
    send('turn/end', { reason: { kind: 'completed' } }, 1)
    send('turn/start')
    send('step/start', {}, gap + 1)
    if (mixed) send('user/message', {source:{kind:'user'}})
    const user = { role: 'user', id: 'scheduled', source: {kind}, content: [text(prompt)] }
    messages.push(user)
    send('user/message', user, now)
    return session.deriveMessages()
  }
  return { session, messages, folder, dir, original, begin, add, api, send,
    read: (args, s = session) => tool.execute(args, { agent: { session: s } }) }
}

test('archive only old successful web text, keep identity and recover all pages privately', async t => {
  const f = setup(t)
  for (const name of ['web_fetch','web_search','bash','web_read']) f.add(name, [text(name === 'web_fetch' || name === 'web_search' ? body : 'other')])
  f.add('web_fetch', [text(body.slice(0,6000))], true)
  f.add('web_search', [text('short')])
  f.add('web_fetch', [text(body.slice(0,6000)), {type:'image'}])
  f.messages.push({role:'user', id:'last', source:{kind:'schedule'}, content:[text('last')]})
  for (let i = 0; i < 4; i++) f.add('web_search', [text('recent')])
  const view = f.begin(false)
  const updated = view.filter((m,i) => m.role === 'tool' && m !== f.messages[i])
  assert.deepEqual(updated.map(m => m.id), ['0','2'])
  assert.equal(f.messages[1].content[0].text, body)
  assert.equal(readdirSync(f.folder).length, 2)
  f.api.dispatch({ sessionId: 's', messages: view })
  assert.equal(f.session.deriveMessages, f.original)
  assert.equal(f.api.report().results, 2)
  const page = /page="([^"]+)"/.exec(view[1].content[0].text)[1]
  assert.match(await f.read({page}, {id:'other'}), /unavailable/)
  let offset = 0, original = ''
  while (offset < body.length) {
    const r = await f.read({page, offset})
    original += r.split('\n\n').slice(1).join('\n\n')
    offset = +/Range \[\d+, (\d+)\)/.exec(r)[1]
  }
  assert.equal(original, body)
  assert.match(await f.read({page, keyword:'END-MARKER'}), /END-MARKER-海🌊/)
  assert.ok(f.api.report().reads >= 3)
  f.send('step/start')
  assert.deepEqual(f.session.deriveMessages(), view)
  f.send('turn/end')
  assert.deepEqual(f.session.deriveMessages(), f.messages)
})

test('defaults off, bypasses manual, mixed, short, child and unavailable reader', t => {
  for (const options of [{enabled:false},{kind:'user'},{mixed:true},{gap:3599999},{read:false},{header:{origin:'child'}}]) {
    const f = setup(t,options)
    for (let i=0;i<3;i++) f.add('web_search',[text(body)])
    assert.deepEqual(f.begin(), f.messages)
    assert.equal(featureSettings(f.dir,{promptCache:{mode:'monitor'}}).enabled('cacheScheduledOffload'),false)
    f.api.reset()
    assert.equal(f.session.deriveMessages,f.original)
  }
})

test('existing preview points directly at full page, and a write failure preserves originals', async t => {
  const f = setup(t)
  const page = { id: randomUUID(), url:'https://example.org', text:body }
  mkdirSync(f.folder,{recursive:true})
  writeFileSync(join(f.folder,page.id+'.json'), JSON.stringify(page))
  f.add('web_fetch',[text(chunk(page,0,'preview'))])
  f.add('web_search',[text(body)])
  f.add('bash',[]); f.add('bash',[])
  assert.ok(f.begin()[1].content[0].text.includes('page="'+page.id+'"'))
  assert.match(await f.read({page:page.id,offset:body.length-15}),/END-MARKER/)
  f.send('compaction/start')
  assert.equal(f.session.deriveMessages,f.original)
  const bad = setup(t)
  writeFileSync(join(bad.dir,'personal-context'),'blocked')
  for(let i=0;i<3;i++) bad.add('web_fetch',[text(body)])
  assert.deepEqual(bad.begin(),bad.messages)
  assert.equal(bad.api.report().failures,1)
  assert.equal(bad.session.deriveMessages,bad.original)
})

test('keep the complete last run and fail closed if no previous schedule exists', t => {
  const f = setup(t)
  f.add('web_search', [text(body.repeat(6))])
  f.messages.push({ role:'user', id:'last', source:{kind:'schedule'}, content:[text('last')] })
  for (let i = 0; i < 3; i++) f.add('web_search', [text(body)])
  const view = f.begin(false)
  assert.match(view[1].content[0].text, /web_read/)
  assert.deepEqual(view.slice(2, -1), f.messages.slice(2, -1))
  const g = setup(t)
  g.add('web_search', [text(body)])
  assert.deepEqual(g.begin(false), g.messages)
})

test('skip negative net savings before writing archives, charge rebuild and restoration', t => {
  const f = setup(t)
  f.add('web_search', [text(body)])
  f.add('bash', [text(body.repeat(2))])
  assert.deepEqual(f.begin(), f.messages)
  assert.throws(() => readdirSync(f.folder), {code:'ENOENT'})
  assert.ok(forecast(config, now, 0.05, 200000, 400000).net > 0)
  assert.ok(forecast(config, now, 0.95, 200000, 400000).net < 0)
  assert.equal(forecast({}, now, 0, 100000, 200000), undefined)
  const events = [
    {type:'turn/end',time:0}, {type:'user/message',data:{source:{kind:'schedule'}},time:3600000},
    {type:'assistant/message',data:{usage:{inputTokens:10,cacheReadTokens:90}}},
    {type:'assistant/message',data:{usage:{inputTokens:0,cacheReadTokens:100}}},
  ]
  const session = {eventAt:i=>events[i]}
  assert.equal(history(session,4,3600000).warm,1.9/3)
  assert.equal(history(session,4,86400000).warm,0.5)
})

test('source excerpts and citation verification use host evidence, not invented links', () => {
  const item = {url:'https://example.com/a?x=1&z=2',title:'研发进展',snippet:'12月20日，项目发布新版本，共有 42 项改进。'}
  const [s] = digest('',{sources:[item]})
  assert.equal(s.date,'12月20日')
  assert.equal(s.title,item.title)
  assert.equal(s.source,item.url)
  assert.match(s.excerpt,/42/)
  const [f] = digest('Fetched https://example.org/ (HTTP 200)\n\nExternal web content follows.\n\nTitle\n2026-12-20: 123 new releases.')
  assert.equal(f.title,'Title')
  assert.equal(f.date,'2026-12-20')
  const evidence = new Map()
  recordEvidence(evidence,'web_search',{meta:{sources:[item]},message:{}})
  const report = '<a href="https://example.com/a?x=1&amp;z=2#id">link</a> [x](https://example.org/)'
  assert.deepEqual(checkCitations(report,evidence),{total:2,fetched:0,searched:1,flagged:['2 (unverified)']})
  recordEvidence(evidence,'web_fetch',{meta:{url:item.url,statusCode:404},message:{}})
  recordEvidence(evidence,'web_fetch',{meta:{url:'https://example.org',statusCode:200},message:{}})
  assert.deepEqual(checkCitations(report,evidence),{total:2,fetched:1,searched:0,flagged:['1 (fetch failed)']})
})

test('feedback reaches the next step only and leaves the stored tool output intact', t => {
  const f = setup(t)
  f.add('web_search',[text(body)])
  f.begin()
  f.send('assistant/message',{message:{content:[{type:'tool-call',name:'write',id:'w',
    arguments:JSON.stringify({file_path:'brief.html',content:'<a href="https://example.com/">example</a>'})}]}})
  const message = {role:'tool',id:'written',toolCallId:'w',content:[text('ok')]}
  f.messages.push(message)
  f.send('tool/result',{message})
  f.send('step/start')
  assert.match(f.session.deriveMessages().at(-1).content.at(-1).text,/1 \(unverified\)/)
  assert.equal(message.content.length,1)
  assert.equal(f.api.report().unverified,1)
})

test('ignore tracking only, preserve article identity and reject ambiguous URLs', () => {
  const evidence = new Map()
  const url = 'https://example.org/a?utm_source=x&id=34&clickfrom=y&spm=z'
  recordEvidence(evidence, 'web_search', {meta:{sources:[{url}]}, message:{}})
  const text = '<a href="https://example.org/a?id=34">good</a>' +
    '<a href="https://example.org/a?id=35">other</a><a href="//unknown.org/a">other</a>'
  assert.deepEqual(checkCitations(text, evidence), {
    total:3, fetched:0, searched:1, flagged:['2 (unverified)', '3 (unverified)'],
  })
})

test('respect missing or explicitly disabled pricing', () => {
  const args = [config, now, 0.1, 200000, 400000]
  assert.equal(forecast(...args, { routes:[], deepseekOfficialPricing:false }), undefined)
  assert.equal(forecast(...args, { routes:[config], deepseekOfficialPricing:true }), undefined)
})

test('news dates use Beijing time, a rolling cutoff, year rollover and explicit offsets', () => {
  assert.equal(outsideWindow('12 月 18 日', now), true)
  assert.equal(outsideWindow('12月19日', now), false)
  assert.equal(outsideWindow('2026年12月19日 07:59', now), true)
  assert.equal(outsideWindow('2026-12-19 08:00', now), false)
  assert.equal(outsideWindow('2026-12-19T00:01:00Z', now), false)
  assert.equal(outsideWindow('2026-12-19T00:01:00+08:00', now), true)
  assert.equal(outsideWindow('12月21日', now), true)
  assert.equal(outsideWindow('12月18日公告，12月20日新增消息', now), false)
  assert.equal(outsideWindow('12月31日', Date.UTC(2027,0,1)), false)
  assert.equal(outsideWindow('1月1日', Date.UTC(2026,11,30)), true)
  assert.equal(outsideWindow('未注明日期', now), false)
})

test('scheduled daily news rejects old sources before writing and accepts a corrected report', t => {
  const f = setup(t, {prompt:'今日 AI 新闻早报，最近24小时'})
  f.add('web_search',[text(body)])
  const view = f.begin()
  f.api.dispatch({sessionId:'s',messages:view})
  const exec = {agent:{session:f.session},name:'write',arguments:{file_path:'brief.html',
    content:'<h2>本周回顾</h2><a href="https://example.org/old">old</a>'}}
  const next = () => 'passed'
  const result = f.api.beforeWrite(exec,next)
  assert.equal(result.kind,'deny')
  assert.match(result.reason,/非本次来源/)
  assert.match(result.reason,/周报/)
  f.send('assistant/message',{message:{content:[{type:'tool-call',id:'q',name:'web_search'}]}})
  f.send('tool/result',{message:{toolCallId:'q'},meta:{sources:[
    {url:'https://example.org/y',title:'报道',snippet:'2026-12-18 12:00'},
    {url:'https://example.org/n',title:'更新',snippet:'2026-12-20 07:30'},
  ]}})
  exec.arguments.content = '<h2>消息</h2><a href="https://example.org/y">昨天</a>'
  assert.match(f.api.beforeWrite(exec,next).reason,/当期依据/)
  exec.arguments.content = '<h2>今日消息</h2><a href="https://example.org/n">今日</a>'
  assert.equal(f.api.beforeWrite(exec,next),'passed')
  exec.arguments.content += '</article><footer>覆盖 2026-12-18 至 12-20</footer>'
  assert.equal(f.api.beforeWrite(exec,next),'passed')
  exec.arguments.content = '<h2>消息</h2><p>没有引用</p>'
  assert.equal(f.api.beforeWrite(exec,next).kind,'deny')
  f.send('turn/end')
  assert.equal(f.api.beforeWrite(exec,next),'passed')
})

test('ordinary tasks and unrelated file types retain the normal tool pipeline', t => {
  assert.equal(newsReview({content:[text('每周新闻总结')]}, now),undefined)
  const f = setup(t)
  f.add('web_search',[text(body)])
  f.begin()
  const exec = {agent:{session:f.session},name:'write',arguments:{file_path:'a.html',content:'no sources'}}
  assert.equal(f.api.beforeWrite(exec,()=>true),true)
  const review = newsReview({content:[text('今日早报')]},now)
  assert.deepEqual(review.validate('今日无重大更新',new Map(),true),[])
  assert.deepEqual(review.validate('修改样式',new Map(),false),[])
  assert.match(review.validate('[昨天](https://example.com/)',new Map([['https://example.com/','failed']]),true)[0],/失败/)
})
