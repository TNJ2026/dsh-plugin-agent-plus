// Default DSH sessions belong only to their Kanban run. They are never
// registered as managed agents or attached to an existing conversation.
const prefix = 'default:'
const sessionPrefix = 'session-kanban-'

export function boardAssignees(ctx, managed, store) {
  const registry = () => ctx.get('workspaceRegistry')
  const workspace = id => registry()?.get?.(id.slice(prefix.length))
  const describe = item => item && ({
    id: prefix + item.id, workspaceId: item.id, defaultAgent: true,
    name: '默认 Agent · ' + (item.title || item.path), workspace: item.path,
    enabled: !!ctx.get('sessionController')?.create && !!ctx.get('sessionController')?.resolveAgent,
  })

  const get = id => id?.startsWith(prefix) ? describe(workspace(id)) : managed.get(id)
  const workspaceForTask = task => task.assigneeId?.startsWith(prefix) ? task.assigneeId.slice(prefix.length) :
    task.workspaceId === null ? undefined : task.workspaceId ?? (task.assigneeId ? managed.legacyWorkspaceFor?.(task.assigneeId) ?? get(task.assigneeId)?.workspaceId : undefined)
  const workspaceForSession = sessionId => registry()?.list?.().find(item => item.sessionIds?.includes(sessionId))?.id
  return {
    workspaceForTask, workspaceForSession,
    workspaceExists: id => !!registry()?.get?.(id),
    list: () => [...(registry()?.list?.() ?? []).map(describe), ...managed.list()],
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
      if (session?.header?.cwd !== item.path) return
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
      if (!sessionId.startsWith(sessionPrefix)) return managed.ownerOf(sessionId)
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
          agent.session.header.cwd !== item.path || !workspace(id)?.sessionIds?.includes(sessionId) ||
          registry().archivedSessionIds?.includes(sessionId) || managed.ownerOf(sessionId)) {
        throw new Error('默认 Agent 的执行会话与工作区不匹配')
      }
      return { sessionId }
    },
  }
}
