import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import { z } from 'zod'
import { openMemoryApprovals } from './memory-approvals.js'
import { openReviewMetrics } from './review-metrics.js'
import { installMemoryReview, reviewDefaults } from './memory-review.js'
import { SkillWriteError } from './skill-files.js'
import { openSkillProposals, skillProposalId } from './skill-proposals.js'
import { installSkillReview, skillReviewDefaults } from './skill-review.js'
import { memoryLimits, registerMemorySearch, registerMemoryTool } from './memory-tool.js'
import { contextFields, openTextFiles, ReservedMemoryMarkerError } from './text-files.js'
import { hostSupportsToolSearch, installToolSearch, openToolSearchSettings, toolSearchDefaults } from './tool-search.js'

export const inject = ['systemPrompt', 'storageDomain', 'profileContext']

export const Config = Schema.object({
  memory: Schema.string().default('').volatile(),
  soul: Schema.string().default('').volatile(),
  user: Schema.string().default('').volatile(),
  reviewDailyRequestLimit: Schema.natural().min(1).max(100).default(reviewDefaults.dailyRequestLimit),
  reviewCorrectionTrigger: Schema.boolean().default(reviewDefaults.correctionTrigger),
  reviewEnabled: Schema.boolean().default(reviewDefaults.enabled),
  reviewBatchTurns: Schema.natural().min(1).max(30).default(reviewDefaults.batchTurns),
  reviewMaxInputBytes: Schema.natural().min(4096).max(262144).default(reviewDefaults.maxInputBytes),
  reviewMaxOutputTokens: Schema.natural().min(256).max(4096).default(reviewDefaults.maxOutputTokens),
  skillReviewEnabled: Schema.boolean().default(skillReviewDefaults.enabled),
  skillReviewMinToolCalls: Schema.natural().min(1).max(100).default(skillReviewDefaults.minToolCalls),
  skillReviewDailyRequestLimit: Schema.natural().min(1).max(100).default(skillReviewDefaults.dailyRequestLimit),
  skillReviewMaxInputBytes: Schema.natural().min(4096).max(262144).default(skillReviewDefaults.maxInputBytes),
  skillReviewMaxOutputTokens: Schema.natural().min(512).max(8192).default(skillReviewDefaults.maxOutputTokens),
  personalSkillDir: Schema.string().default(''),
  toolSearchEnabled: Schema.boolean().default(toolSearchDefaults.enabled),
  toolSearchTools: Schema.array(Schema.string().pattern(/^[\w.:*-]+$/).min(1)).min(1).default(toolSearchDefaults.tools),
  toolSearchDisclosure: Schema.union(['summary', 'name', 'none']).default(toolSearchDefaults.disclosure),
  toolSearchMaxResults: Schema.natural().min(1).max(20).default(toolSearchDefaults.maxResults),
  toolSearchSummaryMaxLength: Schema.natural().min(20).max(500).default(toolSearchDefaults.summaryMaxLength),
})

const SECTION_START = '<!-- dsh-personal-context:start -->'
const SECTION_END = '<!-- dsh-personal-context:end -->'
const PERSONAL_CHAT_PRESET = 'dsh-personal-chat'
const SESSION_PATH = '/api/dsh-personal-context/session'
const APPROVALS_PATH = '/api/dsh-personal-context/approvals'
const FILES_PATH = '/api/dsh-personal-context/files'
const SKILLS_PATH = '/api/dsh-personal-context/skills'
const TOOL_SEARCH_PATH = '/api/dsh-personal-context/tool-search'

const savedSettings = z.object({
  enabled: z.boolean(),
  memory: z.string(),
  soul: z.string(),
  user: z.string(),
})
const snapshotSpec = {
  name: 'dsh_personal_context',
  version: 1,
  layout: 'per-record',
  tables: {
    snapshots: { valueSchema: z.union([savedSettings, z.object({ legacyText: z.string() })]) },
  },
}
const sessionInput = z.object({ sessionId: z.string().min(1).max(256) })
const fileInput = z.strictObject({
  field: z.enum(contextFields),
  value: z.string(),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
})
const approvalInput = z.strictObject({
  id: z.uuid(),
  decision: z.enum(['approve', 'reject']),
})
const skillDecisionInput = z.strictObject({
  id: skillProposalId,
  decision: z.enum(['approve', 'reject']),
  scope: z.enum(['project', 'personal']).optional(),
})
const toolSearchInput = z.strictObject({ enabled: z.boolean() })
const json = (value, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })

function promptSection(snapshot) {
  if ('legacyText' in snapshot) return snapshot.legacyText
  if (!snapshot.enabled) return ''
  const sections = [['Soul', snapshot.soul], ['User', snapshot.user], ['Memory', snapshot.memory]]
    .map(([label, value]) => [label, value.trim()])
    .filter(([, value]) => value.length > 0)
    .map(([label, value]) => '## ' + label + '\n\n' + value)
  return sections.length ? [SECTION_START, ...sections, SECTION_END].join('\n\n') : ''
}

function existingSections(session) {
  return session.deriveMessages()
    .filter((message) => message.role === 'system')
    .map((message) => message.content.filter((part) => part.type === 'text').map((part) => part.text).join(''))
    .filter(Boolean)
    .map((text) => {
      const start = text.indexOf(SECTION_START)
      if (start === -1) return ''
      const end = text.lastIndexOf(SECTION_END)
      return end >= start ? text.slice(start, end + SECTION_END.length) : text.slice(start)
    })
}

function legacySnapshot(session) {
  if (!session.requestHeader()) return undefined
  return { legacyText: existingSections(session).at(-1) ?? '' }
}

function injection(snapshot) {
  if (promptSection(snapshot)) return 'on'
  return snapshot.enabled ? 'empty' : 'off'
}

const learnFile = new URL('../skills/learn/SKILL.md', import.meta.url)
const learnSource = readFileSync(learnFile, 'utf8')
const learnFrontmatterEnd = learnSource.indexOf('\n---\n', 4)
const learnDescription = /^description: (.+)$/m.exec(learnSource.slice(0, learnFrontmatterEnd))?.[1]
if (learnFrontmatterEnd === -1 || !learnDescription) throw new Error('Invalid bundled /learn skill.')

export async function apply(ctx, config) {
  ctx.inject(['skills'], (child) => {
    child.effect(() => child.skills.register({
      name: 'learn',
      description: learnDescription,
      content: learnSource.slice(learnFrontmatterEnd + 5).trim(),
      source: 'runtime',
      path: fileURLToPath(learnFile),
      resourceBase: { kind: 'directory', path: fileURLToPath(new URL('.', learnFile)) },
      invocation: { modelInvocable: false, userInvocable: true },
    }))
  })
  const files = openTextFiles(ctx.profileContext.dir, config)
  const isPersonalChat = (session) => ctx.get('agentPresets')?.presetForSession(session) === PERSONAL_CHAT_PRESET

  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
  await ctx.effect(async function* () {
    const reviewSettings = {
      dailyRequestLimit: config.reviewDailyRequestLimit ?? reviewDefaults.dailyRequestLimit,
      correctionTrigger: config.reviewCorrectionTrigger ?? reviewDefaults.correctionTrigger,
      enabled: config.reviewEnabled ?? reviewDefaults.enabled,
      batchTurns: config.reviewBatchTurns ?? reviewDefaults.batchTurns,
      maxInputBytes: config.reviewMaxInputBytes ?? reviewDefaults.maxInputBytes,
      maxOutputTokens: config.reviewMaxOutputTokens ?? reviewDefaults.maxOutputTokens,
    }
    const metrics = await openReviewMetrics(ctx)
    yield () => metrics.close()
    const approvals = await openMemoryApprovals(ctx, files, metrics)
    yield () => approvals.close()
    ctx.inject(['tools'], (child) => {
      registerMemoryTool(child, approvals, isPersonalChat)
      registerMemorySearch(child, files, isPersonalChat)
    })
    installMemoryReview(ctx, files, isPersonalChat, approvals, reviewSettings, metrics)

    const skillSettings = {
      enabled: config.skillReviewEnabled ?? skillReviewDefaults.enabled,
      minToolCalls: config.skillReviewMinToolCalls ?? skillReviewDefaults.minToolCalls,
      dailyRequestLimit: config.skillReviewDailyRequestLimit ?? skillReviewDefaults.dailyRequestLimit,
      maxInputBytes: config.skillReviewMaxInputBytes ?? skillReviewDefaults.maxInputBytes,
      maxOutputTokens: config.skillReviewMaxOutputTokens ?? skillReviewDefaults.maxOutputTokens,
    }
    const skillMetrics = await openReviewMetrics(ctx, 'skill')
    yield () => skillMetrics.close()
    const skillProposals = await openSkillProposals(ctx, skillMetrics, config.personalSkillDir ?? '')
    yield () => skillProposals.close()
    installSkillReview(ctx, isPersonalChat, skillProposals, skillMetrics, skillSettings)
    const skillSummary = () => skillMetrics.summary(skillSettings.enabled, skillSettings.dailyRequestLimit)

    const toolSearchOptions = {
      tools: config.toolSearchTools ?? toolSearchDefaults.tools,
      disclosure: config.toolSearchDisclosure ?? toolSearchDefaults.disclosure,
      maxResults: config.toolSearchMaxResults ?? toolSearchDefaults.maxResults,
      summaryMaxLength: config.toolSearchSummaryMaxLength ?? toolSearchDefaults.summaryMaxLength,
    }
    if (toolSearchOptions.tools.includes('tool_search')) throw new Error('dsh-personal-context: toolSearchTools cannot name tool_search.')
    const toolSearch = await openToolSearchSettings(ctx, config.toolSearchEnabled ?? toolSearchDefaults.enabled)
    yield () => toolSearch.close()
    installToolSearch(ctx, isPersonalChat, toolSearch, toolSearchOptions)
    const toolSearchState = () => ({ enabled: toolSearch.enabled(), tools: toolSearchOptions.tools, supported: hostSupportsToolSearch(ctx.get('tools')) })

    const domain = await ctx.storageDomain.open(snapshotSpec)
    yield () => domain.close()
    const snapshots = domain.table('snapshots')
    const assembled = new WeakMap()

    function currentSnapshot() {
      const values = files.read()
      const memory = Array.from(values.memory).slice(0, memoryLimits.memory).join('')
      return { ...values, enabled: true, memory }
    }

    ctx.systemPrompt.section({
      name: 'personal-context',
      order: 11000,
      interpolate: false,
      text: ({ agent, signal, modelSelection }) => {
        if (!agent) return ''
        const { session } = agent
        const snapshot = isPersonalChat(session)
          ? snapshots.get(session.id) ?? legacySnapshot(session) ?? currentSnapshot()
          : null
        // Assembly precedes pre-step. Both must use the same snapshot even if
        // the saved Markdown changes in between.
        if (signal && modelSelection) assembled.set(signal, snapshot)
        return snapshot === null ? '' : promptSection(snapshot)
      },
    })

    ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
      const snapshot = assembled.get(signal)
      assembled.delete(signal)
      const decision = await next()
      if (decision.kind !== 'enter' || snapshot === undefined) return decision

      signal.throwIfAborted()
      const { session } = agent
      if (snapshot !== null && !snapshots.get(session.id)) await snapshots.put(session.id, snapshot)
      if (decision.startsRequestSeries) return decision

      // An older non-personal session may still have the old prompt in its
      // history. A new request series replaces that obsolete system message.
      const desired = snapshot === null ? '' : promptSection(snapshot)
      const previous = existingSections(session)
      if (!previous.length) return decision
      const changed = previous.at(-1) !== desired || previous.some((text) => text && text !== desired)
      return changed ? { ...decision, startsRequestSeries: true } : decision
    })

    ctx.inject(['connection'], (web) => {
      web.connection.fetch.register({
        path: APPROVALS_PATH,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        async fetch(request) {
          try {
            if (request.method === 'GET') return json({ items: approvals.list(), review: metrics.summary(reviewSettings.enabled, reviewSettings.dailyRequestLimit) })
            if (request.headers.get('content-type') !== 'application/json') {
              return json({ error: '请求格式无效。' }, 415)
            }
            const input = approvalInput.safeParse(await request.json().catch(() => null))
            if (!input.success) return json({ error: '请求格式无效。' }, 400)
            const { id, decision } = input.data
            const result = await approvals.resolve(id, decision, request.signal)
            if (result.error) return json({ error: result.error }, result.status)
            return json({ outcome: result.outcome, items: approvals.list(), review: metrics.summary(reviewSettings.enabled, reviewSettings.dailyRequestLimit) })
          } catch (error) {
            if (!request.signal.aborted) web.logger.warn('读取或处理记忆审批失败：%s', String(error))
            return json({ error: '记忆审批暂时不可用。' }, 500)
          }
        },
      })
      web.connection.fetch.register({
        path: SKILLS_PATH,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        async fetch(request) {
          try {
            if (request.method === 'GET') return json({ items: skillProposals.list(), review: skillSummary() })
            if (request.headers.get('content-type') !== 'application/json') {
              return json({ error: '请求格式无效。' }, 415)
            }
            const input = skillDecisionInput.safeParse(await request.json().catch(() => null))
            if (!input.success) return json({ error: '请求格式无效。' }, 400)
            const { id, decision, scope } = input.data
            const result = await skillProposals.resolve(id, decision, scope, request.signal)
            if (result.error) return json({ error: result.error }, result.status)
            return json({ outcome: result.outcome, path: result.path, items: skillProposals.list(), review: skillSummary() })
          } catch (error) {
            if (error instanceof SkillWriteError) return json({ error: error.message }, 400)
            if (!request.signal.aborted) web.logger.warn('读取或处理技能提议失败：%s', String(error))
            return json({ error: '技能提议暂时不可用。' }, 500)
          }
        },
      })
      web.connection.fetch.register({
        path: TOOL_SEARCH_PATH,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        async fetch(request) {
          try {
            if (request.method === 'GET') return json(toolSearchState())
            if (request.headers.get('content-type') !== 'application/json') {
              return json({ error: '请求格式无效。' }, 415)
            }
            const input = toolSearchInput.safeParse(await request.json().catch(() => null))
            if (!input.success) return json({ error: '请求格式无效。' }, 400)
            request.signal.throwIfAborted()
            await toolSearch.setEnabled(input.data.enabled)
            return json(toolSearchState())
          } catch (error) {
            if (!request.signal.aborted) web.logger.warn('读取或保存工具按需加载设置失败：%s', String(error))
            return json({ error: '工具按需加载设置暂时不可用。' }, 500)
          }
        },
      })
      web.connection.fetch.register({
        path: FILES_PATH,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        async fetch(request) {
          try {
            if (request.method === 'GET') return json(files.versioned())
            if (request.headers.get('content-type') !== 'application/json') {
              return json({ error: '请求格式无效。' }, 415)
            }
            const input = fileInput.safeParse(await request.json().catch(() => null))
            if (!input.success) return json({ error: '请求格式无效。' }, 400)
            request.signal.throwIfAborted()
            const { field, value, revision } = input.data
            if (!files.save(field, value, revision)) {
              return json({ error: '文件已在外部修改。草稿仍在，请先核对磁盘上的版本。' }, 409)
            }
            return json(files.versioned())
          } catch (error) {
            if (error instanceof ReservedMemoryMarkerError) return json({ error: error.message }, 400)
            if (!request.signal.aborted) web.logger.warn('读取或保存个人上下文文件失败：%s', String(error))
            return json({ error: '个人上下文文件暂时不可用。' }, 500)
          }
        },
      })
    })

    ctx.inject(['connection', 'sessionQuery'], (web) => {
      web.connection.fetch.register({
        path: SESSION_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        async fetch(request) {
          const input = sessionInput.safeParse({ sessionId: new URL(request.url).searchParams.get('id') })
          if (!input.success) return json({ error: '无效的会话 ID。' }, 400)
          const { sessionId } = input.data

          try {
            const current = await web.sessionQuery.inspectSession(sessionId, (session) => isPersonalChat(session)
              ? snapshots.get(sessionId) ?? legacySnapshot(session)
              : undefined, request.signal)
            return json(current ? { mode: 'locked', injection: injection(current) } : { mode: 'waiting' })
          } catch (error) {
            if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
              return json({ error: '会话尚未建立。' }, 404)
            }
            if (!request.signal.aborted) web.logger.warn('读取个人上下文快照失败：%s', String(error))
            return json({ error: '个人上下文快照暂时不可用。' }, 500)
          }
        },
      })
    })
  }, 'dsh-personal-context: session snapshots')
}
