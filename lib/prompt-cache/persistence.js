// Coalesce writes over a short interval. Flush on natural exit, explicit
// process exit, or plugin shutdown. Share one exit listener across journals.
const pending = new Set()
const flushAll = () => {
  for (const flush of [...pending]) {
    try { flush(true) } catch { /* Best-effort flush on process exit. */ }
  }
}

export function batchedPersistence(write, delay = 100) {
  let timer, dirty = false, failures = 0
  function armExit() {
    if (!pending.size) process.once('exit', flushAll)
    pending.add(flush)
  }
  function flush(exiting = false) {
    clearTimeout(timer)
    timer = undefined
    pending.delete(flush)
    if (!pending.size) process.removeListener('exit', flushAll)
    if (!dirty) return
    let ok = false
    try { ok = Boolean(write()) } catch { ok = false }
    dirty = !ok
    if (dirty && !exiting) {
      failures = Math.min(failures + 1, 6)
      armExit()
      timer = setTimeout(flush, Math.min(5000, delay * 2 ** failures))
      timer.unref()
    } else if (!dirty) {
      failures = 0
    }
  }
  function schedule() {
    dirty = true
    armExit()
    timer ??= setTimeout(flush, delay)
  }
  return { schedule, flush }
}
