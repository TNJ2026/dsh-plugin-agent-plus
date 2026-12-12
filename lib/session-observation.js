/** Read an exact Session without activating its Agent. */
export async function inspectSession(ctx, sessionId, read, signal) {
  const live = ctx.get('sessions')?.get(sessionId)
  if (live) return read(live)
  const query = ctx.get('sessionQuery') ?? ctx.sessionQuery
  if (typeof query.inspectSession === 'function') return query.inspectSession(sessionId, read, signal)
  const observation = await query.observeSession(sessionId, { signal, projectionMode: 'none' })
  try {
    return read({
      id: sessionId,
      header: observation.header,
      observed: true,
      get preset() {
        return observation.events.findLast(event => event.type === 'agent-preset/selected')?.data.agentPreset ??
          observation.header.agentPreset
      },
      snapshotEvents: (offset = 0) => observation.events.slice(offset),
      requestHeader: () => observation.events.findLast(event => event.type === 'request/header')?.data.header,
      deriveMessages: () => observation.events.filter(event => event.type === 'system/message').map(event => event.data.message),
    })
  } finally {
    observation[Symbol.dispose]()
  }
}

/** Capture Session events and wait for persistence to acknowledge the captured prefix. */
export async function readDurableSessionEvents(ctx, sessionId, signal) {
  const sessions = ctx.get('sessions')
  const live = sessions?.get(sessionId)
  if (live) {
    const events = live.snapshotEvents()
    if (!await sessions.flush(live)) throw new Error('Session persistence did not acknowledge the captured events.')
    return events
  }
  return inspectSession(ctx, sessionId, session => session.snapshotEvents(), signal)
}
