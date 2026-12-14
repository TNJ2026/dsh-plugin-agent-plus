/**
 * Manual kanban board (P0): tasks, dependencies, comments and history.
 *
 * Every public method runs on the store queue. Callers pass an operation ID
 * and an actor; a repeated operation with the same input returns the original
 * result, and a reused ID with different input is rejected.
 */
import { randomUUID } from 'node:crypto'
import { digest, KanbanError } from './store.js'

const linkKey = (parentId, childId) => parentId + '_' + childId
const eventKey = (taskId, revision) => taskId + '_' + String(revision).padStart(8, '0')
const editable = new Set(['todo', 'ready', 'blocked'])
const linkable = editable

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
  if (parent.pendingVerificationRunId) return 'verification-pending'
  return undefined
}

/**
 * @param {object} store - store returned by `openStore`.
 * @param {object} agents - the `agentPlusAgents` service.
 * @returns {object} the board API.
 */
export function createBoard(store, agents) {
  const { tables } = store

  const task = id => tables.tasks.get(id)
  const allTasks = () => Array.from(tables.tasks.entries(), ([, value]) => value)
  const allLinks = () => Array.from(tables.links.entries(), ([, value]) => value)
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
    if (!current || (!archived && current.status === 'archived')) throw new KanbanError('任务不存在或已归档。', 404)
    return current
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
    return { ...current, ...patch, revision: current.revision + 1, updatedAt: at }
  }

  function historyWrite(before, after, operationId, actor, at, changes, extra = {}) {
    return { table: 'events', key: eventKey(after.id, after.revision), value: {
      taskId: after.id, revision: after.revision, operationId, actor, at,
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
  function run(operationId, input, plan) {
    return store.queue(async () => {
      const inputDigest = digest(input)
      const previous = tables.operations.get(operationId)
      if (previous) {
        if (previous.digest !== inputDigest) throw new KanbanError('操作 ID 已用于不同的请求。', 409)
        return previous.result
      }
      const at = store.now()
      const { writes, result } = plan(at)
      return store.commit(operationId, inputDigest, writes, result)
    })
  }

  function view(current, links = allLinks()) {
    return { ...current, assigneeName: current.assigneeId ? agents.get(current.assigneeId)?.name : undefined,
      waiting: waiting(current.id, links) }
  }

  return {
    /** @returns {Promise<object>} all tasks with waiting reasons, links and agents. */
    snapshot: () => store.queue(() => {
      const links = allLinks()
      return { tasks: allTasks().map(row => view(row, links)), links, agents: agents.list() }
    }),

    /**
     * @param {string} id - task ID.
     * @param {{ archived?: boolean }} [options] - include archived tasks.
     * @returns {Promise<object>} task detail with dependencies, comments, runs and history.
     */
    detail: (id, options) => store.queue(() => {
      const current = requireTask(id, options)
      return {
        task: view(current),
        parents: parentsOf(id).map(row => ({ id: row.parentId, title: task(row.parentId)?.title, status: task(row.parentId)?.status, wait: parentWait(task(row.parentId)) })),
        children: childrenOf(id).map(row => ({ id: row.childId, title: task(row.childId)?.title, status: task(row.childId)?.status })),
        comments: Array.from(tables.comments.entries(), ([, row]) => row).filter(row => row.taskId === id).sort((a, b) => a.createdAt - b.createdAt),
        runs: Array.from(tables.runs.entries(), ([, row]) => row).filter(row => row.taskId === id),
        events: Array.from(tables.events.entries(), ([, row]) => row).filter(row => row.taskId === id).sort((a, b) => a.revision - b.revision),
      }
    }),

    /**
     * Find the run bound to a Session, if any.
     *
     * @param {{ sessionId: string, operationId?: string }} owner - Session owner from `agentPlusAgents.ownerOf`.
     * @returns {object | undefined} the run.
     */
    runForSession(owner) {
      const byOperation = owner.operationId && tables.runs.get(owner.operationId)
      if (byOperation) return byOperation
      for (const [, row] of tables.runs.entries()) if (row.sessionId === owner.sessionId) return row
    },

    create(operationId, input, actor) {
      return run(operationId, { action: 'create', input, actor }, at => {
        const { title, body = '', assigneeId = null, parents = [], idempotencyKey } = input
        if (idempotencyKey) {
          const existing = allTasks().find(row => row.idempotencyKey === idempotencyKey)
          if (existing) return { writes: [], result: { task: view(existing), duplicate: true } }
        }
        requireAssignee(assigneeId, { enabled: actor.kind === 'agent' })
        const unique = [...new Set(parents)]
        for (const parentId of unique) requireTask(parentId, { archived: true })
        const id = randomUUID()
        const created = { id, title, body, assigneeId, status: 'todo', creator: actor, revision: 1, createdAt: at, updatedAt: at,
          ...(idempotencyKey && { idempotencyKey }), currentRunId: null, pendingVerificationRunId: null, failures: 0 }
        const links = unique.map(parentId => ({ parentId, childId: id, createdAt: at }))
        return {
          writes: [
            { table: 'tasks', key: id, value: created },
            ...links.map(row => ({ table: 'links', key: linkKey(row.parentId, row.childId), value: row })),
            historyWrite(undefined, created, operationId, actor, at, ['created', ...unique.map(parentId => 'parent+' + parentId)]),
          ],
          result: { task: view(created, [...allLinks(), ...links]) },
        }
      })
    },

    update(operationId, input, actor) {
      return run(operationId, { action: 'update', input, actor }, at => {
        const current = requireTask(input.id)
        checkRevision(current, input.revision)
        requireNoRun(current)
        const patch = {}
        const changes = []
        for (const field of ['title', 'body', 'assigneeId']) {
          if (input[field] !== undefined && input[field] !== current[field]) {
            patch[field] = input[field]
            changes.push(field)
          }
        }
        if (patch.assigneeId !== undefined) requireAssignee(patch.assigneeId, { enabled: false })
        if (!changes.length) return { writes: [], result: { task: view(current) } }
        const updated = next(current, patch, actor, at)
        return { writes: [{ table: 'tasks', key: current.id, value: updated }, historyWrite(current, updated, operationId, actor, at, changes)],
          result: { task: view(updated) } }
      })
    },

    comment(operationId, input, actor) {
      return run(operationId, { action: 'comment', input, actor }, at => {
        const current = requireTask(input.id)
        const row = { id: randomUUID(), taskId: current.id, author: actor, body: input.body, createdAt: at }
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
        const row = { parentId, childId, createdAt: at }
        const unmet = parentWait(task(parentId))
        const updated = next(child, child.status === 'ready' && unmet ? { status: 'todo' } : {}, actor, at)
        const nextLinks = [...links, row]
        return {
          writes: [{ table: 'links', key: linkKey(parentId, childId), value: row }, { table: 'tasks', key: childId, value: updated },
            historyWrite(child, updated, operationId, actor, at, ['parent+' + parentId])],
          result: { task: view(updated, nextLinks), ...(unmet && { note: '子任务会等待这个父任务完成后才能就绪。不要把为解除阻塞而创建的支持任务设为被阻塞任务的父依赖。' }) },
        }
      })
    },

    unlink(operationId, input, actor) {
      return run(operationId, { action: 'unlink', input, actor }, at => {
        const { parentId, childId } = input
        const child = requireTask(childId)
        checkRevision(child, input.revision)
        if (!linkable.has(child.status)) throw new KanbanError('只能修改待办、就绪或阻塞任务的依赖。', 409, { current: child })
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

    /**
     * Change a task's status by hand.
     *
     * @param {string} operationId - operation ID.
     * @param {{ id: string, revision?: number, to: string, summary?: string, reason?: string, runId?: string }} input - target status and its required text.
     * @param {object} actor - user or agent.
     * @returns {Promise<object>} the updated task.
     */
    transition(operationId, input, actor) {
      return run(operationId, { action: 'transition', input, actor }, at => {
        const current = requireTask(input.id, { archived: true })
        checkRevision(current, input.revision)
        requireOwnTask(current, actor)
        const from = current.status
        const to = input.to
        const agent = actor.kind === 'agent'
        let patch
        let changes = []
        let comment
        if (from === 'todo' && to === 'ready' && !agent) {
          if (waiting(current.id).length) throw new KanbanError('依赖尚未全部满足。', 409, { current: view(current) })
          patch = { status: 'ready' }
        } else if (from === 'ready' && to === 'done') {
          requireNoRun(current)
          if (!input.summary) throw new KanbanError('完成任务需要填写摘要。', 400)
          patch = { status: 'done', summary: input.summary, failures: 0, candidate: undefined }
          changes = ['summary']
        } else if (to === 'blocked' && (agent ? editable.has(from) && from !== 'blocked' : ['todo', 'ready', 'running', 'review'].includes(from))) {
          if (from === 'running') throw new KanbanError('执行中的任务通过停止执行来阻塞。', 409)
          if (!input.reason) throw new KanbanError('阻塞任务需要写明原因。', 400)
          patch = { status: 'blocked', candidate: undefined }
          comment = input.reason
        } else if (from === 'blocked' && !agent && (to === 'ready' || to === 'todo')) {
          requireNoRun(current)
          if (current.pendingVerificationRunId) throw new KanbanError('原执行待人工核对，请先完成核对。', 409, { current })
          patch = { status: waiting(current.id).length ? 'todo' : 'ready', failures: 0, lastFailure: undefined }
        } else if (from === 'review' && to === 'done' && !agent) {
          if (!current.candidate || current.candidate.runId !== input.runId) throw new KanbanError('审阅内容已变化，请刷新后重试。', 409, { current })
          patch = { status: 'done', summary: current.candidate.summary, candidate: undefined, failures: 0 }
          changes = ['summary']
        } else if (from === 'review' && to === 'ready' && !agent) {
          requireNoRun(current)
          if (!input.reason) throw new KanbanError('退回审阅需要填写意见。', 400)
          patch = { status: 'ready', candidate: undefined }
          comment = input.reason
        } else if (from === 'done' && to === 'archived' && !agent) {
          patch = { status: 'archived' }
        } else {
          throw new KanbanError(`不能把任务从 ${from} 改为 ${to}。`, 409, { current: view(current) })
        }
        const updated = next(current, patch, actor, at)
        for (const key of Object.keys(updated)) if (updated[key] === undefined) delete updated[key]
        const row = comment && { id: randomUUID(), taskId: current.id, author: actor, body: comment, createdAt: at }
        return {
          writes: [
            { table: 'tasks', key: current.id, value: updated },
            ...(row ? [{ table: 'comments', key: row.id, value: row }] : []),
            historyWrite(current, updated, operationId, actor, at, row ? [...changes, 'comment+' + row.id] : changes,
              input.reason ? { reason: input.reason } : {}),
          ],
          result: { task: view(updated) },
        }
      })
    },
  }
}
