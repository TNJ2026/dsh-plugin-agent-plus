/**
 * Kanban board: tasks, dependencies, comments and history.
 *
 * Every public method runs on the store queue. Callers pass an operation ID
 * and an actor; a repeated operation with the same input returns the original
 * result, and a reused ID with different input is rejected.
 */
import { randomUUID } from 'node:crypto'
import { boardOf } from './schema.js'
import { observeRun } from './observe.js'
import { runStore } from './runs.js'
import { digest, KanbanError } from './store.js'

const linkKey = (parentId, childId) => parentId + '_' + childId
const eventKey = (taskId, revision) => taskId + '_' + String(revision).padStart(8, '0')
const editable = new Set(['todo', 'ready', 'blocked'])
const linkable = editable

// Older automatic review archives omitted the summary required by dependents.
function withReviewSummary(row) {
  return row?.reviewOf && row.status === 'archived' && !row.summary
    ? { ...row, summary: '原任务已结束审阅，本次审阅已取消。' } : row
}

/**
 * Explain why a parent does not yet release its children.
 *
 * @param {object} parent - parent task.
 * @returns {string | undefined} the waiting reason, or `undefined` when satisfied.
 */
export function parentWait(parent) {
  if (!parent) return 'missing'
  if (parent.status !== 'done' && parent.status !== 'archived') return 'unfinished'
  if (!parent.summary) return 'no-summary'
  if (parent.currentRunId) return 'run-unsettled'
  // A canceled review contributes only its cancellation notice, never an unverified result.
  if (parent.pendingVerificationRunId && !(parent.status === 'archived' && parent.reviewOf && parent.reviewCanceled)) return 'verification-pending'
  return undefined
}

/**
 * @param {object} store - store returned by `openStore`.
 * @param {object} agents - the `agentPlusAgents` service.
 * @returns {object} the board API.
 */
export function createBoard(store, agents, policy = {}, boardId = 'default', deletionRequests = new Map()) {
  const { tables } = store

  const belongs = row => boardOf(row) === boardId
  const defaultBoard = { id: 'default', name: '默认看板', createdAt: 0, revision: 1 }
  const metadata = id => tables.boards.get(id) ?? (id === 'default' ? defaultBoard : undefined)
  function requireBoard() {
    const board = metadata(boardId)
    if (!board) throw new KanbanError('看板不存在。', 404, { boardMissing: true })
    return board
  }
  // Bind confirmation to the task set the user saw, including archived tasks.
  const deleteToken = tasks => digest(tasks.map(row => [row.id, row.revision]).sort(([a], [b]) => a.localeCompare(b)))
  const eventsOf = taskId => Array.from(tables.events.entries(), ([, event]) => event)
    .filter(event => event.taskId === taskId).sort((a, b) => a.revision - b.revision)
  // Reviews canceled before `reviewCanceled` existed are recognized from history:
  // they were archived from any status except done.
  const legacyCanceled = new WeakMap()
  function withCanceled(row) {
    if (!row?.reviewOf || row.status !== 'archived' || row.reviewCanceled) return row
    if (!legacyCanceled.has(row)) {
      const archived = eventsOf(row.id).findLast(event => event.to === 'archived')
      legacyCanceled.set(row, !!archived && archived.from !== 'done')
    }
    return legacyCanceled.get(row) ? { ...row, reviewCanceled: true } : row
  }
  const task = id => withReviewSummary(withCanceled(tables.tasks.get(id)))
  const allTasks = () => Array.from(tables.tasks.entries(), ([, value]) => value)
  const allLinks = () => Array.from(tables.links.entries(), ([, value]) => value)
    .filter(link => boardOf(link) === boardOf(task(link.childId)) && boardOf(link) === boardOf(task(link.parentId)))
  const parentsOf = id => allLinks().filter(row => row.childId === id)
  const childrenOf = id => allLinks().filter(row => row.parentId === id)

  function waiting(id, links = allLinks()) {
    return links.filter(row => row.childId === id)
      .map(row => ({ parentId: row.parentId, reason: parentWait(task(row.parentId)) }))
      .filter(row => row.reason)
  }

  function reaches(fromId, targetId, links) {
    const seen = new Set()
    const stack = [fromId]
    while (stack.length) {
      const current = stack.pop()
      if (current === targetId) return true
      if (seen.has(current)) continue
      seen.add(current)
      for (const row of links) if (row.parentId === current) stack.push(row.childId)
    }
    return false
  }

  function requireTask(id, { archived = false } = {}) {
    const current = task(id)
    if (!current || !belongs(current) || (!archived && current.status === 'archived')) throw new KanbanError('任务不存在或已归档。', 404)
    return current
  }

  function reviewContext(review) {
    if (review.reviewContext || !review.reviewOf) return review.reviewContext
    // Older reviews only recorded the candidate in the original task's history.
    const { taskId, runId } = review.reviewOf
    const original = task(taskId)
    if (!original || !belongs(original)) return
    const history = eventsOf(taskId).filter(belongs)
    const submitted = history.find(event => event.runId === runId && event.candidate)
    const summary = original.candidate?.runId === runId ? original.candidate.summary : submitted?.candidate
    if (!summary) return
    // History records which fields changed, not their old values. The current
    // title and body match the reviewed text only if neither changed since.
    const claim = history.find(event => event.runId === runId && event.to === 'running')
    const after = submitted?.revision ?? claim?.revision
    const run = tables.runs.get(runId)
    const started = run && run.taskId === taskId && belongs(run) ? run.claimedAt : undefined
    if (history.some(event => (after != null ? event.revision > after : started == null || event.at >= started) &&
        event.changes?.some(change => change === 'title' || change === 'body'))) return
    return { title: original.title, body: original.body, summary }
  }

  function checkRevision(current, revision) {
    if (revision !== undefined && current.revision !== revision) {
      throw new KanbanError('任务已被修改，请刷新后重试。', 409, { current })
    }
  }

  function requireAssignee(assigneeId, { enabled }) {
    if (assigneeId === null) return
    const agent = agents.get(assigneeId)
    if (!agent || (enabled && !agent.enabled)) throw new KanbanError(enabled ? '负责人必须是已启用的智能体。' : '负责智能体不存在。', 400)
  }

  function taskWorkspace(input, current, actor) {
    const assigneeId = input.assigneeId === undefined ? current?.assigneeId : input.assigneeId
    const explicit = input.workspaceId
    const previous = current && agents.workspaceForTask(current)
    const defaultWorkspace = assigneeId?.startsWith('default:') ? assigneeId.slice('default:'.length) : undefined
    if (defaultWorkspace && explicit != null && explicit !== defaultWorkspace) throw new KanbanError('默认 Agent 与执行工作区不匹配。', 400)
    if (explicit != null && !agents.workspaceExists(explicit)) throw new KanbanError('执行工作区不可用。', 400)
    const workspaceId = defaultWorkspace ?? (explicit !== undefined ? explicit : previous ??
      (actor.sessionId && agents.workspaceForSession(actor.sessionId)) ?? agents.workspaceForTask({ assigneeId }))
    if (assigneeId && !workspaceId) throw new KanbanError('请为任务选择执行工作区。', 400)
    return workspaceId ?? null
  }

  function requireExecutionSession(sessionId, assigneeId, workspaceId, worktree) {
    if (!sessionId) return
    if (worktree) throw new KanbanError('使用已有会话时请关闭独立工作树。', 400)
    if (!agents.canUseExisting(sessionId, assigneeId, workspaceId)) {
      throw new KanbanError('请选择当前工作区内与负责人匹配的已有会话。', 400)
    }
  }

  function requireExecutionSource(target) {
    if (target.freshSession && (target.executionSessionId || target.executionSourceTaskId)) {
      throw new KanbanError('每次新建会话时不能指定已有会话或来源任务。', 400)
    }
    if (!target.executionSourceTaskId) return
    if (target.executionSessionId || target.worktree) throw new KanbanError('复用任务会话时请选择单一会话来源，并关闭独立工作树。', 400)
    const source = requireTask(target.executionSourceTaskId, { archived: true })
    if (source.id === target.id || reaches(target.id, source.id, allLinks())) throw new KanbanError('会话来源不能形成循环依赖。', 400)
    if (!target.assigneeId || source.assigneeId !== target.assigneeId ||
        agents.workspaceForTask(source) !== agents.workspaceForTask(target) || source.worktree) {
      throw new KanbanError('请选择同一负责人、工作区且未使用独立工作树的来源任务。', 400)
    }
  }

  // Ownership comes from the Host-verified Session binding, never from model input.
  function requireOwnTask(current, actor) {
    if (actor.kind === 'agent' && current.assigneeId !== actor.agentId) {
      throw new KanbanError('只能处理分配给自己的任务。', 403)
    }
  }

  function requireNoRun(current) {
    if (current.currentRunId) throw new KanbanError('任务有未结束的执行，请等待其结算。', 409, { current })
  }

  function next(current, patch, actor, at) {
    const updated = { ...current, ...patch, revision: current.revision + 1, updatedAt: at }
    if (updated.status !== 'ready' || updated.assigneeId !== current.assigneeId ||
        updated.title !== current.title || updated.body !== current.body || updated.workspaceId !== current.workspaceId || updated.executionSessionId !== current.executionSessionId || updated.executionSourceTaskId !== current.executionSourceTaskId || updated.freshSession !== current.freshSession || updated.worktree !== current.worktree) delete updated.retryAt
    return updated
  }

  function historyWrite(before, after, operationId, actor, at, changes, extra = {}) {
    return { table: 'events', key: eventKey(after.id, after.revision), value: {
      boardId: boardOf(after), taskId: after.id, revision: after.revision, operationId, actor, at,
      ...(before?.status !== after.status && { ...(before && { from: before.status }), to: after.status }),
      changes, ...extra,
    } }
  }

  /**
   * Run one operation on the queue with replay and input checks.
   *
   * @param {string} operationId - storage-safe operation ID.
   * @param {object} input - canonical request input used for replay detection.
   * @param {(at: number) => {writes: object[], result: unknown}} plan - computes writes from current state.
   * @returns {Promise<unknown>} the operation result.
   */
  async function run(operationId, input, plan, prepare) {
    function checked() {
      if (input.action !== 'deleteBoard') requireBoard()
      if (!policy.enabled()) throw new KanbanError('看板未启用。', 404)
      if (input.actor.kind === 'session') {
        if (!['createBoard', 'renameBoard', 'archiveBoard', 'create', 'comment', 'link', 'unlink', 'update',
          'stop', 'retryCleanup', 'transition'].includes(input.action) || !agents.ordinarySession(input.actor.sessionId) ||
            api.runForSession(input.actor)) throw new KanbanError('普通会话无权执行此操作。', 403)
      }
      if (input.actor.kind === 'agent') {
        const owner = agents.ownerOf(input.actor.sessionId)
        const bound = owner && api.runForSession(owner)
        if (!owner?.ready || owner.agentId !== input.actor.agentId || (bound && boardOf(bound) !== boardId)) throw new KanbanError('会话不可用。', 403)
        if (!['create', 'comment', 'link', 'unlink', 'update', 'stop', 'transition'].includes(input.action)) {
          throw new KanbanError('执行智能体无权管理看板。', 403)
        }
        if (bound && ['update', 'unlink'].includes(input.action) && !validRun(bound, owner)) {
          throw new KanbanError('执行已停止或过期。', 403)
        }
        if (input.action === 'stop' && (!validRun(bound, owner) || bound.id !== input.input.runId || bound.taskId !== input.input.id)) {
          throw new KanbanError('只能停止或重试当前执行。', 403)
        }
        if (!agents.get(owner.agentId)?.enabled) {
          const row = owner.operationId && tables.runs.get(owner.operationId)
          if (!['comment', 'transition'].includes(input.action) || !validRun(row, owner) || row.taskId !== input.input.id) {
            throw new KanbanError('负责人已停用。', 403)
          }
        }
      }
      const inputDigest = digest(boardId === 'default' ? input : { ...input, boardId })
      const previous = tables.operations.get(operationId)
      if (previous) {
        if (previous.digest !== inputDigest) throw new KanbanError('操作 ID 已用于不同的请求。', 409)
        return { previous }
      }
      if (input.action === 'create' && requireBoard().archived) throw new KanbanError('看板已归档，请先恢复看板。')
      return { inputDigest }
    }
    // Validate before copying, then recheck ownership, revision and operation on
    // the queue after I/O. Only committed metadata makes a private file visible.
    let staged
    if (prepare) {
      const first = await store.queue(() => {
        const { previous } = checked()
        if (previous) return { result: previous.result }
        const planned = plan(store.now())
        if (!planned.writes.length) return { result: planned.result }
      })
      if (first) return first.result
      staged = await prepare()
    }
    let keep = false
    try {
      return await store.queue(async () => {
        const { previous, inputDigest } = checked()
        if (previous) return previous.result
        const { writes, result } = plan(store.now(), staged?.files)
        // A pending operation already references the files even if applying it fails.
        try {
          const committed = await store.commit(operationId, inputDigest, writes, result)
          keep = writes.length > 0
          return committed
        } catch (error) {
          keep = !!store.halted()
          throw error
        }
      })
    } finally {
      if (staged && !keep) await staged.discard()
    }
  }

  function view(current, links = allLinks()) {
    const owner = current.assigneeId && agents.get(current.assigneeId)
    const { notify, directNotification, notificationAgentId, ...visible } = withReviewSummary(current)
    return { ...visible, workspaceId: agents.workspaceForTask(current) ?? null, assigneeName: owner?.name, assigneeEnabled: owner?.enabled,
      waiting: waiting(current.id, links) }
  }

  const runs = runStore(store, agents, { historyWrite, waiting, parentsOf, task, allLinks }, policy)
  const redactRun = row => {
    const { reply, endReason, children, activations, ...rest } = row
    return { ...rest, title: '已删除任务', prompt: '', estimate: { method: 'unchecked', chars: 0, tokens: 0 } }
  }
  const validRun = (row, owner) => row && row.sessionId === owner.sessionId && row.agentId === owner.agentId &&
    (!row.reusedSession || owner.operationId === row.id) && row.endedAt == null && !row.stop && row.deadline > store.now() && task(row.taskId)?.currentRunId === row.id &&
    !policy.archived?.(row.sessionId)

  function deletableBoardTasks() {
    if (boardId === 'default') throw new KanbanError('默认看板不能删除。')
    const tasks = allTasks().filter(belongs)
    if (tasks.some(row => row.status === 'running' || row.currentRunId) ||
        Array.from(tables.runs.entries()).some(([, row]) => belongs(row) && row.endedAt == null)) {
      throw new KanbanError('看板有任务正在运行或尚未结算，无法删除。')
    }
    if (tasks.some(row => row.pendingVerificationRunId)) throw new KanbanError('请先完成人工核对再删除看板。')
    return tasks
  }

  function deletableTaskReviews(current) {
    const relatedReviews = allTasks().filter(row => belongs(row) && row.reviewOf?.taskId === current.id)
    for (const row of [current, ...relatedReviews]) {
      if (row.status === 'running' || row.currentRunId) {
        throw new KanbanError('请先停止任务或关联审阅的执行，并等待结算后再删除。')
      }
      if (row.pendingVerificationRunId) throw new KanbanError('执行待人工核对，请先完成核对后再删除。')
    }
    return relatedReviews
  }

  // Runs after the deletion commits, so a failed commit never loses files.
  async function removingFiles(pending, removed) {
    const result = await pending
    if (removed.length) await policy.files?.remove?.(removed)
    return result
  }

  function manage(action, operationId, input, actor) {
    if (action === 'deleteBoard' && actor.kind !== 'user') throw new KanbanError('只有用户可以删除看板。', 403)
    const removed = []
    return removingFiles(run(operationId, { action, input, actor }, () => {
      const current = requireBoard()
      if ((current.revision ?? 1) !== input.revision) throw new KanbanError('看板已变化，请刷新后重试。')
      if (action !== 'deleteBoard') {
        const patch = action === 'renameBoard' ? { name: input.name } : { archived: input.archived }
        const { defaultNotify, ...board } = { ...current, ...patch, revision: input.revision + 1 }
        return { writes: [{ table: 'boards', key: boardId, value: board }], result: { board } }
      }
      const tasks = deletableBoardTasks()
      if (input.confirmName !== current.name || input.deleteToken !== deleteToken(tasks)) {
        throw new KanbanError('看板名称或任务已变化，请重新确认删除。')
      }
      // Preserve run ownership and operation receipts, redacting deleted task content.
      const writes = [{ table: 'boards', key: boardId }]
      for (const table of ['tasks', 'links', 'comments', 'events', 'notifications']) {
        for (const [key, row] of tables[table].entries()) if (belongs(row)) writes.push({ table, key })
      }
      for (const [key, row] of tables.runs.entries()) {
        if (belongs(row)) writes.push({ table: 'runs', key, value: redactRun(row) })
      }
      removed.splice(0, removed.length, ...tasks.map(row => row.id))
      return { writes, result: { deleted: boardId } }
    }), removed)
  }

  const api = {
    runs, validRun,
    executionSessions: (workspaceId, assigneeId, signal) => agents.existingSessions(workspaceId, assigneeId, signal),
    scope: id => !id || id === boardId ? api : createBoard(store, agents, policy, id, deletionRequests),
    renameBoard: (...args) => manage('renameBoard', ...args),
    archiveBoard: (...args) => manage('archiveBoard', ...args),
    deleteBoard: (...args) => manage('deleteBoard', ...args),
    createBoard(operationId, input, actor) {
      return run(operationId, { action: 'createBoard', input, actor }, at => {
        const board = { id: randomUUID(), name: input.name, createdAt: at, revision: 1 }
        return { writes: [{ table: 'boards', key: board.id, value: board }], result: { board } }
      })
    },
    // A short-lived suggestion only. Never turn a tool call into a user action.
    requestDeletion: ({ id, revision }, actor) => store.queue(() => {
      if (!policy.enabled() || actor.kind !== 'session' || !agents.ordinarySession(actor.sessionId) || api.runForSession(actor)) {
        throw new KanbanError('只有普通对话可以请求删除。', 403)
      }
      const board = requireBoard()
      const target = id ? requireTask(id, { archived: true }) : board
      if (id) checkRevision(target, revision)
      else if ((board.revision ?? 1) !== revision) throw new KanbanError('看板已变化，请刷新后重试。')
      const token = id ? undefined : deleteToken(deletableBoardTasks())
      if (id) deletableTaskReviews(target)
      const key = id ?? boardId
      const expires = store.now() + 15 * 60 * 1000
      deletionRequests.set(key, { boardId, id, revision, token, expires })
      if (deletionRequests.size > 100) deletionRequests.delete(deletionRequests.keys().next().value)
      return { boardId, id, name: target.title ?? board.name, expires, requiresHumanConfirmation: true, deleted: false }
    }),
    /** @returns {Promise<object>} all tasks with waiting reasons, links and agents. */
    snapshot: actor => store.queue(() => {
      requireBoard()
      const boards = [metadata('default'), ...Array.from(tables.boards.entries(), ([, row]) => row)
        .filter(row => row.id !== 'default').map(row => ({ revision: 1, ...row }))]
      const tasks = allTasks().filter(belongs)
      const links = allLinks().filter(belongs)
      const latest = new Map()
      for (const [, row] of tables.comments.entries()) if (belongs(row)) latest.set(row.taskId, Math.max(row.createdAt, latest.get(row.taskId) ?? 0))
      const token = deleteToken(tasks)
      const requested = []
      for (const [key, request] of deletionRequests) {
        if (request.expires <= store.now()) { deletionRequests.delete(key); continue }
        if (request.boardId !== boardId) continue
        const target = request.id ? task(request.id) : metadata(boardId)
        if (!target || (target.revision ?? 1) !== request.revision || (!request.id && request.token !== token)) {
          deletionRequests.delete(key)
        } else requested.push({ id: request.id, expires: request.expires })
      }
      return { boardId, boards: boards.map(({ defaultNotify, ...board }) => board), deletionRequests: requested, worktrees: policy.worktrees(), autoDispatch: !!policy.auto?.(),
        deleteToken: token,
        tasks: tasks.map(row => ({ ...view(row, links), lastCommentAt: latest.get(row.id) })),
        links, agents: agents.list() }
    }),

    /**
     * @param {string} id - task ID.
     * @param {{ archived?: boolean }} [options] - include archived tasks.
     * @returns {Promise<object>} task detail with dependencies, comments, runs and history.
     */
    detail: (id, options) => store.queue(() => {
      const current = requireTask(id, options)
      return {
        task: { ...view(current), reviewContext: reviewContext(current) },
        parents: parentsOf(id).map(({ parentId }) => {
          const parent = task(parentId)
          const runId = parent?.pendingVerificationRunId ?? parent?.currentRunId
          return { id: parentId, title: parent?.title, status: parent?.status, wait: parentWait(parent),
            sessionId: runId ? tables.runs.get(runId)?.sessionId : undefined }
        }),
        children: childrenOf(id).map(row => ({ id: row.childId, title: task(row.childId)?.title, status: task(row.childId)?.status })),
        comments: Array.from(tables.comments.entries(), ([, row]) => row).filter(row => belongs(row) && row.taskId === id).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
        runs: Array.from(tables.runs.entries(), ([, row]) => row).filter(row => belongs(row) && row.taskId === id).sort((a, b) => a.claimedAt - b.claimedAt),
        events: Array.from(tables.events.entries(), ([, row]) => row).filter(row => belongs(row) && row.taskId === id).sort((a, b) => a.revision - b.revision),
      }
    }),

    /**
     * Find the run bound to a Session, if any.
     *
     * @param {{ sessionId: string, operationId?: string }} owner - Session owner from `agentPlusAgents.ownerOf`.
     * @returns {object | undefined} the run.
     */
    runForSession(owner) {
      // Active reused executions take precedence over an older dedicated run.
      for (const [, row] of tables.runs.entries()) {
        if (row.reusedSession && row.sessionId === owner.sessionId && row.endedAt == null &&
            task(row.taskId)?.currentRunId === row.id) return row
      }
      const byOperation = owner.operationId && tables.runs.get(owner.operationId)
      if (byOperation && !byOperation.reusedSession && byOperation.agentId === owner.agentId &&
          (!byOperation.sessionId || byOperation.sessionId === owner.sessionId)) return byOperation
      for (const [, row] of tables.runs.entries()) if (!row.reusedSession &&
        (row.sessionId === owner.sessionId || row.reservationId === owner.sessionId)) return row
    },

    async download(id, fileId) {
      const current = await store.queue(() => requireTask(id, { archived: true }))
      return policy.files.download(current, fileId)
    },

    async downloadChunk(id, fileId, offset, limit) {
      const current = await store.queue(() => requireTask(id, { archived: true }))
      return policy.files.downloadChunk(current, fileId, offset, limit)
    },

    create(operationId, input, actor) {
      const id = randomUUID()
      return run(operationId, { action: 'create', input, actor }, (at, attachments) => {
        const { title, body = '', assigneeId = null, parents = [], idempotencyKey } = input
        if (idempotencyKey) {
          const existing = allTasks().find(row => belongs(row) && row.idempotencyKey === idempotencyKey)
          if (existing) return { writes: [], result: { task: view(existing), duplicate: true } }
        }
        if (actor.kind !== 'user' && assigneeId?.startsWith('default:') && agents.defaultForSession(actor.sessionId) !== assigneeId) {
          throw new KanbanError('默认 Agent 只能在当前会话的工作区执行。', 403)
        }
        requireAssignee(assigneeId, { enabled: actor.kind !== 'user' })
        if (input.reviewerId) requireAssignee(input.reviewerId, { enabled: true })
        if (input.worktree && !policy.worktrees()) throw new KanbanError('宿主未加载 worktree 服务。')
        const unique = [...new Set([...parents, ...(input.executionSourceTaskId ? [input.executionSourceTaskId] : [])])]
        for (const parentId of unique) requireTask(parentId, { archived: true })
        let context
        if (input.reviewSourceId) {
          const source = requireTask(input.reviewSourceId, { archived: true })
          if (source.status !== 'archived' || !source.reviewOf || !(context = reviewContext(source))) {
            throw new KanbanError('无法还原这次审阅的原任务和候选摘要。', 409)
          }
        }
        const workspaceId = taskWorkspace(input, undefined, actor)
        requireExecutionSession(input.executionSessionId, assigneeId, workspaceId, input.worktree)
        const created = { id, boardId, title, workspaceId, ...(input.executionSessionId && { executionSessionId: input.executionSessionId }), ...(input.executionSourceTaskId && { executionSourceTaskId: input.executionSourceTaskId }), ...(context && { reviewContext: context }), ...(attachments && { attachments }),
          ...(input.requireHumanReview && { requireHumanReview: true }), ...(input.freshSession && { freshSession: true }), ...(input.worktree && { worktree: true }), ...(input.reviewerId && { reviewerId: input.reviewerId }),
          body, assigneeId, status: 'todo', creator: actor, revision: 1, createdAt: at, updatedAt: at,
          ...(idempotencyKey && { idempotencyKey }), currentRunId: null, pendingVerificationRunId: null, failures: 0 }
        requireExecutionSource(created)
        const links = unique.map(parentId => ({ boardId, parentId, childId: id, createdAt: at }))
        return {
          writes: [
            { table: 'tasks', key: id, value: created },
            ...links.map(row => ({ table: 'links', key: linkKey(row.parentId, row.childId), value: row })),
            historyWrite(undefined, created, operationId, actor, at, ['created', ...unique.map(parentId => 'parent+' + parentId)]),
          ],
          result: { task: view(created, [...allLinks(), ...links]),
            ...(unique.some(parentId => parentWait(task(parentId))) && { note: '任务会等待父任务完成。不要将支持任务设为被阻塞任务的子任务。' }) },
        }
      }, input.attachments?.length ? () => policy.files.save(id, input.attachments) : undefined)
    },

    update(operationId, input, actor) {
      return run(operationId, { action: 'update', input, actor }, at => {
        const current = requireTask(input.id)
        checkRevision(current, input.revision)
        requireNoRun(current)
        if (actor.kind !== 'user' && (!editable.has(current.status) || current.pendingVerificationRunId || current.reviewOf)) {
          throw new KanbanError('只能编辑未执行且无需核对的待办、就绪或阻塞任务。', 403)
        }
        const patch = {}
        const changes = []
        if (input.requireHumanReview === true && !current.requireHumanReview) {
          patch.requireHumanReview = true
          changes.push('requireHumanReview')
        }
        const executionFields = ['assigneeId', 'executionSessionId', 'executionSourceTaskId', 'freshSession', 'worktree']
        const booleanFields = new Set(['freshSession', 'worktree'])
        const nullableFields = new Set(['assigneeId', 'executionSessionId', 'executionSourceTaskId'])
        const changed = (field, value) => {
          if (booleanFields.has(field)) return Boolean(value) !== Boolean(current[field])
          if (nullableFields.has(field)) return (value ?? null) !== (current[field] ?? null)
          return value !== current[field]
        }
        for (const field of ['title', 'body', ...executionFields]) {
          if (input[field] !== undefined && changed(field, input[field])) {
            patch[field] = input[field]
            changes.push(field)
          }
        }
        const mutatingExecution = changes.some(field => executionFields.includes(field)) ||
          (input.workspaceId !== undefined && (input.workspaceId ?? null) !== (current.workspaceId ?? null))
        if (mutatingExecution && !editable.has(current.status)) {
          throw new KanbanError('只能修改待办、就绪或阻塞任务的执行配置与依赖。', 409)
        }
        if (actor.kind !== 'user' && patch.assigneeId?.startsWith('default:') && agents.defaultForSession(actor.sessionId) !== patch.assigneeId) {
          throw new KanbanError('默认 Agent 只能在当前会话的工作区执行。', 403)
        }
        if (patch.assigneeId !== undefined) requireAssignee(patch.assigneeId, { enabled: actor.kind !== 'user' })
        if (input.workspaceId !== undefined || patch.assigneeId !== undefined) {
          const workspaceId = taskWorkspace(input, current, actor)
          if (workspaceId !== current.workspaceId) { patch.workspaceId = workspaceId; changes.push('workspaceId') }
        }
        if (patch.worktree && !policy.worktrees()) throw new KanbanError('宿主未加载 worktree 服务。')
        const target = { ...current, ...patch }
        if (changes.some(field => ['freshSession', 'executionSessionId', 'executionSourceTaskId', 'assigneeId', 'workspaceId', 'worktree'].includes(field))) {
          requireExecutionSession(target.executionSessionId, target.assigneeId, agents.workspaceForTask(target), target.worktree)
          requireExecutionSource(target)
        }
        if (!changes.length) return { writes: [], result: { task: view(current) } }
        const links = allLinks()
        const writes = []
        const sourceId = target.executionSourceTaskId
        if (sourceId && !tables.links.get(linkKey(sourceId, current.id))) {
          const link = { boardId, parentId: sourceId, childId: current.id, createdAt: at }
          links.push(link)
          writes.push({ table: 'links', key: linkKey(sourceId, current.id), value: link })
          changes.push('parent+' + sourceId)
          if (current.status === 'ready' && parentWait(task(sourceId))) patch.status = 'todo'
        }
        const updated = next(current, patch, actor, at)
        return { writes: [...writes, { table: 'tasks', key: current.id, value: updated }, historyWrite(current, updated, operationId, actor, at, changes)],
          result: { task: view(updated, links) } }
      })
    },

    delete(operationId, input, actor) {
      const removed = []
      return removingFiles(run(operationId, { action: 'delete', input, actor }, at => {
        if (actor.kind !== 'user') throw new KanbanError('只有用户可以删除任务。', 403)
        const current = requireTask(input.id, { archived: true })
        checkRevision(current, input.revision)
        const relatedReviews = deletableTaskReviews(current)
        const writes = [{ table: 'tasks', key: current.id }]
        const changed = new Map()
        function revise(row, patch, changes, extra = {}) {
          const previous = changed.get(row.id)
          const value = next(previous?.value ?? row, patch, actor, at)
          value.revision = row.revision + 1
          for (const key of Object.keys(value)) if (value[key] === undefined) delete value[key]
          changed.set(row.id, { before: row, value, changes: [...(previous?.changes ?? []), ...changes], extra: { ...previous?.extra, ...extra } })
        }
        for (const [key, link] of tables.links.entries()) {
          if (!belongs(link) || (link.parentId !== current.id && link.childId !== current.id)) continue
          writes.push({ table: 'links', key })
          if (link.parentId === current.id) {
            const child = task(link.childId)
            if (child && belongs(child) && child.id !== current.id) revise(child, {}, ['parent-' + current.id])
          }
        }
        const original = current.reviewOf && task(current.reviewOf.taskId)
        if (original && belongs(original) && original.reviewTaskId === current.id) {
          revise(original, { reviewTaskId: undefined }, ['reviewTaskId'])
        }
        for (const review of relatedReviews) {
          const context = reviewContext(review)
          const patch = context && !review.reviewContext ? { reviewContext: context } : {}
          if (!['done', 'archived'].includes(review.status)) {
            const reason = '原任务已删除，本次审阅已取消。'
            revise(review, { ...patch, status: 'archived', candidate: undefined, reviewCanceled: true, summary: reason },
              ['status', 'summary'], { reason, runId: review.reviewOf.runId })
          } else if (Object.keys(patch).length) revise(review, patch, ['reviewContext'])
        }
        for (const { before, value, changes, extra } of changed.values()) {
          writes.push({ table: 'tasks', key: value.id, value }, historyWrite(before, value, operationId, actor, at, changes, extra))
        }
        for (const table of ['comments', 'events', 'notifications']) {
          for (const [key, row] of tables[table].entries()) {
            if (belongs(row) && row.taskId === current.id) writes.push({ table, key })
          }
        }
        // Keep run ownership records so former execution sessions cannot regain planning permissions,
        // while redacting deleted task content.
        for (const [key, row] of tables.runs.entries()) {
          if (belongs(row) && row.taskId === current.id) writes.push({ table: 'runs', key, value: redactRun(row) })
        }
        removed.splice(0, removed.length, current.id)
        return { writes, result: { deleted: current.id } }
      }), removed)
    },

    comment(operationId, input, actor) {
      return run(operationId, { action: 'comment', input, actor }, at => {
        const current = requireTask(input.id)
        const row = { id: randomUUID(), boardId, taskId: current.id, author: actor, body: input.body, createdAt: at }
        const updated = next(current, {}, actor, at)
        return {
          writes: [{ table: 'comments', key: row.id, value: row }, { table: 'tasks', key: current.id, value: updated },
            historyWrite(current, updated, operationId, actor, at, ['comment+' + row.id])],
          result: { comment: row, revision: updated.revision },
        }
      })
    },

    link(operationId, input, actor) {
      return run(operationId, { action: 'link', input, actor }, at => {
        const { parentId, childId } = input
        if (parentId === childId) throw new KanbanError('任务不能依赖自身。', 400)
        const child = requireTask(childId)
        requireTask(parentId, { archived: true })
        checkRevision(child, input.revision)
        if (!linkable.has(child.status)) throw new KanbanError('只能给待办、就绪或阻塞的任务添加依赖。', 409, { current: child })
        const links = allLinks()
        if (tables.links.get(linkKey(parentId, childId))) return { writes: [], result: { task: view(child, links) } }
        if (reaches(childId, parentId, links)) throw new KanbanError('添加这条依赖会形成环。', 409)
        const row = { boardId, parentId, childId, createdAt: at }
        const unmet = parentWait(task(parentId))
        const updated = next(child, child.status === 'ready' && unmet ? { status: 'todo' } : {}, actor, at)
        const nextLinks = [...links, row]
        return {
          writes: [{ table: 'links', key: linkKey(parentId, childId), value: row }, { table: 'tasks', key: childId, value: updated },
            historyWrite(child, updated, operationId, actor, at, ['parent+' + parentId])],
          result: { task: view(updated, nextLinks), ...(unmet && { note: '子任务会等待这个父任务完成后才能就绪。不要将支持任务设为被阻塞任务的子任务。' }) },
        }
      })
    },

    unlink(operationId, input, actor) {
      return run(operationId, { action: 'unlink', input, actor }, at => {
        const { parentId, childId } = input
        const child = requireTask(childId)
        requireTask(parentId, { archived: true })
        checkRevision(child, input.revision)
        if (!linkable.has(child.status)) throw new KanbanError('只能修改待办、就绪或阻塞任务的依赖。', 409, { current: child })
        if (child.executionSourceTaskId === parentId) throw new KanbanError('请先在执行会话中更改来源任务。', 409)
        if (!tables.links.get(linkKey(parentId, childId))) return { writes: [], result: { task: view(child) } }
        const updated = next(child, {}, actor, at)
        const links = allLinks().filter(row => row.parentId !== parentId || row.childId !== childId)
        return {
          writes: [{ table: 'links', key: linkKey(parentId, childId) }, { table: 'tasks', key: childId, value: updated },
            historyWrite(child, updated, operationId, actor, at, ['parent-' + parentId])],
          result: { task: view(updated, links) },
        }
      })
    },

    stop(operationId, input, actor) {
      return run(operationId, { action: 'stop', input, actor }, at => {
        const current = requireTask(input.id)
        // Comments change the revision without changing the execution being stopped.
        const row = tables.runs.get(input.runId)
        if (!row || row.taskId !== current.id || current.currentRunId !== row.id || row.endedAt != null ||
            (input.retry && current.status !== 'running') || row.stop || row.deadline <= at) {
          throw new KanbanError('执行已变化或正在停止。')
        }
        if (input.retry) checkRevision(current, input.revision)
        const stop = { kind: input.retry ? (actor.kind === 'agent' ? 'transient' : 'cancel') : 'user',
          reason: input.retry ? '请求停止后重试' : actor.kind === 'user' ? '用户停止执行' : '对话请求停止执行', deadline: at + policy.kanbanStopTimeoutSeconds * 1000 }
        const updated = next(current, {}, actor, at)
        return { writes: [{ table: 'runs', key: row.id, value: { ...row, stop } },
          { table: 'tasks', key: current.id, value: updated },
          historyWrite(current, updated, operationId, actor, at, ['stop'], { runId: row.id, reason: stop.reason })],
          result: { task: view(updated) } }
      }).then(result => { policy.wake(input.runId); return result })
    },

    retryCleanup(operationId, input, actor) {
      return run(operationId, { action: 'retryCleanup', input, actor }, () => {
        const current = requireTask(input.id, { archived: true })
        const row = tables.runs.get(input.runId)
        if (!row?.stop || row.taskId !== current.id || row.endedAt == null || row.archived || row.cleanupConfirmed || !row.reconcileAfter) {
          throw new KanbanError('清理状态已变化，请刷新后重试。', 409)
        }
        return { writes: [{ table: 'runs', key: row.id, value: { ...row, reconcileAfter: undefined } }],
          result: { runId: row.id } }
      }).then(result => { policy.wake(input.runId); return result })
    },

    verify(operationId, input, actor) {
      return run(operationId, { action: 'verify', input, actor }, at => {
        const current = requireTask(input.id, { archived: true })
        checkRevision(current, input.revision)
        requireNoRun(current)
        if (current.pendingVerificationRunId !== input.runId) throw new KanbanError('待核对执行已变化。')
        const patch = { pendingVerificationRunId: null, failures: 0 }
        if (current.status === 'blocked' && tables.runs.get(input.runId)?.stop?.kind !== 'user') {
          patch.status = waiting(current.id).length ? 'todo' : 'ready'
        }
        const updated = next(current, patch, actor, at)
        delete updated.lastFailure
        const row = tables.runs.get(input.runId)
        const cleanup = row?.reusedSession && row.stop && !row.cleanupConfirmed
          ? [{ table: 'runs', key: row.id, value: { ...row, cleanupConfirmed: true, reconcileAfter: undefined, reconcileAttempts: undefined } }] : []
        return { writes: [{ table: 'tasks', key: current.id, value: updated }, ...cleanup,
          historyWrite(current, updated, operationId, actor, at, ['verified'], { runId: input.runId })],
          result: { task: view(updated) } }
      })
    },

    /**
     * Change a task's status by hand.
     *
     * @param {string} operationId - operation ID.
     * @param {{ id: string, revision?: number, to: string, summary?: string, reason?: string, runId?: string }} input - target status and its required text.
     * @param {object} actor - user or agent.
     * @returns {Promise<object>} the updated task.
     */
    async transition(operationId, input, actor, session) {
      let reviewStopId
      const result = await run(operationId, { action: 'transition', input, actor }, (at, artifacts) => {
        const current = requireTask(input.id, { archived: true })
        checkRevision(current, input.revision)
        requireOwnTask(current, actor)
        const from = current.status
        const to = input.to
        const agent = actor.kind === 'agent'
        const chat = actor.kind === 'session'
        if (chat) {
          if (input.revision == null) throw new KanbanError('普通对话提交审阅需要最新任务修订号 revision。', 400)
          if (from === 'review' || to === 'done') throw new KanbanError('只有用户能处理待审任务。', 403)
          if (current.pendingVerificationRunId) throw new KanbanError('请先由用户核对原执行。', 409)
          requireNoRun(current)
        }
        if (input.retry && (!chat || from !== 'blocked')) throw new KanbanError('只能重新派发已阻塞的任务。')
        if (agent && to === 'done' && current.requireHumanReview) {
          throw new KanbanError('此任务必须由人工审核，请使用 kanban_request_review 提交。', 403)
        }
        const row = current.currentRunId && tables.runs.get(current.currentRunId)
        if (agent) {
          const owner = agents.ownerOf(actor.sessionId)
          if (!owner?.ready || owner.agentId !== actor.agentId || !policy.enabled()) throw new KanbanError('会话不可用。', 403)
          const bound = this.runForSession(owner)
          if (bound || policy.auto() || row || to === 'review') {
            if (!row || bound?.id !== row.id || from !== 'running' || !validRun(row, owner) || !session) {
              throw new KanbanError('仅当前执行会话可以提交结果。', 403)
            }
            const observed = observeRun(session.snapshotEvents(), row)
            if (!observed.entered || observed.invalid || (row.reusedSession && observed.activeTurn == null)) {
              throw new KanbanError('执行消息尚未消费、已结束或已被修改。', 403)
            }
          } else {
            if (!agents.get(actor.agentId)?.enabled) throw new KanbanError('负责人已停用。', 403)
            const executionWorkspace = agents.workspaceForTask(current)
            // Sessions outside every workspace (cold or delegated children) are
            // checked against the workspace the calling agent is bound to.
            const callerWorkspace = agents.workspaceForSession(actor.sessionId) ?? owner.workspaceId ??
              agents.get(actor.agentId)?.workspaceId
            if (executionWorkspace && callerWorkspace && callerWorkspace !== executionWorkspace) {
              throw new KanbanError('请从该任务的执行工作区提交结果。', 403)
            }
          }
        }
        if (from === 'running' && !agent) throw new KanbanError('请先停止执行，再更改任务状态。', 409, { current: view(current) })
        if (from === 'running' && (!row || row.stop || row.deadline <= at)) throw new KanbanError('执行已停止或过期。')
        let patch
        let changes = []
        let comment
        if (from === 'todo' && to === 'ready' && !agent) {
          if (waiting(current.id).length) throw new KanbanError('依赖尚未全部满足。', 409, { current: view(current) })
          patch = { status: 'ready' }
        } else if (from === 'ready' && to === 'todo' && !agent) {
          requireNoRun(current)
          if (current.pendingVerificationRunId) throw new KanbanError('原执行待人工核对，请先完成核对。')
          if (policy.auto() && current.assigneeId) throw new KanbanError('任务已启用自动派发，请先取消指派或关闭自动派发。')
          patch = { status: 'todo' }
        } else if (to === 'review' && ((from === 'running' && agent) || (chat && editable.has(from)))) {
          if (chat && waiting(current.id).length) throw new KanbanError('依赖尚未全部满足。')
          if (!input.summary?.trim()) throw new KanbanError('审阅需要候选摘要。', 400)
          patch = { status: 'review', candidate: { summary: input.summary, runId: row?.id ?? randomUUID() }, failures: 0 }
          changes = ['candidate']
        } else if (to === 'done' && (['ready', 'running'].includes(from) || (from === 'blocked' && !agent))) {
          if (from !== 'running') {
            requireNoRun(current)
            if (current.pendingVerificationRunId) throw new KanbanError('原执行待人工核对，请先完成核对。', 409)
            if (waiting(current.id).length) throw new KanbanError('依赖尚未全部满足。', 409)
          }
          if (!input.summary) throw new KanbanError('完成任务需要填写摘要。', 400)
          patch = { status: 'done', ...(artifacts && { artifacts }), summary: input.summary, failures: 0, lastFailure: undefined, candidate: undefined }
          changes = ['summary']
        } else if (to === 'blocked' && (agent ? ['todo', 'ready', 'running'].includes(from) : ['todo', 'ready', 'running', 'review'].includes(from))) {
          if (!input.reason) throw new KanbanError('阻塞任务需要写明原因。', 400)
          patch = { status: 'blocked', candidate: undefined, failures: 0 }
          comment = input.reason
        } else if (from === 'blocked' && !agent && (to === 'ready' || to === 'todo')) {
          requireNoRun(current)
          if (current.pendingVerificationRunId) throw new KanbanError('原执行待人工核对，请先完成核对。', 409, { current })
          patch = { status: to === 'todo' || waiting(current.id).length ? 'todo' : 'ready', failures: 0, lastFailure: undefined }
        } else if (from === 'review' && to === 'done' && !agent) {
          if (!current.candidate || current.candidate.runId !== input.runId) throw new KanbanError('审阅内容已变化，请刷新后重试。', 409, { current })
          patch = { status: 'done', summary: current.candidate.summary, candidate: undefined, failures: 0 }
          changes = ['summary']
        } else if (from === 'review' && to === 'ready' && !agent) {
          requireNoRun(current)
          if (current.pendingVerificationRunId || input.runId !== current.candidate?.runId) throw new KanbanError('请核对原执行或刷新审阅内容。')
          if (!input.reason) throw new KanbanError('退回审阅需要填写意见。', 400)
          patch = { status: waiting(current.id).length ? 'todo' : 'ready', candidate: undefined, feedback: input.reason }
          comment = input.reason
        } else if (from === 'done' && to === 'archived' && !agent) {
          patch = { status: 'archived' }
        } else {
          throw new KanbanError(`不能把任务从 ${from} 改为 ${to}。`, 409, { current: view(current) })
        }
        const related = []
        if (to === 'review' && current.reviewerId && !current.reviewOf) {
          const id = randomUUID()
          const review = { id, boardId, title: Array.from('审阅 · ' + current.title).slice(0, 200).join(''),
            body: '请核对原任务和本次候选摘要，将审阅意见作为本任务的完成摘要提交。原任务 ID：' + current.id,
            assigneeId: current.reviewerId, workspaceId: row?.workspaceId ?? agents.workspaceForTask(current) ?? null, status: 'todo', creator: actor, revision: 1, createdAt: at, updatedAt: at,
            reviewContext: { title: current.title, body: current.body, summary: input.summary },
            reviewOf: { taskId: current.id, runId: patch.candidate.runId }, currentRunId: null, pendingVerificationRunId: null, failures: 0 }
          patch.reviewTaskId = id
          related.push({ table: 'tasks', key: id, value: review },
            historyWrite(undefined, review, operationId, actor, at, ['reviewOf'], { runId: patch.candidate.runId }))
        }
        if (from === 'review') {
          patch.reviewTaskId = undefined
          const review = current.reviewTaskId && task(current.reviewTaskId)
          if (review && belongs(review) && review.reviewOf?.taskId === current.id &&
              review.reviewOf.runId === current.candidate?.runId && !['done', 'archived'].includes(review.status)) {
            const reason = '原任务已' + ({ done: '批准', ready: '退回', blocked: '阻塞' })[to] + '，本次审阅已取消。'
            const archived = next(review, { status: 'archived', reviewCanceled: true, summary: reason }, actor, at)
            delete archived.candidate
            const active = review.currentRunId && tables.runs.get(review.currentRunId)
            if (active && active.taskId === review.id && active.endedAt == null && !active.stop) {
              const stop = { kind: 'cancel', reason, deadline: at + policy.kanbanStopTimeoutSeconds * 1000 }
              related.push({ table: 'runs', key: active.id, value: { ...active, stop } })
              reviewStopId = active.id
            }
            related.push({ table: 'tasks', key: review.id, value: archived },
              historyWrite(review, archived, operationId, actor, at, ['status', 'summary'],
                { runId: review.currentRunId ?? review.reviewOf.runId, reason }))
          }
        }
        if (current.reviewOf && ['done', 'blocked'].includes(to)) {
          const original = requireTask(current.reviewOf.taskId, { archived: true })
          if (original.status === 'review' && original.candidate?.runId === current.reviewOf.runId && original.reviewTaskId === current.id) {
            const note = { id: randomUUID(), boardId, taskId: original.id, author: actor,
              body: patch.summary ?? input.reason, createdAt: at }
            const revised = next(original, {}, actor, at)
            related.push({ table: 'comments', key: note.id, value: note }, { table: 'tasks', key: original.id, value: revised },
              historyWrite(original, revised, operationId, actor, at, ['reviewResult', 'comment+' + note.id], { runId: current.reviewOf.runId }))
          }
        }
        const updated = next(current, patch, actor, at)
        for (const key of Object.keys(updated)) if (updated[key] === undefined) delete updated[key]
        const commentRow = comment && { id: randomUUID(), boardId, taskId: current.id, author: actor, body: comment, createdAt: at }
        return {
          writes: [
            { table: 'tasks', key: current.id, value: updated },
            ...related,
            ...(commentRow ? [{ table: 'comments', key: commentRow.id, value: commentRow }] : []),
            historyWrite(current, updated, operationId, actor, at, commentRow ? [...changes, 'comment+' + commentRow.id] : changes,
              { reason: input.reason, runId: row?.id ?? patch.candidate?.runId ?? input.runId, candidate: patch.candidate?.summary }),
          ],
          result: { task: view(updated) },
        }
      }, input.artifacts?.length ? () => {
        const owner = agents.ownerOf(actor.sessionId)
        if (!owner?.ready || owner.agentId !== actor.agentId) throw new KanbanError('会话不可用。', 403)
        const row = this.runForSession(owner)
        return policy.files.save(input.id, input.artifacts, row?.worktree?.path ??
          policy.workspace(row?.workspaceId ?? agents.workspaceForTask(task(input.id)) ?? agents.workspaceForSession(actor.sessionId)))
      } : undefined)
      if (reviewStopId) policy.wake(reviewStopId)
      return result
    },
  }
  return api
}
