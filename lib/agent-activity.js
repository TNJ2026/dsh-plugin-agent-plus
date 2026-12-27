// Read the same projections as DSH's conversation panel. Merely viewing an
// inactive conversation must not start an Agent or change its Team selection.
async function projection(ctx, id, key, signal) {
  const service = ctx.get('sessionProjections')
  const live = ctx.get('sessions')?.get(id)
  if (live && service) return service.getProjections(live, [key]).values[key]
  if (service?.getProjectionsFromCache) {
    const stored = await ctx.get('sessionPersistence')?.stat(id, { signal })
    if (stored?.header.id === id) {
      const cached = await service.getProjectionsFromCache(stored.header, [key])
      if (cached && !('error' in cached) && cached.values[key] !== undefined) return cached.values[key]
    }
  }
  const observation = await ctx.get('sessionQuery')?.observeSession?.(id, { signal })
  try {
    return observation?.projections?.values?.[key]
  } finally {
    observation?.[Symbol.dispose]()
  }
}

export function readySessions(item) {
  return [
    ...(item.phase === 'ready' && item.sessionId ? [item.sessionId] : []),
    ...Object.keys(item.auxiliary ?? {}).filter(id => item.auxiliary[id].phase === 'ready'),
  ]
}

export function sessionStatus(ctx, id) {
  const agent = ctx.get('agents')?.get(id)
  if (agent?.status === 'running') return 'running'
  if (agent?.inbox?.nextTurn?.length || agent?.inbox?.nextStep?.length) return 'queued'
  return 'idle'
}

async function children(ctx, id, signal) {
  const rows = await ctx.get('subagents').listDescendants(id, signal)
  const result = []
  for (const row of rows) {
    signal.throwIfAborted()
    const name = row.path || row.name || row.label || row.id
    if (row.kind === 'diagnostic' || row.mode === 'external') {
      result.push({ id: row.id, name, status: row.kind === 'diagnostic' ? 'unavailable' : 'external' })
      continue
    }
    let status = sessionStatus(ctx, row.id)
    if (status === 'idle' && row.activity === 'running' && !ctx.get('agents')?.get(row.id)) status = 'running'
    if (status === 'idle') {
      try {
        const timing = await projection(ctx, row.id, 'subagentTiming', signal)
        if (timing?.lastTurnCompleted) status = 'completed'
      } catch {
        signal.throwIfAborted()
        status = 'unavailable'
      }
    }
    result.push({ id: row.id, name, label: row.label, status })
  }
  return result
}

export async function readActivity(ctx, item, signal) {
  const sessions = []
  for (const id of readySessions(item)) {
    signal.throwIfAborted()
    const row = { id, status: sessionStatus(ctx, id) }
    if (ctx.get('agentTeams')?.setEnabled) {
      try {
        const team = await projection(ctx, id, 'agentTeam', signal)
        if (team) {
          row.enabled = team.enabled
          row.failed = Boolean(team.failure)
          row.tasks = team.tasks.filter(t => t.status !== 'deleted').map(({ id, subject, ownerName, status, ready }) =>
            ({ id, subject, ownerName, status: status === 'pending' && !ready ? 'blocked' : status }))
        }
      } catch {
        signal.throwIfAborted()
        row.failed = true
      }
    }
    if (ctx.get('subagents')?.listDescendants) {
      try {
        row.children = await children(ctx, id, signal)
      } catch {
        signal.throwIfAborted()
        row.childrenUnavailable = true
      }
    }
    sessions.push(row)
  }
  return sessions
}
