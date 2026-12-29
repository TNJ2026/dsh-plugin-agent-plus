import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { alignMemoryEdits, editedRecord, isPlainRecord, memoryDelimiter, memoryRecords, memorySeparator, recordMarkdown, replacedId } from './memory-records.js'

export const contextFields = ['memory', 'soul', 'user']

export const isJsonContentType = (request) => /^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')

const reservedContextMarker = /<!--\s*(?:dsh-personal-context:(?:soul-)?(?:start|end)\s*-->|dsh-memory-record:)/

export class ReservedMemoryMarkerError extends Error {
  constructor(message = 'Memory 草稿包含保留标记 `<!-- dsh-memory-record:`。请移除该标记行后再保存。') {
    super(message)
  }
}

function readText(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return ''
  }
}

export function writeText(path, value, { createOnly = false } = {}) {
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temporary, value, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    if (createOnly) {
      try {
        linkSync(temporary, path)
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
    } else {
      renameSync(temporary, path)
    }
  } finally {
    rmSync(temporary, { force: true })
  }
}

function revision(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

// Recover malformed auxiliary JSON while preserving the original for inspection.
export function readRecoverableJson(path, validate, fallback) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw error
  }
  try {
    return validate(JSON.parse(text))
  } catch (error) {
    const backup = path + '.corrupt-' + Date.now() + '-' + randomUUID()
    renameSync(path, backup)
    console.warn('Agent Plus: preserved malformed JSON at %s (%s)', backup, error.name)
    return fallback
  }
}

// Backups and recall counters belong to the exact same file and workspace.
// Keep analytics out of the Markdown revision used for optimistic edits.
function journal(path) {
  const read = (suffix, valid) => readRecoverableJson(path + suffix, value => {
    if (!Array.isArray(value) || !value.every(valid)) throw new TypeError('Invalid journal')
    return value
  }, [])
  const timestamp = value => Number.isFinite(value) && value >= 0
  return {
    history: () => read('.history.json', item => item && typeof item.id === 'string' &&
      timestamp(item.at) && typeof item.text === 'string'),
    backup(text) {
      const items = this.history()
      if (items[0]?.text === text) return
      writeText(path + '.history.json', JSON.stringify([{ id: randomUUID(), at: Date.now(), text }, ...items.slice(0, 19)]))
    },
    recalls: () => new Map(read('.recalls.json', item => Array.isArray(item) && item.length === 2 &&
      typeof item[0] === 'string' && item[1] && Number.isSafeInteger(item[1].count) &&
      item[1].count >= 0 && timestamp(item[1].at))),
    recall(ids) {
      if (!ids.length) return
      const counts = this.recalls()
      for (const id of ids) counts.set(id, { count: (counts.get(id)?.count ?? 0) + 1, at: Date.now() })
      writeText(path + '.recalls.json', JSON.stringify([...counts]))
    },
    // `records` may include records that replaced an older ID. Their recall
    // counts move to the new ID before IDs that are no longer active are pruned.
    pruneRecalls(records) {
      if (!existsSync(path + '.recalls.json')) return
      const counts = this.recalls()
      const activeIds = new Set(records.map(record => record.id))
      let changed = false
      for (const record of records) {
        const old = replacedId(record)
        if (old && counts.has(old) && !counts.has(record.id) && !activeIds.has(old)) {
          counts.set(record.id, counts.get(old))
          changed = true
        }
      }
      for (const id of counts.keys()) {
        if (!activeIds.has(id)) {
          counts.delete(id)
          changed = true
        }
      }
      if (changed) writeText(path + '.recalls.json', JSON.stringify([...counts]))
    },
  }
}

function workspacePath(directory, workspace) {
  return join(directory, 'workspaces', revision(workspace) + '.md')
}

export function clearWorkspaceFiles(profileDir, workspace) {
  const path = workspacePath(join(profileDir, 'personal-context'), workspace)
  for (const suffix of ['', '.history.json', '.recalls.json']) {
    rmSync(path + suffix, { force: true })
  }
}

export function openTextFiles(profileDir, config) {
  const directory = join(profileDir, 'personal-context')
  const pathFor = (field) => join(directory, field.toUpperCase() + '.md')
  const initialized = join(directory, '.initialized')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (!existsSync(initialized)) {
    for (const field of contextFields) {
      writeText(pathFor(field), config[field].get(), { createOnly: true })
    }
    // Keep old profile settings as a backup, but never import them again if
    // the user later removes or clears one of the Markdown files.
    writeText(initialized, '', { createOnly: true })
  }

  const readValue = (field, text) => {
    if (field !== 'memory' || !text.includes('<!-- dsh-memory-record:')) return text
    return memoryRecords(text).filter(record => !record.onDemand).map(record => record.content).join(memoryDelimiter)
  }
  const readField = (field) => {
    const text = readText(pathFor(field))
    return { value: readValue(field, text), revision: revision(text) }
  }
  const read = () => Object.fromEntries(contextFields.map((field) => [field, readField(field).value]))
  const versioned = () => {
    const entries = contextFields.map(field => [field, readField(field)])
    return {
      values: Object.fromEntries(entries.map(([field, entry]) => [field, entry.value])),
      revisions: Object.fromEntries(entries.map(([field, entry]) => [field, entry.revision])),
    }
  }
  const saveRaw = (field, value, expectedRevision) => {
    const current = readText(pathFor(field))
    if (current === value) return true
    if (revision(current) !== expectedRevision) return false
    if (field === 'memory') journal(pathFor(field)).backup(current)
    writeText(pathFor(field), value)
    return true
  }

  return {
    journal: journal(pathFor('memory')),
    workspaceMemory(workspace) {
      const workspaces = join(directory, 'workspaces')
      const path = workspacePath(directory, workspace)
      return {
        journal: journal(path),
        readMemory() {
          const text = readText(path)
          return { records: memoryRecords(text), revision: revision(text) }
        },
        saveMemory(records, expectedRevision) {
          const current = readText(path)
          const value = records.map(recordMarkdown).join(memoryDelimiter)
          if (current === value) return true
          if (revision(current) !== expectedRevision) return false
          mkdirSync(workspaces, { recursive: true, mode: 0o700 })
          const fileJournal = journal(path)
          fileJournal.backup(current)
          writeText(path, value)
          fileJournal.pruneRecalls(records)
          return true
        },
      }
    },
    read,
    versioned,
    readField,
    readMemory() {
      const text = readText(pathFor('memory'))
      return { records: memoryRecords(text), revision: revision(text) }
    },
    saveMemory(records, expectedRevision) {
      const saved = saveRaw('memory', records.map(recordMarkdown).join(memoryDelimiter), expectedRevision)
      if (saved) journal(pathFor('memory')).pruneRecalls(records)
      return saved
    },
    save(field, value, expectedRevision) {
      if (reservedContextMarker.test(value)) {
        throw new ReservedMemoryMarkerError(
          /<!--\s*dsh-memory-record:/.test(value)
            ? undefined
            : '草稿包含保留的个人上下文分隔标记，请移除后再保存。',
        )
      }
      if (field !== 'memory') return saveRaw(field, value, expectedRevision)
      const current = readText(pathFor(field))
      if (readValue(field, current) === value) return true
      if (!current.includes('<!-- dsh-memory-record:')) return saveRaw(field, value, expectedRevision)
      const records = memoryRecords(current)
      const pinned = records.filter(record => !record.onDemand)
      const contents = value.split(memorySeparator).filter((_, index) => index % 2 === 0)
        .map(part => part.trim()).filter(Boolean)
      // Share the sidebar editor's alignment so textual edits keep metadata.
      // New entries, and edits to entries that were plain text, stay plain manual text.
      const updated = alignMemoryEdits(pinned, contents).map(({ previous, exact }, index) =>
        exact ? recordMarkdown(previous)
          : previous && !isPlainRecord(previous) ? recordMarkdown(editedRecord(contents[index], previous))
            : contents[index])
      const hidden = records.filter(record => record.onDemand).map(recordMarkdown)
      return saveRaw(field, [...updated, ...hidden].join(memoryDelimiter), expectedRevision)
    },
  }
}
