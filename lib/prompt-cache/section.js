export const SECTION_START = '<!-- dsh-personal-context:start -->'
export const SECTION_END = '<!-- dsh-personal-context:end -->'

export function promptSection(snapshot) {
  if ('legacyText' in snapshot) return snapshot.legacyText
  if (!snapshot.enabled) return ''
  // The native CLI may already pin the role. Keep approved style in the refreshable context.
  const soul = [snapshot.soul, snapshot.agentSoul].map(value => value?.trim()).filter(Boolean).join('\n\n')
  const sections = [['Soul', soul], ['User', snapshot.user], ['Memory', snapshot.memory]]
    .map(([label, value]) => [label, value.trim()])
    .filter(([, value]) => value.length > 0)
    .map(([label, value]) => '## ' + label + '\n\n' + value)
  // Older locked snapshots must still render byte-for-byte as admitted.
  if (snapshot.guidance) {
    if (snapshot.stableGuidance) sections.splice(soul ? 1 : 0, 0, snapshot.guidance)
    else sections.push(snapshot.guidance)
  }
  return sections.length ? [SECTION_START, ...sections, SECTION_END].join('\n\n') : ''
}
