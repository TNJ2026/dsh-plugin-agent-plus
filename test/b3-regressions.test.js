import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { registerMemoryLibrary } from '../lib/memory-library.js'
import { rankMemory } from '../lib/memory-records.js'
import { openTextFiles } from '../lib/text-files.js'
import { featureSettings } from '../lib/feature-settings.js'
import { ledger } from '../lib/prompt-cache/ledger.js'
import { installPromptCache } from '../lib/prompt-cache/index.js'

function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'agent-plus-b3-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const files = openTextFiles(dir, Object.fromEntries(['memory', 'soul', 'user'].map(key => [key, { get: () => '' }])))
  return { dir, files, folder: join(dir, 'personal-context') }
}
function library(files) {
  const id = randomUUID()
  let endpoint
  registerMemoryLibrary({ connection: { fetch: { register: route => { endpoint = route } } } },
    { get: () => undefined }, files, { list: () => [{ id, name: 'agent' }], filesFor: () => files }, () => [])
  return async value => {
    const response = await endpoint.fetch(new Request('http://localhost/api', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId: id, ...value }),
    }))
    const body = await response.json()
    assert.equal(response.status, 200, JSON.stringify(body))
    return body
  }
}

test('P2-016 deleting a pinned entry and editing an on-demand entry retains the matched metadata', async t => {
  const { files } = fixture(t)
  const call = library(files)
  const demand = { id: randomUUID(), content: 'B', onDemand: true, appliesWhen: 'only for project X', importance: 3 }
  assert.equal(files.saveMemory([{ id: randomUUID(), content: 'A', onDemand: false }, demand], files.readMemory().revision), true)
  const view = await call({ action: 'agentText' })
  const edited = await call({ action: 'saveAgentText', revision: view.revision, text: "B'" })
  assert.equal(edited.used, 0)
  const listed = await call({ action: 'list' })
  assert.equal(listed.records.length, 1)
  for (const name of ['id', 'onDemand', 'appliesWhen', 'importance']) assert.equal(listed.records[0][name], demand[name])
  const added = await call({ action: 'saveAgentText', revision: edited.revision, text: "B'\n§\nA completely new entry" })
  assert.equal(added.used, 'A completely new entry'.length)
  const rows = (await call({ action: 'list' })).records
  assert.equal(rows[1].onDemand, false)
  assert.equal(rows[1].appliesWhen, undefined)
})

test('P2-017 stop words and English substrings do not trigger recall; meaningful English and CJK terms do', () => {
  const record = { content: 'The production database password rotation happens in March', appliesWhen: 'project X' }
  const chinese = { content: '青铜端口工作区约定' }
  const rows = [record, chinese]
  for (const query of ['what is the weather in Paris today', 'a', 'the', 'data', 'word', 'duct']) {
    assert.deepEqual(rankMemory(rows, query), [], query)
  }
  assert.deepEqual(rankMemory(rows, 'database password'), [record])
  assert.deepEqual(rankMemory(rows, 'project'), [record])
  assert.deepEqual(rankMemory(rows, '青铜端口'), [chinese])
})

test('P2-018 malformed journal JSON and invalid recalls are quarantined and never block saving/listing', async t => {
  const { files, folder } = fixture(t)
  const history = join(folder, 'MEMORY.md.history.json')
  const recalls = join(folder, 'MEMORY.md.recalls.json')
  fs.writeFileSync(history, '{corrupt')
  fs.writeFileSync(recalls, JSON.stringify([['bad', { count: 'x', at: 1 }]]))
  const call = library(files)
  const initial = await call({ action: 'agentText' })
  await call({ action: 'saveAgentText', revision: initial.revision, text: 'new memory' })
  const listed = await call({ action: 'list' })
  assert.equal(listed.records[0].content, 'new memory')
  assert.equal(listed.history.length, 1)
  files.journal.recall([listed.records[0].id])
  assert.equal(files.journal.recalls().get(listed.records[0].id).count, 1)
  const backups = fs.readdirSync(folder).filter(name => name.includes('.corrupt-'))
  assert.equal(backups.length, 2)
  assert.equal(fs.readFileSync(join(folder, backups.find(name => name.startsWith('MEMORY.md.history'))), 'utf8'), '{corrupt')
  assert.deepEqual(JSON.parse(fs.readFileSync(join(folder, backups.find(name => name.startsWith('MEMORY.md.recalls'))))), [['bad', { count: 'x', at: 1 }]])
  fs.writeFileSync(history, JSON.stringify({ invalid: true }))
  assert.deepEqual(files.journal.history(), [])
  assert.equal(fs.readdirSync(folder).filter(name => name.startsWith('MEMORY.md.history.json.corrupt-')).length, 2)
})

test('P2-019 malformed JSON and structurally invalid settings recover defaults and can be saved', async t => {
  const { dir, folder } = fixture(t)
  const path = join(folder, 'agent-plus.json')
  for (const invalid of ['{broken', '{"values":{"memorySearch":"wrong"}}']) {
    fs.writeFileSync(path, invalid)
    const settings = featureSettings(dir, {})
    assert.equal(settings.enabled('memorySearch'), true)
    let endpoint
    settings.register({ connection: { fetch: { register: route => { endpoint = route } } }, get: () => undefined,
      logger: { warn: assert.fail } }, {}, () => ({ enabled: false, supported: false }), {})
    const response = await endpoint.fetch(new Request('http://localhost/api', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'memorySearch', enabled: false }),
    }))
    assert.equal(response.status, 200)
    assert.equal(featureSettings(dir, {}).enabled('memorySearch'), false)
    assert.deepEqual(JSON.parse(fs.readFileSync(path)), { values: { memorySearch: false }, since: {} })
    assert.ok(fs.readdirSync(folder).filter(name => name.startsWith('agent-plus.json.corrupt-')).some(name =>
      fs.readFileSync(join(folder, name), 'utf8') === invalid))
  }
})

test('P2-024 one hundred charges coalesce into one disk write and stop flushes all received usage', async t => {
  const { dir, folder } = fixture(t)
  const ledgerPath = join(folder, 'prompt-cache-v1.json')
  const rename = fs.renameSync
  let writes = 0
  const mockedRename = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === ledgerPath) writes++
    return rename(from, to)
  })
  syncBuiltinESMExports()
  t.after(() => { mockedRename.mock.restore(); syncBuiltinESMExports() })
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const book = ledger(dir)
  const request = { provider: 'p', model: 'm', sessionId: 'id' }
  const usage = { inputTokens: 10, outputTokens: 1, cacheReadTokens: 5 }
  for (let i = 0; i < 100; i++) book.charge(request, 'normal', 'unowned', usage)
  assert.equal(writes, 0)
  assert.equal(book.report().periods[1].totals.normal.requests, 100)
  t.mock.timers.tick(100)
  assert.equal(writes, 1)
  assert.equal(ledger(dir).report().periods[1].totals.normal.requests, 100)
  const handlers = {}
  let dispose
  installPromptCache({
    profileContext: { dir }, get: () => undefined, on: (name, handler) => { handlers[name] = handler },
    effect: register => { dispose = register() }, inject: () => {},
  }, { mode: 'monitor' })
  await Array.fromAsync(handlers['llm/stream'](request, () => [
    { type: 'usage', usage }, { type: 'finish', reason: { kind: 'stop' } },
  ]))
  assert.equal(writes, 1)
  const before = JSON.parse(fs.readFileSync(ledgerPath))
  assert.equal(before[0].requests, 100)
  dispose()
  assert.equal(writes, 2)
  const after = JSON.parse(fs.readFileSync(ledgerPath))
  assert.equal(after[0].requests, 101)
  t.mock.timers.tick(100)
  assert.equal(writes, 2)
})

test('P2-024 explicit normal process exit flushes pending ledger and offline forecast journals', t => {
  const { dir, folder } = fixture(t)
  const script = `
    import { ledger } from './lib/prompt-cache/ledger.js'
    import { followupHistory } from './scripts/cache-policy/forecast.js'
    const request = { provider: 'p', model: 'm', sessionId: 'id' }
    const book = ledger(process.argv[1])
    const forecast = followupHistory(process.argv[1])
    for (let i = 0; i < 10; i++) {
      book.charge(request, 'normal', 'unowned', { inputTokens: 1, outputTokens: 1 })
      forecast.complete(request)
    }
    process.exit(0)
  `
  execFileSync(process.execPath, ['--input-type=module', '-e', script, dir], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
  })
  assert.equal(JSON.parse(fs.readFileSync(join(folder, 'prompt-cache-v1.json')))[0].requests, 10)
  assert.equal(fs.existsSync(join(folder, 'prompt-compression-v1.json')), false)
  assert.equal(JSON.parse(fs.readFileSync(join(folder, 'prompt-followups-v1.json')))[0].turns, 10)
  assert.ok(JSON.parse(fs.readFileSync(join(folder, 'prompt-calibration-v1.json'))).length > 0)
})
