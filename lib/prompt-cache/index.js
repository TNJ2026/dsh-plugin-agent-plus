import { scheduledOffload } from './scheduled-offload.js'
import { offloadObserver } from './offload.js'
import { installWebPages } from './web-pages.js'
import { observeRead } from './tool-reads.js'
import { idleCompaction } from './compaction.js'
import { createHash } from 'node:crypto'
import { agentProvider } from '../agent-models.js'
import { admit, hasPrices, promptCacheConfig } from './economics.js'
import { deepseekPrice } from './deepseek-pricing.js'
import { diagnose, fingerprint } from './diagnostics.js'
import { ledger, tokens } from './ledger.js'

const success = new Set(['stop', 'max-tokens', 'tool-calls'])
const reset = new Set(['model/selection', 'system/message', 'developer/message', 'request/header',
  'request/context', 'user/message', 'agent-preset/selected', 'agent/inbox/spliced', 'tool/result'])

function capture(options, config, getAdapter, state, diagnostics) {
  const { sessionId, provider, model, signal, ...body } = options
  const routes = config.routes.filter(r => r.provider === provider && r.model === model)
  const started = Date.now()
  const rate = routes.length === 1 ? routes[0]
    : !routes.length && config.deepseekOfficialPricing ? deepseekPrice(provider, model, started) : undefined
  const request = { sessionId, provider, model, rate, started, official: !routes.length && !!rate }
  try {
    request.hash = createHash('sha256').update(JSON.stringify([provider, model, body])).digest('hex')
    if (state && diagnostics) request.prefix = fingerprint(body, state.previous?.prefix)
    if (config.mode !== 'refresh' || !rate?.refresh) return request
    // Only the adapter owning the actual dispatch can pin the credential,
    // endpoint, projection and billing semantics. Never fall back to a fresh
    // provider lookup via llm.stream when this capability is absent.
    const adapter = getAdapter()
    const binding = adapter?.bindRequest(options, config.maxTokens, rate.version)
    if (binding?.verified !== true || !(binding.signal instanceof AbortSignal) || binding.signal.aborted ||
        typeof binding.stream !== 'function' || typeof binding.current !== 'function' ||
        !Number.isSafeInteger(binding.ttlMs) || binding.ttlMs <= 0 || binding.ttlMs > 2 ** 31 - 1) return request
    request.snapshot = structuredClone({ sessionId, provider, model, ...body })
    request.binding = binding
    request.adapter = adapter
  } catch {
    request.invalid = true
  }
  return request
}

export function installPromptCache(ctx, settings, features) {
  const config = promptCacheConfig(settings ?? {})
  if (config.mode === 'off' && !features) return
  if (config.currency && config.currency !== 'CNY') config.deepseekOfficialPricing = false
  if (config.deepseekOfficialPricing) config.currency = 'CNY'
  // The settings switch can enable observation, never grant replay capability.
  const configuredRefresh = config.mode === 'refresh'
  function syncRouteMode() {
    config.mode = configuredRefresh && (renewEnabled || compaction.mode !== 'off') ? 'refresh' : 'monitor'
  }
  let renewEnabled = configuredRefresh && (!features || features.enabled('promptCacheAutoRenew'))
  function compressionMode() {
    const c = config.compaction
    if (!features) return !configuredRefresh && c.mode === 'auto' ? 'observe' : c.mode
    if (features.enabled('promptCacheAutoCompact') && c.budget > 0 && (c.early || configuredRefresh)) return 'auto'
    return features.enabled('cacheObserve') ? 'observe' : 'off'
  }
  let enabled = features ? features.enabled('promptCacheEnabled') : true
  const diagnostics = () => features?.enabled('cacheDiagnostics') !== false
  const book = ledger(ctx.profileContext?.dir, config.currency, features)
  const offload = offloadObserver(ctx.profileContext?.dir, features)
  const sessions = new Map()
  const flights = new Map()
  const getAdapter = () => ctx.get('agentPlusCacheReplay')
  let closed = false
  const actual = scheduledOffload(ctx.profileContext?.dir,
    () => !closed && enabled && features?.enabled('cacheScheduledOffload') === true, config)
  ctx.on('tools/pre-execute', actual.beforeWrite)
  const pages = installWebPages(ctx, () => !closed && features?.enabled('cacheContentPreview') === true,
    () => features?.option?.('previewTokens') ?? 4096, actual.read,
    () => features?.option?.('previewThreshold') ?? 6000)
  const compaction = { ...config.compaction, mode: compressionMode() }
  const compact = idleCompaction(ctx, compaction, book, invalidate, eligible)
  syncRouteMode()
  let routeEpoch = 0
  if (compaction.early) {
    for (const event of ['llm/adapters-updated', 'credentials/reference-updated', 'credentials/record-updated']) {
      ctx.on(event, () => {
        routeEpoch++
        for (const state of sessions.values()) {
          state.toolReads = undefined
          if (state.window || state.active) invalidate(state, 'identity-changed')
        }
      })
    }
  }

  function invalidate(state, reason) {
    if (!state) return
    const w = state.window
    state.preview = undefined
    state.window = undefined
    state.generation++
    if (w) {
      clearTimeout(w.timer)
      clearTimeout(w.timeout)
      w.binding?.signal.removeEventListener('abort', w.cancel)
      w.signal?.removeEventListener('abort', w.cancel)
      w.cancelCause = reason
      if (w.planned) book.record(w, 'compact-cancelled', { early: w.early, cause: reason })
      book.record(w, reason)
      w.controller?.abort()
    }
  }

  function eligible(state, w) {
    if (state.window !== w) return false
    try {
      if (!closed && state.agent.status === 'idle' && !state.active && !w.signal?.aborted &&
          (w.binding ? !w.binding.signal.aborted && getAdapter() === w.adapter && w.binding.current() === true
            : w.earlyOnly && w.epoch === routeEpoch)) return true
    } catch {}
    invalidate(state, 'identity-changed')
    return false
  }

  function schedule(state) {
    const w = state.window
    if (state.preview && !state.active && state.agent.status === 'idle') {
      compact.assess(state, state.preview)
      state.preview = undefined
    }
    if (!w || w.timer || state.active || flights.has(w.sessionId) || state.agent.status !== 'idle') return
    if (!eligible(state, w)) return
    if (w.tryEarly) {
      w.tryEarly = false
      if (compact.schedule(state, w, true)) return
      if (w.earlyOnly) return invalidate(state, 'stopped')
    }
    const decision = renewEnabled ? admit(config, w) : 'count-limit'
    if (compaction.mode !== 'off' && w.complete && ['budget', 'count-limit'].includes(decision)) {
      book.record(w, decision)
      return compact.schedule(state, w)
    }
    if (typeof decision === 'string') return invalidate(state, decision)
    const due = w.access + Math.ceil(w.binding.ttlMs * 5 / 6)
    book.record(w, 'scheduled', { due, ...decision })
    w.timer = setTimeout(() => {
      w.timer = undefined
      if (eligible(state, w)) void renew(state, w)
    }, Math.max(0, due - Date.now()))
    w.timer.unref?.()
  }

  async function renew(state, w) {
    if (flights.has(w.sessionId)) return
    if (Date.now() >= w.access + w.binding.ttlMs) return invalidate(state, 'expired')
    const decision = renewEnabled ? admit(config, w) : 'count-limit'
    if (typeof decision === 'string') return invalidate(state, decision)
    flights.set(w.sessionId, w)
    w.count++
    w.controller = new AbortController()
    const started = Date.now()
    w.timeout = setTimeout(() => {
      if (state.window === w) invalidate(state, 'timeout')
    }, Math.min(60000, w.binding.ttlMs))
    w.timeout.unref?.()
    let usage, finish
    try {
      const replay = { ...structuredClone(w.snapshot), maxTokens: config.maxTokens,
        purpose: 'cache_warm', signal: w.controller.signal }
      for await (const chunk of w.binding.stream(replay)) {
        if (chunk.type === 'usage') usage = tokens(chunk.usage)
        if (chunk.type === 'finish') finish = chunk.reason.kind
      }
    } catch { finish = 'error' }
    finally {
      clearTimeout(w.timeout)
      flights.delete(w.sessionId)
      w.controller = undefined
      const stale = state.window !== w
      const reason = stale ? 'late' : !success.has(finish) ? 'failed'
        : usage?.cacheReadTokens === undefined ? 'unknown-usage'
        : usage.outputTokens > config.maxTokens ? 'output-limit'
        : usage.cacheReadTokens < w.usage.cacheReadTokens ? 'miss' : 'renewed'
      const billed = book.charge(w, 'cache_warm', reason, usage, { reserved: decision.worst })
      if (!stale) {
        if (reason !== 'renewed' || billed === undefined) invalidate(state, 'stopped')
        else {
          w.spent += billed
          w.lastCost = billed
          w.access = started
          w.usage = usage
        }
      }
      const current = sessions.get(w.sessionId)
      if (current) schedule(current)
    }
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
      : usage?.cacheReadTokens === undefined ? 'unknown-usage' : !state ? 'unowned'
      : config.mode !== 'refresh' || !request.rate?.refresh ? 'monitor'
      : request.invalid || !request.binding ? 'unverified-route' : 'observed'
    if (diagnostics() && state && !stale && !signal?.aborted && success.has(finish) && usage?.cacheReadTokens !== undefined &&
        usage.inputTokens + (usage.cacheWriteTokens ?? 0) > 0) detail.changes = diagnose(state, request)
    book.charge(request, 'normal', reason, usage, detail)
    if (state && !stale && reason !== 'failed') book.tracking.follow(request, usage, finish, compaction.mode === 'observe')
    if (!state || stale || reason === 'failed' || reason === 'unknown-usage') {
      if (state) state.toolReads = undefined
      return
    }
    if (compaction.mode !== 'off' && compaction.early && compaction.earlyToolReads) {
      observeRead(state.toolReads ??= {}, request, finish, usage.cacheReadTokens, Date.now())
    }
    if (compaction.mode !== 'off' && finish === 'stop') compact.history?.complete(request)
    state.compacted = false
    state.previous = { prefix: diagnostics() ? request.prefix?.current : undefined, provider: request.provider, model: request.model, time: Date.now(), hash: request.hash }
    const tryEarly = compaction.early && compaction.mode !== 'off' && finish === 'stop' &&
      !request.invalid && !!request.rate && reason !== 'unverified-route'
    if (reason !== 'observed' && !tryEarly) {
      if (compaction.mode !== 'off' && finish === 'stop') {
        const { sessionId, provider, model, rate } = request
        state.preview = { sessionId, provider, model, rate, usage }
      }
      return
    }
    const w = { ...request, tryEarly, earlyOnly: !request.binding, epoch: routeEpoch,
      complete: finish === 'stop', signal, usage, access: request.started, spent: 0, count: 0, lastCost: 0 }
    state.window = w
    w.cancel = () => { if (state.window === w) invalidate(state, 'cancelled') }
    w.binding?.signal.addEventListener('abort', w.cancel, { once: true })
    signal?.addEventListener('abort', w.cancel, { once: true })
    if (w.binding?.signal.aborted) w.cancel()
  }

  function register(agent) {
    const { id, header } = agent.session
    if (closed || !enabled || header.origin || header.delegationDepth) return
    const old = sessions.get(id)
    if (old?.agent === agent) return old
    invalidate(old, 'replaced')
    const state = { agent, active: 0, generation: 0 }
    sessions.set(id, state)
    return state
  }
  ctx.on('agent/created', ({ agent }) => { register(agent) })
  ctx.on('agent/status', ({ agent, status }) => {
    const state = sessions.get(agent.session.id)
    if (state?.agent !== agent) return
    if (status === 'idle') schedule(state)
    else invalidate(state, 'running')
  })
  ctx.on('agent/pre-step', ({ agent }, next) => {
    invalidate(register(agent), 'pre-step')
    return next()
  })
  ctx.on('agent/inbox/inserted', ({ agent }) => {
    const state = sessions.get(agent.session.id)
    if (state?.agent === agent) invalidate(state, 'input')
  })
  ctx.on('session/disposed', session => {
    actual.clear(session)
    const state = sessions.get(session.id)
    if (state?.agent.session !== session) return
    sessions.delete(session.id)
    invalidate(state, 'disposed')
  })
  ctx.on('agent/disposed', ({ agent }) => {
    actual.clear(agent.session)
    const state = sessions.get(agent.session.id)
    if (state?.agent !== agent) return
    sessions.delete(agent.session.id)
    invalidate(state, 'disposed')
  })
  ctx.on('session/event', (session, event) => {
    const state = sessions.get(session.id)
    if (!actual.observe(session, event) && enabled && !closed) offload.observe(session, event, () => state?.agent.ctx?.get('tokenMeter') ?? ctx.get('tokenMeter'))
    if (state?.agent.session === session && state.toolReads && event.type === 'turn/start') state.toolReads.pending = 0
    if (state?.agent.session === session && (reset.has(event.type) || event.type.startsWith('compaction/'))) {
      if (compact.owns(state) && (event.type.startsWith('compaction/') || event.type === 'user/message')) return
      invalidate(state, 'session-change')
      if (event.type === 'compaction/summary' || event.type === 'model/selection') {
        state.toolReads = undefined
        compact.history?.discard(session.id)
        compact.history?.reset(session.id)
        book.tracking.close(session.id)
      }
      if (event.type.startsWith('compaction/')) state.compacted = true
    }
  })
  ctx.on('llm/stream', (options, next) => {
    if (options.purpose === 'compaction') return compact.stream(options, next)
    if (closed || !enabled || options.purpose !== undefined || !options.sessionId || options.provider === agentProvider) return next()
    actual.dispatch(options)
    const source = next()
    return (async function* () {
      if (closed || !enabled) return yield* source
      const state = sessions.get(options.sessionId)
      invalidate(state, 'new-request')
      if (state) state.active++
      const generation = state?.generation
      const request = capture(options, config, getAdapter, state, diagnostics())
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
        if (state) state.active--
        observe(state, generation, request, options.signal, usage, finish, firstTokenMs)
        if (state) schedule(state)
      }
    })()
  })
  function clear(reason) {
    actual.reset()
    for (const state of sessions.values()) invalidate(state, reason)
    sessions.clear()
  }
  function stop() {
    closed = true
    clear('shutdown')
    book.flush()
    compact.history?.flush()
  }
  ctx.effect(() => {
    const unsubscribe = features?.subscribe(() => {
      enabled = features.enabled('promptCacheEnabled')
      if (!features.enabled('cacheScheduledOffload')) actual.reset()
      const nextRenew = configuredRefresh && features.enabled('promptCacheAutoRenew')
      const nextMode = compressionMode()
      const tuning = {
        earlyMinTokens: features.option?.('compressionTokens') ?? config.compaction.earlyMinTokens,
        earlyIdleMs: features.option?.('idleMs') ?? config.compaction.earlyIdleMs,
      }
      if (!diagnostics()) for (const state of sessions.values()) {
        if (state.previous) state.previous.prefix = undefined
      }
      if (nextRenew !== renewEnabled || nextMode !== compaction.mode ||
          Object.keys(tuning).some(key => compaction[key] !== tuning[key])) {
        // A shared idle window can dispatch either action. Require fresh input
        // after any permission change, including an opt-in during a stream.
        for (const state of sessions.values()) invalidate(state, 'disabled')
        renewEnabled = nextRenew
        if (nextMode === 'off' && compaction.mode !== 'off') {
          compact.history?.discard()
          for (const state of sessions.values()) state.toolReads = undefined
        }
        Object.assign(compaction, tuning)
        compaction.mode = nextMode
        compact.syncHistory()
        syncRouteMode()
      }
      if (!enabled) {
        compact.history?.discard()
        clear('disabled')
      }
    })
    return () => { unsubscribe?.(); stop() }
  })
  const report = () => ({ mode: closed || !enabled ? 'off' : renewEnabled ? 'refresh' : 'monitor', currency: config.currency,
    compaction: closed || !enabled ? 'off' : compaction.mode, early: compaction.early,
    earlyToolReads: compaction.early && compaction.earlyToolReads,
    offload: { ...offload.report(), actual: actual.report() },
    calibration: compact.history?.calibration?.(),
    forecastStorageError: compact.history?.storageError() ?? false,
    hasPrices: config.routes.some(hasPrices) || (config.deepseekOfficialPricing && !!deepseekPrice('deepseek-official', 'deepseek-flash', Date.now())), inFlight: flights.size, ...book.report() })
  ctx.inject(['connection'], web => {
    web.connection.fetch.register({
      path: '/api/dsh-personal-context/prompt-cache', methods: ['GET'],
      fetch: () => Response.json(report(), { headers: { 'cache-control': 'no-store' } }),
    })
  })
  return { report, stop }
}
