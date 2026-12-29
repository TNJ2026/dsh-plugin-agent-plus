import { workspaceDirectory } from '../workspace-directory.js'
import { boardAssignees } from './assignees.js'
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

export async function openKanban(ctx, managed, features, config = {}) {
  const store = await openStore(ctx)
  const agents = boardAssignees(ctx, managed, store)
  let dispatcher
  const enabled = () => features.enabled('kanban')
  const policy = {
    ...Object.fromEntries(Object.entries(defaults).map(([key, value]) => [key, config[key] ?? value])),
    files: taskFiles(ctx),
    workspace: workspaceId => {
      const registry = ctx.get('workspaceRegistry')
      return workspaceDirectory(registry, registry?.get?.(workspaceId))
    },
    worktrees: () => !!ctx.get('worktrees')?.create,
    enabled, auto: () => enabled() && features.enabled('kanbanAutoDispatch'),
    archived: id => ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(id),
    wake: id => dispatcher?.wake(id),
  }
  const board = createBoard(store, agents, policy)
  if (!store.halted()) {
    const live = new Set(Array.from(store.tables.tasks.entries(), ([id]) => id))
    await policy.files.prune(live).catch(error => ctx.logger?.warn?.('看板文件清理失败：%s', String(error)))
  }
  return {
    start() {
      if (store.halted()) return
      dispatcher ??= startDispatcher(ctx, agents, board, policy, features)
    },
    scan: () => dispatcher?.scan(),
    ownsSession(sessionId) {
      const owner = agents.ownerOf(sessionId)
      return owner && Boolean(board.runForSession(owner))
    },
    async close() { dispatcher?.close(); await store.close() },
    registerRoute: web => registerRoute(web, { board, enabled, store }),
    registerTools: child => registerTools(child, { board, agents, enabled }),
  }
}
