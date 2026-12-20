import { AsyncLocalStorage } from 'node:async_hooks'
import { cost, hasPrices } from './economics.js'
import { deepseekPrice } from './deepseek-pricing.js'
import { followupHistory } from './forecast.js'
import { earlyDecision } from './tool-reads.js'
import { tokens } from './ledger.js'

// Reserve room for the summary instruction and the replacement wrapper.
// Meter and provider token counts are estimates of the next serialized prompt.
const margin = 1024
const wrapper = 128

// A warm continuation only saves read-priced tokens. Charge for writing the
// replacement into the next prompt once, even if later turns reuse it.
export function estimateCompaction(rate, usage, span, cap, followups) {
  if (!hasPrices(rate) || !Number.isFinite(span)) return
  const read = usage.cacheReadTokens
  const replacement = cap + wrapper
  const removed = Math.max(0, Math.min(span, read) - replacement)
  const perTurn = removed * rate.read / 1e6
  const expected = cost(rate, { inputTokens: usage.inputTokens + wrapper, cacheReadTokens: read,
    cacheWriteTokens: usage.cacheWriteTokens, outputTokens: cap })
  if (expected === undefined) return
  const rebuild = replacement * Math.max(0, rate.input - rate.read, rate.write - rate.read) / 1e6
  const benefit = perTurn * followups
  const breakEven = perTurn > 0 ? Math.floor((expected + rebuild) / perTurn) + 1 : null
  return { expected, rebuild, benefit, breakEven, removed, replacement }
}

export function summaryReserve(rate, input, context, cap) {
  const prompt = Math.max(context, input) + margin
  return (prompt * Math.max(rate.input, rate.read, rate.write) + cap * rate.output) / 1e6 + rate.fee
}

function validPrice(w) {
  return !w.official || deepseekPrice(w.provider, w.model, Date.now())?.version === w.rate.version
}

// Desktop isolates compaction inside the active preset, while the meter
// lives on the host. Resolve again after idle instead of retaining an engine.
function compactionEngine(ctx, agent) {
  const presets = ctx.get('agentPresets')
  if (agent.ctx && typeof presets?.serviceFor === 'function') {
    const scoped = presets.serviceFor(agent, 'compaction')
    if (scoped || presets.composedPreset?.(agent.ctx) != null) return scoped
  }
  return agent.ctx?.get('compaction') ?? ctx.get('compaction')
}

function evaluate(ctx, agent, w, policy, detail, samples) {
  const meter = agent.ctx?.get('tokenMeter') ?? ctx.get('tokenMeter')
  const session = agent.session
  const measured = meter?.measure?.(session)
  const window = session.requestContext?.()?.contextWindow ?? meter?.contextPressure?.(session)?.contextWindow
  if (!Number.isFinite(window) || window <= 0 || !Number.isFinite(measured?.totalTokens)) return 'meter'
  detail.pressure = measured.totalTokens / window
  detail.contextTokens = measured.totalTokens
  // Compute a preview even when the provider has no verified expiry.
  const input = w.usage.inputTokens + w.usage.cacheReadTokens + (w.usage.cacheWriteTokens ?? 0)
  detail.inputTokens = input
  const blocked = detail.early
    ? Math.min(input, measured.totalTokens) < policy.earlyMinTokens ? 'short'
      : !(detail.activityTurns >= policy.earlyMinTurns && detail.followups >= policy.earlyMinTurns) ? 'inactive' : null
    : !w.binding ? 'unverified' : detail.pressure < policy.threshold ? 'pressure' : null
  if (!validPrice(w)) return 'route'
  if (!Array.isArray(measured.nodes)) return blocked ?? 'meter'
  const span = measured.nodes.slice(1, -1).reduce((n, node) => n + node.tokens, 0)
  detail.span = span
  detail.cacheReadTokens = w.usage.cacheReadTokens
  detail.cacheWriteTokens = w.usage.cacheWriteTokens ?? 0
  const engine = compactionEngine(ctx, agent)
  const config = engine?.config
  if (typeof engine?.compactNow !== 'function' || !config) return blocked ?? 'service'
  const target = agent.model?.current?.() ?? session.requestContext?.()
  const override = config.modelPolicies?.find(p => p.provider === w.provider && p.model === w.model)
  const engineCap = override?.maxTokens ?? config.maxTokens
  const cap = detail.early ? Math.min(engineCap, policy.earlyMaxTokens ?? engineCap) : engineCap
  if (target?.provider !== w.provider || target.model !== w.model ||
      ((override?.summarizationProvider ?? config.summarizationProvider) || w.provider) !== w.provider ||
      ((override?.summarizationModel ?? config.summarizationModel) || w.model) !== w.model ||
      !Number.isSafeInteger(engineCap) || !Number.isSafeInteger(cap) || cap <= 0) return blocked ?? 'route'
  const { rate, usage } = w
  const estimate = estimateCompaction(rate, usage, span, cap, detail.followups)
  if (!estimate) return blocked ?? 'uneconomic'
  Object.assign(detail, estimate)
  if (detail.early && blocked !== 'short') {
    const reason = earlyDecision(policy, detail, estimate, samples)
    if (reason) return reason
  } else {
    if (blocked) return blocked
    if (detail.breakEven === null) return 'uneconomic'
    if (detail.followups < detail.breakEven) return 'followups'
  }
  detail.reserved = summaryReserve(rate, input, measured.totalTokens, cap)
  if (!(policy.budget > 0 && detail.reserved <= policy.budget)) return 'budget'
  return { engine, cap, engineCap }
}

export function idleCompaction(ctx, policy, book, invalidate, eligible) {
  // DSH merges the caller and maintenance signals. Scope attribution to
  // the invocation so unrelated manual summaries stay outside our ledger.
  const scope = new AsyncLocalStorage()
  const jobs = new Map()
  const history = policy.mode !== 'off' && (policy.early || policy.expectedFollowups === undefined)
    ? followupHistory(ctx.profileContext?.dir, policy.expectedFollowups === undefined) : undefined

  function withinDailyBudget(reserve) {
    if (policy.dailyBudget === undefined) return true
    let total = book.dailyCompactionCost() + reserve
    for (const job of jobs.values()) total += job.reserved
    return policy.dailyBudget > 0 && total <= policy.dailyBudget
  }

  function assess(state, w, early = false, scheduling = false) {
    const detail = { early, ...history?.predict(w) }
    if (policy.expectedFollowups !== undefined) detail.followups = policy.expectedFollowups
    let decision
    try { decision = evaluate(ctx, state.agent, w, policy, detail, state.toolReads?.samples) }
    catch { decision = 'service' }
    if (typeof decision !== 'string' && !withinDailyBudget(detail.reserved)) decision = 'budget'
    // Observe the same idle window as auto, without entering the job path.
    const observe = early && policy.mode === 'observe' && (policy.earlyToolReads || policy.observeBreakEven)
    if (typeof decision === 'string' || (policy.mode !== 'auto' && !(observe && scheduling))) {
      if (observe && policy.earlyToolReads) detail.toolObservation = true
      if (policy.mode === 'observe') detail.simulate = true
      book.record(w, 'compact-' + (typeof decision === 'string' ? decision : 'observe'), detail)
      return
    }
    return { ...decision, detail }
  }

  async function run(state, w) {
    if (!eligible(state, w)) return
    if (!w.early && Date.now() >= w.access + w.binding.ttlMs) return invalidate(state, 'expired')
    w.planned = false
    const plan = assess(state, w, w.early)
    if (policy.mode !== 'auto' || !plan || jobs.has(w.sessionId)) return invalidate(state, 'stopped')
    const controller = w.controller = new AbortController()
    const job = { controller, w, cap: plan.cap, engineCap: plan.engineCap, reserved: plan.detail.reserved }
    jobs.set(w.sessionId, job)
    w.timeout = setTimeout(() => { w.cancelCause = 'timeout'; controller.abort() }, 120000)
    w.timeout.unref?.()
    let reason
    try {
      const result = await scope.run(job, () => plan.engine.compactNow(state.agent, controller.signal))
      reason = result ? 'done' : 'empty'
      if (result) {
        state.compacted = true
        state.toolReads = undefined
        history?.reset(w.sessionId)
      }
    } catch { reason = 'failed' }
    finally {
      jobs.delete(w.sessionId)
      clearTimeout(w.timeout)
      w.controller = undefined
      if (controller.signal.aborted) {
        reason = 'cancelled'
        plan.detail.cause = w.cancelCause
      }
      if (job.sent) book.charge(w, 'compaction', 'compact-' + reason, job.usage, plan.detail)
      else book.record(w, 'compact-' + reason, plan.detail)
      if (state.window === w) invalidate(state, 'stopped')
    }
  }

  function schedule(state, w, early = false) {
    const plan = assess(state, w, early, true)
    if (!plan) {
      if (!early) invalidate(state, 'stopped')
      return false
    }
    w.early = early
    w.planned = true
    // There will be no more replays for this window.
    w.snapshot = undefined
    const due = early ? Date.now() + policy.earlyIdleMs : w.access + Math.ceil(w.binding.ttlMs * 5 / 6)
    book.record(w, 'compact-scheduled', { due, ...plan.detail })
    w.timer = setTimeout(() => void run(state, w), Math.max(0, due - Date.now()))
    w.timer.unref?.()
    return true
  }

  function stream(options, next) {
    const job = scope.getStore()
    if (!job) return next()
    const { w } = job
    if (job !== jobs.get(options.sessionId) || job.sent || !options.signal || options.signal.aborted ||
        job.controller.signal.aborted || options.provider !== w.provider || options.model !== w.model ||
        options.maxTokens !== job.engineCap || !withinDailyBudget(0) || !validPrice(w) || (w.binding && w.binding.current() !== true) ||
        (!w.early && Date.now() >= w.access + w.binding.ttlMs)) {
      throw new Error('Cache compaction authorization expired or request changed')
    }
    // DSH passes this invocation's options through to the adapter. Limit only
    // our own early request, leaving manual and pressure compaction untouched.
    if (job.cap < job.engineCap) options.maxTokens = job.cap
    job.sent = true
    const source = next()
    return (async function* () {
      for await (const chunk of source) {
        if (chunk.type === 'usage') job.usage = tokens(chunk.usage)
        yield chunk
      }
    })()
  }
  function budget() {
    const limit = policy.dailyBudget
    const spent = book.dailyCompactionCost()
    let reserved = 0
    for (const job of jobs.values()) reserved += job.reserved
    return { limit, reserved, blocked: !Number.isFinite(spent),
      remaining: limit == null || !Number.isFinite(spent) ? null : Math.max(0, limit - spent - reserved) }
  }
  return { assess, schedule, stream, history, budget, owns: state => !!state.window && scope.getStore()?.w === state.window }
}
