import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { observeDelegation as observeInboxRequest, promptDigest } from './agent-delegation.js'
import { readDurableSessionEvents } from './session-observation.js'

export const managedAgentImPath = '/api/dsh-personal-context/agent-im'
const pairingCommand = 'agent.bind'
const pairingLifetime = 10 * 60 * 1000
const agentId = z.uuid()
const pairing = z.object({ digest: z.string(), expiresAt: z.number() })
const destination = z.object({
  chat: z.string(), chatId: z.string(), bot: z.string(), senderId: z.string(), sourceId: z.string(),
})
const profile = z.object({
  pending: pairing.optional(),
  binding: destination.extend({ pairedAt: z.number(), generation: z.uuid() }).optional(),
})
const inbound = destination.extend({
  requestId: z.string(), agentId, sessionId: z.string(), messageKey: z.string(), generation: z.uuid(),
  receivedAt: z.number(), inputDigest: z.string().optional(),
  status: z.enum(['sending', 'queued', 'running', 'replying', 'replied', 'finished', 'failed', 'unknown', 'revoked']),
  messageId: z.string().optional(), turn: z.number().int().optional(), error: z.string().optional(),
})
const domainSpec = {
  name: 'dsh_personal_context_agent_im',
  version: 1,
  layout: 'per-record',
  tables: { profiles: { valueSchema: profile }, messages: { valueSchema: inbound } },
}
const input = z.strictObject({ action: z.enum(['detail', 'pair', 'unbind']), agentId })
const digest = value => createHash('sha256').update(value).digest('hex')
const pendingStatuses = new Set(['sending', 'queued', 'running', 'replying'])

class PairingError extends Error {
  constructor(message, status = 409) {
    super(message)
    this.status = status
  }
}

function eligibleSource(rule, identity) {
  return Boolean(rule?.writable && rule.id === identity.sourceId &&
    (rule.bot === '*' || rule.bot === identity.bot) &&
    (!rule.chats?.length || rule.chats.includes(identity.chatId)) &&
    (!rule.users?.length || rule.users.includes(identity.senderId)))
}

function sameChat(left, right) {
  return left.chat === right.chat && left.chatId === right.chatId && left.bot === right.bot &&
    left.senderId === right.senderId && left.sourceId === right.sourceId
}

function active(item) {
  return item?.enabled === true && item.phase === 'ready' && Boolean(item.sessionId)
}

const handled = (sessionId) => ({ kind: 'handled', by: 'dsh-plugin-agent-plus:agent-im',
  ...(sessionId && { sessions: [sessionId] }) })
const ignored = reason => ({ kind: 'ignored', reason })
const plainText = content => ({ type: 'text', attrs: { content }, children: [] })

/** Pair admitted IM direct conversations with managed agents and publish attributable replies. */
export async function openManagedAgentIm(ctx, managed, enabled = () => true) {
  const domain = await ctx.storageDomain.open(domainSpec)
  const profiles = domain.table('profiles')
  const messages = domain.table('messages')
  const pending = new Set()
  const recent = new Map()
  function remember(key, row) {
    const keys = recent.get(row.agentId) ?? []
    keys.push(key)
    keys.sort((a, b) => messages.get(b).receivedAt - messages.get(a).receivedAt)
    recent.set(row.agentId, keys.slice(0, 10))
  }
  for (const [key, row] of messages.entries()) {
    if (pendingStatuses.has(row.status)) pending.add(key)
    remember(key, row)
  }
  async function saveMessage(key, row) {
    const fresh = !messages.get(key)
    await messages.put(key, row)
    if (fresh) remember(key, row)
    if (pendingStatuses.has(row.status)) pending.add(key)
    else pending.delete(key)
  }
  const lifetime = new AbortController()
  let tail = Promise.resolve()
  let timer
  let checking = false

  function serial(work) {
    const result = tail.then(work)
    tail = result.catch(() => {})
    return result
  }

  function available(im = ctx.get('im')) {
    return typeof im?.send === 'function' && typeof im?.chat === 'function' &&
      typeof im.sources?.get === 'function' && typeof im.sessions?.forChat === 'function' &&
      typeof ctx.get('sessionController')?.prompt === 'function' && typeof ctx.get('sessions')?.flush === 'function'
  }

  function ownerOf(chat) {
    for (const [id, row] of profiles.entries()) {
      if (row.binding?.chat === chat) return { id, binding: row.binding }
    }
  }

  function currentIdentity(im, identity) {
    const chat = im.chat(identity.chat)
    return chat?.ref.type === 'direct' && chat.ref.id === identity.chatId && chat.bot === identity.bot &&
      chat.source === identity.sourceId && eligibleSource(im.sources.get(identity.sourceId), identity)
  }

  function stillBound(im, row) {
    const owner = ownerOf(row.chat)
    const agent = managed.get(row.agentId)
    return enabled() && owner?.id === row.agentId && owner.binding.generation === row.generation &&
      sameChat(owner.binding, row) && active(agent) && agent.sessionId === row.sessionId &&
      currentIdentity(im, row) && im.sessions.forChat(row.chat).length === 0
  }

  async function pairFromIm(im, event, identity) {
    if (!enabled()) return ignored('managed-agent private chat disabled')
    const code = event.message.command.rawInput.trim()
    if (!/^[A-Za-z0-9_-]{22}$/.test(code)) return ignored('invalid managed-agent pairing code')
    const hash = digest(code)
    const now = Date.now()
    const target = [...profiles.entries()].find(([, row]) => row.pending?.expiresAt > now && row.pending.digest === hash)
    if (!target || !active(managed.get(target[0]))) return ignored('managed-agent pairing is absent or expired')
    if (!currentIdentity(im, identity) || ownerOf(identity.chat) || im.sessions.forChat(identity.chat).length > 0) {
      return ignored('the direct conversation already has a route')
    }
    await profiles.put(target[0], { binding: { ...identity, pairedAt: now, generation: randomUUID() } })
    return handled()
  }

  async function claim(im, event, identity, owner) {
    const { message } = event
    if (!sameChat(owner.binding, identity)) return ignored('sender, bot or admitting source differs from pairing')
    if (message.command) return ignored('command is unavailable in a managed-agent direct conversation')
    const agent = managed.get(owner.id)
    if (!active(agent)) return ignored('managed agent has no active fixed conversation')
    if (ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(agent.sessionId)) {
      return ignored('managed-agent conversation is archived')
    }
    const text = message.text.trim()
    if (!text || text.length > 6000) return ignored('managed-agent direct conversations accept text up to 6000 characters')
    const requestId = 'agent-im-' + digest(message.key)
    const saved = messages.get(requestId)
    if (saved) return handled(saved.sessionId)
    const prompt = `[Managed agent IM private chat]\n${text}`
    const row = { ...identity, inputDigest: promptDigest(prompt), requestId, agentId: owner.id, sessionId: agent.sessionId, messageKey: message.key,
      generation: owner.binding.generation, receivedAt: Date.now(), status: 'sending' }
    if (!stillBound(im, row)) return ignored('managed-agent pairing or admission changed')
    await saveMessage(requestId, row)
    try {
      await ctx.get('sessionController').prompt({
        sessionId: row.sessionId, requestId, mode: 'queue',
        content: [{ type: 'text', text: prompt }],
      }, lifetime.signal)
    } catch (error) {
      if (!lifetime.signal.aborted) ctx.logger.warn('IM 私聊请求 %s 投递结果待核对：%s', requestId, String(error))
    }
    // The immutable request ID lets the watcher reconcile acceptance without submitting another input.
    return handled(row.sessionId)
  }

  async function receive(im, event, next) {
    const { message, source } = event
    const isPairing = message.command?.name === pairingCommand
    const direct = message.via === 'platform' && message.addressed && message.sender.self === false &&
      !message.sender.isBot && message.chat.ref.type === 'direct' && !message.thread
    if (!direct) return isPairing ? ignored('pairing requires a direct conversation') : next()
    const identity = { chat: message.chat.key, chatId: message.chat.ref.id, bot: message.chat.bot,
      senderId: message.sender.id, sourceId: message.chat.source }
    if (!enabled() || !eligibleSource(source, identity) || !available(im)) {
      return isPairing || ownerOf(identity.chat) ? ignored('managed-agent direct conversation is not admitted for replies') : next()
    }
    if (isPairing) return serial(() => pairFromIm(im, event, identity))
    return serial(async () => {
      const owner = ownerOf(identity.chat)
      return owner ? claim(im, event, identity, owner) : undefined
    }).then(result => result ?? next())
  }

  async function advance(im, row) {
    const update = (status, facts = {}) => saveMessage(row.requestId, { ...row, ...facts, status })
    if (row.status === 'replying') {
      // The previous process may have published before losing the platform result.
      await update('unknown', { error: '回信结果未知，请在原私聊核对。' })
      return
    }
    if (!stillBound(im, row)) {
      await update('revoked', { error: '私聊已关闭，或绑定、来源、固定会话已变化，已停止回信。' })
      return
    }

    const events = await readDurableSessionEvents(ctx, row.sessionId, lifetime.signal)
    const result = observeInboxRequest(events, row.requestId, row.inputDigest)
    if (!result) {
      if (row.status === 'sending') await update('unknown', { error: '尚未确认输入入队，请核对会话记录。' })
      return
    }
    const { messageId, turn } = result
    const facts = { messageId, turn }
    if (result.status === 'queued' || result.status === 'running') {
      if (row.status !== result.status || row.turn !== turn) await update(result.status, facts)
      return
    }
    if (result.status !== 'completed' || !result.reply) {
      await update(result.status === 'failed' ? 'failed' : 'finished', facts)
      return
    }

    await update('replying', facts)
    if (!stillBound(im, row)) {
      await update('revoked', { ...facts, error: '私聊已关闭，或绑定、来源、固定会话已变化，已停止回信。' })
      return
    }
    try {
      const sent = await im.send(row.chat, plainText(result.reply), {
        operationId: 'reply-' + row.requestId, quote: row.messageKey, signal: lifetime.signal,
      })
      if (sent.status === 'confirmed') await update('replied', facts)
      else if (sent.status === 'failed') await update('failed', { ...facts, error: '平台拒绝了回信。' })
      else await update('unknown', { ...facts, error: '平台未确认完整回信，请在原私聊核对。' })
    } catch (error) {
      if (lifetime.signal.aborted) return
      ctx.logger.warn('IM 私聊请求 %s 的回信结果待核对：%s', row.requestId, String(error))
      await update('unknown', { ...facts, error: '回信结果未知，请在原私聊核对。' })
    }
  }

  function check() {
    const im = ctx.get('im')
    if (checking || !available(im) || lifetime.signal.aborted) return
    const activeRows = [...pending]
    if (!activeRows.length) return
    checking = true
    void serial(async () => {
      for (const key of activeRows) {
        if (lifetime.signal.aborted) return
        const row = messages.get(key)
        if (!row || !pendingStatuses.has(row.status)) continue
        try {
          await advance(im, row)
        } catch (error) {
          if (!lifetime.signal.aborted) ctx.logger.warn('IM 私聊请求 %s 对账失败：%s', key, String(error))
        }
      }
    }).finally(() => { checking = false })
  }

  function start() {
    ctx.inject(['im'], (scope) => {
      scope.on('im/message', (event, next) => receive(scope.im, event, next), { prepend: true })
    })
    timer = setInterval(check, 1000)
    timer.unref()
  }

  function registerRoute(web) {
    const json = (value, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
    web.connection.fetch.register({
      path: managedAgentImPath, methods: ['POST'], requestBody: 'buffered',
      async fetch(http) {
        if (http.headers.get('content-type') !== 'application/json') return json({ error: '请求格式无效。' }, 415)
        const parsed = input.safeParse(await http.json().catch(() => null))
        if (!parsed.success) return json({ error: '请求格式无效。' }, 400)
        const { action, agentId } = parsed.data
        try {
          const agent = managed.get(agentId)
          if (!agent) throw new PairingError('智能体不存在。', 404)
          if (action === 'detail') {
            const row = profiles.get(agentId)
            return json({
              enabled: enabled(), available: enabled() && available(),
              binding: row?.binding && { chat: row.binding.chat, bot: row.binding.bot, pairedAt: row.binding.pairedAt },
              pendingUntil: row?.pending?.expiresAt > Date.now() ? row.pending.expiresAt : undefined,
              items: (recent.get(agentId) ?? []).map(key => messages.get(key))
                .map(({ requestId, receivedAt, status, sessionId, turn, error }) => ({ requestId, receivedAt, status, sessionId, turn, error })),
            })
          }
          return json(await serial(async () => {
            http.signal.throwIfAborted()
            if (action === 'unbind') {
              await profiles.delete(agentId)
              return { bound: false }
            }
            if (!enabled()) throw new PairingError('请先在 Agent Plus 设置中开启智能体 IM 私聊。', 403)
            if (!available() || !active(managed.get(agentId))) {
              throw new PairingError('请启用 IM 插件并打开此智能体的固定会话。')
            }
            if (profiles.get(agentId)?.binding) throw new PairingError('请先解除现有私聊绑定。')
            const code = randomBytes(16).toString('base64url')
            const expiresAt = Date.now() + pairingLifetime
            await profiles.put(agentId, { pending: { digest: digest(code), expiresAt } })
            return { command: '/' + pairingCommand + ' ' + code, expiresAt }
          }))
        } catch (error) {
          if (error instanceof PairingError) return json({ error: error.message }, error.status)
          if (!http.signal.aborted) web.logger.warn('智能体 IM 配对失败：%s', String(error))
          return json({ error: '暂时无法处理 IM 私聊配对。' }, 500)
        }
      },
    })
  }

  return { start, registerRoute, unbind: id => serial(() => profiles.delete(id)), async close() {
    lifetime.abort()
    clearInterval(timer)
    await tail
    await domain.close()
  } }
}
