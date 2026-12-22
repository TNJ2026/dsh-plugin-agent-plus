// Offline walk-forward simulation. Only aggregate counts and costs leave the trace.
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadHistory, previewCalls, replay, summarize } from './cache-offload-backtest.mjs'

const money = n => Math.abs(n) < 0.005 ? '0.00' : n.toFixed(2)
const sum = (rows, f) => rows.reduce((s, r) => s + f(r), 0)
const net = r => r.gross - r.premium - 0.1 * (r.reread + r.carry)
const base = { scheduled: true, family: 'web' }

export const predictors = {
  always: () => true,
  day: ({ gap }) => gap >= 24,
  last: ({ history }) => history.at(-1) === true,
  streak: ({ history }) => history.length >= 2 && history.slice(-2).every(Boolean),
  smoothed: ({ history }) => history.length >= 2 && (1 + history.filter(Boolean).length) / (2 + history.length) >= 2 / 3,
  // Prior approximation: fully cold vs fully warm prefix, no speculative savings beyond this request.
  value({ history, input, candidates, rate, suffix }) {
    if (history.length < 2) return false
    const p = (1 + history.filter(Boolean).length) / (2 + history.length)
    const size = sum(candidates, c => c.length - 128)
    const retained = Math.max(0, suffix - size)
    const cold = size * rate.input
    const warm = size * rate.read - retained * (rate.input - rate.read)
    const restore = candidates.length * (Math.max(0, input - size) * rate.read + 128 * rate.output + 256 * rate.input)
      + size * rate.input
    return p * cold + (1 - p) * warm > 0.1 * restore
  },
}

export function compare(sessions, config) {
  const events = []
  const r = summarize(sessions, { ...base, ...config, audit: e => events.push(e) })
  const ahead = events.filter(e => e.prediction)
  const falseAlarm = ahead.filter(e => !e.poor)
  return { ...r, eligible: events.length, predicted: ahead.length, correct: ahead.length - falseAlarm.length,
    wrong: falseAlarm.length, missed: events.filter(e => e.poor && !e.prediction).length,
    wrongPremium: money(sum(falseAlarm, e => e.premium ?? 0)) }
}

const strategies = { after: { policy: 'after' }, oracle: { policy: 'oracle' } }
for (const [key, predict] of Object.entries(predictors)) {
  strategies[key] = { policy: 'predict', predict }
  if (key === 'always') continue
  strategies[key + 'Fallback'] = { policy: 'hybrid', predict }
}

// Start a fresh shadow at each qualifying return, with no previous edits.
// This measures the deployment-day effect without carrying savings from earlier cuts.
export function isolated(calls) {
  const out = []
  const labels = []
  replay(calls, { ...base, policy: 'none', audit: e => labels.push(e) })
  for (const e of labels) {
    const i = calls.findIndex(c => c.time === e.time)
    const end = calls.findIndex((c, j) => j > i && (c.gap >= 1 || c.epoch !== calls[i].epoch))
    const window = calls.slice(i - 1, end < 0 ? undefined : end)
    const after = replay(window, { ...base, policy: 'after' })
    const pre = replay(window, { ...base, policy: 'idle' })
    out.push({ date: new Date(e.time + 28800000).toISOString().slice(0, 16), hours: +e.gap.toFixed(2),
      low: e.poor, candidates: e.candidates, preCost: money(pre.premium), afterCost: money(after.premium),
      pre10: money(net(pre)), after10: money(net(after)), difference: money(net(pre) - net(after)) })
  }
  return out
}

// Re-run both policies, including future forecasts, after changing one return
// to a cache hit over the old prefix. Do not alter later measured requests.
export function stress(data) {
  const variants = []
  for (const calls of data) {
    const labels = []
    replay(calls, { ...base, policy: 'none', audit: e => labels.push(e) })
    for (const e of labels.filter(e => e.poor)) {
      variants.push(data.map(s => s !== calls ? s : s.map((c, j) =>
        c.time === e.time ? { ...c, reads: Math.min(s[j-1].input, c.input) } : c)))
    }
  }
  const warm = data.map(calls => calls.map((c, j) =>
    j && c.scheduled && c.gap >= 1 && c.reads <= 0.1 * calls[j-1].input
      ? { ...c, reads: Math.min(calls[j-1].input, c.input) } : c))
  const sustained = data.map(calls => calls.map((c, j) =>
    j && c.epoch === calls[j-1].epoch
      ? { ...c, reads: Math.max(c.reads, Math.min(calls[j-1].input, c.input)) } : c))
  const score = (sessions, config) => sum(sessions, calls => net(replay(calls, { ...base, ...config })))
  return Object.fromEntries(Object.entries(strategies).map(([key, config]) => {
    const diff = v => score(v, config) - score(v, strategies.after)
    const deltas = variants.map(diff)
    return [key, { gain10: money(diff(data)), warmReturnsNet10: money(score(warm, config)),
      sustainedWarmNet10: money(score(sustained, config)), trials: deltas.length,
      worstGain10: deltas.length ? money(Math.min(...deltas)) : null,
      better: deltas.filter(n => n > 1e-9).length }]
  }))
}

export async function run(root) {
  const { sessions, combined, root: main, child } = await loadHistory(root)
  const totals = ({ logs, sources, requests, input, reads, missing, unpriced }) =>
    ({ logs, sources, requests, input, reads, missing, unpriced })
  const scenario = data => ({
    policies: Object.fromEntries(Object.entries(strategies).map(([k, v]) => [k, compare(data, v)])),
    oneMoreWarm: stress(data),
    independent: data.flatMap(isolated).sort((a, b) => a.date.localeCompare(b.date)),
    allToolsIdle: summarize(data, { policy: 'idle' }),
    allWebIdle: summarize(data, { policy: 'idle', family: 'web' }),
  })
  return { coverage: { combined: totals(combined), main: totals(main), child: totals(child) },
    recorded: scenario(sessions), preview4096: scenario(sessions.map(previewCalls)) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await run(process.argv[2] ?? join(homedir(), '.dsh/sessions')), null, 2))
}
