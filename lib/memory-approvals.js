import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { originSchema } from './memory-records.js'
import { memoryParameters, memoryResult, prepareMemoryChange } from './memory-tool.js'

const proposalSchema = z.strictObject({
  source: z.enum(['chat', 'review']),
  createdAt: z.number().int(),
  request: memoryParameters,
  before: z.string().optional(),
  previousVersion: z.string().optional(),
  origin: originSchema.optional(),
})

export async function openMemoryApprovals(ctx, files) {
  const profile = createHash('sha256').update(ctx.profileContext.dir).digest('hex')
  const domain = await ctx.storageDomain.open({
    name: 'dsh_personal_memory_approval_' + profile,
    version: 1,
    layout: 'per-record',
    tables: { proposals: { valueSchema: proposalSchema } },
  })
  const table = domain.table('proposals')
  let tail = Promise.resolve()

  function serialize(task) {
    const work = tail.then(task)
    tail = work.catch(() => {})
    return work
  }

  return {
    async close() {
      await tail
      await domain.close()
    },

    list() {
      return Array.from(table.entries(), ([id, proposal]) => ({ id, ...proposal }))
        .sort((a, b) => a.createdAt - b.createdAt)
    },

    stage({ action, target, content, old_text, applies_when, on_demand }, source, signal, expectedRevision, origin) {
      const request = { action, target }
      if (action !== 'remove') request.content = content?.trim()
      if (action !== 'add') request.old_text = old_text?.trim()
      if (target === 'memory' && action !== 'remove') {
        if (applies_when) request.applies_when = applies_when
        if (on_demand !== undefined) request.on_demand = on_demand
      }

      return serialize(async () => {
        signal?.throwIfAborted()
        const plan = prepareMemoryChange(files, request)
        if (plan.result) return plan.result
        if (expectedRevision && plan.revision !== expectedRevision) {
          return { success: false, error: 'The source file changed during review.' }
        }
        const previousVersion = plan.previous && createHash('sha256').update(JSON.stringify(plan.previous)).digest('hex')

        const existing = Array.from(table.entries()).find(([, proposal]) =>
          proposal.request.target === target && proposal.request.action === action &&
          proposal.request.content === request.content && proposal.before === plan.before &&
          proposal.previousVersion === previousVersion && proposal.request.applies_when === request.applies_when &&
          proposal.request.on_demand === request.on_demand)
        const id = existing?.[0] ?? randomUUID()
        if (!existing) {
          await table.put(id, {
            source, createdAt: Date.now(), request,
            ...(plan.before !== undefined && { before: plan.before }),
            ...(previousVersion && { previousVersion }),
            ...(origin && { origin }),
          })
        }
        return memoryResult(plan.value, plan.limit, {
          success: true, changed: false, pending: true, approvalId: id,
          message: 'Awaiting user approval in Personal Context.',
        })
      })
    },

    resolve(id, decision, signal) {
      return serialize(async () => {
        signal.throwIfAborted()
        const proposal = table.get(id)
        if (!proposal) return { status: 404, error: '这项提议已处理或已不存在。' }

        if (decision === 'reject') {
          await table.delete(id)
          return { outcome: 'rejected' }
        }

        const { request, before } = proposal
        if (request.target === 'memory' && files.readMemory().records.some(record => record.approvalId === id)) {
          await table.delete(id)
          return { outcome: 'already-applied' }
        }
        const plan = prepareMemoryChange(files, request, { ...proposal, id })
        const previousVersion = plan.previous && createHash('sha256').update(JSON.stringify(plan.previous)).digest('hex')
        if (plan.before !== before || (proposal.previousVersion && previousVersion !== proposal.previousVersion)) {
          return { status: 409, error: '原条目已变化。请核对文件，或拒绝这项提议后重新发起。' }
        }
        if (plan.result && !plan.result.success) {
          return { status: 409, error: '当前文件无法应用此变更。请检查条目或文件长度后重试。' }
        }
        const save = () => request.target === 'memory'
          ? files.saveMemory(plan.records, plan.revision)
          : files.save(request.target, plan.text, plan.revision)
        if (!plan.result && !save()) {
          return { status: 409, error: '文件刚刚发生变化，请重试。' }
        }
        await table.delete(id)
        return { outcome: plan.result ? 'already-applied' : 'approved' }
      })
    },
  }
}
