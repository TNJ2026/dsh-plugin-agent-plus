export function writableTarget(im, destination) {
  if (!im || !destination) return false
  try {
    const chat = im.chat(destination)
    const source = chat && im.sources.get(chat.source)
    return !!(chat?.key === destination && chat.ref?.id && source?.writable === true &&
      (source.bot === '*' || source.bot === chat.bot) &&
      (!source.chats?.length || source.chats.includes(chat.ref.id)))
  } catch { return false }
}

// Bindings and source permissions can be revoked independently.
export function writableChats(im) {
  if (!im?.send || !im.status) return []
  const status = im.status()
  const bots = new Map(status.bots.map(bot => [bot.id, bot.platform]))
  const chats = new Map()
  for (const record of status.sessions) {
    for (const { chat: key, writable } of record.bindings) {
      if (writable !== true || chats.has(key) || key.length > 512 || !/^[^\s|]+\|[^\s|]+$/.test(key) || !writableTarget(im, key)) continue
      const chat = im.chat(key)
      if (bots.has(chat.bot) && key === chat.bot + '|' + chat.ref.id) {
        chats.set(key, { key, bot: chat.bot, ref: chat.ref, platform: bots.get(chat.bot) })
      }
    }
  }
  return [...chats.values()]
}

// Keep confirmed failures distinct from an ambiguous receipt.
export async function sendIm(im, destination, body, op, signal) {
  if (!im?.send) return 'failed'
  try {
    const result = await im.send(destination, body, { operationId: op, ...(signal && { signal }) })
    return result.status === 'confirmed' ? 'sent' : result.status === 'failed' ? 'failed' : 'unknown'
  } catch (error) {
    return error.name === 'ImError' && ['access', 'unavailable'].includes(error.code) ? 'failed' : 'unknown'
  }
}
