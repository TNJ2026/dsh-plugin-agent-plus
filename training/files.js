import { access, link, open, readFile, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { createGzip, gunzipSync, zstdDecompressSync } from 'node:zlib'
import { jsonLine } from './replay.js'

const maxBytes = 128 * 1024 * 1024

function unzipBounded(bytes, fflate, match) {
  const { Unzip, UnzipInflate, unzipSync } = fflate
  if (typeof Unzip === 'function' && typeof UnzipInflate === 'function') {
    const entries = {}
    let total = 0
    let failure
    const unzipper = new Unzip(file => {
      if (failure || !match(file.name)) return
      // Entries written with a data descriptor have no declared size here;
      // the running total in ondata still bounds them.
      if (Number.isSafeInteger(file.originalSize) && file.originalSize > maxBytes) {
        failure = new Error('Expanded Session logs exceed the 128 MiB limit.')
        return
      }
      const chunks = []
      file.ondata = (err, chunk, final) => {
        if (failure) return
        if (err) { failure = err; return }
        total += chunk.byteLength
        if (total > maxBytes) {
          failure = new Error('Expanded Session logs exceed the 128 MiB limit.')
          file.terminate?.()
          return
        }
        chunks.push(chunk)
        if (final) {
          const size = chunks.reduce((sum, part) => sum + part.byteLength, 0)
          const merged = new Uint8Array(size)
          let offset = 0
          for (const part of chunks) { merged.set(part, offset); offset += part.byteLength }
          entries[file.name] = merged
        }
      }
      file.start()
    })
    unzipper.register(UnzipInflate)
    unzipper.push(bytes, true)
    if (failure) throw failure
    return entries
  }
  let total = 0
  const entries = unzipSync(bytes, { filter(file) {
    if (!match(file.name)) return false
    if (!Number.isSafeInteger(file.originalSize) || file.originalSize < 0) {
      throw new Error('Expanded Session logs exceed the 128 MiB limit.')
    }
    total += file.originalSize
    if (total > maxBytes) throw new Error('Expanded Session logs exceed the 128 MiB limit.')
    return true
  } })
  let actual = 0
  for (const data of Object.values(entries)) {
    actual += data.byteLength
    if (actual > maxBytes) throw new Error('Expanded Session logs exceed the 128 MiB limit.')
  }
  return entries
}

/** Read current logs from a plain file or the ZIP produced by DSH's /export. */
export async function* readTrainingInput(path, version, loadZip, descendants) {
  const info = await stat(path)
  if (!info.isFile()) throw new Error('Input must be a regular file.')
  if (info.size > maxBytes) throw new Error('Input exceeds the 128 MiB limit.')
  const bytes = await readFile(path)
  if (path.endsWith('.zip')) {
    const fflate = await loadZip()
    const name = 'session.v' + version + '.jsonl'
    const entries = unzipBounded(bytes, fflate, entry => entry === name || (descendants && basename(entry) === name))
    if (!Object.hasOwn(entries, name)) throw new Error('The archive lacks a current-generation root log.')
    for (const data of Object.values(entries)) yield new TextDecoder('utf-8', { fatal: true }).decode(data)
    return
  }
  const options = { maxOutputLength: maxBytes }
  const decoded = path.endsWith('.gz') ? gunzipSync(bytes, options)
    : path.endsWith('.zstd') ? zstdDecompressSync(bytes, options) : bytes
  yield new TextDecoder('utf-8', { fatal: true }).decode(decoded)
}

/** Publish a complete JSONL file atomically, with optional gzip based on the extension. */
export async function writeRows(path, rows) {
  let exists = false
  try { await access(path); exists = true } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (exists) {
    const error = new Error(`EEXIST: file already exists, open '${path}'`)
    error.code = 'EEXIST'
    throw error
  }
  const temp = join(dirname(path), '.training-' + randomUUID())
  let count = 0
  async function* lines() {
    for await (const row of rows) {
      count++
      yield jsonLine(row)
    }
  }
  const file = await open(temp, 'wx', 0o600)
  try {
    const output = file.createWriteStream()
    if (path.endsWith('.gz')) await pipeline(lines(), createGzip(), output)
    else await pipeline(lines(), output)
    await link(temp, path)
  } finally {
    await file.close()
    await unlink(temp).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
  }
  return count
}
