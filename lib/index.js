import Schema from '@deepseek-ai/schemastery'
import { z } from 'zod'
import { openMemoryApprovals } from './memory-approvals.js'
import { installMemoryReview } from './memory-review.js'
import { registerMemorySearch, registerMemoryTool } from './memory-tool.js'
import { contextFields, openTextFiles, ReservedMemoryMarkerError } from './text-files.js'

export const inject = ['systemPrompt', 'storageDomain', 'profileContext']

export const Config = Schema.object({
  memory: Schema.string().default('').volatile(),
  soul: Schema.string().default('').volatile(),
  user: Schema.string().default('').volatile(),
})

const SECTION_START = '<!-- dsh-personal-context:start -->'
const SECTION_END = '<!-- dsh-personal-context:end -->'
const PERSONAL_CHAT_PRESET = 'dsh-personal-chat'
const SESSION_PATH = '/api/dsh-personal-context/session'
const APPROVALS_PATH = '/api/dsh-personal-context/approvals'
const FILES_PATH = '/api/dsh-personal-context/files'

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

export async function apply(ctx, config) {
  const files = openTextFiles(ctx.profileContext.dir, config)
  const isPersonalChat = (session) => ctx.get('agentPresets')?.presetForSession(session) === PERSONAL_CHAT_PRESET

  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
  await ctx.effect(async function* () {
    const approvals = await openMemoryApprovals(ctx, files)
    yield () => approvals.close()
    ctx.inject(['tools'], (child) => {
      registerMemoryTool(child, approvals, isPersonalChat)
      registerMemorySearch(child, files, isPersonalChat)
    })
    installMemoryReview(ctx, files, isPersonalChat, approvals)

    const domain = await ctx.storageDomain.open(snapshotSpec)
    yield () => domain.close()
    const snapshots = domain.table('snapshots')
    const assembled = new WeakMap()

    ctx.systemPrompt.section({
      name: 'personal-context',
      order: 11000,
      interpolate: false,
      text: ({ agent, signal, modelSelection }) => {
        if (!agent) return ''
        const { session } = agent
        const snapshot = isPersonalChat(session)
          ? snapshots.get(session.id) ?? legacySnapshot(session) ?? { enabled: true, ...files.read() }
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
            if (request.method === 'GET') return json({ items: approvals.list() })
            if (request.headers.get('content-type') !== 'application/json') {
              return json({ error: '请求格式无效。' }, 415)
            }
            const input = approvalInput.safeParse(await request.json().catch(() => null))
            if (!input.success) return json({ error: '请求格式无效。' }, 400)
            const { id, decision } = input.data
            const result = await approvals.resolve(id, decision, request.signal)
            if (result.error) return json({ error: result.error }, result.status)
            return json({ outcome: result.outcome, items: approvals.list() })
          } catch (error) {
            if (!request.signal.aborted) web.logger.warn('读取或处理记忆审批失败：%s', String(error))
            return json({ error: '记忆审批暂时不可用。' }, 500)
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
