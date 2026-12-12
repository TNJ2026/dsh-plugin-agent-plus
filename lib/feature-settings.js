import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { writeText } from './text-files.js'
import { reviewDefaults } from './memory-review.js'
import { skillReviewDefaults } from './skill-review.js'

const pathFor = dir => join(dir, 'personal-context', 'agent-plus.json')
const overrides = z.object({
  values: z.record(z.string(), z.boolean()),
  since: z.record(z.string(), z.number().nonnegative()).default({}),
})

function read(dir) {
  try {
    return overrides.parse(JSON.parse(readFileSync(pathFor(dir), 'utf8')))
  } catch (error) {
    if (error.code === 'ENOENT') return { values: {}, since: {} }
    throw error
  }
}

// The schedule publisher is a separate Cordis entry. Check the same profile
// immediately before sending, without relying on plugin initialization order.
export function scheduleImEnabled(dir) {
  return read(dir).values.scheduleIm ?? true
}

export function featureSettings(dir, config) {
  const defaults = {
    memory: true, soul: true, user: true, memoryWrite: true, memorySearch: true,
    reviewEnabled: config.reviewEnabled ?? reviewDefaults.enabled,
    reviewCorrectionTrigger: config.reviewCorrectionTrigger ?? reviewDefaults.correctionTrigger,
    skillReviewEnabled: config.skillReviewEnabled ?? skillReviewDefaults.enabled,
    learn: true, delegation: true, agentIm: true, scheduleIm: true, trainingExport: true,
  }
  const input = z.strictObject({
    key: z.enum([...Object.keys(defaults), 'toolSearchEnabled']), enabled: z.boolean(),
  })
  let state = read(dir)
  const enabled = key => state.values[key] ?? defaults[key]
  const listeners = new Set()
  function save(key, value) {
    const next = read(dir)
    if ((next.values[key] ?? defaults[key]) !== value && value &&
        (key === 'reviewEnabled' || key === 'skillReviewEnabled')) next.since[key] = Date.now()
    next.values[key] = value
    writeText(pathFor(dir), JSON.stringify(next, null, 2) + '\n')
    state = next
    for (const listener of listeners) listener()
  }

  return {
    enabled,
    since: key => state.since[key] ?? 0,
    subscribe(listener) {
      listener()
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    register(web, toolSearch, toolState, limits) {
      const snapshot = () => {
        const tool = toolState()
        return {
          values: { ...Object.fromEntries(Object.keys(defaults).map(key => [key, enabled(key)])),
            toolSearchEnabled: tool.enabled },
          toolSearchSupported: tool.supported, tools: tool.tools, limits,
        }
      }
      const json = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
      web.connection.fetch.register({
        path: '/api/dsh-personal-context/settings', methods: ['GET', 'POST'], requestBody: 'buffered',
        async fetch(request) {
          try {
            if (request.method === 'GET') return json(snapshot())
            if (request.headers.get('content-type') !== 'application/json') return json({ error: '请求格式无效。' }, 415)
            const parsed = input.safeParse(await request.json().catch(() => null))
            if (!parsed.success) return json({ error: '设置项或开关值无效。' }, 400)
            request.signal.throwIfAborted()
            const { key, enabled } = parsed.data
            if (key === 'toolSearchEnabled') await toolSearch.setEnabled(enabled)
            else save(key, enabled)
            return json(snapshot())
          } catch (error) {
            if (!request.signal.aborted) web.logger.warn('Agent Plus 设置读写失败：%s', String(error))
            return json({ error: '设置读写失败，请刷新后重试。' }, 500)
          }
        },
      })
    },
  }
}
