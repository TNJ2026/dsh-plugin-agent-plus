// Per live root session only. Keep one observed read per completed turn,
// regardless of how many tools ran. No prompts or tool arguments are stored.
export function observeRead(state, request, finish, read, now) {
  const { provider, model } = request
  if (!state.samples || state.provider !== provider || state.model !== model || now - state.last > 3600000) {
    state.provider = provider
    state.model = model
    state.samples = []
    state.pending = 0
  }
  state.last = now
  if (finish === 'tool-calls') {
    state.pending = read
    return
  }
  if (finish === 'stop') {
    state.samples.push(state.pending)
    if (state.samples.length > 3) state.samples.shift()
  }
  state.pending = 0
}

// Do not raise the user-turn forecast. Only relax the forecast gate by one
// when the last three turns each reused at least the proposed reduction.
// Credit just one additional read across at least five forecast returns.
export function earlyDecision(policy, detail, estimate, samples) {
  const fixed = policy.earlyMinTurns
  let min = fixed
  // Experimental only. Never lower the automatic gate or a manual forecast.
  // Require at least three prior returns, and never stack two relaxations.
  if (policy.mode === 'observe' && policy.observeBreakEven && policy.expectedFollowups === undefined) {
    if (estimate.breakEven != null) min = Math.min(fixed, Math.max(3, estimate.breakEven))
    detail.observedMinTurns = min
  }
  const { activityTurns, followups } = detail
  if (!(activityTurns >= min)) return 'inactive'
  if (followups >= min && estimate.breakEven != null && followups >= estimate.breakEven) return
  if (activityTurns >= fixed && policy.earlyToolReads && policy.expectedFollowups === undefined &&
      followups >= Math.max(5, fixed - 1) && estimate.breakEven != null &&
      samples?.length === 3 && samples.every(n => n >= estimate.removed) &&
      followups + 1 >= estimate.breakEven) {
    detail.toolReads = 1
    detail.benefit = estimate.benefit + estimate.benefit / followups
    detail.breakEven = Math.max(1, estimate.breakEven - 1)
    return
  }
  if (!(followups >= min)) return 'inactive'
  return estimate.breakEven == null ? 'uneconomic' : 'followups'
}
