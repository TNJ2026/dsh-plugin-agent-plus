import { workspaceDirectory } from './workspace-directory.js'
import { realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { clearWorkspaceFiles } from './text-files.js'

function canonicalPath(path) {
  if (!path || !isAbsolute(path)) return path
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}

export function watchWorkspaceRemoval(ctx, features, managed, approvals, managedApprovals) {
  // DSH stores canonical paths. Keep the original identity even if the
  // directory disappears or a symlink is redirected before removal.
  const registry = ctx.workspaceRegistry
  const paths = new Map(registry.list().map(item => [item.id, canonicalPath(workspaceDirectory(registry, item))]))
  const warn = error => ctx.logger.warn('清理工作区记忆失败：%s', String(error))
  return ctx.on('domain/changed', change => {
    if (change.domain !== 'workspace') return
    // A provisional table insert can roll back. Only track committed IDs.
    if (change.table === '' && change.operation === 'put') {
      for (const id of change.value.workspaceIds ?? []) {
        if (paths.has(id)) continue
        const item = registry.get(id)
        if (item) paths.set(id, canonicalPath(workspaceDirectory(registry, item)))
      }
      return
    }
    if (change.table !== 'workspaces' || change.operation !== 'deleted') return
    const path = paths.get(change.key)
    paths.delete(change.key)
    if (!path || !isAbsolute(path) || !features.enabled('cleanupWorkspaceMemory') ||
        [...paths.values()].includes(path)) return

    // Serialize file removal with pending approvals, including approvals
    // awaiting an asynchronous ownership check in the managed queue.
    const dir = ctx.profileContext.dir
    const clear = root => {
      try {
        clearWorkspaceFiles(root, path)
      } catch (error) {
        warn(error)
      }
    }
    void approvals.discardWorkspace(path, () => clear(dir)).catch(warn)
    void managedApprovals.discardWorkspace(path, () => {
      for (const { id } of managed.list()) clear(join(dir, 'managed-agents', id))
    }).catch(warn)
  })
}
