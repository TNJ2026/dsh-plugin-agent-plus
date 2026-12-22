// Local-only trace replay. Never emit URLs, identifiers, arguments or page content.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deepseekPrice } from '../lib/prompt-cache/deepseek-pricing.js'
import { tokens } from '../lib/prompt-cache/ledger.js'
import { cost } from '../lib/prompt-cache/economics.js'
import { chunk, targeted, webTokens } from '../lib/prompt-cache/web-pages.js'

const limits = [1024, 2048, 4096, 8192]
const sum = (xs, f) => xs.reduce((n, x) => n + f(x), 0)
const money = (n) => (Math.abs(n) < 0.005 ? '0.00' : n.toFixed(2))
const total = (u) => u.inputTokens + u.cacheReadTokens + (u.cacheWriteTokens ?? 0)
export function paginate(text, limit) {
  const full = webTokens(text)
  if (full <= limit) return { full, preview: full, reads: [] }
  const id = createHash('sha256')
    .update(text)
    .digest('hex')
    .slice(0, 32)
    .replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
  const page = {
    id,
    text,
    url: /^Fetched (\S+)/.exec(text)?.[1] ?? '',
    truncated: text.includes('(Content truncated.'),
  }
  const result = { full, reads: [], page }
  let start = 0
  while (start < text.length) {
    const part = chunk(page, start, start ? 'read' : 'preview', limit)
    const end = Number(/\nRange \[\d+, (\d+)\) of /.exec(part)[1])
    if (!(end > start)) throw Error('no progress')
    if (start) result.reads.push({ size: webTokens(part), start })
    else result.preview = webTokens(part)
    start = end
  }
  result.length = text.length
  return result
}

// Diagnostic only. Literal overlap cannot establish whether a model needed to read a section.
export function references(pages, outputs) {
  const index = new Map()
  for (const [seq, page] of pages) {
    page.depth = 0
    page.spans = []
    const start = page.text.startsWith('Fetched ') ? page.text.indexOf('\n\n') + 2 : 0
    for (let i = start; i + 24 <= page.text.length; i++) {
      const key = page.text.slice(i, i + 24)
      if (!/[\p{L}\p{N}]{3}/u.test(key)) continue
      if (!index.has(key)) index.set(key, { seq, page, end: i + 24 })
      else if (index.get(key)?.seq !== seq) index.set(key, null)
    }
  }
  for (const { seq, text, user, visible } of outputs) {
    for (let i = 0; i + 24 <= text.length; i++) {
      const key = text.slice(i, i + 24),
        match = index.get(key)
      if (!match) continue
      if (!user && seq > match.seq && visible?.has(match.seq)) {
        match.page.depth = Math.max(match.page.depth, match.end)
        match.page.spans.push([match.end - 24, match.end])
      }
      index.delete(key)
    }
  }
}

export function controlPage(text) {
  return /^WebPage preview .*\nSource: http:\/\/127\.0\.0\.1:(55676\/test|56016\/verify|60664\/page|61144\/page)(?: \(upstream truncated\))?\n/.test(
    text,
  )
}

// Select the preview at call time, without inspecting results or future messages.
export function taskKind(text) {
  const t = text.replace(/https?:\/\/[^\s，。]+/gi, ' ')
  if (/全文|通读|逐段|翻译|深入|深度|详细分析|对比|比较|综述|full text|translate|compare|in.depth/i.test(t))
    return 'broad'
  if (/晨报|简报|早报|新闻|news\b|briefing/i.test(t)) return 'news'
  if (/总结|摘要|分析|调研|概述|汇总|综述|summary|summariz|analyse|analyze/i.test(t)) return 'broad'
  if (
    /关键词|关键字|定位|查找|检索|提取|查询|核实|核对|是否|有没有|多少|天气|价格|版本号|\b(find|locate|extract|verify|price|weather)\b/i.test(
      t,
    )
  )
    return 'lookup'
  return 'other'
}

export function requestTask(current, event) {
  if (event.type !== 'user/message' || !['user', 'schedule'].includes(event.data.source?.kind)) return current
  return taskKind(
    event.data.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n'),
  )
}
export function previewLimit(kind, shortNews = false) {
  return kind === 'lookup' || (shortNews && kind === 'news') ? 2048 : 4096
}

function scan(events, meter, stats, cal) {
  let task = 'other'
  const atCall = new Map()
  const calls = new Map(),
    pages = new Map(),
    rows = [],
    outputs = []
  const session = {
    eventAt(seq) {
      const e = events[seq + 1]
      return e.type === 'assistant/message' ? { ...e, data: { ...e.data, usage: undefined } } : e
    },
  }
  let start,
    tools = [],
    control = false,
    legacy = false,
    readInput,
    sample
  for (const e of events) {
    task = requestTask(task, e)
    if (e.type === 'step/start') start = e.time
    if (e.type === 'request/header') {
      tools = e.data.header.tools ?? []
      const schema = tools.find((t) => t.name === 'web_read')
      if (schema) cal.schema = Math.max(cal.schema, webTokens(JSON.stringify(schema)))
    }
    const m = e.data?.message
    if (e.type === 'tool/result' && calls.get(m.toolCallId) === 'web_fetch') {
      if (m.isError) {
        stats.errors++
        continue
      }
      const text = m.content.map((p) => p.text ?? '').join('')
      if (controlPage(text)) {
        control = true
        continue
      }
      if (!text || text.startsWith('WebPage preview ') || m.content.some((p) => p.type !== 'text')) {
        stats.unsupported++
        continue
      }
      pages.set(e.seq, { text, full: webTokens(text), task: atCall.get(m.toolCallId) ?? 'other' })
    }
    if (e.type === 'user/message' || e.type === 'assistant/message') {
      for (const part of (m ?? e.data).content ?? []) {
        const text =
          part.type === 'tool-call' ? JSON.stringify(part.arguments) : part.type === 'text' ? part.text : undefined
        if (text) outputs.push({ seq: e.seq, text, user: e.type === 'user/message' })
      }
    }
    if (e.type === 'tool/result' && control && calls.get(m.toolCallId) === 'web_read' && readInput) {
      const text = m.content[0].text
      const size = webTokens(text)
      readInput += size
      sample.size = size
      sample.kind = text.startsWith('WebPage range ')
        ? 'range'
        : text.startsWith('WebPage search ')
          ? text.includes('No matches.')
            ? 'miss'
            : 'search'
          : 'read'
      if (sample.kind === 'miss' && !text.includes('Skip dependent reads')) {
        sample.kind = 'legacyMiss'
        legacy = true
      }
    }
    if (e.type !== 'assistant/message') continue
    const { provider, model } = m.source
    const u = tokens(e.data.usage)
    if (readInput && u) {
      sample.delta = total(u) - readInput
      if (sample.kind === 'miss') sample.afterMiss = u.outputTokens
      if (sample.kind === 'read') {
        cal.outputs.push(sample.output)
        cal.deltas.push(sample.delta)
      }
      cal.samples.push(sample)
      readInput = undefined
    }
    for (const c of m.content)
      if (c.type === 'tool-call') {
        calls.set(c.id, c.name)
        if (c.name === 'web_fetch') {
          stats.fetch++
          atCall.set(c.id, task)
        }
        if (c.name === 'web_read') {
          stats.read++
          if (control && u) {
            sample = { output: u.outputTokens, legacy }
            readInput = total(u)
          }
        }
      }
    const rate = Number.isFinite(start) && deepseekPrice(provider, model, start)
    if (
      !rate ||
      u?.cacheReadTokens == null ||
      !total(u) ||
      !['stop', 'max-tokens', 'tool-calls'].includes(e.data.stream?.at(-1)?.chunk?.reason?.kind)
    ) {
      stats.unpricedOrIncomplete++
      continue
    }
    const row = { rate, u, blocks: [], declared: tools.some((t) => t.name === 'web_fetch') }
    if (pages.size) {
      session.seq = e.seq
      const { nodes, totalTokens } = meter.measure(session)
      // Keep measured page lengths exact; scale only the other surface nodes to usage.
      const visible = nodes.filter((n) => pages.has(n.seq))
      const ids = new Set(visible.map((n) => n.seq))
      for (let i = outputs.length - 1; i >= 0 && outputs[i].seq === e.seq; i--) outputs[i].visible = ids
      const rest = total(u) - sum(visible, (n) => pages.get(n.seq).full)
      if (rest < 0) throw Error('page lengths exceed recorded usage')
      const scale = rest / Math.max(1, totalTokens - sum(visible, (n) => n.tokens))
      let tail = 0
      for (const n of [...nodes].reverse()) {
        const p = pages.get(n.seq)
        if (!p) {
          tail += n.tokens * scale
          continue
        }
        const end = total(u) - Math.round(tail)
        row.blocks.push({ page: p, end, fresh: !p.seen })
        p.seen = true
        tail += p.full
      }
    }
    rows.push(row)
  }
  if (control) {
    stats.controls++
    return
  }
  if (pages.size) {
    references(pages, outputs)
    stats.matched += [...pages.values()].filter((p) => p.depth).length
    stats.webSessions++
  }
  stats.success += pages.size
  stats.visible += [...pages.values()].filter((p) => p.seen).length
  return rows
}

export function charge(n, cached, rate) {
  const hit = Math.max(0, Math.min(n, cached))
  return (hit * rate.read + (n - hit) * rate.input) / 1e6
}
const directedModes = ['fixed4096', 'target', 'snippet', 'wide', 'fallback', 'extraMiss', 'unseen']
// Hindsight proxy: the best literal is not known at fetch time. Model a
// separate miss + sequential fallback rather than assuming perfect retrieval.
export function hasProseReference(source, left, right) {
  // Keep UTF-16 indices aligned when masking URLs, including partial URL matches.
  const masked = source.text.replace(/https?:\/\/[^\s<>"）)]+/gi, (s) => ' '.repeat(s.length))
  return source.spans.some(
    ([a, b]) => a >= left && b <= right && (masked.slice(a, b).match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 16,
  )
}

export function directed(source, plan, limit, mode) {
  const { page, reads } = plan
  if (mode === 'fixed4096' || mode === 'fixedStop' || mode === 'evidence') limit = 4096
  const previewEnd = reads[0].start
  const pad = mode === 'wide' ? 1536 : 512
  const windows = []
  for (const [left, right] of source.spans.slice().sort((a, b) => a[0] - b[0])) {
    if (right <= previewEnd) continue
    const last = windows.at(-1)
    if (last && left <= last.right + 2 * pad) last.right = Math.max(last.right, right)
    else windows.push({ left, right })
  }
  // Stress test: every page with no observed tail citation also needs one unseen section.
  if (mode === 'unseen' && !windows.length) {
    const left = Math.max(previewEnd, page.text.length - 160)
    windows.push({ left, right: Math.min(left + 24, page.text.length) })
  }
  const calls = []
  const push = (kind, t) => {
    const size = webTokens(t)
    if (size > limit) throw Error('budget exceeded')
    calls.push({ kind, size })
  }
  if (mode === 'extraMiss' || (mode === 'fallback' && windows.length)) {
    push('miss', targeted(page, { keyword: 'test-miss-' + page.id.slice(0, 8) }, false, limit))
    if (mode === 'fallback') return calls.concat(reads.filter((r) => r.start < source.depth))
  }
  for (const { left, right } of windows) {
    const keyword = page.text
      .slice(left, left + 24)
      .split(/[\r\n]/)
      .sort((a, b) => b.length - a.length)[0]
    const search = targeted(page, { keyword }, false, limit)
    push('search', search)
    const snippets = [...search.matchAll(/^\n?Match \[(\d+), \d+\) · Range \[(\d+), (\d+)\)$/gm)]
    if (!snippets.some((m) => +m[1] >= left && +m[1] < left + 24)) {
      return calls.concat(reads.filter((r) => r.start < source.depth))
    }
    const covered = snippets.some((m) => +m[2] <= left && +m[3] >= right)
    if (covered && (mode === 'snippet' || mode === 'fixedStop')) continue
    if (covered && mode === 'evidence' && hasProseReference(source, left, right)) continue
    let offset = Math.max(previewEnd, left - pad),
      end = Math.min(page.text.length, right + pad)
    if (/[\uDC00-\uDFFF]/.test(page.text[offset])) offset--
    if (/[\uDC00-\uDFFF]/.test(page.text[end])) end++
    while (offset < end) {
      const part = targeted(page, { offset, end }, false, limit)
      push('range', part)
      const next = Number(/\nRange \[\d+, (\d+)\) of /.exec(part)[1])
      if (!(next > offset && next <= end)) throw Error('invalid targeted range')
      offset = next
    }
  }
  return calls
}

export function replay(rows, policy, mode, cal, miss = 64) {
  const a = {
    gross: 0,
    read: 0,
    context: 0,
    output: 0,
    schema: 0,
    cut: 0,
    cached: 0,
    pages: 0,
    requests: 0,
    extra: 0,
    needed: 0,
    searches: 0,
    ranges: 0,
    misses: 0,
    net: 0,
  }
  for (const { rate, u, blocks, declared } of rows) {
    const input = total(u)
    const schema = declared ? cal.schema : 0
    a.schema += charge(schema, u.cacheReadTokens ? schema : 0, rate)
    let prefix = input + schema,
      changed = false
    const fresh = []
    for (const { page, end, fresh: first } of blocks) {
      const limit = typeof policy === 'function' ? policy(page) : policy
      if (page.full <= limit) continue
      const plan = (page[limit] ??= paginate(page.text, limit))
      const cut = page.full - plan.preview
      const hit = Math.max(0, Math.min(cut, u.cacheReadTokens - (end - cut)))
      a.cut += cut
      a.cached += hit
      a.gross += charge(cut, hit, rate)
      prefix -= cut
      changed = true
      if (first) a.pages++
      const depth = mode === 'literal' ? page.depth : mode * plan.length
      const reads =
        directedModes.includes(mode) || mode === 'fixedStop' || mode === 'evidence'
          ? (plan[mode] ??= directed(page, plan, limit, mode))
          : mode === 'once'
            ? plan.reads.slice(0, 1)
            : plan.reads.filter((r) => r.start < depth)
      if (first && reads.length) a.needed++
      for (const r of reads) {
        // The ordinary continuation already pays its original output. Only the
        // tool invocation and returned content are additional input on later turns.
        const config = cal[r.kind] ?? cal
        const size = r.size + config.overhead
        if (first) {
          fresh.push({ size, output: config.output })
          if (r.kind === 'search') a.searches++
          if (r.kind === 'range') a.ranges++
          if (r.kind === 'miss') a.misses++
        } else {
          prefix += size
          a.read += charge(size, (size * hit) / cut, rate)
        }
      }
    }
    if (changed) a.requests++
    for (const { size, output } of fresh) {
      // Each additional call reuses the previous prompt and appends one cold result.
      a.context += charge(prefix, prefix - miss, rate) + rate.fee
      a.output += (output * rate.output) / 1e6
      a.read += charge(size, 0, rate)
      a.extra++
      prefix += size
    }
  }
  a.net = a.gross - a.schema - a.read - a.context - a.output
  return a
}

// Hold read limits fixed when comparing previews. Attribute differences on
// identical sessions, removing the same dominant session across policies.
export function adaptiveReport(books, cal) {
  const rows = books.flat()
  const tasks = {}
  for (const { blocks } of rows)
    for (const { page, fresh } of blocks) {
      if (!fresh) continue
      const t = (tasks[page.task] ??= { pages: 0, over2048: 0, over4096: 0, quoted: 0 })
      t.pages++
      if (page.full > 2048) t.over2048++
      if (page.full > 4096) t.over4096++
      if (page.depth) t.quoted++
    }
  const strict = (p) => previewLimit(p.task)
  const news = (p) => previewLimit(p.task, true)
  const policies = {
    current: [4096, 'fixed4096'],
    stop: [4096, 'fixedStop'],
    evidence: [4096, 'evidence'],
    strictEvidence: [strict, 'evidence'],
    newsEvidence: [news, 'evidence'],
    strictOnly: [strict, 'fixed4096'],
    strict: [strict, 'fixedStop'],
    newsOnly: [news, 'fixed4096'],
    news: [news, 'fixedStop'],
    short: [2048, 'fixedStop'],
  }
  const base = sum(rows, (r) => cost(r.rate, r.u))
  const evaluate = (rs, k, miss = 64) => replay(rs, ...policies[k], cal, miss)
  const baseline = evaluate(rows, 'current')
  const sessions = books.map((b) => evaluate(b, 'current'))
  const largest = sessions.findIndex((b) => b.gross === Math.max(...sessions.map((r) => r.gross)))
  const result = {}
  for (const key of Object.keys(policies)) {
    const a = evaluate(rows, key)
    const stop = evaluate(rows, 'stop')
    const stopPolicy = ['evidence', 'strictEvidence', 'newsEvidence'].includes(key) ? 'evidence' : 'stop'
    const paired = books.map((b) => evaluate(b, key).net - evaluate(b, stopPolicy).net)
    const independent = sum(
      paired.filter((_, i) => i !== largest),
      (x) => x,
    )
    const deltaOnly = sum(paired, (x) => x)
    const diffs = books.map((b, i) => evaluate(b, key).net - sessions[i].net)
    const without = diffs.filter((_, i) => i !== largest)
    const diff = a.net - baseline.net
    const cold = evaluate(rows, key, Infinity).net - evaluate(rows, 'current', Infinity).net
    const margin = sum(without, (x) => x)
    result[key] = {
      pages: a.pages,
      needed: a.needed,
      searches: a.searches,
      ranges: a.ranges,
      extra: a.extra,
      net: money(a.net),
      total: money(base - a.net),
      gross: money(a.gross),
      read: money(a.read),
      context: money(a.context),
      output: money(a.output),
      delta: money(diff),
      vsStop: money(a.net - stop.net),
      vsStopSign: Math.sign(a.net - stop.net),
      vsSameStop: money(deltaOnly),
      independentSign: Math.abs(independent) < 1e-10 ? 0 : Math.sign(independent),
      independent: money(independent),
      topPct: deltaOnly > 1e-10 ? +((100 * paired[largest]) / deltaOnly).toFixed(2) : null,
      wins: diffs.filter((x) => x > 1e-10).length,
      losses: diffs.filter((x) => x < -1e-10).length,
      withoutLargest: money(margin),
      remainingSign: Math.abs(margin) < 1e-10 ? 0 : Math.sign(margin),
      deltaCold5: money(0.95 * diff + 0.05 * cold),
      coldBreakEvenPct: diff > 0 && cold < 0 ? +((100 * diff) / (diff - cold)).toFixed(2) : null,
    }
  }
  return { tasks, result }
}

export function compare(books, cal) {
  const rows = books.flat()
  const base = sum(rows, (r) => cost(r.rate, r.u))
  const input = sum(rows, (r) => total(r.u)),
    cached = sum(rows, (r) => r.u.cacheReadTokens)
  const strategies = {}
  for (const limit of limits) {
    const metrics = {}
    const zero = replay(rows, limit, 0, cal).net
    const full = replay(rows, limit, 1, cal).net
    metrics.breakEvenFullPct = full < 0 ? +((100 * zero) / (zero - full)).toFixed(2) : null
    for (const mode of [0, 'once', 0.25, 0.5, 1, 'literal', ...directedModes]) {
      const a = replay(rows, limit, mode, cal)
      const sessions = books.map((b) => replay(b, limit, mode, cal))
      const best = sessions.reduce((x, y) => (x.gross > y.gross ? x : y), { gross: 0, net: 0 })
      metrics[mode] = {
        pages: a.pages,
        sessions: sessions.filter((b) => b.pages).length,
        requests: a.requests,
        extra: a.extra,
        needed: a.needed,
        searches: a.searches,
        ranges: a.ranges,
        misses: a.misses,
        cut: a.cut,
        cached: a.cached,
        gross: money(a.gross),
        schema: money(a.schema),
        read: money(a.read),
        context: money(a.context),
        output: money(a.output),
        net: money(a.net),
        miss5: money(0.95 * a.net + 0.05 * replay(rows, limit, mode, cal, Infinity).net),
        topShare: a.gross ? +((100 * best.gross) / a.gross).toFixed(2) : null,
        cost: money(base - a.net),
        withoutTop: money(a.net - best.net),
        coldNet: money(replay(rows, limit, mode, cal, Infinity).net),
      }
    }
    strategies[limit] = metrics
  }
  const paired = {}
  for (const mode of directedModes) {
    const diffs = books.map((b) => replay(b, 2048, mode, cal).net - replay(b, 4096, mode, cal).net)
    const diff = sum(diffs, (n) => n)
    const remaining = diff - Math.max(0, ...diffs)
    const winnerShare = diff > 0 ? +((100 * Math.max(...diffs)) / diff).toFixed(2) : null
    const cold = replay(rows, 2048, mode, cal, Infinity).net - replay(rows, 4096, mode, cal, Infinity).net
    const extraOutput = Object.fromEntries(
      ['search', 'range', 'miss'].map((k) => [
        k,
        { ...cal[k], output: (cal[k] ?? cal).output + 1000, overhead: (cal[k] ?? cal).overhead + 1000 },
      ]),
    )
    const stress = { ...cal, ...extraOutput }
    const stressDiff = replay(rows, 2048, mode, stress).net - replay(rows, 4096, mode, stress).net
    paired[mode] = {
      winnerShare,
      remainingSign: Math.sign(remaining),
      extra1000: money(stressDiff),
      delta: money(diff),
      wins: diffs.filter((x) => x > 0).length,
      losses: diffs.filter((x) => x < 0).length,
      withoutBest: money(diff - Math.max(0, ...diffs)),
      coldBreakEvenPct: diff > 0 && cold < 0 ? +((100 * diff) / (diff - cold)).toFixed(2) : null,
    }
  }
  return {
    adaptive: adaptiveReport(books, cal),
    paired,
    requests: rows.length,
    declared: rows.filter((r) => r.declared).length,
    input,
    cached,
    base: money(base),
    pageRequests: rows.filter((r) => r.blocks.length).length,
    strategies,
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.argv[2] ?? join(homedir(), '.dsh/sessions')
  const files = readdirSync(root, { recursive: true })
    .filter((f) => f.endsWith('.jsonl.zstd'))
    .sort()
  const file = resolve(process.env.DSH_ROOT ?? '../deepseek-harness', 'packages/llm/token-meter/lib/index.js')
  const { TokenMeter } = await import(file)
  const { Context } = await import(createRequire(file).resolve('@deepseek-ai/cordis'))
  const ctx = new Context(),
    meter = new TokenMeter(ctx),
    books = []
  const stats = {
    files: files.length,
    roots: 0,
    controls: 0,
    fetch: 0,
    errors: 0,
    success: 0,
    visible: 0,
    read: 0,
    unsupported: 0,
    unpricedOrIncomplete: 0,
    matched: 0,
    webSessions: 0,
  }
  const cal = { samples: [], schema: 0, outputs: [], deltas: [], overhead: 104 }
  try {
    for (const f of files) {
      const data = execFileSync('zstd', ['-dc', '--', join(root, f)], {
        encoding: 'utf8',
        maxBuffer: 128 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const events = data.trimEnd().split('\n').map(JSON.parse)
      const h = events[0]
      if (h.type !== 'session') throw Error('invalid session')
      if (!h.origin && !h.delegationDepth && !h.isSeeded) stats.roots++
      const rows = scan(events, meter, stats, cal)
      if (rows?.length) books.push(rows)
    }
  } finally {
    await ctx.fiber.dispose()
  }
  cal.output = cal.outputs.length ? Math.ceil(sum(cal.outputs, (n) => n) / cal.outputs.length) : 100
  if (cal.deltas.length) cal.overhead = Math.ceil(sum(cal.deltas, (n) => n) / cal.deltas.length)
  // Exclude the old speculative range read after a miss from current calibration.
  for (const kind of ['search', 'range', 'miss']) {
    const samples = cal.samples.filter((s) => s.kind === kind && !s.legacy)
    if (samples.length)
      cal[kind] = {
        output: Math.ceil(sum(samples, (s) => s.output) / samples.length),
        overhead: Math.ceil(sum(samples, (s) => s.delta) / samples.length),
      }
  }
  if (!cal.schema) cal.schema = 80
  // Only aggregated calibration data leave the replay.
  const { samples, outputs, deltas, ...rates } = cal
  console.log(JSON.stringify({ ...stats, cal: rates, sources: books.length, ...compare(books, cal) }, null, 2))
}
