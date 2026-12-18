import { createHash } from 'node:crypto'

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

// Compare DSH's logical request only. Provider-side projections and eviction
// are not observable here. Keep digests in the owning live session only.
export function fingerprint(body, previous) {
  const personal = []
  function strip(text) {
    return text.replace(/<!-- dsh-personal-context:start -->[\s\S]*?<!-- dsh-personal-context:end -->/g, section => {
      personal.push(section)
      return ''
    })
  }
  const system = [strip(body.system ?? '')]
  const history = createHash('sha256')
  let length = 0
  let unchanged = previous?.length === 0
  for (const message of body.messages) {
    if (message.role === 'system') {
      const content = message.content
      system.push(typeof content === 'string' ? strip(content) : content.map(block =>
        block.type === 'text' ? strip(block.text) : block))
      continue
    }
    history.update(JSON.stringify([message.role, message.content])).update('\n')
    if (++length === previous?.length) unchanged = history.copy().digest('hex') === previous.history
  }
  const current = { system: hash(system), personal: hash(personal), tools: hash([body.tools, body.toolHistory]),
    history: history.digest('hex'), length }
  const changes = []
  if (previous) {
    for (const key of ['system', 'personal', 'tools']) {
      if (previous[key] !== current[key]) changes.push(key)
    }
    if (!unchanged) changes.push('history')
    else if (!changes.length) changes.push(length > previous.length ? 'append' : 'stable')
  }
  return { current, changes }
}

export function diagnose(state, request) {
  const previous = state.previous
  if (!previous) return ['first']
  const changes = []
  if (state.compacted) changes.push('compaction')
  if (previous.provider !== request.provider || previous.model !== request.model) changes.push('route')
  if (!previous.prefix || !request.prefix) return changes.length ? changes : ['unknown']
  for (const change of request.prefix.changes) {
    if (changes.length && ['stable', 'append'].includes(change)) continue
    changes.push(change)
  }
  return changes
}

export const signals = ['first', 'compaction', 'route', 'system', 'personal', 'tools', 'history', 'append', 'stable', 'unknown']
