import { writableChats } from '../send-im.js'
import { digest } from './store.js'

const platforms = { lark: 'Lark', qq: 'QQ', feishu: '飞书' }
const types = { direct: '私聊', group: '群聊', channel: '频道' }

// Only labels and opaque IDs leave the board. Resolve addresses again at creation and delivery.
export function notificationTargets(ctx, managed) {
  function authorized(agentId, key) {
    if (!agentId) return true
    const item = managed.get(agentId)
    return item?.enabled && !item.archived && item.imTargets?.includes(key) &&
      !item.deny?.includes('agent_im_send') && !item.deny?.includes('agent_im_targets')
  }

  function list(actor) {
    const agentId = actor?.agentId ?? (actor?.sessionId && managed.effective?.(actor.sessionId)?.id)
    let chats
    try { chats = writableChats(ctx.get('im')) } catch { return [] }
    const labels = new Map()
    try {
      for (const bot of ctx.get('imConnector')?.list() ?? []) labels.set(bot.satoriId, bot.label)
    } catch { /* Connector labels are optional for native bots. */ }
    const targets = chats.filter(chat => authorized(agentId, chat.key)).map(({ key, bot, ref, platform }) => {
      const name = [platforms[platform] ?? platform, labels.get(bot), ref.name].filter(Boolean).join(' · ')
      return { id: digest(key), label: name + ' ' + (types[ref.type] ?? '会话'), destination: key, agentId }
    })
    const names = new Set()
    const duplicates = new Set()
    for (const { label } of targets) {
      if (names.has(label)) duplicates.add(label)
      names.add(label)
    }
    for (const target of targets) {
      if (duplicates.has(target.label)) target.label += ' · ' + target.id.slice(0, 6)
    }
    return targets
  }
  function canDeliver(row) {
    return authorized(row.notificationAgentId, row.destination) &&
      list().some(target => target.destination === row.destination)
  }
  return { list, canDeliver }
}
