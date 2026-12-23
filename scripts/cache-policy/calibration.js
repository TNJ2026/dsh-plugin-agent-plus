import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { writeText } from '../../lib/text-files.js'
import { batchedPersistence } from '../../lib/prompt-cache/persistence.js'

const day = 86400000
const hash = z.string().regex(/^[a-f0-9]{32}$/)
const count = z.number().int().min(0).max(10)
const schema = z.array(z.object({
  id: hash, route: hash, at: z.number().int().nonnegative(), raw: count, actual: count,
})).max(2048)
const band = n => n >= 6 ? 6 : n >= 3 ? 3 : 1

// Learn from ordinary conversations, including skips and non-returns.
// A sample is frozen after one day; compare against the uncorrected estimate
// to avoid feeding the previous correction back into itself.
export function calibration(dir) {
  const path = dir && join(dir, 'personal-context', 'prompt-calibration-v1.json')
  let samples = [], unreadable = false, failed = false
  if (path) {
    try { samples = schema.parse(JSON.parse(readFileSync(path, 'utf8'))) }
    catch (e) { unreadable = e.code !== 'ENOENT' }
  }
  const persistence = batchedPersistence(() => {
    try { writeText(path, JSON.stringify(samples)); failed = false }
    catch { failed = true }
    return !failed
  })
  const save = () => { if (path && !unreadable) persistence.schedule() }
  function prune(now) {
    const length = samples.length
    samples = samples.filter(s => now >= s.at && now - s.at < 30 * day)
    return length !== samples.length
  }
  if (prune(Date.now())) save()

  function discard(id, now = Date.now()) {
    const length = samples.length
    samples = samples.filter(s => (id && s.id !== id) || now - s.at >= day)
    if (length !== samples.length) save()
  }

  function complete(id, route, raw, now) {
    let dirty = prune(now)
    let pending = false
    for (const s of samples) {
      if (s.id !== id || now - s.at >= day) continue
      if (s.route !== route) { discard(id, now); dirty = true; break }
      if (s.actual < 10) { s.actual++; dirty = true }
      if (band(s.raw) === band(raw)) pending = true
    }
    if (raw > 0 && !pending) {
      samples.push({ id, route, raw, actual: 0, at: now })
      if (samples.length > 2048) samples.shift()
      dirty = true
    }
    if (dirty) save()
  }

  function correction(id, route, raw, now) {
    const seen = new Set()
    let residual = 0, weight = 0
    if (raw > 0 && !unreadable && !failed) {
      for (let i = samples.length - 1; i >= 0; i--) {
        const s = samples[i], age = now - s.at
        if (age < day || age >= 30 * day || s.id === id || seen.has(s.id) ||
            s.route !== route || band(s.raw) !== band(raw)) continue
        seen.add(s.id)
        const w = 2 ** (-age / (14 * day))
        residual += w * Math.max(-4, Math.min(4, s.actual - s.raw))
        weight += w
      }
    }
    const bias = seen.size < 5 ? 0 : Math.max(-2, Math.min(2, residual / (weight + 5)))
    return { bias, calibrationSamples: seen.size }
  }
  function report(now = Date.now()) {
    if (prune(now)) save()
    const mature = samples.filter(s => now - s.at >= day).length
    return { mature, pending: samples.length - mature, storageError: failed || unreadable }
  }
  return { complete, correction, discard, report, flush: persistence.flush }
}
