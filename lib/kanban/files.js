import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, readdir, readFile, realpath, rm, rmdir, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { KanbanError } from './store.js'

const maxBytes = 32 * 1024 * 1024
const sha256 = data => createHash('sha256').update(data).digest('hex')
const inside = (dir, path) => {
  const part = relative(dir, path)
  return part && !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep)
}

async function output(root, name, remaining) {
  if (!root || isAbsolute(name) || name.split(/[\\/]/).includes('..')) throw new KanbanError('产出物必须使用工作区内的相对路径。', 400)
  const dir = await realpath(root)
  const path = resolve(dir, name)
  if (!inside(dir, path) || await realpath(path) !== path) throw new KanbanError('产出物路径越界或含符号链接。', 400)
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    const current = await stat(await realpath(path))
    if (!info.isFile() || info.nlink !== 1 || info.dev !== current.dev || info.ino !== current.ino ||
        await realpath(path) !== path) throw new KanbanError('只能保存工作区内的普通文件。', 400)
    if (info.size > remaining) throw new KanbanError('产出物合计不能超过 32 MiB。', 400)
    const data = Buffer.alloc(info.size)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset)
      if (!bytesRead) throw new KanbanError('复制时文件已更改。')
      offset += bytesRead
    }
    if ((await file.stat()).mtimeMs !== info.mtimeMs) throw new KanbanError('复制时文件已更改。')
    return data
  } finally { await file.close() }
}

export function taskFiles(ctx) {
  const base = join(ctx.profileContext.dir, 'personal-context', 'kanban-files')
  const path = (taskId, id) => join(base, taskId, id)
  const verified = new Map()
  const taskDirectory = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const forget = dir => {
    for (const key of verified.keys()) if (key.startsWith(dir + sep)) verified.delete(key)
  }
  return {
    path,
    // Remove private copies once the task metadata that references them is gone.
    async remove(taskIds) {
      await Promise.allSettled(taskIds.filter(id => taskDirectory.test(id)).map(async id => {
        const dir = join(base, id)
        forget(dir)
        await rm(dir, { recursive: true, force: true })
      }))
    },
    // Startup sweep for directories left by earlier versions or interrupted deletes.
    async prune(liveTaskIds) {
      const entries = await readdir(base, { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') return []
        throw error
      })
      await this.remove(entries.filter(entry => entry.isDirectory() && !liveTaskIds.has(entry.name))
        .map(entry => entry.name))
    },
    async save(taskId, items, root) {
      const saved = []
      const discard = async () => {
        await Promise.allSettled(saved.map(row => rm(path(taskId, row.id), { force: true })))
        await rmdir(join(base, taskId)).catch(() => {})
      }
      let remaining = maxBytes
      try {
        await mkdir(join(base, taskId), { recursive: true, mode: 0o700 })
        for (const item of items) {
          const name = typeof item === 'string' ? basename(item) : item.name
          const data = typeof item === 'string' ? await output(root, item, remaining) : Buffer.from(item.content, 'base64')
          if (typeof item !== 'string' && data.length > 2 * 1024 * 1024) throw new KanbanError('每个附件不能超过 2 MiB。', 400)
          remaining -= data.length
          if (remaining < 0) throw new KanbanError('文件总大小不能超过 32 MiB。', 400)
          const id = randomUUID()
          const file = await open(path(taskId, id), 'wx', 0o600)
          saved.push({ id, name, size: data.length, sha256: sha256(data) })
          try {
            await file.writeFile(data)
            await file.sync()
            if (typeof item !== 'string') await file.chmod(0o400)
          } finally { await file.close() }
        }
        return { files: saved, discard }
      } catch (error) {
        await discard()
        if (error instanceof KanbanError) throw error
        throw new KanbanError('无法复制文件，请检查文件路径及访问权限。', 400)
      }
    },
    async download(task, id) {
      const file = [...(task.attachments ?? []), ...(task.artifacts ?? [])].find(row => row.id === id)
      if (!file) throw new KanbanError('文件不存在。', 404)
      const data = await readFile(path(task.id, file.id))
      if (sha256(data) !== file.sha256) throw new KanbanError('文件完整性校验失败。')
      return { name: file.name, content: data.toString('base64') }
    },
    async downloadChunk(task, id, offset = 0, limit = 8192) {
      const file = [...(task.attachments ?? []), ...(task.artifacts ?? [])].find(row => row.id === id)
      if (!file) throw new KanbanError('文件不存在。', 404)
      const target = path(task.id, file.id)
      const info = await stat(target)
      const b64Length = Math.ceil(info.size / 3) * 4
      if (offset > b64Length || offset % 4) throw new KanbanError('无效的文件偏移量。', 400)
      const stamp = `${info.size}:${info.mtimeMs}:${file.sha256}`
      if (verified.get(target) !== stamp) {
        const data = await readFile(target)
        if (sha256(data) !== file.sha256) throw new KanbanError('文件完整性校验失败。')
        if (verified.size >= 64) verified.delete(verified.keys().next().value)
        verified.set(target, stamp)
      }
      const byteOffset = (offset / 4) * 3
      const byteLength = Math.min(Math.max(0, info.size - byteOffset), Math.floor(limit / 4) * 3)
      let chunk = ''
      if (byteLength > 0) {
        const handle = await open(target, 'r')
        try {
          const buffer = Buffer.alloc(byteLength)
          let read = 0
          while (read < byteLength) {
            const { bytesRead } = await handle.read(buffer, read, byteLength - read, byteOffset + read)
            if (!bytesRead) break
            read += bytesRead
          }
          chunk = buffer.subarray(0, read).toString('base64')
        } finally { await handle.close() }
      }
      const nextOffset = offset + chunk.length < b64Length ? offset + chunk.length : undefined
      return { name: file.name, content: chunk, nextOffset }
    },
  }
}
