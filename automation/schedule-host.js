import ScheduleService from './service.js'
import { TYPERT } from './typert.host.js'

export const inject = ['typert']
export const Config = ScheduleService.Config

export function apply(ctx, config) {
  ctx.effect(() => ctx.typert.register(TYPERT))
  ctx.plugin(ScheduleService, config)
}
