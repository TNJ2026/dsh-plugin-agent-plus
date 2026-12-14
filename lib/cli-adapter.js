import { createHash } from 'node:crypto'
import { resolveTool, toolResult } from './cli-tools.js'
import { z } from 'zod'

const policy = {
  mode: 'normal', maxRetries: 0, retryableCodes: ['TRANSPORT'], initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0,
}
const effort = z.object({ id: z.string(), name: z.string() })

export async function openCliAdapter(ctx, managed, { providerId, slug, label, name, start, openThread, threadVersion, discover, contextWindow = 1048576 }) {
  const modelInfo = z.object({
    provider: z.literal(providerId), id: z.string().min(1), name: z.string().min(1),
    reasoning: z.object({ efforts: z.array(effort) }).optional(),
  })
  const spec = {
    name: `dsh_agent_plus_${slug}`, version: 1, layout: 'per-record',
    tables: {
      catalog: { valueSchema: z.array(modelInfo) },
      threads: { valueSchema: z.object({ owner: z.uuid(), threadId: z.string().min(1), cwd: z.string(), dynamic: z.boolean().optional(), roleHash: z.string().optional() }) },
    },
  }
  const domain = await ctx.storageDomain.open(spec)
  const catalog = domain.table('catalog')
  const threads = domain.table('threads')
  const ownerFor = session => session.header?.origin === 'subagent'
    ? managed.childOwner?.(session)
    : managed.effective ? managed.effective(session.id) : managed.bySession(session.id)
  const lifetime = new AbortController()
  const steps = new WeakMap()
  const active = new Map()
  const models = () => catalog.get('available') ?? []

  async function resolveModel(provider, id) {
    const model = models().find(item => item.id === id)
    if (!model) throw new Error(`请在智能体的模型设置中连接 ${label} 并重新选择模型。`)
    return { ...model, context: { contextWindow } }
  }

  function stop(sessionId) {
    const state = active.get(sessionId)
    if (!state) return
    active.delete(sessionId)
    state.signal.removeEventListener('abort', state.abort)
    state.server.close()
  }

  async function* stream(options) {
    const { sessionId, model, reasoningEffort } = options
    const step = steps.get(options.signal)
    const owner = step && sessionId && ownerFor(step.session)
    if (!step || !owner?.enabled || owner.deleted || owner.id !== step.owner || step.session.id !== sessionId ||
        !managed.validReady(step.session, owner) || owner.phase !== 'ready' || options.purpose ||
        !step.messages.every(m => options.messages.some(row => row.id === m.id && row.role === 'user'))) {
      throw new Error(`请在 Agent Plus 已启用的智能体会话中使用 ${label}。`)
    }
    let state = active.get(sessionId)
    if (state && (!state.pending || state.source !== options.signal)) throw new Error(`此会话的 ${label} 请求仍在运行。`)
    // Separate CLI history per selected identity without a second DSH session.
    const key = owner.direct ? 'direct-' + createHash('sha256').update(JSON.stringify([sessionId, owner.id])).digest('hex') : sessionId
    const saved = threads.get(key)
    // A worktree changes the live directory without rewriting the session header.
    const cwd = ctx.get?.('workingDirectory')?.get(step.session) ?? step.session.header.cwd
    let suspended = false
    try {
      if (saved && (saved.owner !== owner.id || saved.cwd !== cwd)) throw new Error(`${label} 会话归属或工作目录已变化。`)
      const parts = step.messages.flatMap(message => message.content)
      const text = parts.map(part => part.text).join('\n\n')
      if (parts.some(part => part.type !== 'text') || (!state && !text.trim())) {
        throw new Error(`${label} 后端当前仅支持纯文本消息，请移除附件。`)
      }
      let reply
      if (state) {
        if (state.model !== model || state.owner !== owner.id || state.session !== step.session) throw new Error(`${label} 执行上下文已变化。`)
        reply = toolResult(options.messages, state.pending, text)
        state.pending = undefined
      } else {
        const signal = AbortSignal.any([lifetime.signal, options.signal])
        const roleHash = threadVersion?.(step.role)
        const previous = !threadVersion || saved?.roleHash === roleHash ? saved : undefined
        const server = start(signal, { previous, cwd, model, reasoningEffort, instructions: step.instructions,
          role: step.role, ownerId: owner.id })
        state = { server, signal, owner: owner.id, session: step.session, source: options.signal, model, calls: new Set(),
          tools: !previous || previous.dynamic === true, abort: () => stop(sessionId) }
        active.set(sessionId, state)
        signal.addEventListener('abort', state.abort, { once: true })
        await server.initialize()
        const threadId = openThread ? await openThread(server, previous, cwd, model, step.instructions) : server.threadId
        if (!previous) {
          // A CLI with a client-generated id only creates history on its first response.
          const record = { threadId, owner: owner.id, cwd, dynamic: true, ...(roleHash && { roleHash }) }
          if (openThread) await threads.put(key, record)
          else state.pendingThread = record
        }
        state.events = server.stream(threadId, text, model, reasoningEffort)
      }
      function currentOwner() {
        state.signal.throwIfAborted()
        const current = ownerFor(step.session)
        if (active.get(sessionId) !== state || !current?.enabled || current.deleted || current.id !== step.owner ||
            current.phase !== 'ready' || !managed.validReady(step.session, current)) {
          throw new Error('智能体或工作区已变化，请重新打开会话。')
        }
        return current
      }
      let partial = ''
      while (true) {
        currentOwner()
        const { value, done } = await state.events.next(reply)
        reply = undefined
        if (done) throw new Error(`${label} 未返回完整响应。`)
        currentOwner()
        if (state.pendingThread) {
          await threads.put(key, state.pendingThread)
          state.pendingThread = undefined
        }
        if (typeof value === 'string') {
          if (!value) continue
          if (!partial) yield { type: 'block-start', index: 0, blockType: 'text' }
          partial += value
          yield { type: 'text-delta', index: 0, text: value }
          continue
        }
        if (!value.request) {
          if (!partial) yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: value.output } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        const current = currentOwner()
        const request = value.request
        if (!state.tools || state.calls.has(request.callId) || state.calls.size >= 128) {
          throw new Error(`${label} 工具调用重复、超限或线程不支持工具。`)
        }
        state.calls.add(request.callId)
        const result = resolveTool(request, options.tools ?? [], (name, args) => managed.toolDenied(current, name, args))
        if (result.reply) {
          reply = result.reply
          continue
        }
        // End this DSH step. Its native tool runner owns validation, guards,
        // permission prompts and execution. Resume this same iterator only
        // when the next pre-step supplies the matching tool result.
        const { block } = result
        const index = partial ? 1 : 0
        if (partial) yield { type: 'block-end', index: 0, block: { type: 'text', text: partial } }
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
        yield { type: 'block-end', index, block }
        state.pending = block.id
        suspended = true
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
    } finally {
      if (!suspended && state && active.get(sessionId) === state) stop(sessionId)
    }
  }

  const adapter = {
    providerInfo: id => ({ id, name: `${name}（仅 Agent Plus 智能体）` }),
    providerRetryPolicy: () => policy,
    imageRequestPricing: () => undefined,
    imageRequestTarget: (_provider, _model, image) => ({
      width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes,
    }),
    // Keep exact routes callable by agents without advertising them in DSH’s picker.
    listModels: async () => [],
    resolveModel,
    prepareCall: async (provider, id) => ({ model: await resolveModel(provider, id), stream }),
  }
  let registered = false
  ctx.inject(['llm'], host => {
    if (!host.llm.registerAdapter) return
    const release = host.llm.registerAdapter([providerId], adapter)
    registered = true
    return () => { registered = false; release() }
  })
  return {
    models,
    legacyThread(sessionId) {
      const thread = threads.get(sessionId)
      return !!thread && !thread.dynamic
    },
    endTurn(session) {
      if (active.get(session.id)?.session === session) stop(session.id)
    },
    capture(signal, session, item, messages, instructions, role = '') {
      steps.set(signal, { session, owner: item.id, messages, instructions, role })
    },
    registerRoute(web) {
      web.connection.fetch.register({
        path: `/api/dsh-personal-context/${slug}`, methods: ['POST'], requestBody: 'buffered',
        async fetch(request) {
          const json = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
          if (request.headers.get('content-type') !== 'application/json' ||
              !z.strictObject({ action: z.literal('connect') }).safeParse(await request.json().catch(() => null)).success) return json({ error: '无效请求。' }, 400)
          if (!registered) return json({ error: `当前 DSH 不支持 ${label} 模型适配器。` }, 503)
          try {
            const result = await discover(AbortSignal.any([lifetime.signal, request.signal]))
            await catalog.put('available', result.models)
            return json(result)
          } catch (error) {
            return json({ error: error.message }, 503)
          }
        },
      })
    },
    async close() { lifetime.abort(); await domain.close() },
  }
}
