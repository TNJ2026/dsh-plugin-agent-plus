import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import * as React from 'react'
import { agentB, mount } from './harness.js'

test('settings reveal the board, and the board creates, completes and comments through the host route', async t => {
  const host = await mount(t)
  const dom = new JSDOM('<main></main>', { url: 'http://localhost/', pretendToBeVisual: true })
  const { window } = dom
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(window.document.querySelector('main'))
  const registrations = new Map()
  let dispose
  t.after(async () => {
    await React.act(async () => root.unmount())
    dispose?.()
    assert.equal(registrations.size, 0)
    window.close()
    for (const key of ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT', 'fetch']) delete globalThis[key]
  })
  globalThis.fetch = (url, options = {}) => {
    assert.match(url, /^api\/dsh-personal-context\/(settings|kanban)$/)
    return host.route(new Request('http://host/' + url, options))
  }
  window.__ModuleLoader__ = { load({ id, factory }) {
    assert.equal(id, 'dsh-plugin-agent-plus')
    dispose = factory(() => React).apply({
      layout: {}, uiWorkspace: {},
      sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } },
      slots: {
      inject: (_, setup) => setup(),
      register(slot, component) {
        const key = slot.name + ':' + (slot.key ?? slot.id)
        registrations.set(key, component)
        return () => registrations.delete(key)
      },
    } })
  } }
  await React.act(async () => { window.eval(readFileSync(new URL('../../lib/client.js', import.meta.url), 'utf8')) })
  const settle = () => React.act(async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)) })
  await settle()
  assert.ok(!registrations.has('main:agent-plus-kanban'))

  await React.act(async () => root.render(React.createElement(registrations.get('settings.section:dsh-plugin-agent-plus'))))
  await settle()
  const toggle = () => [...window.document.querySelectorAll('[role=switch]')].find(input =>
    window.document.getElementById(input.getAttribute('aria-labelledby')).textContent === '看板')
  await React.act(async () => toggle().click())
  await settle()
  assert.ok(registrations.has('main:agent-plus-kanban'))
  assert.ok(registrations.has('sidebar.panellist:agent-plus-kanban'))

  await React.act(async () => root.render(React.createElement(registrations.get('main:agent-plus-kanban'))))
  await settle()
  const button = text => [...window.document.querySelectorAll('button')].find(node => node.textContent === text)
  const type = async (selector, value) => {
    const node = window.document.querySelector(selector)
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set
    await React.act(async () => {
      setter.call(node, value)
      node.dispatchEvent(new window.Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
    })
  }
  await React.act(async () => button('新建任务').click())
  await type('form [aria-label=标题]', 'Write report')
  await type('form [aria-label=负责智能体]', agentB)
  await React.act(async () => button('创建').click())
  await settle()
  const card = window.document.querySelector('.kb-card')
  assert.match(card.textContent, /Write report.*B/)

  await React.act(async () => card.click())
  await settle()
  await React.act(async () => button('推进为就绪').click())
  await settle()
  await type('[aria-label=完成摘要]', 'Report sent')
  await React.act(async () => button('完成').click())
  await settle()
  await type('textarea[aria-label=评论]', 'Thanks')
  await React.act(async () => button('评论').click())
  await settle()
  const detail = window.document.querySelector('.kb-detail').textContent
  assert.match(detail, /完成 · 修订 4/)
  assert.match(detail, /Report sent/)
  assert.match(detail, /Thanks/)
  const [task] = (await host.request()).body.tasks
  assert.equal(task.status, 'done')
  await React.act(async () => root.render(React.createElement(registrations.get('settings.section:dsh-plugin-agent-plus'))))
  await settle()
  await React.act(async () => toggle().click())
  await settle()
  assert.ok(!registrations.has('main:agent-plus-kanban'))
})
