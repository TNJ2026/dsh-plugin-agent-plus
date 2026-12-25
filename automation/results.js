import { deliveryManager } from './delivery.js'
import { nativeResults } from './native-results.js'
import { schedulePublishers } from '../lib/feature-settings.js'

export function apply(ctx) {
  const dir = ctx.get('profileContext')?.dir
  const state = { reason: '需要启用自动化服务。' }
  if (dir) ctx.effect?.(() => {
    schedulePublishers.set(dir, state)
    return () => { if (schedulePublishers.get(dir) === state) schedulePublishers.delete(dir) }
  })
  ctx.inject(['schedule', 'storageDomain'], (scope) => {
    if (!dir) return
    if (typeof scope.schedule.registerResultPublisher === 'function') {
      state.reason = '当前调度器仅保留对话内结果。'
      return
    }
    if (!['history', 'catalog', 'view', 'edit'].every(key => typeof scope.schedule[key] === 'function')) {
      state.reason = '当前 DSH 缺少原生自动化投递所需的接口。'
      return
    }
    return scope.effect(async function* () {
      const publishers = new Map()
      const manager = deliveryManager(scope, dir, publishers)
      yield await nativeResults(scope, publishers, state)
      state.manager = manager
      state.reason = ''
      yield () => { delete state.manager; state.reason = '自动化服务不可用。' }
    })
  })
}
