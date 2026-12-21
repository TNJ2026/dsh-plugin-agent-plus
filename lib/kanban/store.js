/**
 * Durable kanban storage with one serial queue and a recoverable
 * cross-table commit log.
 *
 * Every read and write runs on the queue, so readers never observe a
 * partially applied operation. A cross-table change first persists a
 * `pending` operation with the before/after digest of each record, then
 * applies the writes and finally marks the operation `committed`. Opening the
 * store replays pending operations: records already at their target digest
 * are skipped, records still at their expected prior digest are written, and
 * anything else marks the operation `conflict` and halts the board until a
 * person checks the data.
 */
import { createHash } from 'node:crypto'
import { notificationsFor } from './notifications.js'
import { domainSpec, tableNames } from './schema.js'

const operationRetention = 7 * 24 * 60 * 60 * 1000
const operationSweepInterval = 60 * 60 * 1000

export class KanbanError extends Error {
  /**
   * @param {string} message - user- and model-visible explanation.
   * @param {number} status - HTTP status for routes.
   * @param {object} [detail] - extra response fields such as the current record.
   */
  constructor(message, status = 409, detail) {
    super(message)
    this.status = status
    this.detail = detail
  }
}

/**
 * Serialize a value with sorted object keys.
 *
 * @param {unknown} value - JSON-compatible value.
 * @returns {string} canonical JSON.
 */
export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).filter(key => value[key] !== undefined).sort()
      .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
  }
  return JSON.stringify(value)
}

/**
 * @param {unknown} value - JSON-compatible value, or `undefined` for an absent record.
 * @returns {string | null} SHA-256 of the canonical form, or `null` when absent.
 */
export function digest(value) {
  return value === undefined ? null : createHash('sha256').update(canonical(value)).digest('hex')
}

/**
 * Open the kanban domain and replay unfinished operations.
 *
 * @param {object} ctx - Cordis context with `storageDomain`.
 * @param {{ now?: () => number }} [options] - clock override for tests.
 * @returns {Promise<object>} the store.
 */
export async function openStore(ctx, { now = Date.now } = {}) {
  const domain = await ctx.storageDomain.open(domainSpec)
  const tables = Object.fromEntries(tableNames.map(name => [name, domain.table(name)]))
  let tail = Promise.resolve()
  let halted
  let nextSweep = 0

  async function sweepOperations({ deleted = false, expire = true } = {}) {
    const cutoff = now() - operationRetention
    for (const [key, op] of tables.operations.entries()) {
      if (op.status !== 'committed') continue
      if (expire && op.at < cutoff) {
        await tables.operations.delete(key)
        continue
      }
      // Keep the original receipt for live tasks and a tombstone for deleted
      // tasks so an operation replay cannot recreate the task or its content.
      const taskId = op.result?.task?.id ?? op.result?.comment?.taskId
      if (deleted && taskId && !tables.tasks.get(taskId)) {
        await tables.operations.put(key, { ...op, result: { deleted: taskId } })
      }
    }
    if (expire) nextSweep = now() + operationSweepInterval
  }

  function queue(work) {
    const result = tail.then(async () => {
      if (halted) throw new KanbanError(halted, 503)
      if (now() >= nextSweep) await sweepOperations({ deleted: true })
      return work()
    })
    tail = result.catch(() => {})
    return result
  }

  async function apply(write) {
    const table = tables[write.table]
    if (write.value === undefined) await table.delete(write.key)
    else await table.put(write.key, write.value)
  }

  async function replay(op) {
    for (const write of op.writes ?? []) {
      const current = digest(tables[write.table].get(write.key))
      if (current === write.after) continue
      if (current !== write.before) {
        await tables.operations.put(op.id, { ...op, status: 'conflict' })
        halted = `看板数据在操作 ${op.id} 中途被修改，已暂停读写。请核对 ${write.table}/${write.key} 后再继续。`
        ctx.logger?.warn?.(halted)
        return
      }
      await apply(write)
    }
    const { writes, ...rest } = op
    await tables.operations.put(op.id, { ...rest, status: 'committed' })
  }

  /**
   * Persist one operation and apply its writes. Must run on the queue.
   *
   * @param {string} id - operation ID.
   * @param {string} inputDigest - digest of the request that produced it.
   * @param {Array<{table: string, key: string, value?: object}>} writes - target records; `value` absent deletes.
   * @param {unknown} result - value returned to the caller and on replays.
   * @returns {Promise<unknown>} `result`.
   */
  async function commit(id, inputDigest, writes, result) {
    const notices = notificationsFor(writes, tables.tasks)
    const planned = [...writes, ...notices].map(write => {
      const parsed = write.value === undefined ? undefined : domainSpec.tables[write.table].valueSchema.parse(write.value)
      return { table: write.table, key: write.key, ...(parsed !== undefined && { value: parsed }),
        before: digest(tables[write.table].get(write.key)), after: digest(parsed) }
    })
    const op = { id, digest: inputDigest, status: 'pending', writes: planned, result, at: now() }
    await tables.operations.put(id, op)
    try {
      for (const write of planned) await apply(write)
      const { writes: _applied, ...rest } = op
      await tables.operations.put(id, { ...rest, status: 'committed' })
      if (writes.some(write => write.table === 'tasks' && write.value === undefined)) {
        await sweepOperations({ deleted: true, expire: false })
      }
    } catch (error) {
      halted = '看板写入中断，已暂停读写。请重新加载插件以完成恢复。'
      throw error
    }
    for (const notice of notices) store.notify?.(notice.key)
    return result
  }

  for (const [, op] of tables.operations.entries()) {
    if (op.status === 'pending') await replay(op)
    else if (op.status === 'conflict') {
      halted = `看板操作 ${op.id} 等待人工核对，已暂停读写。`
      break
    }
    if (halted) break
  }

  await sweepOperations({ deleted: !halted })

  const store = {
    tables,
    queue,
    commit,
    now,
    /** @returns {string | undefined} the reason reads and writes are paused. */
    halted: () => halted,
    async close() {
      await tail
      await domain.close()
    },
  }
  return store
}
