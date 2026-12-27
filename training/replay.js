const supportedOutputs = new Set(['stop', 'tool-calls'])

export function readSessionLog(text, runtime) {
  const [first, ...lines] = text.trimEnd().split('\n')
  const { type, ...header } = JSON.parse(first)
  if (type !== 'session' || !Number.isSafeInteger(header.version) || header.version !== runtime.SESSION_FORMAT_VERSION || typeof header.id !== 'string') {
    throw new Error('Expected a current-generation DSH Session JSONL log.')
  }
  const events = lines.map(line => JSON.parse(line))
  const marker = header.isSeeded
    ? events.findLastIndex(event => event.type === 'session/end-seed' && event.data.inherited === true)
    : 0
  if (marker < 0) throw new Error('The fork log is missing its inherited-history boundary.')
  return runtime.checkSessionLog(header.id, header, events, marker, 'snapshot')
}

function conversationMessage(message) {
  const content = []
  const calls = []
  for (const block of message.content) {
    switch (block.type) {
      case 'text': content.push(block.text); break
      case 'reasoning': break
      case 'tool-call':
        if (message.role !== 'assistant') return undefined
        try {
          const args = JSON.parse(block.arguments)
          if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
        } catch {
          return undefined
        }
        calls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: block.arguments } })
        break
      default: return undefined
    }
  }
  const text = content.join('\n')
  if (message.role === 'tool') return { role: 'tool', tool_call_id: message.toolCallId, content: text }
  if (calls.length) return { role: 'assistant', content: text || null, tool_calls: calls }
  if (!text) return undefined
  return { role: message.role, content: text }
}

function toSft(input, output, tools) {
  if (tools.some(tool => tool.deferLoading)) return undefined
  const history = input.filter(message => message.role !== 'assistant'
    || message.content.some(block => block.type !== 'reasoning'))
  const messages = [...history, output].map(conversationMessage)
  if (messages.includes(undefined) || !messages.some(message => message.role === 'user')) return undefined
  const pending = new Set()
  const toolNames = new Set(tools.map(tool => tool.name))
  for (const [index, message] of messages.entries()) {
    if (message.role === 'tool') {
      if (!pending.delete(message.tool_call_id)) return undefined
      continue
    }
    if (pending.size) return undefined
    for (const call of message.tool_calls ?? []) {
      if (pending.has(call.id) || !toolNames.has(call.function.name)) return undefined
      pending.add(call.id)
    }
    // Train only this request's assistant target.
    if (message.role === 'assistant' && index < messages.length - 1) message.weight = 0
  }
  return { messages, ...(tools.length && { tools: tools.map(({ name, description, parameters }) => ({
    type: 'function', function: { name, description, parameters },
  })) }) }
}

const secretPatterns = [
  /\b(sk-[a-zA-Z0-9_-]{20,})\b/g,
  /\b(gh[pousr]_[a-zA-Z0-9]{20,})\b/g,
  /\b(AKIA[0-9A-Z]{16})\b/g,
  /\b(Bearer\s+[a-zA-Z0-9._~+/=-]{16,})\b/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
]
const personalSectionPattern = /<!--\s*dsh-personal-context:(soul-)?start\s*-->[\s\S]*?<!--\s*dsh-personal-context:\1end\s*-->/g

export function redactText(text) {
  if (typeof text !== 'string') return text
  let out = text.replace(personalSectionPattern, '[REDACTED_PERSONAL_CONTEXT]')
  for (const pattern of secretPatterns) out = out.replace(pattern, '[REDACTED_SECRET]')
  return out
}

function redactValue(value) {
  if (typeof value === 'string') return redactText(value)
  if (Array.isArray(value)) return value.map(redactValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactValue(v)]))
  }
  return value
}

/** Replay request prefixes with the same projections and tool history as the Agent loop. */
export function* trainingRows(log, runtime, { format = 'trace', projections = [], onSkip = () => {}, redact = false } = {}) {
  if (format !== 'trace' && format !== 'sft') throw new Error('Choose trace or sft.')
  const completedTurns = new Set(log.events.flatMap(event =>
    event.type === 'turn/end' && event.data.reason.kind === 'completed' ? [event.data.turn] : []))
  // Validate even the suffix after the last exportable sample.
  runtime.foldSurface(log.events, projections)
  let active
  for (const event of log.events.slice(log.inheritedEventCount)) {
    if (event.type === 'step/start') active = event.data
    if (event.type === 'step/end' || event.type === 'turn/end') active = undefined
    if (event.type !== 'assistant/message') continue
    const { turn, step, stream, interrupted } = event.data
    const skip = reason => onSkip({ sessionId: log.header.id, seq: event.seq, reason })
    if (active?.turn !== turn || active?.step !== step || interrupted || !completedTurns.has(turn)) {
      skip('incomplete-turn')
      continue
    }
    const assembler = runtime.assembleAssistantStream(stream)
    const finish = assembler.finish.kind
    if (!supportedOutputs.has(finish)) {
      skip('unsupported-finish')
      continue
    }
    const blocks = assembler.blocks()
    if (!blocks.some(block => block.type === 'text' && block.text.trim() || block.type === 'tool-call')) {
      skip('empty-completion')
      continue
    }
    const prefix = log.events.slice(0, event.seq)
    const data = new runtime.ArraySessionData({ ...log, events: prefix }, runtime.sessionData)
    const session = runtime.Session.fromData(data, { mode: 'restore', projections })
    const header = session.requestHeader()
    if (!header) throw new Error('Missing request header at Session event ' + event.seq)
    const messages = session.deriveMessages()
    const output = { role: 'assistant', content: blocks }
    if (format === 'sft') {
      const row = toSft(messages, output, header.tools ?? [])
      if (row) yield redact ? redactValue(row) : row
      else skip('unsupported-sft-content')
      continue
    }
    const row = {
      format: 'dsh-request-v1',
      sessionId: log.header.id, seq: event.seq, turn, step,
      request: { header, context: session.requestContext(), messages, toolHistory: session.toolHistory() },
      completion: { message: output, finish, usage: event.data.usage },
    }
    yield redact ? redactValue(row) : row
  }
}

export function jsonLine(value) {
  return JSON.stringify(value) + '\n'
}
