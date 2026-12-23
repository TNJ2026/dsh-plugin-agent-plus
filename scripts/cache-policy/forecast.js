import { calibration } from './calibration.js'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { writeText } from '../../lib/text-files.js'
import { batchedPersistence } from '../../lib/prompt-cache/persistence.js'
import { sessionKey } from '../../lib/prompt-cache/ledger.js'

const hour = 3600000
const day = 24 * hour
const key = z.string().regex(/^[a-f0-9]{32}$/)
const history = z.array(z.object({
  id: key, route: key, last: z.number().int().nonnegative(),
  turns: z.number().int().min(1).max(13),
  activity: z.number().min(0).max(10),
  cadence: z.number().nonnegative().max(day),
})).max(512)
const routeOf = r => sessionKey(JSON.stringify([r.provider, r.model]))

// A profile stores bounded activity summaries, never messages or replay state.
// Only fully idle sessions inform the prior, including those with no return.
export function followupHistory(dir, adaptive = true) {
  const feedback = adaptive ? calibration(dir) : undefined
  const path = dir && join(dir, 'personal-context', 'prompt-followups-v1.json')
  let rows = [], unreadable = false, writeFailed = false
  if (path) {
    try { rows = history.parse(JSON.parse(readFileSync(path, 'utf8'))) }
    catch (e) { unreadable = e.code !== 'ENOENT' }
  }

  const persistence = batchedPersistence(() => {
    try { writeText(path, JSON.stringify(rows)); writeFailed = false }
    catch { writeFailed = true }
    return !writeFailed
  })
  const save = () => { if (path && !unreadable) persistence.schedule() }
  function prune(now) {
    const keep = rows.filter(r => now - r.last < 30 * day && r.last <= now)
    if (keep.length === rows.length) return false
    rows = keep
    return true
  }
  if (prune(Date.now())) save()

  function reset(sessionId) {
    const id = sessionKey(sessionId)
    const index = rows.findIndex(r => r.id === id)
    if (index >= 0) {
      rows.splice(index, 1)
      save()
    }
  }

  function complete(request, now = Date.now()) {
    prune(now)
    const id = sessionKey(request.sessionId), route = routeOf(request)
    const index = rows.findIndex(r => r.id === id)
    const prior = index >= 0 ? rows[index] : null
    const gap = prior ? now - prior.last : Infinity
    const current = prior?.route === route && gap < day
    if (index >= 0) rows.splice(index, 1)
    rows.push({ id, route, last: now,
      turns: current ? Math.min(13, prior.turns + 1) : 1,
      activity: current ? Math.min(10, prior.activity * 2 ** (-gap / (6 * hour)) + 1) : 0,
      cadence: current ? (7 * prior.cadence + Math.min(gap, 2 * hour)) / 8 : 0 })
    if (rows.length > 512) rows.shift()
    if (feedback) feedback.complete(id, route, predict(request, now).baseFollowups, now)
    save()
  }

  function predict(request, now = Date.now()) {
    const id = sessionKey(request.sessionId), route = routeOf(request)
    const row = rows.find(r => r.id === id && r.route === route)
    if (!row || row.last > now || now - row.last >= day) return { followups: 0 }
    // Compare sessions that reached a similar stage. Sparse history should
    // not override strong local evidence or cause a first-turn summary.
    const stage = Math.min(3, row.turns)
    let samples = 0, weight = 0, remaining = 0, longReturns = 0
    for (const r of rows) {
      const age = now - r.last
      if (r === row || r.route !== route || age < day || age >= 30 * day || r.turns < stage) continue
      const w = 2 ** (-age / (14 * day))
      weight += w
      remaining += w * Math.min(10, r.turns - stage)
      longReturns += w * Math.min(1, r.cadence / hour)
      samples++
    }
    const activity = (5 * row.activity + remaining) / (5 + weight)
    // A rapid burst alone is weak evidence for returning after hours.
    // Increase persistence only when observed gaps support it.
    const regularity = row.cadence / (row.cadence + hour / 2)
    const halfLife = hour / 8 + regularity * row.cadence + (hour / 2) * longReturns / (5 + weight)
    const idleMs = now - row.last
    const limit = Math.min(10, row.turns - 1 + Math.min(2, row.turns - 1))
    const decay = 2 ** (-idleMs / halfLife)
    const base = Math.min(limit, Math.floor(activity + 0.5))
    const baseFollowups = Math.min(limit, Math.floor((activity + 0.5) * decay))
    const { bias, calibrationSamples } = feedback?.correction(id, route, base, now) ?? { bias: 0, calibrationSamples: 0 }
    const followups = baseFollowups === 0 ? 0 :
      Math.min(limit, Math.max(0, baseFollowups + Math.round(bias * decay)))
    return { followups, baseFollowups, calibrationSamples, adjustment: followups - baseFollowups,
      activityTurns: Math.round(row.activity), idleMs, historySamples: samples, halfLifeMinutes: Math.round(halfLife / 60000) }
  }
  return { complete, predict, reset, calibration: feedback?.report,
    flush() { persistence.flush(); feedback?.flush() },
    discard: (sessionId, now) => feedback?.discard(sessionId ? sessionKey(sessionId) : undefined, now), storageError: () => unreadable || writeFailed }
}
