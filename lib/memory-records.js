import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'

export const memoryDelimiter = '\n§\n'
export const memorySeparator = /(\r?\n[ \t]*§[ \t]*\r?\n)/
const recordMarker = /^<!-- dsh-memory-record:([A-Za-z0-9_-]+) -->\r?\n/
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/)
export const originSchema = z.strictObject({
  sessionId: z.string(),
  messageId: z.string().optional(),
  excerpt: z.string().max(160).optional(),
})
const recordMetadata = z.object({
  version: z.literal(1),
  hash: hashSchema,
  id: z.union([z.uuid(), z.string().regex(/^manual-[a-f0-9]{64}(?:-\d+)?$/)]),
  onDemand: z.boolean().optional(),
  importance: z.number().int().min(1).max(3).optional(),
  expires: z.iso.date().optional(),
  source: z.enum(['chat', 'review', 'manual']).optional(),
  approvedAt: z.number().int().optional(),
  approvalId: z.uuid().optional(),
  appliesWhen: z.string().max(240).optional(),
  origin: originSchema.optional(),
  history: z.array(z.object({ fingerprint: hashSchema, approvedAt: z.number().int().optional() })).optional(),
})

function fingerprint(content) {
  return createHash('sha256').update(content).digest('hex')
}

export function memoryRecords(text) {
  const seenManual = new Map()
  return text.split(memorySeparator).flatMap((part, index) => {
    if (index % 2 || !part.trim()) return []
    const marker = recordMarker.exec(part.trimStart())
    let metadata
    if (marker) {
      try {
        const decoded = JSON.parse(Buffer.from(marker[1], 'base64url').toString('utf8'))
        const parsed = recordMetadata.safeParse(decoded)
        if (parsed.success) metadata = parsed.data
      } catch {
        // An invalid marker can be repaired in an external editor.
      }
    }
    const content = (metadata ? part.trimStart().slice(marker[0].length) : part).trim()
    if (!content) return []
    const hash = fingerprint(content)
    if (!metadata) {
      const count = (seenManual.get(hash) ?? 0) + 1
      seenManual.set(hash, count)
      return [{ id: count === 1 ? 'manual-' + hash : `manual-${hash}-${count}`, content }]
    }
    if (metadata.hash !== hash) {
      // An external edit invalidates the evidence but retains the read mode.
      return [{ id: metadata.id, content, onDemand: metadata.onDemand === true }]
    }
    const { version, hash: savedHash, ...record } = metadata
    return [{ ...record, content }]
  })
}

export function recordMarkdown(record) {
  const { content, ...metadata } = record
  if (record.id.startsWith('manual-') && !record.approvedAt && !record.onDemand && !record.importance && !record.expires && !record.source) return content
  const data = Buffer.from(JSON.stringify({ ...metadata, version: 1, hash: fingerprint(content) })).toString('base64url')
  return `<!-- dsh-memory-record:${data} -->\n${content}`
}

function similarity(a, b) {
  if (a.includes(b) || b.includes(a)) return Math.min(a.length, b.length) / Math.max(a.length, b.length)
  const pairs = value => new Set(Array.from({ length: value.length - 1 }, (_, i) => value.slice(i, i + 2)))
  const left = pairs(a), right = pairs(b)
  return 2 * [...left].filter(pair => right.has(pair)).length / (left.size + right.size || 1)
}

// Map edited text entries back to existing records. Exact entries match first,
// then unambiguous textual edits. A deletion or insertion must never transfer
// metadata by position. Returns one { previous, exact } per content.
export function alignMemoryEdits(records, contents) {
  const unused = new Set(records)
  const matches = contents.map(content => {
    const match = records.find(row => unused.has(row) && row.content === content)
    if (match) unused.delete(match)
    return match
  })
  const candidates = contents.map((content, index) => matches[index] ? [] :
    [...unused].map(row => ({ row, score: similarity(content, row.content) }))
      .filter(({ score }) => score >= 0.5).sort((a, b) => b.score - a.score))
  return contents.map((content, index) => {
    if (matches[index]) return { previous: matches[index], exact: true }
    const [best, second] = candidates[index]
    const previous = best && (!second || best.score > second.score) &&
      !candidates.some((others, i) => i !== index && others.some(candidate =>
        candidate.row === best.row && candidate.score >= best.score))
      ? best.row : undefined
    return { previous, exact: false }
  })
}

// Plain-text IDs belong to the original content and may be regenerated if it is re-added.
// Remember which ID a new record replaces so recall history can follow it.
const replacedIds = new WeakMap()
export const replacedId = record => replacedIds.get(record)
function persistentId(previous) {
  return previous && !previous.id.startsWith('manual-') ? previous.id : randomUUID()
}
function withReplacedId(record, previous) {
  if (previous && previous.id !== record.id) replacedIds.set(record, previous.id)
  return record
}

// A plain entry has no marker metadata and is written back as bare text.
export const isPlainRecord = record => recordMarkdown(record) === record.content

export function editedRecord(content, previous) {
  return withReplacedId({
    id: persistentId(previous), content, onDemand: previous?.onDemand ?? false,
    importance: previous?.importance ?? 2, expires: previous?.expires, appliesWhen: previous?.appliesWhen,
    source: 'manual', approvedAt: Date.now(),
  }, previous)
}

export function approvedRecord(request, proposal, previous) {
  const approvedAt = Date.now()
  const history = previous ? [...(previous.history ?? []), {
    fingerprint: fingerprint(previous.content),
    ...(previous.approvedAt && { approvedAt: previous.approvedAt }),
  }].slice(-20) : []
  return withReplacedId({
    id: persistentId(previous),
    content: request.content,
    onDemand: request.on_demand ?? previous?.onDemand ?? false,
    approvedAt,
    ...(previous?.importance && { importance: previous.importance }),
    ...(previous?.expires && { expires: previous.expires }),
    ...(proposal.source && { source: proposal.source }),
    ...(proposal.id && { approvalId: proposal.id }),
    ...((request.applies_when ?? previous?.appliesWhen) && { appliesWhen: request.applies_when ?? previous.appliesWhen }),
    ...((proposal.origin ?? previous?.origin) && { origin: proposal.origin ?? previous.origin }),
    ...(history.length && { history }),
  }, previous)
}

const segmenter = new Intl.Segmenter(['zh', 'en'], { granularity: 'word' })
const normalized = (value) => value.normalize('NFKC').toLowerCase().trim()
const stopWords = new Set('a an the and or but in on at to of for from by with as is are was were be been being it its this that these those what which who how when where why do does did can could should would will have has had i me my you your we our they their he she his her today please'.split(' '))
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const terms = text => new Set(Array.from(segmenter.segment(text))
  .filter(({ segment, isWordLike }) => isWordLike && segment.length > 1 && !stopWords.has(segment))
  .map(({ segment }) => segment))

// Strip only common English endings from whole tokens. Keep a minimum stem
// length so unrelated compounds (such as data/database) are not prefix hits.
function englishForms(word) {
  const forms = [word]
  if (!/^[a-z]+$/.test(word)) return forms
  for (const suffix of ['s', 'es', 'ed', 'ing', 'er', 'ers', 'ment', 'ments', 'ly']) {
    if (!word.endsWith(suffix)) continue
    const stem = word.slice(0, -suffix.length)
    if (stem.length >= 4) forms.push(stem)
  }
  return forms
}

const searchTerms = text => new Set([...terms(text)].flatMap(englishForms))

function matchTerm(word, value, tokens) {
  if (cjk.test(word)) return value.includes(word)
  return englishForms(word).some(form => tokens.has(form))
}

export function rankMemory(records, query) {
  const phrase = normalized(query)
  const words = terms(phrase)
  if (!words.size) return []
  return records.map(record => {
    const text = normalized(record.content)
    const scope = normalized(record.appliesWhen ?? '')
    const textTerms = searchTerms(text), scopeTerms = searchTerms(scope)
    const score = [...words].reduce((total, word) =>
      total + (matchTerm(word, text, textTerms) ? 3 : matchTerm(word, scope, scopeTerms) ? 2 : 0), 0)
    const exact = text.includes(phrase) && [...words].every(word => matchTerm(word, text, textTerms))
    return { record, score: score + (exact ? 6 : 0) }
  }).filter(({ score }) => score >= 2)
    .sort((a, b) => b.score - a.score || (b.record.importance ?? 2) - (a.record.importance ?? 2) || (b.record.approvedAt ?? 0) - (a.record.approvedAt ?? 0))
    .map(({ record }) => record)
}

export function searchMemory(records, query, maxExcerpt = 450) {
  return rankMemory(records, query).slice(0, 5).map(record => {
    const { id, content, appliesWhen, origin, approvedAt, onDemand, scope } = record
    const chars = Array.from(content)
    const excerpt = chars.slice(0, maxExcerpt).join('')
    return { id, excerpt, truncated: chars.length > maxExcerpt, appliesWhen, source: origin, approvedAt, onDemand: !!onDemand, scope }
  })
}
