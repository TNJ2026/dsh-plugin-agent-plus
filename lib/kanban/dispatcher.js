import { setTimeout as delay } from 'node:timers/promises'
import { inspectSession, readDurableSessionEvents } from '../session-observation.js'
import { activationEvidence, checkChildren, observeRun } from './observe.js'
import { prepareWorktree } from './worktree.js'
import { measure, modelBudget } from './prompt.js'

// A reload can overlap a controller call from the retiring instance.
const sending = new Map()
const preparing = new Map()
const missingReservationLimit = 6

// Failure comments also reach future prompts. Only forward known, data-free
// adapter diagnostics; arbitrary provider errors may include credentials.
function turnFailure({ kind, error }) {
  if (kind !== 'error') return '执行未成功：' + kind
  const message = error?.message
  if (typeof message === 'string' && /^(Antigravity (生成|响应)|Claude Code (原生工具)?响应|Codex App Server 响应)超时（[0-9]{1,5} 秒）。$/.test(message)) {
    return '执行未成功：' + message
  }
  if (typeof message === 'string' && /^(Codex|Claude|Antigravity) (单轮工具(调用|查询)已达上限（[0-9]{1,5} 次）|工具请求 ID 重复|当前线程不支持工具)。$/.test(message)) {
    return '执行未成功：' + message
  }
  return '执行未成功：请打开执行会话查看错误详情。'
}

function transientOpenError(error) {
  if (typeof error?.retryable === 'boolean') return error.retryable
  return [408, 429, 502, 503, 504].includes(error?.status ?? error?.statusCode) ||
    /\bbusy\b|\boverloaded\b|繁忙|过载|稍后重试/i.test(error?.message ?? '') ||
    ['EBUSY', 'EAGAIN', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN'].includes(error?.code)
}

export function startDispatcher(ctx, agents, board, policy, features) {
  const { runs } = board
  const monitors = new Map()
  const treeChecks = new Map()
  const lifetime = new AbortController()
  const live = () => !lifetime.signal.aborted
  const warn = error => { if (live()) ctx.logger?.warn?.('Kanban: %s', String(error)) }
  const loaded = id => ctx.get('agents')?.get(id)
  // Keep only a weak identity across host waits. Session eviction switches to durable observation.
  async function treeIdle(sessionId, reference, signal) {
    await reference.deref()?.whenIdle()
    signal.throwIfAborted()
    if (!reference.deref() || reference.deref() !== loaded(sessionId) || loaded(sessionId).status !== 'idle') return false
    const seq = loaded(sessionId).session.seq
    if (await ctx.get('subagents')?.waitForTreeWork(loaded(sessionId))) return false
    signal.throwIfAborted()
    const current = loaded(sessionId)
    return current && current === reference.deref() && current.status === 'idle' && current.session.seq === seq
  }
  // Check existing session trees outside the serial store queue. A completed
  // idle check can be consumed once by the scan it wakes.
  function availableTree(sessionId) {
    const agent = sessionId && loaded(sessionId)
    if (!agent) return true
    if (!agents.idle(agent)) return false
    const previous = treeChecks.get(sessionId)
    if (previous?.reference.deref() === agent) {
      if (!previous.available) return false
      treeChecks.delete(sessionId)
      if (previous.seq === agent.session.seq) return true
    }
    const check = { reference: new WeakRef(agent), seq: agent.session.seq, available: false }
    treeChecks.set(sessionId, check)
    void treeIdle(sessionId, check.reference, lifetime.signal).then(available => {
      if (!live() || treeChecks.get(sessionId) !== check) return
      if (available) check.available = true
      else treeChecks.delete(sessionId)
      // Joining child work requires another idle check before claiming.
      if (available || agents.idle(loaded(sessionId))) void scan()
    }, error => {
      if (treeChecks.get(sessionId) === check) treeChecks.delete(sessionId)
      warn(error)
    })
    return false
  }
  const archive = async id => {
    if (!policy.archived(id)) await ctx.get('workspaceRegistry').archiveSession(id, { stopActivity: true })
  }
  const listeners = ['start', 'end'].map(phase => ctx.on?.('subagent/' + phase, info => {
    if (monitors.size || runs.hasActive?.()) void runs.activation({ ...info, evidence: activationEvidence(ctx, info, phase) }, phase, live).catch(warn)
  }))
  let scanning = false
  let rescan = false

  function wake(id) {
    const controller = monitors.get(id)
    if (controller?.cleaning) return
    controller?.abort()
    monitors.delete(id)
    void runs.pending().then(rows => {
      const row = rows.find(row => row.id === id)
      if (row && live() && !monitors.has(id)) monitor(row, true)
    }).catch(warn)
  }

  async function scan() {
    if (!live()) return
    if (scanning) { rescan = true; return }
    scanning = true
    const completedChecks = [...treeChecks].filter(([, check]) => check.available)
    try {
      for (const row of await runs.pending()) {
        if (!live()) return
        if (!monitors.has(row.id)) monitor(row, true)
      }
      if (!policy.auto() || !ctx.get('sessionController')?.prompt || !ctx.get('workspaceRegistry')?.archiveSession) return
      const candidates = await runs.candidates(live)
      const groups = Map.groupBy(candidates, task => task.assigneeId)
      await Promise.all([...groups.values()].map(async tasks => {
        try {
          const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)])
          const choice = agents.modelFor?.(tasks[0].assigneeId)
          const budget = await Promise.race([
            modelBudget(ctx, choice, undefined, signal),
            new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
          ])
          const unavailable = new Set()
          for (const task of tasks) {
            if (!live() || !policy.auto()) return
            if (unavailable.has(task.candidateSessionId)) continue
            if (!availableTree(task.candidateSessionId)) {
              unavailable.add(task.candidateSessionId)
              continue
            }
            const row = await runs.claim(task, budget, live)
            if (row && live()) monitor(row, false)
          }
        } catch (error) { warn(error) }
      }))
    } catch (error) { warn(error) }
    finally {
      // Expire results even if the task disappeared before this scan.
      for (const [sessionId, check] of completedChecks) {
        if (treeChecks.get(sessionId) === check) treeChecks.delete(sessionId)
      }
      scanning = false
      if (rescan) { rescan = false; void scan() }
    }
  }

  function monitor(initial, recovering) {
    const { id } = initial
    const controller = new AbortController()
    controller.cleaning = !!initial.stop
    monitors.set(id, controller)
    const { signal } = controller
    const valid = () => live() && monitors.get(id) === controller && !signal.aborted
    const read = async sessionId => {
      signal.throwIfAborted()
      const events = await readDurableSessionEvents(ctx, sessionId, signal)
      signal.throwIfAborted()
      return events
    }
    const update = patch => runs.update(id, valid, patch)
    const pause = () => delay(500, undefined, { signal, ref: false })
    let timer, watchdog
    let stopping = false
    let row = initial

    function release() {
      if (!valid()) return
      monitors.delete(id)
      controller.abort()
    }
    signal.addEventListener('abort', () => { clearTimeout(timer); clearInterval(watchdog) }, { once: true })

    async function stop(kind, reason, patch) {
      if (!valid() || stopping) return
      stopping = true
      if (Date.now() >= row.deadline) {
        kind = 'timeout'
        reason = '执行超时'
      }
      const stopped = await runs.stop(id, valid, kind, reason, patch)
      if (!stopped) return release()
      // Replace this monitor to invalidate all outstanding waits and callbacks.
      if (valid()) { release(); monitor(stopped, true) }
    }

    async function cleanup() {
      const { kind, reason, deadline } = row.stop
      const settled = row.endedAt != null
      let sessionId = row.sessionId ?? row.reservationId ?? agents.sessionFor(row.agentId, id)
      const binding = () => {
        if (!sessionId) return {}
        // Only an explicit not-ready owner marks an unconfirmed ID as a reservation.
        // A missing owner (deleted agent) must not downgrade a real session.
        const tentative = row.reservationId || (!row.sessionConfirmed && !row.messageId &&
          (row.status === 'preparing' || settled) && agents.ownerOf(sessionId)?.ready === false)
        return tentative ? { reservationId: sessionId, sessionId: undefined } : { sessionId }
      }
      let known = binding()
      // Timeout and host completion can race. Schedule at most one retry per monitor.
      let finishing = false
      const finish = async (confirmed, missing = false) => {
        if (finishing || !valid()) return
        finishing = true
        clearTimeout(timer)
        if (settled) {
          try {
            if (!confirmed) await runs.deferReconcile(id, valid, missing)
          } finally { release() }
          return
        }
        if (!sessionId) {
          sessionId = agents.sessionFor(row.agentId, id)
          known = binding()
        }
        const timeout = kind === 'timeout'
        const uncertain = !confirmed || ['unknown', 'restart'].includes(kind)
        const status = timeout ? 'timed_out' : uncertain ? 'unknown' :
          kind === 'transient' ? 'failed' : ['cancel', 'budget', 'workspace'].includes(kind) ? 'canceled' : 'interrupted'
        await runs.settle(id, valid, {
          stopping: true, status, count: timeout || kind === 'unknown' || kind === 'transient',
          verify: uncertain,
          retry: kind === 'cancel' || kind === 'transient', reason: confirmed ? reason : reason + '，无法确认已停止，请核对原会话。',
        }, known)
        release()
      }
      if (row.reusedSession && row.cleanupConfirmed) return finish(true)
      const opening = preparing.get(id)
      if (!sessionId && !opening) return finish(true)
      if (sessionId) await runs.stoppedBinding(id, valid, known)
      if (!valid()) return
      // A new scan can resume cleanup even if the previous host inspection hung.
      const undelivered = !row.messageId && (row.status === 'preparing' || settled)
      if (!settled && deadline <= Date.now() && !known.reservationId && !undelivered) return finish(false)
      // A recovered reservation past its deadline still needs time for the host inspection.
      const grace = policy.kanbanStopTimeoutSeconds * 1000
      const remaining = settled || deadline <= Date.now() ? grace : deadline - Date.now()
      timer = setTimeout(() => finish(false).catch(error => { warn(error); release() }), remaining)
      // Reused conversations belong to the user. Retract only the run's
      // own queued input or cancel its attributable active turn; never archive.
      if (row.reusedSession) {
        try {
          const controller = ctx.get('sessionController')
          if (opening) await opening.catch(warn)
          if (sending.has(id)) await sending.get(id).catch(warn)
          if (!valid()) return
          const confirm = async () => { await runs.reusedStopped(id, valid); return finish(true) }
          if (row.status === 'preparing' && !row.messageId) return confirm()
          let removed = false, canceledTurn
          while (valid()) {
            if (!await runs.reusedCleanupPending(id, valid)) return release()
            if (policy.archived(sessionId)) return confirm()
            const events = await read(sessionId)
            const observed = observeRun(events, row)
            if (!observed.targetQueued && (observed.canceled || (observed.taskEnd && observed.mixedInput) || (observed.entered && observed.activeTurn == null))) {
              const epochs = settled ? row.activations ?? [] : await runs.evidence(id, valid)
              if (!epochs) return
              if (!epochs.some(epoch => epoch.end == null && loaded(epoch.id)?.status === 'running')) return confirm()
            }
            if (settled && (!observed.messageId || observed.mixedInput)) return finish(false)
            if (!removed && observed.messageId && observed.targetQueued) {
              removed = true
              await controller.updateQueue({ sessionId, itemId: observed.messageId, action: { kind: 'remove' } })
            } else if (canceledTurn !== observed.activeTurn && observed.entered && observed.activeTurn != null && !observed.invalid && loaded(sessionId)?.status === 'running') {
              const agent = loaded(sessionId)
              const latest = observeRun(agent.session.snapshotEvents(), row)
              if (agent.status !== 'running' || latest.invalid || latest.activeTurn !== observed.activeTurn || !latest.entered) {
                await pause()
                continue
              }
              canceledTurn = observed.activeTurn
              await controller.cancel({ sessionId })
            }
            await pause()
          }
        } catch (error) {
          if (valid()) { warn(error); await finish(false) }
        }
        return
      }
      try {
        if (opening) {
          const created = await opening.catch(warn)
          if (!valid()) return
          sessionId ??= created?.sessionId ?? agents.sessionFor(row.agentId, id)
          if (!sessionId) return finish(true)
          known = binding()
          await runs.stoppedBinding(id, valid, known)
          if (!valid()) return
        }
        const exists = async () => {
          try {
            await inspectSession(ctx, sessionId, () => true, signal)
            return true
          } catch (error) {
            if (error.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw error
            return false
          }
        }
        if (known.reservationId) {
          if (!await exists()) {
            // The first negative read can precede host confirmation. Keep the
            // binding until settlement and revisit it after the stop deadline.
            if (!valid()) return
            if (!settled) return finish(true)
            if (Date.now() < deadline || agents.sessionVisible(row.agentId, sessionId)) return finish(false)
            const owner = agents.ownerOf(sessionId)
            const removed = owner && await agents.discardReservation(row.agentId, id, sessionId)
            if (!valid()) return
            if (removed === true || (!owner && !agents.sessionFor(row.agentId, id))) {
              await runs.resolveReservation(id, valid)
              return finish(true)
            }
            // Refusal alone is not proof of absence. Recheck before retiring,
            // and fall through to archive if creation raced the last discard.
            const missing = () => {
              const current = agents.ownerOf(sessionId)
              return !row.messageId && !row.sessionConfirmed && current?.ready === false &&
                current.agentId === row.agentId && current.operationId === id && !agents.sessionVisible(row.agentId, sessionId)
            }
            if (!missing()) return finish(false)
            if ((row.reservationMisses ?? 0) + 1 < missingReservationLimit) return finish(false, true)
            if (!await exists()) {
              if (!valid() || !missing()) return finish(false)
              await runs.resolveReservation(id, valid, true)
              return finish(true)
            }
          }
          if (!valid()) return
          const owner = agents.ownerOf(sessionId)
          if (owner && (owner.agentId !== row.agentId || owner.operationId !== id)) throw new Error('预留会话的归属已变化。')
          known = { sessionId, sessionConfirmed: true, reservationId: undefined, reservationReleased: undefined,
            reconcileRetired: undefined, reservationMisses: undefined }
          await runs.stoppedBinding(id, valid, known)
          if (!valid()) return
        } else if (undelivered && !await exists()) {
          // Keep the confirmed ID and check again in case the host store lagged.
          return finish(!settled)
        }
        if (!valid()) return
        await archive(sessionId)
        await runs.archived(id, valid)
        if (settled) return release()
        if (!valid()) return
        while (valid()) {
          await loaded(sessionId)?.whenIdle()
          const events = await read(sessionId)
          const observed = observeRun(events, row)
          const last = events.findLast(event => ['turn/start', 'turn/end'].includes(event.type))
          const delivered = observed.entered || observed.canceled ||
            (!loaded(sessionId) && observed.targetQueued)
          const neverStarted = !last && !observed.messageId && !sending.has(id) &&
            (row.status === 'preparing' || ['budget', 'workspace'].includes(kind))
          if (last?.type !== 'turn/start' && (delivered || neverStarted)) {
            const epochs = await runs.evidence(id, valid)
            if (!epochs) return
            if (!epochs.some(epoch => epoch.end == null && loaded(epoch.id)?.status === 'running')) return finish(true)
          }
          // The controller may have accepted the input without publishing its
          // splice yet. Keep reconciling until the original stop deadline.
          await pause()
        }
      } catch (error) {
        if (!valid()) return
        warn(error)
        await finish(false)
      }
    }

    async function execute() {
      if (row.stop) return cleanup()
      // Independent of controller and child waits, including a hung whenIdle().
      let wasLoaded = false
      const check = () => {
        if (!valid() || stopping) return
        if (row.status === 'preparing' && !runs.allowed(row.agentId)) {
          void stop('cancel', '投递前取消认领').catch(warn)
          return
        }
        if (!row.sessionId) return
        if (policy.archived(row.sessionId)) {
          void stop('unknown', '执行会话已被归档，请人工核对。').catch(warn)
          return
        }
        const agent = loaded(row.sessionId)
        if (row.reusedSession && agent && !agents.reusableOwner(row, agent)) {
          void stop('unknown', '已有会话的负责人或工作区发生变化，请人工核对。').catch(warn)
          return
        }
        if (wasLoaded && !agent && row.messageId) return wake(id)
        wasLoaded = !!agent
        if (agent && row.messageId && agent.session.seq !== checkedSeq) {
          checkedSeq = agent.session.seq
          if (observeRun(agent.session.snapshotEvents(), row).invalid) {
            void stop('unknown', '执行消息已修改，请人工核对。').catch(warn)
          }
        }
      }
      watchdog = setInterval(() => {
        try { check() }
        catch (error) {
          warn(error)
          void stop('unknown', '无法读取执行状态，请人工核对。').catch(warn)
        }
      }, 500)
      watchdog.unref?.()
      let checkedSeq
      if (row.deadline <= Date.now()) return stop('timeout', '执行超时')
      timer = setTimeout(() => stop('timeout', '执行超时').catch(warn), row.deadline - Date.now())
      const cancel = () => stop('cancel', '投递前取消认领')
      const unknown = () => stop('unknown', '执行消息无法归属或已修改，请核对原会话。')
      if (!row.sessionId) {
        if (!runs.allowed(row.agentId)) return cancel()
        let opening, sessionId
        try {
          opening = preparing.get(id) ?? agents.openAuxiliary(row.agentId, id, row.workspaceId)
          preparing.set(id, opening)
          sessionId = (await opening).sessionId
        } catch (error) {
          return stop(transientOpenError(error) ? 'transient' : 'workspace', '执行会话准备失败：' + String(error?.message ?? error).slice(0, 500))
        } finally {
          if (preparing.get(id) === opening) preparing.delete(id)
        }
        if (!valid() || stopping) {
          if (live() && !monitors.has(id)) await archive(sessionId)
          return
        }
        // openAuxiliary resolves only after the host confirmed the session.
        const saved = await update({ sessionId, sessionConfirmed: true })
        if (!saved) return
        row = saved
        await ctx.get('sessionController').rename?.({ sessionId, title: '看板 · ' + row.title })
      }
      const { sessionId } = row
      if (row.reusedSession) {
        try { await agents.resolveExisting(row) }
        catch (error) {
          if (row.status !== 'preparing') return unknown()
          return stop('workspace', '已有会话准备失败：' + String(error?.message ?? error).slice(0, 500))
        }
        if (!valid() || stopping) return
      }
      const owner = agents.ownerOf(sessionId)
      if (!owner?.ready || owner.agentId !== row.agentId || owner.operationId !== id || policy.archived(sessionId)) return unknown()
      let events = await read(sessionId)
      let observed = observeRun(events, row)
      if (!observed.messageId && ['preparing', 'sending'].includes(row.status)) {
        if (sending.has(id)) {
          await sending.get(id).catch(() => {})
          events = await read(sessionId)
          observed = observeRun(events, row)
          if (!observed.messageId) return unknown()
        }
        if (!observed.messageId) {
          if (row.reusedSession) {
            const agent = loaded(sessionId)
            if (!agents.idle(agent) || !await treeIdle(sessionId, new WeakRef(agent), signal)) {
              return stop('cancel', '已有会话正在执行其他请求，等待空闲。', { status: 'preparing' })
            }
            if (!valid() || stopping) return
            events = await read(sessionId)
          }
          if (!runs.allowed(row.agentId)) return row.status === 'sending' ? unknown() : cancel()
          const choice = events.findLast(event => event.type === 'model/selection')?.data ?? agents.modelFor?.(row.agentId)
          let budget
          try { budget = await modelBudget(ctx, choice, sessionId, signal) }
          catch { return stop('budget', '无法复核执行模型的上下文预算，请检查模型设置。') }
          const estimate = measure(row.prompt, budget, policy.kanbanPromptMaxChars)
          if (estimate.error || (row.estimate.window && !estimate.window)) {
            return stop('budget', '投递前模型预算复核失败：' + (estimate.error ?? '无法确认上下文窗口'), { estimate })
          }
          const maySend = await runs.maySend(id, valid)
          if (!valid() || stopping) return
          if (!maySend) return stop('cancel', '投递前取消认领', { status: 'preparing' })
          if (policy.archived(sessionId)) return unknown()
          if (row.useWorktree) {
            try {
              const worktree = await prepareWorktree(ctx, agents, row, events, signal)
              const prepared = await update({ worktree })
              if (!prepared || !valid() || stopping) return
              row = prepared
              events = await read(sessionId)
            } catch (error) {
              return stop('workspace', '工作树准备失败：' + String(error?.message ?? error).slice(0, 500))
            }
          }
          const saved = await update({ status: 'sending', estimate, ...(row.reusedSession && { sessionStartSeq: events.length }) })
          if (!saved || !valid() || stopping) return
          row = saved
          const stillAllowed = await runs.maySend(id, valid)
          if (!valid() || stopping) return
          if (!stillAllowed) return stop('cancel', '投递前取消认领', { status: 'preparing' })
          if (policy.archived(sessionId)) return unknown()
          if (row.reusedSession && (!agents.idle(loaded(sessionId)) || !agents.reusableOwner(row, loaded(sessionId)))) {
            return stop('cancel', '已有会话已开始其他请求或负责人发生变化。', { status: 'preparing' })
          }
          const delivery = Promise.resolve(ctx.get('sessionController').prompt({
            sessionId, requestId: row.requestId, mode: 'queue', content: [{ type: 'text', text: row.prompt }],
          }, signal))
          sending.set(id, delivery)
          try { await delivery } catch (error) { warn(error) } finally { sending.delete(id) }
          if (!valid() || stopping) return
          events = await read(sessionId)
          observed = observeRun(events, row)
          recovering = false
        }
      }
      while (valid() && !stopping) {
        if (!observed.messageId || observed.invalid || policy.archived(sessionId)) return unknown()
        const saved = await update({ status: observed.entered ? 'running' : 'queued',
          messageId: observed.messageId, firstTurn: observed.firstTurn })
        if (!saved) return
        row = saved
        if (observed.entered) {
          const reference = loaded(sessionId) && new WeakRef(loaded(sessionId))
          if (reference) {
            wasLoaded = true
            if (!await treeIdle(sessionId, reference, signal)) {
              events = await read(sessionId)
              observed = observeRun(events, row)
              continue
            }
          }
          const latest = await read(sessionId)
          if (latest.length === events.length && observed.end && !observed.queued) {
            let children
            if (recovering || !reference) {
              try {
                const evidence = await runs.evidence(id, valid)
                if (!evidence) return
                children = await checkChildren(ctx, latest, signal, evidence, sessionId, row.reusedSession ? row.sessionStartSeq ?? 0 : 0)
              } catch (error) { return stop('restart', error.message) }
            }
            if (policy.archived(sessionId)) return unknown()
            const agent = loaded(sessionId)
            if (reference?.deref() !== agent || (agent && (agent.status !== 'idle' || agent.session.snapshotEvents().length !== latest.length))) {
              events = await read(sessionId)
              observed = observeRun(events, row)
              continue
            }
            const kind = observed.end.reason.kind
            const status = kind === 'completed' ? 'incomplete' :
              ['aborted', 'interrupted', 'forked'].includes(kind) ? 'interrupted' : 'failed'
            const disabled = !policy.enabled()
            const reason = disabled ? '看板已关闭，执行未提交结果。' :
              status === 'incomplete' ? '执行结束但未提交结果。' : turnFailure(observed.end.reason)
            const done = await runs.settle(id, () => valid() && !stopping, { status, reason, count: !disabled, retry: !disabled },
              { reply: observed.reply, children })
            if (done) release()
            return
          }
        }
        await pause()
        events = await read(sessionId)
        observed = observeRun(events, row)
      }
    }

    execute().catch(async error => {
      if (!valid()) return
      warn(error)
      if (row.stop || stopping) release()
      else await stop('unknown', '无法确认执行状态，请核对原会话。')
    }).catch(error => { warn(error); release() })
  }

  const timer = setInterval(scan, policy.kanbanDispatchIntervalSeconds * 1000)
  timer.unref?.()
  const unsubscribe = features.subscribe(scan)
  return {
    wake, scan,
    close() {
      lifetime.abort()
      treeChecks.clear()
      unsubscribe()
      for (const dispose of listeners) dispose?.()
      clearInterval(timer)
      for (const controller of monitors.values()) controller.abort()
      monitors.clear()
    },
  }
}
