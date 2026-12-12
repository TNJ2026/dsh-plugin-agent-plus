import assert from 'node:assert/strict'
import test from 'node:test'
import { observeDelegation } from '../lib/agent-delegation.js'

const messageId = 'delegate-message'
const requestId = 'request-key'
const inbound = { id: messageId, source: { kind: 'user', rpcId: requestId } }
const event = (type, data) => ({ type, data })
const insert = event('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [inbound] })
const turn = event('turn/start', { turn: 4 })
const claim = event('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [], removedCount: 1 })
const input = event('user/message', inbound)
const context = ['runtime-context', 'skill-catalog', 'time-context'].map(kind =>
  event('user/message', { id: kind, source: { kind } }))
const assistant = event('assistant/message', { turn: 4, message: { content: [{ type: 'text', text: 'Final result.' }] } })
const completed = event('turn/end', { turn: 4, reason: { kind: 'completed' } })

test('delegation status follows its durable message through the destination turn', () => {
  assert.equal(observeDelegation([], requestId), undefined)
  assert.deepEqual(observeDelegation([insert], requestId), { status: 'queued', messageId })
  assert.deepEqual(observeDelegation([insert, turn, claim, input], requestId), { status: 'running', messageId, turn: 4 })
  assert.deepEqual(observeDelegation([insert, turn, claim, input, ...context, assistant, completed], requestId), {
    status: 'completed', messageId, turn: 4, endReason: 'completed', reply: 'Final result.',
  })
})

test('mixed input, failed turns, and canceled inputs do not publish an unattributed reply', () => {
  const mixed = event('user/message', { id: 'steer', source: { kind: 'user', rpcId: 'other' } })
  const prefix = [insert, turn, claim, input]
  assert.deepEqual(observeDelegation([...prefix, mixed, assistant, completed], requestId), {
    status: 'ambiguous', messageId, turn: 4, endReason: 'completed',
  })
  assert.deepEqual(observeDelegation([...prefix, assistant, event('turn/end', { turn: 4, reason: { kind: 'error' } })], requestId), {
    status: 'failed', messageId, turn: 4, endReason: 'error',
  })
  assert.deepEqual(observeDelegation([insert, event('agent/inbox/spliced', { ...claim.data, outcome: 'canceled' })], requestId), {
    status: 'interrupted', messageId, endReason: 'canceled',
  })
})

test('an unopened step that requeues its claim stays queued rather than returning a failure', () => {
  const ended = event('turn/end', { turn: 4, reason: { kind: 'aborted' } })
  assert.deepEqual(observeDelegation([insert, turn, claim, insert, ended], requestId), { status: 'queued', messageId })
})
