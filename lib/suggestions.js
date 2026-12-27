const nonPurposeProviders = new Set(['agent-plus-agents', 'agent-plus-codex', 'agent-plus-claude', 'agent-plus-antigravity'])

export const supportsPurposeCalls = (target) => Boolean(target?.provider && target.model && !nonPurposeProviders.has(target.provider))

// User-initiated structured suggestions. Model output is data, never a tool call.
export async function suggest(ctx, system, data, schema, signal) {
  const selection = ctx.get('agentDefaultModel')?.currentSelection()
  const llm = ctx.get('llm')
  if (!supportsPurposeCalls(selection) || !llm) throw new Error('请先配置支持后台分析的标准默认模型。')
  const text = JSON.stringify(data)
  if (Buffer.byteLength(text) > 48000) throw new Error('内容过长，请缩小选择范围。')
  const blocks = new Map()
  let stopped = false
  for await (const chunk of llm.stream({
    provider: selection.provider, model: selection.model, system,
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    maxTokens: 1800, purpose: 'agent-plus-suggestion', signal,
  })) {
    signal.throwIfAborted()
    if (chunk.type === 'block-end' && chunk.block.type === 'text') blocks.set(chunk.index, chunk.block.text)
    if (chunk.type === 'finish') stopped = chunk.reason.kind === 'stop'
  }
  if (!stopped) throw new Error('模型未正常完成。')
  const raw = [...blocks].sort(([a], [b]) => a - b).map(([, value]) => value).join('').trim()
  return schema.parse(JSON.parse(raw.replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1')))
}
