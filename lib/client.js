window.__ModuleLoader__.load({
  id: 'dsh-personal-context',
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
        return () => {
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

      function approvalItem({ id, source, request, before, origin, workspace }) {
        const hasTargetDraft = Object.hasOwn(draft, request.target)
        return h('li', { key: id, className: 'pc-proposal' },
          h('strong', null, approvalActions[request.action] + ' · ' + approvalTargets[request.target]),
          h('p', { className: 'pc-hint' }, source === 'review' ? '来自后台复盘' : '来自聊天'),
          origin && h('p', { className: 'pc-hint' }, '来源会话 ',
            h('code', null, origin.sessionId),
            origin.messageId && h(React.Fragment, null, ' · 消息 ', h('code', null, origin.messageId))),
          origin?.excerpt && h('div', null,
            h('p', { className: 'pc-hint' }, '用户原话'),
            h('p', { className: 'pc-preview' }, origin.excerpt)),
          request.target === 'memory' && h('p', { className: 'pc-hint' }, workspace ? '工作区 · ' + workspace : '作用范围 · 当前配置档案'),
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
          h('strong', null, '当前会话'),
          h('p', { className: 'pc-hint', role: 'status' }, sessionHint),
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

    function isPersonalChat(session) {
      return session?.projectionValues?.agentPreset === personalChatPreset
    }

    function apply(ctx) {
      const sessions = ctx.sessions.list

      function PersonalChatView({ sessionId, useSession, useSessions }) {
        const visible = useSessions((state) => isPersonalChat(state.byId[sessionId]))
        return visible ? h(PersonalContextView, { key: sessionId, sessionId, useSession }) : null
      }

      return ctx.slots.inject('conversation.view', () => {
        // The main header projects a shared ledger, so publish this entry
        // only while the Session that owns the main chat uses the preset.
        let unregister
        function reconcile() {
          const active = Object.values(sessions.getSnapshot().byId)
            .find((session) => (session.retainedBy.mainView ?? 0) > 0)
          if (isPersonalChat(active)) {
            unregister ??= ctx.slots.register({
              name: 'conversation.view', id: namespace, order: 10.5, label: '个人上下文',
            }, PersonalChatView)
          } else if (unregister) {
            const remove = unregister
            unregister = undefined
            remove()
          }
        }
        reconcile()
        const unsubscribe = sessions.subscribe(reconcile)
        return () => {
          unsubscribe()
          unregister?.()
        }
      })
    }

    return { inject: ['slots', 'sessions'], apply }
  },
})
