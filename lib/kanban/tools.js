/**
 * Kanban tool access comes from the host Session and its durable bindings.
 * Ordinary chats can plan work but cannot act as an assignee.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { KanbanError } from './store.js'
import { observeRun } from './observe.js'
import { assigneeKey, boardKey, boardOf, statuses, text, workspaceKey, sessionKey } from './schema.js'

const id = z.uuid()
const assignee = z.union([z.literal('default'), assigneeKey])
const schemas = {
  kanban_list: z.strictObject({ status: z.enum(statuses).optional(), assignee: z.union([z.literal('me'), assignee]).optional() }),
  kanban_show: z.strictObject({ id, before: id.optional() }),
  kanban_create: z.strictObject({ title: text(200), body: z.string().max(20000).optional(), assignee: assignee.optional(),
    workspaceId: workspaceKey.optional(), executionSessionId: sessionKey.optional(), executionSourceTaskId: id.optional(), reviewer: id.optional(), worktree: z.boolean().optional(), parents: z.array(id).max(20).optional() }),
  kanban_comment: z.strictObject({ id, body: text(20000) }),
  kanban_link: z.strictObject({ parent: id, child: id }),
  kanban_request_review: z.strictObject({ id, summary: text(20000) }),
  kanban_complete: z.strictObject({ id, summary: text(20000), artifacts: z.array(text(1024)).max(12).optional() }),
  kanban_block: z.strictObject({ id, reason: text(2000) }),
}

const definitions = {
  kanban_list: {
    description: 'List kanban tasks with their ID, title, status, assignee and revision. Archived tasks are listed only when status is "archived". Also returns the enabled agents you can assign.',
    properties: { status: { type: 'string', enum: statuses }, assignee: { type: 'string', description: '"me" for a managed agent, "default" for this workspace, or an agent ID.' } },
  },
  kanban_show: {
    description: 'Read one unarchived kanban task: revision, body, dependencies, comments and recent runs.',
    properties: { id: { type: 'string' }, before: { type: 'string', description: 'Pass nextBefore from the previous page for older comments.' } }, required: ['id'],
  },
  kanban_create: {
    description: 'Create a kanban task in "todo". Use kanban_list to find available assignees and boards. Assigned tasks may run automatically. A child waits until every parent is done. Do not make a task that unblocks a blocked task its child: both would wait forever.',
    properties: { title: { type: 'string' }, body: { type: 'string' }, assignee: { type: 'string', description: 'Use "default" for the DSH default agent in this session’s workspace or an enabled managed agent ID from kanban_list. Omit for manual handling.' },
      workspaceId: { type: 'string', description: 'Execution workspace ID from kanban_list. Defaults to the current conversation workspace.' },
      executionSessionId: { type: 'string', description: 'Optional matching existing conversation ID, or current to reuse this conversation. Omit both session fields to create a new conversation.' },
      executionSourceTaskId: { type: 'string', description: 'Reuse the conversation created or used by an earlier task on this board. Pass that task ID even before dispatch; automatically adds it as a parent. Use the same assignee and workspace. For a sequential chain, set this to the preceding task ID for each subsequent task. Mutually exclusive with executionSessionId and worktree.' },
      reviewer: { type: 'string', description: 'Agent ID for independent review on submission.' }, worktree: { type: 'boolean' },
      parents: { type: 'array', items: { type: 'string' } } }, required: ['title'],
  },
  kanban_comment: {
    description: 'Append a comment to an unarchived kanban task. Comments cannot be edited.',
    properties: { id: { type: 'string' }, body: { type: 'string' } }, required: ['id', 'body'],
  },
  kanban_link: {
    description: 'Make child depend on parent. The child must be todo, ready or blocked, and the link must not form a cycle. A ready child with an unfinished parent returns to todo. Do not link a task that unblocks a blocked task as that task\'s child.',
    properties: { parent: { type: 'string' }, child: { type: 'string' } }, required: ['parent', 'child'],
  },
  kanban_request_review: {
    description: 'Submit a proposed completion summary for human review in the current kanban run.',
    properties: { id: { type: 'string' }, summary: { type: 'string' } }, required: ['id', 'summary'],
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

const writes = new Set(['kanban_request_review', 'kanban_create', 'kanban_comment', 'kanban_link', 'kanban_complete', 'kanban_block'])
export const kanbanToolNames = Object.keys(definitions)
const planningTools = new Set(['kanban_list', 'kanban_show', 'kanban_create', 'kanban_comment', 'kanban_link'])
// Default-agent runs have only the tools needed to report their own result.
const runTools = new Set(['kanban_show', 'kanban_comment', 'kanban_complete', 'kanban_block', 'kanban_request_review'])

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
      return { owner: chat, allows: name => planningTools.has(name) }
    }
    if (!owner.ready) return
    const row = board.runForSession(owner)
    if (row?.reusedSession && verifyTurn) {
      const observed = observeRun(agent.session.snapshotEvents(), row)
      if (!observed.entered || observed.invalid || observed.activeTurn == null) return
    }
    const active = board.validRun(row, owner) && (!id || row.taskId === id)
    if (owner.defaultAgent || !agents.get(owner.agentId)?.enabled) {
      if (!active) return
      return { owner, allows: name => runTools.has(name) }
    }
    return { owner, allows: name => name !== 'kanban_request_review' || active }
  }
  const render = (_args, value) => [{ type: 'text', text: value }]
  const tools = new Map()
  for (const [name, definition] of Object.entries(definitions)) {
    const schema = schemas[name].extend({ boardId: boardKey.optional() })
    tools.set(name, {
      name,
      description: definition.description,
      parameters: { type: 'object', properties: { ...definition.properties,
        boardId: { type: 'string', description: 'Optional board ID from kanban_list for manual sessions. Run sessions stay on their assigned board.' } }, required: definition.required ?? [], additionalProperties: false },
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
          if (writes.has(name)) {
            const position = stepOf(exec.agent.session)
            if (!position || !exec.callId) throw new KanbanError('Cannot identify this tool call.', 409)
            operationId = toolOperationId(owner.sessionId, name, position.turn, position.step, exec.callId)
          }
          return JSON.stringify(await call(name, input, actor, owner, operationId, exec.agent.session))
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

  async function call(name, input, actor, owner, operationId, session) {
    const run = owner.ordinary ? undefined : board.runForSession(owner)
    if (run && input.boardId && boardOf(run) !== input.boardId) throw new KanbanError('执行会话不可跨看板操作。', 403)
    const selected = board.scope(run ? boardOf(run) : input.boardId)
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
      case 'kanban_list': {
        const { tasks, agents: list, boards, boardId } = await selected.snapshot()
        const assignee = resolveAssignee(input.assignee)
        const current = agents.defaultForSession(owner.sessionId)
        return {
          boardId, ...(!run && { boards }),
          tasks: tasks.filter(row => (input.status ? row.status === input.status : row.status !== 'archived') &&
            (!assignee || row.assigneeId === assignee))
            .map(row => ({ id: row.id, title: row.title, status: row.status, assigneeId: row.assigneeId, assigneeName: row.assigneeName, assigneeEnabled: row.assigneeEnabled, workspaceId: row.workspaceId, revision: row.revision })),
          workspaces: list.filter(row => row.defaultAgent).map(row => ({ id: row.workspaceId, name: row.name, path: row.workspace })),
          agents: list.filter(row => row.enabled && (!row.defaultAgent || row.id === current))
            .map(row => row.defaultAgent ? { id: 'default', name: row.name, defaultAgent: true } : { id: row.id, name: row.name }),
        }
      }
      case 'kanban_show': {
        const detail = await selected.detail(input.id)
        const end = input.before ? detail.comments.findIndex(row => row.id === input.before) : detail.comments.length
        if (end < 0) throw new KanbanError('评论游标无效。', 400)
        const comments = detail.comments.slice(Math.max(0, end - 30), end)
        return { ...detail, comments, ...(end > 30 && { nextBefore: comments[0].id }), events: undefined, runs: detail.runs.slice(-3).map(({ prompt, ...run }) => run) }
      }
      case 'kanban_create':
        return selected.create(operationId, { title: input.title, body: input.body ?? '', assigneeId: resolveAssignee(input.assignee) ?? null,
          workspaceId: input.workspaceId, executionSessionId: input.executionSessionId === 'current' ? owner.sessionId : input.executionSessionId, executionSourceTaskId: input.executionSourceTaskId, parents: input.parents ?? [], reviewerId: input.reviewer, worktree: input.worktree }, actor)
      case 'kanban_comment':
        return selected.comment(operationId, { id: input.id, body: input.body }, actor)
      case 'kanban_link':
        return selected.link(operationId, { parentId: input.parent, childId: input.child }, actor)
      case 'kanban_request_review':
        return selected.transition(operationId, { id: input.id, to: 'review', summary: input.summary }, actor, session)
      case 'kanban_complete':
        return selected.transition(operationId, { id: input.id, to: 'done', summary: input.summary, artifacts: input.artifacts }, actor, session)
      case 'kanban_block':
        return selected.transition(operationId, { id: input.id, to: 'blocked', reason: input.reason }, actor, session)
      default:
        throw new KanbanError('Unknown kanban tool.', 400)
    }
  }
}
