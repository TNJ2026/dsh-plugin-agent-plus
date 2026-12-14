import { deliveryManager } from './delivery.js'
import { nativeResults } from './native-results.js'
import { scheduleImEnabled, schedulePublishers } from '../lib/feature-settings.js'
import Schema from '@deepseek-ai/schemastery'
import { z } from 'zod'

export const Config = Schema.object({
  routes: Schema.array(Schema.object({
    taskId: Schema.string().required(),
    bot: Schema.string().required(),
    chat: Schema.string().required(),
    from: Schema.string().required(),
  })).default([]),
})

const routeList = z.array(z.object({
  taskId: z.string().min(1),
  bot: z.string().regex(/^[^|]+$/),
  chat: z.string().regex(/^[^|]+$/),
  from: z.iso.datetime({ precision: 3 }),
})).refine(routes => new Set(routes.map(route => route.taskId)).size === routes.length, {
  message: 'A task can have only one IM result destination.',
})

export function apply(ctx, config) {
  const routes = routeList.parse(config.routes ?? [])
  const dir = ctx.get('profileContext')?.dir
  const state = { reason: routes.length ? '需要启用自动化和 IM 服务。' : '请先配置自动化任务的 IM 投递目标。' }
  if (dir) ctx.effect?.(() => {
    schedulePublishers.set(dir, state)
    return () => { if (schedulePublishers.get(dir) === state) schedulePublishers.delete(dir) }
  })
  ctx.inject(['schedule', 'storageDomain'], (scope) => {
    if (!dir || typeof scope.schedule.registerResultPublisher === 'function') return
    if (!['history', 'catalog', 'view', 'edit'].every(key => typeof scope.schedule[key] === 'function')) {
      state.reason = '当前 DSH 缺少原生自动化投递所需的接口。'
      return
    }
    state.native = true
    return scope.effect(async function* () {
      const publishers = new Map()
      const manager = deliveryManager(scope, dir, routes, publishers)
      yield await nativeResults(scope, dir, publishers, state)
      state.manager = manager
      state.reason = ''
      yield () => { delete state.manager; state.reason = '自动化服务不可用。' }
    })
  })
  if (routes.length === 0) return
  ctx.inject(['schedule', 'im'], (scope) => {
    if (typeof scope.schedule.registerResultPublisher !== 'function') return
    const publishers = new Map()
    for (const route of routes) {
      const chat = route.bot + '|' + route.chat
      publishers.set(route.taskId, {
        destination: 'im:' + chat,
        from: route.from,
        async send(body, operationId) {
          try {
            if (dir && !scheduleImEnabled(dir)) return 'failed'
            const result = await scope.im.send(chat, body, { operationId })
            switch (result.status) {
              case 'confirmed': return 'sent'
              case 'failed': return 'failed'
              case 'partial':
              case 'uncertain': return 'unknown'
              default: throw new Error('Unrecognized IM delivery status.')
            }
          } catch (error) {
            if (error instanceof Error && error.name === 'ImError'
              && (error.code === 'access' || error.code === 'unavailable')) return 'failed'
            throw error
          }
        },
      })
    }
    for (const [id, publisher] of publishers) scope.effect(() => scope.schedule.registerResultPublisher(id, publisher))
    scope.effect(() => {
      state.reason = ''
      return () => { state.reason = '需要启用自动化和 IM 服务。' }
    })
  })

  const ready = ctx.get('appReady')
  if (ready) {
    ctx.effect(() => ready.onReady(() => {
      if (!ctx.get('im')) ctx.logger.error('Scheduled IM results require the IM bundle in this profile.')
    }))
  }
}
