import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

export function fromAnchor(anchor) {
  const require = createRequire(anchor)
  return name => {
    let file
    try {
      file = require.resolve(name)
    } catch (error) {
      if (!['@deepseek-ai/dsh-session-data', '@deepseek-ai/cordis'].includes(name) || error.code !== 'MODULE_NOT_FOUND') throw error
      file = createRequire(require.resolve('@deepseek-ai/dsh-session-store')).resolve(name)
    }
    return import(pathToFileURL(file).href)
  }
}

export async function loadReplay(load, sessionData) {
  const [session, store, data, llm] = await Promise.all([
    load('@deepseek-ai/dsh-session'),
    load('@deepseek-ai/dsh-session-store'),
    load('@deepseek-ai/dsh-session-data'),
    load('@deepseek-ai/dsh-llm'),
  ])
  // Stateful SessionData requires the host store's header, context and tool
  // history registrations. Offline exports have no live DSH context.
  let offline
  if (!sessionData && typeof data.ArraySessionData.prototype.getState === 'function') {
    const { Context } = await load('@deepseek-ai/cordis')
    offline = new Context()
    try {
      await offline.plugin(data.SessionDataService)
      await offline.plugin(store.SessionStore)
      sessionData = offline.get('sessionData')
    } catch (error) {
      await offline.fiber.dispose()
      throw error
    }
  }
  return {
    close: () => offline?.fiber.dispose(),
    sessionData,
    SESSION_FORMAT_VERSION: session.SESSION_FORMAT_VERSION,
    checkSessionLog: session.checkSessionLog,
    Session: store.Session,
    foldSurface: store.foldSurface,
    ArraySessionData: data.ArraySessionData,
    assembleAssistantStream: llm.assembleAssistantStream,
  }
}
