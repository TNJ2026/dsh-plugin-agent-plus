import { sessionKey } from '../lib/prompt-cache/ledger.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import * as React from 'react'
import * as ReactDOM from 'react-dom'

function clientModule(name, legacy) {
  if (name === 'react') return React
  if (name === 'react-dom') return ReactDOM
  assert.equal(name, '@deepseek-ai/dsh-client-ui-primitives/client')
  if (legacy) throw new Error('Menu unavailable')
  return {
    Input(props) { return React.createElement('input', { ...props, 'data-host-input': true }) },
    Switch({ checked, label, describedBy, disabled, onChange }) {
      return React.createElement('button', { role: 'switch', 'aria-label': label, 'aria-describedby': describedBy,
        'aria-checked': checked, disabled, onClick: () => onChange(!checked) })
    },
    Tag({ tone, children }) { return React.createElement('span', { 'data-tone': tone }, children) },
    Modal({ open, title, description, footer }) {
      return open && React.createElement('div', { role: 'dialog' }, title, description, footer)
    },
    DisclosureRow({ open, title, className, onToggle, headerAccessory, children }) {
      return React.createElement('div', { className },
        React.createElement('button', { 'aria-expanded': open, onClick: onToggle }, title), headerAccessory,
        open && children)
    },
    Button({ variant, size, ...props }) {
      return React.createElement('button', { ...props, 'data-variant': variant, 'data-size': size })
    },
    SegmentedControl({ id, label, value, options, onChange }) {
      return React.createElement('div', { role: 'tablist', 'aria-label': label },
        ...options.map(option => React.createElement('button', {
          key: option.value, role: 'tab', id: id + '-' + option.value,
          'aria-selected': option.value === value, 'aria-controls': id + '-' + option.value + '-panel',
          onClick: () => onChange(option.value),
        }, option.label)))
    },
    IconChevronDownOutlineRegular: () => React.createElement('svg'),
    Menu({ open, anchor, selectedId, onSelect, items, portal, align }) {
      assert.equal(portal, true)
      assert.equal(align, 'end')
      return React.createElement('div', null, anchor, open && items.map(item =>
        React.createElement('button', { key: item.id, role: 'menuitem', 'aria-checked': item.id === selectedId,
          onClick: () => onSelect(item.id) }, item.label)))
    },
  }
}

for (const legacy of [false, true]) test('client shows approvals and validation errors, preserves drafts, and follows the personal preset' + (legacy ? ' (legacy menu)' : ''), async t => {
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
  const sessionListeners = new Set()
  const registrations = []
  const settings = new Map()
  const state = { byId: { current: {
    projectionValues: { agentPreset: 'dsh-personal-chat', title: 'Flash 测试' }, retainedBy: { mainView: 1 },
  } } }
  window.__ModuleLoader__ = { load({ id, factory }) {
    assert.equal(id, 'dsh-plugin-agent-plus')
    disposeSlots = factory(name => clientModule(name, legacy)).apply({
      sessions: { list: { getSnapshot: () => state, subscribe: listener => {
        sessionListeners.add(listener)
        return () => sessionListeners.delete(listener)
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

  const loading = [
    { name: 'mcp__db__query', group: 'MCP · db', description: '查询数据', defaultDeferred: true, override: null },
    { name: 'mcp__db__write', group: 'MCP · db', description: '写入数据', defaultDeferred: true, override: null },
    { name: 'read_file', group: 'DSH', description: '读取文件', defaultDeferred: false, override: null },
  ]
  const submissions = []
  const decision = []
  let saved = '初始记忆'
  let locked = saved
  const applied = []
  let items = [{ id: 'proposal-1', source: 'review', origin: { sessionId: 'session-1', messageId: 'message-1', excerpt: '以前的原话' },
    request: { action: 'add', target: 'memory', content: '新的经验', applies_when: '仅 Web', on_demand: true } },
    { id: 'proposal-soul', source: 'review', before: '原风格', request: { action: 'replace', target: 'soul', content: '新风格' } }]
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
  const overrides = new Map()
  let globalEnabled = false
  let cacheStatsV2 = false
  let cacheFails = false
  const cacheOptions = { previewThreshold: 6000, previewTokens: 4096, historyDays: 30, compressionTokens: 32000, idleMs: 30000, dailyBudget: 0.50 }
  const flags = { cacheContentPreview: true, cacheScheduledOffload: true, cacheStablePrefix: true, cacheDiagnostics: true, cacheBySession: true,
    cacheShowCosts: true, cacheObserve: false, cacheHistory: true, promptCacheEnabled: true, promptCacheAutoCompact: false, promptCacheAutoRenew: false, cleanupWorkspaceMemory: true, reviewEnabled: true, reviewCorrectionTrigger: false, skillReviewEnabled: false }
  const fetch = async (url, options) => {
    if (url.endsWith('/prompt-cache')) {
      if (cacheFails) return Response.json({ error: 'retry' }, { status: 500 })
      const totals = {
          normal: { webPreviews: 2, webSkippedTokens: 4567, webReads: 1, webReadTokens: 200, webSearches: 1, webRanges: 0, webSaved: 0.4, webReadCost: 0.2, compared: 2, baseline: 0.1, comparedCost: 0.025, misses: 2, change_append: 1, change_tools: 1, requests: 3, unpriced: 1, unknownCache: 1, unknownUsage: 0, cacheReadTokens: 750, measuredPromptTokens: 1000, estimatedCost: 0.025 },
          cache_warm: { requests: 1, unpriced: 0, estimatedCost: 0.000012 },
      }
      const periods = Object.fromEntries([1,7,30].map(d => {
        const current = { ...totals, ...(cacheStatsV2 ? { compaction: { requests: 1, estimatedCost: 0.05, unpriced: 0 } } : {}), normal: { ...totals.normal, requests: d + 2 } }
        return [d, { totals: current, sessions: [{ key: sessionKey('current'), requests: 3, cost: 0.19,
          saved: 0.34, input: 100, read: 76, unpriced: 0, compared: 3, ordinary: 3 }], models: [{ provider: 'route', model: 'flash', ...current }],
          daily: [{ date: '2026-12-18', ...current }] }]
      }))
      return Response.json({ mode: flags.promptCacheEnabled ? 'monitor' : 'off', currency: 'CNY',
        ...(options && flags.promptCacheEnabled && cacheStatsV2 ? {
          compressionBudget: { limit: 0.50, remaining: 0.45, reserved: 0 },
          compression: { periods: { 1: { attempts: 1, completed: 1, recovered: 1, net: 0.02, actual: 7 } },
            rows: [{ day: Math.floor(Date.parse('2026-12-18') / 86400000), time: Date.now(), key: sessionKey('current'),
              sent: true, reason: 'compact-done', early: true, model: 'flash', actual: 7, paidAt: 6, net: 0.02,
              active: true, estimatedCost: 0.05 }, {
              day: Math.floor(Date.parse('2026-12-18') / 86400000), time: Date.now(), key: sessionKey('current'),
              sent: false, reason: 'compact-short', early: true, model: 'flash', actual: 2, expected: 0.03, followups: 3,
              simulation: { status: 'pending', requests: 3, reads: 24000, rebuild: 0.01, net: -0.004 } }] }
        } : {}),
        calibration: { mature: 12, pending: 2 }, compaction: 'observe', early: true, earlyToolReads: true, totals, periods, recent: [{ early: true, reason: 'compact-inactive', toolObservation: true, model: 'flash',
          sessionId: 's2', time: Date.now(), pressure: 0.765, followups: 3, adjustment: -1, baseFollowups: 4, calibrationSamples: 6, breakEven: 6, contextTokens: 32400, expected: 0.006 }, { purpose: 'normal', reason: 'monitor' }, { purpose: 'cache_warm', reason: 'renewed',
          time: Date.now(), provider: 'fixture', model: 'demo', sessionId: 's1', usage: { cacheReadTokens: 9000 }, estimatedCost: 0.000012 }] })
    }
    if (url.endsWith('/settings')) {
      if (options.method === 'POST') {
        const { key, enabled, value } = JSON.parse(options.body)
        if (key === 'skillReviewEnabled') return Response.json({ error: '测试写入失败' }, { status: 500 })
        if (value !== undefined) cacheOptions[key] = value
        else flags[key] = enabled
      }
      return Response.json({ values: flags, cacheOptions, toolSearchSupported: false, tools: ['mcp__*'],
        limits: { batchTurns: 9, memoryDaily: 11, skillDaily: 6, minToolCalls: 4 } })
    }
    if (url.endsWith('/tool-search/tools')) {
      if (options.body) {
        const { names, deferred } = JSON.parse(options.body)
        for (const row of loading) if (names.includes(row.name)) row.override = deferred
      }
      return Response.json({ items: loading })
    }
    if (url.includes('/tool-search')) {
      const input = options.body && JSON.parse(options.body)
      const id = input?.sessionId ?? new URL(url, 'http://host/').searchParams.get('sessionId')
      assert.ok(id)
      if (input) {
        toolSearchChanges.push(input)
        overrides.set(id, input.enabled)
      }
      const override = overrides.get(id) ?? null
      return Response.json({ enabled: override ?? globalEnabled, globalEnabled, override, tools: ['mcp__*'], supported: true })
    }
    if (url.endsWith('/skills')) {
      if (options.method === 'POST') {
        skillDecisions.push(JSON.parse(options.body))
        skillItems = []
        return Response.json({ items: skillItems, outcome: 'approved', path: '/repo/.dsh/skills/deploy-web/SKILL.md', review: skillReview })
      }
      return Response.json({ items: skillItems, review: skillReview })
    }
    if (url.includes('/session?')) {
      if (options.method === 'POST') {
        applied.push([url, JSON.parse(options.body)])
        locked = saved
      }
      return Response.json({ mode: 'locked', injection: 'on', snapshot: { memory: locked, soul: '旧风格', user: '旧偏好' } })
    }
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
  const expand = async title => {
    const control = [...mount.querySelectorAll('summary,button[aria-expanded]')].find(el => el.textContent.startsWith(title))
    assert.ok(control, title)
    await React.act(async () => control.click())
    return control.parentElement
  }
  await expand('高级设置')
  const switches = [...mount.querySelectorAll('[role=switch]')]
  const switchFor = title => switches.find(input => (input.getAttribute('aria-label') ||
    document.getElementById(input.getAttribute('aria-labelledby')).textContent) === title)
  const isChecked = title => switchFor(title).checked ?? switchFor(title).getAttribute('aria-checked') === 'true'
  assert.equal(switches.length, 22)
  const stats = mount.querySelector('.ap-cache')
  assert.doesNotMatch(stats.querySelector('.ap-cache-head').textContent, /北京时间/)
  assert.equal(switchFor('网页按需读取'), undefined)
  assert.equal(switchFor('长文本按需读取'), undefined)
  assert.equal(switchFor('长内容按需读取'), undefined)
  assert.equal(switchFor('定时任务旧网页卸载'), undefined)
  assert.doesNotMatch(mount.textContent, /触发长度|预览长度/)
  assert.equal(isChecked('压缩后台评估'), false)
  const cachePanel = mount.querySelector('section[aria-label="提示词缓存"]')
  const parameters = [
    ['历史统计保留时间', 'historyDays', '30 天', 90, '90 天'],
    ['自动压缩上下文门槛', 'compressionTokens', '32K tokens', 64000, '64K tokens'],
    ['自动压缩空闲时间', 'idleMs', '30 秒', 60000, '1 分钟'],
  ]
  assert.equal(cachePanel.querySelectorAll('.ap-menu-field').length, parameters.length)
  for (const [title, key, current, next, nextLabel] of parameters) {
    if (legacy) {
      const select = cachePanel.querySelector('select[aria-label="' + title + '"]')
      assert.equal(select.selectedOptions[0].textContent, current)
      await React.act(async () => {
        select.value = String(next)
        select.dispatchEvent(new window.Event('change', { bubbles: true }))
      })
    } else {
      const button = cachePanel.querySelector('button.ap-menu-trigger[aria-label="' + title + '，' + current + '"]')
      assert.ok(button.querySelector('svg'))
      await React.act(async () => button.click())
      const entries = [...cachePanel.querySelectorAll('[role=menuitem]')]
      assert.equal(entries.find(item => item.getAttribute('aria-checked') === 'true').textContent, current)
      await React.act(async () => entries.find(item => item.textContent === nextLabel).click())
      assert.equal(button.getAttribute('aria-expanded'), 'false')
      assert.equal(button.textContent, nextLabel)
    }
    assert.equal(cacheOptions[key], next)
  }
  if (!legacy) {
    assert.equal(switchFor('提示词前缀优化').tagName, 'BUTTON')
    await React.act(async () => cachePanel.querySelector('[aria-label^="历史统计保留时间，"]').click())
    await React.act(async () => [...cachePanel.querySelectorAll('[role=menuitem]')].find(el => el.textContent === '7 天').click())
    assert.match(mount.querySelector('[role=dialog]').textContent, /清除期限外/)
    await React.act(async () => mount.querySelector('[data-modal-autofocus]').click())
    assert.equal(cacheOptions.historyDays, 90)
  }
  assert.equal(flags.cacheContentPreview, true)
  assert.equal(flags.cacheScheduledOffload, true)
  assert.equal(cacheOptions.previewThreshold, 6000)
  assert.equal(cacheOptions.previewTokens, 4096)
  const assertNoPreviewStats = () => assert.doesNotMatch(stats.textContent, /长内容按需读取|预览省略量|回读量|关键词定位|范围回读|预览上限/)
  assertNoPreviewStats()
  assert.equal(switchFor('费用统计'), undefined)
  assert.doesNotMatch(mount.textContent, /每日压缩预算|费用统计|预估费用|缓存预计节省/)
  assert.equal(isChecked('自动压缩'), false)
  assert.equal(isChecked('自动续期'), false)
  const renewalHint = () => document.getElementById(switchFor('自动续期').getAttribute('aria-describedby')).textContent
  assert.match(renewalHint(), /会话空闲.*缓存到期前.*尝试延长缓存有效期.*可能产生费用.*开启后也不会发送续期请求/)
  assert.doesNotMatch(stats.textContent, /缓存感知压缩|续期记录|缓存续期/)
  await React.act(async () => switchFor('自动压缩').click())
  assert.equal(flags.promptCacheAutoCompact, true)
  assert.doesNotMatch(stats.textContent, /续期记录/)
  await React.act(async () => switchFor('自动续期').click())
  assert.equal(flags.promptCacheAutoRenew, true)
  for (const title of ['缓存感知压缩', '调度与跳过记录', '未命中分析', '分模型统计', '续期记录']) await expand(title)
  const assertNoAmounts = () => assert.doesNotMatch(stats.textContent, /CNY|¥|费用|估价|节省|净收益|净支出|收益率|成本|剩余预算|单价|价格版本/)
  assertNoAmounts()
  assert.deepEqual([...stats.querySelectorAll('dd')].map(el => el.textContent), ['75.0%', '3 次请求', '1 次请求'])
  assertNoPreviewStats()
  assert.match(stats.textContent, /未命中分析（2 次请求）.*仅追加消息.*工具声明/)
  assert.match(stats.textContent, /续期记录（1）.*续期成功.*fixture.*demo.*s1.*9,000/)
  assert.match(stats.textContent, /工具缓存复用 · 已评估 1 次，额外符合压缩条件 0 次/)
  assert.match(stats.textContent, /缓存感知压缩 · 仅评估.*无需等待缓存到期.*提前压缩 · 活跃度或预计续聊次数不足.*76.5%.*32,400 tokens.*预计续聊 3 次.*原预测 4 次/)
  assert.match(stats.textContent, /已观察满 24 小时 12 条，观察中 2 条/)
  const ranges = stats.querySelectorAll('.ap-period button')
  assert.equal(ranges.length, 3)
  await React.act(async () => ranges[1].click())
  assert.deepEqual([...stats.querySelectorAll('tbody td:last-child')].map(el => el.firstChild.textContent), ['75.0%', '75.0%'])
  assert.match(stats.textContent, /9 次请求.*每日请求与命中率.*12-18.*分模型统计.*flash/)
  await React.act(async () => ranges[2].click())
  assert.match(stats.textContent, /32 次请求/)
  const sessionDetails = await expand('分会话统计')
  await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 15)) })
  assert.match(sessionDetails.textContent, /Flash 测试.*76.0%/)
  assertNoAmounts()
  cacheStatsV2 = true
  await React.act(async () => ranges[0].click())
  await React.act(async () => stats.querySelector('.ap-cache-head > button').click())
  assert.match(stats.textContent, /压缩成功率100.0%.*实际续聊 7 次/)
  assert.match(stats.textContent, /续聊观察 · 追踪中 1 条.*实际续聊 2 次 · 缓存读取 24,000 tokens（3 次请求）/)
  assertNoAmounts()
  await React.act(async () => switchFor('自动续期').click())
  await React.act(async () => switchFor('自动压缩').click())
  assert.doesNotMatch(stats.textContent, /缓存感知压缩|续期记录|缓存续期/)
  await React.act(async () => switchFor('提示词缓存监测').click())
  assert.equal(switchFor('自动压缩').disabled, true)
  assert.equal(switchFor('自动续期').disabled, true)
  assert.equal(flags.promptCacheEnabled, false)
  assert.match(stats.textContent, /监测已关闭/)
  cacheFails = true
  await React.act(async () => stats.querySelector('.ap-cache-head > button').click())
  assert.match(stats.textContent, /读取缓存统计失败/)
  cacheFails = false
  await React.act(async () => stats.querySelector('.ap-cache-head > button').click())
  assert.equal(stats.querySelector('[role=alert]'), null)
  for (const title of ['常驻记忆 · Memory', '助手风格 · Soul', '用户偏好 · User']) assert.equal(switchFor(title), undefined)
  assert.equal(switchFor('自动派发').disabled, true)
  assert.ok(switches.every(input => document.getElementById(input.getAttribute('aria-describedby')).textContent))
  assert.match(mount.textContent, /每 9 轮.*每天最多 11 次/)
  assert.equal(switchFor('工具按需加载').disabled, true)
  const panel = mount.querySelector('.ap-tools')
  const click = async el => React.act(async () => el.click())
  await click(panel.querySelector('button'))
  const search = panel.querySelector('[type=search]')
  const filter = async value => React.act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(search, value)
    search.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  const batch = text => click([...panel.querySelectorAll('button')].find(button => button.textContent === text))
  const all = panel.querySelector('[aria-label="全选当前结果"]')
  await click(panel.querySelector('[aria-label="全选 MCP · db"]'))
  assert.ok(all.indeterminate)
  await batch('设为常驻')
  assert.deepEqual(loading.map(row => row.override), [false, false, null])
  await filter('查询')
  assert.equal(panel.querySelectorAll('select').length, 1)
  await click(all)
  await batch('恢复默认')
  assert.deepEqual(loading.map(row => row.override), [null, false, null])
  await filter('dsh')
  const single = panel.querySelector('select')
  await React.act(async () => {
    single.value = 'deferred'
    single.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  assert.equal(loading[2].override, true)
  await click(all)
  await filter('WRITE')
  assert.match(panel.textContent, /已选 0/)
  await click(panel.querySelector('[aria-label="选择 mcp__db__write"]'))
  await batch('设为按需')
  assert.deepEqual(loading.map(row => row.override), [null, true, true])
  await filter('missing')
  assert.match(panel.textContent, /没有匹配/)
  await React.act(async () => switchFor('后台记忆复盘').click())
  assert.equal(isChecked('删除项目时自动清理工作区记忆'), true)
  await React.act(async () => switchFor('删除项目时自动清理工作区记忆').click())
  assert.equal(flags.cleanupWorkspaceMemory, false)
  assert.equal(flags.reviewEnabled, false)
  assert.equal(switchFor('纠正后提前复盘').disabled, true)
  await React.act(async () => switchFor('后台生成skill').click())
  assert.equal(switchFor('后台生成skill').checked, false)
  assert.match(mount.querySelector('[role=alert]').textContent, /测试写入失败/)
  const memory = mount.querySelector('#dsh-personal-context-tab-memory-panel textarea')
  const save = mount.querySelector('button[aria-label="保存 Memory"]')
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
  const write = value => React.act(async () => {
    setValue.call(memory, value)
    memory.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  const draft = '<!-- dsh-memory-record:abcd -->'
  await write(draft)
  await React.act(async () => save.click())
  assert.equal(memory.value, draft)
  assert.match(mount.textContent, /草稿包含保留标记，请移除/)
  assert.deepEqual(submissions, [{ field: 'memory', value: draft, revision: 'revision-1' }])

  const memoryTab = mount.querySelector('#dsh-personal-context-tab-memory')
  const editor = mount.querySelector('.ap-context')
  assert.equal(editor.querySelectorAll('[role=tab]').length, 3)
  assert.equal(editor.querySelectorAll('.ap-context-actions button').length, 2)
  if (legacy) {
    await React.act(async () => memoryTab.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
    assert.equal(document.activeElement.id, 'dsh-personal-context-tab-soul')
  } else {
    assert.equal(save.dataset.variant, 'primary')
    assert.equal(save.dataset.size, 'sm')
    await click(editor.querySelector('#dsh-personal-context-tab-soul'))
  }
  const selectedTab = editor.querySelector('[role=tab][aria-selected=true]')
  assert.equal(selectedTab.textContent, 'Soul')
  assert.equal(document.getElementById(selectedTab.getAttribute('aria-controls')).getAttribute('aria-hidden'), 'false')
  assert.equal(editor.querySelector('[aria-label="保存 Soul"]').disabled, true)
  await React.act(async () => memoryTab.click())
  assert.equal(memory.value, draft)
  await write('修改后的记忆')
  await React.act(async () => save.click())
  assert.match(mount.textContent, /已保存 Memory/)
  await React.act(async () => root.render(React.createElement(view, {
    sessionId: 'current', useSession: select => select({}), useSessions: select => select(state),
  })))
  assert.match(mount.textContent, /使用下方只读快照，设置变更不会自动同步/)
  assert.match(mount.textContent, /发送消息即自动匹配相关按需记忆/)
  const rows = mount.querySelectorAll('.pc-approvals')
  assert.equal(rows.length, 2)
  for (const row of rows) {
    const toggle = row.querySelector(legacy ? 'summary' : 'button')
    if (!legacy) assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    await click(toggle)
    assert.ok(row.querySelector('.pc-approval-body'))
  }
  assert.match(mount.textContent, /替换 · Soul.*来自后台复盘.*原风格.*新风格/)
  assert.match(mount.textContent, /session-1.*message-1.*以前的原话.*仅 Web/)
  assert.match(mount.textContent, /发送消息时自动匹配召回/)
  assert.match(mount.textContent, /采纳 1\/2（50%） · 重复 2\/6（33%）/)
  assert.match(mount.textContent, /2\/4 次报告用量 · 输入 140 tokens · 缓存读\/写 200\/10 tokens · 输出 60 tokens/)

  assert.equal(mount.querySelector('textarea'), null)
  const snapshot = mount.querySelector('.pc-snapshot')
  assert.equal(snapshot.parentElement.lastElementChild, snapshot)
  const snapshotStyle = window.getComputedStyle(snapshot.querySelector('pre'))
  assert.equal(snapshotStyle.maxHeight, 'none')
  assert.equal(snapshotStyle.overflow, 'visible')
  assert.equal(snapshotStyle.whiteSpace, 'pre-wrap')
  const snapshotText = () => mount.querySelector('.pc-snapshot').textContent
  assert.match(snapshotText(), /初始记忆.*旧风格.*旧偏好/)
  assert.doesNotMatch(snapshotText(), /修改后的记忆/)
  const applyLatest = () => mount.querySelector('.pc-snapshot button')
  window.confirm = () => false
  await click(applyLatest())
  if (!legacy) {
    assert.match(mount.querySelector('[role=dialog]').textContent, /重建提示词缓存/)
    await click(mount.querySelector('[data-modal-autofocus]'))
    assert.equal(mount.querySelector('[role=dialog]'), null)
  }
  assert.equal(applied.length, 0)
  window.confirm = text => { assert.match(text, /重建提示词缓存/); return true }
  await click(applyLatest())
  if (!legacy) await click(mount.querySelector('[role=dialog] [data-variant=primary]'))
  assert.deepEqual(applied, [['api/dsh-personal-context/session?id=current', { action: 'apply' }]])
  assert.match(snapshotText(), /修改后的记忆/)
  assert.match(mount.textContent, /下次请求生效/)
  const approve = mount.querySelector('button.pc-approve')
  assert.equal(approve.disabled, false)
  await React.act(async () => approve.click())
  assert.deepEqual(decision, [{ id: 'proposal-1', decision: 'approve' }])
  assert.match(mount.textContent, /已批准并写入记忆/)

  assert.match(mount.textContent, /技能审批1 项待审批/)
  assert.match(mount.textContent, /默认 5 次.*自动复盘.*SKILL.md 草稿/)
  assert.match(mount.textContent, /批准后保存为项目技能或个人技能/)
  assert.match(mount.textContent, /新建技能 · deploy-web.*部署流程已验证.*session-2/)
  assert.match(mount.textContent, /项目技能 · \/repo\/\.dsh\/skills\/deploy-web\/SKILL\.md/)
  assert.equal(mount.querySelector('.pc-skill-body pre').textContent, skillItems[0].preview)
  const saveToProject = [...mount.querySelectorAll('button')].find(button => button.textContent === '保存到项目')
  await React.act(async () => saveToProject.click())
  assert.deepEqual(skillDecisions, [{ id: 'a'.repeat(64), decision: 'approve', scope: 'project' }])
  assert.match(mount.textContent, /已保存技能：\/repo\/\.dsh\/skills\/deploy-web\/SKILL\.md/)
  assert.match(mount.textContent, /暂无技能提议/)

  const selector = () => mount.querySelector(legacy ? 'select[aria-label=工具按需加载]' : '.ap-menu-trigger')
  const toolLabel = () => legacy ? selector().selectedOptions[0].textContent : selector().textContent
  const choose = async mode => {
    if (legacy) return React.act(async () => {
      selector().value = mode
      selector().dispatchEvent(new window.Event('change', { bubbles: true }))
    })
    await click(selector())
    await click(mount.querySelectorAll('[role=menuitem]')[['inherit', 'on', 'off'].indexOf(mode)])
  }
  assert.equal(toolLabel(), '跟随全局（已关闭）')
  assert.match(mount.textContent, /工具按需加载.*按需加载 mcp__\* 工具/)
  await choose('on')
  assert.equal(toolLabel(), '开启')
  await choose('off')
  globalEnabled = true
  await React.act(async () => window.dispatchEvent(new window.Event('agent-plus-settings')))
  assert.equal(toolLabel(), '关闭')
  await choose('inherit')
  assert.equal(toolLabel(), '跟随全局（已开启）')
  assert.deepEqual(toolSearchChanges, [true, false, null].map(enabled => ({ sessionId: 'current', enabled })))
  assert.match(mount.textContent, /已保存，下轮对话生效/)
  state.byId.current.projectionValues.agentPreset = 'standard'
  for (const listener of sessionListeners) listener()
  assert.equal(registrations.at(-1), '会话工具')
  await React.act(async () => root.render(React.createElement(view, { sessionId: 'ordinary', useSession: select => select({}) })))
  assert.ok(!mount.querySelector('textarea'))
  await choose('off')
  assert.deepEqual(toolSearchChanges.at(-1), { sessionId: 'ordinary', enabled: false })
  state.byId.current.retainedBy.mainView = 0
  for (const listener of sessionListeners) listener()
  assert.equal(view, null)
})

// DSH 0.2.3-alpha.4 moved the model catalog from remote.session to remote.models.
for (const legacy of [false, true]) test('agent manager filters the catalog and keeps edits across detail sections' + (legacy ? ' (legacy catalog)' : ''), async t => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true })
  const { window } = dom
  const { document } = window
  globalThis.window = window
  globalThis.document = document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { createRoot } = await import('react-dom/client')
  const mount = document.getElementById('root')
  const root = createRoot(mount)
  let view, dispose, memoryPage, settingsPage, selectedPanel, provider, openedSession, delegationDefinition
  const slots = new Map()
  t.after(async () => {
    await React.act(async () => root.unmount())
    dispose?.()
    window.close()
    delete globalThis.window
    delete globalThis.document
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  })
  window.__ModuleLoader__ = { load({ factory }) {
    const entry = factory(name => clientModule(name, legacy))
    assert.ok(entry.inject.includes('uiConversation'), 'the native history service must be declared in client inject')
    dispose = entry.apply({
      uiWorkspace: { openSession: id => { openedSession = id } },
      uiConversation: { events: { register: definition => { delegationDefinition = definition; return () => {} } } },
      layout: { selectPanel: id => { selectedPanel = id } },
      inputTriggers: { registerSource: source => { provider = source; return () => { provider = null } } },
      get(name) {
        return name === 'remote.models' ? !legacy && this.remote.models : name === 'remote.session' ? legacy && this.remote.session : undefined
      },
      remote: (catalog => legacy ? { session: { modelCatalog: catalog } } : { models: { catalog } })(async () => ({ ok: true, value: {
        default: { provider: 'a', model: 'standard' }, failures: [{ name: 'Offline' }],
        groups: ['a', 'b'].map(id => ({ id, name: 'Provider ' + id, models: [
          { id: 'standard', name: 'Basic' },
          { id: 'pro', name: 'Plus', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
        ] })),
      } })),
      sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } },
      slots: { inject: (_, setup) => setup(), register: (slot, component) => {
        slots.set(slot.name, component)
        if (slot.name === 'main' && slot.key === 'dsh-personal-context-agents') view = component
        assert.notEqual(slot.key ?? slot.id, 'agent-plus-today')
        if (slot.name === 'main' && slot.key === 'agent-plus-memory') memoryPage = component
        if (slot.name === 'settings.section') settingsPage = component
        return () => {}
      } },
    })
  } }
  const item = { id: 'one', name: '研究助手', role: '市场动态', enabled: true, version: 1, chatSearch: false, primarySearch: true,
    agentPreset: 'dsh-personal-chat', workspaceId: 'demo', model: null, drafts: [], tasks: [], auxiliarySessions: [],
    imAvailable: true, imTargets: [], availableImTargets: ['lark:test|chat-a'] }
  const catalog = { cliModels: { 'agent-plus-claude': [], 'agent-plus-antigravity': [], 'agent-plus-codex': [{ id: 'cached', name: 'Cached Codex' }] }, items: [item, { ...item, name: '日报助手', enabled: false, id: 'two' }],
    workspaces: [{ id: 'demo', title: '示例' }], presets: [{ id: item.agentPreset, name: '个人助手' }] }
  const calls = []
  const mentionResults = []
  let manualStatus = { status: 'running' }
  let manualRequests = 0
  let manualFailure = false
  let polls = 0
  async function fetch(url, options) {
    if (url.endsWith('/antigravity')) {
      assert.deepEqual(JSON.parse(options.body), { action: 'connect' })
      return Response.json({ models: [{ id: 'gemini-test-low', name: 'Gemini (Low)' }] })
    }
    if (url.endsWith('/claude')) {
      return Response.json({ auth: 'Claude Code', models: [{ id: 'sonnet', name: 'Sonnet Test', reasoning: { efforts: [{ id: 'low', name: 'low' }] } }] })
    }
    if (url.endsWith('/codex')) {
      assert.deepEqual(JSON.parse(options.body), { action: 'connect' })
      return Response.json({ auth: 'chatgpt', models: [{ id: 'test-model', name: 'Codex Test' }] })
    }
    if (url.endsWith('/files')) return Response.json({ values: { memory: '', soul: '', user: '' }, revisions: {} })
    if (url.endsWith('/settings')) return Response.json({ scheduleNative: true, values: {}, limits: {}, tools: [] })
    if (url.endsWith('/delivery')) {
      const op = JSON.parse(options.body)
      calls.push(op)
      if (op.action === 'results') return Response.json({ results: [
        { scheduledAt: op.times[0], status: 'completed', reply: '执行完成\n第二行\n第三行\n第四行' },
      ] })
      return Response.json({ tasks: [{ id: 't', title: '晨报', version: '1', history: [{ op: 'expired-run', at: Date.now(), status: 'expired' }, { op: 'old-run', at: 0, status: 'sent' }], target: { kind: 'session', sessionId: 'existing' },
        rule: op.route ?? { enabled: false, channel: 'session', condition: 'success' } }],
        sessions: [{ sessionId: 'existing', label: '日程助手 · 固定' }] })
    }
    if (url.endsWith('/library')) {
      const op = JSON.parse(options.body)
      calls.push(op)
      if (op.action === 'agentText') return Response.json({ text: '全局常驻条目\n§\n全局按需条目', revision: 'version', used: 7, limit: 2200 })
      if (op.action === 'saveAgentText') return Response.json({ text: op.text, revision: 'updated', used: op.text.length, limit: 2200 })
      return Response.json({ agents: [item], workspaces: catalog.workspaces, proposals: [], records: op.entry ? [{ id: 'm', ...op.entry }] : [],
        revision: 'version', history: [], used: 0, limit: 2200 })
    }
    if (url.endsWith('/delegation')) {
      const op = JSON.parse(options.body)
      if (op.action === 'mentions') return Response.json({ sourceId: 'source', targets: [{ ...item, sessionId: 'fixed' }] })
      if (op.action === 'mention') {
        calls.push(op)
        return Response.json(mentionResults.shift() ?? { status: 'queued' })
      }
      if (op.action === 'historyCard' && op.sessionId === 'native-aux') return Response.json({
        item: op.anchor === 'receipt' ? null : { id: op.anchorId, native: true, targetName: '目标智能体',
          targetSessionId: 'native-child', status: 'running', messageId: 'native-message' },
        ...(op.anchor === 'receipt' && { receiptKnown: true }),
      })
      if (op.action === 'historyCard' && op.anchorId === 'manual-command' && manualFailure) {
        manualRequests++
        return Response.json({ error: 'offline' }, { status: 503 })
      }
      if (op.action === 'historyCard') return Response.json({ ...(op.anchor === 'receipt' && { receiptKnown: op.sessionId === 'aux' }), item: op.sessionId !== 'aux' ? null :
        op.anchor === 'command' && op.anchorId === 'manual-command' ?
          (manualRequests++, { id: 'manual', task: '手动任务', targetName: '研究助手', targetSessionId: 'fixed', ...manualStatus }) :
        op.anchor === 'tool' && op.anchorId === 'delegate-call' ?
          { id: 'tool', task: '智能体指派任务', targetName: '日报助手', targetSessionId: 'other', status: 'completed', reply: '## 任务完成结果\n\n- **通过**\n- [报告](https://example.com)' } : null })
      if (op.action === 'trace') return Response.json({ items: [{ kind: 'tool', name: 'read', status: 'completed' }, { kind: 'text', text: '**读取完成**\n\n~~~js\nconsole.log(1)\n~~~' }] })
      polls++
      return Response.json({ items: [], enabled: true, targets: [{ id: 'two', name: '写作助手' }] })
    }
    assert.ok(url.endsWith('/agents'))
    if (!options.body) return Response.json(catalog)
    const change = JSON.parse(options.body)
    if (change.action === 'statuses') return Response.json({ one: { children: 2 } })
    if (change.action === 'directory') return Response.json({ items: [{ ...item, primary: 'fixed', auxiliary: ['aux'] }] })
    calls.push(change)
    if (change.action === 'edit') Object.assign(item, { role: change.role, model: change.model, nativeAccess: change.nativeAccess, imTargets: change.imTargets })
    return Response.json(item)
  }
  new Function('window', 'document', 'fetch', readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'))(window, document, fetch)
  const markdownCalls = []
  const renderFactorySlot = (name, props, options) => {
    assert.equal(name, 'conversation.chat.reasoning.content')
    assert.equal(props.running, false)
    assert.ok(options.fallback)
    markdownCalls.push(props.text)
    return React.createElement('div', { 'data-native-markdown': true }, props.text)
  }
  const renderSlot = (name, sessionId) => React.act(async () => root.render(React.createElement(slots.get(name), {
    sessionId, ...(legacy ? {} : { renderFactorySlot }),
  })))
  assert.equal(slots.has('conversation.hero.frame'), false, 'new chats have no floating agent picker')
  await renderSlot('conversation.hero.options', 'blank')
  assert.equal(mount.childElementCount, 0, 'allocated blank chats have no agent picker')
  await renderSlot('conversation.hero.options', 'fixed')
  assert.match(mount.textContent, /固定会话/)
  await renderSlot('sidebar.session.row.trailing', 'aux')
  assert.equal(mount.querySelector('span').title, '研究助手 · 任务会话')
  await renderSlot('conversation.session.header.actions', 'fixed')
  assert.match(mount.textContent, /固定会话/)
  const session = { sessionId: 'aux' }
  assert.deepEqual(await provider.candidates(session, { position: 'inline', query: '' }), [])
  const [candidate] = await provider.candidates(session, { position: 'leading', query: '研究' })
  const { claim } = provider.onPick({ session, candidate, position: 'leading' })
  assert.equal(claim.token, '@研究助手 ')
  assert.equal((await claim.submit(' ')).kind, 'error')
  assert.deepEqual(await claim.submit('测试'), { kind: 'success' }, 'native card handles successful startup without a notice')
  assert.equal(calls.at(-1).sessionId, 'aux')
  assert.equal(calls.at(-1).targetSessionId, 'fixed')
  mentionResults.push({ status: 'failed', endReason: 'startup' }, { status: 'unknown' })
  assert.equal((await claim.submit('重试')).kind, 'error')
  const failedKey = calls.at(-1).requestKey
  assert.deepEqual(await claim.submit('重试'), { kind: 'success', text: '委派已登记，投递待核对，请勿重复发送。' })
  const uncertainKey = calls.at(-1).requestKey
  assert.notEqual(uncertainKey, failedKey)
  assert.equal((await claim.submit('重试')).kind, 'success')
  assert.equal(calls.at(-1).requestKey, uncertainKey)
  assert.equal(slots.has('conversation.input.dock'), false, 'delegation no longer owns an input dock')
  const callEvent = { type: 'tool/call', seq: 21, data: { name: 'agent_delegate', callId: 'delegate-call' } }
  const callMatch = { ...delegationDefinition.match(callEvent), event: callEvent }
  const state = delegationDefinition.start({}, callMatch)
  const toolNode = delegationDefinition.buildViewNode({ key: 'tool', id: callMatch.id, state: delegationDefinition.update({ state }), start: { location: { kind: 'unresolved' } } })
  assert.equal(toolNode.anchorSeq, 21.1)
  assert.equal(toolNode.data.anchorId, 'delegate-call')
  assert.equal(toolNode.data.pending, false)
  assert.equal(toolNode.groupTree, 'turn', 'delegation cards remain visible when completed process rows fold')
  const commandEvent = { type: 'command/run', seq: 10, data: { name: 'agent-plus-delegate', commandId: 'manual-command' } }
  const commandMatch = { ...delegationDefinition.match(commandEvent), event: commandEvent }
  const commandState = delegationDefinition.start({}, commandMatch)
  const commandNode = delegationDefinition.buildViewNode({ key: 'command', id: commandMatch.id,
    state: delegationDefinition.update({ state: commandState }, { event: { type: 'command/done', data: { kind: 'success' } } }) })
  assert.equal(commandNode.anchorSeq, 10.1)
  assert.equal(commandNode.data.anchorId, 'manual-command')
  assert.equal(slots.get('conversation.chat.commandview')(), null, 'native command result row is replaced by the dedicated card')
  const receiptText = '[Agent delegation receipt]\nReport the outcome to the user.\n{ "status": "completed" }'
  const receipt = { type: 'user/message', seq: 30, data: { source: { kind: 'user', rpcId: 'delegate-reply-12345678-1234-1234-1234-123456789012' },
    content: [{ type: 'text', text: receiptText }] } }
  const receiptMatch = { ...delegationDefinition.match(receipt), event: receipt }
  const receiptNode = delegationDefinition.buildViewNode({ key: 'receipt', id: receiptMatch.id, state: delegationDefinition.start({}, receiptMatch) })
  assert.equal(receiptMatch.exclusive, true, 'suppress the native receipt message without touching the session log')
  assert.equal(receiptNode.anchorSeq, 30)
  assert.equal(receiptNode.data.receiptText, receiptText)
  assert.equal(delegationDefinition.match({ ...receipt, data: { ...receipt.data, content: [{ type: 'text', text: '普通用户消息' }] } }), null)
  const renderHistory = (sessionId) => React.act(async () => root.render(React.createElement(React.Fragment, null,
    React.createElement(slots.get('conversation.chat.node'), { sessionId, node: commandNode, ...(legacy ? {} : { renderFactorySlot }) }),
    React.createElement('div', null, '普通会话消息'),
    React.createElement(slots.get('conversation.chat.node'), { sessionId, node: toolNode, ...(legacy ? {} : { renderFactorySlot }) }),
    React.createElement(slots.get('conversation.chat.node'), { sessionId, node: receiptNode, ...(legacy ? {} : { renderFactorySlot }) }),
  )))
  await renderHistory('aux')
  assert.equal(mount.querySelectorAll('[aria-label="委派任务"]').length, 2)
  assert.doesNotMatch(mount.textContent, /Agent delegation receipt/, 'known receipt has no raw presentation')
  assert.match(mount.textContent, /手动任务.*普通会话消息.*智能体指派任务/s)
  assert.match(mount.textContent, /执行中.*手动任务/)
  assert.match(mount.textContent, /已完成.*智能体指派任务.*任务完成结果/s)
  await React.act(async () => mount.querySelector('button[aria-expanded]').click())
  assert.match(mount.textContent, /工具 · read · 已完成/)
  assert.match(mount.textContent, /读取完成/)
  assert.equal(markdownCalls.length > 0, !legacy)
  if (!legacy) assert.ok(markdownCalls.includes('**读取完成**\n\n~~~js\nconsole.log(1)\n~~~'))
  await React.act(async () => mount.querySelector('button[aria-label="展开委派任务 日报助手"]').click())
  const finalResult = mount.querySelector('[aria-label="委派任务详情 · 日报助手"]')
  assert.match(finalResult.textContent, /任务完成结果/)
  assert.equal(Boolean(finalResult.querySelector('[data-native-markdown]')), !legacy)
  if (!legacy) assert.ok(markdownCalls.includes('## 任务完成结果\n\n- **通过**\n- [报告](https://example.com)'))
  const details = mount.querySelector('[aria-label="委派任务详情 · 研究助手"]')
  assert.equal(details.parentElement.style.borderRadius, 'var(--dsw-radius-lg, 16px)')
  assert.equal(details.style.maxHeight, '', 'expanded history content flows with the transcript')
  assert.match(details.style.gridTemplateColumns, /^minmax\(0(?:px)?, 1fr\)$/)
  await React.act(async () => [...mount.querySelectorAll('button')].find(button => button.textContent === '打开会话').click())
  assert.equal(openedSession, 'fixed')
  await renderHistory('native-aux')
  assert.equal(mount.querySelectorAll('[aria-label="委派任务"]').length, 0, 'native children are displayed by the host catalog')
  assert.equal(mount.textContent, '普通会话消息')
  await renderHistory('blank')
  assert.equal(mount.querySelectorAll('[aria-label="委派任务"]').length, 0)
  assert.match(mount.querySelector('details summary').textContent, /委派回执（原始记录）/)
  const timers = []
  const realTimeout = globalThis.setTimeout
  const timerMock = t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms >= 2000) timers.push({ fn, ms })
    return realTimeout(fn, ms, ...args)
  })
  manualStatus = { status: 'unknown' }
  await React.act(async () => root.render(React.createElement(slots.get('conversation.chat.node'), { sessionId: 'aux', node: commandNode })))
  assert.match(mount.textContent, /投递待核对/)
  assert.equal(timers.at(-1).ms, 4000)
  await React.act(async () => { await timers.at(-1).fn() })
  assert.equal(timers.at(-1).ms, 8000)
  manualStatus = { status: 'unknown', checksExhausted: true }
  const timersBefore = timers.length
  await React.act(async () => { await timers.at(-1).fn() })
  assert.equal(timers.length, timersBefore)
  const requestsBefore = manualRequests
  await React.act(async () => window.dispatchEvent(new window.CustomEvent('agent-plus-delegation', { detail: 'aux' })))
  assert.equal(manualRequests, requestsBefore + 1)
  assert.equal(timers.length, timersBefore)
  await React.act(async () => mount.querySelector('button[aria-label="展开委派任务 研究助手"]').click())
  assert.match(mount.textContent, /读取完成/)
  assert.equal(timers.length, timersBefore)
  manualFailure = true
  await React.act(async () => window.dispatchEvent(new window.CustomEvent('agent-plus-delegation', { detail: 'aux' })))
  assert.equal(manualRequests, requestsBefore + 2)
  assert.equal(timers.length, timersBefore)
  timerMock.mock.restore()
  calls.length = 0
  await React.act(async () => root.render(React.createElement(view)))
  const click = async label => React.act(async () => {
    const button = [...mount.querySelectorAll('button')].find(el => !el.closest('[hidden]') && (el.getAttribute('aria-label') || el.textContent).startsWith(label))
    assert.ok(button, label)
    button.click()
  })
  const fill = (selector, value) => React.act(async () => {
    const input = mount.querySelector(selector)
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  assert.doesNotMatch(mount.textContent, /日报助手/)
  await click('已停用')
  assert.match(mount.textContent, /日报助手/)
  await click('全部')
  await fill('input[type=search]', '无匹配')
  assert.match(mount.textContent, /没有匹配/)
  await fill('input[type=search]', '市场')
  await click('研究助手')
  const header = mount.querySelector('.ag-panel .ag-bar')
  assert.equal(header.querySelector('h3').textContent, '研究助手')
  assert.equal(window.getComputedStyle(header.querySelector('h3')).fontSize, '16px')
  assert.equal(header.querySelector('.ag-title-icon svg').getAttribute('width'), '16')
  assert.equal(header.querySelector('.ag-title-icon svg').getAttribute('height'), '16')
  assert.ok(header.querySelector('button[aria-label="关闭面板"]'))
  const detailNavigation = mount.querySelector('.ag-detail-tabs')
  const detailBody = mount.querySelector('.ag-panel .ag-body')
  assert.equal(detailNavigation.nextElementSibling, detailBody)
  assert.equal(detailNavigation.dataset.scrolled, 'false')
  const navTabs = [...detailNavigation.querySelectorAll('[role=tab]')]
  assert.equal(navTabs[0].getAttribute('aria-selected'), 'true')
  assert.equal(detailBody.getAttribute('aria-labelledby'), navTabs[0].id)
  await React.act(async () => navTabs[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
  assert.equal(navTabs[1].getAttribute('aria-selected'), 'true')
  assert.equal(detailBody.getAttribute('aria-labelledby'), navTabs[1].id)
  await React.act(async () => navTabs[1].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })))
  assert.equal(navTabs[0].getAttribute('aria-selected'), 'true')
  await React.act(async () => {
    detailBody.scrollTop = 140
    detailBody.dispatchEvent(new window.Event('scroll'))
  })
  assert.equal(detailNavigation.dataset.scrolled, 'true')
  await React.act(async () => {
    detailBody.scrollTop = 0
    detailBody.dispatchEvent(new window.Event('scroll'))
  })
  assert.equal(detailNavigation.dataset.scrolled, 'false')
  await React.act(async () => {
    detailBody.scrollTop = 100
    detailBody.dispatchEvent(new window.Event('scroll'))
  })
  assert.equal(detailNavigation.dataset.scrolled, 'true')
  assert.deepEqual([...mount.querySelectorAll('.ag-footer button')].map(button => button.textContent), ['复制', '归档', '关闭', '保存'])
  assert.equal([...detailBody.querySelectorAll('button')].some(button => ['复制', '归档'].includes(button.textContent)), false)
  await click('审查图标')
  const selectedIcon = mount.querySelector('[aria-label="审查图标"][aria-pressed="true"] svg')
  assert.ok(selectedIcon)
  await fill('.ag-form textarea', '行业动态')
  assert.equal(polls, 0)
  await click('工具设置')
  assert.deepEqual([...mount.querySelectorAll('.ag-footer button')].map(button => button.textContent), ['关闭', '保存'])
  assert.equal(detailNavigation.dataset.scrolled, 'false')
  assert.equal(detailBody.scrollTop, 0)
  assert.match(mount.textContent, /当前对话的联网搜索服务尚未就绪/)
  const imTarget = () => mount.querySelector('textarea[aria-label="授权的 IM 投递目标"]')
  const imSelect = [...mount.querySelectorAll('label')].find(label => label.textContent.startsWith('添加已授权的聊天')).control
  await React.act(async () => {
    imSelect.value = 'lark:test|chat-a'
    imSelect.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  assert.equal(imTarget().value, 'lark:test|chat-a')
  const checkbox = [...mount.querySelectorAll('label')].find(el => el.textContent === 'Bash 终端').querySelector('input')
  await React.act(async () => checkbox.click())
  await click('记忆')
  assert.deepEqual(calls.at(-1), { action: 'agentText', agentId: item.id })
  const memory = mount.querySelector('.pc-agent-details h2').closest('.pc-agent-details')
  assert.match(memory.textContent, /全局记忆/)
  assert.equal(memory.querySelectorAll('textarea').length, 1)
  const editor = memory.querySelector('textarea')
  assert.equal(editor.value, '全局常驻条目\n§\n全局按需条目')
  assert.equal(memory.querySelector('select, input[type=search], .ag-tabs'), null)
  assert.ok([...memory.querySelectorAll('button')].find(button => button.textContent === '保存记忆').disabled)
  await fill('textarea[aria-label="全局记忆"]', '当前智能体全局记忆')
  await click('保存记忆')
  assert.deepEqual(calls.at(-1), { action: 'saveAgentText', agentId: item.id, revision: 'version', text: '当前智能体全局记忆' })
  assert.equal(editor.value, '当前智能体全局记忆')
  assert.match(memory.textContent, /已保存记忆/)
  await fill('textarea[aria-label="全局记忆"]', '未保存的编辑')
  const confirmBefore = window.confirm
  window.confirm = () => false
  await click('基本信息')
  assert.equal(editor.value, '未保存的编辑')
  window.confirm = confirmBefore
  await fill('textarea[aria-label="全局记忆"]', '当前智能体全局记忆')
  const hide = hidden => React.act(async () => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
    document.dispatchEvent(new window.Event('visibilitychange'))
  })
  await hide(true)
  await hide(false)
  assert.equal(polls, 0)
  const detailTabs = mount.querySelector('[aria-label="智能体详情"][role="tablist"]')
  assert.deepEqual([...detailTabs.querySelectorAll('button')].map(button => button.textContent),
    ['基本信息', '工具设置', '记忆'])
  assert.doesNotMatch(mount.textContent, /发送委派|接收智能体|任务中心|更换固定会话|关联已有自动化任务|IM 私聊|配对码|IM 绑定/)
  assert.ok(!calls.some(entry => entry.action === 'activity'))
  assert.match(mount.textContent, /2 个子智能体执行中/)
  assert.equal(window.getComputedStyle(mount.querySelector('.ag-form').parentElement).display, 'none')
  await click('基本信息')
  assert.equal(mount.querySelector('.ag-form textarea').value, '行业动态')
  assert.doesNotMatch(mount.querySelector('.ag-form').textContent, /关联工作区|会话预设/)
  const models = mount.querySelector('.ag-models')
  await React.act(async () => {
    models.open = true
    models.dispatchEvent(new window.Event('toggle'))
  })
  const modelSelect = () => models.querySelector('select[aria-label="选择模型"]')
  const chooseModel = (provider, model) => React.act(async () => {
    const select = modelSelect()
    const value = model ? JSON.stringify([provider, model]) : ''
    assert.ok([...select.options].some(option => option.value === value && !option.disabled))
    select.value = value
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  const reasoning = () => models.querySelector('select[aria-label="推理等级"]')
  const backendSelect = models.querySelector('select[aria-label="执行后端"]')
  assert.deepEqual([...backendSelect.options].map(option => option.textContent),
    ['DSH 原生模型', 'Codex App Server', 'Claude Code', 'Antigravity'])
  const chooseBackend = value => React.act(async () => {
    backendSelect.value = value
    backendSelect.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  const nativeAccess = () => [...mount.querySelectorAll('label')].find(label => label.textContent === '允许 CLI 原生全权限')?.control
  assert.equal(nativeAccess(), undefined)
  assert.equal(modelSelect().options.length, 5)
  assert.deepEqual([...modelSelect().querySelectorAll('optgroup')].map(group => group.label), ['Provider a · a', 'Provider b · b'])
  assert.deepEqual([...modelSelect().querySelectorAll('optgroup option')].map(option => option.textContent),
    ['Basic', 'Plus', 'Basic', 'Plus'])
  assert.match(models.textContent, /Offline/)
  await chooseBackend('agent-plus-codex')
  assert.equal(nativeAccess().checked, true)
  assert.match(models.textContent, /Cached Codex/)
  await click('重新连接 Codex')
  assert.doesNotMatch(models.textContent, /Cached Codex/)
  assert.match(models.textContent, /ChatGPT · 1 个模型/)
  await chooseModel('agent-plus-codex', 'test-model')
  assert.match(models.querySelector('summary').textContent, /Codex App Server \/ Codex Test/)
  await chooseBackend('agent-plus-claude')
  assert.equal(modelSelect().value, 'unselected')
  assert.ok([...mount.querySelectorAll('button')].find(button => button.textContent === '保存').disabled)
  assert.equal(nativeAccess().checked, true)
  await click('连接 Claude')
  assert.doesNotMatch(models.textContent, /ChatGPT ·/)
  await chooseModel('agent-plus-claude', 'sonnet')
  assert.match(models.querySelector('summary').textContent, /Claude Code \/ Sonnet Test/)
  assert.equal(reasoning().options[1].value, 'low')
  await chooseBackend('agent-plus-antigravity')
  assert.equal(nativeAccess().checked, true)
  await click('连接 Antigravity')
  await chooseModel('agent-plus-antigravity', 'gemini-test-low')
  assert.match(models.querySelector('summary').textContent, /Antigravity \/ Gemini/)
  assert.equal(reasoning(), null)
  await chooseBackend('agent-plus-codex')
  assert.match(models.textContent, /ChatGPT · 1 个模型/)
  await chooseBackend('')
  assert.equal(nativeAccess(), undefined)
  assert.equal(models.querySelector('input[type=search]'), null)
  await click('刷新')
  assert.equal(modelSelect().querySelectorAll('optgroup option').length, 4)
  await chooseModel('b', 'pro')
  assert.match(models.querySelector('summary').textContent, /Provider b \/ Plus/)
  const effort = reasoning()
  await React.act(async () => {
    effort.value = 'high'
    effort.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  await click('保存')
  assert.deepEqual(calls.find(entry => entry.action === 'edit').imTargets, ['lark:test|chat-a'])
  assert.deepEqual(calls.find(entry => entry.action === 'edit').model, { provider: 'b', model: 'pro', reasoningEffort: 'high' })
  assert.equal(calls.find(entry => entry.action === 'edit').role, '行业动态')
  assert.equal(calls.find(entry => entry.action === 'edit').avatar, 'svg:review')
  assert.equal(calls.find(entry => entry.action === 'edit').prompt, '市场动态')
  assert.deepEqual(calls.find(entry => entry.action === 'edit').deny, ['bash'])
  await chooseModel('a', 'standard')
  assert.equal(reasoning(), null)
  await chooseModel('', '')
  await click('保存')
  assert.equal(calls.findLast(entry => entry.action === 'edit').model, null)
  assert.equal(calls.findLast(entry => entry.action === 'edit').resetModel, true)
  assert.equal(calls.findLast(entry => entry.action === 'edit').nativeAccess, 'full')
  await click('工具设置')
  assert.equal(nativeAccess(), undefined)
  await click('基本信息')
  await chooseBackend('agent-plus-codex')
  await click('重新连接 Codex')
  await chooseModel('agent-plus-codex', 'test-model')
  const editsBeforeCli = calls.filter(entry => entry.action === 'edit').length
  window.confirm = () => false
  await click('保存')
  assert.equal(calls.filter(entry => entry.action === 'edit').length, editsBeforeCli)
  window.confirm = () => true
  await click('保存')
  assert.equal(calls.findLast(entry => entry.action === 'edit').model.provider, 'agent-plus-codex')
  window.confirm = confirmBefore
  await click('工具设置')
  assert.equal(nativeAccess().checked, true)
  await React.act(async () => nativeAccess().click())
  await click('保存')
  assert.equal(calls.findLast(entry => entry.action === 'edit').nativeAccess, 'restricted')
  await React.act(async () => nativeAccess().click())
  let confirmed = false
  window.confirm = message => {
    assert.match(message, /原生全权限.*DSH 工具开关和桥接审批/)
    return confirmed
  }
  const beforeConfirm = calls.filter(entry => entry.action === 'edit').length
  await click('保存')
  assert.equal(calls.filter(entry => entry.action === 'edit').length, beforeConfirm)
  confirmed = true
  await click('保存')
  assert.equal(calls.findLast(entry => entry.action === 'edit').nativeAccess, 'full')
  assert.equal(nativeAccess().checked, true)
  catalog.cliModels = { 'agent-plus-claude': [] }
  await React.act(async () => nativeAccess().click())
  await click('保存')
  assert.equal(calls.findLast(entry => entry.action === 'edit').nativeAccess, 'restricted')
  await click('基本信息')
  const unavailable = mount.querySelector('.ag-models')
  await React.act(async () => {
    unavailable.open = true
    unavailable.dispatchEvent(new window.Event('toggle'))
  })
  const selector = unavailable.querySelector('select[aria-label="执行后端"]')
  assert.deepEqual([...selector.options].filter(o => !o.hidden).map(o => o.textContent), ['DSH 原生模型', 'Claude Code'])
  assert.match(unavailable.textContent, /原模型设置已保留/)
  assert.doesNotMatch(unavailable.textContent, /连接 Codex/)
  await click('保存')
  assert.equal(calls.findLast(entry => entry.action === 'edit').model.provider, 'agent-plus-codex')
  await click('关闭面板')
  await click('新建智能体')
  assert.equal(nativeAccess(), undefined)
  assert.equal(mount.querySelector('.ag-form textarea').labels[0].firstChild.textContent, '描述')
  assert.equal(mount.querySelector('.ag-form input').value, '')
  assert.equal(mount.querySelector('button[type=submit]').disabled, true)
  await React.act(async () => root.render(React.createElement(memoryPage)))
  assert.ok(mount.querySelector('select[aria-label="全局"] option[value="demo"]'))
  assert.ok(mount.querySelector('select[aria-label="个人上下文"]'))
  assert.ok(mount.querySelector('input[placeholder="搜索当前范围"]'))
  assert.deepEqual([...mount.querySelectorAll('.pc-agent-details .ag-tabs button')].map(button => button.textContent),
    ['全部', '常驻', '按需', '整理', '待审批 0', '历史'])
  await click('＋ 新建')
  await fill('textarea', '归档测试记忆')
  await click('保存记忆')
  assert.match(mount.textContent, /归档测试记忆/)
  await React.act(async () => root.render(React.createElement(settingsPage)))
  assert.doesNotMatch(mount.textContent, /智能体 IM 私聊/)
  assert.match(mount.textContent, /定时任务 IM 投递/)
  assert.equal(mount.querySelector('.ap-delivery'), null)
  const overlay = slots.get('shell.overlay')
  await React.act(async () => root.render(React.createElement(React.Fragment, null,
    React.createElement(overlay),
    React.createElement('div', { dangerouslySetInnerHTML: { __html: `
      <button aria-expanded="true" aria-controls="detail" aria-describedby="detail-metadata-t">晨报</button>
      <aside id="detail"><div role="tablist">
        <button id="detail-rule-tab" role="tab" aria-selected="true">任务规则</button>
        <button id="detail-records-tab" role="tab" aria-selected="false">运行记录</button>
      </div><div role="tabpanel" class="nativeScroll"></div><footer>保存规则</footer></aside>` } }))))
  const history = mount.querySelector('.nativeScroll')
  await React.act(async () => {
    history.id = 'detail-records-panel'
    history.innerHTML = `<div class="host_deliveryBody">
    <time datetime="2026-12-21T00:00:00.000Z">08:00</time><button>打开会话</button>
    <p class="host_savedPrompt">历史提示词</p><button class="host_savedPromptToggle">展开</button>
  </div>`
  })
  assert.match(history.textContent, /执行完成/)
  assert.doesNotMatch(history.textContent, /第四行/)
  await click('展开结果')
  assert.match(history.textContent, /第四行/)
  await click('收起结果')
  assert.doesNotMatch(history.textContent, /第四行/)
  const display = selector => window.getComputedStyle(history.querySelector(selector)).display
  assert.equal(display('p'), 'none')
  assert.equal(display('button.host_savedPromptToggle'), 'none')
  assert.notEqual(display('time'), 'none')
  assert.notEqual(display('button:first-of-type'), 'none')
  await React.act(async () => { history.id = 'detail-rule-panel' })
  assert.equal(history.querySelector('.ap-run-result'), null)
  assert.notEqual(display('p'), 'none')
  history.replaceChildren()
  const row = mount.querySelector('[aria-controls="detail"]')
  const switchTask = id => React.act(async () => row.setAttribute('aria-describedby', 'detail-metadata-' + id))
  await switchTask('missing')
  await click('消息投递')
  assert.match(mount.textContent, /此任务已不存在/)
  assert.equal(mount.querySelector('.delivery-field'), null)
  await switchTask('t')
  assert.equal(mount.querySelector('.ap-delivery'), null)
  await React.act(async () => mount.querySelector('#detail-rule-tab').dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'End', bubbles: true })))
  const panel = mount.querySelector('.ap-delivery')
  assert.ok(panel.classList.contains('nativeScroll'))
  const parent = row.parentElement
  await React.act(async () => row.remove())
  assert.equal(mount.querySelector('.ap-delivery'), panel, 'filtering rows preserves the open detail')
  await React.act(async () => parent.prepend(row))
  assert.equal(mount.querySelector('[aria-selected=true]').textContent, '消息投递')
  assert.equal(panel.tagName, 'SECTION')
  const historyToggle = panel.querySelector('.delivery-history ' + (legacy ? 'summary' : 'button'))
  assert.match(historyToggle.textContent, /最近投递 · 近 7 天（1）/)
  const expanded = () => legacy ? historyToggle.parentElement.open : historyToggle.getAttribute('aria-expanded') === 'true'
  assert.equal(expanded(), false)
  for (const expected of [true, false, true]) {
    await React.act(async () => historyToggle.click())
    assert.equal(expanded(), expected)
  }
  assert.equal(panel.querySelectorAll('.delivery-log li').length, 1)
  const deliveryCard = panel.querySelector(':scope > .ap-group')
  assert.equal(panel.querySelector('strong').textContent, '晨报')
  assert.ok(deliveryCard.querySelector('button'))
  assert.doesNotMatch(deliveryCard.textContent, /自动化 · 消息投递/)
  assert.match(panel.textContent, /已超时，未发送/)
  assert.doesNotMatch(panel.textContent, /绑定已有会话|确认绑定|重试/)
  assert.match(panel.textContent, /当前执行位置 · 日程助手 · 固定/)
  assert.equal(panel.querySelector('option[value=existing]'), null)
  if (legacy) {
    const channel = panel.querySelector('select[aria-label="结果投递"]')
    await React.act(async () => {
      channel.value = 'file'
      channel.dispatchEvent(new window.Event('change', { bubbles: true }))
    })
  } else {
    assert.equal(panel.querySelector('select'), null)
    await click('结果投递')
    assert.equal(panel.querySelector('[role=menuitem][aria-checked=true]').textContent, '仅 DSH 对话')
    assert.doesNotMatch(panel.textContent, /系统通知/)
    await click('Lark / 其他 IM')
    await fill('.ap-delivery [data-host-input]', 'demo|room')
    const toggle = panel.querySelector('[role=switch]')
    assert.equal(toggle.getAttribute('aria-checked'), 'true')
    await React.act(async () => toggle.click())
    assert.equal(toggle.getAttribute('aria-checked'), 'false')
    const beforeRefresh = calls.length
    await click('刷新')
    assert.match(panel.querySelector('[role=dialog]').textContent, /放弃修改/)
    await React.act(async () => panel.querySelector('[data-modal-autofocus]').click())
    assert.equal(calls.length, beforeRefresh)
    assert.equal(panel.querySelector('[data-host-input]').value, 'demo|room')
    assert.equal(panel.querySelector('[data-tone=warning]').textContent, '已超时，未发送')
    await click('结果投递')
    await click('本地文本文件')
    await click('投递条件')
    await click('成功且内容变化')
    assert.equal(panel.querySelectorAll('[aria-haspopup=menu][aria-expanded=false]').length, 2)
  }
  await click('运行记录')
  assert.ok(!mount.querySelector('.ap-delivery'))
  await click('消息投递')
  assert.match(mount.textContent, /有未保存的修改/)
  await click('保存投递')
  assert.equal(calls.at(-1).id, 't')
  assert.equal(calls.at(-1).route.channel, 'file')
  if (!legacy) {
    const beforeTest = calls.length
    await click('测试投递')
    assert.match(mount.querySelector('[role=dialog]').textContent, /向 本地文件 发送测试内容/)
    await React.act(async () => mount.querySelector('[data-modal-autofocus]').click())
    assert.equal(calls.length, beforeTest)
  }
  assert.equal(calls.at(-1).route.condition, legacy ? 'success' : 'changed')
  assert.equal(calls.at(-1).target, undefined)
  assert.match(mount.textContent, /当前执行位置 · 日程助手 · 固定/)
  await renderSlot('conversation.session.header.actions', 'aux')
  mount.querySelector('button').click()
  assert.equal(selectedPanel, 'dsh-personal-context-agents')
  await React.act(async () => root.render(React.createElement(view)))
  assert.ok(mount.querySelector('textarea'))

  selectedPanel = undefined
  window.dispatchEvent(new window.CustomEvent('dsh-agent-plus:open-agent', { detail: 'one' }))
  assert.equal(selectedPanel, 'dsh-personal-context-agents')
})
