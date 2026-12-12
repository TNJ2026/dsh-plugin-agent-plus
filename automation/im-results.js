import { scheduleImEnabled } from '../lib/feature-settings.js'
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
  if (routes.length === 0) return

  ctx.inject(['schedule', 'im'], (scope) => {
    for (const route of routes) {
      const chat = route.bot + '|' + route.chat
      scope.effect(() => scope.schedule.registerResultPublisher(route.taskId, {
        destination: 'im:' + chat,
        from: route.from,
        async send(body, operationId) {
          try {
            const dir = ctx.get('profileContext')?.dir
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
      }))
    }
  })

  const ready = ctx.get('appReady')
  if (ready) {
    ctx.effect(() => ready.onReady(() => {
      if (!ctx.get('im')) ctx.logger.error('Scheduled IM results require the IM bundle in this profile.')
    }))
  }
}
