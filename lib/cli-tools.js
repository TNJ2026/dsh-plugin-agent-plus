export const cliToolDefaults = { cliMaxToolCalls: 1024, cliMaxToolQueries: 1024, cliGenerationTimeoutSeconds: 1800 }

// A turn spans multiple DSH steps. Keep IDs unique across both budgets, even for
// rejected requests, and bound catalog-only loops independently of execution.
export function toolGuard(label, config = cliToolDefaults) {
  const { cliMaxToolCalls = cliToolDefaults.cliMaxToolCalls, cliMaxToolQueries = cliToolDefaults.cliMaxToolQueries } = config
  const seen = new Set()
  let queries = 0
  return request => {
    if (seen.has(request.callId)) throw new Error(`${label} 工具请求 ID 重复。`)
    if (request.tool === 'dsh_tools') {
      if (queries >= cliMaxToolQueries) throw new Error(`${label} 单轮工具查询已达上限（${cliMaxToolQueries} 次）。`)
      queries++
    } else if (seen.size - queries >= cliMaxToolCalls) {
      throw new Error(`${label} 单轮工具调用已达上限（${cliMaxToolCalls} 次）。`)
    }
    seen.add(request.callId)
  }
}

// Dynamic tool declarations persist with the Codex thread. Resolve the actual
// DSH catalog at each step so permission changes never require a new thread.
export const dynamicTools = [
  {
    type: 'function', name: 'dsh_tools',
    description: 'List currently available DSH tools with an empty name, or get the full input schema of a named tool before using dsh_call.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false },
  },
  {
    type: 'function', name: 'dsh_call',
    description: 'Request one DSH tool. Provide its exact name and a JSON-encoded object matching its input schema. DSH handles permissions and approvals.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, args: { type: 'string' } },
      required: ['name', 'args'], additionalProperties: false },
  },
]

export function toolReply(text, success = true) {
  return { success, contentItems: [{ type: 'inputText', text }] }
}

export function resolveTool(request, tools, denied) {
  const input = request.arguments
  const error = text => ({ reply: toolReply(text, false) })
  if (!input || typeof input.name !== 'string') return error('Invalid DSH tool name.')
  const tool = tools.find(entry => entry.name === input.name)
  if (request.tool === 'dsh_tools' && !input.name) {
    return { reply: toolReply(JSON.stringify(tools.filter(t => !denied(t.name)).map(t => t.name))) }
  }
  if (!tool || denied(tool.name)) return error('Tool unavailable. Check dsh_tools and respect DSH permissions.')
  if (request.tool === 'dsh_tools') {
    const { name, description, parameters } = tool
    return { reply: toolReply(JSON.stringify({ name, description, parameters })) }
  }
  if (request.tool !== 'dsh_call' || typeof input.args !== 'string') return error('Invalid DSH call.')
  let args
  try { args = JSON.parse(input.args) } catch {}
  if (!args || typeof args !== 'object' || Array.isArray(args)) return error('Expected a JSON object.')
  if (denied(tool.name, args)) return error('Tool unavailable. Respect DSH permissions.')
  // Allocate a DSH-local identity. A server-supplied id must never select a
  // historical tool result, including one in a different Codex turn.
  return { block: { type: 'tool-call', name: tool.name, arguments: JSON.stringify(args), id: crypto.randomUUID() } }
}

export function toolResult(messages, pending, extra) {
  const row = messages.find(m => m.role === 'tool' && m.toolCallId === pending)
  if (!row) throw new Error('DSH 工具结果缺失，已停止当前模型请求。')
  const text = row.content.map(part => part.type === 'text' ? part.text : '[non-text output omitted]').join('\n')
  return toolReply([text || '(empty result)', extra].filter(Boolean).join('\n\n'), !row.isError)
}
