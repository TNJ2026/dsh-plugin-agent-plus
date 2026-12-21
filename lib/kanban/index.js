import { boardAssignees } from './assignees.js'
import { notificationTargets } from './targets.js'
import { destination } from './schema.js'
import { startNotifications } from './notifications.js'
import { taskFiles } from './files.js'
import { startDispatcher } from './dispatcher.js'
import { createBoard } from './board.js'
import { registerRoute } from './routes.js'
import { openStore } from './store.js'
import { registerTools } from './tools.js'

export const defaults = {
  kanbanDispatchIntervalSeconds: 30, kanbanMaxRunsPerAgent: 1, kanbanRunTimeoutSeconds: 3600,
  kanbanStopTimeoutSeconds: 30, kanbanFailureLimit: 2, kanbanPromptMaxChars: 64000,
}

export async function openKanban(ctx, managed, features, config = {}, imAgents = managed) {
  const store = await openStore(ctx)
  const agents = boardAssignees(ctx, managed, store)
  let dispatcher, stopNotifications
  const enabled = () => features.enabled('kanban')
  const targets = notificationTargets(ctx, imAgents)
  const policy = {
    notificationTargets: actor => policy.im() ? targets.list(actor) : [],
    ...Object.fromEntries(Object.entries(defaults).map(([key, value]) => [key, config[key] ?? value])),
    files: taskFiles(ctx),
    workspace: workspaceId => ctx.get('workspaceRegistry')?.get?.(workspaceId)?.path,
    creatorChat(sessionId) {
      if (!features.enabled('kanbanDirectIm') || !policy.im()) return
      const trigger = ctx.get('im')?.sessions?.trigger?.(sessionId)
      if (!trigger || trigger.via !== 'platform' || !trigger.addressed || trigger.chat?.ref?.type !== 'direct' || trigger.thread ||
          trigger.sender?.self !== false || trigger.sender.isBot || !trigger.sender.id) return
      const { key, bot, ref } = trigger.chat
      if (key === bot + '|' + ref.id && destination.safeParse(key).success) return key
    },
    im: () => features.enabled('scheduleIm') && !!ctx.get('im')?.send,
    worktrees: () => !!ctx.get('worktrees')?.create,
    enabled, auto: () => enabled() && features.enabled('kanbanAutoDispatch'),
    archived: id => ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(id),
    wake: id => dispatcher?.wake(id),
  }
  const board = createBoard(store, agents, policy)
  return {
    start() {
      if (store.halted()) return
      stopNotifications ??= startNotifications(ctx, store, features, targets.canDeliver)
      dispatcher ??= startDispatcher(ctx, agents, board, policy, features)
    },
    scan: () => dispatcher?.scan(),
    ownsSession(sessionId) {
      const owner = agents.ownerOf(sessionId)
      return owner && Boolean(board.runForSession(owner))
    },
    async close() { stopNotifications?.(); dispatcher?.close(); await store.close() },
    registerRoute: web => registerRoute(web, { board, enabled, store }),
    registerTools: child => registerTools(child, { board, agents, enabled }),
  }
}
