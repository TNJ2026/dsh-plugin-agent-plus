/** Authenticated HTTP route for the board page. */
import { z } from 'zod'
import { assigneeKey, workspaceKey, sessionKey, boardKey, destination, notificationId, statuses, text, upload } from './schema.js'
import { KanbanError } from './store.js'

export const boardPath = '/api/dsh-personal-context/kanban'

const id = z.uuid()
const operationId = z.uuid()
const revision = z.number().int().positive()
const change = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('snapshot') }),
  z.strictObject({ action: z.literal('executionSessions'), workspaceId: workspaceKey, assigneeId: assigneeKey }),
  z.strictObject({ action: z.literal('createBoard'), operationId, name: text(80) }),
  z.strictObject({ action: z.literal('setBoardNotification'), operationId, revision, defaultNotify: notificationId.nullable() }),
  z.strictObject({ action: z.literal('renameBoard'), operationId, revision, name: text(80) }),
  z.strictObject({ action: z.literal('archiveBoard'), operationId, revision, archived: z.boolean() }),
  z.strictObject({ action: z.literal('deleteBoard'), operationId, revision, confirmName: text(80), deleteToken: z.string().length(64) }),
  z.strictObject({ action: z.literal('download'), id, fileId: id }),
  z.strictObject({ action: z.literal('stop'), operationId, id, runId: id, revision: revision.optional() }),
  z.strictObject({ action: z.literal('retryCleanup'), operationId, id, runId: id }),
  z.strictObject({ action: z.literal('verify'), operationId, id, revision, runId: id }),
  z.strictObject({ action: z.literal('detail'), id, archived: z.boolean().optional() }),
  z.strictObject({ action: z.literal('create'), operationId, reviewSourceId: id.optional(), title: text(200), body: z.string().max(20000).optional(),
    worktree: z.boolean().optional(), requireHumanReview: z.boolean().optional(), reviewerId: id.optional(), notify: destination.optional(), notifyTarget: notificationId.nullable().optional(),
    attachments: z.array(upload).max(4).optional(), freshSession: z.boolean().optional(), executionSessionId: sessionKey.nullable().optional(), executionSourceTaskId: id.nullable().optional(), workspaceId: workspaceKey.nullable().optional(), assigneeId: assigneeKey.nullable().optional(), parents: z.array(id).max(50).optional() }),
  z.strictObject({ action: z.literal('delete'), operationId, id, revision }),
  z.strictObject({ action: z.literal('update'), operationId, id, revision, title: text(200).optional(),
    body: z.string().max(20000).optional(), workspaceId: workspaceKey.nullable().optional(), assigneeId: assigneeKey.nullable().optional(),
    freshSession: z.boolean().optional(), executionSessionId: sessionKey.nullable().optional(), executionSourceTaskId: id.nullable().optional(), worktree: z.boolean().optional() }),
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
  async function snapshot(boardId) {
    if (!enabled()) return json({ enabled: false })
    const halted = store.halted()
    if (halted) return json({ enabled: true, halted })
    return json({ enabled: true, ...await board.scope(boardId).snapshot() })
  }
  web.connection.fetch.register({
    path: boardPath, methods: ['GET', 'POST'], requestBody: 'buffered',
    async fetch(request) {
      try {
        if (request.method === 'GET') return await snapshot('default')
        if (request.headers.get('content-type') !== 'application/json') return json({ error: '请求格式无效。' }, 415)
        const { boardId = 'default', ...payload } = await request.json().catch(() => null) ?? {}
        if (!boardKey.safeParse(boardId).success) return json({ error: '看板 ID 无效。' }, 400)
        const parsed = change.safeParse(payload)
        if (!parsed.success) return json({ error: '请检查标题、正文和所选任务后重试。' }, 400)
        const { action, operationId: op, ...input } = parsed.data
        request.signal.throwIfAborted()
        if (action === 'snapshot') return await snapshot(boardId)
        if (!enabled()) return json({ error: '看板未启用。' }, 404)
        const selected = board.scope(boardId)
        if (action === 'executionSessions') return json(await selected.executionSessions(input.workspaceId, input.assigneeId, request.signal))
        if (action === 'download') return json(await selected.download(input.id, input.fileId))
        if (action === 'detail') return json(await selected.detail(input.id, { archived: input.archived }))
        return json(await selected[action](op, input, user))
      } catch (error) {
        if (error instanceof KanbanError) return json({ error: error.message, ...error.detail }, error.status)
        if (!request.signal.aborted) web.logger?.warn?.('看板操作失败：%s', String(error))
        return json({ error: '看板操作未完成，请重试。' }, 500)
      }
    },
  })
}
