import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { fromAnchor, loadReplay } from './runtime.js'
import { jsonLine, readSessionLog, trainingRows } from './replay.js'

const input = z.object({
  sessionId: z.string().regex(/^[A-Za-z0-9_.-]{1,256}$/),
  format: z.enum(['trace', 'sft']).default('trace'),
})

/** Extend the Host's authenticated session-log export with a training download. */
export function installTrainingExport(ctx, enabled = () => true) {
  ctx.inject(['connection', 'pluginPackages', 'sessions', 'sessionPersistence'], (scope) => {
    const anchor = pathToFileURL(join(scope.profileContext.dir, 'package.json')).href
    const load = name => {
      const pkg = scope.pluginPackages.packageOf(name, anchor)
      return fromAnchor(pkg?.manifestPath ?? scope.profileContext.installAnchor)(name)
    }
    // The training schema describes the current physical Session generation.
    const exporter = () => Promise.all([loadReplay(load, scope.get('sessionData')), load('@deepseek-ai/dsh-session-log-export')])
    scope.connection.fetch.register({
      path: '/api/dsh-personal-context/training',
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch(request) {
        if (!enabled()) return new Response('Training export is disabled in Agent Plus.', { status: 403 })
        const params = input.safeParse(Object.fromEntries(new URL(request.url).searchParams))
        if (!params.success) return new Response('Invalid Session or training format.', { status: 400 })
        const { sessionId, format } = params.data
        try {
          const [runtime, archive] = await exporter()
          await archive.flushLiveSessionLog(scope, sessionId, request.signal)
          const text = await archive.readSessionLogText(scope.sessionPersistence, sessionId, request.signal)
          if (text === undefined) return new Response('Session not found.', { status: 404 })
          const rows = trainingRows(readSessionLog(text, runtime), runtime, {
            format, projections: scope.sessions.messageProjections,
          })
          const first = rows.next()
          if (first.done) return new Response('This session has no eligible training samples.', { status: 422 })
          const encoder = new TextEncoder()
          let next = first
          const stream = new ReadableStream({
            pull(controller) {
              request.signal.throwIfAborted()
              if (next.done) { controller.close(); return }
              controller.enqueue(encoder.encode(jsonLine(next.value)))
              next = rows.next()
            },
            cancel() { rows.return() },
          })
          return new Response(stream, { headers: {
            'content-type': 'application/x-ndjson; charset=utf-8',
            'content-disposition': `attachment; filename="dsh-${sessionId}-${format}.jsonl"`,
            'cache-control': 'no-store',
          } })
        } catch (error) {
          request.signal.throwIfAborted()
          scope.logger.warn('Training export failed for Session %s: %s', sessionId, String(error))
          return new Response('Could not reconstruct the Session training data.', { status: 500 })
        }
      },
    })
  })
}
