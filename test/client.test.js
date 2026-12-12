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
  const settings = new Map()
  const state = { byId: { current: {
    projectionValues: { agentPreset: 'dsh-personal-chat' }, retainedBy: { mainView: 1 },
  } } }
  window.__ModuleLoader__ = { load({ id, factory }) {
    assert.equal(id, 'dsh-plugin-agent-plus')
    disposeSlots = factory(name => { assert.equal(name, 'react'); return React }).apply({
      sessions: { list: { getSnapshot: () => state, subscribe: listener => {
        onSessionsChanged = listener
        return () => { onSessionsChanged = null }
      } } },
      slots: { inject: (_name, initialize) => initialize(), register: (slot, component) => {
        if (slot.name !== 'conversation.view') {
          settings.set(slot.name, component)
          return () => settings.delete(slot.name)
        }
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
  const review = {
    enabled: true,
    calls: { started: 1, completed: 2, failed: 1, withUsage: 2, inputTokens: 140,
      cacheReadTokens: 200, cacheWriteTokens: 10, outputTokens: 60 },
    proposals: { queued: 1, duplicate: 2, blocked: 1, approved: 1, rejected: 1 },
  }
  const skillDecisions = []
  let skillItems = [{ id: 'a'.repeat(64), action: 'create', reason: '部署流程已验证。',
    skill: { name: 'deploy-web', description: '部署 Web 服务时使用。', body: '1. 构建\n2. 部署' },
    preview: '---\nname: deploy-web\ndescription: "部署 Web 服务时使用。"\n---\n\n1. 构建\n2. 部署\n',
    origin: { sessionId: 'session-2' },
    paths: { project: '/repo/.dsh/skills/deploy-web/SKILL.md', personal: '/home/.dsh/skills/deploy-web/SKILL.md' } }]
  const skillReview = { ...review, proposals: { queued: 1, duplicate: 0, blocked: 0, approved: 0, rejected: 0 } }
  const toolSearchChanges = []
  let toolSearch = { enabled: false, tools: ['mcp__*'], supported: true }
  const flags = { reviewEnabled: true, reviewCorrectionTrigger: false, skillReviewEnabled: false }
  const fetch = async (url, options) => {
    if (url.endsWith('/settings')) {
      if (options.method === 'POST') {
        const { key, enabled } = JSON.parse(options.body)
        if (key === 'skillReviewEnabled') return Response.json({ error: '测试写入失败' }, { status: 500 })
        flags[key] = enabled
      }
      return Response.json({ values: flags, toolSearchSupported: false, tools: ['mcp__*'],
        limits: { batchTurns: 9, memoryDaily: 11, skillDaily: 6, minToolCalls: 4 } })
    }
    if (url.endsWith('/tool-search')) {
      if (options.method === 'POST') {
        toolSearchChanges.push(JSON.parse(options.body))
        toolSearch = { ...toolSearch, ...JSON.parse(options.body) }
      }
      return Response.json(toolSearch)
    }
    if (url.endsWith('/skills')) {
      if (options.method === 'POST') {
        skillDecisions.push(JSON.parse(options.body))
        skillItems = []
        return Response.json({ items: skillItems, outcome: 'approved', path: '/repo/.dsh/skills/deploy-web/SKILL.md', review: skillReview })
      }
      return Response.json({ items: skillItems, review: skillReview })
    }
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
    return Response.json({ items, review })
  }
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  new Function('window', 'document', 'fetch', source)(window, document, fetch)
  assert.deepEqual(registrations, ['个人上下文'])
  assert.equal(settings.get('settings.section'), settings.get('plugins.bundle.config'))
  await React.act(async () => root.render(React.createElement(settings.get('settings.section'))))
  const switches = [...mount.querySelectorAll('[role=switch]')]
  const switchFor = title => switches.find(input => document.getElementById(input.getAttribute('aria-labelledby')).textContent === title)
  assert.equal(switches.length, 14)
  assert.ok(switches.every(input => document.getElementById(input.getAttribute('aria-describedby')).textContent))
  assert.match(mount.textContent, /每 9 轮.*每天最多 11 次/)
  assert.equal(switchFor('工具按需加载').disabled, true)
  await React.act(async () => switchFor('后台记忆复盘').click())
  assert.equal(flags.reviewEnabled, false)
  assert.equal(switchFor('纠正后提前复盘').disabled, true)
  await React.act(async () => switchFor('后台技能提议').click())
  assert.equal(switchFor('后台技能提议').checked, false)
  assert.match(mount.querySelector('[role=alert]').textContent, /测试写入失败/)
  await React.act(async () => root.render(React.createElement(view, {
    sessionId: 'current', useSession: select => select({}), useSessions: select => select(state),
  })))
  assert.match(mount.textContent, /使用此会话已锁定的个人上下文/)
  assert.match(mount.textContent, /session-1.*message-1.*以前的原话.*仅 Web/)
  assert.match(mount.textContent, /使用 memory_search 按需召回/)
  assert.match(mount.textContent, /采纳 1\/2（50%） · 重复 2\/6（33%）/)
  assert.match(mount.textContent, /2\/4 次报告用量 · 输入 140 tokens · 缓存读\/写 200\/10 tokens · 输出 60 tokens/)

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

  assert.match(mount.textContent, /技能提议1 项待审批/)
  assert.match(mount.textContent, /新建技能 · deploy-web.*部署流程已验证.*session-2/)
  assert.match(mount.textContent, /项目技能 · \/repo\/\.dsh\/skills\/deploy-web\/SKILL\.md/)
  assert.equal(mount.querySelector('.pc-skill-body pre').textContent, skillItems[0].preview)
  const saveToProject = [...mount.querySelectorAll('button')].find(button => button.textContent === '保存到项目')
  await React.act(async () => saveToProject.click())
  assert.deepEqual(skillDecisions, [{ id: 'a'.repeat(64), decision: 'approve', scope: 'project' }])
  assert.match(mount.textContent, /已保存技能：\/repo\/\.dsh\/skills\/deploy-web\/SKILL\.md/)
  assert.match(mount.textContent, /暂无技能提议/)

  const toolSwitch = mount.querySelector('input[role="switch"]')
  assert.equal(toolSwitch.checked, false)
  assert.match(mount.textContent, /工具按需加载.*不预先列出 mcp__\* 工具/)
  await React.act(async () => toolSwitch.click())
  assert.deepEqual(toolSearchChanges, [{ enabled: true }])
  assert.equal(toolSwitch.checked, true)
  assert.match(mount.textContent, /已开启，对之后新建的个人聊天会话生效/)

  state.byId.current.projectionValues.agentPreset = 'standard'
  onSessionsChanged()
  assert.equal(view, null)
})
