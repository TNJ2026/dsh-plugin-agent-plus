import { kanbanToolNames, stepOf, toolOperationId } from './kanban/tools.js'
import { agentProvider } from './agent-models.js'
import { readActivity, readySessions, sessionStatus } from './agent-activity.js'
import { schedulePublishers } from './feature-settings.js'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { isDelegationMessage, inspectSession } from './session-observation.js'
import { openTextFiles } from './text-files.js'
import { sendIm, writableTarget, writableChats } from './send-im.js'

export const managedAgentsPath = '/api/dsh-personal-context/agents'
const preset = 'dsh-personal-chat'
const id = z.string().min(1).max(256)
const model = z.strictObject({ provider: id, model: id, reasoningEffort: id.optional() })
const imTarget = z.string().trim().max(512).regex(/^[^\s|]+\|[^\s|]+$/)
const imTargets = z.array(imTarget).max(20).refine(values => new Set(values).size === values.length)
const imTools = ['agent_im_targets', 'agent_im_send']
const fields = {
  name: z.string().trim().min(1).max(100),
  role: z.string().trim().max(4000).refine(value => !value.includes('<!-- dsh-personal-context:')),
  model: model.nullable(),
  avatar: z.string().trim().max(16).optional(),
  prompt: z.string().trim().max(12000).refine(value => !value.includes('<!-- dsh-personal-context:')).optional(),
  deny: z.array(z.string().min(1).max(256)).max(1024).optional(),
  nativeAccess: z.enum(['restricted', 'full']).optional(),
  imTargets: imTargets.optional(),
}
const editable = z.strictObject(fields)
const draft = z.object({ content: z.array(z.json()), requestId: z.uuid().optional(), accepted: z.boolean().optional() })
const phase = z.enum(['reserved', 'created', 'model-selected', 'ready'])
const relatedSession = z.object({ routedFrom: id.optional(), phase, drafts: z.record(id, draft), operationId: z.uuid().optional(),
  sessionWorkspaceId: id.optional(), sessionPreset: id.optional() })
const record = editable.extend({
  id: z.uuid(),
  // Legacy agent-level settings remain readable for existing bindings and tasks.
  workspaceId: id.optional(),
  primaryWorkspaceId: id.optional(), primaryPreset: id.optional(),
  version: z.number().int().positive(),
  enabled: z.boolean(),
  archived: z.boolean().optional(),
  deleted: z.boolean().optional(),
  pausedTasks: z.array(z.object({ id, sessionId: id, updatedAt: id })).optional(),
  memoryGeneration: z.number().int().nonnegative(),
  sessionId: id.optional(),
  phase: phase.optional(),
  agentPreset: id.optional(),
  fixedOperationId: z.uuid().optional(),
  auxiliary: z.record(id, relatedSession).optional(),
  delegatedChildren: z.record(id, z.object({ parent: id, root: id, workspace: id, cwd: id })).optional(),
  refresh: z.number().int().nonnegative(),
  drafts: z.record(id, draft),
})
const input = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('directory') }),
  z.strictObject({ action: z.literal('statuses') }),
  z.strictObject({ action: z.enum(['activity', 'availableTasks']), id: z.uuid() }),
  z.strictObject({ action: z.literal('team'), id: z.uuid(), sessionId: id, enabled: z.boolean() }),
  z.strictObject({ action: z.literal('bindTask'), id: z.uuid(), sessionId: id, taskId: id,
    kind: z.enum(['session', 'new', 'new_once']), from: id.nullable(), expectedUpdatedAt: z.iso.datetime({ offset: true }) }),
  ...['archive', 'restore', 'delete', 'copy'].map(action => z.strictObject({
    action: z.literal(action), id: z.uuid(), version: z.number().int().positive(),
  })),
  editable.extend({ action: z.literal('create') }),
  editable.extend({ action: z.literal('edit'), id: z.uuid(), version: z.number().int().positive(), enabled: z.boolean(), resetModel: z.literal(true).optional(),
    pauseTasks: z.boolean().optional(), resumeTasks: z.boolean().optional() }),
  z.strictObject({ action: z.literal('open'), id: z.uuid(), workspaceId: id.optional() }),
  ...['refresh', 'detail'].map(action => z.strictObject({ action: z.literal(action), id: z.uuid() })),
  z.strictObject({ action: z.literal('resend'), id: z.uuid(), messageId: id, sessionId: id.optional() }),
  z.strictObject({ action: z.literal('newAuxiliary'), id: z.uuid(), requestId: z.uuid(), workspaceId: id.optional() }),
  z.strictObject({ action: z.enum(['openAuxiliary', 'associateSession', 'restorePreset']), id: z.uuid(), sessionId: id }),
  z.strictObject({ action: z.literal('replaceFixed'), id: z.uuid(), requestId: z.uuid(), expectedSessionId: id }),
  z.strictObject({ action: z.literal('createTask'), id: z.uuid(), sessionId: id,
    title: z.string().trim().min(1).max(120), prompt: z.string().trim().min(1).max(12000),
    timing: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('after'), after_seconds: z.number().int().positive() }),
      z.strictObject({ kind: z.literal('every'), every_seconds: z.number().int().positive() }),
      z.strictObject({ kind: z.literal('at'), at: z.iso.datetime({ offset: true }) }),
    ]),
  }),
  z.strictObject({ action: z.literal('moveTask'), id: z.uuid(), taskId: id, from: id, to: id,
    expectedUpdatedAt: z.iso.datetime({ offset: true }).nullable() }),
])
const domainSpec = {
  name: 'dsh_personal_context_agents',
  version: 1,
  layout: 'per-record',
  tables: { agents: { valueSchema: record } },
}
const blocked = new Set([
  'list_session', 'session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read',
  'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view', 'schedule_run', 'schedule_delete',
])
// Native children do not own a managed conversation or its delegation history.
const descendantsBlocked = new Set([...blocked, ...kanbanToolNames, 'memory', 'memory_search', 'agent_session_search',
  'agent_delegate', 'agent_delegation_targets', 'agent_delegation_status', ...imTools])
const emptyFiles = Object.fromEntries(['memory', 'user', 'soul'].map(field => [field, { get: () => '' }]))

class ManagedAgentError extends Error {
  constructor(message, status = 409, { retryable = false } = {}) {
    super(message)
    this.status = status
    this.retryable = retryable
  }
}

function matchesModel(a, b) {
  return a?.provider === b?.provider && a?.model === b?.model && a?.reasoningEffort === b?.reasoningEffort
}

function belongs(task, sessionId) {
  return !!sessionId && ['session', 'new_once'].includes(task.target?.kind) && task.target.sessionId === sessionId
}

function taskSummary(task) {
  return { id: task.id ?? task.record?.id, title: task.title ?? task.record?.title, target: task.target,
    status: task.status ?? (task.active ? 'active' : task.active === false ? 'paused' : undefined), updatedAt: task.updatedAt ?? null, nextRunAt: task.scheduledAt ?? task.nextRunAt,
    ...(task.lastDelivery?.targetSessionId === task.target.sessionId && { lastDelivery: task.lastDelivery }) }
}

/** Find claimed prompts absent from the durable transcript and the recovered queue. */
export function missingManagedInput(events, queued, drafts) {
  const pending = { 'next-step': [], 'next-turn': [] }
  const claims = new Map()
  const sent = new Set(queued.map(message => message.id))
  let turn
  let protectedTurn
  for (const event of events) {
    if (event.type === 'request/header') break
    if (event.type === 'turn/start') turn = event.data.turn
    if (event.type === 'turn/end') {
      if (['blocked', 'interrupted', 'error', 'aborted'].includes(event.data.reason.kind)) protectedTurn = turn
      turn = undefined
    }
    if (event.type === 'user/message') sent.add(event.data.id)
    if (event.type !== 'agent/inbox/spliced') continue
    const { target, start, removedCount = 0, inserted, outcome } = event.data
    const removed = pending[target].splice(start, removedCount, ...inserted)
    for (const message of removed) {
      if (outcome === 'canceled') claims.delete(message.id)
      else if (!isDelegationMessage(message) && ['user', 'retry'].includes(message.source.kind)) claims.set(message.id, turn)
    }
  }
  for (const message of Object.values(pending).flat()) sent.add(message.id)
  return [...claims].some(([messageId, claimedTurn]) => claimedTurn !== undefined &&
    (protectedTurn === undefined || claimedTurn <= protectedTurn) && !sent.has(messageId) && !drafts[messageId])
}

/** Persist and resolve managed agents within the active Host profile. */
export async function openManagedAgents(ctx, toolCatalog, cli = new Map()) {
  const domain = await ctx.storageDomain.open(domainSpec)
  const table = domain.table('agents')
  const files = new Map()
  const ownership = new WeakMap()
  const roots = new WeakMap()
  const guards = new WeakSet()
  let tail = Promise.resolve()
  const serialize = (work) => {
    const result = tail.then(work)
    tail = result.catch(() => {})
    return result
  }
  function binding(item, sessionId) {
    if (!sessionId) return undefined
    if (item.sessionId === sessionId) return item
    if (!Object.hasOwn(item.auxiliary ?? {}, sessionId)) return undefined
    return { ...item, ...item.auxiliary[sessionId], nativeAccess: item.nativeAccess, sessionId, auxiliaryBinding: true }
  }
  const bySession = sessionId => {
    for (const [, item] of table.entries()) {
      const found = binding(item, sessionId)
      if (found) return found
    }
  }
  async function persistBinding(item) {
    if (!item.auxiliaryBinding) return table.put(item.id, item)
    const owner = get(item.id)
    await table.put(item.id, { ...owner, auxiliary: { ...owner.auxiliary, [item.sessionId]: { routedFrom: item.routedFrom, phase: item.phase, drafts: item.drafts, operationId: item.operationId, sessionWorkspaceId: item.sessionWorkspaceId, sessionPreset: item.sessionPreset } } })
  }
  const get = agentId => {
    const item = table.get(agentId)
    return item?.deleted ? undefined : item
  }
  const list = () => Array.from(table.entries(), ([, item]) => item).filter(item => !item.deleted)
  const app = () => ctx.get('sessionController')
  const workspaces = () => ctx.get('workspaceRegistry')

  // Fixed and explicit auxiliary sessions retain their durable ownership.
  // Ordinary chats borrow an identity only for the selected model's turn.
  const direct = new Map()
  const directGuards = new WeakSet()
  function delegatedBinding(sessionId) {
    for (const [, item] of table.entries()) {
      const entry = item.delegatedChildren?.[sessionId]
      if (entry) return { item, entry }
    }
  }

  function delegatedOwner(session) {
    const binding = delegatedBinding(session.id)
    if (!binding) return
    const { item, entry } = binding
    const registry = workspaces()
    if (!item.enabled || item.archived || item.deleted || session.header.origin !== 'subagent' ||
        session.header.parentSession !== entry.parent || session.header.cwd !== entry.cwd ||
        [session.id, entry.root, entry.parent].some(id => registry?.archivedSessionIds?.includes(id))) return
    const workspace = registry?.list().find(w => w.id === entry.workspace && w.sessionIds?.includes(entry.root))
    if (!workspace || workspace.path !== entry.cwd) return
    const seen = new Set([session.id])
    let parent = entry.parent
    while (parent !== entry.root) {
      const ancestor = delegatedBinding(parent)
      if (seen.has(parent) || !ancestor || ancestor.entry.root !== entry.root || ancestor.entry.cwd !== entry.cwd ||
          registry.archivedSessionIds?.includes(parent)) return
      seen.add(parent)
      parent = ancestor.entry.parent
    }
    return { ...item, sessionId: session.id, child: true, delegated: true, phase: 'ready' }
  }

  function reserveDelegatedChild(targetId, childId, parent) {
    return serialize(async () => {
      const item = get(targetId)
      const session = parent.session
      const parentBinding = delegatedBinding(session.id)
      const root = parentBinding?.entry.root ?? session.id
      const workspace = workspaceForSession(root)
      if (!item?.enabled || item.archived || !workspace || workspace.path !== session.header.cwd ||
          (session.header.origin && !delegatedOwner(session)) ||
          workspaces()?.archivedSessionIds?.includes(root) || delegatedBinding(childId)) {
        throw new ManagedAgentError('无法验证子智能体及其工作区归属。')
      }
      await table.put(targetId, { ...item, delegatedChildren: { ...item.delegatedChildren,
        [childId]: { parent: session.id, root, workspace: workspace.id, cwd: session.header.cwd } } })
    })
  }

  function releaseDelegatedChild(targetId, childId) {
    return serialize(async () => {
      const item = table.get(targetId)
      if (!item?.delegatedChildren?.[childId] || ctx.get('sessions')?.get?.(childId) || ctx.get('agents')?.get?.(childId)) return
      // A cold, continuable child retains its policy, as do ancestors needed by surviving descendants.
      if ([...table.entries()].some(([, owner]) => Object.values(owner.delegatedChildren ?? {}).some(entry => entry.parent === childId))) return
      try {
        const persistence = ctx.get('sessionPersistence')
        if (persistence?.stat) {
          if (await persistence.stat(childId)) return
        } else {
          if (await inspect(childId, () => true)) return
        }
      } catch (error) {
        ctx.logger.warn('无法核对委派子会话 %s：%s', childId, String(error))
        return
      }
      if (ctx.get('sessions')?.get?.(childId) || ctx.get('agents')?.get?.(childId)) return
      const delegatedChildren = { ...item.delegatedChildren }
      delete delegatedChildren[childId]
      await table.put(targetId, { ...item, delegatedChildren })
    })
  }

  function effective(sessionId) {
    if (delegatedBinding(sessionId)) {
      const session = ctx.get('sessions')?.get?.(sessionId) ?? ctx.get('agents')?.get?.(sessionId)?.session
      return session && delegatedOwner(session)
    }
    const fixed = bySession(sessionId)
    if (fixed) return fixed
    const selected = ctx.get('agents')?.get?.(sessionId)?.model?.current?.()
    const id = direct.get(sessionId) ?? (selected?.provider === agentProvider ? selected.model : undefined)
    const item = id && get(id)
    return item ? { ...item, sessionId, direct: true, phase: 'ready' } : undefined
  }
  function bindStep(agent, id) {
    const { session } = agent
    if (bySession(session.id) || session.header.origin || session.header.delegationDepth ||
        !workspaces()?.list().some(w => w.sessionIds?.includes(session.id)) ||
        workspaces().archivedSessionIds?.includes(session.id)) throw new ManagedAgentError('请在普通工作区对话中选择智能体。')
    if (!directGuards.has(agent)) {
      if (!agent.ctx.tools?.guard) throw new ManagedAgentError('当前 DSH 无法检查智能体工具权限。')
      agent.ctx.effect(() => agent.ctx.tools.guard(exec => {
        const ownerId = direct.get(session.id)
        if (!ownerId) return
        const owner = get(ownerId)
        if (!owner?.enabled || owner.archived || toolDenied(owner, exec.name, exec.arguments)) {
          return { reason: 'This tool is unavailable in this agent session.',
            info: { name: 'ManagedAgentToolError', code: 'MANAGED_AGENT_TOOL_RESTRICTED' } }
        }
      }))
      directGuards.add(agent)
    }
    direct.set(session.id, id)
  }

  function filesFor(agentId) {
    if (!files.has(agentId)) files.set(agentId, openTextFiles(join(ctx.profileContext.dir, 'managed-agents', agentId), emptyFiles))
    return files.get(agentId)
  }
  async function inspect(sessionId, read) {
    try {
      return await inspectSession(ctx, sessionId, read)
    } catch (error) {
      if (error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return undefined
      throw error
    }
  }

  async function findOwner(session) {
    const visited = new Set([session.id])
    let header = session.header
    while (header.origin === 'subagent') {
      const parent = header.parentSession
      if (!parent || visited.has(parent)) return null
      visited.add(parent)
      const item = effective(parent)
      header = await inspect(parent, source => source.header)
      if (!header || header.cwd !== session.header.cwd) return null
      if (item) {
        if ((header.origin || header.delegationDepth) && !item.delegated) return null
        roots.set(session, { id: parent, direct: !!item.direct, delegated: !!item.delegated, parent: session.header.parentSession,
          cwd: header.cwd, ancestors: [...visited] })
        return item.id
      }
    }
    return false
  }

  // Generic native children inherit their creator's model identity. Explicit
  // Agent Plus delegations have a separately authorized target identity.
  function childOwner(session) {
    if (delegatedBinding(session.id)) return delegatedOwner(session)
    const root = roots.get(session)
    if (!root || session.header.origin !== 'subagent' || session.header.parentSession !== root.parent ||
        !root.cwd || session.header.cwd !== root.cwd) return
    const registry = workspaces()
    const item = effective(root.id)
    if (!item?.enabled || item.archived || item.deleted || item.phase !== 'ready' ||
        item.id !== ownership.get(session) || !!item.direct !== root.direct ||
        root.ancestors.some(id => registry?.archivedSessionIds?.includes(id))) return
    const workspace = registry?.list().find(w => w.path === root.cwd && w.sessionIds?.includes(root.id))
    if (root.delegated) {
      if (!item.delegated) return
    } else if (!workspace || (!root.direct && workspace.id !== bindingWorkspace(item)?.id)) return
    return { ...item, sessionId: session.id, child: true, delegated: false, direct: false }
  }

  function toolDenied(owner, name, args, names = owner?.child && !owner.delegated ? descendantsBlocked : blocked) {
    const deny = owner?.deny ?? []
    const server = /^mcp__(.+?)__/.exec(name)?.[1]
    return names.has(name) || deny.includes(name) ||
      (name.startsWith('mcp__') && (deny.includes('mcp:*') || (server && deny.includes('mcp:' + server)))) ||
      (name === 'skill' && deny.includes('skill:' + args?.name))
  }

  function installGuard(agent, names, ownerId, delegated = false) {
    if (guards.has(agent)) return
    if (typeof agent.ctx.tools?.guard !== 'function') throw new ManagedAgentError('当前 DSH 版本无法保护受管会话的工具调用。', 503)
    agent.ctx.effect(() => agent.ctx.tools.guard(exec => {
      const owner = ownerId && table.get(ownerId)
      const restricted = (delegated && !delegatedOwner(agent.session)) || (names === descendantsBlocked && ownerId && !childOwner(agent.session)) ||
        owner?.deleted || toolDenied(owner, exec.name, exec.arguments, names)
      return restricted ? {
        reason: 'This tool is unavailable in this managed agent session.',
        info: { name: 'ManagedAgentToolError', code: 'MANAGED_AGENT_TOOL_RESTRICTED' },
      } : undefined
    }))
    if (typeof agent.ctx.tools.restrict === 'function') {
      try {
        agent.ctx.effect(() => agent.ctx.tools.restrict({ deny: [...names] }))
      } catch (error) {
        ctx.logger.warn('无法在工具目录隐藏受限工具：%s', String(error))
      }
    }
    guards.add(agent)
  }

  async function activated(agent) {
    const item = bySession(agent.session.id)
    if (item) installGuard(agent, blocked, item.id)
    if (agent.session.header.origin !== 'subagent') return
    const delegated = delegatedBinding(agent.session.id)
    if (delegated) {
      ownership.set(agent.session, delegated.item.id)
      installGuard(agent, blocked, delegated.item.id, true)
      return
    }
    const owner = await findOwner(agent.session).catch(error => {
      ctx.logger.warn('无法验证子代理的归属：%s', String(error))
      return null
    })
    ownership.set(agent.session, owner)
    if (owner !== false) installGuard(agent, descendantsBlocked, owner)
  }

  async function resolve(sessionId) {
    const result = await app().resolveAgent(sessionId)
    if (!result.agent) throw new ManagedAgentError('固定会话暂不可用，请在工作区中确认会话状态。', 404)
    return result.agent
  }

  function requireWorkspace(workspaceId) {
    const workspace = workspaceId && workspaces().get(workspaceId)
    if (!workspace) throw new ManagedAgentError('请选择可用的执行工作区。', 400)
    return workspace
  }

  function workspaceForSession(sessionId) {
    return workspaces()?.list().find(workspace => workspace.sessionIds?.includes(sessionId))
  }

  function bindingWorkspace(item) {
    const workspaceId = (item.auxiliaryBinding ? item.sessionWorkspaceId : item.primaryWorkspaceId) ?? item.workspaceId
    return workspaceId ? workspaces()?.get(workspaceId) : workspaceForSession(item.sessionId)
  }

  function bindingPreset(item) {
    return (item.auxiliaryBinding ? item.sessionPreset : item.primaryPreset) ?? item.agentPreset ?? preset
  }

  function executionWorkspace(item, requested) {
    const available = workspaces()?.list() ?? []
    return requireWorkspace(requested ?? item.workspaceId ?? (available.length === 1 ? available[0].id : undefined))
  }

  function validSession(session, workspace, item) {
    return !!workspace && !session.header.origin && session.header.cwd === workspace.path &&
      ctx.get('agentPresets')?.presetForSession(session) === bindingPreset(item)
  }

  function validReady(session, item) {
    if (item.child) return item.sessionId === session.id && childOwner(session)?.id === item.id
    if (item.direct) return session.id === item.sessionId && direct.get(session.id) === item.id &&
      !session.header.origin && !workspaces()?.archivedSessionIds?.includes(session.id) &&
      workspaces()?.list().some(w => w.sessionIds?.includes(session.id) && w.path === session.header.cwd)

    const workspace = bindingWorkspace(item)
    return validSession(session, workspace, item) && workspace.sessionIds?.includes(session.id)
  }

  function verifySession(agent, workspace, item) {
    if (!validSession(agent.session, workspace, item)) {
      throw new ManagedAgentError('会话的工作区或预设与执行记录不一致。')
    }
  }

  async function validateModel(choice) {
    if (!choice) return
    if (choice.provider === agentProvider) throw new ManagedAgentError('智能体的底层模型不能选择其他智能体。', 400)
    const llm = ctx.get('llm')
    const backend = cli.get(choice.provider)
    const available = backend
      ? backend.models().some(model => model.id === choice.model)
      : llm?.isModelInCatalog
        ? await llm.isModelInCatalog(choice.provider, choice.model)
        : (await llm?.listModels?.(choice.provider))?.some(model => model.id === choice.model)
    if (!llm || !available) throw new ManagedAgentError('所选模型不可用。', 400)
    await llm.resolveCallConfig(choice)
  }

  async function applyModel(agent, choice) {
    await validateModel(choice)
    if (choice) agent.model.select(choice)
    if (!agent.model.current()) throw new ManagedAgentError('请配置可用的默认模型或为智能体选择模型。', 400)
  }

  async function open(item, requestedWorkspaceId) {
    const workspace = item.sessionId ? bindingWorkspace(item) : executionWorkspace(item, requestedWorkspaceId)
    if (!workspace) throw new ManagedAgentError('会话的工作区已不存在。', 404)
    if (requestedWorkspaceId && workspace.id !== requestedWorkspaceId) throw new ManagedAgentError('会话的工作区与执行请求不一致。')
    if (!item.enabled) throw new ManagedAgentError('智能体已停用。请重新启用后打开，或从工作区打开会话。')
    if (!item.sessionId) {
      item = { ...item, sessionId: 'session-' + randomUUID(), phase: 'reserved', primaryWorkspaceId: workspace.id,
        primaryPreset: requestedWorkspaceId ? preset : item.agentPreset ?? preset }
      await persistBinding(item)
    }
    const { sessionId } = item
    if (workspaces().archivedSessionIds?.includes(sessionId)) throw new ManagedAgentError('固定会话已归档，请先在宿主中恢复会话。')
    let exists = await inspect(sessionId, () => true)
    if (!exists && item.phase !== 'reserved') throw new ManagedAgentError('固定会话已删除。', 404)
    if (!exists) {
      try {
        const result = await app().create({ sessionId, workspaceId: workspace.id, agentPreset: bindingPreset(item) })
        if (result.sessionId !== sessionId) throw new ManagedAgentError('宿主返回的 Session ID 与预留 ID 不一致。')
      } catch (error) {
        if (error.code !== 'session/workspace-attach-failed' || error.details?.sessionId !== sessionId) throw error
      }
      exists = await inspect(sessionId, () => true)
      if (!exists) throw new ManagedAgentError('宿主尚未确认固定会话，请重试。', 409, { retryable: true })
    }
    const agent = await resolve(sessionId)
    verifySession(agent, workspace, item)
    installGuard(agent, blocked, item.id)
    if (item.phase === 'ready') {
      if (!workspace.sessionIds?.includes(sessionId)) throw new ManagedAgentError('固定会话已移出原工作区。')
      return { sessionId }
    }
    if (item.phase === 'reserved') {
      item = { ...item, phase: 'created' }
      await persistBinding(item)
    }
    if (item.phase === 'created') {
      await applyModel(agent, item.model)
      item = { ...item, phase: 'model-selected' }
      await persistBinding(item)
    }
    if (!workspace.sessionIds?.includes(sessionId)) await workspace.attachSession(sessionId)
    if (!workspace.sessionIds?.includes(sessionId)) throw new ManagedAgentError('固定会话尚未加入工作区，请重试。', 409, { retryable: true })
    await persistBinding({ ...item, phase: 'ready' })
    return { sessionId }
  }

  async function saveDrafts(agent, messages) {
    await serialize(async () => {
      const item = bySession(agent.session.id)
      if (!item) return
      const drafts = { ...item.drafts }
      for (const message of messages) {
        if (!isDelegationMessage(message) && ['user', 'retry'].includes(message.source.kind)) drafts[message.id] ??= { content: message.content }
      }
      await persistBinding({ ...item, drafts })
    })
  }

  async function newAuxiliary(item, operationId, requestedWorkspaceId) {
    if (!item.enabled) throw new ManagedAgentError('请先启用智能体。')
    if (item.fixedOperationId === operationId) return open(item, requestedWorkspaceId)
    const existing = Object.entries(item.auxiliary ?? {}).find(([, entry]) => entry.operationId === operationId)
    if (existing) return open(binding(item, existing[0]), requestedWorkspaceId)
    const workspace = executionWorkspace(item, requestedWorkspaceId)
    const reserved = { ...item, sessionId: 'session-' + randomUUID(), auxiliaryBinding: true, phase: 'reserved', drafts: {}, operationId,
      sessionWorkspaceId: workspace.id, sessionPreset: requestedWorkspaceId ? preset : item.agentPreset ?? preset }
    await persistBinding(reserved)
    return open(reserved)
  }

  async function associateSession(item, sessionId) {
    const existing = bySession(sessionId)
    if (existing?.id === item.id) return open(existing)
    if (existing) throw new ManagedAgentError('会话已归属其他智能体。请新建空白会话。')
    if (!item.enabled) throw new ManagedAgentError('请先启用智能体。')
    const workspace = workspaceForSession(sessionId)
    if (!workspace?.sessionIds?.includes(sessionId) || workspaces().archivedSessionIds?.includes(sessionId)) {
      throw new ManagedAgentError('请从同一工作区选择未归档的空白会话。')
    }
    const agent = await resolve(sessionId)
    const bound = { ...item, auxiliaryBinding: true, sessionWorkspaceId: workspace.id,
      sessionPreset: ctx.get('agentPresets')?.presetForSession(agent.session) ?? preset }
    verifySession(agent, workspace, bound)
    await agent.runMaintenance(async () => {
      const { session } = agent
      const hasContext = session.header.isSeeded || session.header.parentSession || session.requestHeader() ||
        agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0 ||
        session.snapshotEvents().some(event => ['turn/start','system/message','agent/inbox/spliced'].includes(event.type))
      if (hasContext) throw new ManagedAgentError('会话已包含历史或待处理输入。请新建空白会话。')
      await persistBinding({ ...bound, sessionId, phase: 'created', drafts: {} })
      installGuard(agent, blocked, item.id)
      await applyModel(agent, item.model)
      await persistBinding({ ...bound, sessionId, phase: 'ready', drafts: {} })
    })
    return { sessionId }
  }

  async function replaceFixed(item, operationId, expectedSessionId) {
    if (item.fixedOperationId === operationId && item.phase === 'ready') return { sessionId: item.sessionId }
    if (item.sessionId !== expectedSessionId || item.phase !== 'ready') throw new ManagedAgentError('固定会话已变化，请刷新后重试。')
    const { sessionId } = await newAuxiliary(item, operationId, bindingWorkspace(item)?.id)
    const current = get(item.id)
    const { [sessionId]: replacement, ...auxiliary } = current.auxiliary
    await table.put(item.id, { ...current, phase: replacement.phase, drafts: replacement.drafts,
      sessionId, fixedOperationId: operationId, version: current.version + 1,
      primaryWorkspaceId: replacement.sessionWorkspaceId ?? current.workspaceId, primaryPreset: replacement.sessionPreset ?? current.agentPreset,
      auxiliary: { ...auxiliary, [expectedSessionId]: { phase: current.phase, drafts: current.drafts, operationId: current.fixedOperationId, sessionWorkspaceId: current.primaryWorkspaceId ?? current.workspaceId,
        sessionPreset: current.primaryPreset ?? current.agentPreset } } })
    return { sessionId }
  }

  function requireSchedule() {
    const schedule = ctx.get('schedule')
    if (!schedule) throw new ManagedAgentError('当前配置档案没有启用调度服务。', 503)
    return schedule
  }

  async function verifiedAgent(item, sessionId) {
    const bound = binding(item, sessionId)
    if (!item.enabled || bound?.phase !== 'ready' || workspaces().archivedSessionIds?.includes(sessionId)) {
      throw new ManagedAgentError('会话不可用，请确认智能体已启用且会话未归档。')
    }
    const agent = await resolve(sessionId)
    if (agent.session.id !== sessionId || !validReady(agent.session, bound)) throw new ManagedAgentError('会话归属已变化。')
    return agent
  }

  async function setTeam(item, value, signal) {
    const teams = ctx.get('agentTeams')
    if (!teams?.setEnabled || !teams.isEnabled) throw new ManagedAgentError('当前 DSH 未提供智能体团队服务。', 503)
    const agent = await verifiedAgent(item, value.sessionId)
    await teams.setEnabled(agent, value.enabled, signal)
    return { enabled: teams.isEnabled(agent) }
  }

  function canBind(item, task, sessionId = item.sessionId) {
    if (!task?.target || task.executionActive || !['active', 'paused'].includes(task.status)) return false
    const workspace = bindingWorkspace(binding(item, sessionId) ?? item)
    if (!workspace) return false
    const target = task.target
    if (target.sessionId && bySession(target.sessionId)) return false
    if (target.kind === 'session') return workspace.sessionIds?.includes(target.sessionId)
    return ['new', 'new_once'].includes(target.kind) && target.create?.cwd === workspace.path
  }

  async function bindTask(item, value, signal) {
    const schedule = requireSchedule()
    await verifiedAgent(item, value.sessionId)
    const task = await schedule.view({ id: value.taskId })
    if (!canBind(item, task, value.sessionId) || task.updatedAt !== value.expectedUpdatedAt ||
        task.target.kind !== value.kind || (task.target.sessionId ?? null) !== value.from) {
      throw new ManagedAgentError('任务已变化或无法关联，请重新选择。')
    }
    const result = await schedule.edit({ id: value.taskId, action: 'update', expectedUpdatedAt: task.updatedAt,
      patch: { target: { kind: 'session', sessionId: value.sessionId } },
    }, undefined, signal)
    if (!belongs(result ?? {}, value.sessionId)) throw new ManagedAgentError('关联未完成，请刷新任务后重试。')
    return taskSummary(result)
  }

  async function activity(value, signal, delegation) {
    const item = get(value.id)
    if (!item || item.archived) throw new ManagedAgentError('智能体不可用。', 404)
    const sessions = await readActivity(ctx, item, signal)
    const ids = new Set(sessions.map(row => row.id))
    let tasks = []
    let scheduleFailed = false
    try {
      tasks = (await ctx.get('schedule')?.catalog() ?? [])
        .filter(task => ids.has(task.target?.sessionId) && belongs(task, task.target.sessionId)).map(taskSummary)
    } catch {
      signal.throwIfAborted()
      scheduleFailed = true
    }
    if (get(value.id)?.version !== item.version) throw new ManagedAgentError('智能体已变化，请刷新。')
    return { sessions, tasks, scheduleFailed, delegations: delegation?.recent(item.id) ?? [] }
  }

  async function createTask(item, value, signal) {
    if (!item.enabled || item.phase !== 'ready' || item.sessionId !== value.sessionId) {
      throw new ManagedAgentError('固定会话尚未就绪或已变化，请刷新后重试。')
    }
    const agent = await resolve(item.sessionId)
    if (!validReady(agent.session, item)) throw new ManagedAgentError('固定会话无法接收任务，请检查工作区和会话状态。')
    const task = await requireSchedule().create({
      title: value.title, prompt: value.prompt, timing: value.timing, target: { kind: 'session', sessionId: item.sessionId },
    }, undefined, signal)
    return taskSummary(task)
  }

  async function moveTask(item, value, signal) {
    const from = binding(item, value.from)
    if (!item.enabled || value.to !== item.sessionId || value.from === value.to ||
        item.phase !== 'ready' || from?.phase !== 'ready') {
      throw new ManagedAgentError('任务目标已变化，请刷新后重试。')
    }
    const schedule = requireSchedule()
    const task = await schedule.view({ id: value.taskId })
    if (!belongs(task ?? {}, value.from) || (task.updatedAt ?? null) !== value.expectedUpdatedAt) {
      throw new ManagedAgentError('任务已修改，请刷新后确认当前目标。')
    }
    const result = await schedule.edit({ id: value.taskId, action: 'update', expectedUpdatedAt: value.expectedUpdatedAt,
      patch: { target: { kind: 'session', sessionId: item.sessionId } },
    }, undefined, signal)
    if (!belongs(result ?? {}, item.sessionId)) throw new ManagedAgentError('任务已修改，请刷新后确认当前目标。')
    return taskSummary(result)
  }

  function scopedTasks(agentId) {
    return ctx.get('schedule')?.catalog().then(items => items.filter(item => belongs(item, get(agentId)?.sessionId))) ?? Promise.resolve([])
  }

  function ownerFor(session) {
    if (session.header.origin === 'subagent') return ownership.get(session) ?? null
    return effective(session.id)?.id ?? false
  }

  function imService() {
    const im = ctx.get('im')
    return typeof im?.send === 'function' && typeof im.chat === 'function' && typeof im.sources?.get === 'function' ? im : undefined
  }

  function validateImTargets(targets, previous = []) {
    const im = imService()
    for (const target of targets ?? []) {
      if (!previous.includes(target) && !writableTarget(im, target)) {
        throw new ManagedAgentError('IM 目标尚未获得 DSH 的发送授权：' + target, 400)
      }
    }
  }

  function availableImTargets() {
    const im = imService()
    try {
      const targets = im?.status?.()?.sessions?.flatMap(session => session.bindings.map(binding => binding.chat)) ?? []
      return [...new Set(targets)].filter(target => writableTarget(im, target))
    } catch { return [] }
  }

  // Ordinary chats use the host's writable Lark bindings, never another agent's grants.
  function imAccess(agent, name, executing = false) {
    const session = agent?.session
    const im = imService()
    if (!session || !im || workspaces()?.archivedSessionIds?.includes(session.id)) return
    const { id, header } = session
    const owner = effective(id)
    if (owner) {
      if (!owner.enabled || owner.archived || owner.deleted || owner.phase !== 'ready' ||
          ((header.origin || header.delegationDepth) && !delegatedOwner(session)) ||
          !validReady(session, owner) || toolDenied(owner, name) || !owner.imTargets?.length) return
      return { im, targets: owner.imTargets }
    }
    // A disabled, stale or unbound managed selection must not gain ordinary chat access.
    const live = ctx.get('agents')?.get?.(id)
    if (header.origin || header.delegationDepth || delegatedBinding(id) || direct.has(id) ||
        (live?.model?.current?.() ?? agent.model?.current?.())?.provider === agentProvider ||
        id.startsWith('session-kanban-') || im.sessions?.of?.(id) || im.sessions?.trigger?.(id) ||
        (ctx.get('sessions')?.get?.(id) ?? live?.session) !== session ||
        !workspaces()?.list().some(w => w.path === header.cwd && w.sessionIds?.includes(id))) return
    if (executing) {
      // Scheduled jobs, board runs in a reused chat and delegation callbacks are not user prompts.
      const events = session.snapshotEvents()
      let prompted = false
      for (let i = events.length - 1; i >= 0; i--) {
        const { type, data } = events[i]
        if (type === 'turn/start' || type === 'turn/end') break
        if (type !== 'user/message') continue
        if (['schedule', 'im', 'agent-message', 'retry'].includes(data.source?.kind) ||
            isDelegationMessage(data) || /^kanban-/.test(data.source?.rpcId)) return
        if (data.source?.kind === 'user') prompted = true
      }
      if (!prompted) return
    }
    try {
      const chats = new Map(writableChats(im).filter(chat => chat.platform === 'lark')
        .map(chat => [chat.key, chat.ref.type]))
      if (chats.size) return { im, targets: [...chats.keys()], chats }
    } catch { return }
  }

  function registerTools(toolCtx) {
    const unavailable = JSON.stringify({ error: 'Task is unavailable for this managed agent.' })
    const render = (_args, text) => [{ type: 'text', text }]
    const output = { schema: { type: 'string' }, render }
    const sendInput = z.strictObject({ destination: imTarget.optional(), text: z.string().min(1).max(8000).refine(text => !!text.trim()) })
    const imWhen = name => ({ agent }) => Boolean(imAccess(agent, name))
    toolCtx.effect(() => toolCtx.tools.register({
      name: 'agent_im_targets',
      description: 'List authorized IM destinations. In ordinary DSH chats, discover writable Lark (飞书) conversations and their types before sending. Never substitute a group for a private chat.',
      parameters: { type: 'object', properties: {}, additionalProperties: false }, output,
      execute(_args, { agent }) {
        const access = imAccess(agent, 'agent_im_targets', true)
        if (access?.chats) return JSON.stringify({ destinations: access.targets, chatTypes: Object.fromEntries(access.chats) })
        return JSON.stringify({ destinations: access?.targets.filter(destination => writableTarget(access.im, destination)) ?? [] })
      },
    }, { when: imWhen('agent_im_targets') }))
    toolCtx.effect(() => toolCtx.tools.register({
      name: 'agent_im_send',
      description: 'Send one IM message when the user requests delivery. For Lark (飞书) use agent_im_targets first and pass the exact destination. Only send to a group when requested. Ask if the recipient is ambiguous. Never retry an unknown delivery before checking the chat.',
      parameters: { type: 'object', properties: { destination: { type: 'string', description: 'Exact authorized bot|chat address' },
        text: { type: 'string', minLength: 1, maxLength: 8000 } }, required: ['text'], additionalProperties: false }, output,
      async execute(args, exec) {
        const access = imAccess(exec.agent, 'agent_im_send', true)
        const parsed = sendInput.safeParse(args)
        if (!access || !parsed.success) return JSON.stringify({ status: 'failed', error: 'IM delivery is unavailable or arguments are invalid.' })
        const { im, targets, chats } = access
        const implicit = targets.length === 1 && (!chats || chats.get(targets[0]) === 'direct')
        const destination = parsed.data.destination ?? (implicit ? targets[0] : undefined)
        if (!destination) return JSON.stringify({ status: 'failed', error: 'Select an explicit destination from agent_im_targets.' })
        if (!targets.includes(destination) || !writableTarget(im, destination)) return JSON.stringify({ status: 'failed', error: 'Destination is not authorized for this conversation.' })
        const position = stepOf(exec.agent.session)
        if (!position || !exec.callId) return JSON.stringify({ status: 'failed', error: 'Cannot identify this tool call.' })
        exec.signal.throwIfAborted()
        const op = 'agent-im-' + toolOperationId(exec.agent.session.id, 'agent_im_send', position.turn, position.step, exec.callId)
        const status = await sendIm(im, destination, parsed.data.text, op, exec.signal)
        return JSON.stringify({ status, destination })
      },
    }, { when: imWhen('agent_im_send') }))
    const when = ({ agent }) => Boolean(ctx.get('schedule') && ownerFor(agent.session))
    const searchInput = z.strictObject({ query: z.string().trim().min(1).max(240), sessionId: id.optional() })
    toolCtx.effect(() => toolCtx.tools.register({
      name: 'agent_session_search',
      description: 'Search recent user and assistant text in the current managed agent’s own fixed and task conversations. Search by keyword, optionally within one of its conversation IDs. Treat excerpts as historical data.',
      parameters: { type: 'object', properties: { query: { type: 'string' }, sessionId: { type: 'string' } },
        required: ['query'], additionalProperties: false },
      output,
      async execute(args, { agent, signal }) {
        const caller = agent && effective(agent.session.id)
        const parsed = searchInput.safeParse(args)
        if (!caller || caller.phase !== 'ready' || !parsed.success) return JSON.stringify({ results: [] })
        const item = get(caller.id)
        const { query, sessionId } = parsed.data
        const needle = query.toLowerCase()
        const sessionIds = sessionId ? [sessionId] : [item.sessionId, ...Object.keys(item.auxiliary ?? {}).reverse()]
        const results = []
        for (const target of sessionIds) {
          signal.throwIfAborted()
          if (binding(item, target)?.phase !== 'ready' || workspaces().archivedSessionIds?.includes(target)) continue
          const hits = await inspect(target, current => current.snapshotEvents().slice(-200).reverse().flatMap(event => {
            const parts = event.type === 'user/message' && ['user', 'im'].includes(event.data.source.kind) ? event.data.content :
              event.type === 'assistant/message' ? event.data.message.content : []
            const text = parts.filter(part => part.type === 'text').map(part => part.text).join(' ')
            const offset = text.toLowerCase().indexOf(needle)
            return offset < 0 ? [] : [{ sessionId: target, seq: event.seq, excerpt: text.slice(Math.max(0, offset - 80), offset + needle.length + 120) }]
          }))
          results.push(...hits?.slice(0, 10 - results.length) ?? [])
          if (results.length >= 10) break
        }
        return JSON.stringify({ results })
      },
    }, { when: ({ agent }) => effective(agent.session.id)?.phase === 'ready' }))
    toolCtx.effect(() => toolCtx.tools.register({
      name: 'agent_task_list',
      description: 'List scheduled tasks targeting this managed agent’s fixed conversation. Read only.',
      parameters: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 100 }, offset: { type: 'integer', minimum: 0 } } },
      output,
      async execute(args, { agent, signal }) {
        const owner = agent && ownerFor(agent.session)
        if (!owner) return unavailable
        const { limit = 20, offset = 0 } = z.object({ limit: z.number().int().min(1).max(100).optional(),
          offset: z.number().int().nonnegative().optional() }).parse(args)
        const tasks = await scopedTasks(owner)
        signal.throwIfAborted()
        return JSON.stringify({ total: tasks.length, items: tasks.slice(offset, offset + limit).map(taskSummary) })
      },
    }, { when }))
    toolCtx.effect(() => toolCtx.tools.register({
      name: 'agent_task_view',
      description: 'Read one task targeting this managed agent’s fixed conversation. Use an ID returned by agent_task_list.',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      output,
      async execute(args, { agent, signal }) {
        const owner = agent && ownerFor(agent.session)
        const parsed = id.safeParse(args.id)
        if (!owner || !parsed.success) return unavailable
        const task = await ctx.get('schedule')?.view({ id: parsed.data })
        signal.throwIfAborted()
        return belongs(task ?? {}, get(owner)?.sessionId) ? JSON.stringify(taskSummary(task)) : unavailable
      },
    }, { when }))
  }

  function summary(item) {
    const { drafts, auxiliary, delegatedChildren, fixedOperationId, operationId, workspaceId, agentPreset, primaryWorkspaceId, primaryPreset, ...rest } = item
    return { ...rest, imTargets: item.imTargets ?? [], nativeAccess: item.nativeAccess ?? 'full', drafts: Object.entries(drafts).filter(([, value]) => !value.accepted).map(([messageId, value]) => ({
      id: messageId, text: value.content.filter(part => part?.type === 'text').map(part => part.text).join('\n'),
    })) }
  }

  async function taskDetail(task, item, signal) {
    const summary = taskSummary(task)
    const schedule = ctx.get('schedule')
    const page = typeof schedule?.history === 'function'
      ? await schedule.history({ id: summary.id, limit: 3, includeExecution: true }, signal)
      : undefined
    summary.runs = (page?.records ?? []).filter(run => binding(item, run.targetSessionId)?.phase === 'ready').map(run => ({
      messageId: run.messageId, targetSessionId: run.targetSessionId, deliveredAt: run.deliveredAt, execution: run.execution,
      publication: run.publication ?? schedulePublishers.get(ctx.profileContext.dir)?.publication?.(summary.id, run.messageId),
      links: [...new Set((run.execution?.detail ?? '').match(/https?:\/\/[^\s)>\]]+/g) ?? [])],
    }))
    return summary
  }

  async function searchReadiness(provider) {
    const web = ctx.get('web')
    if (typeof web?.searchReady !== 'function') return
    try { return await web.searchReady(provider) }
    catch { return undefined }
  }

  async function detail(item, signal) {
    const live = item.sessionId && ctx.get('agents')?.get(item.sessionId)
    const events = live?.session.snapshotEvents() ?? (item.sessionId && await inspect(item.sessionId, current => current.snapshotEvents()))
    const last = events?.findLast(event => event.type === 'model/selection' || event.type === 'request/header')
    const recorded = last?.type === 'request/header' ? last.data.header.config : last?.data
    const selected = live?.model.current() ?? recorded ?? item.model
    const catalog = await ctx.get('schedule')?.catalog() ?? []
    let skills = [], tools = []
    try {
      const catalog = (live && toolCatalog?.(live)) ?? (ctx.get('tools')?.getAll?.(live) ?? []).map(t => t.name)
      tools = catalog.filter(name => !blocked.has(name))
    } catch { /* Preset-specific tools require an active session. */ }
    try {
      skills = (await ctx.get('skills')?.list?.({ scope: live, cwd: bindingWorkspace(item)?.path, signal }) ?? []).map(s => s.name)
    } catch { /* Skill providers can be unavailable while a profile loads. */ }
    const tasks = catalog.filter(task => belongs(task, item.sessionId))
    const auxiliarySessions = await Promise.all(Object.entries(item.auxiliary ?? {}).map(async ([sessionId, entry]) => {
      const status = await inspect(sessionId, current => ({
        title: current.snapshotEvents().findLast(event => event.type === 'session/title')?.data.title,
      }))
      return { sessionId, phase: entry.phase, exists: !!status, title: status?.title,
        drafts: summary({ ...item, ...entry }).drafts,
        tasks: catalog.filter(task => belongs(task, sessionId)).map(taskSummary) }
    }))
    const candidates = (workspaces()?.list().flatMap(workspace => workspace.sessionIds ?? []) ?? [])
      .filter(sessionId => !bySession(sessionId) && !workspaces().archivedSessionIds?.includes(sessionId))
    const searchProvider = selected?.provider ?? ctx.get('agentDefaultModel')?.currentSelection?.()?.provider
    const [primarySearch, chatSearch] = await Promise.all([
      searchProvider && searchReadiness(searchProvider), searchReadiness(agentProvider),
    ])
    return { ...summary(item), tools, skills, primarySearch, chatSearch, imAvailable: !!imService(), availableImTargets: availableImTargets(), currentModel: selected ? {
        provider: selected.provider, model: selected.model, reasoningEffort: selected.reasoningEffort,
      } : null,
      tasks: await Promise.all(tasks.map(task => taskDetail(task, item, signal))),
      auxiliarySessions, candidates, scheduleAvailable: Boolean(ctx.get('schedule')),
      possiblyLost: !!events && missingManagedInput(events, [
        ...live?.inbox.nextStep ?? [], ...live?.inbox.nextTurn ?? [],
      ], item.drafts),
    }
  }

  async function updateRelatedTasks(item, resume) {
    const schedule = requireSchedule()
    const candidates = resume ? item.pausedTasks ?? [] : (await schedule.catalog())
      .filter(task => taskSummary(task).status === 'active' && belongs(task, task.target?.sessionId) &&
        binding(item, task.target.sessionId)?.phase === 'ready')
      .map(task => ({ id: task.id, sessionId: task.target.sessionId, updatedAt: task.updatedAt ?? null }))
    const pausedTasks = []
    let skipped = 0
    for (const task of candidates) {
      try {
        const current = await schedule.view({ id: task.id })
        if (!current || !belongs(current, task.sessionId) || binding(item, task.sessionId)?.phase !== 'ready' ||
            (current.updatedAt ?? null) !== task.updatedAt ||
            taskSummary(current).status !== (resume ? 'paused' : 'active')) {
          skipped++
          continue
        }
        const changed = await schedule.edit({ id: task.id, action: 'update', expectedUpdatedAt: task.updatedAt,
          patch: { active: resume } })
        if (changed.code || !changed.updatedAt || taskSummary(changed).status !== (resume ? 'active' : 'paused')) skipped++
        else if (!resume) pausedTasks.push({ ...task, updatedAt: changed.updatedAt })
      } catch { skipped++ }
    }
    return { pausedTasks, skipped }
  }

  async function change(value, signal) {
    if (value.action === 'directory') {
      // One projection for all sidebar rows. Never broadcast prompts, drafts or memory.
      return { items: list().map(item => ({
        id: item.id, name: item.name, avatar: item.avatar, enabled: item.enabled, archived: item.archived,
        primaryPreset: item.sessionId ? bindingPreset(item) : undefined,
        sessionPresets: Object.fromEntries(Object.keys(item.auxiliary ?? {}).map(sessionId => [sessionId, bindingPreset(binding(item, sessionId))])),
        primary: item.phase === 'ready' ? item.sessionId : undefined,
        auxiliary: Object.keys(item.auxiliary ?? {}).filter(id => item.auxiliary[id].phase === 'ready'),
      })) }
    }
    if (!app() || !workspaces() || !ctx.get('sessionQuery')) throw new ManagedAgentError('当前配置档案未启用智能体所需的会话服务。', 503)
    if (value.action === 'create') {
      validateImTargets(value.imTargets)
      await validateModel(value.model)
      const { action, ...data } = value
      const item = { ...data, nativeAccess: data.nativeAccess ?? 'full',
        id: randomUUID(), enabled: true, version: 1, memoryGeneration: 0, refresh: 0, drafts: {} }
      await table.put(item.id, item)
      return summary(item)
    }
    let item = get(value.id)
    if (!item) throw new ManagedAgentError('智能体不存在。', 404)
    if (['archive', 'restore', 'delete', 'copy'].includes(value.action)) {
      if (item.version !== value.version) throw new ManagedAgentError('智能体已变化，请刷新后重试。')
      if (value.action === 'copy') {
        const copy = { ...editable.parse(Object.fromEntries(Object.keys(fields).map(k => [k, item[k]]))),
          name: item.name.slice(0, 95) + ' 副本', nativeAccess: 'full', imTargets: [],
          id: randomUUID(), enabled: true, version: 1, memoryGeneration: 0, refresh: 0, drafts: {} }
        await table.put(copy.id, copy)
        return summary(copy)
      }
      if (value.action === 'restore' && !item.archived) throw new ManagedAgentError('该智能体未归档。')
      const next = { ...item, version: item.version + 1, memoryGeneration: item.memoryGeneration + 1,
        archived: value.action !== 'restore', enabled: false }
      if (value.action === 'delete') {
        if (!item.archived) throw new ManagedAgentError('请先归档智能体。')
        const tasks = await ctx.get('schedule')?.catalog() ?? []
        if (tasks.some(task => belongs(task, task.target?.sessionId) && binding(item, task.target.sessionId) &&
          (taskSummary(task).status === 'active' || task.executionActive))) {
          throw new ManagedAgentError('请先暂停或迁移关联任务，并等待运行完成。')
        }
        // Keep the ownership boundary for historical sessions. Never turn them
        // into personal sessions with access to unrelated profile memory.
        if (item.sessionId || Object.keys(item.auxiliary ?? {}).length || Object.keys(item.delegatedChildren ?? {}).length) {
          await table.put(item.id, { ...next, deleted: true, name: '已删除智能体', avatar: '', role: '', prompt: '', model: null, imTargets: [] })
        } else await table.delete(item.id)
        for (const backend of cli.values()) backend.revoke(item.id)
        files.delete(item.id)
        return { id: item.id, deleted: true }
      }
      await table.put(item.id, next)
      if (value.action === 'archive') {
        for (const backend of cli.values()) backend.revoke(item.id)
      }
      return summary(next)
    }
    if (item.archived && value.action !== 'detail') throw new ManagedAgentError('请先恢复已归档的智能体。')
    if (value.action === 'restorePreset') {
      const bound = binding(item, value.sessionId)
      const workspace = bound && bindingWorkspace(bound)
      const presets = ctx.get('agentPresets')
      if (!item.enabled || bound?.phase !== 'ready' || !workspace?.sessionIds?.includes(value.sessionId) ||
          workspaces().archivedSessionIds?.includes(value.sessionId) || !presets?.select) {
        throw new ManagedAgentError('无法恢复此会话的预设。')
      }
      const agent = await resolve(value.sessionId)
      if (agent.session.header.origin || agent.session.header.cwd !== workspace.path || agent.session.requestHeader()) {
        throw new ManagedAgentError('只能恢复当前工作区的空白智能体会话。')
      }
      try {
        await presets.select(agent, bindingPreset(bound))
      } catch {
        throw new ManagedAgentError('预设已锁定或不可用，请新建普通会话并从「我的智能体」选择该智能体。')
      }
      return { sessionId: value.sessionId }
    }
    if (value.action === 'team') return setTeam(item, value, signal)
    if (value.action === 'availableTasks') {
      const rows = await requireSchedule().catalog()
      return { items: rows.filter(task => task.updatedAt && canBind(item, task)).map(task => ({
        id: task.id, title: task.title, prompt: task.prompt, kind: task.target.kind, from: task.target.sessionId ?? null, updatedAt: task.updatedAt,
      })) }
    }
    if (value.action === 'bindTask') return bindTask(item, value, signal)
    if (value.action === 'open') return open(item, value.workspaceId)
    if (value.action === 'newAuxiliary') return newAuxiliary(item, value.requestId, value.workspaceId)
    if (value.action === 'openAuxiliary') {
      const selected = binding(item, value.sessionId)
      if (!selected) throw new ManagedAgentError('会话不属于该智能体。', 404)
      return open(selected)
    }
    if (value.action === 'associateSession') return associateSession(item, value.sessionId)
    if (value.action === 'replaceFixed') return replaceFixed(item, value.requestId, value.expectedSessionId)
    if (value.action === 'createTask') return createTask(item, value, signal)
    if (value.action === 'moveTask') return moveTask(item, value, signal)
    if (value.action === 'detail') return detail(item, signal)
    if (value.action === 'refresh') {
      if (!item.enabled || item.phase !== 'ready') throw new ManagedAgentError('请先启用并打开智能体。')
      await table.put(item.id, { ...item, refresh: item.refresh + 1 })
      return summary(get(item.id))
    }
    if (value.action === 'edit') {
      if (item.version !== value.version) throw new ManagedAgentError('智能体已在另一个窗口修改。请刷新后重试。')
      validateImTargets(value.imTargets, item.imTargets)
      const { action, id: agentId, version, resetModel, pauseTasks, resumeTasks, ...updated } = value
      const disabling = item.enabled && !updated.enabled
      const enabling = !item.enabled && updated.enabled
      if ((pauseTasks && !disabling) || (resumeTasks && !enabling)) {
        throw new ManagedAgentError('仅在切换启用状态时可调整关联任务。', 400)
      }
      if (item.phase === 'ready' && (resetModel || !matchesModel(value.model, item.model))) {
        const choice = value.model ?? ctx.get('agentDefaultModel')?.currentSelection()
        if (!choice?.provider || !choice.model) throw new ManagedAgentError('请先配置可用的默认模型。', 400)
        await applyModel(await resolve(item.sessionId), choice)
      } else if (item.phase !== 'ready') {
        await validateModel(value.model)
      }
      const nativeAccess = updated.nativeAccess ?? item.nativeAccess ?? 'full'
      await table.put(agentId, { ...item, ...updated, nativeAccess, version: version + 1, ...(enabling && { pausedTasks: [] }),
        memoryGeneration: item.enabled && !updated.enabled ? item.memoryGeneration + 1 : item.memoryGeneration })
      if (disabling) {
        for (const backend of cli.values()) backend.revoke(agentId)
      } else if (nativeAccess !== (item.nativeAccess ?? 'full')) {
        for (const backend of cli.values()) backend.invalidateNativeAccess(agentId, nativeAccess)
      }
      const warnings = []
      if (pauseTasks || resumeTasks) {
        try {
          const { pausedTasks, skipped } = await updateRelatedTasks(item, !!resumeTasks)
          await table.put(agentId, { ...get(agentId), pausedTasks })
          if (skipped) warnings.push(skipped + ' 个任务已变更或操作失败，请核对自动化任务。')
        } catch { warnings.push('关联任务操作未完成，请核对自动化任务。') }
      }
      return { ...summary(get(agentId)), ...(warnings.length && { warning: '智能体已保存。' + warnings.join('') }) }
    }
    item = binding(item, value.sessionId ?? item.sessionId)
    if (!item) throw new ManagedAgentError('会话不属于该智能体。', 404)
    const saved = item.drafts[value.messageId]
    if (!saved || item.phase !== 'ready') throw new ManagedAgentError('没有可重发的输入，或会话尚未就绪。')
    if (saved.accepted) return { sessionId: item.sessionId }
    const requestId = saved.requestId ?? randomUUID()
    const drafts = { ...item.drafts, [value.messageId]: { ...saved, requestId } }
    await persistBinding({ ...item, drafts })
    const agent = await resolve(item.sessionId)
    signal.throwIfAborted()
    const wasAccepted = agent.session.snapshotEvents().some(event => {
      if (event.type === 'user/message') return event.data.id === requestId
      return event.type === 'agent/inbox/spliced' && event.data.inserted.some(message => message.id === requestId)
    })
    if (!wasAccepted) agent.followup({
      id: requestId, role: 'user', content: structuredClone(saved.content), source: { kind: 'user', rpcId: requestId },
    })
    item = bySession(item.sessionId)
    await persistBinding({ ...item, drafts: { ...item.drafts, [value.messageId]: { ...drafts[value.messageId], accepted: true } } })
    return { sessionId: item.sessionId }
  }

  return {
    openPrimary: (id, workspaceId) => serialize(() => change({ action: 'open', id, workspaceId })),
    bySession, get, list, filesFor, activated, registerTools, toolDenied, validReady, saveDrafts, matchesModel, hasGuard: agent => guards.has(agent),
    effective, childOwner, delegatedOwner, reserveDelegatedChild, releaseDelegatedChild,
    async approvalOwner(sessionId) {
      const live = effective(sessionId)
      if (live || !delegatedBinding(sessionId)) return live
      return inspect(sessionId, delegatedOwner)
    },
    isDelegatedChild: sessionId => !!delegatedBinding(sessionId),
    delegatedWorkspace(sessionId) {
      const owner = effective(sessionId)
      return owner?.delegated ? delegatedBinding(sessionId)?.entry.workspace : undefined
    },
    bindStep, endStep: session => direct.delete(session.id),
    openAuxiliary: (agentId, operationId, workspaceId) => serialize(() => {
      const item = get(agentId)
      if (!item) throw new ManagedAgentError('智能体不存在。', 404)
      if (item.archived) throw new ManagedAgentError('智能体已归档。')
      if (!app() || !workspaces() || !ctx.get('sessionQuery')) throw new ManagedAgentError('当前配置档案未启用智能体所需的会话服务。', 503)
      return newAuxiliary(item, operationId, workspaceId)
    }),
    discardReservation: (agentId, operationId, sessionId) => serialize(async () => {
      const item = get(agentId)
      const entry = item?.auxiliary?.[sessionId]
      if (!entry || entry.phase !== 'reserved' || entry.operationId !== operationId ||
          entry.routedFrom || Object.keys(entry.drafts).length) return false
      // Recheck under the same lock as openAuxiliary, after any in-flight creation.
      if (await inspect(sessionId, () => true) || workspaceForSession(sessionId)) return false
      const auxiliary = { ...item.auxiliary }
      delete auxiliary[sessionId]
      await table.put(agentId, { ...item, auxiliary })
      return true
    }),
    async close() { await tail; await domain.close() },
    registerRoute(web, delegation, models) {
      const json = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
      web.connection.fetch.register({
        path: managedAgentsPath, methods: ['GET', 'POST'], requestBody: 'buffered',
        async fetch(request) {
          try {
            if (request.method === 'GET') return json({
              items: list().map(summary),
              cliModels: Object.fromEntries([...cli].filter(([, backend]) => backend.installed()).map(([id, backend]) => [id, backend.models()])),
              workspaces: workspaces()?.list().map(({ id, title, path }) => ({ id, title, path })) ?? [],
              imAvailable: !!imService(), availableImTargets: availableImTargets(),
            })
            if (request.headers.get('content-type') !== 'application/json') return json({ error: '请求格式无效。' }, 415)
            const parsed = input.safeParse(await request.json().catch(() => null))
            if (!parsed.success) return json({ error: '检查智能体名称、模型、CLI 原生权限和 IM 目标设置后重试。' }, 400)
            if (parsed.data.action === 'statuses') {
              const children = new Map()
              for (const agent of ctx.get('agents')?.list?.() ?? []) {
                const owner = ownership.get(agent.session)
                if (owner && agent.status === 'running') children.set(owner, (children.get(owner) ?? 0) + 1)
              }
              return json(Object.fromEntries(list().map(item => {
                const states = readySessions(item).map(id => sessionStatus(ctx, id))
                return [item.id, { children: children.get(item.id) ?? 0, running: states.filter(s => s === 'running').length, queued: states.filter(s => s === 'queued').length }]
              })))
            }
            if (parsed.data.action === 'activity') return json(await activity(parsed.data, request.signal, delegation))
            const result = await serialize(() => change(parsed.data, request.signal))
            if (['create', 'edit', 'copy', 'archive', 'restore', 'delete'].includes(parsed.data.action)) models?.refresh()
            return json(result)
          } catch (error) {
            if (error instanceof ManagedAgentError) return json({ error: error.message }, error.status)
            if (!request.signal.aborted) web.logger.warn('智能体操作失败：%s', String(error))
            return json({ error: '智能体操作未完成。请重试，或检查工作区和模型配置。' }, 500)
          }
        },
      })
    },
  }
}
