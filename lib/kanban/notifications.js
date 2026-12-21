import { boardOf } from './schema.js'
import { sendIm } from '../send-im.js'

const labels = { done: '已完成', blocked: '已阻塞', review: '待审阅' }

// Add one delivery per business transition to the same recoverable operation.
export function notificationsFor(writes, tasks) {
  const pending = []
  for (const { table, value: task } of writes) {
    if (table !== 'tasks' || !task?.notify || !labels[task.status] || tasks.get(task.id)?.status === task.status) continue
    const id = 'kanban-' + task.id + '-' + task.revision
    const body = '看板任务' + labels[task.status] + ' · ' + task.title + '\n' + task.id
    pending.push({ table: 'notifications', key: id, value: { id, taskId: task.id, boardId: boardOf(task),
      body, destination: task.notify, notificationAgentId: task.notificationAgentId, direct: task.directNotification, at: task.updatedAt, status: 'pending' } })
  }
  return pending
}

export function startNotifications(ctx, store, features, canDeliver) {
  const table = store.tables.notifications
  let closed = false
  const warn = error => ctx.logger?.warn?.('看板通知投递失败：%s', String(error))
  async function deliver(id, recover) {
    const row = await store.queue(async () => {
      const current = table.get(id)
      if (closed || !current) return
      // A crash during send leaves an ambiguous receipt. Never blindly replay it.
      if (recover && current.status === 'sending') {
        await table.put(id, { ...current, status: 'unknown' })
        return
      }
      if (current.status !== 'pending') return
      await table.put(id, { ...current, status: 'sending' })
      return current
    })
    if (!row || closed) return
    const status = features.enabled('scheduleIm') && features.enabled('kanban') && (row.direct ? features.enabled('kanbanDirectIm') : canDeliver(row))
      ? await sendIm(ctx.get('im'), row.destination, row.body, row.id) : 'failed'
    if (!closed) await store.queue(() => {
      if (table.get(id)?.status === 'sending') return table.put(id, { ...row, status })
    })
  }
  const notify = (id, recover = false) => { void deliver(id, recover).catch(warn) }
  store.notify = notify
  for (const [id, row] of table.entries()) {
    if (['pending', 'sending'].includes(row.status)) notify(id, true)
  }
  return () => { closed = true; store.notify = undefined }
}
