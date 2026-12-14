import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import { writeRows } from '../training/files.js'
import { fromAnchor, loadReplay } from '../training/runtime.js'
import { readSessionLog, trainingRows } from '../training/replay.js'

test('training gzip writes atomically and refuses to replace an existing dataset', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-training-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const output = join(directory, 'data.jsonl.gz')
  assert.equal(await writeRows(output, [{ result: 'kept' }]), 1)
  await assert.rejects(writeRows(output, [{ result: 'replacement' }]), { code: 'EEXIST' })
  async function* failedRows() {
    yield { result: 'partial' }
    throw new Error('bad Session log')
  }
  await assert.rejects(writeRows(join(directory, 'partial.jsonl'), failedRows()), /bad Session log/)
  assert.equal(gunzipSync(await readFile(output)).toString(), '{"result":"kept"}\n')
  assert.deepEqual(await readdir(directory), ['data.jsonl.gz'])
})

const anchor = process.env.DSH_TRAINING_RUNTIME
test('request replay pairs tool calls with results, masks earlier targets, and excludes unfinished turns',
  { skip: !anchor }, async t => {
    const runtime = await loadReplay(fromAnchor(resolve(anchor)))
    t.after(() => runtime.close())
    const input = await readFile(new URL('./fixtures/training.session.v4.jsonl', import.meta.url), 'utf8')
    const log = readSessionLog(input, runtime)
    const sft = [...trainingRows(log, runtime, { format: 'sft' })]
    assert.equal(sft.length, 2)
    const call = sft[0].messages.at(-1).tool_calls[0]
    assert.equal(call.function.name, 'job_list')
    assert.equal(sft[1].messages.find(message => message.role === 'tool').tool_call_id, call.id)
    assert.equal(sft[1].messages.find(message => message.role === 'assistant').weight, 0)
    const traces = [...trainingRows(log, runtime)]
    assert.equal(traces[0].request.messages.some(message => message.role === 'tool'), false)
    assert.equal(traces[1].request.messages.some(message => message.role === 'tool'), true)
    assert.equal(traces[1].request.context.provider, 'deepseek-official')
    assert.equal(traces[0].request.toolHistory.tools[0].name, 'job_list')
    assert.deepEqual(traces[1].request.toolHistory, traces[0].request.toolHistory)
    assert.equal(traces[0].request.header.tools[0].name, 'job_list')
    assert.deepEqual([...trainingRows({ ...log, events: log.events.slice(0, -1) }, runtime)], [])
  })
