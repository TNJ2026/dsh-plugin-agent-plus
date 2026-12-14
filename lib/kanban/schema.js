/** Record schemas for the kanban Storage Domain. */
import { z } from 'zod'

export const statuses = ['todo', 'ready', 'running', 'blocked', 'review', 'done', 'archived']
export const tableNames = ['tasks', 'links', 'comments', 'runs', 'events', 'operations']

const id = z.uuid()
const time = z.number().int().nonnegative()
export const text = (max) => z.string().trim().min(1).max(max)

export const actor = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('user') }),
  z.strictObject({ kind: z.literal('agent'), agentId: id, sessionId: z.string().min(1) }),
  z.strictObject({ kind: z.literal('system') }),
])

export const task = z.strictObject({
  id,
  title: text(200),
  body: z.string().max(20000),
  assigneeId: id.nullable(),
  status: z.enum(statuses),
  creator: actor,
  revision: z.number().int().positive(),
  createdAt: time,
  updatedAt: time,
  idempotencyKey: z.string().min(1).max(200).optional(),
  currentRunId: id.nullable(),
  pendingVerificationRunId: id.nullable(),
  failures: z.number().int().nonnegative(),
  lastFailure: z.string().max(2000).optional(),
  candidate: z.strictObject({ summary: text(20000), runId: id }).optional(),
  summary: z.string().max(20000).optional(),
})

export const link = z.strictObject({ parentId: id, childId: id, createdAt: time })

export const comment = z.strictObject({ id, taskId: id, author: actor, body: text(20000), createdAt: time })

// Automatic dispatch (P1) owns the run fields; P0 only reads run ownership.
export const run = z.looseObject({ id, taskId: id, agentId: id, sessionId: z.string().optional(), status: z.string() })

export const event = z.strictObject({
  taskId: id,
  revision: z.number().int().positive(),
  operationId: z.string(),
  actor,
  at: time,
  from: z.enum(statuses).optional(),
  to: z.enum(statuses).optional(),
  changes: z.array(z.string()),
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
    tasks: { valueSchema: task },
    links: { valueSchema: link },
    comments: { valueSchema: comment },
    runs: { valueSchema: run },
    events: { valueSchema: event },
    operations: { valueSchema: operation },
  },
}
