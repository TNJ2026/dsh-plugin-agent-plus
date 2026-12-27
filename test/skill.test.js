import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openReviewMetrics } from '../lib/review-metrics.js'
import { SkillWriteError, readSkill, skillMarkdown } from '../lib/skill-files.js'
import { openSkillProposals, skillProposalKey } from '../lib/skill-proposals.js'
import { installSkillReview, skillReviewDefaults, skillTurns } from '../lib/skill-review.js'

function memoryStorage(beforeDelete) {
  const stores = new Map()
  return { open: async ({ name, tables }) => ({
    table: table => {
      const key = name + ':' + table
      if (!stores.has(key)) stores.set(key, new Map())
      const records = stores.get(key)
      return {
        get: id => records.get(id), entries: () => records.entries(),
        put: async (id, record) => records.set(id, tables[table].valueSchema.parse(record)),
        delete: async id => {
          await beforeDelete?.(table, id)
          return records.delete(id)
        },
      }
    },
    close: async () => {},
  }) }
}

/** One completed turn per entry: `tools` successful calls, optional `failed` erroring calls. */
function turnEvents(turns) {
  const events = []
  turns.forEach(({ provider = 'p', tools = 0, failed = 0, user = '帮我部署', assistant = '部署完成并通过健康检查' }, index) => {
    events.push({ type: 'turn/start' })
    events.push({ type: 'user/message', data: { id: `user-${index}`, source: { kind: 'user' }, content: [{ type: 'text', text: user }] } })
    events.push({ type: 'request/header', data: { header: { config: { provider, model: 'm' } } } })
    for (let call = 0; call < tools + failed; call++) {
      const callId = `call-${index}-${call}`
      events.push({ type: 'tool/call', data: { callId, name: 'bash', arguments: JSON.stringify({ command: `step ${call}` }) } })
      events.push({ type: 'tool/result', data: { message: { source: { callId }, isError: call >= tools,
        content: [{ type: 'text', text: call >= tools ? 'exit 1' : 'ok' }] } } })
    }
    events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: assistant }] } } })
    events.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  })
  return events.map((event, seq) => ({ ...event, seq }))
}

const deploySkill = {
  action: 'create', name: 'deploy-web', description: '部署 Web 服务并检查健康状态时使用。',
  body: '## 步骤\n\n1. 构建\n2. 部署\n3. 检查 /health', reason: '多步部署流程已验证成功。', evidence: '帮我部署',
}

async function harness(t, events, { output = () => deploySkill, settings = {}, catalog = [], failModel = 0, beforeDelete } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'skill-review-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const workspace = join(dir, 'repo')
  mkdirSync(join(workspace, '.git'), { recursive: true })
  mkdirSync(join(workspace, 'src'))
  const personalDir = join(dir, 'personal-skills')
  const storageDomain = memoryStorage(beforeDelete)
  const context = { profileContext: { dir }, storageDomain }
  const metrics = await openReviewMetrics(context, 'skill')
  const proposals = await openSkillProposals(context, metrics, personalDir)
  let listener
  const requests = []
  const warnings = []
  const disposers = []
  const settled = []
  let reviewedThrough = -1
  const review = {
    storageDomain: { open: async spec => {
      const domain = await storageDomain.open(spec)
      return { ...domain, table: name => {
        const table = domain.table(name)
        return { ...table, put: async (id, value) => {
          await table.put(id, value)
          if (value.pending) return
          reviewedThrough = Math.max(reviewedThrough, value.through)
          for (const waiter of [...settled]) {
            if (waiter.through > value.through) continue
            settled.splice(settled.indexOf(waiter), 1)
            waiter.resolve()
          }
        } }
      } }
    } },
    sessionQuery: { observeSession: async () => ({ events, [Symbol.dispose]() {} }) },
    llm: { async *stream(input) {
      requests.push({ ...input, payload: JSON.parse(input.messages[0].content[0].text) })
      if (failModel > 0) {
        failModel--
        throw new Error('model unavailable')
      }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify(output(requests.at(-1).payload)) } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } }
    } },
    get: name => name === 'skills' ? { list: async () => catalog } : undefined,
    on: (_type, handler) => { listener = handler; return () => { listener = undefined } },
    async effect(run) { for await (const dispose of run()) disposers.push(dispose) },
    logger: { warn: (format, ...args) => warnings.push(format + ' ' + args.join(' ')) },
  }
  let ready
  installSkillReview({ inject: (_deps, apply) => { ready = apply(review) } }, () => true, proposals, metrics,
    { ...skillReviewDefaults, enabled: true, ...settings })
  await ready
  t.after(async () => {
    for (const dispose of disposers.reverse()) await dispose()
    await proposals.close()
    await metrics.close()
  })
  const ends = events.filter(event => event.type === 'turn/end')
  return {
    workspace, personalDir, proposals, metrics, requests, warnings,
    /**
     * Notify the end of 1-based turn `turn`. Waits until the review settles through it, or, when the turn
     * is expected to stay unsettled (`settles: false`), until the in-flight review stops issuing work.
     */
    async end(turn, { cwd = join(workspace, 'src'), settles = true } = {}) {
      const event = ends[turn - 1]
      // A turn already reviewed writes no further progress, so only wait for the review to finish its scan.
      if (reviewedThrough >= event.seq) settles = false
      const done = new Promise(resolve => settled.push({ through: event.seq, resolve }))
      listener({ id: 'session-1', header: { cwd }, requestHeader: () => events.findLast(e => e.type === 'request/header' && e.seq <= event.seq).data.header }, event)
      if (settles) return done
      await new Promise(resolve => setTimeout(resolve, 50))
    },
    decide: (id, decision, scope) => proposals.resolve(id, decision, scope, new AbortController().signal),
  }
}

test('skill turns keep tool steps with their error state', () => {
  const [turn] = skillTurns(turnEvents([{ tools: 2, failed: 1 }]), -1, 100)
  assert.deepEqual(turn.steps.map(step => [step.tool, step.error, step.result]),
    [['bash', false, 'ok'], ['bash', false, 'ok'], ['bash', true, 'exit 1']])
  assert.deepEqual(turn.user, [{ id: 'user-0', text: '帮我部署' }])
})

test('only complex turns reach the model, and a proposal waits for approval before any write', async t => {
  const runner = await harness(t, turnEvents([{ tools: 2 }, { tools: 5 }]))
  await runner.end(1)
  assert.equal(runner.requests.length, 0)
  await runner.end(2)
  assert.equal(runner.requests.length, 1)
  assert.equal(runner.requests[0].purpose, 'personal-skill-review')
  assert.equal(runner.requests[0].payload.turn.steps.length, 5)

  const [proposal] = runner.proposals.list()
  const project = realpathSync(runner.workspace)
  assert.equal(proposal.project, project)
  assert.deepEqual(proposal.origin, { sessionId: 'session-1', messageId: 'user-1', excerpt: '帮我部署' })
  assert.equal(proposal.paths.project, join(project, '.dsh/skills/deploy-web/SKILL.md'))
  assert.equal(readSkill(proposal.paths.project), undefined)

  assert.equal((await runner.decide(proposal.id, 'approve')).status, 400)
  const approved = await runner.decide(proposal.id, 'approve', 'project')
  assert.equal(approved.outcome, 'approved')
  assert.equal(readFileSync(proposal.paths.project, 'utf8'), skillMarkdown({ name: 'deploy-web', description: deploySkill.description, body: deploySkill.body }))
  assert.match(readFileSync(proposal.paths.project, 'utf8'), /^---\nname: deploy-web\ndescription: "部署 Web 服务/)
  assert.deepEqual(runner.proposals.list(), [])
  assert.deepEqual(runner.metrics.summary(true, 4).proposals, { queued: 0, duplicate: 0, blocked: 0, approved: 1, rejected: 0 })

  // Re-running the reviewed turn neither calls the model nor recreates the handled proposal.
  await runner.end(2)
  assert.equal(runner.requests.length, 1)
})

test('personal scope is an explicit choice and an existing file is never overwritten by a create', async t => {
  const runner = await harness(t, turnEvents([{ tools: 5 }, { tools: 5, user: '再部署一次' }]),
    { output: payload => ({ ...deploySkill, evidence: payload.turn.user[0] }) })
  await runner.end(1)
  const [first] = runner.proposals.list()
  assert.equal((await runner.decide(first.id, 'approve', 'personal')).path, join(runner.personalDir, 'deploy-web/SKILL.md'))

  await runner.end(2)
  const [second] = runner.proposals.list()
  assert.equal(second.origin.excerpt, '再部署一次')
  assert.equal((await runner.decide(second.id, 'approve', 'personal')).status, 409)
  assert.equal((await runner.decide(second.id, 'reject')).outcome, 'rejected')
  assert.equal(runner.metrics.summary(true, 4).proposals.rejected, 1)
})

test('updates target the existing editable skill and conflict when it changed', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'skill-update-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'deploy-web', 'SKILL.md')
  mkdirSync(join(dir, 'deploy-web'))
  const before = [
    '---', 'name: deploy-web', 'description: |-',
    '  旧描述', 'disable-model-invocation: true', 'user-invocable: false', 'metadata:',
    '  owner: ops', '---', '', 'Old steps', '',
  ].join('\n')
  writeFileSync(path, before)
  const catalog = [
    { name: 'deploy-web', description: '旧描述', source: 'project-dsh', path },
    { name: 'bundled-tool', description: '自带', source: 'bundled', path: join(dir, 'bundled.md') },
  ]
  const outputs = [
    { ...deploySkill, action: 'update' },
    { ...deploySkill, action: 'update', name: 'bundled-tool' },
    { ...deploySkill, name: 'bundled-tool' },
  ]
  const runner = await harness(t, turnEvents([{ tools: 5 }, { tools: 5 }, { tools: 5 }]), {
    catalog,
    output: () => outputs.shift(),
  })
  await runner.end(1)
  assert.deepEqual(runner.requests[0].payload.existingSkills.map(skill => skill.editable), [true, false])
  const [update] = runner.proposals.list()
  assert.equal(update.paths.update, path)
  assert.equal(update.target.before, before)

  await runner.end(2)
  await runner.end(3)
  assert.equal(runner.proposals.list().length, 1)
  assert.deepEqual(runner.metrics.summary(true, 4).proposals, { queued: 1, duplicate: 1, blocked: 1, approved: 0, rejected: 0 })

  writeFileSync(path, 'edited by hand\n')
  assert.equal((await runner.decide(update.id, 'approve')).status, 409)
  writeFileSync(path, before)
  assert.equal((await runner.decide(update.id, 'approve')).outcome, 'approved')
  const written = readFileSync(path, 'utf8')
  assert.equal(written, update.preview)
  assert.match(written, /disable-model-invocation: true\nuser-invocable: false\nmetadata:\n  owner: ops/)
  assert.match(written, /部署 Web 服务/)
  assert.match(written, /检查 \/health/)
})

test('a failed approval cleanup can only finish the previously approved write', async t => {
  let fail = true
  const runner = await harness(t, turnEvents([{ tools: 5 }]), {
    beforeDelete(table) {
      if (table === 'proposals' && fail) {
        fail = false
        throw new Error('approval deletion failed')
      }
    },
  })
  await runner.end(1)
  const [{ id, paths, preview }] = runner.proposals.list()
  await assert.rejects(runner.decide(id, 'approve', 'project'), /approval deletion failed/)
  assert.equal(readFileSync(paths.project, 'utf8'), preview)
  assert.equal(runner.proposals.list()[0].approvalPath, paths.project)
  assert.deepEqual(await runner.decide(id, 'approve', 'personal'), { outcome: 'approved', path: paths.project })
  assert.equal(readSkill(paths.personal), undefined)
  assert.deepEqual(runner.proposals.list(), [])
})

test('a skipped turn in a backlog does not reset the following turn’s retries', async t => {
  const runner = await harness(t, turnEvents([{ tools: 5 }, { tools: 0 }, { tools: 5 }]), {
    settings: { dailyRequestLimit: 10 },
    output(payload) {
      if (payload.turn.steps.length && runner.requests.length > 1) throw new Error('model unavailable')
      return null
    },
  })
  await runner.end(1)
  for (let attempt = 0; attempt < 4; attempt++) await runner.end(3, { settles: false })
  assert.equal(runner.requests.length, 4)
  assert.match(runner.warnings.at(-1), /跳过/)
})

test('a 4 KiB input budget fits a large catalog and still checks omitted names', async t => {
  const catalog = Array.from({ length: 50 }, (_, index) => ({
    name: 'existing-' + index, description: '这是已有技能的详细说明。'.repeat(25), source: 'runtime',
  }))
  const runner = await harness(t, turnEvents([{ tools: 5 }]), {
    catalog, settings: { maxInputBytes: 4096 },
    output: () => ({ ...deploySkill, name: 'existing-49' }),
  })
  await runner.end(1)
  const [request] = runner.requests
  assert.ok(Buffer.byteLength(request.system) + Buffer.byteLength(request.messages[0].content[0].text) <= 4096)
  assert.equal(request.payload.turn.steps.length, 5)
  assert.ok(request.payload.existingSkills.length > 0)
  assert.ok(request.payload.existingSkills.every(skill => skill.name !== 'existing-49'))
  assert.equal(runner.metrics.summary(true, 4).proposals.duplicate, 1)
  assert.deepEqual(runner.proposals.list(), [])
})

test('a failed model call retries on the next turn and the daily budget defers later turns', async t => {
  const runner = await harness(t, turnEvents([{ tools: 5 }, { tools: 5 }, { tools: 5 }]),
    { settings: { dailyRequestLimit: 2 }, failModel: 1 })
  await runner.end(1, { settles: false })
  assert.equal(runner.requests.length, 1)
  assert.equal(runner.proposals.list().length, 0)
  assert.match(runner.warnings.at(-1), /model unavailable/)
  await runner.end(2, { settles: false })
  // The retry of turn 1 succeeds; turn 2 then waits for budget.
  assert.equal(runner.requests.length, 2)
  assert.equal(runner.proposals.list().length, 1)
  await runner.end(3, { settles: false })
  assert.equal(runner.requests.length, 2)
  assert.deepEqual(runner.metrics.summary(true, 2).budget, { used: 2, dailyRequestLimit: 2 })
})

test('a turn whose review keeps failing is skipped after three attempts', async t => {
  const runner = await harness(t, turnEvents([{ tools: 5 }, { tools: 1 }, { tools: 1 }, { tools: 5 }]), { failModel: 3 })
  await runner.end(1, { settles: false })
  await runner.end(2, { settles: false })
  await runner.end(3, { settles: false })
  assert.equal(runner.requests.length, 3)
  await runner.end(4)
  // The fourth notification skips turn 1 without another call and reviews turn 4.
  assert.equal(runner.requests.length, 4)
  assert.match(runner.warnings.join('\n'), /次尝试后跳过。 session-1 \d+ 3$/)
  assert.equal(runner.proposals.list().length, 1)
})

test('a broken model output counts as blocked and null proposes nothing', async t => {
  const outputs = [{ action: 'create', name: 'Not Valid', description: 'x', body: 'y', reason: 'z' }, null]
  const runner = await harness(t, turnEvents([{ tools: 5 }, { tools: 5 }]), { output: () => outputs.shift() })
  await runner.end(1)
  await runner.end(2)
  assert.equal(runner.requests.length, 2)
  assert.deepEqual(runner.proposals.list(), [])
  assert.equal(runner.metrics.summary(true, 4).proposals.blocked, 1)
})

test('writes refuse a skill directory that resolves outside its root', async t => {
  const runner = await harness(t, turnEvents([{ tools: 5 }]))
  await runner.end(1)
  const [proposal] = runner.proposals.list()
  const outside = mkdtempSync(join(tmpdir(), 'skill-outside-'))
  t.after(() => rmSync(outside, { recursive: true, force: true }))
  mkdirSync(join(runner.workspace, '.dsh', 'skills'), { recursive: true })
  symlinkSync(outside, join(runner.workspace, '.dsh', 'skills', 'deploy-web'))
  await assert.rejects(runner.decide(proposal.id, 'approve', 'project'), SkillWriteError)
  assert.equal(runner.proposals.list().length, 1)
})

test('proposal IDs are deterministic per reviewed turn', () => {
  assert.equal(skillProposalKey('a', 3), skillProposalKey('a', 3))
  assert.notEqual(skillProposalKey('a', 3), skillProposalKey('a', 4))
})

test('delegated and mixed turns cannot supply skill evidence', () => {
  const events = turnEvents([{ tools: 5 }, { tools: 5 }, { tools: 5 }])
  const users = events.filter(event => event.type === 'user/message')
  users[0].data.source.rpcId = 'delegate-' + '0'.repeat(64)
  events.splice(users[1].seq + 1, 0, { ...users[1], data: { ...users[1].data,
    source: { kind: 'user', rpcId: 'delegate-reply-' + crypto.randomUUID() } } })
  assert.deepEqual(skillTurns(events, -1, events.at(-1).seq).map(turn => turn.user[0].id), ['user-2'])
})

test('a skill edited while the review model is responding is never staged', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'skill-race-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'SKILL.md')
  const before = skillMarkdown(deploySkill)
  writeFileSync(path, before)
  const runner = await harness(t, turnEvents([{ tools: 5 }]), {
    catalog: [{ name: deploySkill.name, description: deploySkill.description, source: 'project-dsh', path }],
    output: () => {
      writeFileSync(path, before + 'New user instructions')
      return { ...deploySkill, action: 'update' }
    },
  })
  await runner.end(1)
  assert.equal(runner.requests[0].payload.existingSkills[0].editable, true)
  assert.deepEqual(runner.proposals.list(), [])
  assert.equal(runner.metrics.summary(true).proposals.blocked, 1)
  assert.equal(readFileSync(path, 'utf8'), before + 'New user instructions')
})

test('skill review sends each turn to its own provider and excludes CLI tool steps', { timeout: 3000 }, async t => {
  const runner = await harness(t, turnEvents([
    { tools: 0 }, { tools: 5, provider: 'agent-plus-claude', user: 'private-cli' },
    { tools: 5, provider: 'other', user: 'other-step' }, { tools: 5, user: 'public-step' },
  ]))
  await runner.end(1)
  await runner.end(2, { settles: false })
  await runner.end(4)
  assert.deepEqual(runner.requests.map(request => request.provider), ['other', 'p'])
  assert.doesNotMatch(JSON.stringify(runner.requests.map(request => request.payload)), /private-cli/)
})
