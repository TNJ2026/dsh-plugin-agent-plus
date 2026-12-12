window.__ModuleLoader__.load({
  id: 'dsh-plugin-agent-plus',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const namespace = 'dsh-personal-context'
    const personalChatPreset = 'dsh-personal-chat'
    const injectionLabels = {
      on: '使用此会话已锁定的个人上下文。',
      empty: '此会话锁定时，个人上下文内容为空。',
      off: '此会话没有启用个人上下文。',
    }
    const approvalActions = { add: '新增', replace: '替换', remove: '删除' }
    const approvalTargets = { memory: 'Memory', user: 'User' }
    const approvalOutcomes = {
      approved: '已批准并写入记忆。',
      rejected: '已拒绝这项变更。',
      'already-applied': '文件已包含这项变更。',
    }
    const skillOutcomes = { approved: '已保存技能：', rejected: '已拒绝这项技能提议。' }
    const fields = [
      ['memory', 'Memory', '随新会话加载的长期事实。按需记忆可在聊天里用 memory_search 查找。', '例如：记录共同确认过的约定。'],
      ['soul', 'Soul', '助手的性格、语气和互动方式。', '例如：自然直接，闲聊时少说教。'],
      ['user', 'User', '你的背景、偏好和习惯。', '例如：偏好中文，技术问题先给结论。'],
    ]

    const styles = `
      .dsh-personal-context {
        --pc-text: var(--dsw-alias-label-primary, CanvasText);
        --pc-muted: var(--dsw-alias-label-secondary, GrayText);
        --pc-accent: var(--dsw-alias-brand-primary, Highlight);
        --pc-surface: var(--dsw-alias-bg-layer-1, Canvas);
        --pc-border: var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 18%, transparent));
        --pc-editor-fill: color-mix(in srgb, var(--pc-muted) 8%, var(--pc-surface));
        max-width: 880px;
        margin-inline: auto;
        padding: clamp(16px, 4%, 36px);
        display: grid;
        gap: 20px;
        color: var(--pc-text);
      }
      .dsh-personal-context :is(h2, p) { margin: 0; }
      .dsh-personal-context h2 { font-size: 25px; font-weight: 650; line-height: 1.22; letter-spacing: -0.025em; }
      .dsh-personal-context .pc-heading p { margin-top: 8px; }
      .dsh-personal-context .pc-header {
        display: flex; align-items: flex-start; justify-content: space-between;
        gap: 12px 20px; flex-wrap: wrap;
      }
      .dsh-personal-context .pc-hint { color: var(--pc-muted); font-size: 13px; line-height: 1.5; }
      .dsh-personal-context .pc-session-row {
        display: grid; gap: 3px;
        padding: 13px 16px;
        border: 1px solid var(--pc-border); border-radius: var(--dsw-radius-md, 12px);
        background: var(--pc-surface);
      }
      .dsh-personal-context .pc-session-row strong { font-size: 14px; font-weight: 600; }
      .dsh-personal-context .pc-toggle { display: flex; align-items: center; gap: 8px; cursor: pointer; }
      .dsh-personal-context .pc-toggle input { width: 16px; height: 16px; margin: 0; accent-color: var(--pc-accent); }
      .dsh-personal-context .pc-toggle input:disabled { cursor: default; }
      .dsh-personal-context .pc-approvals {
        min-width: 0; padding: 13px 16px;
        border: 1px solid var(--pc-border); border-radius: var(--dsw-radius-md, 12px);
        background: var(--pc-surface);
      }
      .dsh-personal-context .pc-approvals summary { cursor: pointer; font-size: 14px; font-weight: 600; }
      .dsh-personal-context .pc-count { padding-inline-start: 10px; color: var(--pc-accent); font-size: 13px; }
      .dsh-personal-context .pc-approval-body { display: grid; gap: 12px; margin-top: 12px; }
      .dsh-personal-context .pc-proposals { list-style: none; margin: 0; padding: 0; }
      .dsh-personal-context .pc-proposal { display: grid; gap: 8px; padding: 12px 0; border-top: 1px solid var(--pc-border); }
      .dsh-personal-context .pc-proposal:last-child { padding-bottom: 0; }
      .dsh-personal-context .pc-proposal strong { font-size: 14px; }
      .dsh-personal-context .pc-preview {
        padding: 8px 10px; border-radius: 6px; background: var(--pc-editor-fill);
        white-space: pre-wrap; overflow-wrap: anywhere; font-size: 14px; line-height: 1.5;
      }
      .dsh-personal-context .pc-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
      .dsh-personal-context .pc-actions button { min-height: 32px; font-size: 13px; }
      .dsh-personal-context .pc-actions .pc-approve { color: var(--pc-accent); font-weight: 600; }
      .dsh-personal-context .pc-skill-body summary { cursor: pointer; color: var(--pc-muted); font-size: 13px; }
      .dsh-personal-context .pc-skill-body .pc-preview { margin-top: 6px; max-height: 320px; overflow-y: auto; font-size: 13px; }
      .dsh-personal-context .pc-path { overflow-wrap: anywhere; }
      .dsh-personal-context .pc-editors {
        min-width: 0; padding: 14px;
        border: 1px solid var(--pc-border); border-radius: var(--dsw-radius-md, 12px);
        background: var(--pc-surface);
      }
      .dsh-personal-context .pc-editors:has(textarea:focus) { border-color: var(--pc-accent); }
      .dsh-personal-context .pc-tabs {
        display: flex; width: fit-content; max-width: 100%; gap: 2px; padding: 3px;
        border-radius: 9px; background: var(--pc-editor-fill);
      }
      /* Stack the panels in the same two tracks so the tallest content sizes every tab. */
      .dsh-personal-context .pc-panels {
        display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: auto auto; row-gap: 5px;
      }
      .dsh-personal-context .pc-editor {
        display: grid; grid-area: 1 / 1 / 3 / 2; grid-template-rows: subgrid;
        grid-template-columns: minmax(0, 1fr); min-width: 0; padding-top: 12px;
      }
      .dsh-personal-context .pc-editor[aria-hidden='true'] { visibility: hidden; }
      .dsh-personal-context .pc-editor-header {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
      }
      .dsh-personal-context textarea {
        display: block; width: 100%; min-width: 0; box-sizing: border-box;
        field-sizing: content;
        min-height: 105px; margin-top: 4px; padding: 12px 14px; resize: none; overflow-y: auto;
        border: 0; border-radius: var(--dsw-radius-sm, 8px);
        background: var(--pc-editor-fill); color: inherit;
        font: inherit; font-size: 14px; line-height: 1.6;
      }
      .dsh-personal-context textarea::placeholder { color: var(--pc-muted); opacity: 0.84; }
      .dsh-personal-context textarea:focus { outline: none; }
      .dsh-personal-context button:focus-visible {
        outline: 2px solid var(--pc-accent); outline-offset: 2px;
      }
      .dsh-personal-context button {
        min-height: 36px; padding: 6px 14px; color: inherit; background: var(--pc-surface); font: inherit;
        border: 1px solid var(--pc-border); border-radius: var(--dsw-radius-sm, 8px); cursor: pointer;
      }
      .dsh-personal-context .pc-tabs button {
        min-height: 32px; padding: 4px clamp(8px, 3vw, 16px); border: 0; border-radius: 6px;
        background: transparent; color: var(--pc-muted); font-size: 14px; font-weight: 600;
      }
      .dsh-personal-context .pc-tabs button[aria-selected='true'] {
        color: var(--dsw-alias-state-business-primary, #3564c9);
        background: color-mix(in srgb, var(--pc-accent) 12%, var(--pc-surface));
      }
      .dsh-personal-context .pc-editor-header button {
        flex: none; min-height: 30px; padding: 4px 11px; border: 0;
        background: var(--pc-editor-fill); font-size: 13px; font-weight: 600;
      }
      @media (forced-colors: active) {
        .dsh-personal-context .pc-editors:has(textarea:focus) { border-color: Highlight; }
        .dsh-personal-context .pc-tabs button[aria-selected='true'] { text-decoration: underline; }
      }
      .dsh-personal-context button:disabled { opacity: 0.55; cursor: default; }
      .dsh-personal-context button:not(:disabled):hover { filter: brightness(0.92); }
    `

    async function readSessionContext(sessionId, signal) {
      const query = new URLSearchParams({ id: sessionId })
      const response = await fetch('api/dsh-personal-context/session?' + query, { signal })
      const result = await response.json()
      if (response.status === 404) return { mode: 'waiting' }
      if (!response.ok) throw new Error(result.error)
      return result
    }

    async function contextRequest(path, signal, change) {
      const response = await fetch('api/dsh-personal-context/' + path, {
        ...(change && {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(change),
        }),
        signal,
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error)
      return result
    }

    const contextFiles = (signal, change) => contextRequest('files', signal, change)

    function AgentPlusSettings() {
      const [state, setState] = React.useState(null)
      const [saving, setSaving] = React.useState('')
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [failedKey, setFailedKey] = React.useState('')
      const [reload, setReload] = React.useState(0)
      const uid = React.useId()
      const busy = React.useRef(false)
      const read = React.useRef(null)
      React.useEffect(() => {
        function refresh() {
          if (busy.current) return
          read.current?.abort()
          const controller = new AbortController()
          read.current = controller
          contextRequest('settings', controller.signal).then(result => {
            if (controller.signal.aborted) return
            setState(result)
            setError('')
          }).catch(failure => {
            if (controller.signal.aborted) return
            setFailedKey('')
            setError(failure.message || '暂时无法读取设置。')
          })
        }
        refresh()
        window.addEventListener('focus', refresh)
        window.addEventListener('agent-plus-settings', refresh)
        return () => {
          read.current?.abort()
          window.removeEventListener('focus', refresh)
          window.removeEventListener('agent-plus-settings', refresh)
        }
      }, [reload])

      async function toggle(key, title, enabled) {
        if (busy.current) return
        busy.current = true
        read.current?.abort()
        setSaving(key)
        setError('')
        setNotice('')
        try {
          setState(await contextRequest('settings', undefined, { key, enabled }))
          setNotice(title + (enabled ? '已开启' : '已关闭'))
          window.dispatchEvent(new window.Event('agent-plus-settings'))
        } catch (failure) {
          setFailedKey(key)
          setError(failure.message || '未能保存设置，请重试。')
        } finally {
          busy.current = false
          setSaving('')
        }
      }

      function row(key, title, description, unavailable) {
        const checked = state.values[key] === true
        return h('label', { key, className: 'ap-row', 'data-disabled': !!unavailable },
          h('span', null,
            h('strong', { id: uid + key }, title),
            h('span', { className: 'ap-description', id: uid + key + '-hint' }, description,
              unavailable && h('span', { className: 'ap-reason' }, unavailable),
              error && failedKey === key && h('span', { className: 'ap-reason', role: 'alert' }, error))),
          h('input', { type: 'checkbox', role: 'switch', checked, disabled: !!saving || !!unavailable,
            'aria-labelledby': uid + key, 'aria-describedby': uid + key + '-hint',
            onChange: event => void toggle(key, title, event.target.checked) }))
      }
      function group(title, ...rows) {
        return h('section', { 'aria-label': title }, h('h3', null, title), h('div', { className: 'ap-group' }, ...rows))
      }
      const limits = state?.limits
      return h('div', { className: 'ap-settings' },
        h('style', null, `
          .ap-settings { --muted:var(--dsw-alias-label-secondary,color-mix(in srgb,CanvasText 67%,Canvas)); --line:var(--dsw-alias-border-l2,color-mix(in srgb,currentColor 14%,transparent));
            color:var(--dsw-alias-label-primary,CanvasText); margin-inline:auto; box-sizing:border-box; width:100%; max-width:780px;
            display:grid; gap:22px; padding:clamp(14px,4%,30px); align-content:start; line-height:1.5; }
          .ap-settings :is(h2,h3,p) { margin:0; }
          .ap-settings h2 { font-size:22px; font-weight:650; }
          .ap-settings h3 { font-size:14px; font-weight:600; margin-bottom:9px; }
          .ap-settings .ap-group { border:1px solid var(--line); border-radius:14px; padding:0 16px; }
          .ap-settings .ap-row { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center;
            gap:18px; padding:14px 0; cursor:pointer; font-size:14px; overflow-wrap:anywhere; }
          .ap-settings .ap-row + .ap-row { border-top:1px solid var(--line); }
          .ap-settings .ap-row strong { font-weight:550; }
          .ap-settings .ap-description,.ap-settings p { display:block; color:var(--muted); font-size:13px; margin-top:4px; }
          .ap-settings .ap-reason { display:block; font-weight:550; }
          .ap-settings .ap-row[data-disabled=true] { cursor:default; }
          .ap-settings input[role=switch] { appearance:none; box-sizing:border-box; width:38px; height:22px; padding:3px; margin:0;
            border:0; border-radius:20px; background:color-mix(in srgb,currentColor 30%,transparent); cursor:pointer; }
          .ap-settings input[role=switch]:checked { background:var(--dsw-alias-brand-primary,#3474db); }
          .ap-settings input[role=switch]::before { content:""; display:block; border-radius:50%; width:16px; height:16px;
            background:white; box-shadow:0 1px 3px #0003; }
          .ap-settings input[role=switch]:checked::before { transform:translateX(16px); }
          .ap-settings input[role=switch]:disabled { opacity:.45; cursor:default; }
          .ap-settings input:focus-visible { outline:2px solid Highlight; outline-offset:3px; }
          .ap-settings [role=alert] { color:var(--dsw-alias-label-primary,CanvasText); }
          .ap-settings [role=alert] button { margin-left:10px; text-decoration:underline; cursor:pointer; }
          @media(forced-colors:active) { .ap-settings input[role=switch] { appearance:auto; } }
        `),
        h('header', null, h('h2', null, 'Agent Plus'),
          h('p', { role: 'status' }, saving ? '正在保存…' : notice || (state ? '更改自动保存到当前配置档案。关闭功能会保留已有数据。' : '正在读取设置…')),
          error && !failedKey && h('p', { role: 'alert' }, error, h('button', { type: 'button', onClick: () => setReload(n => n + 1) }, '重新读取'))),
        state && h(React.Fragment, null,
          group('新个人聊天 · 已锁定的会话和智能体不受影响',
            row('memory', '常驻记忆 · Memory', '在首次发送时加载已保存的长期事实。按需记忆仍需通过搜索获取。'),
            row('soul', '助手风格 · Soul', '加载你在「个人上下文」中设置的助手性格、语气和互动方式。'),
            row('user', '用户偏好 · User', '加载你的背景、习惯和偏好，让新会话沿用这些信息。')),
          group('记忆与复盘',
            row('memorySearch', '记忆检索', '允许个人聊天和智能体用 memory_search 查询各自的记忆，包括按需条目。'),
            row('memoryWrite', '聊天中的记忆提议', '允许助手用 memory 提交新增、修改和删除提议。只有你批准后才会写入。'),
            row('reviewEnabled', '后台记忆复盘', '每 ' + limits.batchTurns + ' 轮调用模型提取长期事实和偏好，每天最多 ' + limits.memoryDaily + ' 次。重新开启后从新轮次开始。'),
            row('reviewCorrectionTrigger', '纠正后提前复盘', '同一批对话中有两轮明确纠正时提前复盘，计入每日额度。',
              !state.values.reviewEnabled && '请先开启后台记忆复盘。')),
          group('技能与工具',
            row('learn', '手动学习 · /learn', '注册 /learn 命令，按你的要求将已验证的流程整理成技能草稿。'),
            row('skillReviewEnabled', '后台技能提议', '完成一轮且调用至少 ' + limits.minToolCalls + ' 次工具后，调用模型提炼可复用的流程。每天最多 ' + limits.skillDaily + ' 次，审批后才写入。'),
            row('toolSearchEnabled', '工具按需加载', '新个人聊天先隐藏匹配 ' + state.tools.join('、') + ' 的工具定义，模型通过 tool_search 按需加载。已有会话保持原设置。',
              !state.toolSearchSupported && '当前宿主不支持工具按需加载。')),
          group('协作与消息',
            row('delegation', '智能体委派', '允许已互相授权的智能体发送新任务。关闭后，已提交的任务仍会执行和回传。'),
            row('agentIm', '智能体 IM 私聊', '允许配对并在已绑定的私聊中接收消息和回信。关闭后保留绑定，停止接收和发送新消息。'),
            row('scheduleIm', '定时任务 IM 投递', '将任务结果发送到已配置的 IM 目标。关闭后任务照常运行，投递记为失败，重新开启后可手动重试。')),
          group('数据导出',
            row('trainingExport', '网页训练数据导出', '允许已登录的用户通过 Web 接口导出会话轨迹或 SFT 数据。导出内容可能包含私人信息。离线命令不受影响。'))))
    }

    function ReviewSummary({ review, label = '后台复盘' }) {
      const { enabled, calls, proposals, budget } = review
      const requests = calls.started + calls.completed + calls.failed
      const candidates = Object.values(proposals).reduce((sum, count) => sum + count, 0)
      const decisions = proposals.approved + proposals.rejected
      const percent = (value, total) => total ? Math.round(value * 100 / total) + '%' : '—'
      return h(React.Fragment, null,
        h('p', { className: 'pc-hint' }, label + ' · ' + (enabled ? '已开启' : '已关闭') + ' · 最近 30 天'),
        h('p', { className: 'pc-hint' },
          `提议 ${candidates} · 待审批 ${proposals.queued} · 采纳 ${proposals.approved}/${decisions}（${percent(proposals.approved, decisions)}） · 重复 ${proposals.duplicate}/${candidates}（${percent(proposals.duplicate, candidates)}）`,
          proposals.blocked > 0 && ` · 未入队 ${proposals.blocked}`),
        h('p', { className: 'pc-hint' },
          `模型请求 ${requests} · 失败 ${calls.failed}`,
          budget && ` · 今日额度（UTC）${budget.used}/${budget.dailyRequestLimit}`,
          calls.started > 0 && ` · 结果未记录 ${calls.started}`,
          calls.withUsage > 0
            ? ` · ${calls.withUsage}/${requests} 次报告用量 · 输入 ${calls.inputTokens} tokens · 缓存读/写 ${calls.cacheReadTokens}/${calls.cacheWriteTokens} tokens · 输出 ${calls.outputTokens} tokens`
            : ' · 暂无提供方用量'),
      )
    }

    function PersonalContextView({ sessionId, useSession }) {
      const running = useSession((session) => session.running)
      const openState = useSession((session) => session.openState)
      const [files, setFiles] = React.useState(undefined)
      const [draft, setDraft] = React.useState({})
      const [saving, setSaving] = React.useState(null)
      const [notice, setNotice] = React.useState('')
      const [sessionContext, setSessionContext] = React.useState(null)
      const [activeTab, setActiveTab] = React.useState(0)
      const [approvals, setApprovals] = React.useState(undefined)
      const [review, setReview] = React.useState(undefined)
      const [approvalLoadError, setApprovalLoadError] = React.useState(false)
      const [approvalNotice, setApprovalNotice] = React.useState('')
      const [skills, setSkills] = React.useState(undefined)
      const [skillReview, setSkillReview] = React.useState(undefined)
      const [skillLoadError, setSkillLoadError] = React.useState(false)
      const [skillNotice, setSkillNotice] = React.useState('')
      const [toolSearch, setToolSearch] = React.useState(undefined)
      const [toolSearchNotice, setToolSearchNotice] = React.useState('')

      React.useEffect(() => {
        if (saving) return
        let controller
        function refresh() {
          controller?.abort()
          const { signal } = (controller = new AbortController())
          readSessionContext(sessionId, signal).then(
            (result) => { if (!signal.aborted) setSessionContext(result) },
            () => { if (!signal.aborted) setSessionContext({ mode: 'error' }) },
          )
          contextFiles(signal).then(
            (result) => { if (!signal.aborted) setFiles(result) },
            () => { if (!signal.aborted) setFiles((current) => current ?? null) },
          )
          contextRequest('tool-search', signal).then(
            (result) => { if (!signal.aborted) setToolSearch(result) },
            () => { if (!signal.aborted) setToolSearch((current) => current ?? null) },
          )
        }
        refresh()
        window.addEventListener('focus', refresh)
        window.addEventListener('agent-plus-settings', refresh)
        return () => {
          window.removeEventListener('agent-plus-settings', refresh)
          window.removeEventListener('focus', refresh)
          controller?.abort()
        }
      }, [sessionId, running, openState, saving])

      React.useEffect(() => {
        if (saving) return
        let controller
        function refresh() {
          controller?.abort()
          const { signal } = (controller = new AbortController())
          contextRequest('approvals', signal).then(
            ({ items, review }) => {
              if (signal.aborted) return
              setApprovals(items)
              setReview(review)
              setApprovalLoadError(false)
            },
            () => { if (!signal.aborted) setApprovalLoadError(true) },
          )
          contextRequest('skills', signal).then(
            ({ items, review }) => {
              if (signal.aborted) return
              setSkills(items)
              setSkillReview(review)
              setSkillLoadError(false)
            },
            () => { if (!signal.aborted) setSkillLoadError(true) },
          )
        }
        refresh()
        const timer = window.setInterval(() => {
          if (document.visibilityState === 'visible') refresh()
        }, 5000)
        window.addEventListener('focus', refresh)
        return () => {
          window.clearInterval(timer)
          window.removeEventListener('focus', refresh)
          controller?.abort()
        }
      }, [running, saving])

      if (files === undefined) return h('p', { role: 'status' }, '正在读取个人上下文…')
      if (!files) return h('p', { role: 'status' }, '个人上下文文件暂时不可用。')

      const value = (field) => draft[field]?.value ?? files.values[field]
      const hasDrafts = Object.keys(draft).length > 0
      const editable = !saving
      function edit(field, next) {
        setNotice('')
        setDraft((current) => {
          const values = { ...current }
          if (next === files.values[field]) delete values[field]
          else values[field] = { value: next, revision: current[field]?.revision ?? files.revisions[field] }
          return values
        })
      }

      async function save(field, label) {
        const change = draft[field]
        if (!change || !editable) return
        setSaving(field)
        setNotice('')
        try {
          setFiles(await contextFiles(undefined, { field, ...change }))
          const remaining = { ...draft }
          delete remaining[field]
          setDraft(remaining)
          setNotice(`已保存 ${label}。${Object.keys(remaining).length ? '其他修改尚未保存。' : ''}`)
        } catch (error) {
          setNotice(error.message || '无法保存，草稿仍在。请稍后重试。')
        } finally {
          setSaving(null)
        }
      }

      async function decide(id, decision) {
        if (!editable) return
        setSaving(id)
        setApprovalNotice('')
        try {
          const { items, outcome, review } = await contextRequest('approvals', undefined, { id, decision })
          setApprovals(items)
          setReview(review)
          setApprovalNotice(approvalOutcomes[outcome])
        } catch (error) {
          setApprovalNotice(error.message || '无法处理这项提议，请稍后重试。')
        } finally {
          setSaving(null)
        }
      }

      async function decideSkill(id, decision, scope) {
        if (!editable) return
        setSaving(id)
        setSkillNotice('')
        try {
          const { items, outcome, path, review } = await contextRequest('skills', undefined, { id, decision, ...(scope && { scope }) })
          setSkills(items)
          setSkillReview(review)
          setSkillNotice(skillOutcomes[outcome] + (path ?? ''))
        } catch (error) {
          setSkillNotice(error.message || '无法处理这项技能提议，请稍后重试。')
        } finally {
          setSaving(null)
        }
      }

      async function switchToolSearch(enabled) {
        if (!editable) return
        setSaving('tool-search')
        setToolSearchNotice('')
        try {
          setToolSearch(await contextRequest('tool-search', undefined, { enabled }))
          window.dispatchEvent(new window.Event('agent-plus-settings'))
          setToolSearchNotice(enabled ? '已开启，对之后新建的个人聊天会话生效。' : '已关闭，对之后新建的个人聊天会话生效。')
        } catch (error) {
          setToolSearchNotice(error.message || '无法保存这项设置，请稍后重试。')
        } finally {
          setSaving(null)
        }
      }

      function skillItem({ id, action, skill, reason, origin, paths, target, preview, approvalPath }) {
        const button = (label, scope, primary) => h('button', {
          type: 'button', className: primary ? 'pc-approve' : undefined, disabled: !editable,
          onClick: () => void decideSkill(id, 'approve', scope),
        }, label)
        return h('li', { key: id, className: 'pc-proposal' },
          h('strong', null, (action === 'update' ? '更新技能 · ' : '新建技能 · ') + skill.name),
          h('p', { className: 'pc-hint' }, skill.description),
          h('p', { className: 'pc-hint' }, '提议理由 · ', reason),
          h('p', { className: 'pc-hint' }, '来源会话 ',
            h('code', null, origin.sessionId),
            origin.messageId && h(React.Fragment, null, ' · 消息 ', h('code', null, origin.messageId))),
          origin.excerpt && h('div', null,
            h('p', { className: 'pc-hint' }, '用户原话'),
            h('p', { className: 'pc-preview' }, origin.excerpt)),
          (approvalPath || paths.update) && h('p', { className: 'pc-hint pc-path' }, '目标文件 · ', h('code', null, approvalPath || paths.update)),
          !approvalPath && paths.project && h('p', { className: 'pc-hint pc-path' }, '项目技能 · ', h('code', null, paths.project)),
          !approvalPath && !paths.update && h('p', { className: 'pc-hint pc-path' }, '个人技能 · ', h('code', null, paths.personal)),
          target && h('details', { className: 'pc-skill-body' },
            h('summary', null, '原内容'),
            h('pre', { className: 'pc-preview' }, target.before)),
          h('details', { className: 'pc-skill-body', open: true },
            h('summary', null, '拟写入内容'),
            h('pre', { className: 'pc-preview' }, preview ?? '无法生成预览，请核对原技能文件。')),
          h('div', { className: 'pc-actions' },
            h('button', { type: 'button', disabled: !editable, onClick: () => void decideSkill(id, 'reject') }, '拒绝'),
            approvalPath ? button('重试保存', undefined, true)
              : paths.update
              ? button('批准更新', undefined, true)
              : h(React.Fragment, null,
                button('保存为个人技能', 'personal', !paths.project),
                paths.project && button('保存到项目', 'project', true)),
          ),
        )
      }

      function approvalItem({ id, source, request, before, origin, workspace, agentName }) {
        const hasTargetDraft = !agentName && Object.hasOwn(draft, request.target)
        return h('li', { key: id, className: 'pc-proposal' },
          h('strong', null, approvalActions[request.action] + ' · ' + approvalTargets[request.target]),
          h('p', { className: 'pc-hint' }, source === 'review' ? '来自后台复盘' : '来自聊天'),
          origin && h('p', { className: 'pc-hint' }, '来源会话 ',
            h('code', null, origin.sessionId),
            origin.messageId && h(React.Fragment, null, ' · 消息 ', h('code', null, origin.messageId))),
          origin?.excerpt && h('div', null,
            h('p', { className: 'pc-hint' }, '用户原话'),
            h('p', { className: 'pc-preview' }, origin.excerpt)),
          h('p', { className: 'pc-hint' }, [agentName ? '智能体 · ' + agentName : '当前配置档案', workspace].filter(Boolean).join(' · ')),
          request.applies_when && h('p', { className: 'pc-hint' }, '适用条件 · ', request.applies_when),
          request.on_demand !== undefined && h('p', { className: 'pc-hint' },
            request.on_demand ? '使用 memory_search 按需召回。' : '随新会话加载。'),
          before !== undefined && h('div', null,
            h('p', { className: 'pc-hint' }, '原条目'),
            h('p', { className: 'pc-preview' }, before),
          ),
          request.content !== undefined && h('div', null,
            h('p', { className: 'pc-hint' }, '拟写入内容'),
            h('p', { className: 'pc-preview' }, request.content),
          ),
          hasTargetDraft && h('p', { className: 'pc-hint' }, '请先保存此标签页的草稿，再批准。'),
          h('div', { className: 'pc-actions' },
            h('button', { type: 'button', disabled: !editable, onClick: () => void decide(id, 'reject') }, '拒绝'),
            h('button', {
              type: 'button', className: 'pc-approve', disabled: !editable || hasTargetDraft,
              onClick: () => void decide(id, 'approve'),
            }, '批准'),
          ),
        )
      }

      function saveButton(field, label) {
        return h('button', {
          type: 'button',
          'aria-label': '保存 ' + label,
          disabled: !editable || !Object.hasOwn(draft, field),
          onClick: () => void save(field, label),
        }, saving === field ? '保存中…' : '保存')
      }

      function navigateTabs(event, index) {
        const last = fields.length - 1
        const target = {
          ArrowLeft: index === 0 ? last : index - 1,
          ArrowRight: index === last ? 0 : index + 1,
          Home: 0,
          End: last,
        }[event.key]
        if (!Number.isInteger(target)) return
        event.preventDefault()
        event.stopPropagation()
        setActiveTab(target)
        event.currentTarget.parentElement.children[target].focus()
      }

      const sessionHint = sessionContext?.mode === 'locked'
        ? injectionLabels[sessionContext.injection]
        : ({ waiting: '首次发送消息时锁定已保存的默认设置。', error: '暂时无法读取会话状态。' }[sessionContext?.mode] ?? '正在读取会话状态…')

      return h('div', { className: namespace },
        h('style', null, styles),
        h('header', { className: 'pc-header' },
          h('div', { className: 'pc-heading' },
            h('h2', null, '个人上下文'),
            h('p', { className: 'pc-hint' }, '下方编辑的是此配置的「新会话默认设置」。'),
          ),
          h('span', { className: 'pc-hint', role: 'status' }, notice || (hasDrafts ? '有未保存的修改' : '')),
        ),
        h('div', { className: 'pc-session-row' },
          h('strong', null, sessionContext?.agent?.name ?? '当前会话'),
          h('p', { className: 'pc-hint', role: 'status' }, sessionHint),
          sessionContext?.agent?.refreshPending && h('p', { className: 'pc-hint' }, '已有更改待应用。'),
          sessionContext?.agent?.enabled && h('button', { type: 'button', onClick: async () => {
            try {
              await contextRequest('agents', undefined, { action: 'refresh', id: sessionContext.agent.id })
              setNotice('下次请求将应用最新角色说明和记忆。')
            } catch (error) {
              setNotice(error.message)
            }
          } }, '下次请求应用角色与记忆'),
        ),
        h('div', { className: 'pc-session-row' },
          h('label', { className: 'pc-toggle' },
            h('input', {
              type: 'checkbox', role: 'switch', 'aria-describedby': namespace + '-tool-search-hint',
              checked: toolSearch?.enabled ?? false, disabled: !editable || !toolSearch?.supported,
              onChange: (event) => void switchToolSearch(event.target.checked),
            }),
            h('strong', null, '工具按需加载'),
          ),
          h('p', { id: namespace + '-tool-search-hint', className: 'pc-hint' },
            toolSearch === null
              ? '暂时无法读取这项设置。'
              : toolSearch && !toolSearch.supported
                ? '当前 DSH 版本不支持这项功能，需要 0.2.3-alpha.4 或更高版本。'
                : '开启后，新的个人聊天会话不预先列出 ' + (toolSearch?.tools ?? []).join('、') + ' 工具；模型用 tool_search 找到后再调用，从而减少每次请求携带的工具定义。已开始的会话保持原状态。'),
          h('p', { className: 'pc-hint', role: 'status', hidden: !toolSearchNotice }, toolSearchNotice),
        ),
        h('details', { className: 'pc-approvals' },
          h('summary', null, '记忆写入审批',
            approvals !== undefined && h('span', { className: 'pc-count' }, approvals.length + ' 项待审批'),
          ),
          h('div', { className: 'pc-approval-body' },
            h('p', { className: 'pc-hint' }, '批准后写入文件，供新的个人聊天使用。'),
            review && h(ReviewSummary, { review }),
            approvalLoadError && h('p', { className: 'pc-hint', role: 'status' }, '暂时无法刷新待审批列表。'),
            h('p', { className: 'pc-hint', role: 'status', hidden: !approvalNotice }, approvalNotice),
            approvals?.length
              ? h('ul', { className: 'pc-proposals' }, ...approvals.map(approvalItem))
              : !approvalLoadError && h('p', { className: 'pc-hint' }, approvals ? '暂无待审批变更。' : '正在读取待审批变更…'),
          ),
        ),
        h('details', { className: 'pc-approvals' },
          h('summary', null, '技能提议',
            skills !== undefined && h('span', { className: 'pc-count' }, skills.length + ' 项待审批'),
          ),
          h('div', { className: 'pc-approval-body' },
            h('p', { className: 'pc-hint' }, '后台复盘发现可复用的流程时提出。批准后才写入技能文件，新会话可直接使用。'),
            skillReview && h(ReviewSummary, { review: skillReview, label: '技能复盘' }),
            skillLoadError && h('p', { className: 'pc-hint', role: 'status' }, '暂时无法刷新技能提议。'),
            h('p', { className: 'pc-hint', role: 'status', hidden: !skillNotice }, skillNotice),
            skills?.length
              ? h('ul', { className: 'pc-proposals' }, ...skills.map(skillItem))
              : !skillLoadError && h('p', { className: 'pc-hint' }, skills ? '暂无技能提议。' : '正在读取技能提议…'),
          ),
        ),
        h('div', { className: 'pc-editors' },
          h('div', { className: 'pc-tabs', role: 'tablist', 'aria-label': '个人上下文编辑区' },
            ...fields.map(([key, label], index) => h('button', {
              key, type: 'button', role: 'tab', id: namespace + '-tab-' + key,
              'aria-selected': index === activeTab, 'aria-controls': namespace + '-panel-' + key,
              tabIndex: index === activeTab ? 0 : -1,
              onClick: () => setActiveTab(index),
              onKeyDown: (event) => navigateTabs(event, index),
            }, label)),
          ),
          h('div', { className: 'pc-panels' },
            ...fields.map(([key, label, hint, placeholder], index) => h('div', {
              key, className: 'pc-editor', role: 'tabpanel', id: namespace + '-panel-' + key,
              'aria-labelledby': namespace + '-tab-' + key,
              'aria-hidden': index !== activeTab, inert: index !== activeTab,
            },
              h('div', { className: 'pc-editor-header' },
                h('p', { id: namespace + '-' + key + '-hint', className: 'pc-hint' }, hint),
                saveButton(key, label),
              ),
              h('textarea', {
                'aria-labelledby': namespace + '-tab-' + key, 'aria-describedby': namespace + '-' + key + '-hint',
                value: value(key), rows: 4, readOnly: !editable, placeholder,
                onChange: (event) => edit(key, event.target.value),
              }),
            )),
          ),
        ),
      )
    }

    const delegationStatuses = {
      sending: '投递中', unknown: '待核对', queued: '已入队', running: '执行中',
      completed: '已完成', ambiguous: '回复归属待核对', failed: '失败', interrupted: '已中断',
    }
    const returnStatuses = {
      pending: '等待回传', sending: '回传中', delivered: '已回传', unknown: '回传待核对', unavailable: '发起会话不可用',
    }

    function DelegationPanel({ agent, agents, openSession }) {
      const [record, setRecord] = React.useState(null)
      const [permissions, setPermissions] = React.useState(null)
      const [target, setTarget] = React.useState('')
      const [text, setText] = React.useState('')
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const sendKey = React.useRef(undefined)
      const sourceId = agent.id
      const read = signal => contextRequest('delegation', signal, { action: 'list', sourceId })
      const refresh = async () => setRecord(await read())
      React.useEffect(() => {
        const controller = new AbortController()
        let refreshing = false
        const load = async () => {
          if (refreshing) return
          refreshing = true
          try {
            const data = await read(controller.signal)
            if (!controller.signal.aborted) {
              setRecord(data)
              setPermissions(previous => previous ?? data.settings)
            }
          } catch (failure) {
            if (!controller.signal.aborted) setError(failure.message)
          } finally {
            refreshing = false
          }
        }
        void load()
        const timer = setInterval(load, 2000)
        return () => {
          clearInterval(timer)
          controller.abort()
        }
      }, [sourceId])

      async function act(work) {
        if (busy) return
        setBusy(true)
        setError('')
        try {
          await work()
        } catch (failure) {
          setError(failure.message)
        } finally {
          setBusy(false)
        }
      }

      function savePermissions(event) {
        event.preventDefault()
        return act(async () => {
          const saved = await contextRequest('delegation', undefined, { action: 'settings', sourceId, ...permissions })
          setPermissions(saved)
          await refresh()
        })
      }

      function send(event) {
        event.preventDefault()
        return act(async () => {
          sendKey.current ??= crypto.randomUUID()
          await contextRequest('delegation', undefined, {
            action: 'send', sourceId, targetId: target, task: text, requestKey: sendKey.current,
          })
          sendKey.current = undefined
          setText('')
          await refresh()
        })
      }

      return h('section', { className: 'pc-agent-details', 'aria-label': '智能体委派' },
        h('h3', null, '智能体委派'),
        error && h('p', { role: 'alert' }, error),
        record?.enabled === false && h('p', { className: 'pc-hint' }, '已在 Agent Plus 设置中关闭新委派。'),
        permissions && h('details', { className: 'pc-session-row' },
          h('summary', null, '委派权限'),
          h('form', { className: 'pc-agent-details', onSubmit: savePermissions },
            h('label', null, h('input', { type: 'checkbox', checked: permissions.accept,
              onChange: event => setPermissions({ ...permissions, accept: event.target.checked }) }), '接收其他智能体的委派'),
            h('p', { className: 'pc-hint' }, '允许此智能体委派给'),
            ...agents.filter(item => item.id !== sourceId).map(item => h('label', { key: item.id },
              h('input', { type: 'checkbox', checked: permissions.targets.includes(item.id),
                onChange: event => setPermissions({ ...permissions, targets: event.target.checked
                  ? [...permissions.targets, item.id] : permissions.targets.filter(id => id !== item.id) }) }), item.name)),
            h('button', { type: 'submit', disabled: busy }, '保存委派权限'))),
        agent.enabled && agent.phase === 'ready' && record?.targets.length > 0 &&
          h('form', { className: 'pc-agent-details', onSubmit: send },
            h('label', { className: 'pc-agent-field' }, '接收智能体', h('select', {
              required: true, value: target, disabled: busy,
              onChange: event => { sendKey.current = undefined; setTarget(event.target.value) },
            }, h('option', { value: '' }, '选择智能体'),
            ...record.targets.map(item => h('option', { key: item.id, value: item.id }, item.name)))),
            h('label', { className: 'pc-agent-field' }, '委派任务', h('textarea', { required: true, value: text,
              disabled: busy, maxLength: 6000, rows: 3,
              onChange: event => { sendKey.current = undefined; setText(event.target.value) },
            })),
            h('button', { type: 'submit', disabled: busy || !target || !text.trim() }, '发送委派')),
        record?.items.map(item => h('div', { key: item.id, className: 'pc-session-row' },
          h('strong', null, item.sourceName + ' → ' + item.targetName),
          h('p', { className: 'pc-hint' }, [delegationStatuses[item.status], returnStatuses[item.returnStatus],
            new Date(item.createdAt).toLocaleString()].filter(Boolean).join(' · ')),
          h('p', { className: 'pc-hint' }, h('code', { style: { overflowWrap: 'anywhere' } }, item.id),
            item.turn !== undefined && ' · 执行轮次 ' + item.turn),
          item.status === 'unknown' && h('p', null, '投递结果待核对，请先查看执行会话，避免重复发送。'),
          h('p', { className: 'pc-preview' }, item.task),
          item.reply && h('p', { className: 'pc-preview' }, item.reply),
          h('div', { className: 'pc-actions' },
            (item.status === 'unknown' || item.returnStatus === 'unknown') && h('button', { type: 'button', disabled: busy,
              onClick: () => void act(async () => {
                await contextRequest('delegation', undefined, { action: 'check', sourceId, id: item.id })
                await refresh()
              }) }, '重新核对'),
            h('button', { type: 'button', onClick: () => openSession(item.targetSessionId) }, '打开执行会话'),
            h('button', { type: 'button', onClick: () => openSession(item.sourceSessionId) }, '打开发起会话')))),
      )
    }

    const imStates = {
      sending: '受理中', queued: '已入队', running: '执行中', replying: '回信中',
      replied: '已回信', finished: '已结束', failed: '失败', unknown: '待核对', revoked: '路由已变化',
    }

    function ManagedImPanel({ agent, openSession }) {
      const [status, setStatus] = React.useState(null)
      const [pairing, setPairing] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [expanded, setExpanded] = React.useState(false)
      const read = signal => contextRequest('agent-im', signal, { action: 'detail', agentId: agent.id })

      React.useEffect(() => {
        if (!expanded) return
        const controller = new AbortController()
        let loading = false
        async function refresh() {
          if (loading) return
          loading = true
          try {
            const data = await read(controller.signal)
            if (!controller.signal.aborted) {
              setStatus(data)
              if (data.binding || !data.pendingUntil) setPairing(null)
            }
          } catch (failure) {
            if (!controller.signal.aborted) setError(failure.message)
          } finally {
            loading = false
          }
        }
        void refresh()
        const timer = setInterval(refresh, 2000)
        return () => { clearInterval(timer); controller.abort() }
      }, [agent.id, expanded])

      async function change(action) {
        if (busy) return
        setBusy(true)
        setError('')
        try {
          const result = await contextRequest('agent-im', undefined, { action, agentId: agent.id })
          setPairing(action === 'pair' ? result : null)
          setStatus(await read())
        } catch (failure) {
          setError(failure.message)
        } finally {
          setBusy(false)
        }
      }

      return h('details', { className: 'pc-session-row', onToggle: event => setExpanded(event.currentTarget.open) },
        h('summary', null, 'IM 私聊入口'),
        error && h('p', { role: 'alert' }, error),
        expanded && !status && !error && h('p', { role: 'status' }, '正在读取私聊绑定…'),
        status && !status.available && h('p', { className: 'pc-hint' }, status.enabled === false ? '已在 Agent Plus 设置中关闭 IM 私聊。' : '当前配置档案未启用可用的 IM 服务。'),
        status?.binding && h('div', { className: 'pc-agent-details' },
          h('p', { role: 'status' }, '已绑定 ', status.binding.bot),
          h('p', { className: 'pc-hint' }, status.binding.chat),
          h('button', { type: 'button', disabled: busy, onClick: () => void change('unbind') }, '解除私聊绑定')),
        status?.available && !status.binding && h('div', { className: 'pc-agent-details' },
          h('p', { className: 'pc-hint' }, '配对后，该私聊可以向此智能体提交文本任务，并在原私聊接收回复。'),
          h('button', { type: 'button', disabled: busy || !agent.enabled || agent.phase !== 'ready',
            onClick: () => void change('pair') }, status.pendingUntil ? '生成新配对码' : '生成配对码'),
          (pairing || status.pendingUntil) && h('button', { type: 'button', disabled: busy,
            onClick: () => void change('unbind') }, '取消配对')),
        pairing && h('div', { className: 'pc-agent-details' },
          h('p', null, '在准备绑定的机器人私聊中发送以下命令。配对码有效期为 10 分钟。'),
          h('code', null, pairing.command)),
        status?.items.length > 0 && h('h3', null, '最近私聊请求'),
        status?.items.map(item => h('div', { key: item.requestId, className: 'pc-session-row' },
          h('p', null, imStates[item.status], ' · ', new Date(item.receivedAt).toLocaleString()),
          item.error && h('p', { className: 'pc-hint' }, item.error),
          h('button', { type: 'button', onClick: () => openSession(item.sessionId) }, '打开执行会话'))))
    }

    function ManagedAgentsView({ openSession, openTask }) {
      const [catalog, setCatalog] = React.useState(null)
      const [selected, setSelected] = React.useState(null)
      const [form, setForm] = React.useState(null)
      const [pending, setPending] = React.useState(false)
      const [error, setError] = React.useState('')
      const [candidate, setCandidate] = React.useState('')
      const [task, setTask] = React.useState(null)
      const [notice, setNotice] = React.useState('')
      const requests = React.useRef(new Map())
      const initial = { name: '', role: '', workspaceId: '', agentPreset: personalChatPreset,
        enabled: true, provider: '', model: '', reasoningEffort: '' }

      const show = async (id, signal) => {
        const item = await contextRequest('agents', signal, { action: 'detail', id })
        setSelected(item)
        setCandidate('')
        setForm({ ...item, provider: item.model?.provider ?? '', model: item.model?.model ?? '',
          reasoningEffort: item.model?.reasoningEffort ?? '' })
      }

      async function load(signal) {
        setCatalog(await contextRequest('agents', signal))
      }

      React.useEffect(() => {
        const controller = new AbortController()
        load(controller.signal).catch(error => { if (!controller.signal.aborted) setError(error.message) })
        return () => controller.abort()
      }, [])

      async function act(task) {
        if (pending) return
        setPending(true)
        setError('')
        setNotice('')
        try {
          await task()
        } catch (error) {
          setError(error.message)
        } finally {
          setPending(false)
        }
      }

      async function save(event) {
        event.preventDefault()
        await act(async () => {
          const { name, role, provider, model, reasoningEffort } = form
          const choice = provider.trim() || model.trim() || reasoningEffort.trim()
            ? { provider: provider.trim(), model: model.trim(), ...(reasoningEffort.trim() && { reasoningEffort: reasoningEffort.trim() }) }
            : null
          const result = await contextRequest('agents', undefined, { name, role, model: choice, ...(selected
            ? { action: 'edit', id: selected.id, version: selected.version, enabled: form.enabled, ...(form.resetModel && !choice && { resetModel: true }) }
            : { action: 'create', workspaceId: form.workspaceId, agentPreset: form.agentPreset }) })
          await load()
          await show(result.id)
        })
      }

      function navigate(item, action = 'open', messageId, sessionId) {
        return act(async () => {
          const result = await contextRequest('agents', undefined, { action, id: item.id, ...(messageId && { messageId }), ...(sessionId && { sessionId }) })
          openSession(result.sessionId)
        })
      }

      function createConversation(action) {
        return act(async () => {
          const key = [selected.id, action, selected.sessionId].join('/')
          const requestId = requests.current.get(key) ?? crypto.randomUUID()
          requests.current.set(key, requestId)
          const result = await contextRequest('agents', undefined, { action, id: selected.id, requestId,
            ...(action === 'replaceFixed' && { expectedSessionId: selected.sessionId }) })
          requests.current.delete(key)
          openSession(result.sessionId)
        })
      }

      function saveTask(event) {
        event.preventDefault()
        return act(async () => {
          const seconds = Number(task.minutes) * 60
          const timing = task.kind === 'every' ? { kind: 'every', every_seconds: seconds } : { kind: 'after', after_seconds: seconds }
          await contextRequest('agents', undefined, { action: 'createTask', id: selected.id, sessionId: selected.sessionId,
            title: task.title, prompt: task.prompt, timing })
          setTask(null)
          setSelected(await contextRequest('agents', undefined, { action: 'detail', id: selected.id }))
          setNotice('任务已绑定到当前固定会话。')
        })
      }

      function moveTask(source, row) {
        return act(async () => {
          await contextRequest('agents', undefined, { action: 'moveTask', id: selected.id, taskId: row.id,
            from: source.sessionId, to: selected.sessionId, expectedUpdatedAt: row.updatedAt })
          setSelected(await contextRequest('agents', undefined, { action: 'detail', id: selected.id }))
          setNotice('任务已迁移到新的固定会话。')
        })
      }

      function sessionControls() {
        return h(React.Fragment, null,
          h('h3', null, '辅助会话'),
          h('div', { className: 'pc-actions' }, h('button', { type: 'button', disabled: pending || !selected.enabled,
            onClick: () => void createConversation('newAuxiliary') }, '新建辅助会话')),
          selected.candidates?.length > 0 && h('div', { className: 'pc-actions' },
            h('select', { 'aria-label': '选择已有会话', value: candidate, disabled: pending || !selected.enabled,
              onChange: event => setCandidate(event.target.value) },
            h('option', { value: '' }, '选择已有会话（仅空白会话可关联）'),
            ...selected.candidates.map(id => h('option', { key: id, value: id }, id))),
            h('button', { type: 'button', disabled: pending || !candidate || !selected.enabled,
              onClick: () => void navigate(selected, 'associateSession', undefined, candidate) }, '关联为辅助会话')),
          ...selected.auxiliarySessions.map(session => h('div', { key: session.sessionId, className: 'pc-session-row' },
            h('strong', null, session.title ?? session.sessionId),
            h('button', { type: 'button', disabled: pending || !selected.enabled || (session.phase === 'ready' && !session.exists),
              onClick: () => void navigate(selected, 'openAuxiliary', undefined, session.sessionId) },
            session.phase === 'ready' ? '打开辅助会话' : '继续创建会话'),
            ...session.drafts.map(item => h('div', { key: item.id }, h('p', null, item.text || '带附件的输入'),
              h('button', { type: 'button', disabled: pending || session.phase !== 'ready',
                onClick: () => void navigate(selected, 'resend', item.id, session.sessionId) }, '重发未发送输入'))),
            ...session.tasks.map(row => h('div', { key: row.id, className: 'pc-actions' }, h('span', null, row.title),
              h('button', { type: 'button', onClick: () => openTask(session.sessionId, row.id) }, '查看任务记录'),
              h('button', { type: 'button', disabled: pending || !selected.enabled || selected.phase !== 'ready',
                onClick: () => void moveTask(session, row) }, '迁移此任务到固定会话'))))),
          selected.phase === 'ready' && selected.enabled && h('details', { className: 'pc-session-row' },
            h('summary', null, '更换固定会话'),
            h('p', null, '旧会话会保留为辅助会话。现有任务仍指向旧会话，可在辅助会话下逐项迁移。'),
            selected.tasks.length > 0 && h('ul', null, ...selected.tasks.map(row => h('li', { key: row.id }, row.title))),
            h('button', { type: 'button', disabled: pending, onClick: () => void createConversation('replaceFixed') }, '创建新的固定会话')))
      }

      function taskEditor() {
        if (!selected.scheduleAvailable || !selected.enabled || selected.phase !== 'ready') return null
        if (!task) return h('button', { type: 'button', disabled: pending, onClick: () => {
          setTask({ title: '', prompt: '', kind: 'after', minutes: '5' })
        } }, '创建定时任务')
        function taskField(key, label, area, attributes = {}) {
          return h('label', { className: 'pc-agent-field' }, label, h(area ? 'textarea' : 'input', {
            ...attributes, required: true, value: task[key], onChange: event => setTask({ ...task, [key]: event.target.value }),
          }))
        }
        return h('form', { className: 'pc-agent-details', onSubmit: saveTask },
          taskField('title', '任务名称', false, { maxLength: 120 }),
          taskField('prompt', '任务内容', true, { rows: 3, maxLength: 12000 }),
          h('label', { className: 'pc-agent-field' }, '频率', h('select', { value: task.kind,
            onChange: event => setTask({ ...task, kind: event.target.value }) },
          h('option', { value: 'after' }, '仅一次'), h('option', { value: 'every' }, '按间隔重复'))),
          taskField('minutes', task.kind === 'every' ? '间隔（分钟）' : '多少分钟后运行', false, { type: 'number', min: 1, step: 1 }),
          h('p', { className: 'pc-hint' }, '结果将写入此智能体的固定会话。'),
          h('div', { className: 'pc-actions' },
            h('button', { type: 'submit', disabled: pending }, '保存定时任务'),
            h('button', { type: 'button', disabled: pending, onClick: () => setTask(null) }, '取消')))
      }

      function field(key, label, options = {}) {
        const { area, ...attributes } = options
        return h('label', { className: 'pc-agent-field' }, label,
          h(area ? 'textarea' : 'input', { ...attributes, value: form[key],
            onChange: event => setForm({ ...form, [key]: event.target.value }) }))
      }

      return h('div', { className: namespace },
        h('style', null, styles + `
          .pc-agent-layout { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; }
          .pc-agent-menu, .pc-agent-details { display: grid; align-content: start; gap: 12px; min-width: 0; }
          .pc-agent-field { display: grid; gap: 4px; }
          .pc-agent-field :is(input,select,textarea) { width: 100%; min-width: 0; padding: 6px 8px; font: inherit; color: inherit; background: var(--pc-surface); border: 1px solid var(--pc-border); border-radius: 6px; box-sizing: border-box; }
          .pc-agent-menu button { text-align: start; overflow-wrap: anywhere; }
          .pc-agent-details h3 { margin: 0; font-size: 14px; font-weight: 500; }
          @media (min-width: 740px) { .pc-agent-layout { grid-template-columns: minmax(140px, 1fr) minmax(0, 3fr); } }
        `),
        h('header', { className: 'pc-header' }, h('h2', null, '智能体')),
        notice && h('p', { role: 'status' }, notice),
        error && h('p', { role: 'alert', className: 'pc-notice' }, error,
          h('button', { type: 'button', disabled: pending, onClick: () => void act(async () => {
            await load()
            if (selected) await show(selected.id)
          }) }, '刷新')),
        !catalog ? (!error && h('p', { role: 'status' }, '正在读取智能体…')) : h('div', { className: 'pc-agent-layout' },
          h('div', { className: 'pc-agent-menu' },
            h('button', { type: 'button', disabled: pending, onClick: () => {
              setSelected(null)
              setTask(null)
              setForm({ ...initial, workspaceId: catalog.workspaces[0]?.id ?? '' })
            } }, '新建智能体'),
            ...catalog.items.map(item => h('button', { key: item.id, type: 'button', disabled: pending,
              'aria-pressed': selected?.id === item.id, onClick: () => void act(async () => { setTask(null); await show(item.id) }) },
            item.name + (item.enabled ? '' : '（已停用）')))),
          form && h('div', { className: 'pc-agent-details' },
            h('form', { className: 'pc-agent-details', onSubmit: save },
              field('name', '名称', { required: true, maxLength: 100 }),
              h('label', { className: 'pc-agent-field' }, '工作区',
                h('select', { value: form.workspaceId, required: true, disabled: Boolean(selected) || pending,
                  onChange: event => setForm({ ...form, workspaceId: event.target.value }) },
                h('option', { value: '' }, '选择工作区'),
                ...catalog.workspaces.map(workspace => h('option', { key: workspace.id, value: workspace.id }, workspace.title || workspace.path)))),
              h('label', { className: 'pc-agent-field' }, 'Preset',
                h('select', { value: form.agentPreset, disabled: Boolean(selected) || pending,
                  onChange: event => setForm({ ...form, agentPreset: event.target.value }) },
                ...catalog.presets.map(entry => h('option', { key: entry.id, value: entry.id }, entry.name)))),
              h('p', { className: 'pc-hint' }, '固定会话和辅助会话可以提议和检索此智能体的记忆。'),
              field('role', '角色说明', { area: true, rows: 3, maxLength: 4000 }),
              field('provider', '模型供应商 ID'), field('model', '模型 ID'), field('reasoningEffort', '推理等级'),
              selected?.currentModel && h('p', { className: 'pc-hint' }, '固定会话当前模型 · ',
                [selected.currentModel.provider, selected.currentModel.model, selected.currentModel.reasoningEffort].filter(Boolean).join(' / ')),
              selected && h('button', { type: 'button', disabled: pending,
                onClick: () => setForm({ ...form, provider: '', model: '', reasoningEffort: '', resetModel: true }) },
              form.resetModel && !form.provider && !form.model ? '保存后恢复默认模型' : '恢复默认模型'),
              h('p', { className: 'pc-hint' }, '清空模型设置并保存，可将固定会话切换到当前默认模型。已有辅助会话保留各自的选择。'),
              selected && h('label', null, h('input', { type: 'checkbox', checked: form.enabled,
                onChange: event => setForm({ ...form, enabled: event.target.checked }) }), '启用智能体'),
              h('div', { className: 'pc-actions' },
                h('button', { type: 'submit', disabled: pending }, '保存'),
                selected?.enabled && h('button', { type: 'button', disabled: pending, onClick: () => void navigate(selected) }, '打开固定会话'),
                selected?.phase === 'ready' && selected.enabled && h('button', { type: 'button', disabled: pending,
                  onClick: () => void act(async () => {
                    await contextRequest('agents', undefined, { action: 'refresh', id: selected.id })
                    await show(selected.id)
                  }) }, '下次请求应用角色与记忆'))),
            selected?.possiblyLost && h('p', { role: 'status' }, '有输入在上次中断时尚未保存。请检查会话后重新输入。'),
            ...selected?.drafts.map(item => h('div', { key: item.id, className: 'pc-session-row' },
              h('p', null, item.text || '带附件的输入'), h('button', { type: 'button', disabled: pending || selected.phase !== 'ready',
                onClick: () => void navigate(selected, 'resend', item.id) }, '重发未发送输入'))) ?? [],
            selected && sessionControls(),
            selected && h(DelegationPanel, { key: selected.id, agent: selected, agents: catalog.items, openSession }),
            selected && h(ManagedImPanel, { key: 'im-' + selected.id, agent: selected, openSession }),
            selected && h('h3', null, '关联任务'),
            selected && taskEditor(),
            ...selected?.tasks.map(task => h('div', { key: task.id, className: 'pc-session-row' },
              h('strong', null, task.title),
              task.lastDelivery && h('p', { className: 'pc-hint' }, '最近投递 · ', new Date(task.lastDelivery.deliveredAt).toLocaleString()),
              h('div', { className: 'pc-actions' },
                h('button', { type: 'button', onClick: () => openTask(selected.sessionId, task.id) }, '查看任务记录')),
              ...task.runs?.map(run => h('div', { key: run.messageId },
                run.targetSessionId && run.targetSessionId !== selected.sessionId &&
                  h('button', { type: 'button', onClick: () => openSession(run.targetSessionId) }, '打开本次运行的原会话'),
                run.execution?.detail && h('p', { className: 'pc-preview' }, run.execution.detail),
                ...run.links.map(link => h('p', { key: link }, h('a', { href: link, target: '_blank', rel: 'noreferrer' }, link))),
                run.publication?.status && h('p', { className: 'pc-hint' }, 'IM · ', run.publication.status))) ?? [])) ?? [])),
      )
    }

    function isPersonalChat(session) {
      return session?.projectionValues?.agentPreset === personalChatPreset
    }

    function apply(ctx) {
      const sessions = ctx.sessions.list

      const knownManaged = new Set()
      let reconcileManaged
      function enterManaged(sessionId) {
        knownManaged.add(sessionId)
        ctx.uiWorkspace.openSession(sessionId)
        reconcileManaged?.()
      }

      function PersonalChatView({ sessionId, useSession, useSessions }) {
        const visible = useSessions((state) => knownManaged.has(sessionId) || isPersonalChat(state.byId[sessionId]))
        return visible ? h(PersonalContextView, { key: sessionId, sessionId, useSession }) : null
      }

      const unregisterSettings = [
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'dsh-plugin-agent-plus', order: 26, label: 'Agent Plus',
        }, AgentPlusSettings)),
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon', id: 'dsh-plugin-agent-plus',
        }, ({ size = 18 }) => h('svg', { width: size, height: size, viewBox: '0 0 24 24',
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', 'aria-hidden': true },
        h('path', { d: 'M3 7h4m5 0h9M3 17h9m5 0h4' }),
        h('circle', { cx: 9.5, cy: 7, r: 2.5 }), h('circle', { cx: 14.5, cy: 17, r: 2.5 })))),
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config', key: 'dsh-plugin-agent-plus',
        }, AgentPlusSettings)),
      ]
      const unregisterPanels = ctx.uiWorkspace ? [
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: 'dsh-personal-context-agents',
        }, () => h(ManagedAgentsView, {
          openSession: enterManaged,
          openTask: (sessionId, id) => {
            enterManaged(sessionId)
            ctx.sidebarRight?.openTab('scheduleTask', { params: { sessionId, id } })
          },
        }))),
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'dsh-personal-context-agents', order: 11, label: '智能体',
        }, ({ size }) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
          stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true },
        h('circle', { cx: 12, cy: 8, r: 3.5 }), h('path', { d: 'M5 20v-2a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v2' })))),
      ] : []
      const unregisterConversation = ctx.slots.inject('conversation.view', () => {
        // The main header projects a shared ledger, so publish this entry
        // only while the Session that owns the main chat uses the preset.
        let unregister
        let activeId
        let observation
        function reconcile() {
          const [sessionId, active] = Object.entries(sessions.getSnapshot().byId)
            .find(([, session]) => (session.retainedBy.mainView ?? 0) > 0) ?? []
          if (sessionId !== activeId) {
            observation?.abort()
            activeId = sessionId
            if (ctx.uiWorkspace && sessionId && !isPersonalChat(active) && !knownManaged.has(sessionId)) {
              const controller = new AbortController()
              observation = controller
              readSessionContext(sessionId, controller.signal).then(result => {
                if (!controller.signal.aborted && result.agent) {
                  knownManaged.add(sessionId)
                  reconcile()
                }
              }).catch(() => {})
            }
          }
          if (knownManaged.has(sessionId) || isPersonalChat(active)) {
            unregister ??= ctx.slots.register({
              name: 'conversation.view', id: namespace, order: 10.5, label: '个人上下文',
            }, PersonalChatView)
          } else if (unregister) {
            const remove = unregister
            unregister = undefined
            remove()
          }
        }
        reconcileManaged = reconcile
        reconcile()
        const unsubscribe = sessions.subscribe(reconcile)
        return () => {
          reconcileManaged = undefined
          observation?.abort()
          unsubscribe()
          unregister?.()
        }
      })
      return () => {
        unregisterConversation()
        for (const unregister of unregisterSettings) unregister()
        for (const unregister of unregisterPanels) unregister()
      }
    }

    return { inject: ['slots', 'sessions', 'uiWorkspace', 'sidebarRight'], apply }
  },
})
