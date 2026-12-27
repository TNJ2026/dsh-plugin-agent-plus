/**
 * The `agentPlusAgents` Cordis service: a narrow read and session-creation API
 * over managed agents for the built-in board and companion plugins.
 *
 * It never exposes memory files, drafts or prompt snapshots. Ownership covers
 * only durable fixed and auxiliary bindings; direct model-picker borrowing and
 * native subagents have no owner here.
 */

export const agentServiceName = 'agentPlusAgents'

function publicAgent(item) {
  return { id: item.id, name: item.name, enabled: item.enabled && !item.archived,
    primarySessionId: item.phase === 'ready' ? item.sessionId : undefined }
}

/**
 * Build the service value.
 *
 * @param managed - the object returned by `openManagedAgents`.
 * @returns the service exposed as `agentPlusAgents`.
 */
export function agentService(managed) {
  return {
    /** @returns every non-deleted agent, enabled or not. */
    list: () => managed.list().map(publicAgent),
    /**
     * @param agentId - stable agent ID.
     * @returns the agent, or `undefined` when unknown or deleted.
     */
    get(agentId) {
      const item = managed.get(agentId)
      return item && publicAgent(item)
    },
    // Pre-upgrade tasks still need the old assignee workspace until claimed or edited.
    legacyWorkspaceFor: agentId => managed.get(agentId)?.workspaceId,
    /**
     * Resolve the durable owner of a fixed or auxiliary Session.
     *
     * @param sessionId - Session ID.
     * @returns `{ agentId, sessionId, auxiliary, operationId, ready }`, or `undefined` when no agent owns it.
     */
    ownerOf(sessionId) {
      const item = managed.bySession(sessionId)
      if (!item) return undefined
      return { agentId: item.id, sessionId, auxiliary: !!item.auxiliaryBinding,
        operationId: item.auxiliaryBinding ? item.operationId : item.fixedOperationId, ready: item.phase === 'ready' }
    },
    // Delegated children may act with the target's tool permissions, but
    // cannot be selected or treated as a Kanban execution conversation.
    delegatedOwnerOf(sessionId) {
      const item = managed.effective(sessionId)
      if (!item?.delegated) return undefined
      return { agentId: item.id, sessionId, workspaceId: managed.delegatedWorkspace(sessionId),
        delegated: true, ready: true }
    },
    validSessionOwner(agentId, session) {
      const owner = managed.bySession(session.id)
      return owner?.id === agentId && !owner.deleted && managed.validReady(session, owner)
    },
    discardReservation: (agentId, operationId, sessionId) => managed.discardReservation(agentId, operationId, sessionId),
    modelFor: agentId => managed.get(agentId)?.model,
    sessionFor(agentId, operationId) {
      const item = managed.get(agentId)
      if (item?.fixedOperationId === operationId) return item.sessionId
      return Object.keys(item?.auxiliary ?? {}).find(id => item.auxiliary[id].operationId === operationId)
    },
    /**
     * Create or reuse the agent's auxiliary Session for `operationId`.
     * Repeated calls with the same operation ID return the same Session.
     *
     * @param agentId - stable agent ID.
     * @param operationId - caller-chosen UUID that identifies the Session.
     * @param workspaceId - execution workspace for the new task conversation.
     * @returns `{ sessionId }` once the binding is ready.
     * @throws when the agent is unknown, disabled, archived or its Session cannot be prepared.
     */
    openAuxiliary: (agentId, operationId, workspaceId) => managed.openAuxiliary(agentId, operationId, workspaceId),
  }
}
