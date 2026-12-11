import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import { z } from 'zod'
import { originSchema } from './memory-records.js'
import {
  personalSkillRoot, projectSkillRoot, skillLimits, skillMarkdown, skillNamePattern, skillPath, writeSkill,
} from './skill-files.js'

export const skillFields = z.strictObject({
  name: z.string().regex(skillNamePattern).max(skillLimits.name),
  description: z.string().trim().min(1).max(skillLimits.description).refine(value => !/[\r\n]/.test(value)),
  body: z.string().trim().min(1).max(skillLimits.body),
})
const proposalSchema = z.strictObject({
  createdAt: z.number().int(),
  action: z.enum(['create', 'update']),
  skill: skillFields,
  reason: z.string().max(skillLimits.reason),
  origin: originSchema,
  // Project root of the originating workspace; absent when the Session had no local workspace.
  project: z.string().min(1).optional(),
  // Update only: the existing file and the revision the proposal was drafted against.
  target: z.strictObject({ path: z.string().min(1), revision: z.string(), before: z.string() }).optional(),
})
export const skillProposalId = z.string().regex(/^[a-f0-9]{64}$/)

/**
 * @param {string} sessionId - originating Session.
 * @param {number} seq - `turn/end` sequence of the reviewed turn.
 * @returns {string} deterministic proposal ID, so a re-run of the same turn cannot create a second proposal.
 */
export const skillProposalKey = (sessionId, seq) => createHash('sha256').update(sessionId + '\0' + seq).digest('hex')

/**
 * Open the profile's pending skill proposals. Every write to a skill file happens in `resolve()`
 * after an explicit user decision.
 * @param {object} ctx - plugin context with `storageDomain` and `profileContext`.
 * @param {object} metrics - skill review metrics from `openReviewMetrics(ctx, 'skill')`.
 * @param {string} personalDir - configured personal skill root, empty for the default.
 */
export async function openSkillProposals(ctx, metrics, personalDir) {
  const profile = createHash('sha256').update(ctx.profileContext.dir).digest('hex')
  const domain = await ctx.storageDomain.open({
    name: 'dsh_personal_skill_proposal_' + profile,
    version: 1,
    layout: 'per-record',
    tables: { proposals: { valueSchema: proposalSchema } },
  })
  const table = domain.table('proposals')
  const personalRoot = personalSkillRoot(personalDir)
  let tail = Promise.resolve()
  const serialize = (task) => {
    const work = tail.then(task)
    tail = work.catch(() => {})
    return work
  }

  return {
    personalRoot,
    async close() {
      await tail
      await domain.close()
    },

    has: (id) => table.get(id) !== undefined,

    list() {
      return Array.from(table.entries(), ([id, proposal]) => ({
        id, ...proposal,
        paths: proposal.target ? { update: proposal.target.path } : {
          ...(proposal.project && { project: skillPath(projectSkillRoot(proposal.project), proposal.skill.name) }),
          personal: skillPath(personalRoot, proposal.skill.name),
        },
      })).sort((a, b) => a.createdAt - b.createdAt)
    },

    /**
     * Queue one reviewed proposal unless an equivalent one is pending.
     * @returns {Promise<'queued' | 'duplicate'>} the recorded candidate outcome.
     */
    stage(id, proposal) {
      return serialize(async () => {
        if (table.get(id) || metrics.hasCandidate(id)) return 'duplicate'
        if (Array.from(table.entries()).some(([, existing]) => existing.skill.name === proposal.skill.name)) {
          await metrics.candidate(id, 'duplicate')
          return 'duplicate'
        }
        await table.put(id, { ...proposal, createdAt: Date.now() })
        await metrics.candidate(id, 'queued')
        return 'queued'
      })
    },

    /**
     * Apply or discard a proposal.
     * @param {string} id - proposal ID.
     * @param {'approve' | 'reject'} decision - user decision.
     * @param {'project' | 'personal' | undefined} scope - destination of a new skill; ignored for updates.
     * @param {AbortSignal} signal - request signal.
     * @returns {Promise<{ outcome: string, path?: string } | { status: number, error: string }>}
     */
    resolve(id, decision, scope, signal) {
      return serialize(async () => {
        signal?.throwIfAborted()
        const proposal = table.get(id)
        if (!proposal) return { status: 404, error: '这项技能提议已处理或已不存在。' }
        if (decision === 'reject') {
          await metrics.decide(id, 'rejected')
          await table.delete(id)
          return { outcome: 'rejected' }
        }
        const text = skillMarkdown(proposal.skill)
        let root, path, revision
        if (proposal.target) {
          ;({ path, revision } = proposal.target)
          root = dirname(path)
        } else if (scope === 'personal') {
          root = personalRoot
        } else if (scope === 'project' && proposal.project) {
          root = projectSkillRoot(proposal.project)
        } else {
          return { status: 400, error: '请选择保存到项目或个人技能目录。' }
        }
        path ??= skillPath(root, proposal.skill.name)
        if (!writeSkill(root, path, text, revision ?? null)) {
          return proposal.target
            ? { status: 409, error: '技能文件已变化。请拒绝这项提议，或核对文件后等待新的提议。' }
            : { status: 409, error: '该位置已有同名技能。请拒绝这项提议，或改用另一个保存位置。' }
        }
        await metrics.decide(id, 'approved')
        await table.delete(id)
        return { outcome: 'approved', path }
      })
    },
  }
}
