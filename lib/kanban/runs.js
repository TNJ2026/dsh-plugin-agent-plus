import { randomUUID } from 'node:crypto'
import { boardOf } from './schema.js'
import { digest } from './store.js'
import { freezePrompt } from './prompt.js'

// Historical dispatcher reconcileLimit in ed9491a, independent of the current reservation policy.
const legacyReconcileLimit = 6
const system = { kind: 'system' }
const record = value => ({ table: 'runs', key: value.id, value })

// All predicates and write plans below execute on the board's serial queue.
// Session creation, model lookup, delivery and tree waits must stay outside it.
export function runStore(store, agents, board, policy) {
  const { tables, queue, now } = store
  const runs = () => Array.from(tables.runs.entries(), ([, row]) => row)
  const active = row => row.endedAt == null && tables.tasks.get(row.taskId)?.currentRunId === row.id
  const allowed = id => policy.auto() && agents.get(id)?.enabled
  const coolingDown = task => task.retryAt > now()
  function latestRun(task) {
    let latest
    for (const [, row] of tables.runs.entries()) {
      if (row.taskId === task.id && boardOf(row) === boardOf(task) &&
          (!latest || row.claimedAt >= latest.claimedAt)) latest = row
    }
    return latest
  }
  function executionTarget(task) {
    const workspaceId = agents.workspaceForTask(task)
    if (task.executionSessionId) {
      if (!agents.canUseExisting(task.executionSessionId, task.assigneeId, workspaceId)) {
        return { error: '所选执行会话已不可用（已归档、删除、使用工作树或与负责人/工作区不匹配），请重新选择执行会话。' }
      }
      return { sessionId: task.executionSessionId }
    }
    if (!task.executionSourceTaskId) {
      if (task.freshSession || task.worktree) return {}
      const previous = latestRun(task)
      // Never switch back to an older conversation if the last attempt is incompatible.
      if (!previous?.sessionConfirmed || !previous.sessionId || previous.endedAt == null ||
          previous.archived || previous.useWorktree || previous.agentId !== task.assigneeId ||
          previous.workspaceId !== workspaceId || !agents.canUseExisting(previous.sessionId, task.assigneeId, workspaceId)) return {}
      return { sessionId: previous.sessionId }
    }
    const source = tables.tasks.get(task.executionSourceTaskId)
    if (!source || boardOf(source) !== boardOf(task) || source.assigneeId !== task.assigneeId ||
        agents.workspaceForTask(source) !== workspaceId || source.worktree) {
      return { error: '会话来源任务不存在或负责人、工作区已变化，请重新选择执行会话。' }
    }
    const run = latestRun(source)
    if (run?.status !== 'completed' || run.endedAt == null || !run.sessionConfirmed || !run.sessionId ||
        run.agentId !== task.assigneeId || run.workspaceId !== workspaceId ||
        !agents.canUseExisting(run.sessionId, task.assigneeId, workspaceId)) {
      return { error: '来源任务没有可复用的已完成执行会话，请检查来源任务或重新选择执行会话。' }
    }
    return { sessionId: run.sessionId }
  }
  const sessionBusy = sessionId => sessionId && (agents.existingBusy(sessionId) || runs().some(row =>
    row.sessionId === sessionId && (active(row) || (row.reusedSession && row.stop && !row.cleanupConfirmed) ||
      tables.tasks.get(row.taskId)?.pendingVerificationRunId === row.id)))
  const capacity = id => runs().filter(row => row.agentId === id && active(row)).length < policy.kanbanMaxRunsPerAgent

  function reviewTarget(task) {
    if (!task.reviewOf) return
    const original = tables.tasks.get(task.reviewOf.taskId)
    if (original?.status === 'review' && original.reviewTaskId === task.id &&
        original.candidate?.runId === task.reviewOf.runId && boardOf(original) === boardOf(task)) return original
  }

  async function save(task, patch, action, row, reason) {
    const operationId = randomUUID()
    const at = now()
    const updated = { ...task, ...patch, updatedAt: at, revision: task.revision + 1 }
    const writes = row ? [record(row)] : []
    writes.push({ table: 'tasks', key: task.id, value: updated })
    const changes = [action]
    if (reason) {
      const id = randomUUID()
      writes.push({ table: 'comments', key: id, value: { id, boardId: boardOf(task), taskId: task.id, author: system, createdAt: at, body: reason } })
      changes.push('comment+' + id)
    }
    writes.push(board.historyWrite(task, updated, operationId, system, at, changes, { runId: row?.id, reason }))
    await store.commit(operationId, digest([action, task.id, task.revision]), writes, null)
    return row
  }

  function change(id, valid, plan) {
    return queue(() => {
      const row = tables.runs.get(id)
      if (!valid() || !row || !active(row)) return
      return plan(row, tables.tasks.get(row.taskId))
    })
  }

  return {
    allowed,
    hasActive: () => runs().some(active),
    evidence: (id, valid) => change(id, valid, row => row.activations ?? []),
    activation: (info, phase, valid) => queue(async () => {
      if (!valid()) return
      const row = runs().find(row => active(row) && (row.sessionId === info.parentSessionId ||
        row.activations?.some(child => child.id === info.parentSessionId)))
      if (!row) return
      const activations = [...(row.activations ?? [])]
      const { id, parentSessionId, runId } = info
      const index = activations.findIndex(child => child.runId === runId)
      if (activations[index]?.[phase] != null) return
      if (index >= 0 && (activations[index].id !== id || activations[index].parentSessionId !== parentSessionId)) return
      const child = { ...activations[index], ...info.evidence, id, parentSessionId, runId, [phase]: now() }
      if (index < 0) activations.push(child)
      else activations[index] = child
      await store.commit(randomUUID(), digest(child), [record({ ...row, activations })], null)
    }),
    maySend: (id, valid) => change(id, valid, (row, task) => !row.stop && now() < row.deadline &&
      task.status === 'running' && allowed(row.agentId) && (!task.reviewOf || !!reviewTarget(task))),
    pending: () => queue(async () => {
      const pending = []
      for (let row of runs()) {
        // The old limit marked both failed and successful cleanups as archived.
        if (row.stop && row.archived && row.reconcileAttempts >= legacyReconcileLimit) {
          const confirmed = !!row.sessionId && !!policy.archived(row.sessionId)
          row = { ...row, archived: confirmed, reconcileAfter: undefined,
            reconcileAttempts: confirmed ? undefined : row.reconcileAttempts }
          await store.commit(randomUUID(), digest(row), [record(row)], null)
        }
        if (active(row)) { pending.push(row); continue }
        if (!row.stop || row.archived || row.cleanupConfirmed || row.reconcileAfter > now()) continue
        if (row.sessionId || (row.reservationId && (agents.sessionVisible(row.agentId, row.reservationId) ||
            (!row.reservationReleased && !row.reconcileRetired && now() >= row.stop.deadline)))) pending.push(row)
      }
      return pending
    }),
    candidates: valid => queue(async () => {
      const tasks = Array.from(tables.tasks.entries(), ([, row]) => row).sort((a, b) => a.createdAt - b.createdAt)
      const links = board.allLinks()
      const ready = []
      for (let task of tasks) {
        if (!valid() || !policy.auto()) break
        if (tables.boards.get(boardOf(task))?.archived) continue
        if (!task.assigneeId || !agents.workspaceForTask(task)) continue
        if (!['todo', 'ready'].includes(task.status) || task.currentRunId || task.pendingVerificationRunId || board.waiting(task.id, links).length) continue
        const target = executionTarget(task)
        if (target.error) {
          await save(task, { status: 'blocked' }, 'executionSession', undefined, target.error)
          continue
        }
        if (task.status === 'todo') {
          await save(task, { status: 'ready' }, 'ready')
          task = tables.tasks.get(task.id)
        }
        if (!coolingDown(task) && allowed(task.assigneeId) && capacity(task.assigneeId) && !sessionBusy(target.sessionId)) ready.push({ ...task, candidateSessionId: target.sessionId })
      }
      return ready
    }),
    claim: (candidate, budget, valid) => queue(async () => {
      const task = tables.tasks.get(candidate.id)
      const agentId = task?.assigneeId
      const workspaceId = task && agents.workspaceForTask(task)
      if (!workspaceId || tables.boards.get(boardOf(task))?.archived || !valid() || !agentId || !allowed(agentId) || !capacity(agentId) || task.revision !== candidate.revision ||
          task.status !== 'ready' || coolingDown(task) || task.currentRunId || task.pendingVerificationRunId || board.waiting(task.id).length) return
      const target = executionTarget(task)
      if (target.error) return save(task, { status: 'blocked' }, 'executionSession', undefined, target.error)
      if (sessionBusy(target.sessionId)) return
      const parents = board.parentsOf(task.id).map(link => board.task(link.parentId))
      const comments = Array.from(tables.comments.entries(), ([, row]) => row)
        .filter(row => row.taskId === task.id).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      const original = reviewTarget(task)
      if (task.reviewOf && !original) {
        const reason = '原审阅已过期，本次审阅已取消。请查看原任务的最新审阅。'
        return save(task, { status: 'archived', reviewCanceled: true, summary: reason }, 'expired', undefined, reason)
      }
      const snapshot = freezePrompt(task, parents, comments, budget, policy.kanbanPromptMaxChars, original,
        task.attachments?.map(file => file.name + ' → ' + policy.files.path(task.id, file.id)))
      if (snapshot.error) return save(task, { status: 'blocked' }, 'budget', undefined, snapshot.error)
      const id = randomUUID()
      const claimedAt = now()
      return save(task, { status: 'running', workspaceId, currentRunId: id, retryAt: undefined }, 'claim', {
        id, boardId: boardOf(task), workspaceId, useWorktree: !!task.worktree, taskId: task.id, title: task.title, agentId, status: 'preparing',
        ...(target.sessionId && { sessionId: target.sessionId, reusedSession: true, sessionConfirmed: true }), requestId: 'kanban-' + id,
        claimedAt, deadline: claimedAt + policy.kanbanRunTimeoutSeconds * 1000, ...snapshot,
      })
    }),
    update: (id, valid, patch) => change(id, valid, async row => {
      if (row.stop || now() >= row.deadline) return
      const next = { ...row, ...patch }
      if (digest(row) !== digest(next)) await store.commit(randomUUID(), digest(next), [record(next)], null)
      return next
    }),
    stop: (id, valid, kind, reason, patch) => change(id, valid, async (row, task) => {
      if (row.stop) return row
      const stop = { kind, reason, deadline: now() + policy.kanbanStopTimeoutSeconds * 1000 }
      return save(task, {}, 'stop', { ...row, ...patch, stop })
    }),
    // Cleanup is also retried after settlement. A reservation alone is not a session.
    stoppedBinding: (id, valid, patch) => queue(async () => {
      const row = tables.runs.get(id)
      if (!valid() || !row?.stop || row.archived) return
      const next = { ...row, ...patch }
      if (digest(row) !== digest(next)) await store.commit(randomUUID(), digest(next), [record(next)], null)
    }),
    // Cap the delay, never the number of attempts. A failed archive is still pending.
    deferReconcile: (id, valid, missing) => queue(async () => {
      const row = tables.runs.get(id)
      if (!valid() || !row?.stop || row.archived || row.cleanupConfirmed || row.endedAt == null) return
      const attempts = (row.reconcileAttempts ?? 0) + 1
      // Bound the exponent to avoid overflow. Short scan intervals can need more than seven doublings.
      const wait = Math.min(policy.kanbanDispatchIntervalSeconds * 1000 * 2 ** Math.min(attempts, 32), 3600000)
      const next = { ...row, reconcileAttempts: attempts, reconcileAfter: now() + wait,
        reservationMisses: missing ? (row.reservationMisses ?? 0) + 1 : undefined }
      await store.commit(randomUUID(), digest(next), [record(next)], null)
    }),
    resolveReservation: (id, valid, retired = false) => queue(async () => {
      const row = tables.runs.get(id)
      if (!valid() || !row?.reservationId || row.sessionId || row.archived || row.endedAt == null) return
      const next = { ...row, reservationReleased: !retired, reconcileRetired: retired, reservationMisses: undefined,
        reconcileAfter: undefined, reconcileAttempts: undefined }
      const task = tables.tasks.get(row.taskId)
      const reason = retired ? '多次检查均未找到预留会话，未投递执行消息。已停止尝试释放预留，迟到的会话仍会归档。'
        : '已确认预留会话未创建，未投递执行消息。'
      const action = retired ? 'reservationRetired' : 'reservationReleased'
      if (!row.messageId && task?.pendingVerificationRunId === id && ['unknown', 'timed_out'].includes(row.status)) {
        const { kind } = row.stop
        const status = kind === 'user' ? 'interrupted' : kind === 'transient' ? 'failed' : kind === 'timeout' ? 'timed_out' : 'canceled'
        const patch = { pendingVerificationRunId: null }
        // Return the task to the state a confirmed stop would have produced.
        if ((kind === 'cancel' || kind === 'transient') && task.status === 'blocked' && !task.currentRunId &&
            task.failures < policy.kanbanFailureLimit) {
          patch.status = board.waiting(task.id).length ? 'todo' : 'ready'
          if (kind === 'transient' && patch.status === 'ready') {
            const interval = policy.kanbanDispatchIntervalSeconds * 1000
            patch.retryAt = now() + Math.min(interval * 2 ** task.failures, Math.max(300000, interval * 2))
          }
        }
        return save(task, patch, action, { ...next, status, endReason: reason }, reason)
      }
      if (retired && task && !row.reconcileRetired) return save(task, {}, action, next, reason)
      await store.commit(randomUUID(), digest(next), [record(next)], null)
    }),
    reusedCleanupPending: (id, valid) => queue(() => {
      const row = tables.runs.get(id)
      return valid() && row?.reusedSession && row.stop && !row.cleanupConfirmed
    }),
    reusedStopped: (id, valid) => queue(async () => {
      const row = tables.runs.get(id)
      if (valid() && row?.reusedSession && row.stop && !row.cleanupConfirmed) {
        await store.commit(randomUUID(), digest([id, 'reusedStopped']), [record({ ...row, cleanupConfirmed: true,
          reconcileAfter: undefined, reconcileAttempts: undefined })], null)
      }
    }),
    archived: (id, valid) => queue(async () => {
      const row = tables.runs.get(id)
      if (valid() && row?.stop && !row.archived) {
        await store.commit(randomUUID(), digest([id, 'archived']), [record({ ...row, archived: true, reconcileAfter: undefined, reconcileAttempts: undefined })], null)
      }
    }),
    settle: (id, valid, outcome, facts = {}) => change(id, valid, (row, task) => {
      if (Boolean(row.stop) !== Boolean(outcome.stopping) || (!row.stop && now() >= row.deadline)) return
      const { status, reason, count, verify, retry } = outcome
      const patch = { currentRunId: null }
      if (verify || (status === 'timed_out' && task.status !== 'running')) patch.pendingVerificationRunId = id
      if (task.status === 'running') {
        if (count) {
          patch.failures = task.failures + 1
          patch.lastFailure = (status === 'incomplete' && facts.reply ? reason + '\n上次执行回复摘要：' + facts.reply : reason).slice(0, 2000)
        }
        patch.status = retry && !verify && (patch.failures ?? task.failures) < policy.kanbanFailureLimit ? 'ready' : 'blocked'
        if (patch.status === 'ready' && (row.stop?.kind === 'transient' || status === 'incomplete')) {
          const interval = policy.kanbanDispatchIntervalSeconds * 1000
          patch.retryAt = now() + Math.min(interval * 2 ** patch.failures, Math.max(300000, interval * 2))
        }
      }
      const terminal = task.status !== 'running' && status === 'incomplete' ? 'completed' : status
      const endReason = terminal === 'completed' ? undefined : reason
      return save(task, patch, terminal, { ...row, ...facts, status: terminal, endedAt: now(), endReason }, endReason)
    }),
  }
}
