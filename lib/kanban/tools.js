/**
 * Kanban tool access comes from the host Session and its durable bindings.
 * Ordinary chats can plan work but cannot act as an assignee.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { KanbanError } from './store.js'
import { observeRun } from './observe.js'
import { assigneeKey, boardKey, boardOf, notificationId, statuses, text, workspaceKey, sessionKey, upload } from './schema.js'

const id = z.uuid()
const assignee = z.union([z.literal('default'), assigneeKey])
const revision = z.number().int().positive()
const boardVersion = { boardId: boardKey, revision }
const taskVersion = { id, revision }
const schemas = {
  kanban_create_board: z.strictObject({ name: text(80) }),
  kanban_rename_board: z.strictObject({ ...boardVersion, name: text(80) }),
  kanban_archive_board: z.strictObject({ ...boardVersion, archived: z.boolean() }),
  kanban_delete_board: z.strictObject(boardVersion),
  kanban_delete: z.strictObject(taskVersion),
  kanban_update: z.strictObject({ ...taskVersion, title: text(200).optional(), body: z.string().max(20000).optional(),
    requireHumanReview: z.literal(true).optional(), assignee: assignee.nullable().optional(), workspaceId: workspaceKey.nullable().optional(), worktree: z.boolean().optional(),
    freshSession: z.boolean().optional(), executionSessionId: sessionKey.nullable().optional(), executionSourceTaskId: id.nullable().optional() }),
  kanban_unlink: z.strictObject({ parent: id, child: id, revision }),
  kanban_stop: z.strictObject({ id, runId: id }),
  kanban_retry: z.strictObject({ ...taskVersion, runId: id.optional() }),
  kanban_transition: z.strictObject({ ...taskVersion, to: z.enum(['todo', 'ready', 'blocked', 'archived']), reason: text(2000).optional() }),
  kanban_execution_sessions: z.strictObject({ workspaceId: workspaceKey, assignee }),
  kanban_retry_cleanup: z.strictObject({ id, runId: id }),
  kanban_download: z.strictObject({ id, fileId: id, offset: z.number().int().nonnegative().optional() }),
  kanban_list: z.strictObject({ status: z.enum(statuses).optional(), assignee: z.union([z.literal('me'), assignee]).optional() }),
  kanban_show: z.strictObject({ id, archived: z.boolean().optional(), before: id.optional() }),
  kanban_create: z.strictObject({ title: text(200), body: z.string().max(20000).optional(), assignee: assignee.optional(),
    notifyTarget: notificationId.nullable().optional(), workspaceId: workspaceKey.optional(), freshSession: z.boolean().optional(), executionSessionId: sessionKey.optional(), executionSourceTaskId: id.optional(),
    attachments: z.array(upload).max(4).optional(), reviewSourceId: id.optional(), reviewer: id.optional(),
    requireHumanReview: z.boolean().optional(), worktree: z.boolean().optional(), parents: z.array(id).max(50).optional() }),
  kanban_comment: z.strictObject({ id, body: text(20000) }),
  kanban_link: z.strictObject({ parent: id, child: id, revision: revision.optional() }),
  kanban_request_review: z.strictObject({ id, revision: revision.optional(), summary: text(20000) }),
  kanban_complete: z.strictObject({ id, summary: text(20000), artifacts: z.array(text(1024)).max(12).optional() }),
  kanban_block: z.strictObject({ id, reason: text(2000) }),
}

const descriptions = {
  kanban_create_board: 'Create a board. Use the returned board.id as boardId for subsequent calls.',
  kanban_rename_board: 'Rename a board using its revision from kanban_list.',
  kanban_archive_board: 'Set archived=true to pause board dispatch, false to restore. Use the board revision.',
  kanban_delete_board: 'Request deletion in the board UI. Only a human can confirm there. Never report a request as a deletion.',
  kanban_delete: 'Request task deletion in the board UI. A human must open the task and confirm. Does not delete.',
  kanban_update: 'Edit a todo, ready or blocked task. Use its latest revision. Set assignee to an enabled ID, default, or null to unassign. Clear a session binding with null. Set freshSession=true for a new conversation on every attempt, false for automatic reuse. Set requireHumanReview=true to require approval. This cannot be undone by a tool.',
  kanban_unlink: 'Remove a dependency using the child revision. The child may dispatch immediately.',
  kanban_stop: 'Stop a running task using its currentRunId as runId. Wait for settlement.',
  kanban_retry: 'Retry a blocked task, or pass its currentRunId as runId to stop and retry an active execution after confirmed settlement.',
  kanban_transition: 'Move a task between todo and ready, block with reason, unblock, or archive a completed task. Cannot approve or complete.',
  kanban_execution_sessions: 'List reusable sessions for an assignee and workspace from kanban_list.',
  kanban_retry_cleanup: 'Retry cleanup of a stopped execution. Cannot clear manual verification.',
  kanban_download: 'Read an attachment or artifact as a base64 chunk. Pass nextOffset as offset for subsequent chunks.',
}
const definitions = {
  kanban_list: {
    description: 'List kanban tasks with their ID, title, status, assignee and revision. Archived tasks are listed only when status is "archived". Also returns enabled agents and authorized IM notificationTargets with IDs and chat labels.',
    properties: { status: { type: 'string', enum: statuses }, assignee: { type: 'string', description: '"me" for a managed agent, "default" for this workspace, or an agent ID.' } },
  },
  kanban_show: {
    description: 'Read a task (set archived=true to include archived tasks): revision, body, dependencies, comments and recent runs.',
    properties: { id: { type: 'string' }, archived: { type: 'boolean' }, before: { type: 'string', description: 'Pass nextBefore from the previous page for older comments.' } }, required: ['id'],
  },
  kanban_create: {
    description: 'Create a kanban task in "todo". Use kanban_list to find available assignees and boards. Assigned tasks may run automatically. A child waits until every parent is done. Do not make a task that unblocks a blocked task its child: both would wait forever.',
    properties: { title: { type: 'string' }, body: { type: 'string' }, assignee: { type: 'string', description: 'Use "default" for the DSH default agent in this session’s workspace or an enabled managed agent ID from kanban_list. Omit for manual handling.' },
      workspaceId: { type: 'string', description: 'Execution workspace ID from kanban_list. Defaults to the current conversation workspace.' },
      notifyTarget: { type: ['string', 'null'], description: 'Use an exact notificationTargets ID from kanban_list for requested IM updates. Omit to inherit the board default, or pass null to disable. Never guess a recipient.' },
      freshSession: { type: 'boolean', description: 'Create a fresh session for every attempt. Cannot be combined with an explicit session or source task.' },
      executionSessionId: { type: 'string', description: 'Optional matching existing conversation ID, or current to reuse this conversation. By default the first run creates a session and subsequent attempts reuse it when available.' },
      executionSourceTaskId: { type: 'string', description: 'Reuse the conversation created or used by an earlier task on this board. Pass that task ID even before dispatch; automatically adds it as a parent. Use the same assignee and workspace. For a sequential chain, set this to the preceding task ID for each subsequent task. Mutually exclusive with executionSessionId and worktree.' },
      attachments: { type: 'array', maxItems: 4, items: { type: 'object', additionalProperties: false,
        properties: { name: { type: 'string' }, content: { type: 'string', description: 'Base64 data, up to 2 MiB per file.' } }, required: ['name', 'content'] } },
      reviewSourceId: { type: 'string', description: 'Copy review context from an archived review task.' },
      requireHumanReview: { type: 'boolean', description: 'Set true for final tasks requiring human approval. Blocks agent completion even if no reviewer is specified.' },
      reviewer: { type: 'string', description: 'Agent ID for independent review on submission.' }, worktree: { type: 'boolean' },
      parents: { type: 'array', items: { type: 'string' } } }, required: ['title'],
  },
  kanban_comment: {
    description: 'Append a comment to an unarchived kanban task. Comments cannot be edited.',
    properties: { id: { type: 'string' }, body: { type: 'string' } }, required: ['id', 'body'],
  },
  kanban_link: {
    description: 'Make child depend on parent. The child must be todo, ready or blocked, and the link must not form a cycle. A ready child with an unfinished parent returns to todo. Do not link a task that unblocks a blocked task as that task\'s child.',
    properties: { revision: { type: 'integer' }, parent: { type: 'string' }, child: { type: 'string' } }, required: ['parent', 'child'],
  },
  kanban_request_review: {
    description: 'Submit a candidate for human review. In ordinary chat supply revision for a non-running task. In a run use the current task ID.',
    properties: { id: { type: 'string' }, revision: { type: 'integer' }, summary: { type: 'string' } }, required: ['id', 'summary'],
  },
  kanban_complete: {
    description: 'Complete your current run or a manual ready kanban task assigned to you, with a summary that downstream tasks will read.',
    properties: { id: { type: 'string' }, summary: { type: 'string' },
      artifacts: { type: 'array', items: { type: 'string' }, description: 'Up to 12 relative output paths in the workspace or run worktree, 32 MiB total.' } },
    required: ['id', 'summary'],
  },
  kanban_block: {
    description: 'Block your current run or a manual todo or ready kanban task assigned to you and state what is needed to continue.',
    properties: { id: { type: 'string' }, reason: { type: 'string' } }, required: ['id', 'reason'],
  },
}

for (const [name, description] of Object.entries(descriptions)) {
  const { properties, required } = z.toJSONSchema(schemas[name])
  definitions[name] = { description, properties, required }
}

export const kanbanToolNames = Object.keys(definitions)
export const kanbanToolCatalog = kanbanToolNames.map(name => ({ name, description: definitions[name].description }))
const reads = new Set(['kanban_list', 'kanban_show', 'kanban_execution_sessions', 'kanban_download'])
// New tools must opt into a role. A run never inherits ordinary chat privileges.
const planning = new Set(['kanban_list', 'kanban_show', 'kanban_create', 'kanban_comment', 'kanban_link'])
const editing = new Set(['kanban_update', 'kanban_unlink', 'kanban_download'])
const controls = new Set(['kanban_stop', 'kanban_retry'])
const reporting = new Set(['kanban_show', 'kanban_comment', 'kanban_complete', 'kanban_block', 'kanban_request_review'])
const chatTools = new Set([...planning, ...editing, ...controls, 'kanban_request_review',
  'kanban_create_board', 'kanban_rename_board', 'kanban_archive_board', 'kanban_delete_board',
  'kanban_delete', 'kanban_transition', 'kanban_retry_cleanup', 'kanban_execution_sessions'])

/**
 * Locate the model step that issued a call from the durable Session log.
 *
 * @param {object} session - the calling Agent's Session.
 * @returns {{ turn: number, step: number } | undefined} the latest step start.
 */
export function stepOf(session) {
  const events = session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index--) {
    if (events[index].type === 'step/start') return events[index].data
  }
}

/**
 * Derive a storage-safe operation ID for one tool call. Provider call IDs
 * are not unique across turns, so the Session, tool, turn and step are included.
 *
 * @returns {string} hex SHA-256.
 */
export function toolOperationId(sessionId, name, turn, step, callId) {
  return createHash('sha256').update(JSON.stringify([sessionId, name, turn, step, callId])).digest('hex')
}

/**
 * Register the kanban tools.
 *
 * @param {object} toolCtx - Cordis context with `tools`.
 * @param {object} options - `{ board, agents, enabled }`.
 */
export function registerTools(toolCtx, { board, agents, enabled }) {
  function access(agent, id, verifyTurn = false) {
    if (!enabled() || !agent?.session) return
    const owner = agents.ownerOf(agent.session.id)
    if (agent.session.header?.origin === 'subagent' && !owner?.delegated) return
    if (!owner) {
      if (agents.ordinarySession(agent.session.id) !== agent.session) return
      const chat = { sessionId: agent.session.id, ordinary: true }
      if (board.runForSession(chat)) return
      return { owner: chat, allows: name => chatTools.has(name) }
    }
    if (!owner.ready) return
    const row = board.runForSession(owner)
    if (row?.reusedSession && verifyTurn) {
      const observed = observeRun(agent.session.snapshotEvents(), row)
      if (!observed.entered || observed.invalid || observed.activeTurn == null) return
    }
    const valid = board.validRun(row, owner)
    const active = valid && (!id || row.taskId === id)
    const enabledOwner = agents.get(owner.agentId)?.enabled
    if (owner.defaultAgent || !enabledOwner) {
      if (!active) return
      return { owner, allows: name => reporting.has(name) || (enabledOwner && controls.has(name)) }
    }
    return { owner, allows: name => {
      if (controls.has(name) || name === 'kanban_request_review') return active
      if (editing.has(name)) return !row || valid
      return planning.has(name) || reporting.has(name)
    } }
  }
  const render = (_args, value) => [{ type: 'text', text: value }]
  const tools = new Map()
  for (const [name, definition] of Object.entries(definitions)) {
    const schema = schemas[name].shape.boardId ? schemas[name] : schemas[name].extend({ boardId: boardKey.optional() })
    const boardDescription = schemas[name].shape.boardId ? 'Required board ID from kanban_list.'
      : 'Optional board ID from kanban_list. Runs stay on their assigned board.'
    tools.set(name, {
      name,
      description: definition.description,
      parameters: { type: 'object', properties: { ...definition.properties,
        boardId: { type: 'string', description: boardDescription } }, required: definition.required ?? [], additionalProperties: false },
      output: { schema: { type: 'string' }, render },
      async execute(args, exec) {
        try {
          const permission = access(exec.agent, args?.id, true)
          if (!permission?.allows(name)) throw new KanbanError('Kanban tools are unavailable in this Session.', 403)
          const { owner } = permission
          const parsed = schema.safeParse(args)
          if (!parsed.success) throw new KanbanError('Invalid arguments: ' + parsed.error.issues.map(issue => issue.path.join('.') + ' ' + issue.message).join('; '), 400)
          const input = parsed.data
          const actor = owner.ordinary ? { kind: 'session', sessionId: owner.sessionId }
            : { kind: 'agent', agentId: owner.agentId, sessionId: owner.sessionId }
          let operationId
          if (!reads.has(name)) {
            const position = stepOf(exec.agent.session)
            if (!position || !exec.callId) throw new KanbanError('Cannot identify this tool call.', 409)
            operationId = toolOperationId(owner.sessionId, name, position.turn, position.step, exec.callId)
          }
          return JSON.stringify(await call(name, input, actor, owner, operationId, exec.agent.session, exec.signal))
        } catch (error) {
          if (error instanceof KanbanError) return JSON.stringify({ error: error.message })
          throw error
        }
      },
    })
  }
  // DSH 0.3 resolves included definitions per viewing scope. Its register()
  // no longer accepts the 0.2 visibility predicate. Recheck at execution too.
  if (typeof toolCtx.tools.include === 'function') {
    toolCtx.effect(() => toolCtx.tools.include({
      get(name, scope) {
        if (tools.has(name) && access(scope)?.allows(name)) return tools.get(name)
      },
      getAll(scope) {
        const permission = access(scope)
        return permission ? Array.from(tools.values()).filter(tool => permission.allows(tool.name)) : []
      },
    }))
  } else {
    for (const [name, tool] of tools) {
      toolCtx.effect(() => toolCtx.tools.register(tool, { when: ({ agent }) => Boolean(access(agent)?.allows(name)) }))
    }
  }

  async function call(name, input, actor, owner, operationId, session, signal) {
    const run = owner.ordinary ? undefined : board.runForSession(owner)
    if (run && input.boardId && boardOf(run) !== input.boardId) throw new KanbanError('执行会话不可跨看板操作。', 403)
    const { boardId: scopeId, ...fields } = input
    const selected = board.scope(run ? boardOf(run) : scopeId)
    function resolveAssignee(value) {
      if (value === 'me') {
        if (!owner.agentId) throw new KanbanError('普通会话没有绑定负责人，请使用 default 或智能体 ID。', 400)
        return owner.agentId
      }
      if (value !== 'default' && !value?.startsWith('default:')) return value
      const current = agents.defaultForSession(owner.sessionId)
      if (!current || (value !== 'default' && value !== current)) {
        throw new KanbanError('默认 Agent 只能在当前工作区执行，请在目标工作区新建会话。', 400)
      }
      return current
    }
    switch (name) {
      case 'kanban_create_board': return selected.createBoard(operationId, fields, actor)
      case 'kanban_rename_board': return selected.renameBoard(operationId, fields, actor)
      case 'kanban_archive_board': return selected.archiveBoard(operationId, fields, actor)
      case 'kanban_delete_board':
      case 'kanban_delete': return selected.requestDeletion(fields, actor)
      case 'kanban_update': {
        const { assignee, ...patch } = fields
        if (assignee !== undefined) patch.assigneeId = resolveAssignee(assignee)
        if (patch.executionSessionId === 'current') patch.executionSessionId = owner.sessionId
        return selected.update(operationId, patch, actor)
      }
      case 'kanban_unlink': return selected.unlink(operationId, { parentId: input.parent, childId: input.child, revision: input.revision }, actor)
      case 'kanban_stop': return selected.stop(operationId, fields, actor)
      case 'kanban_retry':
        return input.runId ? selected.stop(operationId, { ...fields, retry: true }, actor)
          : selected.transition(operationId, { ...fields, to: 'ready', retry: true }, actor, session)
      case 'kanban_transition': return selected.transition(operationId, fields, actor, session)
      case 'kanban_retry_cleanup': return selected.retryCleanup(operationId, fields, actor)
      case 'kanban_execution_sessions': return { sessions: await selected.executionSessions(input.workspaceId, resolveAssignee(input.assignee), signal) }
      case 'kanban_download': {
        const { name, content } = await selected.download(input.id, input.fileId)
        const offset = input.offset ?? 0
        if (offset > content.length || offset % 4) throw new KanbanError('无效的文件偏移量。', 400)
        const end = offset + 8192
        return { name, content: content.slice(offset, end), nextOffset: end < content.length ? end : undefined }
      }
      case 'kanban_list': {
        const { tasks, agents: list, boards, boardId, autoDispatch, notificationTargets } = await selected.snapshot(actor)
        const assignee = resolveAssignee(input.assignee)
        const current = agents.defaultForSession(owner.sessionId)
        return {
          boardId, autoDispatch, notificationTargets, ...(!run && { boards }),
          tasks: tasks.filter(row => (input.status ? row.status === input.status : row.status !== 'archived') &&
            (!assignee || row.assigneeId === assignee))
            .map(row => ({ id: row.id, title: row.title, status: row.status, assigneeId: row.assigneeId, assigneeName: row.assigneeName, assigneeEnabled: row.assigneeEnabled, workspaceId: row.workspaceId, currentRunId: row.currentRunId, requireHumanReview: row.requireHumanReview, revision: row.revision })),
          workspaces: list.filter(row => row.defaultAgent).map(row => ({ id: row.workspaceId, name: row.name, path: row.workspace })),
          agents: list.filter(row => row.enabled && (!row.defaultAgent || row.id === current))
            .map(row => row.defaultAgent ? { id: 'default', name: row.name, defaultAgent: true } : { id: row.id, name: row.name }),
        }
      }
      case 'kanban_show': {
        const detail = await selected.detail(input.id, { archived: input.archived })
        const end = input.before ? detail.comments.findIndex(row => row.id === input.before) : detail.comments.length
        if (end < 0) throw new KanbanError('评论游标无效。', 400)
        const comments = detail.comments.slice(Math.max(0, end - 30), end)
        return { ...detail, comments, ...(end > 30 && { nextBefore: comments[0].id }), events: undefined, runs: detail.runs.slice(-3).map(({ prompt, ...run }) => run) }
      }
      case 'kanban_create':
        return selected.create(operationId, { title: input.title, body: input.body ?? '', assigneeId: resolveAssignee(input.assignee) ?? null,
          notifyTarget: input.notifyTarget, workspaceId: input.workspaceId, freshSession: input.freshSession, executionSessionId: input.executionSessionId === 'current' ? owner.sessionId : input.executionSessionId,
          executionSourceTaskId: input.executionSourceTaskId, parents: input.parents ?? [], reviewerId: input.reviewer,
          attachments: input.attachments, reviewSourceId: input.reviewSourceId, requireHumanReview: input.requireHumanReview, worktree: input.worktree }, actor)
      case 'kanban_comment':
        return selected.comment(operationId, { id: input.id, body: input.body }, actor)
      case 'kanban_link':
        return selected.link(operationId, { parentId: input.parent, childId: input.child, revision: input.revision }, actor)
      case 'kanban_request_review':
        return selected.transition(operationId, { ...fields, to: 'review' }, actor, session)
      case 'kanban_complete':
        return selected.transition(operationId, { id: input.id, to: 'done', summary: input.summary, artifacts: input.artifacts }, actor, session)
      case 'kanban_block':
        return selected.transition(operationId, { id: input.id, to: 'blocked', reason: input.reason }, actor, session)
      default:
        throw new KanbanError('Unknown kanban tool.', 400)
    }
  }
}
