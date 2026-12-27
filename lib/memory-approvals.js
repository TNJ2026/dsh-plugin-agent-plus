import { isDeepStrictEqual } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { originSchema } from './memory-records.js'
import { memoryParameters, memoryResult, prepareMemoryChange, usesWorkspace } from './memory-tool.js'

const managedScope = z.object({ agentId: z.uuid(), sessionId: z.string(), generation: z.number().int() })
const proposalSchema = z.strictObject({
  source: z.enum(['chat', 'review']),
  createdAt: z.number().int(),
  request: memoryParameters,
  before: z.string().optional(),
  previousVersion: z.string().optional(),
  origin: originSchema.optional(),
  workspace: z.string().min(1).optional(),
  reviewOperation: z.literal(true).optional(),
})
const storedProposal = z.union([proposalSchema, z.strictObject({ resolvedReview: z.literal(true) })])
export const reviewRetentionMs = 7 * 24 * 60 * 60 * 1000
export const reviewCleanupIntervalMs = 60 * 60 * 1000

export function reviewTargetVersion(plan) {
  const entry = plan.previous ?? plan.before
  return entry === undefined ? undefined : createHash('sha256').update(JSON.stringify(entry)).digest('hex')
}

export async function openMemoryApprovals(ctx, files, metrics, managedFiles) {
  const profile = createHash('sha256').update(ctx.profileContext.dir).digest('hex') + (managedFiles ? '_managed' : '')
  const domain = await ctx.storageDomain.open({
    name: 'dsh_personal_memory_approval_' + profile,
    version: 1,
    layout: 'per-record',
    tables: { proposals: { valueSchema: managedFiles ? proposalSchema.extend({ managedScope }) : storedProposal } },
  })
  const table = domain.table('proposals')
  let receiptDomain
  let receipts
  try {
    receiptDomain = await ctx.storageDomain.open({
      name: 'dsh_personal_memory_review_receipts_' + profile,
      version: 1,
      layout: 'per-record',
      tables: { operations: { valueSchema: z.object({ expiresAt: z.number().int(), handled: z.boolean() }) } },
    })
    receipts = receiptDomain.table('operations')
    const expiresAt = Date.now() + reviewRetentionMs + reviewCleanupIntervalMs
    for (const [id, proposal] of table.entries()) {
      if ('resolvedReview' in proposal) {
        await receipts.put(id, { handled: true, expiresAt })
        await table.delete(id)
      } else if (proposal.reviewOperation) {
        const { reviewOperation, ...plain } = proposal
        await receipts.put(id, { handled: false, expiresAt })
        await table.put(id, plain)
      }
    }
    await pruneExpired()
    await metrics?.prune()
  } catch (error) {
    await Promise.allSettled([domain.close(), receiptDomain?.close()])
    throw error
  }
  let tail = Promise.resolve()

  function serialize(task) {
    const work = tail.then(task)
    tail = work.catch(() => {})
    return work
  }

  async function pruneExpired() {
    const now = Date.now()
    for (const [id, receipt] of receipts.entries()) {
      if (receipt.expiresAt <= now) await receipts.delete(id)
    }
  }

  async function removeProposal(id) {
    const receipt = receipts.get(id)
    if (receipt && receipt.expiresAt > Date.now()) await receipts.put(id, { ...receipt, handled: true })
    await table.delete(id)
  }

  const cleanup = setInterval(() => {
    void serialize(async () => {
      await pruneExpired()
      await metrics?.prune()
    }).catch(error => ctx.logger.warn('清理过期的个人记忆入队记录失败：%s', String(error)))
  }, reviewCleanupIntervalMs)
  cleanup.unref()

  return {
    async close() {
      clearInterval(cleanup)
      await tail
      await Promise.all([domain.close(), receiptDomain.close()])
    },

    discardWorkspace(workspace, clearFiles) {
      return serialize(async () => {
        clearFiles()
        for (const [id, proposal] of [...table.entries()]) {
          if (proposal.workspace === workspace) await removeProposal(id)
        }
      })
    },

    list() {
      return Array.from(table.entries(), ([id, proposal]) => ({ id, ...proposal }))
        .sort((a, b) => a.createdAt - b.createdAt)
    },

    stage(change, source, signal, expectedRevision, origin, review, workspace, scope) {
      const { action, target, content, old_text, applies_when, on_demand } = change
      const needsWorkspace = usesWorkspace(change)
      if (!needsWorkspace) workspace = undefined
      const request = { action, target }
      if (action !== 'remove') request.content = content?.trim()
      if (action !== 'add') request.old_text = old_text?.trim()
      if (target === 'memory' && action !== 'remove') {
        if (applies_when) request.applies_when = applies_when
        if (workspace || on_demand !== undefined) request.on_demand = workspace ? true : on_demand
      }

      return serialize(async () => {
        signal?.throwIfAborted()
        if (review && review.expiresAt <= Date.now()) return { success: false, error: 'The review proposal expired before staging.' }
        const recordOutcome = status => review && metrics?.candidate(review.id, status)
        if (review && table.get(review.id)) {
          await recordOutcome('queued')
          return { success: true }
        }
        if (review && receipts.get(review.id)?.handled) return { success: true }
        if (needsWorkspace && !workspace) {
          await recordOutcome('blocked')
          return { success: false, error: 'Workspace memory requires a session opened in an available workspace.' }
        }
        const scopedFiles = managedFiles ? await managedFiles(scope) : files
        if (!scopedFiles) return { success: false, error: 'Memory proposals require an enabled managed agent.' }
        const targetFiles = workspace ? scopedFiles.workspaceMemory(workspace) : scopedFiles
        const plan = prepareMemoryChange(targetFiles, request)
        if (plan.result) {
          await recordOutcome(plan.result.success ? 'duplicate' : 'blocked')
          return plan.result
        }
        if (expectedRevision && plan.revision !== expectedRevision &&
            (!review || (action !== 'add' && review.previousVersion !== reviewTargetVersion(plan)))) {
          await recordOutcome('blocked')
          return { success: false, error: 'The source file changed during review.' }
        }
        const previousVersion = plan.previous && reviewTargetVersion(plan)

        const existing = Array.from(table.entries()).find(([, proposal]) =>
          proposal.managedScope?.agentId === scope?.agentId && proposal.managedScope?.generation === scope?.generation &&
          proposal.workspace === workspace && proposal.request.target === target && proposal.request.action === action &&
          proposal.request.content === request.content && proposal.before === plan.before &&
          proposal.previousVersion === previousVersion && proposal.request.applies_when === request.applies_when &&
          (action === 'add' ? Boolean(proposal.request.on_demand) === Boolean(request.on_demand) : proposal.request.on_demand === request.on_demand))
        const id = existing?.[0] ?? review?.id ?? randomUUID()
        if (existing) await recordOutcome('duplicate')
        if (review) await receipts.put(review.id, { handled: !!existing, expiresAt: review.expiresAt })
        if (!existing) {
          await table.put(id, {
            source, createdAt: Date.now(), request,
            ...(plan.before !== undefined && { before: plan.before }),
            ...(previousVersion && { previousVersion }),
            ...(origin && { origin }),
            ...(workspace && { workspace }),
            ...(scope && { managedScope: scope }),
          })
          await recordOutcome('queued')
        }
        return memoryResult(plan.value, plan.limit, {
          success: true, changed: false, pending: true, approvalId: id,
          message: 'Awaiting user approval in Personal Context.',
        })
      })
    },

    releaseReview(ids) {
      return serialize(async () => {
        for (const id of ids) if (receipts.get(id)) await receipts.delete(id)
      })
    },

    edit(id, { expected, content, appliesWhen }, signal) {
      return serialize(async () => {
        signal.throwIfAborted()
        const proposal = table.get(id)
        if (!proposal || 'resolvedReview' in proposal) return { status: 404, error: '这项提议已处理或已不存在。' }
        const { request, workspace } = proposal
        if (request.action === 'remove' || request.target !== 'memory') return { status: 400, error: '此提议无法编辑。' }
        if (!isDeepStrictEqual(request, expected)) return { status: 409, error: '提议已变化，请刷新后重试。' }
        const owner = managedFiles ? await managedFiles(proposal.managedScope) : files
        if (!owner) return { status: 409, error: '智能体已停用或记忆归属已变化。' }
        const store = workspace ? owner.workspaceMemory(workspace) : owner
        const updated = { ...request, content }
        if (appliesWhen) updated.applies_when = appliesWhen
        else delete updated.applies_when
        const plan = prepareMemoryChange(store, updated, { ...proposal, id })
        if (plan.result || plan.before !== proposal.before ||
            (proposal.previousVersion && (!plan.previous || reviewTargetVersion(plan) !== proposal.previousVersion))) {
          return { status: 409, error: '请检查内容是否重复、超长或原条目是否已变化。' }
        }
        signal.throwIfAborted()
        await table.put(id, { ...proposal, request: updated })
        return { outcome: 'edited' }
      })
    },

    resolve(id, decision, signal, expected) {
      return serialize(async () => {
        signal.throwIfAborted()
        const proposal = table.get(id)
        if (!proposal || 'resolvedReview' in proposal) return { status: 404, error: '这项提议已处理或已不存在。' }

        if (decision === 'reject') {
          await metrics?.decide(id, 'rejected')
          await removeProposal(id)
          return { outcome: 'rejected' }
        }

        const { request, before, workspace } = proposal
        if (!isDeepStrictEqual(request, expected)) return { status: 409, error: '提议已变化，请刷新后重新确认。' }
        const scopedFiles = managedFiles ? await managedFiles(proposal.managedScope) : files
        signal.throwIfAborted()
        if (!scopedFiles) return { status: 409, error: '智能体已停用或记忆归属已变化。这项提议可以拒绝。' }
        const targetFiles = workspace ? scopedFiles.workspaceMemory(workspace) : scopedFiles
        if (request.target === 'memory' && targetFiles.readMemory().records.some(record => record.approvalId === id)) {
          await metrics?.decide(id, 'approved')
          await removeProposal(id)
          return { outcome: 'already-applied' }
        }
        const plan = prepareMemoryChange(targetFiles, request, { ...proposal, id })
        const previousVersion = plan.previous && reviewTargetVersion(plan)
        if (plan.before !== before || (proposal.previousVersion && previousVersion !== proposal.previousVersion)) {
          return { status: 409, error: '原条目已变化。请核对文件，或拒绝这项提议后重新发起。' }
        }
        if (plan.result && !plan.result.success) {
          return { status: 409, error: '当前文件无法应用此变更。请检查条目或文件长度后重试。' }
        }
        const save = () => request.target === 'memory'
          ? targetFiles.saveMemory(plan.records, plan.revision)
          : scopedFiles.save(request.target, plan.text, plan.revision)
        if (!plan.result && !save()) {
          return { status: 409, error: '文件刚刚发生变化，请重试。' }
        }
        await metrics?.decide(id, 'approved')
        await removeProposal(id)
        return { outcome: plan.result ? 'already-applied' : 'approved' }
      })
    },
  }
}
