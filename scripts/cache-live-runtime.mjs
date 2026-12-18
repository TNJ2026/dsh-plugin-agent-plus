// Explicitly opt into billable DeepSeek requests on synthetic in-memory history.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
assert.equal(process.env.DSH_PAID_COMPACT_TEST, '1')
const root = resolve(process.env.DSH_ROOT ?? '../deepseek-harness', 'packages')
const engine = resolve(root, 'compaction/compaction-basic/lib/index.js')
const load = (name, from = engine) => import(createRequire(from).resolve('@deepseek-ai/' + name))
const { Context } = await load('cordis')
const { mountAgentLoopTestDependencies } = await load('dsh-agent-loop-testkit')
const { createUserMessage } = await load('dsh-llm')
const { BasicCompactionEngine } = await import(engine)

export async function withRuntime(run, engineOptions = { maxTokens: 512 }) {
  const ctx = new Context()
  const provider = 'deepseek-official', model = 'deepseek-flash'
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin((await load('dsh-agent-loop')).default, { agents: [] })
    await ctx.plugin((await load('dsh-token-meter')).default)
    const via = name => load('dsh-' + name, resolve(root, 'llm/llm-deepseek/lib/index.js'))
    for (const [name, options] of [
      ['credentials-local', { path: resolve(homedir(), '.dsh/.credentials.yaml'), watch: false }],
      ['deepseek-auth', {}],
      ['llm-deepseek-api-key', { baseURL: 'https://api.deepseek.com/anthropic', thinking: 'disabled', maxTokens: 1024 }],
    ]) {
      const mod = await via(name)
      await ctx.plugin(mod.default ?? mod, options)
    }
    new BasicCompactionEngine(ctx, { auto: false, ...engineOptions })
    return await run({ ctx, provider, model, createUserMessage })
  } finally { await ctx.fiber.dispose() }
}
