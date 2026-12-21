// Coalesce writes over a short interval. Flush on natural exit, explicit
// process exit, or plugin shutdown. Share one exit listener across journals.
const pending = new Set()
const flushAll = () => { for (const flush of pending) flush() }

export function batchedPersistence(write, delay = 100) {
  let timer, dirty = false
  function flush() {
    clearTimeout(timer)
    timer = undefined
    pending.delete(flush)
    if (!pending.size) process.removeListener('exit', flushAll)
    if (!dirty) return
    dirty = !write()
  }
  function schedule() {
    dirty = true
    if (!pending.size) process.once('exit', flushAll)
    pending.add(flush)
    timer ??= setTimeout(flush, delay)
  }
  return { schedule, flush }
}
