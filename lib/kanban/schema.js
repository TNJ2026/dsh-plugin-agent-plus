/** Record schemas for the kanban Storage Domain. */
import { z } from 'zod'

export const statuses = ['todo', 'ready', 'running', 'blocked', 'review', 'done', 'archived']
export const tableNames = ['boards', 'tasks', 'links', 'comments', 'runs', 'events', 'notifications', 'operations']

const id = z.uuid()
export const assigneeKey = z.union([id, z.string().regex(/^default:[a-zA-Z0-9_-]{1,128}$/)])
export const workspaceKey = z.string().min(1).max(256)
export const sessionKey = z.string().min(1).max(256)
export const boardKey = z.union([z.literal('default'), id])
export const boardOf = row => row?.boardId ?? 'default'
const boardId = boardKey.optional()
// Legacy records and interrupted transactions must remain readable.
const notificationId = z.string().regex(/^[a-f0-9]{64}$/)
const destination = z.string().trim().max(512).regex(/^[^|\r\n]+\|[^|\r\n]+$/)
const time = z.number().int().nonnegative()
export const text = (max) => z.string().trim().min(1).max(max)

export const upload = z.strictObject({ name: text(200).regex(/^[^/\\\r\n]+$/), content: z.base64().max(2_800_000) })

export const actor = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('user') }),
  z.strictObject({ kind: z.literal('session'), sessionId: z.string().min(1) }),
  z.strictObject({ kind: z.literal('agent'), agentId: assigneeKey, sessionId: z.string().min(1) }),
  z.strictObject({ kind: z.literal('system') }),
])

const file = z.object({ id, name: z.string(), size: time, sha256: z.string().regex(/^[a-f0-9]{64}$/) })
export const task = z.strictObject({
  id, boardId, workspaceId: workspaceKey.nullable().optional(), freshSession: z.boolean().optional(), executionSessionId: sessionKey.nullable().optional(), executionSourceTaskId: id.nullable().optional(),
  worktree: z.boolean().optional(),
  reviewerId: id.optional(),
  requireHumanReview: z.boolean().optional(),
  reviewOf: z.object({ taskId: id, runId: id }).optional(),
  reviewTaskId: id.optional(),
  reviewCanceled: z.boolean().optional(),
  reviewContext: z.strictObject({ title: text(200), body: z.string().max(20000), summary: text(20000) }).optional(),
  artifacts: z.array(file).optional(),
  attachments: z.array(file).optional(),
  notify: destination.optional(), notificationAgentId: assigneeKey.optional(), directNotification: z.boolean().optional(),
  title: text(200),
  body: z.string().max(20000),
  assigneeId: assigneeKey.nullable(),
  status: z.enum(statuses),
  creator: actor,
  revision: z.number().int().positive(),
  createdAt: time,
  updatedAt: time,
  idempotencyKey: z.string().min(1).max(200).optional(),
  currentRunId: id.nullable(),
  pendingVerificationRunId: id.nullable(),
  failures: z.number().int().nonnegative(),
  retryAt: time.optional(),
  lastFailure: z.string().max(2000).optional(),
  feedback: text(2000).optional(),
  candidate: z.strictObject({ summary: text(20000), runId: id }).optional(),
  summary: z.string().max(20000).optional(),
})

export const link = z.strictObject({ boardId, parentId: id, childId: id, createdAt: time })

export const comment = z.strictObject({ boardId, id, taskId: id, author: actor, body: text(20000), createdAt: time })

const estimate = z.object({
  model: z.object({ provider: z.string(), model: z.string() }).optional(),
  method: z.enum(['unchecked', 'utf8-bytes']),
  window: time.optional(), overhead: time.optional(), available: z.number().int().optional(),
  basis: z.enum(['assembly', 'reserve']).optional(), system: time.optional(), tools: time.optional(),
  context: time.optional(), reply: time.optional(),
  chars: time, tokens: time, error: z.string().optional(),
})

export const run = z.strictObject({
  boardId, workspaceId: workspaceKey.optional(), reusedSession: z.boolean().optional(), sessionStartSeq: time.optional(),
  cleanupConfirmed: z.boolean().optional(), useWorktree: z.boolean().optional(),
  worktree: z.object({ path: z.string(), branch: z.string(), repositoryRoot: z.string(), baseCommit: z.string() }).optional(),
  id, taskId: id, agentId: assigneeKey, title: text(200), sessionId: z.string().optional(),
  status: z.enum(['preparing', 'sending', 'queued', 'running', 'completed', 'incomplete',
    'interrupted', 'unknown', 'timed_out', 'canceled', 'failed']),
  claimedAt: time, deadline: time, requestId: z.string(), prompt: z.string(), inputDigest: z.string(),
  estimate, messageId: z.string().optional(), firstTurn: time.optional(),
  stop: z.object({ kind: z.enum(['user', 'timeout', 'cancel', 'budget', 'workspace', 'transient', 'unknown', 'restart']),
    reason: z.string(), deadline: time }).optional(),
  reservationId: z.string().optional(), reservationReleased: z.boolean().optional(),
  reconcileRetired: z.boolean().optional(), reservationMisses: z.number().int().nonnegative().optional(),
  sessionConfirmed: z.boolean().optional(), reconcileAttempts: z.number().int().nonnegative().optional(), reconcileAfter: time.optional(),
  archived: z.boolean().optional(), endedAt: time.optional(), endReason: z.string().optional(),
  reply: z.string().optional(),
  children: z.array(z.object({ id: z.string(), runId: z.string().optional(), start: time.optional(), end: time.optional(), notice: time.optional() })).optional(),
  activations: z.array(z.object({ runId: z.string(), id: z.string(), parentSessionId: z.string(),
    parentStart: time.optional(), parentEnd: time.optional(), childStart: time.optional(),
    start: time.optional(), end: time.optional() })).optional(),
})

export const event = z.strictObject({
  boardId,
  taskId: id,
  revision: z.number().int().positive(),
  operationId: z.string(),
  actor,
  at: time,
  from: z.enum(statuses).optional(),
  to: z.enum(statuses).optional(),
  changes: z.array(z.string()),
  candidate: text(20000).optional(),
  reason: z.string().max(2000).optional(),
  runId: id.optional(),
})

const write = z.strictObject({
  table: z.enum(tableNames.filter(name => name !== 'operations')),
  key: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  // Absent for a deletion.
  value: z.unknown().optional(),
  before: z.string().nullable(),
  after: z.string().nullable(),
})

export const operation = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  digest: z.string(),
  status: z.enum(['pending', 'committed', 'conflict']),
  writes: z.array(write).optional(),
  result: z.unknown(),
  at: time,
})

export const domainSpec = {
  name: 'dsh_plugin_kanban',
  version: 1,
  layout: 'per-record',
  tables: {
    boards: { valueSchema: z.strictObject({ id: boardKey, name: text(80), defaultNotify: notificationId.nullable().optional(), createdAt: time,
      revision: z.number().int().positive().optional(), archived: z.boolean().optional() }) },
    notifications: { valueSchema: z.strictObject({ id: z.string(), boardId: boardKey, taskId: id,
      destination, notificationAgentId: assigneeKey.optional(), direct: z.boolean().optional(), body: z.string(), status: z.enum(['pending', 'sending', 'sent', 'failed', 'unknown']), at: time }) },
    tasks: { valueSchema: task },
    links: { valueSchema: link },
    comments: { valueSchema: comment },
    runs: { valueSchema: run },
    events: { valueSchema: event },
    operations: { valueSchema: operation },
  },
}
