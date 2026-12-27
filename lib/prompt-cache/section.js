export const SECTION_START = '<!-- dsh-personal-context:start -->'
export const SECTION_END = '<!-- dsh-personal-context:end -->'
export const SOUL_START = '<!-- dsh-personal-context:soul-start -->'
export const SOUL_END = '<!-- dsh-personal-context:soul-end -->'

const reservedMarker = /<!--\s*dsh-personal-context:(?:soul-)?(?:start|end)\s*-->/g
const sanitize = text => (text ?? '').replace(reservedMarker, '')
const wrap = (start, text, end) => text ? [start, sanitize(text), end].join('\n\n') : ''

export function stripPersonalSections(text, collect = () => {}) {
  return text.replace(/<!-- dsh-personal-context:(soul-)?start -->[\s\S]*?<!-- dsh-personal-context:\1end -->/g,
    section => { collect(section); return '' })
}

// Ordinary personal chat renders the same locked snapshot in two places.
// Legacy snapshots contain the old rendered Markdown instead of individual fields.
export function personalPromptSections(snapshot) {
  if (!snapshot) return { soul: '', context: '' }
  if ('legacyText' in snapshot) {
    const text = snapshot.legacyText
    const prefix = SECTION_START + '\n\n## Soul\n\n'
    if (!text.startsWith(prefix)) return { soul: '', context: text }
    const end = '\n\n' + SECTION_END
    const body = text.slice(prefix.length, text.endsWith(end) ? -end.length : undefined)
    const next = body.search(/\n\n## (?:User|Memory)\n\n/)
    const soul = next < 0 ? body : body.slice(0, next)
    const context = next < 0 ? '' : body.slice(next + 2)
    return { soul: wrap(SOUL_START, '## Soul\n\n' + soul, SOUL_END), context: wrap(SECTION_START, context, SECTION_END) }
  }
  if (!snapshot.enabled) return { soul: '', context: '' }
  const soul = sanitize(snapshot.soul).trim()
  return {
    soul: wrap(SOUL_START, soul && '## Soul\n\n' + soul, SOUL_END),
    context: promptSection({ ...snapshot, soul: '', agentSoul: '' }),
  }
}

export function promptSection(snapshot) {
  if ('legacyText' in snapshot) return snapshot.legacyText
  if (!snapshot.enabled) return ''
  // The native CLI may already pin the role. Keep approved style in the refreshable context.
  const soul = [snapshot.soul, snapshot.agentSoul].map(value => sanitize(value).trim()).filter(Boolean).join('\n\n')
  const sections = [['Soul', soul], ['User', snapshot.user], ['Memory', snapshot.memory]]
    .map(([label, value]) => [label, sanitize(value).trim()])
    .filter(([, value]) => value.length > 0)
    .map(([label, value]) => '## ' + label + '\n\n' + value)
  // The retired prefix optimization is honored only for older locked snapshots.
  if (snapshot.guidance) {
    if (snapshot.stableGuidance) sections.splice(soul ? 1 : 0, 0, snapshot.guidance)
    else sections.push(snapshot.guidance)
  }
  return sections.length ? [SECTION_START, ...sections, SECTION_END].join('\n\n') : ''
}
