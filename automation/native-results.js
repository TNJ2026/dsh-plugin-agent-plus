import { z } from 'zod'
import { observeDelegation, promptDigest } from '../lib/agent-delegation.js'
import { readDurableSessionEvents } from '../lib/session-observation.js'
import { scheduleImEnabled } from '../lib/feature-settings.js'

const receiptStatus = z.enum(['unknown', 'sent', 'failed', 'skipped', 'expired'])
const spec = {
  name: 'agent_plus_schedule_results', version: 1, layout: 'per-record',
  tables: { receipts: { valueSchema: z.union([receiptStatus, z.object({ status: receiptStatus, at: z.number().nonnegative() })]) } },
}
const day = 86400000
const lookback = 7 * day
// Keep deduplication receipts through the entire recovery window.
const retention = lookback

// Match the native 0.3 scheduler message against the immutable delivery history.
// A batch with multiple tasks must never be forwarded to one task's destination.
export function observeSchedule(events, id, run) {
  const { messageId, scheduledAt, prompt } = run
  if (!prompt || !messageId) return { status: 'ambiguous' }
  const origin = 'This is a scheduled message from the user'
  const single = ['[SCHEDULE REMINDER]', origin, 'schedule_id_json: ' + JSON.stringify(id),
    'occurrence_at: ' + scheduledAt, 'reminder_prompt_json: ' + JSON.stringify(prompt)].join('\n')
  const batch = ['[SCHEDULE REMINDER BATCH]', origin, 'reminders_json: ' + JSON.stringify([
    { schedule_id: id, occurrence_at: scheduledAt, reminder_prompt: prompt },
  ])].join('\n')
  const message = events.find(event => event.type === 'user/message' && event.data.id === messageId)?.data
  if (!message) return
  const text = message.content[0]?.text
  if (message.source?.kind !== 'schedule' || (text !== single && text !== batch)) return { status: 'ambiguous' }
  // DSH can inject a same-task creation/update notice before the reminder.
  const inputs = events.filter(({ type, data }) => {
    if (type !== 'user/message' || data.source?.kind !== 'schedule' || data.id === messageId ||
        data.content.length !== 1 || data.content[0].type !== 'text') return true
    const lines = data.content[0].text.split('\n')
    return !(lines.length === 6 && lines[0] === '[SCHEDULE CHANGE]' &&
      ['change: created', 'change: updated'].includes(lines[3]) &&
      lines[4] === 'schedule_id_json: ' + JSON.stringify(id) && lines[5].startsWith('schedule_title_json: '))
  })
  return observeDelegation(inputs, messageId, promptDigest(text), entry => entry.id)
}

export async function nativeResults(ctx, dir, publishers, state) {
  const lifetime = new AbortController()
  const domain = await ctx.storageDomain.open(spec)
  const receipts = domain.table('receipts')
  const key = (id, messageId) => 'schedule-' + promptDigest(JSON.stringify([id, messageId]))
  const remember = (op, status) => receipts.put(op, { status, at: Date.now() })
  state.publication = (id, messageId) => {
    const receipt = receipts.get(key(id, messageId))
    const recent = typeof receipt === 'string' ? receipt : receipt && Date.now() - receipt.at <= retention ? receipt.status : undefined
    const status = state.manager?.status(key(id, messageId)) ?? recent
    return status && { status }
  }
  // Legacy receipts have no time. Give them a full retention period from
  // migration, so enabling recovery cannot replay an already published run.
  async function pruneReceipts() {
    const now = Date.now()
    for (const [op, receipt] of receipts.entries()) {
      if (typeof receipt === 'string') await remember(op, receipt)
      else if (now - receipt.at > retention) await receipts.delete(op)
    }
  }
  const pending = new Map()
  let timer, running, dirty
  async function discover() {
    await pruneReceipts()
    for (const [id, publisher] of publishers) {
      const page = await ctx.schedule.history({ id, limit: 100 })
      for (const run of [...(page.records ?? [])].reverse()) {
        const op = key(id, run.messageId)
        if (!(Date.parse(run.deliveredAt) >= Math.max(Date.now() - lookback, Date.parse(publisher.from))) ||
            receipts.get(op) || pending.has(op)) continue
        pending.set(op, { id, run, publisher, attempts: 0, readFailures: 0 })
      }
    }
  }
  async function check(op, entry) {
    const { id, run, publisher } = entry
    const skip = async (status = 'skipped') => {
      await remember(op, status)
      pending.delete(op)
      if (status === 'expired') publisher.expire?.(op)
    }
    if (publishers.get(id) !== publisher ||
        ((!publisher.channel || publisher.channel === 'im') && !scheduleImEnabled(dir, Date.parse(run.deliveredAt)))) return skip()
    const expired = () => Date.now() - Date.parse(run.deliveredAt) > day
    let events
    try {
      events = await readDurableSessionEvents(ctx, run.targetSessionId, lifetime.signal)
    } catch {
      if (lifetime.signal.aborted) return
      if (expired()) return skip('expired')
      if (!(entry.readFailures++ % 30)) ctx.logger.warn('暂时无法读取自动化任务的会话记录，将继续确认投递状态。')
      return
    }
    entry.readFailures = 0
    const result = observeSchedule(events ?? [], id, run)
    if (!result || ['queued', 'running'].includes(result.status)) {
      if (expired()) return skip('expired')
      return
    }
    const failed = ['failed', 'interrupted'].includes(result.status)
    if (result.status !== 'completed' && !failed) return skip()
    if (failed ? !['always', 'failure'].includes(publisher.condition) : publisher.condition === 'failure') return skip()
    if (publishers.get(id) !== publisher) return skip()
    const body = failed ? '自动化任务 ' + id + ' 执行未完成。' : result.reply
    // Claim before calling IM. A crash or transport exception leaves an uncertain
    // receipt and must never cause automatic replay.
    await remember(op, 'unknown')
    pending.delete(op)
    if (lifetime.signal.aborted) return
    const status = publisher.deliver ? await publisher.deliver(body, op, lifetime.signal) : await publisher.send(body, op)
    await remember(op, status)
  }
  function wake(changed = false) {
    if (lifetime.signal.aborted) return
    dirty ||= changed
    if (running) return
    clearTimeout(timer)
    running = (async () => {
      if (dirty) {
        dirty = false
        await discover()
      }
      for (const [op, entry] of pending) {
        if (lifetime.signal.aborted) break
        try { await check(op, entry) }
        catch {
          if (++entry.attempts >= 5) pending.delete(op)
          ctx.logger.warn('无法确认自动化任务的 IM 投递状态。')
        }
      }
    })().catch(() => ctx.logger.warn('读取自动化投递记录失败。')).finally(() => {
      running = undefined
      if (!lifetime.signal.aborted && (dirty || pending.size)) {
        timer = setTimeout(() => wake(), dirty ? 0 : 2000)
        timer.unref()
      }
    })
    return running
  }
  const off = ctx.on('schedule/changed', () => { wake(true) })
  await wake(true)
  return async () => {
    lifetime.abort()
    off()
    clearTimeout(timer)
    await running
    delete state.publication
    await domain.close()
  }
}
