/**
 * Model tools for managed-agent Sessions. The caller's agent comes from the
 * Host-verified Session binding in Agent Plus; models never pass it.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { KanbanError } from './store.js'
import { statuses, text } from './schema.js'

const id = z.uuid()
const schemas = {
  kanban_list: z.strictObject({ status: z.enum(statuses).optional(), assignee: z.union([z.literal('me'), id]).optional() }),
  kanban_show: z.strictObject({ id }),
  kanban_create: z.strictObject({ title: text(200), body: z.string().max(20000).optional(), assignee: id.optional(),
    parents: z.array(id).max(20).optional() }),
  kanban_comment: z.strictObject({ id, body: text(20000) }),
  kanban_link: z.strictObject({ parent: id, child: id }),
  kanban_complete: z.strictObject({ id, summary: text(20000) }),
  kanban_block: z.strictObject({ id, reason: text(2000) }),
}

const definitions = {
  kanban_list: {
    description: 'List kanban tasks with their ID, title, status, assignee and revision. Archived tasks are listed only when status is "archived". Also returns the enabled agents you can assign.',
    properties: { status: { type: 'string', enum: statuses }, assignee: { type: 'string', description: '"me" or an agent ID.' } },
  },
  kanban_show: {
    description: 'Read one unarchived kanban task: revision, body, dependencies, comments and recent runs.',
    properties: { id: { type: 'string' } }, required: ['id'],
  },
  kanban_create: {
    description: 'Create a kanban task in "todo". The assignee must be an enabled agent ID from kanban_list. A child waits until every parent is done. Do not make a task that unblocks a blocked task its child: both would wait forever.',
    properties: { title: { type: 'string' }, body: { type: 'string' }, assignee: { type: 'string' },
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
  kanban_complete: {
    description: 'Complete a ready kanban task assigned to you, with a summary that downstream tasks will read.',
    properties: { id: { type: 'string' }, summary: { type: 'string' } }, required: ['id', 'summary'],
  },
  kanban_block: {
    description: 'Block a todo or ready kanban task assigned to you and state what is needed to continue.',
    properties: { id: { type: 'string' }, reason: { type: 'string' } }, required: ['id', 'reason'],
  },
}

const writes = new Set(['kanban_create', 'kanban_comment', 'kanban_link', 'kanban_complete', 'kanban_block'])
export const kanbanToolNames = Object.keys(definitions)
// Sessions that ever carried a kanban run may only report for that run (P1).
const manualOnly = new Set(['kanban_complete', 'kanban_block'])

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
  function caller(agent) {
    if (!enabled() || !agent?.session || agent.session.header?.origin === 'subagent') return undefined
    const owner = agents.ownerOf(agent.session.id)
    if (!owner?.ready || !agents.get(owner.agentId)?.enabled) return undefined
    return owner
  }
  const render = (_args, value) => [{ type: 'text', text: value }]
  for (const [name, definition] of Object.entries(definitions)) {
    toolCtx.effect(() => toolCtx.tools.register({
      name,
      description: definition.description,
      parameters: { type: 'object', properties: definition.properties, required: definition.required ?? [], additionalProperties: false },
      output: { schema: { type: 'string' }, render },
      async execute(args, exec) {
        try {
          const owner = caller(exec.agent)
          if (!owner) throw new KanbanError('Kanban tools are unavailable in this Session.', 403)
          const parsed = schemas[name].safeParse(args)
          if (!parsed.success) throw new KanbanError('Invalid arguments: ' + parsed.error.issues.map(issue => issue.path.join('.') + ' ' + issue.message).join('; '), 400)
          const input = parsed.data
          const actor = { kind: 'agent', agentId: owner.agentId, sessionId: owner.sessionId }
          if (manualOnly.has(name) && board.runForSession(owner)) {
            throw new KanbanError('This Session belongs to a kanban run and cannot complete or block tasks by hand.', 403)
          }
          let operationId
          if (writes.has(name)) {
            const position = stepOf(exec.agent.session)
            if (!position || !exec.callId) throw new KanbanError('Cannot identify this tool call.', 409)
            operationId = toolOperationId(owner.sessionId, name, position.turn, position.step, exec.callId)
          }
          return JSON.stringify(await call(name, input, actor, owner, operationId))
        } catch (error) {
          if (error instanceof KanbanError) return JSON.stringify({ error: error.message })
          throw error
        }
      },
    }, { when: ({ agent }) => Boolean(caller(agent)) }))
  }

  async function call(name, input, actor, owner, operationId) {
    switch (name) {
      case 'kanban_list': {
        const { tasks, agents: list } = await board.snapshot()
        const assignee = input.assignee === 'me' ? owner.agentId : input.assignee
        return {
          tasks: tasks.filter(row => (input.status ? row.status === input.status : row.status !== 'archived') &&
            (!assignee || row.assigneeId === assignee))
            .map(row => ({ id: row.id, title: row.title, status: row.status, assigneeId: row.assigneeId, assigneeName: row.assigneeName, revision: row.revision })),
          agents: list.filter(row => row.enabled).map(row => ({ id: row.id, name: row.name })),
        }
      }
      case 'kanban_show': {
        const detail = await board.detail(input.id)
        return { ...detail, comments: detail.comments.slice(-30), events: undefined, runs: detail.runs.slice(-3) }
      }
      case 'kanban_create':
        return board.create(operationId, { title: input.title, body: input.body ?? '', assigneeId: input.assignee ?? null, parents: input.parents ?? [] }, actor)
      case 'kanban_comment':
        return board.comment(operationId, { id: input.id, body: input.body }, actor)
      case 'kanban_link':
        return board.link(operationId, { parentId: input.parent, childId: input.child }, actor)
      case 'kanban_complete':
        return board.transition(operationId, { id: input.id, to: 'done', summary: input.summary }, actor)
      case 'kanban_block':
        return board.transition(operationId, { id: input.id, to: 'blocked', reason: input.reason }, actor)
      default:
        throw new KanbanError('Unknown kanban tool.', 400)
    }
  }
}
