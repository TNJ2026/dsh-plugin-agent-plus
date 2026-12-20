import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { installWebPages, webTokens } from '../lib/prompt-cache/web-pages.js'
import { ledger } from '../lib/prompt-cache/ledger.js'

const runtime = resolve(process.env.DSH_ROOT ?? '../deepseek-harness', 'packages/web/tool-web/lib/index.js')
test(
  'real DSH web_fetch pages round trip once, stay session private and charge only visible input',
  {
    skip: !existsSync(runtime) && 'requires built DSH_ROOT',
  },
  async (t) => {
    const load = (name) => import(createRequire(runtime).resolve('@deepseek-ai/' + name))
    const { Context } = await load('cordis')
    const ctx = new Context()
    const dir = mkdtempSync(join(tmpdir(), 'web-read-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const body = '这是网页文本 📄 hello there.\n'.repeat(1200) + 'END'
    let hits = 0
    const server = createServer((req, res) => {
      hits++
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.end(req.url === '/short' ? 'short' : body)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
    const url = 'http://127.0.0.1:' + server.address().port
    for (const name of [
      'session-data-persisted',
      'session-projection',
      'system-prompt',
      'tools',
      'tool-registry-native',
      'agent',
    ]) {
      const plugin = await load('dsh-' + name)
      await ctx.plugin(plugin.default ?? plugin)
    }
    const http = await load('dsh-web-fetch-http')
    await ctx.plugin((await load('dsh-web')).default, { fetchProvider: http.LOCAL_FETCH_PROVIDER_ID })
    await ctx.plugin(http, {})
    await ctx.plugin(await import(runtime), { search: false })
    ctx.provide('profileContext', { dir })
    let enabled = true
    const pages = installWebPages(ctx, () => enabled)
    const agent = {
      id: 'web',
      session: { id: 'web', requestContext: () => undefined },
      model: { current: () => ({ provider: 'test', model: 'test' }) },
    }
    const { createScope } = await load('dsh-scope')
    await ctx.plugin(
      Object.assign(
        (inner) => {
          createScope(inner, agent)
        },
        { inject: ['tools'] },
      ),
    )
    await (await load('dsh-agent')).agentEvents(ctx, agent).serial('agent/created', { source: 'startup' })
    const { ToolStep } = await load('dsh-tools/pipeline')
    const { executeToolFixture } = await load('dsh-tool-testkit')
    let seq = 0
    async function call(name, args) {
      const result = await executeToolFixture(ctx, {
        agent,
        toolStep: ToolStep.capture(ctx.tools, agent),
        signal: new AbortController().signal,
        callId: 'call-' + ++seq,
        name,
        arguments: args,
      })
      assert.equal(result.isError, false, result.content[0].text.slice(0, 200))
      return result.content[0].text
    }
    let part = await call('web_fetch', { url })
    assert.ok(part.startsWith('WebPage preview'), part.slice(0, 150))
    const messages = []
    let full = ''
    while (true) {
      assert.ok(webTokens(part) <= 4096)
      messages.push({ role: 'tool', content: [{ type: 'text', text: part }] })
      full += part.slice(part.indexOf('\n\n') + 2)
      const match = /Continue with web_read\(page="([^"]+)", offset=(\d+)\)/.exec(part)
      if (!match) break
      assert.equal(+match[2], full.length)
      part = await call('web_read', { page: match[1], offset: +match[2] })
    }
    assert.equal(hits, 1)
    assert.ok(full.endsWith(body))
    const root = join(dir, 'personal-context', 'web-pages')
    const file = join(
      root,
      readdirSync(root, { recursive: true }).find((x) => x.endsWith('.json')),
    )
    assert.equal(statSync(file).mode & 0o777, 0o600)
    const copy = JSON.parse(readFileSync(file))
    assert.equal(copy.body.content, body)
    assert.equal(copy.text, full)
    agent.session.id = 'other'
    assert.match(await call('web_read', { page: copy.id, offset: 0 }), /unavailable/)
    agent.session.id = 'web'
    assert.match(await call('web_read', { page: '../oops', offset: 0 }), /unavailable/)
    assert.match(await call('web_fetch', { url: url + '/short' }), /^Fetched /)
    enabled = false
    assert.equal(await call('web_fetch', { url }), full)
    const book = ledger(dir, 'CNY')
    const web = pages.measure('web', messages.slice(0, 2))
    assert.equal(web.length, 2)
    assert.deepEqual(pages.measure('other', messages), [])
    const request = {
      sessionId: 'web',
      provider: 'test',
      model: 'test',
      web,
      rate: { version: 'test', input: 10, read: 1, write: 10, output: 20, fee: 0 },
    }
    book.charge(request, 'normal', 'monitor', { inputTokens: web[0].size, cacheReadTokens: 9000, outputTokens: 2 })
    const { normal } = book.report().totals
    assert.equal(normal.webSkippedTokens, webTokens(full) - web[1].size)
    assert.equal(normal.webReadCost, (web[0].size * 10) / 1e6)
    assert.equal(normal.webSaved, normal.webSkippedTokens / 1e6)
    assert.equal(normal.webReadRequests, 1)
    assert.equal(normal.webReadRequestCost, normal.estimatedCost)
    const history = pages.measure('web', [...messages, { role: 'user', content: [{ type: 'text', text: 'hi' }] }])
    book.charge({ ...request, web: history }, 'normal', 'monitor', { inputTokens: 1, cacheReadTokens: 30000, outputTokens: 1 })
    const replay = book.report().totals.normal
    assert.equal(replay.webReadRequests, 1)
    assert.ok(replay.webReadCost > normal.webReadCost)
    book.charge({ ...request, rate: undefined }, 'normal', 'monitor', { inputTokens: 9000, outputTokens: 1 })
    assert.equal(book.report().totals.normal.webUnknown, 2)
    book.flush?.()
    assert.equal(ledger(dir, 'CNY').report().periods[1].totals.normal.webReadRequests, 1)
  },
)
