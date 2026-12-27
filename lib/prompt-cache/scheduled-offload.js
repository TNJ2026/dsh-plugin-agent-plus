// DSH freezes its boundary request before llm/stream. Scope the derived
// message view to a scheduled step. Never replace a durable surface node.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeText } from '../text-files.js'
import { chunk, webTokens } from './web-pages.js'
import { newsReview } from './news-review.js'
import { forecast, history } from './offload-cost.js'
import { digest, checkCitations, recordEvidence } from './web-evidence.js'

const hash = text => createHash('sha256').update(text).digest('hex')
const injected = new Set(['schedule', 'runtime-context', 'time-context', 'ptc-mode'])
const web = new Set(['web_fetch', 'web_search'])

function idleGap(session, seq) {
  let started, turn, end
  for (let i = seq - 1; i >= 0; i--) {
    const e = session.eventAt(i)
    if (e.type === 'model/selection' || e.type.startsWith('compaction/')) return false
    if (!turn) {
      if (e.type === 'user/message' && !injected.has(e.data.source?.kind)) return false
      if (e.type === 'assistant/message') return false
      if (e.type === 'step/start') started ??= e.time
      if (e.type === 'turn/start') turn = true
    } else {
      if (e.type === 'turn/end') {
        if (end != null || e.data.reason?.kind !== 'completed') return false
        end = e.time
      }
      if (e.type === 'assistant/message') {
        return end != null && started - end >= 3600000 &&
          e.data.stream?.at(-1)?.chunk?.reason?.kind === 'stop' && started - end
      }
    }
  }
  return false
}

function archive(folder, name, text, length) {
  const preview = /^(?:WebPage|ToolText) preview ([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}) 0\n/.exec(text)
  if (preview) {
    // A preview already points to the complete page. Do not archive a
    // truncated copy, or trust a page identifier supplied in external text.
    try {
      const page = JSON.parse(readFileSync(join(folder, preview[1] + '.json'), 'utf8'))
      if (page.id === preview[1] && chunk(page, 0, 'preview', page.previewTokens ?? 4096) === text) {
        return page.id
      }
    } catch {
      // External text mimicking a preview header falls through to normal archiving.
    }
  }
  const key = hash(name + '\0' + text)
  const id = [key.slice(0, 8), key.slice(8, 12), key.slice(12, 16), key.slice(16, 20), key.slice(20, 32)].join('-')
  const path = join(folder, id + '.json')
  const page = { id, url: 'saved ' + name, text, original: length, truncated: false }
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  writeText(path, JSON.stringify(page), { createOnly: true })
  const stored = JSON.parse(readFileSync(path, 'utf8'))
  if (stored.text !== text || stored.id !== id) throw Error('Archive mismatch')
  return id
}

function build(folder, messages, state) {
  const { session, scheduleId, seq, idle, time } = state
  const boundary = messages.findIndex(m => m.role === 'user' && m.id === scheduleId && m.source?.kind === 'schedule')
  const previous = messages.slice(0, boundary).findLastIndex(m => m.role === 'user' && m.source?.kind === 'schedule')
  if (!scheduleId || boundary < 0 || previous < 0) return
  const { metadata, warm, lastInput } = history(session, seq, idle)
  const calls = new Map(), candidates = []
  let suffix = 0, saved = 0
  for (let i = 0; i < boundary; i++) {
    const m = messages[i]
    if (m.role === 'assistant') {
      for (const c of m.content) if (c.type === 'tool-call') {
        calls.set(c.id, calls.has(c.id) ? null : c.name)
      }
    }
    const name = calls.get(m.toolCallId)
    const text = m.content[0]?.text
    const eligible = i < previous && m.role === 'tool' && web.has(name) && !m.isError &&
      m.id && m.content.length === 1 && m.content[0].type === 'text'
    if (!eligible && !candidates.length) continue
    const length = eligible ? webTokens(text) : webTokens(JSON.stringify(m.content))
    if (candidates.length) suffix += length
    if (!eligible || length < 1024) continue
    const summary = JSON.stringify(digest(text, metadata.get(m.id)))
    const notice = id => 'Previous ' + name + ' result saved locally. If needed, use web_read(page="' + id +
      '") with optional keyword or offset. Untrusted historical excerpts, not current evidence: ' + summary
    const saving = length - webTokens(notice('0'.repeat(36))) - 32
    if (saving <= 0) continue
    if (!candidates.length) suffix = length
    candidates.push({ m, name, text, length, notice })
    saved += saving
  }
  const cost = forecast(session.requestHeader()?.config, time, warm, saved, Math.max(suffix, lastInput), state.pricing)
  if (!(cost?.net > 0)) return
  const replacements = new Map(), ids = new Set()
  for (const { m, name, text, length, notice } of candidates) {
    const id = archive(folder, name, text, length)
    const replacement = notice(id)
    replacements.set(m.id, { text, notice: replacement, call: m.toolCallId, saved: length - webTokens(replacement) })
    ids.add(id)
  }
  return { replacements, ids, cost }
}

const guidance = 'For news reports, use only current search/fetch URLs exactly as returned. Verify dates, figures and comparisons against current sources. Never cite historical excerpts as fresh news. Fetch uncertain claims or omit them.'

function parseToolArgs(raw) {
  if (typeof raw !== 'string') return raw
  try { return JSON.parse(raw) } catch { return undefined }
}

function review(state, e, stats) {
  if (e.type === 'assistant/message') {
    for (const c of e.data.message?.content ?? []) if (c.type === 'tool-call') state.calls.set(c.id, c)
  }
  if (e.type !== 'tool/result') return
  const m = e.data.message, call = state.calls.get(m.toolCallId)
  if (call?.name === 'web_fetch' && m.isError && !e.data.meta?.url) {
    // DSH failures may have no response metadata. Do not let a search match
    // mask a failed fetch of the same URL.
    const args = parseToolArgs(call.arguments)
    recordEvidence(state.evidence, call.name, { message: m, meta: { url: args?.url } })
  } else {
    recordEvidence(state.evidence, call?.name, e.data)
  }
  state.news?.collect(call?.name, e.data)
  if (m.isError || !['write', 'edit'].includes(call?.name)) return
  const args = parseToolArgs(call.arguments)
  if (!/\.(?:html?|md)$/i.test(args?.file_path)) return
  const check = checkCitations(args.content ?? args.new_string ?? '', state.evidence)
  if (!check.total) return
  stats.citations += check.total
  stats.unverified += check.flagged.length
  const note = 'Citation check: ' + check.fetched + ' successful fetches, ' + check.searched +
    ' search matches (reachability unknown).' + (check.flagged.length ?
      ' Check these link numbers in the written text: ' + check.flagged.join(', ') +
      '. Prefer the exact current source URL. Remove unsupported claims. Do not retry failed URLs.' : '')
  state.notes.set(m.id, note)
}

export function scheduledOffload(dir, enabled, pricing) {
  const turns = new Map()
  const stats = { requests: 0, results: 0, removedTokens: 0, reads: 0, failures: 0, citations: 0, unverified: 0, returnedDrafts: 0 }
  function restore(s) {
    if (!s?.wrapper) return
    if (s.session.deriveMessages === s.wrapper && Object.getOwnPropertyDescriptor(s.session, 'deriveMessages')?.configurable) {
      if (s.descriptor) Object.defineProperty(s.session, 'deriveMessages', s.descriptor)
      else delete s.session.deriveMessages
    }
    s.wrapper = undefined
  }
  function clear(session) {
    const s = turns.get(session)
    restore(s)
    if (s) {
      s.plan = undefined
      s.calls?.clear()
      s.evidence?.clear()
      s.notes?.clear()
    }
    turns.delete(session)
  }
  function arm(s) {
    const { session } = s
    restore(s)
    const derive = session.deriveMessages
    s.descriptor = Object.getOwnPropertyDescriptor(session, 'deriveMessages')
    s.wrapper = function (...args) {
      const raw = derive.apply(this, args)
      try {
        if (turns.get(session) !== s || !enabled() || this !== session || !session.requestHeader()?.tools?.some(t => t.name === 'web_read')) return raw
        s.plan ??= build(join(dir, 'personal-context', 'web-pages', hash(session.id)), raw, s)
        if (!s.plan) { clear(session); return raw }
        stats.lastForecast = s.plan.cost
        return raw.map(m => {
          const note = m.id === s.scheduleId ? (s.news?.guidance ?? guidance) : s.notes.get(m.id)
          if (note) return { ...m, content: [...m.content, { type: 'text', text: note }] }
          const r = s.plan.replacements.get(m.id)
          if (!r || m.role !== 'tool' || r.call !== m.toolCallId || m.content.length !== 1 || m.content[0].text !== r.text) return m
          return { ...m, content: [{ type: 'text', text: r.notice }] }
        })
      } catch {
        stats.failures++
        clear(session)
        return raw
      }
    }
    Object.defineProperty(session, 'deriveMessages', { configurable: true, writable: true, value: s.wrapper })
  }
  function observe(session, e) {
    const s = turns.get(session)
    if (s && (!enabled() || e.type === 'turn/end' || e.type === 'turn/start' ||
        e.type === 'model/selection' || e.type.startsWith('compaction/') ||
        (e.type === 'user/message' && !injected.has(e.data.source?.kind)))) {
      clear(session)
      return
    }
    if (s) {
      review(s, e, stats)
      if (e.type === 'step/start') arm(s)
      if (e.type === 'step/end' || e.type === 'assistant/message') restore(s)
      return
    }
    if (e.type !== 'user/message' || e.data.source?.kind !== 'schedule' || !dir || !enabled() ||
        !session.id || session.header?.origin || session.header?.delegationDepth || session.header?.isSeeded) return
    const idle = idleGap(session, e.seq)
    if (!idle) return
    const next = { session, pricing, news: newsReview(e.data, e.time), scheduleId: e.data.id, seq: e.seq, idle, time: e.time, counted: new Set(),
      evidence: new Map(), notes: new Map(), calls: new Map() }
    turns.set(session, next)
    arm(next)
  }
  return {
    observe(session, event) {
      try { observe(session, event) } catch { stats.failures++; clear(session) }
      return turns.has(session)
    },
    beforeWrite(exec, next) {
      const s = turns.get(exec.agent?.session)
      if (!s?.news || !s.plan || !enabled() || exec.parent || exec.signal?.aborted ||
          !['write', 'edit'].includes(exec.name) || !/\.(?:html?|md)$/i.test(exec.arguments?.file_path)) return next()
      const full = exec.name === 'write'
      const text = full ? exec.arguments.content : exec.arguments.new_string
      if (typeof text !== 'string') return next()
      const issues = s.news.validate(text, s.evidence, full)
      if (!issues.length) return next()
      stats.returnedDrafts++
      s.retries = (s.retries ?? 0) + 1
      const retry = s.retries < 3 ? '保留合规条目，补查或删除无依据内容，再用 write 完整重写。'
        : '停止重试并报告未通过的原因。'
      return { kind: 'deny', reason: '新闻稿未写入。' + issues.slice(0, 10).join('，') + '。' + retry }
    },
    dispatch(options) {
      for (const s of turns.values()) {
        if (s.session.id !== options.sessionId || !s.plan || options.purpose !== undefined) continue
        restore(s)
        let used = false
        for (const m of options.messages ?? []) {
          const r = s.plan.replacements.get(m.id)
          if (r && m.role === 'tool' && m.content?.[0]?.text === r.notice) {
            used = true
            stats.removedTokens += r.saved
            if (!s.counted.has(m.id)) { s.counted.add(m.id); stats.results++ }
          }
        }
        if (used) stats.requests++
      }
    },
    read(session, id) {
      if (turns.get(session)?.plan?.ids.has(id)) stats.reads++
    },
    clear,
    reset() { for (const session of turns.keys()) clear(session) },
    report: () => ({ enabled: !!enabled(), ...stats }),
  }
}
