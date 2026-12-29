import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerTools } from '../../lib/kanban/tools.js'

function declared() {
  const tools = new Map()
  registerTools({ tools: { register: tool => tools.set(tool.name, tool) }, effect: register => register() },
    { board: {}, agents: {}, enabled: () => false })
  return tools
}

test('kanban tool declarations state the constraints their validators enforce', () => {
  const tools = declared()
  const create = tools.get('kanban_create').parameters
  assert.deepEqual(create.required, ['title'])
  assert.deepEqual(create.properties.title, { type: 'string', minLength: 1, maxLength: 200 })
  assert.equal(create.properties.body.maxLength, 20000)
  assert.deepEqual(create.properties.parents, { type: 'array', maxItems: 50, items: { type: 'string', format: 'uuid' } })
  assert.equal(create.properties.attachments.maxItems, 4)
  assert.equal(create.properties.attachments.items.properties.content.format, 'base64')
  assert.match(create.properties.executionSourceTaskId.description, /^Reuse the conversation/)

  const complete = tools.get('kanban_complete').parameters
  assert.deepEqual(complete.properties.artifacts.items, { type: 'string', minLength: 1, maxLength: 1024 })
  assert.equal(complete.properties.artifacts.maxItems, 12)
  assert.deepEqual(tools.get('kanban_link').parameters.properties.revision, { type: 'integer', exclusiveMinimum: 0, maximum: Number.MAX_SAFE_INTEGER })
  assert.deepEqual(tools.get('kanban_show').parameters.properties.id, { type: 'string', format: 'uuid' })
  assert.deepEqual(tools.get('kanban_list').parameters.properties.assignee.anyOf[0], { type: 'string', const: 'me' })
  assert.deepEqual(tools.get('kanban_comment').parameters.properties.body, { type: 'string', minLength: 1, maxLength: 20000 })
  assert.deepEqual(tools.get('kanban_block').parameters.properties.reason, { type: 'string', minLength: 1, maxLength: 2000 })

  for (const tool of tools.values()) {
    assert.equal(tool.parameters.additionalProperties, false, tool.name)
    assert.ok(tool.parameters.properties.boardId.anyOf, tool.name)
    // Formats replace zod's verbose UUID and base64 patterns in every declaration.
    assert.doesNotMatch(JSON.stringify(tool.parameters), /0-9a-fA-F|0-9a-zA-Z\+/, tool.name)
  }
})
