import { supportsPurposeCalls } from './suggestions.js'
// SessionController records plugin prompts as user messages. Keep the reserved
// RPC namespaces recognizable even when replaying a cold or forked Session.
export function isDelegationMessage(message) {
  return /^delegate-(?:[a-f0-9]{64}|reply-[a-f0-9-]{36})$/.test(message.source?.rpcId ?? '')
}

export function isDelegationTurn(session) {
  const events = session.snapshotEvents?.() ?? []
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event.type === 'turn/end' || event.type === 'turn/start') break
    if (event.type === 'user/message' && isDelegationMessage(event.data)) return true
  }
  return false
}

/** Read an exact Session without activating its Agent. */
export async function inspectSession(ctx, sessionId, read, signal) {
  const live = ctx.get('sessions')?.get(sessionId)
  if (live) return await read(live)
  const query = ctx.get('sessionQuery') ?? ctx.sessionQuery
  if (!query) throw Object.assign(new Error('Session query service is unavailable.'), { code: 'SESSION_QUERY_UNAVAILABLE' })
  if (typeof query.inspectSession === 'function') return await query.inspectSession(sessionId, read, signal)
  const observation = await query.observeSession(sessionId, { signal, projectionMode: 'none' })
  try {
    return await read({
      id: sessionId,
      header: observation.header,
      inheritedEventCount: observation.inheritedEventCount,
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

/**
 * Move review checkpoints from an older storage domain that was shared by all
 * profiles. Only rows for sessions this profile can inspect are moved, and moved
 * rows are removed from the shared domain so they are not migrated twice.
 */
export async function migrateSessionRows(ctx, storage, spec, legacyName, target, logger) {
  let legacy
  try {
    legacy = await storage.open({ ...spec, name: legacyName })
  } catch (error) {
    logger?.warn?.('无法打开旧的复盘进度：%s', String(error))
    return
  }
  try {
    const rows = legacy.table('sessions')
    for (const [id, row] of [...rows.entries()]) {
      try {
        if (!await inspectSession(ctx, id, () => true)) continue
      } catch (error) {
        if (error?.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') logger?.warn?.('无法迁移复盘进度：%s', String(error))
        continue
      }
      if (target.get(id) === undefined) await target.put(id, row)
      await rows.delete(id)
    }
  } catch (error) {
    logger?.warn?.('无法迁移复盘进度：%s', String(error))
  } finally {
    await legacy.close?.()
  }
}

// DSH reuses the last request header until the configuration changes. Check
// every step of a turn, including tool calls, and map each completed turn to
// the provider it actually used, or null when that cannot be established.
// `resolve` maps a virtual agent header to the model recorded for that step.
export function reviewableTurns(events, from, through, resolve = config => config) {
  const turns = new Map()
  let header, target, mixed = false, answered = false, open = false
  for (const event of events) {
    if (event.seq > through) break
    if (event.type === 'request/header') header = event.data.header?.config
    if (event.seq <= from) continue
    if (event.type === 'turn/start') {
      open = true
      target = undefined
      mixed = answered = false
    } else if (!open) {
      continue
    } else if (event.type === 'request/header' || event.type === 'assistant/message' || event.type === 'tool/call') {
      const step = header && resolve(header, event.seq)
      if (!supportsPurposeCalls(step) || (target && target.provider !== step.provider)) mixed = true
      else target = { provider: step.provider, model: step.model }
      if (event.type === 'assistant/message') answered = true
    } else if (event.type === 'turn/end') {
      turns.set(event.seq, !mixed && answered && target ? target : null)
      open = false
    }
  }
  return turns
}


// Resolve a virtual agent header from the real model recorded at each of its
// steps. A step's record starts at its first event seq.
export function agentStepResolver(steps = [], virtualProvider) {
  return (config, seq) => {
    if (config?.provider !== virtualProvider) return config
    const step = steps.findLast(item => item.seq <= seq)
    return step?.agent === config.model ? { provider: step.provider, model: step.model } : undefined
  }
}
