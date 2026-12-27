import { scheduledOffload } from './scheduled-offload.js'
import { offloadObserver } from './offload.js'
import { installWebPages } from './web-pages.js'
import { createHash } from 'node:crypto'
import { agentProvider } from '../agent-models.js'
import { hasPrices, promptCacheConfig } from './economics.js'
import { deepseekPrice } from './deepseek-pricing.js'
import { diagnose, fingerprint } from './diagnostics.js'
import { ledger, tokens } from './ledger.js'

const success = new Set(['stop', 'max-tokens', 'tool-calls'])
const reset = new Set(['model/selection', 'system/message', 'developer/message', 'request/header',
  'request/context', 'user/message', 'agent-preset/selected', 'agent/inbox/spliced', 'tool/result'])

function capture(options, config, state, diagnostics) {
  const { sessionId, provider, model, signal, ...body } = options
  const routes = config.routes.filter(r => r.provider === provider && r.model === model)
  const started = Date.now()
  const rate = routes.length === 1 ? routes[0]
    : !routes.length && config.deepseekOfficialPricing ? deepseekPrice(provider, model, started) : undefined
  const request = { sessionId, provider, model, rate, started }
  try {
    const payload = {
      system: body.system, messages: body.messages, tools: body.tools, toolHistory: body.toolHistory,
      temperature: body.temperature, maxTokens: body.maxTokens, stop: body.stop, reasoningEffort: body.reasoningEffort,
    }
    request.hash = createHash('sha256').update(JSON.stringify([provider, model, payload])).digest('hex')
  } catch { /* Accounting must never interrupt the model stream. */ }
  try {
    if (state && diagnostics) request.prefix = fingerprint(body, state.previous?.prefix)
  } catch { /* Accounting must never interrupt the model stream. */ }
  return request
}

export function installPromptCache(ctx, settings, features) {
  const config = promptCacheConfig(settings ?? {})
  if (config.mode === 'off' && !features) return
  if (config.currency && config.currency !== 'CNY') config.deepseekOfficialPricing = false
  if (config.deepseekOfficialPricing) config.currency = 'CNY'
  let enabled = features ? features.enabled('promptCacheEnabled') : true
  let closed = false
  const diagnostics = () => features?.enabled('cacheDiagnostics') !== false
  const book = ledger(ctx.profileContext?.dir, config.currency, features)
  const offload = offloadObserver(ctx.profileContext?.dir, features)
  const sessions = new Map()
  const actual = scheduledOffload(ctx.profileContext?.dir,
    () => !closed && enabled && features?.enabled('cacheScheduledOffload') === true, config)
  ctx.on('tools/pre-execute', actual.beforeWrite)
  const pages = installWebPages(ctx, () => !closed && features?.enabled('cacheContentPreview') === true,
    () => features?.option?.('previewTokens') ?? 4096, actual.read,
    () => features?.option?.('previewThreshold') ?? 6000)

  function invalidate(state) {
    if (state) state.generation++
  }

  function observe(state, generation, request, signal, usage, finish, firstTokenMs) {
    const stale = state && state.generation !== generation
    const previous = state?.previous
    const detail = { firstTokenMs, durationMs: Date.now() - request.started }
    if (!stale && !state?.compacted && previous && previous.provider === request.provider && previous.model === request.model) {
      detail.gapMs = Math.max(0, request.started - previous.time)
      detail.sameRequest = Boolean(request.hash && previous.hash === request.hash)
    }
    const reason = stale ? 'late' : signal?.aborted || !success.has(finish) ? 'failed'
      : usage?.cacheReadTokens === undefined ? 'unknown-usage' : !state ? 'unowned' : 'monitor'
    if (diagnostics() && state && !stale && !signal?.aborted && success.has(finish) && usage?.cacheReadTokens !== undefined &&
        usage.inputTokens + (usage.cacheWriteTokens ?? 0) > 0) detail.changes = diagnose(state, request)
    book.charge(request, 'normal', reason, usage, detail)
    if (!state || stale || reason === 'failed' || reason === 'unknown-usage') return
    state.compacted = false
    state.previous = { prefix: diagnostics() ? request.prefix?.current : undefined, provider: request.provider,
      model: request.model, time: Date.now(), hash: request.hash }
  }

  function register(agent) {
    const { id, header } = agent.session
    if (closed || !enabled || header.origin || header.delegationDepth) return
    const old = sessions.get(id)
    if (old?.agent === agent) return old
    invalidate(old)
    const state = { agent, generation: 0 }
    sessions.set(id, state)
    return state
  }
  ctx.on('agent/created', ({ agent }) => { register(agent) })
  ctx.on('agent/status', ({ agent, status }) => {
    const state = sessions.get(agent.session.id)
    if (state?.agent === agent && status !== 'idle') invalidate(state)
  })
  ctx.on('agent/pre-step', ({ agent }, next) => {
    invalidate(register(agent))
    return next()
  })
  ctx.on('agent/inbox/inserted', ({ agent }) => {
    const state = sessions.get(agent.session.id)
    if (state?.agent === agent) invalidate(state)
  })
  ctx.on('session/disposed', session => {
    actual.clear(session)
    const state = sessions.get(session.id)
    if (state?.agent.session !== session) return
    sessions.delete(session.id)
    invalidate(state)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    actual.clear(agent.session)
    const state = sessions.get(agent.session.id)
    if (state?.agent !== agent) return
    sessions.delete(agent.session.id)
    invalidate(state)
  })
  ctx.on('session/event', (session, event) => {
    const state = sessions.get(session.id)
    if (!actual.observe(session, event) && enabled && !closed) offload.observe(session, event, () => state?.agent.ctx?.get('tokenMeter') ?? ctx.get('tokenMeter'))
    if (state?.agent.session === session && (reset.has(event.type) || event.type.startsWith('compaction/'))) {
      invalidate(state)
      if (event.type.startsWith('compaction/')) state.compacted = true
    }
  })
  ctx.on('llm/stream', (options, next) => {
    if (closed || !enabled || options.purpose !== undefined || !options.sessionId || options.provider === agentProvider) return next()
    actual.dispatch(options)
    const source = next()
    return (async function* () {
      if (closed || !enabled) return yield* source
      const state = sessions.get(options.sessionId)
      invalidate(state)
      const generation = state?.generation
      const request = capture(options, config, state, diagnostics())
      try { request.web = pages?.measure(request.sessionId, options.messages) }
      catch { /* Accounting must never interrupt the model stream. */ }
      let usage, finish, firstTokenMs
      try {
        for await (const chunk of source) {
          if (chunk.type === 'usage') usage = tokens(chunk.usage)
          if (chunk.type === 'finish') finish = chunk.reason.kind
          if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') firstTokenMs ??= Date.now() - request.started
          yield chunk
        }
      } catch (error) {
        finish = 'error'
        throw error
      } finally {
        observe(state, generation, request, options.signal, usage, finish, firstTokenMs)
      }
    })()
  })
  function clear() {
    actual.reset()
    for (const state of sessions.values()) invalidate(state)
    sessions.clear()
  }
  function stop() {
    closed = true
    clear()
    book.flush()
    offload.flush()
  }
  ctx.effect(() => {
    const unsubscribe = features?.subscribe(() => {
      enabled = features.enabled('promptCacheEnabled')
      if (!features.enabled('cacheScheduledOffload')) actual.reset()
      if (!diagnostics()) for (const state of sessions.values()) {
        if (state.previous) state.previous.prefix = undefined
      }
      if (!enabled) clear()
    })
    return () => { unsubscribe?.(); stop() }
  })
  const report = () => ({ mode: closed || !enabled ? 'off' : 'monitor', currency: config.currency,
    offload: { ...offload.report(), actual: actual.report() },
    hasPrices: config.routes.some(hasPrices) || (config.deepseekOfficialPricing && !!deepseekPrice('deepseek-official', 'deepseek-flash', Date.now())),
    ...book.report() })
  ctx.inject(['connection'], web => {
    web.connection.fetch.register({
      path: '/api/dsh-personal-context/prompt-cache', methods: ['GET'],
      fetch: () => Response.json(report(), { headers: { 'cache-control': 'no-store' } }),
    })
  })
  return { report, stop }
}
