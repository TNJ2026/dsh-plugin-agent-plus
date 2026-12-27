import { workspaceDirectory } from '../workspace-directory.js'
// Default DSH task sessions are not registered as managed agents.
import { agentProvider } from '../agent-models.js'
const prefix = 'default:'
const sessionPrefix = 'session-kanban-'

export function boardAssignees(ctx, managed, store) {
  const registry = () => ctx.get('workspaceRegistry')
  const workspace = id => registry()?.get?.(id.slice(prefix.length))
  const directory = item => workspaceDirectory(registry(), item)
  const describe = item => {
    if (!item) return
    const path = directory(item)
    return {
      id: prefix + item.id, workspaceId: item.id, defaultAgent: true,
      name: '默认 Agent · ' + (item.title || path), workspace: path,
      enabled: !!ctx.get('sessionController')?.create && !!ctx.get('sessionController')?.resolveAgent,
    }
  }

  const get = id => id?.startsWith(prefix) ? describe(workspace(id)) : managed.get(id)
  const workspaceForTask = task => task.assigneeId?.startsWith(prefix) ? task.assigneeId.slice(prefix.length) :
    task.workspaceId === null ? undefined : task.workspaceId ?? (task.assigneeId ? managed.legacyWorkspaceFor?.(task.assigneeId) ?? get(task.assigneeId)?.workspaceId : undefined)
  const workspaceForSession = sessionId => registry()?.list?.().find(item => item.sessionIds?.includes(sessionId))?.id ??
    managed.delegatedOwnerOf?.(sessionId)?.workspaceId
  const liveAgent = id => ctx.get('agents')?.get?.(id)
  const liveSession = id => ctx.get('sessions')?.get?.(id)
  const archived = id => registry()?.archivedSessionIds?.includes(id)
  const imSession = id => ctx.get('im')?.sessions?.trigger?.(id)
  const selection = id => liveAgent(id)?.model?.current?.()
  const isOrdinary = header => !header?.origin && !header?.delegationDepth
  const hasWorktreeRun = sessionId => {
    for (const [, row] of store.tables.runs.entries()) {
      if (row.sessionId === sessionId && (row.useWorktree || row.worktree)) return true
    }
    return false
  }
  const existingBinding = (sessionId, agentId, workspaceId, choice, header) => {
    if (!sessionId || !agentId || !workspaceId || workspaceForSession(sessionId) !== workspaceId ||
        archived(sessionId) || imSession(sessionId) || !isOrdinary(header) || hasWorktreeRun(sessionId)) return false
    const session = liveSession(sessionId)
    const liveCwd = session && ctx.get?.('workingDirectory')?.get?.(session)
    const expectedCwd = directory(registry()?.get?.(workspaceId))
    if ((liveCwd && liveCwd !== expectedCwd) || (header?.cwd && header.cwd !== expectedCwd)) return false
    const bound = managed.ownerOf(sessionId)
    if (bound) return bound.ready && bound.agentId === agentId
    if (sessionId.startsWith(sessionPrefix)) {
      const original = store.tables.runs.get(sessionId.slice(sessionPrefix.length))
      return original?.agentId === agentId && agentId.startsWith(prefix) && original.sessionId === sessionId
    }
    if (agentId.startsWith(prefix)) return agentId === prefix + workspaceId &&
      ![agentProvider, 'agent-plus-codex', 'agent-plus-claude', 'agent-plus-antigravity'].includes(choice?.provider)
    return choice?.provider === agentProvider && choice.model === agentId
  }
  function reusableOwner(row, agent) {
    if (!row?.reusedSession || !row.sessionId) return
    const session = agent?.session ?? liveSession(row.sessionId)
    const choice = agent?.model?.current?.() ?? selection(row.sessionId)
    if (!existingBinding(row.sessionId, row.agentId, row.workspaceId, choice, session?.header)) return
    return { agentId: row.agentId, sessionId: row.sessionId, operationId: row.id, ready: true,
      defaultAgent: row.agentId.startsWith(prefix), reusedSession: true }
  }
  function idle(agent) {
    return agent?.status === 'idle' && !(agent.inbox?.nextTurn?.length || agent.inbox?.nextStep?.length)
  }
  function activeReuse(sessionId) {
    for (const [, row] of store.tables.runs.entries()) {
      if (row.reusedSession && row.sessionId === sessionId && row.endedAt == null &&
          store.tables.tasks.get(row.taskId)?.currentRunId === row.id) return row
    }
  }
  return {
    workspaceForTask, workspaceForSession,
    hasWorkspaceSessions: () => Boolean(registry()?.list?.().some(w => w.sessionIds?.length)),
    workspaceExists: id => !!registry()?.get?.(id),
    list: () => [...(registry()?.list?.() ?? []).map(describe), ...managed.list()],
    async existingSessions(workspaceId, agentId, signal) {
      const controller = ctx.get('sessionController')
      if (!controller?.list || !registry()?.get?.(workspaceId) || !get(agentId)?.enabled) return []
      const { items } = await controller.list({}, signal)
      return items.filter(row => row.formatStatus !== 'migration-required' &&
        existingBinding(row.sessionId, agentId, workspaceId, selection(row.sessionId) ?? row.projections?.values?.modelSelection?.next, row))
        .map(row => ({ id: row.sessionId, title: row.projections?.values?.title || '未命名会话', running: row.running }))
    },
    canUseExisting(sessionId, agentId, workspaceId) {
      // Cold sessions are checked against their restored model before execution.
      const bound = managed.ownerOf(sessionId)
      const agent = liveAgent(sessionId)
      const session = liveSession(sessionId)
      if (bound || agent || sessionId.startsWith(sessionPrefix)) {
        return existingBinding(sessionId, agentId, workspaceId, selection(sessionId), session?.header ?? agent?.session?.header)
      }
      return !!(agentId && workspaceId && workspaceForSession(sessionId) === workspaceId && !archived(sessionId) && !imSession(sessionId) && isOrdinary(session?.header))
    },
    existingBusy(sessionId) {
      const agent = liveAgent(sessionId)
      const operationId = managed.ownerOf(sessionId)?.operationId ?? (sessionId.startsWith(sessionPrefix) ? sessionId.slice(sessionPrefix.length) : undefined)
      const owningRun = operationId && store.tables.runs.get(operationId)
      return !!(owningRun && owningRun.endedAt == null && store.tables.tasks.get(owningRun.taskId)?.currentRunId === owningRun.id) ||
        (agent ? !idle(agent) : false)
    },
    async resolveExisting(row) {
      const { agent } = await ctx.get('sessionController').resolveAgent(row.sessionId)
      if (!agent || agent.session?.id !== row.sessionId || !reusableOwner(row, agent) ||
          (managed.ownerOf(row.sessionId) && managed.validSessionOwner && !managed.validSessionOwner(row.agentId, agent.session))) {
        throw new Error('已有会话与负责人、工作区或原有绑定不匹配。')
      }
      return agent
    },
    reusableOwner, idle,
    get,
    ordinarySession(sessionId) {
      const session = ctx.get('sessions')?.get(sessionId)
      if (!session || sessionId.startsWith(sessionPrefix) || session.header?.origin || session.header?.delegationDepth ||
          registry()?.archivedSessionIds?.includes(sessionId) || managed.ownerOf(sessionId) ||
          ctx.get('im')?.sessions?.trigger?.(sessionId)) return
      return session
    },
    defaultForSession(sessionId) {
      const matches = registry()?.list?.().filter(item => item.sessionIds?.includes(sessionId)) ?? []
      if (matches.length !== 1) return
      const item = matches[0]
      const session = ctx.get('sessions')?.get(sessionId)
      if (session?.header?.cwd !== directory(item)) return
      const agent = describe(item)
      return agent.enabled ? agent.id : undefined
    },
    sessionVisible: (id, sessionId) => !!(ctx.get('sessions')?.get(sessionId) || ctx.get('agents')?.get(sessionId) ||
      (id.startsWith(prefix) ? workspace(id)?.sessionIds?.includes(sessionId) : workspaceForSession(sessionId))),
    discardReservation: (id, operationId, sessionId) => !id.startsWith(prefix) && managed.discardReservation?.(id, operationId, sessionId),
    modelFor: id => id.startsWith(prefix) ? undefined : managed.modelFor?.(id),
    sessionFor(id, operationId) {
      if (!id.startsWith(prefix)) return managed.sessionFor?.(id, operationId)
      const sessionId = sessionPrefix + operationId
      return workspace(id)?.sessionIds?.includes(sessionId) ? sessionId : undefined
    },
    ownerOf(sessionId) {
      const reused = activeReuse(sessionId)
      if (reused) return reusableOwner(reused)
      if (!sessionId.startsWith(sessionPrefix)) return managed.ownerOf(sessionId) ?? managed.delegatedOwnerOf?.(sessionId)
      const operationId = sessionId.slice(sessionPrefix.length)
      if (!/^[0-9a-f-]{36}$/.test(operationId)) return
      const row = store.tables.runs.get(operationId)
      if (!row?.agentId.startsWith(prefix) || row.sessionId !== sessionId) return
      return { agentId: row.agentId, sessionId, operationId, auxiliary: true, defaultAgent: true,
        ready: !!workspace(row.agentId)?.sessionIds?.includes(sessionId) }
    },
    async openAuxiliary(id, operationId, workspaceId) {
      if (!id.startsWith(prefix)) return managed.openAuxiliary(id, operationId, workspaceId)
      const item = workspace(id)
      if (!item || (workspaceId && workspaceId !== item.id)) throw new Error('默认 Agent 的工作区不匹配或已不存在')
      const sessionId = sessionPrefix + operationId
      const controller = ctx.get('sessionController')
      // DSH reuses the named blank session after a crash before the binding
      // is saved. Omit preset and model so the host applies its defaults.
      if (!item.sessionIds?.includes(sessionId)) {
        const result = await controller.create({ sessionId, workspaceId: item.id })
        if (result.sessionId !== sessionId) throw new Error('默认 Agent 会话 ID 不匹配')
      }
      const { agent } = await controller.resolveAgent(sessionId)
      if (!agent || agent.session.id !== sessionId || agent.session.header.origin ||
          agent.session.header.cwd !== directory(item) || !workspace(id)?.sessionIds?.includes(sessionId) ||
          registry().archivedSessionIds?.includes(sessionId) || managed.ownerOf(sessionId)) {
        throw new Error('默认 Agent 的执行会话与工作区不匹配')
      }
      return { sessionId }
    },
  }
}
