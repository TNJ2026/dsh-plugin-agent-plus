import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { readRecoverableJson, writeText } from './text-files.js'
import { reviewDefaults } from './memory-review.js'
import { skillReviewDefaults } from './skill-review.js'

export const schedulePublishers = new Map()

const pathFor = dir => join(dir, 'personal-context', 'agent-plus.json')
const options = {
  previewThreshold: z.union([z.literal(6000), z.literal(8192), z.literal(12000)]),
  previewTokens: z.union([z.literal(2048), z.literal(4096), z.literal(8192)]),
  historyDays: z.union([z.literal(7), z.literal(30), z.literal(90)]),
  compressionTokens: z.union([z.literal(32000), z.literal(64000), z.literal(128000)]),
  idleMs: z.union([z.literal(30000), z.literal(60000), z.literal(300000)]),
}
const optionInput = z.discriminatedUnion('key', Object.entries(options).map(([key, value]) =>
  z.strictObject({ key: z.literal(key), value })))
const overrides = z.object({
  cacheOptions: z.object(options).partial().default({}),
  values: z.record(z.string(), z.boolean()),
  since: z.record(z.string(), z.number().nonnegative()).default({}),
})

function read(dir) {
  return readRecoverableJson(pathFor(dir), value => overrides.parse(value), { values: {}, since: {} })
}

// The schedule publisher is a separate Cordis entry. Check the same profile
// immediately before sending, without relying on plugin initialization order.
export function scheduleImEnabled(dir, deliveredAt = Infinity) {
  const { values, since } = read(dir)
  return (values.scheduleIm ?? true) && deliveredAt >= (since.scheduleIm ?? 0)
}

// An explicit Agent Plus preference always supersedes the old standalone switch.
function legacyKanbanEnabled(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'dsh-plugin-kanban', 'settings.json'), 'utf8'))?.enabled === true
  } catch {
    return false
  }
}

export function featureSettings(dir, config) {
  const defaults = {
    cacheScheduledOffload: false,
    promptCacheEnabled: ['monitor', 'refresh'].includes(config.promptCache?.mode),
    promptCacheAutoCompact: false, promptCacheAutoRenew: false,
    cacheContentPreview: false, cacheStablePrefix: true, cacheDiagnostics: true, cacheBySession: true,
    cacheObserve: false, cacheHistory: true,
    memoryWrite: true, memorySearch: true, cleanupWorkspaceMemory: true,
    reviewEnabled: config.reviewEnabled ?? reviewDefaults.enabled,
    reviewCorrectionTrigger: config.reviewCorrectionTrigger ?? reviewDefaults.correctionTrigger,
    skillReviewEnabled: config.skillReviewEnabled ?? skillReviewDefaults.enabled,
    learn: true, delegation: true, kanban: legacyKanbanEnabled(dir), kanbanAutoDispatch: false, kanbanDirectIm: false, scheduleIm: true, trainingExport: true,
  }
  const input = z.union([optionInput, z.strictObject({
    key: z.enum([...Object.keys(defaults), 'toolSearchEnabled']), enabled: z.boolean(),
  })])
  const c = config.promptCache?.compaction
  const optionDefaults = { previewThreshold: 6000, previewTokens: 4096, historyDays: 30, compressionTokens: c?.earlyMinTokens ?? 32000,
    idleMs: c?.earlyIdleMs ?? 30000 }
  let state = read(dir)
  const option = key => state.cacheOptions?.[key] ?? optionDefaults[key]
  const enabled = key => state.values[key] ?? defaults[key]
  const listeners = new Set()
  function save(key, value) {
    const next = read(dir)
    if ((next.values[key] ?? defaults[key]) !== value && value &&
        (key === 'reviewEnabled' || key === 'skillReviewEnabled' || key === 'scheduleIm')) next.since[key] = Date.now()
    delete next.values.cacheWebPreview
    delete next.values.cacheTextPreview
    delete next.values.cacheShowCosts
    if (Object.hasOwn(options, key)) (next.cacheOptions ??= {})[key] = value
    else next.values[key] = value
    writeText(pathFor(dir), JSON.stringify(next, null, 2) + '\n')
    state = next
    for (const listener of listeners) listener()
  }

  return {
    enabled, option,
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
          cacheOptions: { ...optionDefaults, ...state.cacheOptions },
          cacheCompactionReady: config.promptCache?.compaction?.budget > 0 &&
            (config.promptCache.compaction.early || config.promptCache.mode === 'refresh'),
          cacheRenewalReady: config.promptCache?.mode === 'refresh' && config.promptCache.budget > 0 &&
            (config.promptCache.maxRefreshes ?? 3) > 0 && !!config.promptCache.routes?.some(r => r.refresh),
          scheduleImUnavailable: schedulePublishers.get(dir)?.native && !web.get('im')?.send
            ? '未加载 IM 服务，仍可使用文件投递。' : schedulePublishers.get(dir)?.reason ?? '当前宿主未加载自动化投递扩展。',
          scheduleNative: schedulePublishers.get(dir)?.native,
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
            else save(key, enabled ?? parsed.data.value)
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
