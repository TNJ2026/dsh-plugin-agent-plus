import { createBoard } from './board.js'
import { registerRoute } from './routes.js'
import { openStore } from './store.js'
import { registerTools } from './tools.js'

// Keep the standalone board's domain and schema so upgrades reuse the profile data.
export async function openKanban(ctx, agents, features) {
  const store = await openStore(ctx)
  const board = createBoard(store, agents)
  const enabled = () => features.enabled('kanban')
  return {
    close: store.close,
    registerRoute: web => registerRoute(web, { board, enabled, store }),
    registerTools: child => registerTools(child, { board, agents, enabled }),
  }
}
