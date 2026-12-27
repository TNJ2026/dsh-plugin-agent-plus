export function workspaceDirectory(registry, item) {
  if (!item) return
  if (item.defaultEnvironmentId && registry?.environments?.mainDirectory) {
    return registry.environments.mainDirectory(item.defaultEnvironmentId)
  }
  return item.path
}
