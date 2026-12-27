import { inboxTrace } from '../agent-delegation.js'
import { readDurableSessionEvents } from '../session-observation.js'

export function observeRun(events, run) {
  let last, firstTurn, end, reply, activeTurn, taskEnd
  let mixedInput = false
  for (const trace of inboxTrace(events, run.requestId, run.inputDigest)) {
    const { type, data, entered, claimedTurn } = trace
    last = trace
    if (entered) firstTurn ??= claimedTurn
    if (type === 'turn/start') { activeTurn = data.turn; end = reply = undefined }
    if (type === 'turn/end') {
      activeTurn = undefined
      end = data
      if (entered && !mixedInput) taskEnd = data
    }
    if (run.reusedSession && entered && type === 'user/message' && data.id !== trace.messageId &&
        ['user', 'retry', 'im'].includes(data.source?.kind) && !/^delegate-reply-[a-f0-9-]{36}$/.test(data.source?.rpcId ?? '')) mixedInput = true
    if (type === 'assistant/message' && entered) {
      reply = Array.from(data.message.content.filter(part => part.type === 'text').map(part => part.text).join('\n')).slice(0, 8000).join('')
    }
  }
  const { messageId, entered, edited, canceled, queues = {} } = last ?? {}
  const invalid = (entered && firstTurn === undefined) || edited || canceled || mixedInput || (run.messageId && run.messageId !== messageId) ||
    (run.firstTurn !== undefined && firstTurn !== run.firstTurn)
  return { messageId, entered, firstTurn, invalid, canceled, end, reply, activeTurn, taskEnd, mixedInput,
    targetQueued: !!messageId && Object.values(queues).some(queue => queue.some(message => message.id === messageId)),
    queued: Object.values(queues).some(queue => queue.length) }
}

// DSH publishes the parent's settlement message before subagent/end. Its
// source identifies the child, not the activation. Capture the parent's log
// boundaries synchronously in the lifecycle callbacks, before queueing I/O.
export function activationEvidence(ctx, info, phase) {
  const parent = ctx.get('sessions')?.get(info.parentSessionId)
  const child = ctx.get('sessions')?.get(info.id)
  const evidence = {}
  if (parent) evidence[phase === 'start' ? 'parentStart' : 'parentEnd'] = parent.snapshotEvents().length
  if (phase === 'start' && child) evidence.childStart = child.snapshotEvents().length
  return evidence
}

function noticeFor(events, epoch) {
  if (epoch.parentStart == null || epoch.parentEnd == null || epoch.parentEnd > events.length) return
  const matches = message => message.source?.kind === 'subagent-settled' &&
    message.source.senderSessionId === epoch.id
  const ids = new Set()
  for (const event of events.slice(epoch.parentStart, epoch.parentEnd)) {
    if (event.type === 'agent/inbox/spliced') {
      for (const message of event.data.inserted) if (matches(message)) ids.add(message.id)
    } else if (event.type === 'user/message' && matches(event.data)) ids.add(event.data.id)
  }
  if (ids.size !== 1) return
  return events.slice(epoch.parentStart).find(event =>
    event.type === 'user/message' && matches(event.data) && ids.has(event.data.id))
}

// A cold runtime's empty tree is not evidence that its children finished.
export async function checkChildren(ctx, events, signal, activations = [], rootId, rootStart = 0) {
  const refs = []
  const visited = new Set([rootId])
  const missing = new Set()
  const paired = new Set()
  async function visit(parentId, log, start = 0) {
    for (const [offset, { type, data, seq }] of log.entries()) {
      if (type !== 'subagent/catalog' || visited.has(data.childId)) continue
      const id = data.childId
      const epochs = activations.filter(epoch => epoch.id === id && epoch.parentSessionId === parentId)
      if (offset < start && !epochs.length) continue
      visited.add(id)
      const child = await readDurableSessionEvents(ctx, id, signal).catch(() => undefined)
      signal.throwIfAborted()
      if (!child || !epochs.length) { missing.add(id); continue }
      const used = new Set()
      for (const [index, epoch] of epochs.entries()) {
        const next = epochs[index + 1]
        const start = epoch.childStart
        const end = child.slice(start, next?.childStart).findLast(e => ['turn/end', 'turn/start'].includes(e.type))
        const notice = noticeFor(log, epoch)
        if (epoch.start == null || epoch.end == null || paired.has(epoch.runId) ||
            start == null || end?.type !== 'turn/end' || (data.mode !== 'one-shot' &&
            (!notice || used.has(notice.data.id)))) {
          missing.add(id + '/' + epoch.runId)
          continue
        }
        if (notice) used.add(notice.data.id)
        paired.add(epoch.runId)
        refs.push({ id, runId: epoch.runId, start: seq, end: end.seq, notice: notice?.seq })
      }
      await visit(id, child, rootStart && Math.min(...epochs.map(epoch => epoch.childStart ?? 0)))
    }
  }
  await visit(rootId, events, rootStart)
  for (const epoch of activations) if (!paired.has(epoch.runId)) missing.add(epoch.id + '/' + epoch.runId)
  if (missing.size) throw new Error('restart_unconfirmed: ' + [...missing].join(', ').slice(0, 1500))
  return refs
}
