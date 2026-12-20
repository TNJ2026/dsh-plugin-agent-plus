// Opt-in billable A/B. Synthetic documents and timestamps, real DSH agent,
// DeepSeek calls, tool round trips and usage. Never load a user's session.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { deepseekPrice } from '../lib/prompt-cache/deepseek-pricing.js'

assert.equal(process.env.DSH_PAID_OFFLOAD_TEST, '1')
const { withRuntime } = await import('./cache-live-runtime.mjs')
const plugin = resolve(process.argv[2] ?? '.')
const { installPromptCache } = await import(pathToFileURL(resolve(plugin, 'lib/prompt-cache/index.js')))
const { createAssistantMessage, createToolResultMessage } = await import(pathToFileURL(
  resolve(process.env.DSH_ROOT ?? '../deepseek-harness', 'packages/llm/llm/lib/index.js')))
const txt = text => ({ type: 'text', text })
const dir = mkdtempSync(resolve(tmpdir(), 'ap-web-trial-'))
mkdirSync(resolve(dir, 'personal-context'))

async function trial({ ctx, provider, model, createUserMessage }, cache, seed, codes, target) {
  const agent = await ctx.agentLoop.create(randomUUID(), { provider, model })
  const s = agent.session
  const append = (type, data) => s.append(type, data, { surfaceOp: 'append' })
  const answer = content => append('assistant/message', { turn: 1, step: 1,
    message: createAssistantMessage({ source: { provider, model }, content }),
    stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }] })
  const now = Date.now
  try {
    Date.now = () => now() - 7200000
    s.append('turn/start', { turn: 1 })
    s.append('step/start', { turn: 1, step: 1 })
    append('user/message', createUserMessage({ source: { kind: 'user' },
      content: [txt(seed + ' 演示网页数据，供后续核验。')] }))
    for (const [i, code] of codes.entries()) {
      const name = i % 2 ? 'web_search' : 'web_fetch', id = 'call_' + i
      answer([{ type: 'tool-call', id, name, arguments: JSON.stringify({ query: '记录' + i }) }])
      const record = '归档数据 ' + i + ' ' + 'river apple blue '.repeat(1000) + ' 记录' + i + '：确认码 ' + code
      append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({
        callId: id, content: [txt(record)], isError: false }) })
    }
    answer([txt('记录完成。')])
    s.append('step/end', { turn: 1, step: 1 })
    s.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  } finally { Date.now = now }
  const original = s.deriveMessages()
  const first = s.seq
  const before = cache.report().offload.actual
  const prompt = target == null ? '回复 OK。' :
    '请查找历史中记录' + target + '的确认码。原文可见时直接回答，仅在出现明确的本地引用时用 web_read 读取。只回复确认码。'
  agent.followup(createUserMessage({ source: { kind: 'schedule' }, content: [txt(prompt)] }))
  await agent.whenIdle()
  assert.equal(s.eventAt(s.seq - 1).data.reason?.kind, 'completed')
  const final = s.deriveMessages()
  assert.deepEqual(final.filter(m => m.role === 'tool').slice(0, codes.length), original.filter(m => m.role === 'tool'))
  const response = final.at(-1).content.filter(c => c.type === 'text').map(c => c.text).join('').trim()
  const after = cache.report().offload.actual
  const row = { correct: target == null || response === codes[target], cuts: after.results - before.results,
    reads: after.reads - before.reads, attempts: 0, calls: 0, cold: 0, hit: 0, out: 0, firstCold: 0, firstHit: 0, microCNY: 0 }
  for (let i = first; i < s.seq; i++) {
    const e = s.eventAt(i)
    if (e.type !== 'assistant/message') continue
    row.attempts += e.data.message.content.filter(c => c.type === 'tool-call' && c.name === 'web_read').length
    const u = e.data.usage, price = deepseekPrice(provider, model, e.time)
    const cold = u.inputTokens + (u.cacheWriteTokens ?? 0)
    if (!row.calls++) { row.firstCold = cold; row.firstHit = u.cacheReadTokens }
    row.cold += cold
    row.hit += u.cacheReadTokens
    row.out += u.outputTokens
    row.microCNY += cold * price.input + u.cacheReadTokens * price.read + u.outputTokens * price.output
  }
  assert.ok(row.calls)
  return row
}

try {
  await withRuntime(async runtime => {
    const { ctx } = runtime
    ctx.provide('profileContext', { dir })
    let active = false
    const cache = installPromptCache(ctx, { mode: 'monitor', deepseekOfficialPricing: true }, {
      enabled: k => k === 'promptCacheEnabled' || (k === 'cacheScheduledOffload' && active),
      subscribe: () => () => {},
    })
    for (const warm of [false, true]) for (const target of [5, 0, 1]) {
      const codes = Array.from({ length: 6 }, () => randomUUID().slice(0, 8).toUpperCase())
      for (const on of (target === 0 ? [true, false] : [false, true])) {
        const seed = randomUUID()
        active = false
        const prime = warm ? await trial(runtime, cache, seed, codes, null) : null
        active = on
        const row = await trial(runtime, cache, seed, codes, target)
        console.log(JSON.stringify({ warm, target, on, ...row, primeCost: prime?.microCNY ?? 0 }))
        assert.equal(row.cuts, on ? 4 : 0)
      }
    }
    cache.stop()
  })
} finally { rmSync(dir, { recursive: true, force: true }) }
