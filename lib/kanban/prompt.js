import { promptDigest } from '../agent-delegation.js'

// One token per UTF-8 byte is deliberately conservative for byte-level BPE.
// Reserve space for a fresh session's system instructions, tools and response.
export async function modelBudget(ctx, choice, sessionId, signal) {
  const agent = sessionId && ctx.get('agents')?.get(sessionId)
  const selected = agent?.model?.current() ?? choice ?? ctx.get('agentDefaultModel')?.currentSelection()
  const model = selected && { provider: selected.provider, model: selected.model }
  const info = model && await ctx.get('llm')?.resolveModelInfo?.(model.provider, model.model, signal)
  const window = info?.context?.contextWindow
  if (!window) return { model, method: 'unchecked' }
  const session = agent?.session
  const header = session?.requestHeader?.()
  const bytes = value => value == null ? 0 : Buffer.byteLength(JSON.stringify(value))
  const service = ctx.get('systemPrompt')
  // Preview the same scoped providers as the agent loop. Never append the
  // proposed system updates or mutate the target session's model history.
  const assembly = agent && service?.assemble && await service.assemble({
    agent, scope: agent, session, signal, modelSelection: selected,
  })
  const messages = session?.deriveMessages?.()
  const system = assembly ? bytes(assembly.systemUpdates?.(false)?.map(update => update.message) ?? assembly.sections) +
    bytes(assembly.contexts) + bytes(assembly.variables) : Math.max(8192, bytes(header?.system))
  const tools = assembly ? bytes(assembly.tools) : Math.max(8192, bytes(header?.tools))
  const context = bytes(messages)
  const reply = selected.maxTokens ?? info.defaultMaxTokens ?? 4096
  const overhead = system + tools + context + reply
  return { model, method: 'utf8-bytes', window, overhead, available: window - overhead,
    basis: assembly ? 'assembly' : 'reserve', system, tools, context, reply }
}

export function measure(prompt, budget, maxChars) {
  const chars = Array.from(prompt).length
  const tokens = Buffer.byteLength(prompt)
  const error = chars > maxChars ? '超过字符上限' : tokens > budget.available ? '超过 Token 预算' : undefined
  return { ...budget, chars, tokens, error }
}

export function freezePrompt(task, parents, comments, budget, maxChars, original, attachments) {
  const review = task.reviewContext ?? (original && { title: original.title, body: original.body, summary: original.candidate.summary })
  const required = [
    ['标题和执行说明', '看板任务 ' + task.id + ' · ' + task.title +
      (task.requireHumanReview
        ? '\n必须使用 kanban_request_review 提交候选摘要，等待人工批准。不能自行完成。无法继续用 kanban_block 说明原因。请使用上述任务 ID。'
        : '\n完成后用 kanban_complete 提交摘要，需要人工审阅用 kanban_request_review 提交候选摘要，无法继续用 kanban_block 说明原因。请使用上述任务 ID。')],
    ['正文', task.body],
    ['附件', attachments?.length && '只读附件（名称与存储路径）\n' + attachments.join('\n')],
    ['审阅内容', review && '原任务：' + review.title + '\n' + review.body + '\n候选摘要：' + review.summary],
    ['退回意见', task.feedback && '最近退回意见\n' + task.feedback],
    ...parents.map(parent => ['父任务摘要', '父任务 ' + parent.title + '\n' + parent.summary]),
  ]
  let base = ''
  for (const [name, value] of required) {
    if (!value) continue
    base += (base ? '\n\n' : '') + value
    const { error } = measure(base, budget, maxChars)
    if (error) return { error: name + error }
  }
  const unique = [...new Set([...(task.lastFailure ? [task.lastFailure] : []), ...comments.map(row => row.body).reverse()])].filter(body => body !== task.feedback)
  const render = count => [base, count && '评论\n' + unique.slice(0, count).reverse().join('\n\n'),
    count < unique.length && '已省略 ' + (unique.length - count) + ' 条评论，可用 kanban_show 查看。'].filter(Boolean).join('\n\n')
  // Size whole comments incrementally so long histories do not stall the board queue.
  let count = 0
  let { chars, tokens } = measure(base, budget, maxChars)
  let fitting = 0
  for (const body of unique) {
    const extra = (count ? '\n\n' : '\n\n评论\n') + body
    chars += Array.from(extra).length
    tokens += Buffer.byteLength(extra)
    if (chars > maxChars || tokens > budget.available) break
    count++
    const omitted = unique.length - count
    const tail = omitted ? '\n\n已省略 ' + omitted + ' 条评论，可用 kanban_show 查看。' : ''
    if (chars + Array.from(tail).length <= maxChars && !(tokens + Buffer.byteLength(tail) > budget.available)) fitting = count
  }
  const prompt = render(fitting)
  const estimate = measure(prompt, budget, maxChars)
  if (estimate.error) return { error: '评论省略提示' + estimate.error }
  return { prompt, inputDigest: promptDigest(prompt), estimate }
}
