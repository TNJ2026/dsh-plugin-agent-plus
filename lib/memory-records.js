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
  id: z.union([z.uuid(), z.string().regex(/^manual-[a-f0-9]{64}$/)]),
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
    if (!metadata) return [{ id: 'manual-' + hash, content }]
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

export function approvedRecord(request, proposal, previous) {
  const approvedAt = Date.now()
  const history = previous ? [...(previous.history ?? []), {
    fingerprint: fingerprint(previous.content),
    ...(previous.approvedAt && { approvedAt: previous.approvedAt }),
  }] : []
  return {
    id: previous?.id ?? randomUUID(),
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
  }
}

const segmenter = new Intl.Segmenter(['zh', 'en'], { granularity: 'word' })
const normalized = (value) => value.normalize('NFKC').toLowerCase().trim()

export function rankMemory(records, query) {
  const phrase = normalized(query)
  const words = [...new Set(Array.from(segmenter.segment(phrase))
    .filter(({ segment, isWordLike }) => isWordLike && (segment.length > 1 || /^[a-z0-9]$/.test(segment)))
    .map(({ segment }) => segment))]
  return records.map(record => {
    const text = normalized(record.content)
    const scope = normalized(record.appliesWhen ?? '')
    const score = (phrase && text.includes(phrase) ? 6 : 0) + words.reduce((total, word) =>
      total + (text.includes(word) ? 2 : scope.includes(word) ? 1 : 0), 0)
    return { record, score }
  }).filter(({ score }) => score > 0)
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
