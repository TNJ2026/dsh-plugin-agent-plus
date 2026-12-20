import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chunk, installWebPages } from '../lib/prompt-cache/web-pages.js'
import { scheduledOffload } from '../lib/prompt-cache/scheduled-offload.js'
import { featureSettings } from '../lib/feature-settings.js'

const text = text => ({ type: 'text', text })
const body = 'river blue garden '.repeat(1800) + ' END-MARKER-海🌊'
function setup(t, { gap = 3600000, kind = 'schedule', enabled = true, header = {}, read = true, mixed = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ap-archive-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const events = [], messages = []
  const session = { id: 's', header, deriveMessages: () => messages.slice(), eventAt: i => events[i],
    requestHeader: () => ({ tools: read ? [{ name: 'web_read' }] : [] }) }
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
  function begin() {
    send('assistant/message', { stream: [{ chunk: { reason: { kind: 'stop' } } }] })
    send('turn/end', { reason: { kind: 'completed' } }, 1)
    send('turn/start')
    send('step/start', {}, gap + 1)
    if (mixed) send('user/message', {source:{kind:'user'}})
    const user = { role: 'user', id: 'scheduled', source: {kind}, content: [text('new')] }
    messages.push(user)
    send('user/message', user)
    return session.deriveMessages()
  }
  return { session, messages, folder, dir, original, begin, add, api, send,
    read: (args, s = session) => tool.execute(args, { agent: { session: s } }) }
}

test('archive only old successful web text, keep identity and recover all pages privately', async t => {
  const f = setup(t)
  for (const name of ['web_fetch','web_search','bash','web_read']) f.add(name, [text(body)])
  f.add('web_fetch', [text(body)], true)
  f.add('web_search', [text('short')])
  f.add('web_fetch', [text(body), {type:'image'}])
  f.add('web_search', [text(body)])
  f.add('web_fetch', [text(body)])
  const view = f.begin()
  const updated = view.filter((m,i) => m !== f.messages[i])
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
