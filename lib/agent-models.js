import { stripPersonalSections } from './prompt-cache/section.js'

// DSH keeps prior system messages on the session surface. Apply this
// identity to a detached request only, so it cannot stick to another model.
function withIdentity(messages, instructions) {
  const result = messages.map(message => {
    if (message.role !== 'system') return message
    const content = message.content.map(block => block.type === 'text'
      ? { ...block, text: stripPersonalSections(block.text) }
      : block)
    return { ...message, content }
  })
  if (instructions) {
    const block = { type: 'text', text: instructions }
    const system = result.find(m => m.role === 'system')
    if (system) system.content.push(block)
    else result.unshift({ role: 'system', source: { kind: 'system-prompt' }, content: [block] })
  }
  return result
}

export const agentProvider = 'agent-plus-agents'
const policy = { mode: 'normal', maxRetries: 0, retryableCodes: ['TRANSPORT'], initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0 }
const available = item => item?.enabled && !item.archived && !item.deleted && item.model?.provider !== agentProvider

// The picker stores the agent id in DSH's own model selection. Only a step
// admitted by the current session can dispatch a call to the underlying model.
export function agentModels(ctx, managed) {
  const steps = new WeakMap()
  let registration
  function describe(item) {
    const textAvatar = item.avatar?.startsWith('svg:') ? '' : item.avatar
    return { provider: agentProvider, id: item.id,
      name: [textAvatar, item.name].filter(Boolean).join(' ') }
  }
  function selection(id) {
    const item = managed.get(id)
    if (!available(item)) throw new Error('智能体已停用或不存在，请重新选择模型。')
    const choice = item.model ?? ctx.get('agentDefaultModel')?.currentSelection()
    if (!choice?.provider || !choice.model || choice.provider === agentProvider) {
      throw new Error('请为智能体选择实际模型，或设置可用的 DSH 默认模型。')
    }
    return choice
  }
  async function resolveModel(provider, id, signal) {
    const choice = selection(id)
    const info = await ctx.get('llm').resolveModelInfo(choice.provider, choice.model, signal)
    const item = managed.get(id)
    if (!available(item)) throw new Error('智能体不存在或已停用。')
    // The effort is owned by the agent, not the outer model picker.
    return { ...describe(item), context: info.context, inputModalities: info.inputModalities }
  }
  async function* stream(options) {
    const { sessionId, model, signal } = options
    const step = steps.get(signal)
    if (!step || options.purpose || step.session.id !== sessionId || step.owner !== model ||
        managed.bySession(sessionId) || (!step.child && (step.session.header.origin || step.session.header.delegationDepth))) {
      throw new Error('请在普通对话中选择智能体，智能体内部请使用实际模型。')
    }
    const owner = step.child ? managed.childOwner(step.session) : managed.effective(sessionId)
    if (!available(owner) || owner.id !== model || !managed.validReady(step.session, owner) ||
        !managed.matchesModel(selection(model), step.choice)) throw new Error('智能体配置已变化，请重新发送。')
    signal.throwIfAborted()
    const { temperature, maxTokens, stop, reasoningEffort: _effort, ...request } = options
    const call = await ctx.get('llm').prepareCall({ ...step.choice, temperature, maxTokens, stop }, signal)
    signal.throwIfAborted()
    // Keep the original session, message ids, abort signal and tool loop.
    // DSH runs tool calls and approval prompts directly in the visible chat.
    const tools = options.tools?.filter(tool => !managed.toolDenied(owner, tool.name))
    yield* call.stream({ ...request, ...call.config, messages: withIdentity(request.messages, step.instructions), tools })
  }
  const adapter = {
    providerInfo: id => ({ id, name: '我的智能体' }),
    providerRetryPolicy: () => policy,
    imageRequestPricing: () => undefined,
    imageRequestTarget: (_provider, _model, image) => ({
      width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes,
    }),
    async listModels() {
      // DSH resolves every advertised model while building the menu. A
      // missing default or offline adapter must not hide the other agents.
      const rows = await Promise.allSettled(managed.list().filter(available)
        .map(item => resolveModel(agentProvider, item.id)))
      return rows.flatMap(row => row.status === 'fulfilled' ? [row.value] : [])
    },
    resolveModel,
    prepareCall: async (provider, id, signal) => ({ model: await resolveModel(provider, id, signal), stream }),
  }
  ctx.inject(['llm'], host => {
    if (!host.llm.registerAdapter) return
    const release = registration = host.llm.registerAdapter([agentProvider], adapter)
    return () => { registration = undefined; release() }
  })
  return {
    capture(signal, agent, id, instructions) {
      const choice = selection(id)
      const child = agent.session.header.origin === 'subagent'
      if (child) {
        if (managed.childOwner(agent.session)?.id !== id || !managed.hasGuard(agent)) {
          throw new Error('请在普通工作区对话中选择智能体。')
        }
      } else managed.bindStep(agent, id)
      steps.set(signal, { session: agent.session, owner: id, choice, instructions, child })
      return choice
    },
    refresh() { registration?.replace?.([agentProvider]) },
  }
}
