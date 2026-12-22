import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { defaults } from '../../lib/kanban/index.js'
import { freezePrompt } from '../../lib/kanban/prompt.js'

test('a human review can collect large parent summaries within both dispatch limits', () => {
  const limit = defaults.kanbanPromptMaxChars
  assert.equal(limit, 64000)
  const patch = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')
  assert.equal(Number(/kanbanPromptMaxChars: (\d+)/.exec(patch)[1]), limit)
  const task = { id: 'D', title: '验收', body: '汇总', requireHumanReview: true }
  const parents = ['甲', '乙', '丙'].map(title => ({ title, summary: title.repeat(12000) }))
  const build = available => freezePrompt(task, parents, [], { available }, limit)
  const { prompt } = build(150000)
  for (const parent of parents) assert.ok(prompt.includes(parent.summary))
  assert.match(build(90000).error, /Token/)
  parents.push({ title: '丁', summary: '丁'.repeat(16000) }, { title: '戊', summary: '戊'.repeat(16000) })
  assert.match(build(300000).error, /字符/)
})
