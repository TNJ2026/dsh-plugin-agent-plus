import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

export function fromAnchor(anchor) {
  const require = createRequire(anchor)
  return name => {
    let file
    try {
      file = require.resolve(name)
    } catch (error) {
      if (name !== '@deepseek-ai/dsh-session-data' || error.code !== 'MODULE_NOT_FOUND') throw error
      file = createRequire(require.resolve('@deepseek-ai/dsh-session-store')).resolve(name)
    }
    return import(pathToFileURL(file).href)
  }
}

export async function loadReplay(load) {
  const [session, store, data, llm] = await Promise.all([
    load('@deepseek-ai/dsh-session'),
    load('@deepseek-ai/dsh-session-store'),
    load('@deepseek-ai/dsh-session-data'),
    load('@deepseek-ai/dsh-llm'),
  ])
  return {
    SESSION_FORMAT_VERSION: session.SESSION_FORMAT_VERSION,
    checkSessionLog: session.checkSessionLog,
    Session: store.Session,
    foldSurface: store.foldSurface,
    ArraySessionData: data.ArraySessionData,
    assembleAssistantStream: llm.assembleAssistantStream,
  }
}
