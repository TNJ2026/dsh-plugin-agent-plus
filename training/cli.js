#!/usr/bin/env node
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fromAnchor, loadReplay } from './runtime.js'
import { readSessionLog, trainingRows } from './replay.js'
import { readTrainingInput, writeRows } from './files.js'

const usage = `Usage:
  node training/cli.js export --input PATH [--input PATH] --output PATH [--format trace|sft] [--descendants] [--allow-unredacted]
  node training/cli.js batch --input PROMPTS.jsonl --output NEW_DIRECTORY --home DSH_HOME
    [--format trace|sft] [--concurrency 1..8] [--provider ID] [--model ID] [--profile NAME]
    [--patch FILE] [--cwd DIRECTORY] [--max-tokens N] [--allow-unredacted]
  Both commands accept --runtime /absolute/path/to/package.json to use an existing SDK installation.
  Output files ending in .gz are gzip compressed.
  Personal context sections and common credentials are redacted by default; pass --allow-unredacted to disable.`

const cliOptions = {
  input: { type: 'string', multiple: true },
  output: { type: 'string' },
  format: { type: 'string', default: 'trace' },
  descendants: { type: 'boolean' },
  'allow-unredacted': { type: 'boolean' },
  runtime: { type: 'string' },
  home: { type: 'string' },
  concurrency: { type: 'string', default: '1' },
  provider: { type: 'string' },
  model: { type: 'string' },
  profile: { type: 'string', default: 'sdk' },
  patch: { type: 'string', multiple: true },
  cwd: { type: 'string' },
  'max-tokens': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
}

function positiveInteger(value, max) {
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < 1 || number > max) {
    throw new Error('Expected an integer between 1 and ' + max)
  }
  return number
}

async function readPrompts(path) {
  const text = await readFile(path, 'utf8')
  const ids = new Set()
  const lines = text.split('\n').map(line => line.trim()).filter(Boolean)
  if (!lines.length) throw new Error('Prompt file is empty.')
  return lines.map((line, index) => {
    let parsed
    try { parsed = JSON.parse(line) } catch { throw new Error('Invalid JSON at line ' + (index + 1)) }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid prompt object at line ' + (index + 1))
    }
    const { id, prompt } = parsed
    if (typeof id !== 'string' || !id.trim() || ids.has(id)
      || typeof prompt !== 'string' || !prompt.trim() || prompt.trimStart().startsWith('/')) {
      throw new Error('Invalid or duplicate prompt at line ' + (index + 1))
    }
    ids.add(id)
    return { id, prompt }
  })
}

async function runBatch(values, load, runtime) {
  if (values.descendants) throw new Error('--descendants is only valid for the export command.')
  if (values.input.length !== 1 || !values.home) throw new Error('Batch needs exactly one input and an explicit --home.')
  const concurrency = positiveInteger(values.concurrency, 8)
  const maxTokens = values['max-tokens'] === undefined ? undefined : positiveInteger(values['max-tokens'], Number.MAX_SAFE_INTEGER)
  const prompts = await readPrompts(values.input[0])
  const { DeepSeekHarness } = await load('@deepseek-ai/dsh-sdk-client')
  const out = resolve(values.output)
  await mkdir(out, { mode: 0o700 })
  const logRoot = join(out, 'sessions')
  const patch = join(out, 'batch.patch.json')
  await writeFile(patch, JSON.stringify([{ id: 'session-persistence-jsonl', config: { root: logRoot } }]), { mode: 0o600 })
  const harness = new DeepSeekHarness({
    dshHome: resolve(values.home), cwd: resolve(values.cwd ?? '.'), profile: values.profile,
    patches: [...(values.patch ?? []).map(file => resolve(file)), patch], provider: values.provider, model: values.model, maxTokens,
  })
  const results = new Array(prompts.length)
  let next = 0
  try {
    await harness.start()
    await Promise.all(Array.from({ length: Math.min(concurrency, prompts.length) }, async () => {
      for (;;) {
        const index = next++
        const item = prompts[index]
        if (!item) return
        const session = harness.session()
        try {
          const result = await session.run(item.prompt)
          results[index] = {
            id: item.id, sessionId: session.id, finish: result.finishReason,
            status: result.finishReason === 'completed' ? 'completed' : 'failed',
          }
        } catch (error) {
          results[index] = { id: item.id, sessionId: session.id, status: 'failed', error: (error.name ?? 'Error') + (error.message ? ': ' + String(error.message).slice(0, 200) : '') }
        }
      }
    }))
  } finally {
    await harness.close()
  }

  const paths = new Map()
  const filename = 'session.v' + runtime.SESSION_FORMAT_VERSION + '.jsonl'
  for (const entry of await readdir(logRoot, { recursive: true, withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })) {
    if (entry.isFile() && (entry.name === filename || entry.name === filename + '.zstd')) {
      const id = basename(entry.parentPath)
      if (!paths.has(id) || entry.name === filename) paths.set(id, join(entry.parentPath, entry.name))
    }
  }

  const redact = !values['allow-unredacted']
  async function* rows() {
    for (const result of results) {
      if (result.status !== 'completed') continue
      result.rows = 0
      const path = paths.get(result.sessionId)
      if (!path) {
        result.status = 'export-failed'
        result.error = 'Missing persisted Session log'
        continue
      }
      const skips = []
      try {
        const samples = []
        for await (const log of readTrainingInput(path, runtime.SESSION_FORMAT_VERSION)) {
          samples.push(...trainingRows(readSessionLog(log, runtime), runtime, {
            format: values.format, redact, onSkip: item => skips.push(item.reason),
          }))
        }
        result.rows = samples.length
        if (result.rows === 0) result.status = 'no-samples'
        yield* samples
        if (skips.length) result.skipped = skips
      } catch (error) {
        result.status = 'export-failed'
        result.error = error.message
      }
    }
  }
  const count = await writeRows(join(out, 'dataset.jsonl.gz'), rows())
  await writeRows(join(out, 'runs.jsonl'), results)
  const failed = results.filter(result => result.status !== 'completed').length
  console.log(JSON.stringify({ prompts: prompts.length, rows: count, failed }))
  if (failed) process.exitCode = 1
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: cliOptions })
  const [command] = positionals
  if (values.help) { console.log(usage); return }
  if (positionals.length !== 1 || !['export', 'batch'].includes(command)
    || !values.input?.length || !values.output || !['trace', 'sft'].includes(values.format)) throw new Error(usage)
  if (command === 'export') {
    for (const flag of ['home', 'provider', 'model', 'patch', 'cwd', 'max-tokens']) {
      if (values[flag] !== undefined) throw new Error(`--${flag} is only valid for the batch command.`)
    }
  }
  const load = fromAnchor(values.runtime ? resolve(values.runtime) : import.meta.url)
  const runtime = await loadReplay(load)
  try {
    if (command === 'batch') return await runBatch(values, load, runtime)
    await exportSessions(values, load, runtime)
  } finally {
    await runtime.close()
  }
}

async function exportSessions(values, load, runtime) {
  let skipped = 0
  const sessions = new Set()
  const redact = !values['allow-unredacted']
  async function* rows() {
    for (const path of values.input) {
      for await (const text of readTrainingInput(path, runtime.SESSION_FORMAT_VERSION, () => load('fflate'), values.descendants)) {
        const log = readSessionLog(text, runtime)
        if (sessions.has(log.header.id)) continue
        sessions.add(log.header.id)
        yield* trainingRows(log, runtime, { format: values.format, redact, onSkip: () => skipped++ })
      }
    }
  }
  const count = await writeRows(values.output, rows())
  console.log(JSON.stringify({ sessions: sessions.size, rows: count, skipped }))
  if (count === 0) process.exitCode = 1
}

try {
  await main()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
