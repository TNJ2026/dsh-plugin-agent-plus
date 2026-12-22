import test from 'node:test'
import assert from 'node:assert/strict'
import {
  paginate,
  references,
  replay,
  directed,
  controlPage,
  requestTask,
  taskKind,
  previewLimit,
  adaptiveReport,
  hasProseReference,
} from '../scripts/web-pages-backtest.mjs'
import { webTokens } from '../lib/prompt-cache/web-pages.js'

test('same page boundary as live preview, including headers and surrogate pairs', () => {
  const text = '网页案例🌐 repeated text. '.repeat(800)
  const p = paginate(text, 1024)
  assert.equal(p.full, webTokens(text))
  assert.ok(p.preview <= 1024 && p.reads.length > 1)
  for (const r of p.reads) {
    assert.ok(r.size <= 1024)
    assert.doesNotMatch(text.slice(r.start), /^[\uDC00-\uDFFF]/)
  }
  assert.deepEqual(paginate('abc', 4096).reads, [])
})
test('visible assistant literals count once, excluding user and shared text', () => {
  const key = 'abcdefghijklmnopqrstuvwxyz'
  const p = { text: '---' + key },
    q = { text: '123' + key }
  const outputs = [{ seq: 5, text: key, visible: new Set([1, 2]) }]
  references(
    new Map([
      [1, p],
      [2, q],
    ]),
    outputs,
  )
  assert.equal(p.depth, 0)
  references(new Map([[1, p]]), outputs)
  assert.equal(p.depth, p.text.length)
  references(new Map([[1, p]]), [{ ...outputs[0], user: true }])
  assert.equal(p.depth, 0)
  references(new Map([[1, p]]), [{ ...outputs[0], visible: new Set() }])
  assert.equal(p.depth, 0)
})
test('repeated prompt charges retained read input, only new read adds a request and output', () => {
  const page = { full: 2000, 1024: { preview: 1000, length: 2000, reads: [{ size: 800, start: 900 }] } }
  const rate = { input: 10, read: 1, output: 20, fee: 0 }
  const rows = [true, false].map((fresh) => ({
    blocks: [{ page, end: 3000, fresh }],
    rate,
    declared: true,
    u: { inputTokens: fresh ? 1000 : 0, cacheReadTokens: fresh ? 2000 : 3000 },
  }))
  const cal = { schema: 50, output: 100, overhead: 20 }
  const a = replay(rows, 1024, 1, cal, 0)
  assert.equal(a.extra, 1)
  assert.equal(a.pages, 1)
  assert.equal(a.cut, 2000)
  assert.equal(a.cached, 1000)
  assert.equal(a.output, 0.002)
  assert.equal(a.context, 2050 / 1e6)
  assert.ok(Math.abs(a.net - (11000 - 9020 - 100 - 2050 - 2000) / 1e6) < 1e-12)
  assert.ok(replay(rows, 1024, 1, cal, Infinity).net < a.net)
  assert.equal(replay(rows, 1024, 0, cal).extra, 0)
  assert.equal(replay(rows, 4096, 1, cal).net, -100 / 1e6)
})

test('exclude both truncated and complete controlled pages only', () => {
  const source = 'WebPage preview uuid 0\nSource: http://127.0.0.1:60664/page'
  assert.ok(controlPage(source + ' (upstream truncated)\n'))
  assert.ok(controlPage(source + '\n'))
  assert.equal(controlPage(source + '2\n'), false)
  assert.equal(controlPage(source.replace('60664', '7777') + '\n'), false)
})

test('directed reads merge nearby spans and can stop at a sufficient excerpt', () => {
  const prefix = 'intro details '.repeat(1000)
  const key = 'specific unique anchor phrase'
  const text = prefix + key + ' more information '.repeat(80)
  const source = {
    text,
    full: webTokens(text),
    spans: [
      [0, 24],
      [prefix.length, prefix.length + 24],
      [prefix.length + 2, prefix.length + 26],
    ],
    depth: prefix.length + 26,
  }
  const plan = paginate(text, 1024)
  const modes = (m) => directed(source, plan, 1024, m)
  assert.deepEqual(
    modes('target').map((r) => r.kind),
    ['search', 'range'],
  )
  assert.deepEqual(
    modes('snippet').map((r) => r.kind),
    ['search'],
  )
  assert.ok(modes('fallback').length > 1)
  assert.equal(modes('fallback')[0].kind, 'miss')
  assert.equal(modes('extraMiss').length, 3)
  for (const r of modes('wide')) assert.ok(r.size <= 1024)
  source.spans = [[0, 24]]
  assert.deepEqual(modes('target'), [])
})

test('search and range incur separate calibrated outputs, retained only as input on reuse', () => {
  const page = {
    full: 3000,
    2048: {
      preview: 2048,
      target: [
        { kind: 'search', size: 100 },
        { kind: 'range', size: 200 },
      ],
    },
  }
  const rows = [true, false].map((fresh) => ({
    blocks: [{ page, end: 3000, fresh }],
    rate: { input: 10, read: 1, output: 20, fee: 0 },
    u: { inputTokens: fresh ? 3000 : 0, cacheReadTokens: fresh ? 0 : 3000 },
  }))
  const a = replay(
    rows,
    2048,
    'target',
    { search: { overhead: 20, output: 10 }, range: { overhead: 30, output: 15 } },
    0,
  )
  assert.equal(a.extra, 2)
  assert.equal(a.searches, 1)
  assert.equal(a.ranges, 1)
  assert.ok(Math.abs(a.read - (350 * 11) / 1e6) < 1e-10)
  assert.ok(Math.abs(a.context - (2048 * 2 + 120) / 1e6) < 1e-10)
  assert.equal(a.output, (25 * 20) / 1e6)
})

test('classify before fetch, ignoring system reminders, tool content and URL paths', () => {
  const msg = (kind, text) => ({
    type: 'user/message',
    data: { source: { kind }, content: [{ type: 'text', text }] },
  })
  let task = requestTask('other', msg('user', '查找当前版本号'))
  assert.equal(previewLimit(task), 2048)
  assert.equal(requestTask(task, msg('time-context', '新闻与天气')), task)
  assert.equal(requestTask(task, { type: 'tool/result' }), task)
  assert.equal(taskKind('https://example.org/weather/price'), 'other')
  assert.equal(previewLimit(taskKind('详细分析并对比价格')), 4096)
  assert.equal(previewLimit(taskKind('继续')), 4096)
  task = requestTask(task, msg('schedule', '收集新闻并总结为晨报'))
  assert.equal(previewLimit(task), 4096)
  assert.equal(previewLimit(task, true), 2048)
  assert.equal(previewLimit(taskKind('深度分析新闻'), true), 4096)
})
test('paired adaptive policy separates early stop from short previews and leaves read budget fixed', () => {
  const src = {
    task: 'lookup',
    text: 'first part. '.repeat(1000) + 'specific unique anchor phrase' + ' details'.repeat(50),
  }
  src.full = webTokens(src.text)
  assert.ok(src.full > 2048 && src.full < 4096)
  const i = src.text.indexOf('specific')
  src.depth = i + 24
  src.spans = [[i, i + 24]]
  const row = {
    rate: { input: 10, read: 1, write: 10, output: 20, fee: 0, version: 'test' },
    declared: true,
    u: { inputTokens: 5000, cacheReadTokens: 9000, outputTokens: 100 },
    blocks: [{ page: src, end: 14000, fresh: true }],
  }
  const { result } = adaptiveReport([[row]], { schema: 126, overhead: 104, output: 92 })
  assert.equal(result.current.pages, 0)
  assert.equal(result.stop.extra, 0)
  assert.equal(result.strictOnly.extra, 2)
  assert.equal(result.strict.searches, 1)
  assert.equal(result.strict.ranges, 0)
  assert.equal(result.strict.extra, 1)
  assert.equal(result.strict.remainingSign, 0)
})

test('an excerpt matching a URL suffix alone does not establish sufficient evidence', () => {
  const url = 'https://example.org/abcdefghijklmnopqrstuvwxyz'
  const text = url + ' The actual source sentence states the answer.'
  const i = url.length + 1
  const source = {
    text,
    spans: [
      [url.length - 24, url.length],
      [i, i + 24],
    ],
  }
  assert.equal(hasProseReference(source, 0, url.length), false)
  assert.equal(hasProseReference(source, i, text.length), true)
})
