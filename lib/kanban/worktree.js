// DSH owns Git, sandbox policy and the durable working-directory change.
// Never create a second checkout after finding an existing creation record.
export async function prepareWorktree(ctx, agents, row, events, signal) {
  const name = 'kanban-' + row.id
  const recorded = events.findLast(event => event.type === 'plugin:worktree/created')?.data
  const live = () => ctx.get('agents')?.get(row.sessionId)
  if (!live()) {
    const binding = await agents.openAuxiliary(row.agentId, row.id, row.workspaceId)
    if (binding.sessionId !== row.sessionId) throw new Error('执行会话已变化')
  }
  signal.throwIfAborted()
  const agent = live()
  if (!agent) throw new Error('执行会话未加载')
  if (!recorded && row.worktree) throw new Error('缺失原工作树的创建记录')
  if (recorded && (recorded.branch !== name || (row.worktree && recorded.path !== row.worktree.path))) {
    throw new Error('工作树与执行记录不一致')
  }
  const service = ctx.get('worktrees')
  if (!service?.create) throw new Error('未加载 DSH worktree 服务')
  const tree = recorded ?? await service.create(agent, { name }, signal)
  signal.throwIfAborted()
  const cwd = ctx.get('workingDirectory')?.get(agent.session)
  if (tree.branch !== name || !tree.path || (cwd && cwd !== tree.path)) throw new Error('未进入指定工作树')
  return tree
}
