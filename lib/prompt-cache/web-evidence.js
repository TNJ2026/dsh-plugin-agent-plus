// Keep literal excerpts, never generated claims. These strings remain untrusted tool data.
export function source(raw, compare = false) {
  try {
    const u = new URL(raw.replaceAll('&amp;', '&'))
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return
    u.hash = ''
    // Compare attribution-free URLs, keeping article IDs, signed and routing parameters.
    if (compare) {
      for (const key of [...u.searchParams.keys()]) {
        if (/^(?:utm_.*|spm|scm|spss|clickfrom)$/i.test(key)) u.searchParams.delete(key)
      }
      u.search = u.searchParams.toString()
    }
    return u.href
  } catch { return }
}

const short = (s, n) => [...s.replace(/\s+/g, ' ').trim()].slice(0, n).join('')
function excerpt(title, url, body) {
  const date = (title + ' ' + body).match(/(?:20\d\d[年./-])?\d{1,2}月\d{1,2}日|20\d\d[-/.]\d{1,2}[-/.]\d{1,2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{1,2}, 20\d\d/i)
  const facts = body.split(/\n+|(?<=[。！？])|(?<=[.!?])\s+/)
    .map(l => l.trim()).filter(l => l.length >= 14 && !/^(?:!|https?:|\[|#|External |Fetched )/.test(l))
  const fact = facts.find(l => /\d/.test(l)) ?? facts[0] ?? body
  return { title: short(title, 85), date: date?.[0] ?? null, source: source(url) ?? null, excerpt: short(fact, 145) }
}

export function digest(text, meta) {
  if (Array.isArray(meta?.sources) && meta.sources.length) {
    return meta.sources.slice(0, 12).map(s => excerpt(s.title ?? '', s.url, s.snippet ?? ''))
  }
  const results = meta?.url ? [] : text.split(/\n- \[/).slice(1).map(part =>
    /^([^\n]+?)\]\((https?:\/\/[^\s]+?)\) — ([\s\S]*)/.exec(part)).filter(Boolean)
  if (results.length) return results.slice(0, 12).map(([, title, url, snippet]) => excerpt(title, url, snippet))
  const body = text.replace(/^[\s\S]*?External web content follows[^\n]*\n/, '').trim()
  const lines = body.split('\n').map(l => l.trim()).filter(Boolean)
  const title = lines.find(l => !/^(?:!|\[|https?:|WebPage |Source:|Range |External )/.test(l)) ?? ''
  return [excerpt(title, meta?.url ?? /(?:Fetched |Source: )(https?:\/\/\S+)/.exec(text)?.[1], lines.length > 1 ? body.slice(body.indexOf(title) + title.length) : body)]
}

// Only use host metadata from this scheduled run. No network requests to model-generated URLs.
export function recordEvidence(evidence, name, data) {
  const { meta, message } = data
  if (name === 'web_search' && !message.isError) {
    for (const item of meta?.sources ?? []) {
      const key = source(item.url, true)
      if (key && !evidence.has(key)) evidence.set(key, 'search')
    }
  }
  if (name === 'web_fetch') {
    const key = source(meta?.url, true)
    if (key) evidence.set(key, !message.isError && meta.statusCode >= 200 && meta.statusCode < 300 ? 'ok' : 'failed')
  }
}

export function checkCitations(text, evidence) {
  const links = text.matchAll(/<a\b[^>]*?(?<=[\s<])href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))|(?<!!)\[[^\]\n]*\]\((https?:\/\/[^\s)]+)\)/gi)
  const flagged = []
  let total = 0, fetched = 0, searched = 0
  for (const match of links) {
    const raw = match[1] ?? match[2] ?? match[3] ?? match[4]
    if (/^(?:#|\/(?!\/)|\.\/|mailto:)/i.test(raw)) continue
    const status = evidence.get(source(raw, true))
    total++
    if (status === 'ok') fetched++
    else if (status === 'search') searched++
    else flagged.push(total + (status === 'failed' ? ' (fetch failed)' : ' (unverified)'))
  }
  return { total, fetched, searched, flagged }
}
