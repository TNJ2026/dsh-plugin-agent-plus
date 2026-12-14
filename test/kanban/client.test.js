import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import * as React from 'react'
import { agentB, mount } from './harness.js'

test('settings reveal the board, and the board creates, completes and comments through the host route', async t => {
  const workspaces = ['one', 'two'].map(id => ({ id, path: '/' + id, title: id }))
  const host = await mount(t, { services: {
    workspaceRegistry: { list: () => workspaces, get: id => workspaces.find(item => item.id === id) },
    sessionController: { create() {}, resolveAgent() {} },
  } })
  const dom = new JSDOM('<main></main>', { url: 'http://localhost/', pretendToBeVisual: true })
  const { window } = dom
  // jsdom does not implement modal dialog methods.
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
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
  let pending
  globalThis.fetch = async (url, options = {}) => {
    assert.match(url, /^api\/dsh-personal-context\/(settings|kanban)$/)
    if (pending && options.body && JSON.parse(options.body).action === pending.action) await pending.promise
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
  const button = text => [...window.document.querySelectorAll('button')].find(node => (node.getAttribute('aria-label') ?? node.textContent) === text)
  const type = async (selector, value) => {
    const node = window.document.querySelector(selector)
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set
    await React.act(async () => {
      setter.call(node, value)
      node.dispatchEvent(new window.Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
    })
  }
  await React.act(async () => button('新建任务').click())
  const dialog = () => window.document.querySelector('dialog[open][aria-label=新建任务]')
  assert.equal(window.document.activeElement, dialog().querySelector('[aria-label=标题]'))
  assert.ok(button('创建').disabled)
  await type('form [aria-label=标题]', 'Discard me')
  const taskDialog = dialog()
  const picker = taskDialog.querySelector('input[type=file]')
  await React.act(async () => picker.dispatchEvent(new window.Event('cancel', { bubbles: true })))
  assert.ok(dialog() === taskDialog, 'canceling the file picker keeps the task dialog open')
  assert.equal(dialog().querySelector('[aria-label=标题]').value, 'Discard me')
  const attach = async names => {
    Object.defineProperty(picker, 'files', { configurable: true, value: names.map(name => new window.File(['abc'], name)) })
    await React.act(async () => picker.dispatchEvent(new window.Event('change', { bubbles: true })))
  }
  await attach(['a.txt'])
  await attach(['b.txt'])
  await React.act(async () => button('移除附件 a.txt').click())
  assert.ok(button('移除附件 b.txt'))
  await attach(['1', '2', '3', '4'])
  assert.match(dialog().querySelector('[role=alert]').textContent, /最多添加 4/)
  assert.equal(dialog().querySelectorAll('.kb-attachment').length, 1)
  await React.act(async () => dialog().dispatchEvent(new window.Event('cancel', { cancelable: true })))
  assert.equal(dialog(), null)
  await React.act(async () => button('新建任务').click())
  assert.equal(dialog().querySelector('[aria-label=标题]').value, '')
  await type('form [aria-label=标题]', 'Write report')
  await type('form [aria-label=负责智能体]', agentB)
  await React.act(async () => button('创建').click())
  await settle()
  assert.equal(dialog(), null)
  const card = window.document.querySelector('.kb-card')
  assert.match(card.textContent, /Write report.*B/)

  await React.act(async () => card.click())
  await settle()
  await React.act(async () => button('推进为就绪').click())
  await settle()
  await type('[aria-label=原因]', 'manual handling')
  await React.act(async () => button('阻塞').click())
  await settle()
  assert.ok(button('解除阻塞'))
  await type('[aria-label=完成摘要]', 'Report sent')
  const comment = 'textarea[aria-label=评论]'
  pending = { action: 'transition', ...Promise.withResolvers() }
  await React.act(async () => button('完成').click())
  await type(comment, 'Thanks')
  pending.resolve()
  await settle()
  assert.equal(window.document.querySelector(comment).value, 'Thanks')
  assert.equal(button('评论').disabled, false)
  pending = { action: 'comment', ...Promise.withResolvers() }
  await React.act(async () => button('评论').click())
  await type(comment, 'Next draft')
  pending.resolve()
  pending = undefined
  await settle()
  assert.equal(window.document.querySelector(comment).value, 'Next draft')
  const panel = window.document.querySelector('.kb-detail')
  const [header, body] = panel.children
  assert.equal(header.querySelector('h2').textContent, 'Write report')
  assert.deepEqual([...header.querySelectorAll('button')].map(button => button.textContent), ['刷新', '归档', '关闭'])
  assert.ok(![...body.querySelectorAll('button')].some(button => button.textContent === '归档'))
  assert.ok(body.querySelector(comment))
  assert.equal(window.getComputedStyle(panel).overflow, 'hidden')
  assert.equal(window.getComputedStyle(body).overflow, 'auto')
  const detail = panel.textContent
  assert.match(detail, /完成 · 修订 5/)
  assert.match(detail, /Report sent/)
  assert.match(detail, /Thanks/)
  await React.act(async () => button('评论').click())
  await settle()
  assert.equal(window.document.querySelector(comment).value, '')
  assert.deepEqual([...window.document.querySelectorAll('.kb-detail .kb-list pre')].map(node => node.textContent), ['manual handling', 'Thanks', 'Next draft'])
  const [task] = (await host.request()).body.tasks
  assert.equal(task.status, 'done')
  await React.act(async () => button('关闭').click())
  await React.act(async () => button('显示归档').click())
  assert.equal(window.document.querySelectorAll('.kb-column').length, 7)
  await React.act(async () => button('显示归档').click())
  assert.equal(window.document.querySelectorAll('.kb-column').length, 6)
  await React.act(async () => button('新建任务').click())
  const parent = dialog().querySelector('.kb-parents input')
  await React.act(async () => parent.click())
  assert.match(dialog().querySelector('summary').textContent, /已选 1 项/)
  await React.act(async () => parent.click())
  assert.match(dialog().querySelector('summary').textContent, /可多选/)
  await React.act(async () => button('取消').click())
  await React.act(async () => button('新建看板').click())
  await type('input[aria-label=看板名称]', 'Research')
  await React.act(async () => button('创建看板').click())
  await settle()
  const board = window.document.querySelector('[aria-label=切换看板]')
  assert.equal(board.selectedOptions[0].textContent, 'Research')
  assert.equal(window.document.querySelector('.kb-card'), null)
  await React.act(async () => button('新建任务').click())
  await type('form [aria-label=标题]', 'Research task')
  await type('form [aria-label=负责智能体]', 'default:')
  assert.ok(button('创建').disabled)
  await type('form [aria-label=执行工作区]', 'default:two')
  assert.equal(window.document.querySelector('form [aria-label=审阅智能体] option[value="default:"]'), null)
  await type('form [aria-label=审阅智能体]', agentB)
  await React.act(async () => button('创建').click())
  await settle()
  assert.match(window.document.querySelector('.kb-card').textContent, /Research task/)
  assert.match(window.document.querySelector('.kb-card').textContent, /默认 Agent · two/)
  await React.act(async () => window.document.querySelector('.kb-card').click())
  await settle()
  assert.equal(window.document.querySelector('[aria-label=执行工作区]').value, 'default:two')
  await type('[aria-label=执行工作区]', 'default:one')
  await React.act(async () => button('保存').click())
  await settle()
  assert.match(window.document.querySelector('.kb-card').textContent, /默认 Agent · one/)
  await React.act(async () => button('关闭').click())
  host.agents.agents.get(agentB).enabled = false
  await type('[aria-label=切换看板]', 'default')
  await settle()
  assert.equal(window.document.querySelectorAll('.kb-card').length, 1)
  assert.match(window.document.querySelector('.kb-card').textContent, /Write report.*B（已停用）/)
  await React.act(async () => window.document.querySelector('.kb-card').click())
  await settle()
  assert.match(window.document.querySelector('.kb-detail small').textContent, /B（已停用）/)

  const stored = host.storage.data.get('tasks').get(task.id)
  const runId = crypto.randomUUID()
  Object.assign(stored, { status: 'blocked', pendingVerificationRunId: runId })
  host.storage.data.get('runs').set(runId, { id: runId, taskId: task.id, status: 'unknown', stop: { kind: 'user' }, endedAt: Date.now(), reconcileAfter: Date.now() + 60000 })
  let confirmation
  window.confirm = message => { confirmation = message; return false }
  await React.act(async () => button('刷新').click())
  await settle()
  assert.ok(button('立即重试清理'))
  assert.match(window.document.querySelector('.kb-detail').textContent, /会话清理未完成/)
  await React.act(async () => button('确认已核对').click())
  assert.match(confirmation, /仍会阻塞/)
  assert.doesNotMatch(confirmation, /自动派发/)
  const late = host.storage.data.get('runs').get(runId)
  Object.assign(late, { reservationId: 'late', reconcileRetired: true, reconcileAfter: undefined })
  let refresh
  const schedule = globalThis.setTimeout
  const timer = t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 30000) refresh = fn
    return schedule(fn, ms, ...args)
  })
  await React.act(async () => button('刷新').click())
  await settle()
  timer.mock.restore()
  assert.equal(typeof refresh, 'function')
  Object.assign(late, { sessionId: 'late', archived: true })
  await React.act(async () => { await refresh() })
  await settle()
  assert.match(window.document.querySelector('.kb-detail').textContent, /执行会话已归档/)

  Object.assign(stored, { status: 'archived', reviewOf: { taskId: crypto.randomUUID(), runId }, body: 'Check original',
    reviewContext: { title: 'Original', body: 'Original body', summary: 'Frozen candidate' } })
  await React.act(async () => button('刷新').click())
  await settle()
  await React.act(async () => button('复制为独立任务').click())
  assert.equal(dialog().querySelector('[aria-label=标题]').value, task.title)
  assert.equal(dialog().querySelector('[aria-label=正文]').value, 'Check original')
  assert.match(dialog().textContent, /Original body.*Frozen candidate/)
  assert.equal(dialog().querySelector('[aria-label=负责智能体]').value, '')
  await React.act(async () => button('创建').click())
  await settle()
  const copy = (await host.request()).body.tasks.find(row => row.id !== task.id)
  assert.equal(copy.reviewOf, undefined)
  assert.deepEqual(copy.reviewContext, stored.reviewContext)
  assert.equal(copy.assigneeId, null)
  assert.equal(copy.status, 'todo')
  await React.act(async () => root.render(React.createElement(registrations.get('settings.section:dsh-plugin-agent-plus'))))
  await settle()
  await React.act(async () => toggle().click())
  await settle()
  assert.ok(!registrations.has('main:agent-plus-kanban'))
})
