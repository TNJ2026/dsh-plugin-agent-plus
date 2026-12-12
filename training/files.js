import { link, open, readFile, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { createGzip, gunzipSync, zstdDecompressSync } from 'node:zlib'
import { jsonLine } from './replay.js'

const maxBytes = 128 * 1024 * 1024

/** Read current logs from a plain file or the ZIP produced by DSH's /export. */
export async function* readTrainingInput(path, version, loadZip, descendants) {
  if ((await stat(path)).size > maxBytes) throw new Error('Input exceeds the 128 MiB limit.')
  const bytes = await readFile(path)
  if (path.endsWith('.zip')) {
    const { unzipSync } = await loadZip()
    const name = 'session.v' + version + '.jsonl'
    let total = 0
    const entries = unzipSync(bytes, { filter(file) {
      if (file.name !== name && (!descendants || basename(file.name) !== name)) return false
      total += file.originalSize
      if (total > maxBytes) throw new Error('Expanded Session logs exceed the 128 MiB limit.')
      return true
    } })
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
