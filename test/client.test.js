import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import * as React from 'react'

test('client shows approvals and validation errors, preserves drafts, and follows the personal preset', async t => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  const { window } = dom
  const { document } = window
  globalThis.window = window
  globalThis.document = document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { createRoot } = await import('react-dom/client')
  const mount = document.getElementById('root')
  const root = createRoot(mount)
  let disposeSlots
  t.after(async () => {
    await React.act(async () => root.unmount())
    disposeSlots?.()
    window.close()
    delete globalThis.window
    delete globalThis.document
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  })

  let view
  let onSessionsChanged
  const registrations = []
  const state = { byId: { current: {
    projectionValues: { agentPreset: 'dsh-personal-chat' }, retainedBy: { mainView: 1 },
  } } }
  window.__ModuleLoader__ = { load({ factory }) {
    disposeSlots = factory(name => { assert.equal(name, 'react'); return React }).apply({
      sessions: { list: { getSnapshot: () => state, subscribe: listener => {
        onSessionsChanged = listener
        return () => { onSessionsChanged = null }
      } } },
      slots: { inject: (_name, initialize) => initialize(), register: (slot, component) => {
        registrations.push(slot.label)
        view = component
        return () => { view = null }
      } },
    })
  } }

  const submissions = []
  const decision = []
  let saved = '初始记忆'
  let items = [{ id: 'proposal-1', source: 'review', origin: { sessionId: 'session-1', messageId: 'message-1', excerpt: '以前的原话' },
    request: { action: 'add', target: 'memory', content: '新的经验', applies_when: '仅 Web', on_demand: true } }]
  const fetch = async (url, options) => {
    if (url.includes('/session?')) return Response.json({ mode: 'locked', injection: 'on' })
    if (url.endsWith('/files')) {
      if (options.method === 'POST') {
        const change = JSON.parse(options.body)
        submissions.push(change)
        if (change.value.startsWith('<!--')) return Response.json({ error: '草稿包含保留标记，请移除。' }, { status: 400 })
        saved = change.value
      }
      return Response.json({ values: { memory: saved, soul: '助手设定', user: '用户偏好' }, revisions: { memory: 'revision-1' } })
    }
    assert.ok(url.endsWith('/approvals'))
    if (options.method === 'POST') {
      decision.push(JSON.parse(options.body))
      items = []
      return Response.json({ items, outcome: 'approved' })
    }
    return Response.json({ items })
  }
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  new Function('window', 'document', 'fetch', source)(window, document, fetch)
  assert.deepEqual(registrations, ['个人上下文'])
  await React.act(async () => root.render(React.createElement(view, {
    sessionId: 'current', useSession: select => select({}), useSessions: select => select(state),
  })))
  assert.match(mount.textContent, /使用此会话已锁定的个人上下文/)
  assert.match(mount.textContent, /session-1.*message-1.*以前的原话.*仅 Web/)
  assert.match(mount.textContent, /使用 memory_search 按需召回/)

  const memory = mount.querySelector('#dsh-personal-context-panel-memory textarea')
  const save = mount.querySelector('button[aria-label="保存 Memory"]')
  const approve = mount.querySelector('button.pc-approve')
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
  const write = value => React.act(async () => {
    setValue.call(memory, value)
    memory.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  const draft = '<!-- dsh-memory-record:abcd -->'
  await write(draft)
  assert.equal(approve.disabled, true)
  await React.act(async () => save.click())
  assert.equal(memory.value, draft)
  assert.match(mount.textContent, /草稿包含保留标记，请移除/)
  assert.deepEqual(submissions, [{ field: 'memory', value: draft, revision: 'revision-1' }])

  const memoryTab = mount.querySelector('#dsh-personal-context-tab-memory')
  await React.act(async () => memoryTab.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
  assert.equal(document.activeElement.id, 'dsh-personal-context-tab-soul')
  await React.act(async () => memoryTab.click())
  assert.equal(memory.value, draft)
  await write('修改后的记忆')
  await React.act(async () => save.click())
  assert.match(mount.textContent, /已保存 Memory/)
  assert.equal(approve.disabled, false)
  await React.act(async () => approve.click())
  assert.deepEqual(decision, [{ id: 'proposal-1', decision: 'approve' }])
  assert.match(mount.textContent, /已批准并写入记忆/)

  state.byId.current.projectionValues.agentPreset = 'standard'
  onSessionsChanged()
  assert.equal(view, null)
})
