/** Authenticated HTTP route for the board page. */
import { z } from 'zod'
import { statuses, text } from './schema.js'
import { KanbanError } from './store.js'

export const boardPath = '/api/dsh-personal-context/kanban'

const id = z.uuid()
const operationId = z.uuid()
const revision = z.number().int().positive()
const change = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('detail'), id, archived: z.boolean().optional() }),
  z.strictObject({ action: z.literal('create'), operationId, title: text(200), body: z.string().max(20000).optional(),
    assigneeId: id.nullable().optional(), parents: z.array(id).max(50).optional() }),
  z.strictObject({ action: z.literal('update'), operationId, id, revision, title: text(200).optional(),
    body: z.string().max(20000).optional(), assigneeId: id.nullable().optional() }),
  z.strictObject({ action: z.literal('comment'), operationId, id, body: text(20000) }),
  z.strictObject({ action: z.enum(['link', 'unlink']), operationId, parentId: id, childId: id, revision }),
  z.strictObject({ action: z.literal('transition'), operationId, id, revision, to: z.enum(statuses),
    summary: text(20000).optional(), reason: text(2000).optional(), runId: id.optional() }),
])

const json = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
const user = { kind: 'user' }

/**
 * Register the board route.
 *
 * @param {object} web - Cordis context with `connection`.
 * @param {object} options - `{ board, enabled, store }`.
 */
export function registerRoute(web, { board, enabled, store }) {
  web.connection.fetch.register({
    path: boardPath, methods: ['GET', 'POST'], requestBody: 'buffered',
    async fetch(request) {
      try {
        if (request.method === 'GET') {
          if (!enabled()) return json({ enabled: false })
          if (store.halted()) return json({ enabled: true, halted: store.halted() })
          return json({ enabled: true, ...await board.snapshot() })
        }
        if (request.headers.get('content-type') !== 'application/json') return json({ error: '请求格式无效。' }, 415)
        const parsed = change.safeParse(await request.json().catch(() => null))
        if (!parsed.success) return json({ error: '请检查标题、正文和所选任务后重试。' }, 400)
        const { action, operationId: op, ...input } = parsed.data
        request.signal.throwIfAborted()
        if (!enabled()) return json({ error: '看板未启用。' }, 404)
        if (action === 'detail') return json(await board.detail(input.id, { archived: input.archived }))
        return json(await board[action](op, input, user))
      } catch (error) {
        if (error instanceof KanbanError) return json({ error: error.message, ...error.detail }, error.status)
        if (!request.signal.aborted) web.logger?.warn?.('看板操作失败：%s', String(error))
        return json({ error: '看板操作未完成，请重试。' }, 500)
      }
    },
  })
}
