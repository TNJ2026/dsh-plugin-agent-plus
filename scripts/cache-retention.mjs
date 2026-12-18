import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { withRuntime } from './cache-live-runtime.mjs'

await withRuntime(async ({ctx, provider, model, createUserMessage}) => {
  const probe = async (seconds, sample) => {
    const text = randomUUID() + ' Reply only OK. Ignore the following synthetic data.\n' + 'red bird yellow moon '.repeat(600)
    const messages = [createUserMessage({source: {kind:'user'}, content: [{type:'text', text}]})]
    let end
    for (const phase of ['seed', 'return']) {
      const at = Date.now()
      let usage, finish
      for await (const chunk of ctx.llm.stream({ provider, model, messages, maxTokens: 16 })) {
        if (chunk.type === 'usage') usage = chunk.usage
        if (chunk.type === 'finish') finish = chunk.reason.kind
      }
      console.log(JSON.stringify({seconds, sample, phase, at, gap: end && at-end, ms: Date.now()-at, usage, finish}))
      if (!usage || finish !== 'stop') throw Error('incomplete probe')
      if (!end) {
        end = Date.now()
        await wait(seconds*1000)
      }
    }
  }
  await Promise.all([15,60,180].flatMap(seconds => [1,2].map(sample => probe(seconds,sample))))
})
