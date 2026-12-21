window.__ModuleLoader__.load({
  id: 'dsh-plugin-agent-plus',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const namespace = 'dsh-personal-context'
    const personalChatPreset = 'dsh-personal-chat'
    const cliBackends = [
      { id: 'agent-plus-codex', name: 'Codex App Server', slug: 'codex', label: 'Codex', account: 'ChatGPT' },
      { id: 'agent-plus-claude', name: 'Claude Code', slug: 'claude', label: 'Claude', account: 'Claude Code' },
      { id: 'agent-plus-antigravity', name: 'Antigravity', slug: 'antigravity', label: 'Antigravity', account: 'Antigravity CLI (agy)' },
    ]
    const cliBackend = id => cliBackends.find(backend => backend.id === id)
    const injectionLabels = {
      on: '使用下方只读快照，设置变更不会自动同步。',
      empty: '当前快照为空。',
      off: '当前快照未加载个人上下文。',
    }
    const agentInjectionLabels = {
      on: '已加载该智能体的角色说明、用户偏好和常驻记忆快照。',
      empty: '该智能体的上下文快照内容为空。',
      off: '此会话尚未加载该智能体的个人上下文。',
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
      ['memory', 'Memory', '需要助手长期记住的事实和约定。', '例如：记录共同确认过的约定。'],
      ['soul', 'Soul', '助手的性格、语气和互动方式。', '例如：自然直接，闲聊时少说教。'],
      ['user', 'User', '你的背景、偏好和习惯。', '例如：偏好中文，技术问题先给结论。'],
    ]

    const menuStyles = `
          :is(.ap-settings,.dsh-personal-context,.ap-delivery) .ap-settings-menu { min-width:0;max-width:100%;justify-self:end; }
          :is(.ap-settings,.dsh-personal-context,.ap-delivery) button.ap-menu-trigger { display:inline-flex;align-items:center;justify-content:space-between;gap:12px;
            font:inherit;box-sizing:border-box;min-width:0;max-width:100%;cursor:pointer;
            height:36px;width:100%;margin:0;padding:0 14px;border:0;border-radius:var(--dsw-radius-md,8px);
            background:var(--dsw-alias-bg-module-platform,Canvas);color:var(--dsw-alias-label-primary,CanvasText);font-size:14px;line-height:22px; }
          :is(.ap-settings,.dsh-personal-context,.ap-delivery) .ap-menu-trigger > span { min-width:0;white-space:nowrap;text-overflow:ellipsis;overflow:hidden; }
          :is(.ap-settings,.dsh-personal-context,.ap-delivery) .ap-menu-trigger > svg { flex:none; }
          :is(.ap-settings,.dsh-personal-context,.ap-delivery) button.ap-menu-trigger:is(:hover,[aria-expanded=true]):enabled { background:var(--dsw-alias-interactive-bg-hover,ButtonFace); }
          :is(.ap-settings,.dsh-personal-context,.ap-delivery) .ap-menu-trigger:disabled { opacity:.45;cursor:default; }
    `

    const styles = `
      ${menuStyles}
      .dsh-personal-context {
        --pc-text: var(--dsw-alias-label-primary, CanvasText);
        --pc-muted: var(--dsw-alias-label-secondary, GrayText);
        --pc-accent: var(--dsw-alias-brand-primary, Highlight);
        --pc-border: var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 15%, transparent));
        box-sizing:border-box; width:100%; max-width:840px; margin-inline:auto;
        padding:clamp(16px,4%,30px);
        padding-block-end:calc(var(--dsh-composer-height,152px) * .5 + 32px);
        display:grid; grid-template-columns:minmax(0,1fr); align-content:start; gap:20px;
        color:var(--pc-text); font-size:14px; line-height:22px; overflow-wrap:anywhere;
      }
      .dsh-personal-context :is(h2,h3,p,pre) { margin:0; }
      .dsh-personal-context h2 { font-size:18px; line-height:28px; font-weight:500; }
      .dsh-personal-context h3 { font-size:13px; line-height:22px; font-weight:500; }
      .dsh-personal-context strong { font-size:14px; font-weight:500; }
      .dsh-personal-context .pc-hint { color:var(--pc-muted); font-size:13px; line-height:20px; }
      .dsh-personal-context .pc-card {
        min-width:0; padding:0 16px; border:.5px solid var(--dsw-alias-settings-card-stroke,var(--pc-border));
        border-radius:var(--dsw-radius-xl,14px); background:var(--dsw-alias-settings-card-fill,transparent);
      }
      .dsh-personal-context .pc-card > * { min-width:0; padding:13px 0; }
      .dsh-personal-context .pc-card > * + * { border-top:.5px solid var(--pc-border); }
      .dsh-personal-context .pc-info { display:grid; gap:4px; justify-items:start; }
      .dsh-personal-context .pc-header { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px 16px; }
      .dsh-personal-context .pc-tool-mode { flex:1 1 240px; min-width:0; }
      .dsh-personal-context .pc-tool-mode .pc-hint { margin-top:4px; }
      .dsh-personal-context select { height:36px; max-width:100%; padding:0 10px; color:inherit; font:inherit;
        background:var(--dsw-alias-bg-module-platform,Canvas); border:.5px solid var(--pc-border); border-radius:var(--dsw-radius-md,8px); }
      .dsh-personal-context .pc-approvals summary { cursor:pointer; }
      .dsh-personal-context .pc-approvals .pc-disclosure-row { flex:1 1 auto; }
      .dsh-personal-context .pc-disclosure-title { color:var(--pc-text); font-size:14px; font-weight:500; }
      .dsh-personal-context .pc-count { margin-inline-start:auto; padding-inline-start:8px; color:var(--pc-muted); font-size:13px; }
      .dsh-personal-context .pc-count[data-pending] { color:var(--dsw-alias-state-business-primary,var(--pc-accent)); }
      .dsh-personal-context .pc-approval-body { display:grid; grid-template-columns:minmax(0,1fr); gap:8px; margin-top:10px; }
      .dsh-personal-context .pc-proposals { list-style:none; margin:0; padding:0; }
      .dsh-personal-context .pc-proposal { display:grid; grid-template-columns:minmax(0,1fr); gap:8px; padding:14px 0; border-top:.5px solid var(--pc-border); }
      .dsh-personal-context .pc-proposal:last-child { padding-bottom:0; }
      .dsh-personal-context .pc-preview { padding:10px 12px; border-radius:var(--dsw-radius-sm,8px);
        background:var(--dsw-alias-bg-module-platform,Canvas); white-space:pre-wrap; overflow-wrap:anywhere; }
      .dsh-personal-context .pc-actions { display:flex; flex-wrap:wrap; gap:8px; justify-content:flex-end; }
      .dsh-personal-context .pc-skill-body summary { color:var(--pc-muted); font-size:13px; }
      .dsh-personal-context .pc-skill-body .pc-preview { margin-top:6px; max-height:320px; overflow-y:auto; font-size:13px; }
      .dsh-personal-context .pc-snapshot { display:grid; grid-template-columns:minmax(0,1fr); gap:10px; }
      .dsh-personal-context .pc-snapshot pre { margin-top:4px; white-space:pre-wrap; overflow-wrap:anywhere;
        font:inherit; font-size:var(--dsh-content-font-size,14px); line-height:1.65; max-height:none; overflow:visible; }
      .dsh-personal-context .pc-fallback { font:inherit; font-size:13px; cursor:pointer; color:inherit; padding:3px 12px;
        background:transparent; border:.5px solid var(--pc-border); border-radius:var(--dsw-radius-sm,8px); }
      .dsh-personal-context .pc-fallback:disabled { opacity:.4; cursor:default; }
    `

    async function readSessionContext(sessionId, signal) {
      const query = new URLSearchParams({ id: sessionId })
      const response = await fetch('api/dsh-personal-context/session?' + query, { signal })
      const result = await response.json()
      if (response.status === 404) return { mode: 'waiting' }
      if (!response.ok) throw new Error(result.error)
      return result
    }

    const agentChanges = new Set()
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
      if (!response.ok) throw Object.assign(new Error(result.error), { current: result.current, boardMissing: result.boardMissing })
      if (path === 'agents' && change && ['create', 'copy', 'restore', 'archive', 'delete', 'edit', 'open', 'newAuxiliary', 'replaceFixed', 'associateSession'].includes(change.action)) {
        for (const refresh of agentChanges) refresh()
      }
      return result
    }

    const contextFiles = (signal, change) => contextRequest('files', signal, change)

    function useHostControls() {
      return React.useMemo(() => {
        try { return require('@deepseek-ai/dsh-client-ui-primitives/client') ?? {} }
        catch { return {} } // Older hosts may not expose the shared settings controls.
      }, [])
    }

    function SettingsMenu({ describedBy, label, value, items, disabled, onChange, full = false, fieldClass = '', error }) {
      const [open, setOpen] = React.useState(false)
      const close = React.useCallback(() => setOpen(false), [])
      const { Menu, IconChevronDownOutlineRegular } = useHostControls()
      const current = items.find(item => item.id === value)?.label ?? value
      function choose(id) {
        close()
        if (!disabled && id !== value) onChange(id)
      }
      const control = Menu && IconChevronDownOutlineRegular
        ? h(Menu, {
          className: 'ap-settings-menu', portal: true, align: 'end', open: open && !disabled, onClose: close,
          items: full ? items.map(item => ({ id: item.id, label: h('span', { title: item.label }, item.label) })) : items,
          selectedId: value, onSelect: choose, minWidthFromAnchor: full,
          anchor: h('button', { type: 'button', className: 'ap-menu-trigger', disabled, title: current,
            'aria-describedby': describedBy, 'aria-label': label + '，' + current, 'aria-haspopup': 'menu', 'aria-expanded': open && !disabled,
            onClick: () => setOpen(!open) },
          h('span', null, current), h(IconChevronDownOutlineRegular)),
        })
        : h('select', { 'aria-describedby': describedBy, 'aria-label': label, title: current, value, disabled, onChange: e => choose(e.target.value) },
          items.map(item => h('option', { key: item.id, value: item.id }, item.label)))
      return full ? control : h('div', { className: 'ap-menu-field ' + fieldClass },
        h('span', null, label, error && h('span', { role: 'alert' }, error)), control)
    }

    function DeliveryHistory({ history, renderRow }) {
      const week = 7 * 86400000
      const [, refresh] = React.useReducer(n => n + 1, 0)
      const cutoff = Date.now() - week
      const rows = history.filter(row => row.at > cutoff)
      const oldest = rows.reduce((at, row) => Math.min(at, row.at), Infinity)
      React.useEffect(() => {
        if (!Number.isFinite(oldest)) return
        const timer = window.setTimeout(refresh, Math.max(1, oldest + week - Date.now()))
        return () => window.clearTimeout(timer)
      }, [oldest])
      return h('div', { className: 'delivery-history' },
        h(HostDisclosure, { title: '最近投递 · 近 7 天（' + rows.length + '）' },
          rows.length ? h('ul', { className: 'delivery-log' }, ...rows.map(renderRow))
            : h('p', null, '近 7 天暂无投递记录。')))
    }

    // DSH 0.3 exposes a shell overlay but no task-detail slot. Follow the
    // native row's ARIA relationship, never its title or position in the list.
    const selectedTask = '[aria-expanded="true"][aria-controls][aria-describedby*="-metadata-"]'
    function deliveryTarget(previous) {
      const row = document.querySelector(selectedTask)
      // Filtering the list can hide the selected row. DSH keys each detail
      // subtree by task ID, so retain a binding only for that same live pane.
      if (!row) return previous?.detail.isConnected && previous.detail.contains(previous.tabs) ? previous : undefined
      const id = row.getAttribute('aria-controls')
      const detail = document.getElementById(id)
      const prefix = id + '-metadata-'
      const taskId = row.getAttribute('aria-describedby').split(/\s+/).find(s => s.startsWith(prefix))?.slice(prefix.length)
      const rule = document.getElementById(id + '-rule-tab')
      const records = document.getElementById(id + '-records-tab')
      const tabs = rule?.closest('[role=tablist]')
      if (!taskId || !detail?.matches('aside') || !tabs || !detail.contains(tabs) || !tabs.contains(records)) return
      const panel = detail.querySelector(':scope > [role=tabpanel]:not(.ap-delivery)')
      if (panel) return { taskId, detail, tabs, rule, records, panel }
    }

    function TaskDeliveryOverlay() {
      const [target, setTarget] = React.useState()
      const drafts = React.useRef(new Map())
      React.useLayoutEffect(() => {
        let previous
        function sync() {
          const next = deliveryTarget(previous)
          if (next === previous || (previous && next && Object.keys(next).every(k => next[k] === previous[k]))) return
          previous = next
          setTarget(next)
        }
        // Keep streaming chat updates out of the task lookup.
        const relevant = selectedTask + ',aside[id],button[id$="-rule-tab"]'
        const observer = new window.MutationObserver(changes => {
          if (previous && !previous.tabs.isConnected) return sync()
          for (const change of changes) {
            if (change.type === 'attributes' && change.target.matches(selectedTask)) return sync()
            for (const node of change.addedNodes) {
              if (node.nodeType === 1 && (node.matches(relevant) || node.querySelector(relevant))) return sync()
            }
          }
        })
        observer.observe(document.body, { childList: true, subtree: true, attributes: true,
          attributeFilter: ['aria-expanded', 'aria-controls', 'aria-describedby'] })
        sync()
        return () => observer.disconnect()
      }, [])
      // Hide the saved prompt only in native run history. The scheduler still
      // needs record.prompt for delivery attribution, including after a restart.
      return h(React.Fragment, null,
        h('style', null, `
          .ap-run-result { color:var(--dsw-alias-label-secondary); font-size:13px; line-height:21px; overflow-wrap:anywhere; }
          .ap-run-result p { margin:0; white-space:pre-wrap; user-select:text; }
          .ap-run-result button { margin-top:4px; }
          aside > [role="tabpanel"][id$="-records-panel"] [class$="_deliveryBody"] > p[class$="_savedPrompt"],
          aside > [role="tabpanel"][id$="-records-panel"] [class$="_deliveryBody"] > button[class$="_savedPromptToggle"] {
            display: none;
          }
        `),
        target && h(TaskDeliveryTab, { ...target, key: target.taskId, drafts: drafts.current }))
    }

    function ExecutionResult({ result, refresh }) {
      const [expanded, setExpanded] = React.useState(false)
      const labels = { queued: '排队中', running: '执行中', failed: '执行失败', interrupted: '执行已中断', canceled: '已取消',
        ambiguous: '无法单独确认本次结果，请查看关联会话。', unavailable: '暂无可用结果' }
      const text = result?.status === 'completed' && result.reply
      const preview = text && Array.from(text.split('\n', 4).slice(0, 3).join('\n')).slice(0, 160).join('').trimEnd()
      const long = text && preview !== text
      return h('div', { className: 'ap-run-result', 'aria-label': '执行结果' },
        text ? h(React.Fragment, null,
          h('p', null, expanded || !long ? text : preview + '…'),
          long && h(HostButton, { variant: 'ghost', 'aria-expanded': expanded, onClick: () => setExpanded(!expanded) },
            expanded ? '收起结果' : '展开结果'))
          : h(React.Fragment, null, result ? labels[result.status] ?? labels.unavailable : '正在读取结果…',
            result?.status === 'unavailable' && h(HostButton, { variant: 'ghost', onClick: refresh }, '重新读取')))
    }

    function TaskRunResults({ detail, taskId }) {
      const { createPortal } = require('react-dom')
      const [rows, setRows] = React.useState([])
      const [results, setResults] = React.useState(new Map())
      const [revision, refresh] = React.useReducer(n => n + 1, 0)
      React.useLayoutEffect(() => {
        let previous = []
        function sync() {
          const panel = detail.querySelector(':scope > [role=tabpanel][id$="-records-panel"]')
          const rows = Array.from(panel?.querySelectorAll('[class$="_deliveryBody"]') ?? [], body => ({
            body, time: body.querySelector('time[datetime]')?.dateTime,
          })).filter(row => row.time)
          if (previous.length === rows.length && rows.every((r, i) => r.body === previous[i].body && r.time === previous[i].time)) return
          previous = rows
          setRows(rows)
          if (!rows.length) setResults(new Map())
        }
        const observer = new window.MutationObserver(sync)
        observer.observe(detail, { childList: true, subtree: true, attributes: true, attributeFilter: ['id', 'datetime'] })
        sync()
        return () => observer.disconnect()
      }, [detail])
      React.useEffect(() => {
        if (!rows.length) return
        const controller = new AbortController()
        const { signal } = controller
        let timer
        async function load(times) {
          const values = new Map()
          for (let i = 0; i < times.length; i += 100) {
            const batch = times.slice(i, i + 100)
            for (const time of batch) values.set(time, { status: 'unavailable' })
            try {
              const data = await contextRequest('delivery', signal, { action: 'results', id: taskId, times: batch })
              for (const item of data.results) values.set(item.scheduledAt, item)
            } catch { /* Leave the unavailable state and offer a retry. */ }
            if (signal.aborted) return
          }
          setResults(previous => new Map([...previous, ...values]))
          const pending = times.filter(time => ['queued', 'running'].includes(values.get(time)?.status))
          if (pending.length) timer = setTimeout(() => load(pending), 10000)
        }
        void load([...new Set(rows.map(row => row.time))])
        return () => { controller.abort(); clearTimeout(timer) }
      }, [taskId, rows, revision])
      return rows.map(({ body, time }, index) => createPortal(
        h(ExecutionResult, { result: results.get(time), refresh }), body, time + '-' + index))
    }

    function TaskDeliveryTab({ taskId, detail, tabs, rule, records, panel, drafts }) {
      const { createPortal } = require('react-dom')
      const [active, setActive] = React.useState(false)
      const button = React.useRef(null)
      const id = detail.id + '-delivery'
      React.useLayoutEffect(() => {
        const buttons = [rule, records, button.current]
        function onClick(e) {
          if (rule.contains(e.target) || records.contains(e.target)) setActive(false)
        }
        function onKey(e) {
          if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
          const i = buttons.indexOf(e.target)
          if (i < 0) return
          const next = { Home: 0, End: 2, ArrowRight: (i + 1) % 3, ArrowLeft: (i + 2) % 3 }[e.key]
          if (!Number.isInteger(next)) return
          e.preventDefault()
          e.stopPropagation()
          buttons[next].click()
          buttons[next].focus()
        }
        tabs.addEventListener('click', onClick, true)
        tabs.addEventListener('keydown', onKey, true)
        return () => {
          tabs.removeEventListener('click', onClick, true)
          tabs.removeEventListener('keydown', onKey, true)
        }
      }, [tabs, rule, records])
      React.useLayoutEffect(() => {
        if (!active) return
        const current = rule.getAttribute('aria-selected') === 'true' ? rule : records
        current.setAttribute('aria-selected', 'false')
        current.tabIndex = -1
        detail.classList.add('ap-show-delivery')
        return () => {
          detail.classList.remove('ap-show-delivery')
          if (![rule, records].some(el => el.getAttribute('aria-selected') === 'true')) {
            current.setAttribute('aria-selected', 'true')
            current.tabIndex = 0
          }
        }
      }, [active, detail, rule, records])
      return h(React.Fragment, null,
        h(TaskRunResults, { detail, taskId }),
        createPortal(h('button', { type: 'button', role: 'tab', id: id + '-tab', ref: button,
          className: rule.className, 'aria-controls': id + '-panel', 'aria-selected': active,
          tabIndex: active ? 0 : -1, onClick: () => setActive(true) }, '消息投递'), tabs),
        active && createPortal(h(DeliverySettings, { id: taskId, drafts, panelId: id,
          panelClass: panel.classList[0] ?? '' }), detail))
    }

    function DeliverySettings({ id, drafts, panelId, panelClass }) {
      const { Input, Switch, Modal, Tag } = useHostControls()
      const [dialog, setDialog] = React.useState(null)
      const deliveryHintId = React.useId()
      const [data, setData] = React.useState(null)
      const [rule, setRule] = React.useState(null)
      const [notice, setNotice] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const task = data?.tasks.find(t => t.id === id)
      const currentId = task?.target.kind === 'session' ? task.target.sessionId : null
      const statuses = { analysis_failed: '模型分析失败，未发送', failed: '失败', skipped: '已跳过', sent: '已发送', expired: '已超时，未发送', unknown: '请核对目标，勿重复发送' }
      React.useEffect(() => {
        const controller = new AbortController()
        void submit('list', {}, controller.signal)
        return () => controller.abort()
      }, [])
      async function submit(action, extra = {}, signal) {
        if (busy) return
        setBusy(true)
        setNotice('')
        try {
          const value = await contextRequest('delivery', signal, action === 'list' ? { action } :
            { action, id, version: task.version, ...extra })
          if (signal?.aborted) return
          setData(value)
          const row = value.tasks.find(t => t.id === id)
          const draft = drafts.get(id)
          if (!row || action !== 'list' || draft?.version !== row.version) drafts.delete(id)
          setRule(drafts.get(id)?.rule ?? row?.rule ?? null)
          setNotice(!row ? '此任务已不存在或暂不支持投递。' : value.outcome ? statuses[value.outcome] : action === 'list' ? '' : '已保存。')
        } catch (error) { if (!signal?.aborted) setNotice(error.message) }
        finally { if (!signal?.aborted) setBusy(false) }
      }
      const dirty = task && JSON.stringify(rule) !== JSON.stringify(task.rule)
      const destination = rule?.channel === 'im' ? rule.destination : rule?.channel === 'notification' ? '本机通知' : '本地文件'
      const location = currentId ? data.sessions.find(s => s.sessionId === currentId)?.label ?? currentId
        : task?.target.kind === 'new' ? '每次新建会话' : '新建并复用会话'
      function confirmAction(title, description, label, run) {
        if (Modal) setDialog({ title, description, label, run })
        else if (window.confirm(description)) run()
      }
      function discardOr(run) {
        if (!dirty) return run()
        confirmAction('放弃修改？', '当前任务的投递设置尚未保存。继续将放弃这些修改。', '放弃修改', run)
      }
      const button = (label, onClick, disabled = false, variant = 'outline') =>
        h(HostButton, { variant, onClick, disabled: busy || disabled }, label)
      function editRule(next) {
        setNotice('')
        if (JSON.stringify(next) === JSON.stringify(task.rule)) drafts.delete(id)
        else drafts.set(id, { version: task.version, rule: next })
        setRule(next)
      }
      const option = (id, label) => ({ id, label })
      const tones = { sent: 'success', failed: 'danger', analysis_failed: 'danger', expired: 'warning', unknown: 'warning' }
      const hint = rule?.channel === 'file' ? '保存位置 · ' + data.folder
        : rule?.channel === 'im' && !data.im ? '尚未加载 IM 服务，可以先保存目标。' : ''
      return h('section', { className: panelClass + ' ap-delivery', role: 'tabpanel', tabIndex: 0,
        id: panelId + '-panel', 'aria-labelledby': panelId + '-tab' },
        h('style', null, `
          ${menuStyles}
          .ap-show-delivery > :is([role=tabpanel]:not(.ap-delivery),footer) { display:none !important; }
          .ap-delivery { --line:var(--dsw-alias-border-l3); --muted:var(--dsw-alias-label-secondary);
            min-width:0; font-size:14px; line-height:22px; overflow-wrap:anywhere; }
          .ap-delivery .route { container-type:inline-size; min-width:0; }
          .ap-delivery p { margin:0; color:var(--muted); font-size:13px; }
          .ap-delivery .delivery-task strong { font-size:16px; font-weight:600; }
          .ap-delivery .route > div:first-child { padding-top:0; }
          .ap-delivery .route > div { display:grid; grid-template-columns:minmax(0,1fr); gap:12px; padding:14px 0; }
          .ap-delivery .route > div + div { border-top:.5px solid var(--line); }
          .ap-delivery .delivery-field { display:grid; grid-template-columns:6em minmax(0,1fr); align-items:center; gap:12px; }
          .ap-delivery .route > .delivery-task { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:8px; }
          .ap-delivery :is(.ap-settings-menu,.delivery-input,select) { width:100%; box-sizing:border-box; min-width:0; }
          .ap-delivery :is(select,input.delivery-input,.pc-fallback) { font:inherit; color:inherit; padding:4px 10px;
            background:transparent; border:.5px solid var(--line); border-radius:var(--dsw-radius-sm,8px); }
          .ap-delivery .pc-fallback:disabled { opacity:.45; }
          .ap-delivery .delivery-field p { grid-column:2; margin: -6px 0 0; line-height:20px; }
          .ap-delivery .delivery-line { display:flex; gap:8px; align-items:center; justify-content:space-between; }
          .ap-delivery .delivery-line p { margin:0; line-height:20px; }
          .ap-delivery .delivery-footer { flex-wrap:wrap; }
          .ap-delivery .delivery-actions { display:flex; flex-wrap:wrap; gap:8px; margin-left:auto; }
          .ap-delivery .delivery-history .pc-disclosure-title { color:var(--dsw-alias-label-primary,CanvasText); font-size:14px; font-weight:500; }
          .ap-delivery .delivery-history summary { cursor:pointer; }
          .ap-delivery .delivery-log { margin:12px 0 0; padding:0; display:grid; gap:8px; }
          .ap-delivery .delivery-log li { display:flex; align-items:center; flex-wrap:wrap; gap:6px 10px; }
          @container (min-width:421px) {
            .ap-delivery .delivery-log:has(button) { grid-template-columns:minmax(0,1fr) auto auto; }
            .ap-delivery .delivery-log:has(button) li { display:grid; grid-column:1/-1; grid-template-columns:subgrid; justify-items:end; }
          }
          .ap-delivery time { margin-right:auto; color:var(--muted); font-size:13px; font-variant-numeric:tabular-nums; }
          @container (max-width:420px) {
            .ap-delivery .delivery-field { grid-template-columns:minmax(0,1fr); gap:6px; }
            .ap-delivery .delivery-field p { grid-column:1; margin:0; }
          }
        `),
        h('div', { className: 'ap-group route' },
          h('div', { className: 'delivery-task' },
            h('div', null, task && h('strong', null, task.title),
              task && h('p', null, '当前执行位置 · ', location)),
            button('刷新', () => discardOr(() => { drafts.delete(id); submit('list') }), false, 'ghost')),
          task && h('div', null,
            h(SettingsMenu, { label: '结果投递', fieldClass: 'delivery-field', value: rule.channel, disabled: busy,
              items: [option('session', '仅 DSH 对话'), option('im', 'Lark / 其他 IM'), option('file', '本地文本文件'),
                ...(data.mac ? [option('notification', '系统通知')] : [])],
              onChange: channel => editRule({ channel, enabled: channel !== 'session', condition: 'success' }) }),
            rule.channel !== 'session' && h(React.Fragment, null,
              rule.channel === 'im' && h('div', { className: 'delivery-field' }, h('label', { htmlFor: deliveryHintId + '-target' }, 'IM 目标'),
                h(Input || 'input', { id: deliveryHintId + '-target', className: 'delivery-input', disabled: busy, value: rule.destination ?? '',
                  placeholder: '机器人 ID|聊天 ID', onChange: e => editRule({ ...rule, destination: e.target.value }) }),
                hint && h('p', null, hint)),
              rule.channel === 'file' && h('div', { className: 'delivery-field' }, h('p', null, hint)),
              h(SettingsMenu, { label: '投递条件', fieldClass: 'delivery-field', value: rule.condition, disabled: busy,
                items: [option('success', '仅成功'), option('failure', '仅失败'), option('always', '每次完成'),
                  option('changed', '成功且内容变化'), option('important', '默认模型判断为重要')],
                onChange: condition => editRule({ ...rule, condition }) }),
              rule.condition === 'important' && h('div', { className: 'delivery-field' },
                h('p', null, '成功后会将回复发送给默认模型判断重要性，可能产生费用。')),
              h('div', { className: 'delivery-line' },
                h('div', null, '启用消息投递', h('p', { id: deliveryHintId }, '仅对保存后的新运行生效。关闭后任务照常执行，结果仅保留在 DSH 对话中。')),
                Switch ? h(Switch, { label: '启用消息投递', describedBy: deliveryHintId, checked: rule.enabled,
                  disabled: busy, onChange: enabled => editRule({ ...rule, enabled }) })
                  : h('input', { type: 'checkbox', role: 'switch', checked: rule.enabled, disabled: busy,
                    'aria-label': '启用消息投递', 'aria-describedby': deliveryHintId,
                    onChange: e => editRule({ ...rule, enabled: e.target.checked }) })))),
          (task || busy || notice) && h('div', null,
            h('div', { className: 'delivery-line delivery-footer' },
              h('p', { role: 'status' }, busy ? '处理中…' : notice || (dirty ? '有未保存的修改' : '')),
              task && h('div', { className: 'delivery-actions' },
                task.rule.enabled && button('测试投递', () => confirmAction('测试投递', '向 ' + destination + ' 发送测试内容？', '发送测试', () => submit('test')), dirty),
                button('保存投递', () => submit('save', { route: rule }), !dirty, 'primary')))),
          task && h(DeliveryHistory, { key: id, history: task.history,
            renderRow: row => h('li', { key: row.op },
              h('time', null, new Date(row.at).toLocaleString()),
              Tag ? h(Tag, { tone: tones[row.status] ?? 'neutral' }, statuses[row.status]) : h('span', null, statuses[row.status]),
              row.retryable && button('重试', () => confirmAction('重试投递', '重新投递到 ' + destination + '？', '重试', () => submit('retry', { op: row.op })), dirty)),
          })),
        dialog && h(Modal, {
          open: true, title: dialog.title, description: dialog.description, closeLabel: '关闭', onClose: () => setDialog(null),
          footer: h(React.Fragment, null,
            h(HostButton, { 'data-modal-autofocus': true, onClick: () => setDialog(null) }, '取消'),
            button(dialog.label, () => { setDialog(null); dialog.run() }, false, 'primary')),
        }))
    }

    function CacheDetail({ title, children, ...props }) {
      return h(HostDisclosure, { className: 'ap-cache-detail', title, ...props },
        h('div', { className: 'ap-cache-content' }, children))
    }

    function SessionStats({ sessions, rows }) {
      const { Input, IconSearchOutlineRegular } = useHostControls()
      const [open, setOpen] = React.useState(false)
      const [titles, setTitles] = React.useState(new Map())
      const [query, setQuery] = React.useState('')
      React.useEffect(() => {
        if (!open || !sessions?.getSnapshot || !globalThis.crypto?.subtle) return
        let generation = 0
        const encoder = new TextEncoder()
        const keys = new Map()
        async function refresh() {
          const current = ++generation
          const entries = Object.entries(sessions.getSnapshot().byId ?? {})
          const pairs = await Promise.all(entries.map(async ([id, item]) => {
            if (!keys.has(id)) keys.set(id, crypto.subtle.digest('SHA-256', encoder.encode('agent-plus-cache:' + id))
              .then(bytes => Array.from(new Uint8Array(bytes, 0, 16), b => b.toString(16).padStart(2, '0')).join('')))
            return [await keys.get(id), item.projectionValues?.title || item.title]
          }))
          if (generation === current) setTitles(new Map(pairs))
        }
        const update = () => { void refresh().catch(() => {}) }
        update()
        const unsubscribe = sessions.subscribe?.(update)
        return () => { generation++; unsubscribe?.() }
      }, [open, sessions])
      const label = key => key === 'legacy' ? '历史汇总（未分会话）' : titles.get(key) || '未命名会话'
      const filter = query.trim().toLowerCase()
      const matches = rows.filter(r => (label(r.key) + ' ' + r.key.slice(0, 8)).toLowerCase().includes(filter))
        .sort((a, b) => b.requests - a.requests)
      const size = rows.filter(r => r.key !== 'legacy').length
      return h(CacheDetail, { title: '分会话统计（' + size + '）', onOpenChange: setOpen },
        open && (rows.length === 0 ? h('p', null, '所选时段暂无请求。') : h(React.Fragment, null,
          h('p', null, '按全部请求次数排序。命中率仅计算普通请求。'),
          rows.length > 1 && h(Input || 'input', { type: 'search', className: 'ap-session-search', value: query,
            ...(Input && IconSearchOutlineRegular && { icon: h(IconSearchOutlineRegular) }),
            'aria-label': '搜索会话名称或短码', placeholder: '搜索会话名称或短码', onChange: e => setQuery(e.target.value) }),
          !matches.length ? h('p', null, '没有匹配的会话。') :
            h('div', { className: 'ap-breakdown' }, h('table', { 'aria-label': '分会话统计' },
              h('thead', null, h('tr', null, ...['会话', '请求', '命中率'].map(title =>
                h('th', { key: title, scope: 'col' }, title)))),
              h('tbody', null, matches.map(r => h('tr', { key: r.key },
                h('th', { scope: 'row' }, label(r.key), r.key !== 'legacy' && h('small', null, r.key.slice(0, 8))),
                h('td', null, r.requests),
                h('td', null, r.input ? (100 * r.read / r.input).toFixed(1) + '%' : '—')))))))))
    }

    function CacheStats({ enabled, sessions, autoCompact, autoRenew, flags, options }) {
      const { SegmentedControl } = useHostControls()
      const periodId = React.useId()
      const [selectedDays, setDays] = React.useState(1)
      const [data, setData] = React.useState(null)
      const [error, setError] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [reload, setReload] = React.useState(0)
      React.useEffect(() => {
        let controller
        function load() {
          controller?.abort()
          controller = new AbortController()
          const { signal } = controller
          setBusy(true)
          contextRequest('prompt-cache', signal).then(report => {
            if (signal.aborted) return
            setData(report)
            setError(false)
          }).catch(() => {
            if (!signal.aborted) setError(true)
          }).finally(() => { if (!signal.aborted) setBusy(false) })
        }
        load()
        window.addEventListener('focus', load)
        const timer = enabled && window.setInterval(() => {
          if (!document.hidden) load()
        }, 30000)
        return () => {
          controller?.abort()
          window.removeEventListener('focus', load)
          if (timer) window.clearInterval(timer)
        }
      }, [enabled, reload, autoCompact, autoRenew, flags.cacheHistory, flags.cacheBySession, options?.historyDays])

      const periods = flags.cacheHistory !== false && data?.periods
      const ranges = periods ? Object.keys(periods).map(Number).filter(d => d <= (options?.historyDays ?? 30)) : []
      const days = ranges.includes(selectedDays) ? selectedDays : ranges[0] ?? 1
      const period = periods?.[days]
      const tabs = ranges.map(d => ({ value: String(d), label: d === 1 ? '今日' : '近 ' + d + ' 天' }))
      const totals = period?.totals ?? data?.totals
      const normal = totals?.normal
      const warm = totals?.cache_warm
      const compact = totals?.compaction ?? { requests: 0, unpriced: 0, estimatedCost: 0 }
      const measured = normal?.measuredPromptTokens
      const hit = measured ? normal.cacheReadTokens / measured : null
      const count = n => n.toLocaleString('zh-CN')
      const metric = (label, value, hint) => h('div', null, h('dt', null, label), h('dd', null, value), h('span', null, hint))
      function breakdown(rows, daily) {
        return h('div', { className: 'ap-breakdown' },
          h('table', null,
            h('thead', null, h('tr', null, ...[daily ? '日期' : '模型', '请求', '命中率'].map(label =>
              h('th', { key: label, scope: 'col' }, label)))),
            h('tbody', null, rows.map(row => {
              const requests = row.normal.requests + row.cache_warm.requests + (row.compaction?.requests ?? 0)
              const n = row.normal
              return h('tr', { key: row.date ?? JSON.stringify([row.provider, row.model]) },
                h('th', { scope: 'row' }, daily ? row.date.slice(5) : row.model,
                  !daily && h('small', null, row.provider)),
                h('td', null, count(requests)),
                h('td', null, n.measuredPromptTokens ? (100 * n.cacheReadTokens / n.measuredPromptTokens).toFixed(1) + '%' : '—'))
            }))))
      }
      function compactions() {
        const tracking = data.compression
        const score = tracking?.periods?.[days]
        if ((!data.compaction || data.compaction === 'off') && !compact.requests && !tracking?.rows?.length) return null
        const mode = data.compaction === 'auto' ? '自动' : data.compaction === 'observe' ? '仅评估' : '已关闭'
        const labels = { short: '上下文未达到提前压缩长度', inactive: '活跃度或预计续聊次数不足',
          followups: '预计续聊次数不足', unverified: '缓存到期时间未验证', pressure: '上下文压力低于阈值', meter: '缺少上下文计量',
          service: '压缩服务不可用', route: '摘要路由或上限未确认', uneconomic: '未达到压缩收益门槛', budget: '超出摘要预算',
          observe: '仅评估，未调用摘要', scheduled: '已安排', done: '压缩完成', empty: '无可压缩区间',
          failed: '压缩失败', cancelled: '压缩已取消' }
        const causes = { input: '收到新消息', running: '会话恢复运行', 'pre-step': '开始新步骤',
          'new-request': '收到新请求', 'session-change': '会话内容变化', 'identity-changed': '路由或凭据变化',
          timeout: '超时', disposed: '会话释放', shutdown: '插件停机', disabled: '监测关闭', replaced: '会话替换',
          cancelled: '请求撤销' }
        const rows = tracking ? tracking.rows.filter(r => !period || period.daily.some(d =>
          d.date === new Date(r.day * 86400000).toISOString().slice(0, 10))) :
          data.recent.filter(r => r.reason?.startsWith('compact-')).reverse()
        const billed = rows.filter(r => r.sent)
        const decisions = rows.filter(r => !r.sent)
        const observations = decisions.filter(r => r.toolObservation)
        const extra = observations.filter(r => r.reason === 'compact-observe' && r.toolReads)
        const complete = score && !tracking.storageError && score.attempts === compact.requests
        const simulations = decisions.filter(r => r.simulation)
        const mature = simulations.filter(r => r.simulation.status === 'complete')
        function simulationDetail(r) {
          const s = r.simulation
          if (!s) return null
          const status = { pending: '追踪中', complete: '已满 24 小时', closed: '提前结束' }
          return h('div', null,
            status[s.status] + ' · 实际续聊 ' + count(r.actual) + ' 次 · 缓存读取 ' +
              count(s.reads) + ' tokens（' + count(s.requests) + ' 次请求）',
            s.incomplete && ' · 计量不完整')
        }
        const details = (list) => h('ol', null, list.map((r, i) =>
          h('li', { key: i }, h('div', null,
            h('strong', null, (r.early ? '提前压缩 · ' : '') + (labels[r.reason.slice(8)] ?? r.reason)),
            r.cause && '（' + (causes[r.cause] ?? r.cause) + '）',
            ' · ' + r.model + (r.pressure == null ? '' : ' · 上下文 ' + (100 * r.pressure).toFixed(1) + '%'),
            r.followups != null && h('div', null,
              (r.contextTokens == null ? '' : count(r.contextTokens) + ' tokens · ') + '预计续聊 ' + r.followups + ' 次',
              r.toolReads && ' · 预计额外复用 1 次工具请求缓存',
              r.calibrationSamples != null && ' · 校正样本 ' + count(r.calibrationSamples) + ' 个会话',
              r.adjustment ? '（原预测 ' + count(r.baseFollowups) + ' 次）' : null),
            simulationDetail(r),
            r.sent && r.reason === 'compact-done' && h('div', null, '实际续聊 ' + count(r.actual) + ' 次',
              !r.active && ' · 已结束追踪'),
            h('div', null, new Date(r.time).toLocaleString('zh-CN') + ' · 会话 ' + (r.key?.slice(0, 8) ?? r.sessionId))))))

        return h(CacheDetail, { key: 'compaction', title: '缓存感知压缩 · ' + mode + ' · ' + count(compact.requests) + ' 次请求' },
          tracking?.storageError && h('p', { role: 'alert' }, '压缩记录读写失败，统计可能不完整。'),
          score && h('dl', null,
            metric('压缩成功率', complete && score.attempts ? (100 * score.completed / score.attempts).toFixed(1) + '%' : '—',
              complete ? '成功 ' + score.completed + ' / 发起 ' + score.attempts + ' 次' : '缺少完整记录')),
          h('p', null, (mode === '仅评估' ? '当前只评估空闲会话，不发送摘要请求。' : '') +
            (data.early ? '已纳入提前压缩评估，无需等待缓存到期。' : '') +
            '按摘要完成日统计。'),
          data.earlyToolReads && data.compaction === 'observe' && h('p', null,
            '工具缓存复用 · 已评估 ' + count(observations.length) + ' 次，额外符合压缩条件 ' + count(extra.length) + ' 次。' +
            '仅统计所选时段内的新策略记录。'),
          simulations.length > 0 && h('p', null,
            '续聊观察 · 追踪中 ' + count(simulations.filter(r => r.simulation.status === 'pending').length) +
            ' 条，满 24 小时 ' + count(mature.length) + ' 条。读取量含工具请求，观察窗口可能重叠。'),
          data.calibration && h('p', null, data.calibration.storageError || data.forecastStorageError
            ? '预测记录读写异常，请检查配置档案。'
            : '预测校正 · 已观察满 24 小时 ' + count(data.calibration.mature) + ' 条，观察中 ' +
              count(data.calibration.pending) + ' 条。同模型、同预测区间至少 5 个其他会话后才校正，每次最多调整 2 轮。'),
          !rows.length && h('p', null, '暂无评估记录。'),
          billed.length > 0 && details(billed),
          decisions.length > 0 && h(CacheDetail, { title: '调度与跳过记录（' + count(decisions.length) + '）' }, details(decisions)))
      }
      function diagnosis() {
        const labels = { first: '首次观测', append: '仅追加消息', stable: '前缀未见变化', route: '模型或供应商变更',
          system: '系统提示词变化', personal: '个人上下文变化（含记忆）', tools: '工具声明或更新历史变化',
          history: '已有消息变化', compaction: '发生上下文压缩事件', unknown: '无法比较前缀' }
        const rows = Object.entries(labels).filter(([key]) => normal['change_' + key] > 0)
          .sort(([a], [b]) => normal['change_' + b] - normal['change_' + a])
        return h(CacheDetail, { key: 'diagnosis', title: '未命中分析（' + count(normal.misses ?? 0) + ' 次请求）' },
          rows.length ? h(React.Fragment, null,
            h('p', null, '统计含未命中输入的成功根会话请求。新增内容也会未命中，同一请求可有多项变化，无法据此确认缓存已过期。'),
            h('ul', null, rows.map(([key, label]) => h('li', { key }, label,
              h('strong', null, count(normal['change_' + key]) + ' 次')))))
            : h('p', null, '所选时段暂无未命中诊断记录。'))
      }
      const actions = data?.recent.filter(r => r.purpose === 'cache_warm').reverse() ?? []
      const reasons = { renewed: '续期成功', failed: '续期失败', late: '结果已过期', miss: '缓存未完全命中',
        'unknown-usage': '用量未知', 'output-limit': '超出输出上限' }
      const status = [
        !enabled ? '监测已关闭' : !period && '本次启动以来',
        data?.inFlight > 0 && '续期中 ' + data.inFlight + ' 次',
      ].filter(Boolean).join(' · ')
      return h('div', { className: 'ap-cache', 'aria-busy': busy },
        h('div', { className: 'ap-cache-head' },
          h('strong', null, '缓存统计'),
          status && h('span', null, status),
          h(HostButton, { variant: 'ghost', disabled: busy, onClick: () => setReload(n => n + 1) },
            busy ? '读取中…' : error ? '重试' : '刷新统计')),
        error && h('p', { role: 'alert' }, '读取缓存统计失败。', data && '当前显示上次读取的数据。'),
        tabs.length > 1 && h('div', { className: 'ap-period' },
          SegmentedControl ? h(SegmentedControl, { id: periodId, label: '缓存统计时段', value: String(days),
            options: tabs, onChange: value => setDays(Number(value)) })
            : h('div', { role: 'group', 'aria-label': '缓存统计时段' },
              ...tabs.map(({ value, label }) => h('button', { type: 'button', key: value, 'aria-pressed': days === Number(value),
                onClick: () => setDays(Number(value)) }, label)))),
        data && h('div', tabs.length > 1 && SegmentedControl ? {
          role: 'tabpanel', id: periodId + '-' + days + '-panel', 'aria-labelledby': periodId + '-' + days,
        } : null,
          data.storageError && h('p', { role: 'alert' }, '读写缓存统计失败，数据可能不完整。'),
          h('dl', { className: 'ap-cache-overview' },
            metric('提示词命中率', hit == null ? '—' : (hit * 100).toFixed(1) + '%',
              measured ? count(normal.cacheReadTokens) + ' / ' + count(measured) + ' tokens' : '暂无可统计的输入'),
            metric('普通请求', count(normal.requests) + ' 次请求', '计入命中率统计'),
            autoRenew && metric('缓存续期', count(warm.requests) + ' 次请求', '不计入命中率')),
          hit != null && h('div', { className: 'ap-hit-track', 'aria-hidden': true },
            h('div', { style: { width: hit * 100 + '%' } })),
          (normal.unknownCache + normal.unknownUsage > 0) && h('p', null,
            count(normal.unknownCache + normal.unknownUsage) + ' 次请求缺少缓存用量，未计入命中率。'),
          (normal.webPreviews > 0 || normal.webReads > 0) && h(CacheDetail, { key: 'web-pages', title: '长内容按需读取 · ' + count(options?.previewTokens ?? 4096) + ' tokens' },
            h('dl', null,
              metric('预览省略量', count(normal.webSkippedTokens) + ' tokens', count(normal.webPreviews) + ' 次预览输入'),
              metric('回读量', count(normal.webReadTokens) + ' tokens', count(normal.webReads) + ' 次回读输入')),
            (normal.webSearches > 0 || normal.webRanges > 0) && h('p', null,
              '关键词定位 ' + count(normal.webSearches) + ' 次，范围回读 ' + count(normal.webRanges) + ' 次。次数只计新结果。'),
            h('p', null, '预览上限 ' + count(options?.previewTokens ?? 4096) + ' tokens。重复携带的内容片段逐次计入。')),
          autoCompact && compactions(),
          flags.cacheDiagnostics !== false && diagnosis(),
          period && days > 1 && h(CacheDetail, { key: 'trend', initialOpen: true, title: '每日请求与命中率' },
            h('p', null, '请求次数包含后台请求，命中率仅统计普通请求。'),
            breakdown([...period.daily].reverse(), true)),
          period && h(CacheDetail, { key: 'models', title: '分模型统计（' + period.models.length + '）' },
            period.models.length ? breakdown(period.models, false) : h('p', null, '所选时段暂无请求。')),
          flags.cacheBySession !== false && period?.sessions && h(SessionStats, { sessions, rows: period.sessions }),
          autoRenew && h(CacheDetail, { key: 'records', title: '续期记录（' + actions.length + '）' },
            !actions.length ? h('p', null, data.mode === 'monitor' ? '仅监测，不发送续期请求。' : '暂无续期记录。')
              : h(React.Fragment, null,
                h('p', null, '本次启动以来最近 500 条活动中的续期，按完成时间倒序排列。'),
                h('ol', null, actions.map((r, i) => h('li', { key: r.time + '-' + i },
                  h('div', null, h('strong', null, reasons[r.reason] ?? r.reason), ' · ', r.provider, ' / ', r.model,
                    h('div', null, new Date(r.time).toLocaleString('zh-CN'), ' · 会话 ', r.sessionId)),
                  h('div', null, r.usage?.cacheReadTokens == null ? '命中量未知' : '命中 ' + count(r.usage.cacheReadTokens) + ' tokens'))))))))
    }

    function ToolLoadingSettings({ patterns }) {
      const [open, setOpen] = React.useState(false)
      const [items, setItems] = React.useState([])
      const [query, setQuery] = React.useState('')
      const [selection, setSelection] = React.useState(new Set())
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const request = React.useRef(null)
      React.useEffect(() => () => request.current?.abort(), [])

      async function update(change) {
        if (request.current) return
        const controller = new AbortController()
        request.current = controller
        setBusy(true)
        setNotice('')
        setError('')
        try {
          const result = await contextRequest('tool-search/tools', controller.signal, change)
          setItems(result.items)
          setSelection(new Set())
          if (change) setNotice('已更新 ' + change.names.length + ' 个工具，下一轮生效。')
        } catch (failure) {
          if (!controller.signal.aborted) setError(failure.message || '工具列表暂时不可用。')
        } finally {
          request.current = null
          setBusy(false)
        }
      }

      const keyword = query.trim().toLowerCase()
      const visible = items.filter(item => [item.group, item.name, item.description].some(text => text.toLowerCase().includes(keyword)))
      const groups = new Map()
      for (const item of visible) {
        if (!groups.has(item.group)) groups.set(item.group, [])
        groups.get(item.group).push(item)
      }
      const count = items.filter(item => item.override ?? item.defaultDeferred).length
      function checkbox(label, rows) {
        const checked = rows.filter(row => selection.has(row.name)).length
        return h('input', { type: 'checkbox', 'aria-label': label, disabled: busy || !rows.length,
          checked: checked > 0 && checked === rows.length,
          ref: input => { if (input) input.indeterminate = checked > 0 && checked < rows.length },
          onChange: event => {
            const next = new Set(selection)
            for (const row of rows) {
              if (event.target.checked) next.add(row.name)
              else next.delete(row.name)
            }
            setSelection(next)
          } })
      }
      const batch = (label, deferred) => h('button', { type: 'button', disabled: busy || !selection.size,
        onClick: () => void update({ names: [...selection], deferred }) }, label)
      const mode = deferred => deferred ? '按需加载' : '常驻加载'
      function toolRow(item) {
        return h('div', { key: item.name, className: 'ap-tools-item' },
          h('label', null, checkbox('选择 ' + item.name, [item]),
            h('span', null, h('strong', null, item.name),
              item.description && h('span', { className: 'ap-description', title: item.description }, item.description))),
          h('select', { 'aria-label': item.name + ' 加载方式', disabled: busy,
            value: item.override === null ? 'default' : item.override ? 'deferred' : 'always',
            onChange: event => void update({ names: [item.name],
              deferred: event.target.value === 'default' ? null : event.target.value === 'deferred' }) },
            h('option', { value: 'default' }, '默认 · ' + mode(item.defaultDeferred)),
            h('option', { value: 'deferred' }, mode(true)),
            h('option', { value: 'always' }, mode(false))))
      }
      return h('div', { className: 'ap-tools' },
        h('button', { className: 'ap-tools-toggle', type: 'button', 'aria-expanded': open,
          onClick: () => { if (!open) void update(); setOpen(!open) } },
          '管理工具加载方式', h('span', { 'aria-hidden': true }, open ? '收起' : '展开',
            h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
              strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' },
              h('path', { d: 'M4 6l4 4 4-4' })))),
        open && h(React.Fragment, null,
          h('p', null, '仅列出可按需加载的工具，固定常驻工具已省略。默认按需加载 ', patterns.join('、'), '，其余工具常驻。'),
          h('div', { className: 'ap-tools-bar' },
            h('input', { type: 'search', placeholder: '搜索插件、工具名或说明', 'aria-label': '搜索插件、工具名或说明',
              value: query, onChange: event => { setQuery(event.target.value); setSelection(new Set()) } }),
            h('button', { type: 'button', disabled: busy, onClick: () => void update() }, '刷新')),
          h('p', null, '可配置 ' + items.length + ' 个工具 · 按需 ' + count + ' · 常驻 ' + (items.length - count)),
          h('div', { className: 'ap-tools-bar' },
            h('label', null, checkbox('全选当前结果', visible), '全选当前结果 (' + visible.length + ')'),
            h('span', null, '已选 ' + selection.size),
            h('div', { className: 'ap-tools-actions' }, batch('设为按需', true), batch('设为常驻', false), batch('恢复默认', null))),
          error && h('p', { role: 'alert' }, error),
          h('p', { role: 'status' }, busy ? '正在更新…' : notice),
          !busy && !error && !visible.length && h('p', null, items.length ? '没有匹配的工具，请换个关键词。' : '当前没有可配置的工具。'),
          h('div', { className: 'ap-tools-list' }, [...groups].map(([group, rows]) =>
            h('div', { key: group, role: 'group', 'aria-label': group },
              h('label', { className: 'ap-tools-title' }, checkbox('全选 ' + group, rows), group, ' · ' + rows.length),
              rows.map(toolRow))))))
    }

    function AgentPlusSettings({ sessions }) {
      const { Switch, Modal } = useHostControls()
      const [retentionChange, setRetentionChange] = React.useState(null)
      const retentionWarning = '缩短保留时间会清除期限外的缓存统计，确认更改？'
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
        if (enabled && (key === 'kanbanAutoDispatch' || (key === 'kanban' && state.values.kanbanAutoDispatch)) &&
            !window.confirm('已有符合条件的看板任务也会自动执行。确认开启？')) return
        busy.current = true
        read.current?.abort()
        setSaving(key)
        setError('')
        setNotice('')
        try {
          const numeric = typeof enabled === 'number'
          setState(await contextRequest('settings', undefined, numeric ? { key, value: enabled } : { key, enabled }))
          setNotice(title + (numeric ? '已保存' : enabled ? '已开启' : '已关闭'))
          window.dispatchEvent(new window.Event('agent-plus-settings'))
        } catch (failure) {
          setFailedKey(key)
          setError(failure.message || '未能保存设置，请重试。')
        } finally {
          busy.current = false
          setSaving('')
        }
      }

      function row(key, title, description, unavailable, native = false) {
        const checked = state.values[key] === true
        return h('label', { key, className: 'ap-row', 'data-disabled': !!unavailable },
          h('span', null,
            h('strong', { id: uid + key }, title),
            h('span', { className: 'ap-description', id: uid + key + '-hint' }, description,
              unavailable && h('span', { className: 'ap-reason' }, unavailable),
              error && failedKey === key && h('span', { className: 'ap-reason', role: 'alert' }, error))),
          native && Switch ? h(Switch, { label: title, checked, describedBy: uid + key + '-hint',
            disabled: !!saving || !!unavailable, onChange: next => void toggle(key, title, next) })
            : h('input', { type: 'checkbox', role: 'switch', checked, disabled: !!saving || !!unavailable,
              'aria-labelledby': uid + key, 'aria-describedby': uid + key + '-hint',
              onChange: event => void toggle(key, title, event.target.checked) }))
      }
      const cacheRow = (key, title, description, unavailable) => row(key, title, description, unavailable, true)
      function parameter(key, title, choices) {
        const value = state.cacheOptions[key]
        const items = choices.map(([n, label]) => ({ id: String(n), label }))
        if (!choices.some(([n]) => n === value)) items.unshift({ id: String(value), label: '配置值 ' + value })
        return h(SettingsMenu, { key, label: title, fieldClass: 'ap-row', value: String(value), items,
          disabled: !!saving, error: failedKey === key && error,
          onChange: id => {
            const n = Number(id)
            if (key === 'historyDays' && n < value) {
              if (Modal) return setRetentionChange({ key, title, n })
              if (!window.confirm(retentionWarning)) return
            }
            void toggle(key, title, n)
          } })
      }
      function group(title, ...rows) {
        return h('section', { 'aria-label': title, className: title === '提示词缓存' ? 'ap-cache-settings' : undefined }, h('h3', null, title), h('div', { className: 'ap-group' }, ...rows))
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
          .ap-context { min-width:0; }
          .ap-settings .ap-context h3 { margin:0 0 10px; font-size:13px; line-height:22px; font-weight:500; }
          .ap-context-card { display:grid; grid-template-columns:minmax(0,1fr); gap:12px; padding:16px;
            border:.5px solid var(--dsw-alias-settings-card-stroke,var(--line)); border-radius:var(--dsw-radius-xl,14px);
            background:var(--dsw-alias-settings-card-fill,transparent); }
          .ap-context-bar { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
          .ap-context-count { flex:none; margin-left:auto; font-size:13px; color:var(--muted); font-variant-numeric:tabular-nums; }
          .ap-context .ap-context-bar p { flex:1 1 160px; margin:0; overflow-wrap:anywhere; }
          .ap-context-actions { display:flex; gap:8px; margin-left:auto; }
          /* Overlay panels to keep the editor height stable across tabs. */
          .ap-context-panels { display:grid; grid-template-columns:minmax(0,1fr); }
          .ap-context-panel { grid-area:1/1/3/2; display:grid; grid-template-rows:subgrid; min-width:0; }
          .ap-context-panel[aria-hidden=true] { visibility:hidden; }
          .ap-context-description { display:flex; align-items:center; gap:8px; margin-bottom:8px; }
          .ap-settings .ap-context-description p { margin:0; line-height:20px; }
          .ap-context-panel textarea { box-sizing:border-box; width:100%; min-width:0; field-sizing:content;
            min-height:132px; max-height:320px; padding:10px 12px; resize:none; overflow-y:auto;
            border:.5px solid var(--dsw-alias-border-l4,var(--line)); border-radius:var(--dsw-radius-sm,8px);
            background:var(--dsw-alias-bg-base,Canvas); color:inherit; font:inherit; font-size:14px; line-height:22px; }
          .ap-context-panel textarea:focus { outline:none; border-color:var(--dsw-alias-state-business-primary,Highlight); }
          .ap-context-panel textarea::placeholder { color:var(--dsw-alias-label-tertiary,GrayText); }
          .ap-context-tabs { display:inline-grid; grid-auto-flow:column; grid-auto-columns:1fr; gap:2px; padding:4px;
            border-radius:var(--dsw-radius-md,10px); background:var(--dsw-alias-interactive-bg-hover,ButtonFace); }
          .ap-context-tabs button,.ap-context-fallback { font:inherit; font-size:13px; height:28px; padding:0 12px; border:0;
            border-radius:var(--dsw-radius-sm,8px); background:transparent; color:var(--muted); cursor:pointer; }
          .ap-context-tabs [aria-selected=true] { color:inherit; background:var(--dsw-alias-bg-layer-1,Canvas); box-shadow:var(--dsw-elevation-soft); }
          .ap-context-fallback:disabled { opacity:.5; cursor:default; }
          .ap-context-fallback[data-primary] { background:var(--dsw-alias-brand-primary,Highlight); color:HighlightText; }
          .ap-tools { border-top:1px solid var(--line); padding:10px 0; font-size:13px; overflow-wrap:anywhere; }
          .ap-tools :is(button,select,input[type=search]) { font:inherit; color:inherit; background:transparent; border:1px solid var(--line); border-radius:7px; padding:6px 9px; min-height:32px; }
          .ap-tools :is(button,select,label) { cursor:pointer; }
          .ap-tools :disabled { opacity:.55; cursor:default; }
          .ap-tools button:not(:disabled):hover { background:color-mix(in srgb,currentColor 6%,transparent); }
          .ap-settings .ap-tools .ap-tools-toggle { display:flex; align-items:center; justify-content:space-between; width:100%; border:none; padding-inline:0 8px; color:var(--dsw-alias-brand-primary,#3474db); font-weight:550; }
          .ap-tools-toggle > span { display:inline-flex; align-items:center; gap:4px; flex:none; }
          .ap-tools-toggle[aria-expanded=true] svg { transform:rotate(180deg); }
          .ap-tools-actions,.ap-tools-bar,.ap-tools label { display:flex; align-items:center; gap:8px; min-width:0; }
          .ap-tools-actions { flex-wrap:wrap; }
          .ap-tools-bar { flex-wrap:wrap; margin:10px 0; }
          .ap-tools-bar input[type=search] { flex:1; min-width:100px; }
          .ap-tools-bar > span { color:var(--muted); margin-right:auto; }
          .ap-tools input[type=checkbox] { margin:0; width:15px; height:15px; flex:none; accent-color:var(--dsw-alias-brand-primary,#3474db); }
          .ap-tools-list { max-height:min(52vh,500px); overflow:auto; margin-top:8px; }
          .ap-tools-title { padding:8px; font-weight:600; background:color-mix(in srgb,currentColor 5%,transparent); border-radius:6px; }
          .ap-tools-item { display:flex; flex-wrap:wrap; gap:8px; align-items:center; padding:10px 8px; }
          .ap-tools-item + .ap-tools-item { border-top:1px solid var(--line); }
          .ap-tools-item label { flex:1 1 200px; }
          .ap-tools-item strong { font-weight:550; }
          .ap-tools-item .ap-description { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; font-size:12px; }
          .ap-tools-item select { margin-left:auto; max-width:100%; }
          .ap-tools [role=alert] { color:var(--dsw-alias-error-primary,#c24139); }
          .ap-settings .ap-group { border:1px solid var(--line); border-radius:14px; padding:0 16px; }
          .ap-settings .ap-row { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center;
            gap:18px; padding:14px 0; cursor:pointer; font-size:14px; overflow-wrap:anywhere; }
          .ap-settings .ap-row + .ap-row { border-top:1px solid var(--line); }
          .ap-settings .ap-menu-field { align-items:center;gap:10px; }
          ${menuStyles}
          .ap-settings .ap-menu-field.ap-row { cursor:default; }
          .ap-settings .ap-menu-field select { appearance:auto;text-overflow:ellipsis;background:transparent;color:inherit;
            border-radius:8px;box-sizing:border-box;min-width:0;max-width:100%;padding:6px 10px;min-height:32px;border:1px solid var(--line);font:inherit; }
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
          .ap-cache-settings { min-width:0; }
          .ap-settings .ap-cache-settings h3 { margin:0 0 10px; font-size:13px; line-height:22px; font-weight:500; }
          .ap-settings .ap-cache-settings .ap-group { container-type:inline-size; min-width:0;
            border:.5px solid var(--dsw-alias-settings-card-stroke,var(--line)); border-radius:var(--dsw-radius-xl,14px);
            background:var(--dsw-alias-settings-card-fill,transparent); }
          .ap-cache-settings .ap-row { padding:12px 0; gap:12px; line-height:22px; }
          .ap-settings .ap-cache-settings .ap-row strong { font-weight:500; }
          .ap-cache-settings .ap-row .ap-description { line-height:20px; margin-top:2px; }
          .ap-cache-settings .ap-row.ap-menu-field { grid-template-columns:minmax(0,1fr) minmax(130px,32%); }
          .ap-cache-settings .ap-row :is(.ap-settings-menu,select) { width:100%; }
          .ap-cache-settings :is(.ap-advanced,.ap-cache-detail) { border-top:.5px solid var(--line); padding:12px 0; }
          .ap-cache-settings .pc-disclosure-title { color:var(--dsw-alias-label-primary,CanvasText); font-size:14px; font-weight:500; }
          .ap-cache-settings summary { cursor:pointer; color:var(--dsw-alias-label-primary,CanvasText); }
          .ap-cache-settings .ap-advanced .ap-row:last-child { padding-bottom:0; }
          .ap-settings .ap-cache { border-top:.5px solid var(--line); color:var(--muted); font-size:13px;
            font-variant-numeric:tabular-nums; padding-top:14px; overflow-wrap:anywhere; }
          .ap-cache-head,.ap-cache li { display:flex; align-items:center; flex-wrap:wrap; gap:6px 12px; }
          .ap-cache-head strong { font-size:14px; }
          .ap-cache-head button { margin-left:auto; }
          .ap-cache .ap-period { margin-top:10px; }
          .ap-cache .ap-period [role=group] { display:inline-flex; padding:4px; background:var(--dsw-alias-interactive-bg-hover,ButtonFace); border-radius:var(--dsw-radius-md,10px); }
          .ap-cache .ap-period [role=group] button,.ap-cache .pc-fallback { font:inherit; border:none; cursor:pointer;
            color:inherit; background:transparent; padding:4px 10px; border-radius:var(--dsw-radius-sm,8px); }
          .ap-cache .ap-period [role=group] { max-width:100%; box-sizing:border-box; flex-wrap:wrap; }
          .ap-cache .ap-period button[aria-pressed=true] { color:var(--dsw-alias-label-primary,CanvasText); background:var(--dsw-alias-bg-layer-1,Canvas); box-shadow:var(--dsw-elevation-soft); }
          .ap-cache .ap-period [role=tablist] { max-width:100%; box-sizing:border-box; }
          .ap-cache .ap-cache-content { padding:6px 0 2px; min-width:0; }
          .ap-cache .ap-cache-content .ap-cache-detail { margin-top:10px; padding-bottom:0; }
          .ap-cache .ap-session-search { width:100%; box-sizing:border-box; min-width:0; margin-top:10px; }
          .ap-cache input.ap-session-search { font:inherit; color:inherit; background:transparent; border:.5px solid var(--line); border-radius:8px; padding:7px 10px; }
          .ap-cache .ap-breakdown { max-height:252px; overflow:auto; margin-top:6px; }
          .ap-cache table { width:100%; font:inherit; border-collapse:collapse; text-align:right; }
          .ap-cache :is(th,td) { padding:7px 3px; border-bottom:1px solid var(--line); font-weight:400; white-space:nowrap; }
          .ap-cache th:first-child { text-align:left; white-space:normal; min-width:52px; }
          .ap-cache tbody { color:var(--dsw-alias-label-primary,CanvasText); }
          .ap-cache small { display:block; color:var(--muted); font-size:12px; }
          .ap-cache dl { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(145px,100%),1fr)); gap:12px; margin:14px 0; }
          .ap-cache dd,.ap-cache strong { color:var(--dsw-alias-label-primary,CanvasText); font-weight:500; }
          .ap-cache dd { margin:2px 0; font-size:18px; }
          .ap-cache .ap-cache-overview dd { font-size:22px; line-height:30px; }
          .ap-cache .ap-hit-track { height:4px; background:var(--line); border-radius:4px; overflow:hidden; margin:0 0 14px; }
          .ap-cache .ap-hit-track div { height:100%; background:var(--dsw-alias-brand-primary,Highlight); }
          .ap-cache p + .ap-cache-detail { margin-top:12px; }
          .ap-cache :is(ol,ul) { padding:0; margin:8px 0 0; max-height:260px; overflow:auto; }
          .ap-cache li { border-top:.5px solid var(--line); padding:10px 0; justify-content:space-between; }
          .ap-cache li > div:only-child { min-width:0; }
          .ap-cache li > div + div { text-align:right; margin-left:auto; }
          @container (max-width:400px) {
            .ap-cache .ap-period [role=tablist] { width:100%; }
            .ap-cache .ap-period [role=tab] { padding-inline:2px; min-width:0; }
          }
          @container (max-width:300px) {
            .ap-cache-settings .ap-row.ap-menu-field { grid-template-columns:minmax(0,1fr); gap:6px; }
          }
          @media(forced-colors:active) { .ap-settings input[role=switch] { appearance:auto; } }
        `),
        h('header', null, h('h2', null, 'Agent Plus'),
          h('p', { role: 'status' }, saving ? '正在保存…' : notice || (state ? '开关和选项自动保存。' : '正在读取设置…')),
          error && !failedKey && h('p', { role: 'alert' }, error, h('button', { type: 'button', onClick: () => setReload(n => n + 1) }, '重新读取'))),
        state && h(React.Fragment, null,
          h(PersonalContextEditor),
          Object.hasOwn(state.values, 'promptCacheEnabled') && group('提示词缓存',
            cacheRow('promptCacheEnabled', '提示词缓存监测', '统计命中率和用量。关闭后暂停自动压缩、续期和后台评估。'),
            state.cacheOptions && cacheRow('cacheStablePrefix', '提示词前缀优化', '将固定指引放在可变内容之前。新建或刷新智能体上下文后生效。'),
            Object.hasOwn(state.values, 'promptCacheAutoCompact') && cacheRow('promptCacheAutoCompact', '自动压缩',
              state.cacheCompactionReady ? '会话空闲且预计能回本时生成摘要，可能产生额外调用。'
                : '压缩策略尚未就绪，当前不会发送摘要请求。',
              !state.values.promptCacheEnabled && !state.values.promptCacheAutoCompact && '请先开启提示词缓存监测。'),
            Object.hasOwn(state.values, 'promptCacheAutoRenew') && cacheRow('promptCacheAutoRenew', '自动续期',
              '会话空闲时，在缓存到期前额外请求模型，尝试延长缓存有效期，可能产生费用。' +
              (state.cacheRenewalReady ? '仅在缓存有效期已验证且预算允许时执行。'
                : '当前未配置可用的续期策略，开启后也不会发送续期请求。'),
              !state.values.promptCacheEnabled && !state.values.promptCacheAutoRenew && '请先开启提示词缓存监测。'),
            state.cacheOptions && h(HostDisclosure, { className: 'ap-advanced', title: '高级设置' },
              cacheRow('cacheDiagnostics', '缓存未命中分析', '比较相邻请求的提示词、工具和模型变化。'),
              cacheRow('cacheBySession', '分会话统计', '按会话汇总请求和命中率，需要开启历史统计持久化。', !state.values.cacheHistory && '历史统计已暂停。'),
              cacheRow('cacheObserve', '压缩后台评估', '仅模拟压缩并追踪续聊。自动压缩开启时优先执行自动策略。'),
              cacheRow('cacheHistory', '历史统计持久化', '关闭后只显示本次启动的统计。保留已存历史和独立的压缩记录。'),
              state.values.cacheHistory && parameter('historyDays', '历史统计保留时间', [7, 30, 90].map(n => [n, n + ' 天'])),
              parameter('compressionTokens', '自动压缩上下文门槛', [32000, 64000, 128000].map(n => [n, n / 1000 + 'K tokens'])),
              parameter('idleMs', '自动压缩空闲时间', [[30000, '30 秒'], [60000, '1 分钟'], [300000, '5 分钟']])),
            h(CacheStats, { sessions, enabled: state.values.promptCacheEnabled, flags: state.values, options: state.cacheOptions,
              autoCompact: state.values.promptCacheAutoCompact || state.values.cacheObserve, autoRenew: state.values.promptCacheAutoRenew })),
          retentionChange && h(Modal, { open: true, title: '缩短统计保留时间？', closeLabel: '关闭',
            description: retentionWarning, onClose: () => setRetentionChange(null),
            footer: h(React.Fragment, null,
              h(HostButton, { 'data-modal-autofocus': true, onClick: () => setRetentionChange(null) }, '取消'),
              h(HostButton, { variant: 'primary', disabled: !!saving, onClick: () => {
                const { key, title, n } = retentionChange
                setRetentionChange(null)
                void toggle(key, title, n)
              } }, '改为 ' + retentionChange.n + ' 天')) }),
          group('记忆与复盘',
            row('memorySearch', '记忆检索', '个人助手和智能体每次收到用户消息时自动匹配相关按需记忆并加入上下文，也可用 memory_search 继续查询。'),
            row('memoryWrite', '聊天中的记忆提议', '允许助手用 memory 提交新增、修改和删除提议。只有你批准后才会写入。'),
            row('reviewEnabled', '后台记忆复盘', '每 ' + limits.batchTurns + ' 轮调用模型提取长期事实和偏好，每天最多 ' + limits.memoryDaily + ' 次。重新开启后从新轮次开始。'),
            row('reviewCorrectionTrigger', '纠正后提前复盘', '同一批对话中有两轮明确纠正时提前复盘，计入每日额度。',
              !state.values.reviewEnabled && '请先开启后台记忆复盘。')),
          group('技能与工具',
            row('learn', '手动学习 · /learn', '注册 /learn 命令，按你的要求将已验证的流程整理成技能草稿。'),
            row('skillReviewEnabled', '后台生成skill', '个人助手或长期智能体正常完成一轮对话且调用至少 ' + limits.minToolCalls + ' 次工具后，自动复盘可复用的操作流程。发现有价值的流程时生成 SKILL.md 草稿或更新建议，等待你批准后保存。每天最多复盘 ' + limits.skillDaily + ' 次。'),
            row('toolSearchEnabled', '工具按需加载', '控制跟随全局设置的会话。单独开启或关闭的会话不受影响。',
              !state.toolSearchSupported && '当前宿主不支持工具按需加载。'),
            h(ToolLoadingSettings, { patterns: state.tools })),
          group('协作与消息',
            row('kanban', '看板', '在侧栏或普通会话中创建、查询任务，添加依赖和评论。默认由你手动推进任务。'),
            row('kanbanDirectIm', '看板私聊通知', '在 IM 私聊中创建任务时，向发起私聊的用户发送任务标题、状态和 ID。需启用 IM 投递。', state.values.kanban && state.values.scheduleIm ? undefined : '请先开启看板和 IM 投递。'),
            row('kanbanAutoDispatch', '自动派发', '已指派的任务在依赖满足后自动就绪，并在任务指定的工作区执行。未指派的任务由你手动推进。关闭后，已投递的执行会继续。', state.values.kanban ? undefined : '请先开启看板。'),
            row('delegation', '智能体委派', '普通对话中的模型可直接委派给已启用的智能体。你也可以手动 @ 智能体。关闭后，已提交的任务仍会执行和回传。'),
            row('scheduleIm', '定时任务 IM 投递', state.scheduleNative
              ? '在「自动化任务 → 任务详情 → 消息投递」配置目标和条件。关闭后停止 IM 投递，任务照常执行，重新开启不补发。'
              : '将任务结果发送到已配置的 IM 目标。关闭后任务照常运行。', state.scheduleImUnavailable)),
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

    function SessionToolSearch({ sessionId, running }) {
      const [state, setState] = React.useState()
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState('')
      React.useEffect(() => {
        if (busy) return
        let controller
        function refresh() {
          controller?.abort()
          const { signal } = (controller = new AbortController())
          contextRequest('tool-search?' + new URLSearchParams({ sessionId }), signal).then(
            result => { if (!signal.aborted) setState(result) },
            () => { if (!signal.aborted) setState(null) },
          )
        }
        refresh()
        window.addEventListener('focus', refresh)
        window.addEventListener('agent-plus-settings', refresh)
        return () => {
          controller?.abort()
          window.removeEventListener('focus', refresh)
          window.removeEventListener('agent-plus-settings', refresh)
        }
      }, [sessionId, running, busy])
      async function change(mode) {
        setBusy(true)
        setNotice('')
        try {
          setState(await contextRequest('tool-search', undefined, { sessionId, enabled: mode === 'inherit' ? null : mode === 'on' }))
          setNotice('已保存，下轮对话生效。')
        } catch (error) {
          setNotice(error.message || '无法保存设置，请稍后重试。')
        } finally {
          setBusy(false)
        }
      }
      const mode = state?.override == null ? 'inherit' : state.override ? 'on' : 'off'
      const hint = state === undefined ? '正在读取设置…' : !state ? '暂时无法读取这项设置。'
        : !state.supported ? '当前会话不支持工具按需加载。'
        : '开启后默认按需加载 ' + state.tools.join('、') + ' 工具。'
      const hintId = namespace + '-tool-search-hint'
      return h('div', { className: 'pc-header' },
        h('div', { className: 'pc-tool-mode' },
          h('strong', null, '工具按需加载'),
          h('p', { id: hintId, className: 'pc-hint' }, hint),
          notice && h('p', { className: 'pc-hint', role: 'status' }, notice)),
        h(SettingsMenu, {
          label: '工具按需加载', describedBy: hintId, full: true, value: mode, disabled: busy || !state?.supported,
          items: [
            { id: 'inherit', label: state ? '跟随全局（' + (state.globalEnabled ? '已开启' : '已关闭') + '）' : '跟随全局' },
            { id: 'on', label: '开启' }, { id: 'off', label: '关闭' },
          ], onChange: change,
        }))
    }

    function HostButton({ variant = 'outline', ...props }) {
      const { Button } = useHostControls()
      return Button ? h(Button, { type: 'button', size: 'sm', variant, ...props })
        : h('button', { type: 'button', ...props, className: 'pc-fallback ' + (props.className || '') })
    }

    function HostDisclosure({ title, count, children, initialOpen = false, className, onOpenChange }) {
      const { DisclosureRow, IconChevronRightOutlineRegular } = useHostControls()
      const [open, setOpen] = React.useState(initialOpen)
      const total = count !== undefined && h('span', { className: 'pc-count', 'data-pending': count > 0 || undefined },
        count ? count + ' 项待审批' : '暂无待审批')
      if (!DisclosureRow) return h('details', { className, open: initialOpen,
        onToggle: onOpenChange && (event => onOpenChange(event.currentTarget.open)) },
        h('summary', null, title, total), children)
      return h(DisclosureRow, {
        className, title, open, expandable: true, expandOnRowClick: true, previewChevron: false,
        icon: IconChevronRightOutlineRegular ? h(IconChevronRightOutlineRegular) : '›',
        rowClassName: 'pc-disclosure-row', titleClassName: 'pc-disclosure-title', headerAccessory: total || undefined,
        onToggle: () => { setOpen(!open); onOpenChange?.(!open) },
      }, children)
    }

    function PersonalContextEditor() {
      const { Button, SegmentedControl } = useHostControls()
      const [files, setFiles] = React.useState(undefined)
      const [draft, setDraft] = React.useState({})
      const [saving, setSaving] = React.useState(null)
      const [notice, setNotice] = React.useState('')
      const [activeTab, setActiveTab] = React.useState(0)
      React.useEffect(() => {
        if (saving) return
        let controller
        function refresh() {
          controller?.abort()
          const { signal } = (controller = new AbortController())
          contextFiles(signal).then(
            (result) => { if (!signal.aborted) setFiles(result) },
            () => { if (!signal.aborted) setFiles((current) => current ?? null) },
          )
        }
        refresh()
        window.addEventListener('focus', refresh)
        return () => {
          window.removeEventListener('focus', refresh)
          controller?.abort()
        }
      }, [saving])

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

      const [field, title] = fields[activeTab]
      const changed = Object.hasOwn(draft, field)
      const tabId = namespace + '-tab'
      function action(variant, label, onClick, ariaLabel) {
        return h(Button || 'button', {
          ...(Button ? { variant, size: 'sm' } : { className: 'ap-context-fallback', 'data-primary': variant === 'primary' || undefined }),
          type: 'button', 'aria-label': ariaLabel, disabled: !editable || !changed, onClick,
        }, label)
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

      return h('section', { className: 'ap-context', 'aria-label': '个人上下文' },
        h('h3', null, '个人上下文'),
        h('div', { className: 'ap-context-card' },
          h('div', { className: 'ap-context-bar' },
            SegmentedControl ? h(SegmentedControl, {
              id: tabId, label: '个人上下文编辑区', value: field,
              options: fields.map(([value, label]) => ({ value, label })),
              onChange: next => setActiveTab(fields.findIndex(([key]) => key === next)),
            }) : h('div', { className: 'ap-context-tabs', role: 'tablist', 'aria-label': '个人上下文编辑区' },
              ...fields.map(([key, label], index) => h('button', {
                key, type: 'button', role: 'tab', id: tabId + '-' + key,
                'aria-selected': index === activeTab, 'aria-controls': tabId + '-' + key + '-panel',
                tabIndex: index === activeTab ? 0 : -1,
                onClick: () => setActiveTab(index),
                onKeyDown: event => navigateTabs(event, index),
              }, label)))),
          h('div', { className: 'ap-context-panels' },
            ...fields.map(([key, , hint, placeholder], index) => h('div', {
              key, className: 'ap-context-panel', role: 'tabpanel', id: tabId + '-' + key + '-panel',
              'aria-labelledby': tabId + '-' + key, 'aria-hidden': index !== activeTab, inert: index !== activeTab,
            },
              h('div', { className: 'ap-context-description' },
                h('p', { id: namespace + '-' + key + '-hint' }, hint),
                h('span', { className: 'ap-context-count' }, Array.from(value(key)).length + ' 字符')),
              h('textarea', {
                'aria-labelledby': tabId + '-' + key, 'aria-describedby': namespace + '-' + key + '-hint',
                value: value(key), rows: 5, readOnly: !editable, placeholder,
                onChange: event => edit(key, event.target.value),
              }),
            ))),
          h('div', { className: 'ap-context-bar' },
            h('p', { role: 'status' }, notice || (hasDrafts
              ? '未保存：' + fields.filter(([key]) => Object.hasOwn(draft, key)).map(([, label]) => label).join('、')
              : '新会话自动加载，已有会话手动应用。')),
            h('div', { className: 'ap-context-actions' },
              action('ghost', '撤销', () => edit(field, files.values[field])),
              action('primary', saving === field ? '保存中…' : '保存', () => void save(field, title), '保存 ' + title)))))
    }

    function PersonalContextView({ sessionId, useSession }) {
      const { Modal } = useHostControls()
      const [confirming, setConfirming] = React.useState(false)
      const running = useSession((session) => session.running)
      const openState = useSession((session) => session.openState)
      const [saving, setSaving] = React.useState(null)
      const [notice, setNotice] = React.useState('')
      const [sessionContext, setSessionContext] = React.useState(null)
      const [approvals, setApprovals] = React.useState(undefined)
      const [review, setReview] = React.useState(undefined)
      const [approvalLoadError, setApprovalLoadError] = React.useState(false)
      const [approvalNotice, setApprovalNotice] = React.useState('')
      const [skills, setSkills] = React.useState(undefined)
      const [skillReview, setSkillReview] = React.useState(undefined)
      const [skillLoadError, setSkillLoadError] = React.useState(false)
      const [skillNotice, setSkillNotice] = React.useState('')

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

      const editable = !saving
      const confirmation = '用设置中已保存的 Memory、Soul 和 User 替换当前会话快照。下次请求生效，可能需要重建提示词缓存。'
      function requestApply() {
        if (Modal) setConfirming(true)
        else if (window.confirm(confirmation)) void applyLatest()
      }
      async function applyLatest() {
        setConfirming(false)
        if (!editable || running || !sessionContext?.snapshot) return
        setSaving('apply')
        setNotice('')
        try {
          const result = await contextRequest('session?' + new URLSearchParams({ id: sessionId }), undefined, { action: 'apply' })
          setSessionContext(result)
          setNotice('已更新当前会话快照，下次请求生效。')
        } catch (error) {
          setNotice(error.message || '应用失败，请重试。')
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

      function skillItem({ id, action, skill, reason, origin, paths, target, preview, approvalPath }) {
        const button = (label, scope, primary) => h(HostButton, {
          type: 'button', variant: primary ? 'primary' : 'outline', className: primary ? 'pc-approve' : undefined, disabled: !editable,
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
          target && h(HostDisclosure, { className: 'pc-skill-body', title: '原内容' },
            h('pre', { className: 'pc-preview' }, target.before)),
          h(HostDisclosure, { className: 'pc-skill-body', title: '拟写入内容', initialOpen: true },
            h('pre', { className: 'pc-preview' }, preview ?? '无法生成预览，请核对原技能文件。')),
          h('div', { className: 'pc-actions' },
            h(HostButton, { type: 'button', disabled: !editable, onClick: () => void decideSkill(id, 'reject') }, '拒绝'),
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
            request.on_demand ? '发送消息时自动匹配召回，也可使用 memory_search 查询。' : '随新会话加载。'),
          before !== undefined && h('div', null,
            h('p', { className: 'pc-hint' }, '原条目'),
            h('p', { className: 'pc-preview' }, before),
          ),
          request.content !== undefined && h('div', null,
            h('p', { className: 'pc-hint' }, '拟写入内容'),
            h('p', { className: 'pc-preview' }, request.content),
          ),
          h('div', { className: 'pc-actions' },
            h(HostButton, { type: 'button', disabled: !editable, onClick: () => void decide(id, 'reject') }, '拒绝'),
            h(HostButton, {
              type: 'button', variant: 'primary', className: 'pc-approve', disabled: !editable,
              onClick: () => void decide(id, 'approve'),
            }, '批准'),
          ),
        )
      }

      const sessionHint = sessionContext?.agent?.direct
        ? '当前会话直接使用所选智能体的角色说明和记忆，每次请求读取该智能体最新保存的内容。'
        : sessionContext?.mode === 'locked'
          ? (sessionContext.agent ? agentInjectionLabels : injectionLabels)[sessionContext.injection]
          : ({
              waiting: sessionContext?.agent
                ? '首次发送消息时加载该智能体已保存的角色说明和记忆。'
                : '首次发送消息时读取已保存的 Soul、User 和常驻 Memory，生成此会话的个人上下文快照。',
              error: '暂时无法读取会话状态。'
            }[sessionContext?.mode] ?? '正在读取会话状态…')

      return h('div', { className: namespace },
        h('style', null, styles),
        h('header', null,
          h('h2', null, '个人上下文'),
          h('p', { className: 'pc-hint' }, sessionContext?.agent ? '角色和记忆由该智能体独立管理。' : '在「设置 → Agent Plus → 个人上下文」编辑默认内容。'),
        ),
        h('div', { className: 'pc-card' },
          h('div', { className: 'pc-info' },
            h('strong', null, sessionContext?.agent ? h(React.Fragment, null,
              agentAvatar(sessionContext.agent.avatar, 14), ' ', sessionContext.agent.name, ' · ',
              sessionContext.agent.direct ? '当前会话' : sessionContext.agent.auxiliary ? '任务会话' : '固定会话') : '当前会话'),
            h('p', { className: 'pc-hint', role: 'status' }, sessionHint),
            sessionContext?.mode === 'locked' && sessionContext.agent?.enabled && !sessionContext.agent.direct &&
              h('p', { className: 'pc-hint' }, '修改角色或记忆后，可以点击下方按钮在下一次请求时应用，或等待上下文压缩后重新加载。'),
            ['locked', 'waiting'].includes(sessionContext?.mode) && h('p', { className: 'pc-hint' },
              '启用记忆检索后，发送消息即自动匹配相关按需记忆。'),
            sessionContext?.agent?.refreshPending && h('p', { className: 'pc-hint' }, '已有更改待应用。'),
            sessionContext?.agent?.enabled && !sessionContext.agent.direct && h(HostButton, { type: 'button', onClick: async () => {
              try {
                await contextRequest('agents', undefined, { action: 'refresh', id: sessionContext.agent.id })
                setNotice('下次请求将应用最新角色说明和记忆。')
              } catch (error) {
                setNotice(error.message)
              }
            } }, '下次请求应用角色与记忆'),
            sessionContext?.agent && notice && h('p', { className: 'pc-hint', role: 'status' }, notice),
          ),
          h(SessionToolSearch, { sessionId, running }),
          h(HostDisclosure, { className: 'pc-approvals', title: '记忆写入审批', count: approvals?.length },
            h('div', { className: 'pc-approval-body' },
              h('p', { className: 'pc-hint' }, '批准后写入文件，供个人助手的新会话使用。'),
              review && h(ReviewSummary, { review }),
              approvalLoadError && h('p', { className: 'pc-hint', role: 'status' }, '暂时无法刷新待审批列表。'),
              h('p', { className: 'pc-hint', role: 'status', hidden: !approvalNotice }, approvalNotice),
              approvals?.length
                ? h('ul', { className: 'pc-proposals' }, ...approvals.map(approvalItem))
                : !approvalLoadError && h('p', { className: 'pc-hint' }, approvals ? '暂无待审批变更。' : '正在读取待审批变更…'),
            ),
          ),
          h(HostDisclosure, { className: 'pc-approvals', title: '技能审批', count: skills?.length },
            h('div', { className: 'pc-approval-body' },
              h('p', { className: 'pc-hint' }, '开启后台生成技能后，工具调用达到阈值（默认 5 次）会自动复盘。可用 /learn 主动生成 SKILL.md 草稿，批准后保存为项目技能或个人技能。'),
              skillReview && h(ReviewSummary, { review: skillReview, label: '技能复盘' }),
              skillLoadError && h('p', { className: 'pc-hint', role: 'status' }, '暂时无法刷新技能提议。'),
              h('p', { className: 'pc-hint', role: 'status', hidden: !skillNotice }, skillNotice),
              skills?.length
                ? h('ul', { className: 'pc-proposals' }, ...skills.map(skillItem))
                : !skillLoadError && h('p', { className: 'pc-hint' }, skills ? '暂无技能提议。' : '正在读取技能提议…'),
            ),
          ),
        ),
        Modal && confirming && h(Modal, {
          open: true, title: '应用最新上下文？', closeLabel: '关闭', description: confirmation,
          onClose: () => setConfirming(false),
          footer: h(React.Fragment, null,
            h(HostButton, { 'data-modal-autofocus': true, onClick: () => setConfirming(false) }, '取消'),
            h(HostButton, { variant: 'primary', disabled: !!running || !editable || !sessionContext?.snapshot, onClick: applyLatest }, '应用')),
        }),
        sessionContext?.snapshot && h('section', { className: 'pc-snapshot', 'aria-label': '当前会话快照' },
          h('div', { className: 'pc-header' },
            h('h3', null, '当前会话快照', h('span', { className: 'pc-hint' }, ' · 只读')),
            h(HostButton, { disabled: !!running || !editable, onClick: requestApply },
              saving === 'apply' ? '应用中…' : '应用最新上下文')),
          (notice || running) && h('p', { className: 'pc-hint', role: 'status' }, notice || '会话空闲后可应用最新上下文。'),
          h('div', { className: 'pc-card' },
            'legacyText' in sessionContext.snapshot
              ? h('pre', null, sessionContext.snapshot.legacyText || '未加载个人上下文')
              : fields.map(([key, label]) => h('div', { key },
                h('strong', null, label), sessionContext.snapshot[key]
                  ? h('pre', null, sessionContext.snapshot[key])
                  : h('p', { className: 'pc-hint' }, '未设置'))))),
      )
    }

    function useVisiblePanel(active) {
      const [visible, setVisible] = React.useState(!document.hidden)
      React.useEffect(() => {
        const update = () => setVisible(!document.hidden)
        document.addEventListener('visibilitychange', update)
        update()
        return () => document.removeEventListener('visibilitychange', update)
      }, [])
      return active && visible
    }

    const agentStyles = `
      .ap-agents {
        --ink:var(--dsw-alias-label-primary,CanvasText);
        --muted:var(--dsw-alias-label-tertiary,GrayText);
        --line:var(--dsw-alias-border-l3,color-mix(in srgb,currentColor 15%,transparent));
        --hover:var(--dsw-alias-interactive-bg-hover,color-mix(in srgb,currentColor 6%,transparent));
        --radius:var(--dsw-radius-md,10px);
        display:flex; width:100%; height:100%; min-width:0; min-height:0; overflow:hidden; container-type:inline-size;
        color:var(--ink); background:var(--dsw-alias-bg-base,Canvas); font-size:14px; line-height:1.6;
      }
      .ap-agents * { box-sizing:border-box; min-width:0; }
      .ap-agents .ag-body > [hidden] { display:none; }
      .ap-agents :is(p,ul,h2,h3) { margin:0; }
      .ap-agents :is(button,input,textarea,select) { font:inherit; color:inherit; background:transparent; }
      .ap-agents button { display:inline-flex; align-items:center; justify-content:center; gap:6px; min-height:32px;
        border:.5px solid var(--line); border-radius:var(--radius); padding:4px 12px; cursor:pointer; font-size:13px; }
      .ap-agents button:disabled { opacity:.35; cursor:default; }
      .ap-agents button:enabled:hover,.ap-agents button[aria-pressed=true] { background:var(--hover); color:var(--ink); }
      .ap-agents :is(button,input,textarea,select,summary):focus-visible { outline:2px solid var(--dsw-alias-brand-primary,Highlight); outline-offset:1px; }
      .ap-agents .ag-primary { color:var(--dsw-alias-label-primary-foreground,Canvas); background:var(--ink); border:none; }
      .ap-agents .ag-primary:enabled:hover { color:var(--dsw-alias-label-primary-foreground,Canvas); background:var(--ink); opacity:.85; }
      .ap-agents .ag-plain { border:0; }
      .ap-agents .ag-scroll { flex:1; min-height:0; overflow:auto; scrollbar-gutter:stable; --dsh-scrollbar-width:9px; }
      .ap-agents .ag-content { --pad:clamp(24px,4vw,48px); margin:auto; max-width:calc(960px + 2 * var(--pad)); padding:0 var(--pad) 48px; }
      .ap-agents .ag-heading,.ap-agents .ag-bar,.ap-agents .ag-group>label,.ap-agents .ag-footer,.ap-agents .pc-actions {
        display:flex; align-items:center; justify-content:space-between; gap:10px; }
      .ap-agents .ag-heading { padding-top:28px; margin-bottom:24px; }
      [data-platform=darwin] .ap-agents .ag-heading { padding-top:calc(28px + var(--dsh-frame-top-clearance,0px)); }
      .ap-agents h2 { font-size:20px; font-weight:500; line-height:28px; }
      .ap-agents .ag-tabs { display:flex; flex-wrap:wrap; gap:8px 12px; margin-bottom:14px; }
      .ap-agents .ag-tabs button { border:0; border-radius:var(--dsw-radius-sm,6px); min-height:28px; padding:0 10px; font-size:14px; }
      .ap-agents .ag-tabs button[aria-pressed=false],.ap-agents .ag-close,.ap-agents .ag-search,.ap-agents .ag-row svg,.ap-agents .ag-empty { color:var(--muted); }
      .ap-agents .ag-search { display:flex; align-items:center; gap:8px; padding:0 10px; height:36px; border:.5px solid var(--line);
        border-radius:var(--radius); margin-bottom:16px; }
      .ap-agents svg { flex:none; }
      .ap-agents .ag-search input, .ap-agents .ag-search input:focus-visible { flex:1; border:0; outline:none; padding:0; color:var(--ink); }
      .ap-agents .ag-search:focus-within { border-color:var(--muted); }
      .ap-agents ::placeholder { color:var(--muted); }
      .ap-agents .ag-list { list-style:none; padding:0; display:grid; gap:2px; }
      .ap-agents .ag-row { width:100%; justify-content:start; align-items:start; gap:12px; text-align:start; padding:8px;
        font-size:14px; border:none; border-radius:var(--dsw-radius-lg,12px); }
      .ap-agents .pc-actions button[aria-pressed=true] { color:var(--dsw-color-primary,#4584d6); background:color-mix(in srgb,currentColor 11%,transparent); }
      .ap-agents .ag-row svg { margin-top:4px; }
      .ap-agents .ag-row strong,.ap-agents .ag-row small,.ap-agents .ag-bar h3 { display:block; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
      .ap-agents .ag-row strong { font-weight:500; line-height:23px; }
      .ap-agents .ag-row small,.ap-agents .pc-hint { color:var(--muted); font-size:13px; line-height:21px; margin-top:2px; }
      .ap-agents .ag-empty { text-align:center; padding:48px 12px; }
      .ap-agents .ag-empty svg { margin:0 auto 12px; display:block; }
      .ap-agents .ag-models { scroll-margin-top:16px; }
      .ap-agents .ag-panel { display:flex; flex-direction:column; flex:0 0 47%; border-left:.5px solid var(--dsw-alias-border-l4,var(--line));
        --gutter:24px; overflow-wrap:anywhere; }
      .ap-agents .ag-bar { min-height:52px; padding:12px var(--gutter); flex-shrink:0; }
      .ap-agents .ag-title { display:flex; align-items:center; gap:12px; flex:1; min-width:0; }
      .ap-agents .ag-title-icon { display:grid; place-items:center; flex:none; width:28px; height:28px;
        border:1px solid var(--line); border-radius:var(--radius); background:var(--hover); color:var(--ink); }
      .ap-agents .ag-close { width:32px; padding:0; margin-right:-10px; flex:none; }
      .ap-agents h3 { font-size:14px; font-weight:500; }
      .ap-agents .ag-bar h3 { font-size:16px; font-weight:600; line-height:1.35; }
      .ap-agents .ag-detail-tabs { position:relative; z-index:1; flex:none; padding:0 var(--gutter);
        background:var(--dsw-alias-bg-base,Canvas); border-bottom:1px solid color-mix(in srgb,var(--ink) 22%,transparent); }
      .ap-agents .ag-detail-tabs::after { content:""; position:absolute; top:100%; left:0; right:0; height:8px;
        background:linear-gradient(to bottom,rgb(0 0 0 / 11%),transparent); opacity:.6;
        pointer-events:none; transition:opacity 140ms ease; }
      .ap-agents .ag-detail-tabs[data-scrolled=true]::after { opacity:1; }
      .ap-agents .ag-detail-tabs .ag-tabs { margin:0 0 -1px; gap:24px; }
      .ap-agents .ag-detail-tabs .ag-tabs button { position:relative; min-height:44px; padding:0 2px; border-radius:0;
        border-bottom:2px solid transparent; background:transparent; color:var(--muted); font-size:14px; font-weight:500; }
      .ap-agents .ag-detail-tabs .ag-tabs button:hover { background:transparent; color:var(--ink); }
      .ap-agents .ag-detail-tabs .ag-tabs button[aria-selected=true] { color:var(--dsw-alias-state-business-primary,var(--ink));
        border-bottom-color:var(--dsw-alias-state-business-primary,var(--ink)); font-weight:600; }
      @media (prefers-reduced-motion:reduce) { .ap-agents .ag-detail-tabs::after { transition:none; } }
      .ap-agents .ag-body { padding:24px var(--gutter); scrollbar-gutter:auto; }
      .ap-agents .pc-agent-details,.ap-agents .pc-agent-field { display:grid; gap:12px; align-content:start; }
      .ap-agents .ag-form { gap:20px; }
      .ap-agents .ag-avatars { border:0; margin:0; padding:0; }
      .ap-agents .ag-avatars legend { padding:0; margin-bottom:8px; }
      .ap-agents .ag-avatar-options { display:flex; flex-wrap:wrap; gap:8px; }
      .ap-agents .ag-avatar-options button { min-width:42px; min-height:42px; padding:6px; }
      .ap-agents .ag-avatar-options button[aria-pressed=true] { border-color:var(--ink); }
      .ap-agents .pc-agent-field { gap:8px; }
      .ap-agents .pc-agent-field :is(input,textarea,select),.ap-agents .pc-actions select {
        width:100%; border:.5px solid var(--line); border-radius:var(--radius); padding:5px 10px; min-height:33px; }
      .ap-agents .pc-agent-field textarea { resize:vertical; padding:12px; line-height:24px; border-radius:14px; }
      .ap-agents .ag-group,.ap-agents .pc-session-row { border:.5px solid var(--line); border-radius:14px; padding:0 12px; }
      .ap-agents .ag-group>label { min-height:48px; }
      .ap-agents .ag-group>label+label { border-top:.5px solid var(--line); }
      .ap-agents .ag-group select { max-width:65%; text-align:end; text-overflow:ellipsis; appearance:auto; border:none; cursor:pointer; }
      .ap-agents .ag-group select:disabled { cursor:default; opacity:.72; }
      .ap-agents input[type=checkbox] { appearance:auto; accent-color:var(--ink); }
      .ap-agents .pc-session-row { padding-block:12px; }
      .ap-agents .pc-session-row>*+* { margin-top:10px; }
      .ap-agents summary { cursor:pointer; }
      .ap-agents .pc-preview { white-space:pre-wrap; }
      .ap-agents .ag-footer,.ap-agents .pc-actions { justify-content:flex-end; flex-wrap:wrap; }
      .ap-agents .ag-footer { flex-shrink:0; border-top:.5px solid var(--line); padding:20px var(--gutter); }
      .ap-agents .ag-footer-main { margin-left:auto; }
      .ap-agents .ag-message { background:var(--hover); padding:10px 12px; border-radius:var(--radius); margin-bottom:16px; }
      @container (max-width:760px) {
        .ap-agents .ag-scroll:has(+ .ag-panel) { display:none; }
        .ap-agents .ag-panel { flex:1; border:0; --gutter:20px; }
        .ap-agents .ag-content { --pad:20px; }
        [data-platform=darwin] .ap-agents .ag-bar { padding-top:calc(12px + var(--dsh-frame-top-clearance,0px)); }
      }
      @media (forced-colors:active) { .ap-agents button[aria-pressed=true] { outline:1px solid Highlight; } }
    `

    const roleIcons = [
      ['agent', '通用', 'M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM5 21v-2a6 6 0 0 1 6-6h2a6 6 0 0 1 6 6v2'],
      ['code', '开发', 'm8 6-6 6 6 6m8-12 6 6-6 6M14 4l-4 16'],
      ['review', '审查', 'M13 3H6v18h12V8Zm0 0v5h5m-9 6 2 2 4-4'],
      ['research', '研究', 'M16 10a6 6 0 1 1-12 0 6 6 0 0 1 12 0Zm-2 4 6 6'],
      ['write', '写作', 'm4 20 4-1 12-12-3-3L5 16Zm11-14 3 3'],
      ['schedule', '日程', 'M4 6h16v14H4zM8 4v4m8-4v4M4 10h16m-12 5h2m4 0h2'],
      ['workflow', '流程', 'M9 3h6v5H9zm-6 13h6v5H3zm12 0h6v5h-6zM12 8v4m-6 4v-4h12v4'],
    ]
    const legacyRoleIcons = new Map([['💻', 'code'], ['🔎', 'research'], ['✍️', 'write'], ['📅', 'schedule']])

    function agentAvatar(value, size = 20) {
      const name = legacyRoleIcons.get(value) ?? (value?.startsWith('svg:') ? value.slice(4) : '')
      if (roleIcons.some(([key]) => key === name)) return agentIcon(name, size)
      if (!value || name) return agentIcon('agent', size)
      return h('span', { 'aria-hidden': true, style: { maxWidth: 40, overflow: 'hidden', whiteSpace: 'nowrap' } }, value)
    }

    function agentIcon(name, size = 16) {
      const paths = {
        add: 'M12 4v16M4 12h16', close: 'M5 5l14 14M5 19L19 5',
        search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6',
      }
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
        style: { verticalAlign: 'middle', flexShrink: 0 } }, h('path', { d: paths[name] ?? roleIcons.find(([key]) => key === name)?.[2] }))
    }

    function AgentModelPicker({ loadModels, cliModels, onConnect, form, setForm, selected, pending }) {
      const [expanded, setExpanded] = React.useState(false)
      const [connecting, setConnecting] = React.useState(false)
      const [connectionError, setConnectionError] = React.useState('')
      const request = React.useRef(null)
      const external = cliBackend(form.backend)
      const cached = cliModels?.[external?.id] ?? []
      function switchBackend(backend) {
        request.current?.abort()
        setForm({ ...form, backend: backend?.id ?? '', provider: '', model: '', reasoningEffort: '', resetModel: !backend && !!selected })
        setConnecting(false)
        setConnectionError('')
      }
      React.useEffect(() => () => request.current?.abort(), [])
      async function connect() {
        request.current?.abort()
        const controller = request.current = new AbortController()
        setConnecting(true)
        setConnectionError('')
        try {
          const result = await contextRequest(external.slug, controller.signal, { action: 'connect' })
          if (!controller.signal.aborted) {
            onConnect(external.id, result.models)
          }
        } catch (failure) {
          if (!controller.signal.aborted) setConnectionError(failure.message)
        } finally {
          if (!controller.signal.aborted) setConnecting(false)
        }
      }
      const container = React.useRef(null)
      const [catalog, setCatalog] = React.useState(null)
      const [revision, setRevision] = React.useState(0)
      const [loading, setLoading] = React.useState(false)
      const [error, setError] = React.useState(false)
      React.useEffect(() => {
        if (!expanded) return
        let active = true
        setLoading(true)
        setError(false)
        Promise.resolve().then(loadModels).then(result => {
          if (active) setCatalog(result)
        }).catch(() => {
          if (active) setError(true)
        }).finally(() => {
          if (active) setLoading(false)
        })
        return () => { active = false }
      }, [expanded, revision, loadModels])

      React.useEffect(() => {
        if (expanded && !loading && (catalog || error)) container.current?.scrollIntoView?.({ block: 'start' })
      }, [expanded, loading, catalog, error])

      const groups = (catalog?.groups ?? []).filter(group => !cliBackend(group.id) && group.id !== 'agent-plus-agents')
      for (const backend of cliBackends) {
        const models = cliModels?.[backend.id] ?? []
        groups.push({ ...backend, models })
      }
      const provider = groups.find(group => group.id === form.provider)
      const model = provider?.models.find(item => item.id === form.model)
      const efforts = model?.reasoning?.efforts ?? []
      const current = form.model ? [provider?.name || form.provider, model?.name || form.model].join(' / ') : '默认模型'
      const availableGroups = groups.filter(group => cliBackend(group.id) === external && group.models.length)
      function choose(providerId, modelId) {
        if (form.provider === providerId && form.model === modelId && modelId) return
        setForm({ ...form, provider: providerId, model: modelId, reasoningEffort: '', resetModel: !modelId && !!selected })
      }
      const modelValue = (providerId, modelId) => JSON.stringify([providerId, modelId])
      const selectedValue = form.model && cliBackend(form.provider) === external
        ? modelValue(form.provider, form.model) : !external && !form.model ? '' : 'unselected'
      const selectedInCatalog = availableGroups.some(group => group.id === form.provider &&
        group.models.some(item => item.id === form.model))

      return h('details', { ref: container, className: 'pc-session-row ag-models', onToggle: event => setExpanded(event.currentTarget.open) },
        h('summary', null, '模型设置', h('span', { className: 'pc-hint' }, ' · ', current)),
        expanded && h(React.Fragment, null,
          h('label', { className: 'pc-agent-field' }, '执行后端',
            h('select', { 'aria-label': '执行后端', value: external?.id ?? '', disabled: pending,
              onChange: event => switchBackend(cliBackend(event.target.value)) },
              h('option', { value: '' }, 'DSH 原生模型'),
              ...cliBackends.map(backend => h('option', { key: backend.id, value: backend.id }, backend.name)))),
          external && h('p', { className: 'pc-hint' },
            '使用本机 ' + external.account + ' 登录。每个会话使用独立线程，发送新文本、角色、个人上下文和工具结果。'),
          external && h('div', { className: 'pc-actions' },
            h('button', { type: 'button', disabled: connecting || pending, onClick: connect },
              connecting ? '正在连接…' : (cached.length ? '重新连接 ' : '连接 ') + external.label),
            cached.length > 0 && h('span', { className: 'pc-hint', role: 'status' },
              external.account + ' · ' + cached.length + ' 个模型')),
          external && connectionError && h('p', { role: 'alert' }, connectionError),
          !external && h('div', { className: 'pc-actions' },
            h('button', { type: 'button', disabled: loading, onClick: () => setRevision(value => value + 1) }, '刷新')),
          !external && loading && h('p', { role: 'status', className: 'pc-hint' }, '正在读取模型列表…'),
          !external && error && h('p', { role: 'alert' }, '模型列表读取失败，请刷新重试。'),
          !external && !loading && !error && catalog?.failures?.length > 0 && h('p', { className: 'pc-hint' },
            '部分供应商加载失败：', catalog.failures.map(entry => entry.name || entry.id).join('、')),
          !loading && !error && catalog && form.model && !model && h('p', { className: 'pc-hint' }, '已保存的模型不在当前列表中。可刷新或选择其他模型。'),
          h('label', { className: 'pc-agent-field' }, '选择模型',
            h('select', { value: selectedValue, disabled: pending || (external && !availableGroups.length),
              'aria-label': '选择模型', onChange: event => {
                if (event.target.value === '') choose('', '')
                else choose(...JSON.parse(event.target.value))
              } },
              selectedValue === 'unselected' && h('option', { value: 'unselected', disabled: true }, '请选择模型'),
              !external && h('option', { value: '' }, '默认模型' +
                (catalog?.default ? ' · ' + [catalog.default.provider, catalog.default.model].join(' / ') : '')),
              selectedValue !== '' && selectedValue !== 'unselected' && !selectedInCatalog &&
                h('option', { value: selectedValue, disabled: true }, current + '（已选模型）'),
              ...availableGroups.map(group => h('optgroup', { key: group.id,
                label: group.name + (group.id !== group.name ? ' · ' + group.id : '') },
                ...group.models.map(item => h('option', { key: item.id, value: modelValue(group.id, item.id) },
                  item.name || item.id)))))),
          !availableGroups.length && !loading && !error && h('p', { className: 'pc-hint' },
            external ? '请连接本机 ' + external.label + '，读取可用模型。' : '暂无可用模型，请先在 DSH 设置中配置模型。'),
          (efforts.length > 0 || form.reasoningEffort) && h('label', { className: 'pc-agent-field' }, '推理等级',
            h('select', { 'aria-label': '推理等级', disabled: pending, value: form.reasoningEffort,
              onChange: event => setForm({ ...form, reasoningEffort: event.target.value }) },
            h('option', { value: '' }, '模型默认'),
            form.reasoningEffort && !efforts.some(entry => entry.id === form.reasoningEffort) &&
              h('option', { value: form.reasoningEffort }, form.reasoningEffort + '（已保存）'),
            ...efforts.map(entry => h('option', { key: entry.id, value: entry.id }, entry.name)))),
          selected?.currentModel && h('p', { className: 'pc-hint' }, '固定会话当前模型 · ',
            [selected.currentModel.provider, selected.currentModel.model, selected.currentModel.reasoningEffort].filter(Boolean).join(' / ')),
          selected && h('p', { className: 'pc-hint' }, form.resetModel ? '保存后恢复默认模型。已有任务会话保留各自的模型。' : '已有任务会话保留各自的模型。')))
    }

    function useAgentStatuses() {
      const visible = useVisiblePanel(true)
      const [data, setData] = React.useState(null)
      const [failure, setFailure] = React.useState('')
      React.useEffect(() => {
        if (!visible) return
        const controller = new AbortController()
        const { signal } = controller
        let timer
        async function update() {
          try {
            const value = await contextRequest('agents', signal, { action: 'statuses' })
            if (!signal.aborted) {
              setData(value)
              setFailure('')
            }
          } catch (error) {
            if (!signal.aborted) setFailure(error.message)
          } finally {
            if (!signal.aborted) timer = setTimeout(update, 5000)
          }
        }
        void update()
        return () => { controller.abort(); clearTimeout(timer) }
      }, [visible])
      return [data, failure]
    }

    function ManagedAgentsView({ openSession, loadModels, initialAgent, onOpened }) {
      const requested = React.useRef(initialAgent)
      const [catalog, setCatalog] = React.useState(null)
      const [selected, setSelected] = React.useState(null)
      const [form, setForm] = React.useState(null)
      const [pending, setPending] = React.useState(false)
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [filter, setFilter] = React.useState('已开启')
      const [query, setQuery] = React.useState('')
      const [page, setPage] = React.useState('基本信息')
      const [detailScrolled, setDetailScrolled] = React.useState(false)
      const formId = React.useId()
      const opener = React.useRef(null)
      const createButton = React.useRef(null)
      const body = React.useRef(null)
      const memoryDirty = React.useRef(false)
      React.useEffect(() => {
        if (!body.current) return
        body.current.scrollTop = 0
        setDetailScrolled(false)
        if (!selected) body.current.querySelector('input')?.focus()
        else body.current.focus({ preventScroll: true })
      }, [selected?.id, Boolean(form)])
      React.useEffect(() => {
        if (body.current) body.current.scrollTop = 0
        setDetailScrolled(false)
      }, [page, error, notice])
      const initial = { name: '', role: '', prompt: '', avatar: '', deny: [], nativeAccess: 'full', imTargetsText: '', backend: '',
        enabled: true, provider: '', model: '', reasoningEffort: '' }

      const show = async (id, signal) => {
        const item = await contextRequest('agents', signal, { action: 'detail', id })
        if (signal?.aborted) return
        setSelected(item)
        if (signal) setFilter(item.archived ? '已归档' : item.enabled ? '已开启' : '已停用')
        setForm({ ...item, prompt: item.prompt ?? item.role, avatar: item.avatar ?? '', deny: item.deny ?? [], provider: item.model?.provider ?? '', model: item.model?.model ?? '',
          reasoningEffort: item.model?.reasoningEffort ?? '', nativeAccess: item.nativeAccess ?? 'full', backend: cliBackend(item.model?.provider)?.id ?? '',
          imTargetsText: (item.imTargets ?? []).join('\n') })
      }

      async function load(signal) {
        setCatalog(await contextRequest('agents', signal))
      }

      React.useEffect(() => {
        const controller = new AbortController()
        load(controller.signal).then(async () => {
          if (!controller.signal.aborted && requested.current) {
            onOpened()
            await show(requested.current, controller.signal)
          }
        }).catch(error => { if (!controller.signal.aborted) setError(error.message) })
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
        const { nativeAccess } = form
        const hadFullCliAccess = cliBackend(selected?.model?.provider) && selected.nativeAccess === 'full'
        if (cliBackend(form.backend) && nativeAccess === 'full' && !hadFullCliAccess && !window.confirm(
          '为此智能体开启 CLI 原生全权限？原生工具可直接读写文件、运行命令并使用本机配置，绕过 DSH 工具开关和桥接审批。通过 DSH 桥接的调用仍受 DSH 审批和权限设置限制。此设置也适用于任务自动派发。'
        )) return
        await act(async () => {
          const { name, role, provider, model, reasoningEffort } = form
          const choice = provider.trim() || model.trim() || reasoningEffort.trim()
            ? { provider: provider.trim(), model: model.trim(), ...(reasoningEffort.trim() && { reasoningEffort: reasoningEffort.trim() }) }
            : null
          const result = await contextRequest('agents', undefined, { name, role, prompt: form.prompt, avatar: form.avatar, deny: form.deny, nativeAccess, model: choice,
            imTargets: imTargetValues(), ...(selected
            ? { action: 'edit', id: selected.id, version: selected.version, enabled: form.enabled,
                ...(selected.enabled && !form.enabled && { pauseTasks: !!form.pauseTasks }),
                ...(!selected.enabled && form.enabled && { resumeTasks: !!form.resumeTasks }),
                ...(form.resetModel && !choice && { resetModel: true }) }
            : { action: 'create' }) })
          await load()
          await show(result.id)
          if (filter !== '全部') setFilter(form.enabled ? '已开启' : '已停用')
          if (!selected) setQuery('')
          setNotice(result.warning || (selected ? '已保存更改。' : '已创建智能体。'))
        })
      }

      function field(key, label, options = {}) {
        const { area, ...attributes } = options
        return h('label', { className: 'pc-agent-field' }, label,
          h(area ? 'textarea' : 'input', { ...attributes, value: form[key],
            onChange: event => setForm({ ...form, [key]: event.target.value }) }))
      }

      function tabs(label, options, value, change) {
        return h('div', { className: 'ag-tabs', role: 'group', 'aria-label': label },
          ...options.map(option => h('button', { key: option, type: 'button', 'aria-pressed': option === value,
            onClick: () => change(option) }, option)))
      }

      function discard() {
        const unsaved = form && (form.resetModel || form.prompt !== (selected?.prompt ?? selected?.role ?? '') ||
          form.imTargetsText !== (selected?.imTargets ?? []).join('\n') ||
          form.nativeAccess !== (selected?.nativeAccess ?? initial.nativeAccess) ||
          form.avatar !== (selected?.avatar ?? '') || JSON.stringify(form.deny) !== JSON.stringify(selected?.deny ?? []) || ['name', 'role', 'enabled'].some(key => form[key] !== (selected ?? initial)[key])
          || ['provider', 'model', 'reasoningEffort'].some(key => form[key] !== (selected?.model?.[key] ?? '')))
        return !(unsaved || memoryDirty.current) || window.confirm('放弃未保存的更改？')
      }

      function close() {
        if (pending || !discard()) return
        setSelected(null)
        setForm(null)
        setError('')
        setNotice('')
        window.requestAnimationFrame(() => (opener.current?.isConnected ? opener.current : createButton.current)?.focus())
      }

      function select(event, item) {
        if (pending || (item && selected?.id === item.id) || !discard()) return
        opener.current = event.currentTarget
        act(async () => {
          if (item) await show(item.id)
          else {
            setSelected(null)
            setForm({ ...initial })
          }
          setPage('基本信息')
        })
      }

      const templates = [
        ['研究助手', 'svg:research', '资料检索与行业研究', '先明确研究范围。优先核对一手资料，为结论注明来源，区分事实和推测。'],
        ['编程助手', 'svg:code', '开发、测试与代码审查', '阅读相关实现和测试，保持改动聚焦，说明验证结果和剩余风险。'],
        ['写作助手', 'svg:write', '润色与内容创作', '确认目标读者，保留原意和关键事实，使用清晰、自然的表达。'],
        ['日程助手', 'svg:schedule', '整理日程和行动项', '核对时区、截止时间与参与人，执行外部操作前先确认。'],
      ]
      function lifecycle(action) {
        if (!discard()) return
        if (action === 'archive' && !window.confirm('归档会停用智能体。关联任务仍会运行，如需暂停请先在停用时勾选暂停任务。')) return
        if (action === 'delete' && !window.confirm('永久删除智能体？保留本地记忆文件和原会话记录，原会话将无法继续运行。')) return
        act(async () => {
          const result = await contextRequest('agents', undefined, { action, id: selected.id, version: selected.version })
          await load()
          setQuery('')
          setPage('基本信息')
          if (result.deleted) { setSelected(null); setForm(null); return }
          setFilter(result.archived ? '已归档' : result.enabled ? '已开启' : '已停用')
          await show(result.id)
          if (action === 'copy') setNotice('已复制配置。副本默认启用 CLI 原生全权限，IM 目标需重新授权，拥有独立的会话、记忆和任务。')
        })
      }
      function nativePermissions() {
        if (!cliBackend(form.backend)) return null
        return h('div', null,
          h('p', { id: formId + '-native-access', className: 'pc-hint' }, form.nativeAccess === 'full'
            ? '默认启用 CLI 原生全权限，允许原生工具直接读写文件和运行命令。DSH 工具开关与审批仍控制桥接调用。'
            : '当前限制 Codex、Claude Code 和 Antigravity 的原生工具。DSH 桥接工具仍按会话权限和审批设置运行。'),
          h('div', { className: 'ag-group' }, h('label', null, '允许 CLI 原生全权限',
            h('input', { type: 'checkbox', disabled: pending, checked: form.nativeAccess === 'full',
              'aria-describedby': formId + '-native-access',
              onChange: event => { setNotice(''); setForm({ ...form, nativeAccess: event.target.checked ? 'full' : 'restricted' }) } }))))
      }

      function permissions() {
        const defaults = { web_search: '联网搜索', web_fetch: '网页读取', read: '文件读取', write: '文件写入',
          edit: '文件编辑', apply_patch: '应用补丁', bash: 'Bash 终端', pwsh: 'PowerShell', subagent: '子智能体',
          skill: '调用技能', agent_session_search: '智能体历史检索', memory_search: '记忆检索', memory: '记忆提议（需审批）',
          agent_delegate: '发起委派', agent_im_targets: '查看 IM 投递目标', agent_im_send: 'IM 消息投递', 'mcp:*': '所有 MCP 服务' }
        const tools = [...new Set([...Object.keys(defaults), ...(selected?.tools ?? []), ...form.deny])]
        const missingSearch = [selected.chatSearch === false && '当前对话',
          selected.primarySearch === false && '固定会话'].filter(Boolean)
        const servers = tools.map(name => /^mcp__(.+?)__/.exec(name)?.[1]).filter(Boolean)
        function group(title, keys) {
          if (!keys.length) return null
          return h('div', null, h('h3', null, title), h('div', { className: 'ag-group' },
            ...[...new Set(keys)].map(key => h('label', { key, style: { overflowWrap: 'anywhere' } },
              defaults[key] ?? key.replace(/^(skill|mcp):/, ''),
              h('input', { type: 'checkbox', disabled: pending, checked: !form.deny.includes(key),
                onChange: e => setForm({ ...form, deny: e.target.checked ? form.deny.filter(k => k !== key) : [...form.deny, key] }) })))))
        }
        return h('div', { className: 'pc-agent-details' },
          nativePermissions(),
          imDelivery(),
          h('p', { className: 'pc-hint' }, '关闭后禁止调用对应工具，包含子智能体。开启仍受宿主和预设限制。工具开关不会限制终端等其他途径。打开固定会话后可读取更多工具。'),
          missingSearch.length > 0 && !form.deny.includes('web_search') && h('p', { className: 'pc-hint' },
            missingSearch.join('和') + '的联网搜索服务尚未就绪。请在 DSH 设置中选择可用的搜索服务并检查凭据。网页读取可单独使用。'),
          form.provider === 'agent-plus-antigravity' && h('p', { className: 'pc-hint' },
            '推理等级随 agy 模型选择。DSH 桥接工具的文本结果会发送给 Antigravity。'),
          group('工具', tools.filter(k => !k.startsWith('skill:') && !k.startsWith('mcp:'))),
          group('技能', [...(selected.skills ?? []).map(k => 'skill:' + k), ...form.deny.filter(k => k.startsWith('skill:'))]),
          group('MCP 服务', ['mcp:*', ...servers.map(k => 'mcp:' + k), ...form.deny.filter(k => k.startsWith('mcp:'))]))
      }

      function imDelivery() {
        const targets = imTargetValues()
        const available = (selected?.availableImTargets ?? catalog?.availableImTargets ?? []).filter(target => !targets.includes(target))
        const imAvailable = selected?.imAvailable ?? catalog?.imAvailable
        return h('div', { className: 'pc-agent-details' },
          h('h3', null, 'IM 投递'),
          h('p', { className: 'pc-hint', id: formId + '-im-help' }, '保存后授权此智能体主动向这些 IM 聊天发送消息。每行填写一个机器人 ID|聊天 ID，移除并保存即可撤销。目标需已获得 DSH 的发送授权。'),
          !imAvailable && h('p', { className: 'pc-hint' }, 'IM 服务尚未就绪。已有目标仍可移除，新目标需要先启用 DSH 原生 IM 服务。'),
          available.length > 0 && h('label', { className: 'pc-agent-field' }, '添加已授权的聊天',
            h('select', { value: '', disabled: pending || targets.length >= 20, onChange: event => {
              setForm({ ...form, imTargetsText: [...targets, event.target.value].join('\n') }); setNotice('')
            } }, h('option', { value: '', disabled: true }, '选择 IM 聊天'), ...available.map(target => h('option', { key: target, value: target }, target)))),
          h('label', { className: 'pc-agent-field' }, '授权的 IM 投递目标',
            h('textarea', { rows: 3, disabled: pending, value: form.imTargetsText, placeholder: '机器人 ID|聊天 ID',
              'aria-label': '授权的 IM 投递目标', 'aria-describedby': formId + '-im-help', 'aria-invalid': invalidImTargets(targets),
              onChange: event => { setForm({ ...form, imTargetsText: event.target.value }); setNotice('') } })),
          invalidImTargets(targets) && h('p', { role: 'alert', className: 'pc-hint' }, '每行需为有效且不重复的机器人 ID|聊天 ID，最多 20 个。'),
          h('p', { className: 'pc-hint' }, '智能体通过 agent_im_send 发送消息。最多配置 20 个目标。'))
      }

      function imTargetValues() { return form.imTargetsText.split('\n').map(value => value.trim()).filter(Boolean) }
      function invalidImTargets(targets) {
        return targets.length > 20 || new Set(targets).size !== targets.length || targets.some(target => target.length > 512 || !/^[^\s|]+\|[^\s|]+$/.test(target))
      }

      function configuration() {
        return h('form', { className: 'pc-agent-details ag-form', id: formId, onSubmit: save, onChange: () => setNotice('') },
          !selected && h('label', { className: 'pc-agent-field' }, '从模板开始',
            h('select', { value: '', onChange: e => {
              const [name, avatar, role, prompt] = templates[Number(e.target.value)]
              setForm({ ...form, name, avatar, role, prompt })
            } }, h('option', { value: '', disabled: true }, '选择模板（可选）'),
            ...templates.map(([name], index) => h('option', { key: name, value: index }, name)))),
          field('name', '智能体名称', { required: true, maxLength: 100, placeholder: '例如：研究助手' }),
          h('fieldset', { className: 'ag-avatars', disabled: pending },
            h('legend', null, '角色图标'),
            h('div', { className: 'ag-avatar-options' },
              ...roleIcons.map(([key, label]) => {
                const value = 'svg:' + key
                return h('button', { type: 'button', key, 'aria-label': label + '图标', title: label,
                  'aria-pressed': form.avatar ? form.avatar === value || legacyRoleIcons.get(form.avatar) === key : key === 'agent',
                  onClick: () => { setForm({ ...form, avatar: value }); setNotice('') } }, agentIcon(key, 21))
              }))),
          field('role', '描述', { area: true, rows: 2, maxLength: 4000, placeholder: '用于列表和委派目标识别' }),
          field('prompt', '角色提示词', { area: true, rows: 5, maxLength: 12000, placeholder: '说明智能体的职责、工作方式和预期结果' }),
          selected && h('p', { className: 'pc-hint' }, '要更新已锁定会话的角色与记忆，请在该会话的「个人上下文」中点击「下次请求应用角色与记忆」。'),
          selected && h('div', { className: 'ag-group' }, h('label', null, '启用智能体', h('input', { type: 'checkbox', checked: form.enabled,
            onChange: event => setForm({ ...form, enabled: event.target.checked }) }))),
          selected?.enabled && !form.enabled && h(React.Fragment, null,
            h('p', { className: 'pc-hint' }, '默认仅停用智能体，关联任务仍会运行。正在运行的任务不会被中断。'),
            selected.scheduleAvailable && h('label', null, '同时暂停固定会话及任务会话的关联任务',
              h('input', { type: 'checkbox', checked: !!form.pauseTasks, onChange: e => setForm({ ...form, pauseTasks: e.target.checked }) }))),
          selected && !selected.enabled && form.enabled && !!selected.pausedTasks?.length &&
            h('label', null, '恢复上次停用时暂停且未修改的任务',
              h('input', { type: 'checkbox', checked: !!form.resumeTasks, onChange: e => setForm({ ...form, resumeTasks: e.target.checked }) })),
          page === '基本信息' && nativePermissions(),
          !selected && imDelivery(),
          h(AgentModelPicker, { key: selected?.id ?? 'new', loadModels, cliModels: catalog?.cliModels,
            onConnect: (id, models) => setCatalog(current => ({ ...current, cliModels: { ...current?.cliModels, [id]: models } })),
            form, setForm: value => { setNotice(''); setForm(value) }, selected, pending }))
      }

      const [statuses, statusError] = useAgentStatuses()
      function liveLabel(item) {
        const state = statuses?.[item.id]
        if (statusError) return '状态不可用'
        if (!state) return null
        return [state.running && state.running + ' 个会话执行中', state.children && state.children + ' 个子智能体执行中',
          state.queued && state.queued + ' 个会话排队中'].filter(Boolean).join(' · ') || (item.enabled && item.sessionId ? '空闲' : null)
      }

      function panel() {
        const pages = ['基本信息', '工具设置', '记忆']
        const activePage = pages.indexOf(page)
        const panelId = formId + '-detail'
        const tabId = index => formId + '-tab-' + index
        function changePage(value) {
          if (page === '记忆' && value !== page && memoryDirty.current && !window.confirm('放弃未保存的记忆修改？')) return false
          setPage(value)
          setNotice('')
          setError('')
          return true
        }
        const invalid = !form.name.trim() || invalidImTargets(imTargetValues()) ||
          Boolean((form.backend || form.provider || form.model || form.reasoningEffort) && (!form.provider.trim() || !form.model.trim())) ||
          cliBackend(form.backend) !== cliBackend(form.provider)
        return h('aside', { key: selected?.id ?? 'create', className: 'ag-panel', 'aria-label': selected ? '智能体详情' : '新建智能体',
          onKeyDown: event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) close() } },
          h('header', { className: 'ag-bar' },
            h('div', { className: 'ag-title' },
              selected && h('span', { className: 'ag-title-icon', 'aria-hidden': true }, agentAvatar(selected.avatar, 16)),
              h('h3', { title: selected?.name ?? '新建智能体' }, selected?.name ?? '新建智能体')),
            h('button', { type: 'button', className: 'ag-close ag-plain', disabled: pending, 'aria-label': '关闭面板', onClick: close }, agentIcon('close', 18))),
          selected && !selected.archived && h('div', { className: 'ag-detail-tabs', 'data-scrolled': detailScrolled },
            h('div', { className: 'ag-tabs', role: 'tablist', 'aria-label': '智能体详情', onKeyDown: event => {
              const index = { ArrowLeft: (activePage + pages.length - 1) % pages.length,
                ArrowRight: (activePage + 1) % pages.length, Home: 0, End: pages.length - 1 }[event.key]
              if (index === undefined) return
              event.preventDefault()
              if (changePage(pages[index])) event.currentTarget.querySelectorAll('button')[index]?.focus()
            } }, ...pages.map((name, index) =>
              h('button', { key: name, type: 'button', id: tabId(index), role: 'tab', 'aria-selected': name === page,
                'aria-controls': panelId, tabIndex: name === page ? 0 : -1, onClick: () => changePage(name) }, name)))),
          h('div', { className: 'ag-scroll ag-body', ref: body, tabIndex: -1,
            ...(selected && !selected.archived && { id: panelId, role: 'tabpanel', 'aria-labelledby': tabId(activePage) }),
            onScroll: event => setDetailScrolled(event.currentTarget.scrollTop > 1) },
            feedback,
            h('div', { hidden: page !== '基本信息' }, selected?.archived
              ? h('div', { className: 'pc-agent-details' },
                h('p', null, '已归档 · 恢复后需手动启用。'),
                h('p', { className: 'pc-preview' }, selected.role)) : configuration()),
            selected && page === '工具设置' && permissions(),
            selected && page === '记忆' && h(AgentMemoryEditor, { key: selected.id, agentId: selected.id, dirty: memoryDirty })),
          h('footer', { className: 'ag-footer' },
            selected && page === '基本信息' && h('div', { className: 'pc-actions' },
              ...(selected.archived ? [['copy', '复制'], ['restore', '恢复为停用'], ['delete', '删除']] : [['copy', '复制'], ['archive', '归档']])
                .map(([action, label]) => h('button', { type: 'button', key: action, disabled: pending, onClick: () => lifecycle(action) }, label))),
            h('div', { className: 'pc-actions ag-footer-main' },
              h('button', { type: 'button', className: 'ag-plain', disabled: pending, onClick: close }, selected ? '关闭' : '放弃'),
              !selected?.archived && ['基本信息', '工具设置'].includes(page) && h('button', { type: 'submit', className: 'ag-primary', form: formId, disabled: pending || invalid },
                selected ? '保存' : '创建'))))
      }

      const feedback = error ? h('div', { role: 'alert', className: 'ag-message' }, error, ' ',
        h('button', { type: 'button', disabled: pending, onClick: () => {
          if (selected && !discard()) return
          act(async () => {
            await load()
            if (selected) await show(selected.id)
          })
        } }, '刷新')) : notice && h('p', { role: 'status', className: 'ag-message' }, notice)
      const search = query.trim().toLowerCase()
      const items = catalog?.items.filter(item => (filter === '已归档' ? item.archived : !item.archived && (filter === '全部' || (filter === '已开启') === item.enabled))
        && [item.name, item.role, item.model?.model].join(' ').toLowerCase().includes(search))

      return h('div', { className: 'ap-agents' },
        h('style', null, agentStyles),
        h('div', { className: 'ag-scroll' }, h('section', { className: 'ag-content', 'aria-label': '智能体' },
          h('header', { className: 'ag-heading' }, h('h2', null, '智能体'),
            h('button', { type: 'button', className: 'ag-primary', 'aria-label': '新建智能体', ref: createButton,
              disabled: pending || !catalog, onClick: event => select(event) }, agentIcon('add'), '新建')),
          tabs('智能体状态', ['已开启', '已停用', '全部', '已归档'], filter, setFilter),
          h('label', { className: 'ag-search' }, agentIcon('search'),
            h('input', { type: 'search', 'aria-label': '搜索智能体', placeholder: '搜索智能体', value: query,
              onChange: event => setQuery(event.target.value) })),
          !form && feedback,
          !catalog ? !error && h('p', { role: 'status' }, '正在读取智能体…')
            : items.length ? h('ul', { className: 'ag-list', 'aria-label': '智能体列表' },
              ...items.map(item => h('li', { key: item.id },
                h('button', { type: 'button', className: 'ag-row', disabled: pending, 'aria-pressed': selected?.id === item.id,
                  onClick: event => select(event, item) },
                agentAvatar(item.avatar),
                h('span', null, h('strong', { title: item.name }, item.name),
                  item.role && h('small', null, item.role),
                  h('small', null, [liveLabel(item), !item.enabled && '已停用', item.model?.model || '默认模型', item.drafts?.length && '有未发送输入'].filter(Boolean).join(' · ')))))))
              : h('div', { className: 'ag-empty', role: 'status' }, agentIcon(search ? 'search' : 'agent', 32),
                search ? '没有匹配的智能体' : !catalog.items.length ? '暂无智能体，点击「新建」开始使用' : '暂无' + filter + '的智能体'))),
        form && panel())
    }

    function AgentMemoryEditor({ agentId, dirty }) {
      const [data, setData] = React.useState(null)
      const [draft, setDraft] = React.useState('')
      const [loading, setLoading] = React.useState(true)
      const [saving, setSaving] = React.useState(false)
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [reload, setReload] = React.useState(0)
      const saveRequest = React.useRef(null)
      React.useEffect(() => {
        const controller = new AbortController()
        setLoading(true)
        setError('')
        setNotice('')
        contextRequest('library', controller.signal, { action: 'agentText', agentId }).then(value => {
          if (controller.signal.aborted) return
          setData(value)
          setDraft(value.text)
          dirty.current = false
        }).catch(error => { if (!controller.signal.aborted) setError(error.message) })
          .finally(() => { if (!controller.signal.aborted) setLoading(false) })
        return () => controller.abort()
      }, [agentId, reload, dirty])
      React.useEffect(() => () => {
        saveRequest.current?.abort()
        dirty.current = false
      }, [dirty])

      async function save() {
        const controller = new AbortController()
        saveRequest.current = controller
        setSaving(true)
        setError('')
        setNotice('')
        try {
          const result = await contextRequest('library', controller.signal, {
            action: 'saveAgentText', agentId, revision: data.revision, text: draft,
          })
          if (controller.signal.aborted) return
          setData(result)
          setDraft(result.text)
          dirty.current = false
          setNotice('已保存记忆。')
        } catch (error) { if (!controller.signal.aborted) setError(error.message) }
        finally {
          if (!controller.signal.aborted) setSaving(false)
          if (saveRequest.current === controller) saveRequest.current = null
        }
      }

      const busy = loading || saving
      return h('div', { className: 'pc-agent-details' },
        h('header', { className: 'ag-heading' }, h('h2', null, '全局记忆')),
        data && h(React.Fragment, null,
          h('label', { className: 'pc-agent-field' },
            h('textarea', { 'aria-label': '全局记忆', value: draft, rows: 14,
              placeholder: '输入希望智能体长期记住的内容…', disabled: busy,
              onChange: event => {
                const value = event.target.value
                setDraft(value)
                dirty.current = value !== data.text
                setNotice('')
              } })),
          h('small', { className: 'pc-hint' }, '常驻 ' + data.used + ' / ' + data.limit + ' 字。多条记忆可用单独一行 § 分隔。')),
        error && h('p', { role: 'alert', className: 'ag-message' }, error),
        notice && h('p', { role: 'status' }, notice),
        loading && !data && h('p', { role: 'status' }, '正在读取记忆…'),
        h('div', { className: 'pc-actions' },
          h('button', { type: 'button', disabled: busy, onClick: () => {
            if (!dirty.current || window.confirm('刷新会放弃未保存的记忆修改，继续？')) setReload(value => value + 1)
          } }, '刷新'),
          h('button', { type: 'button', className: 'ag-primary', disabled: busy || !data || draft === data.text, onClick: save }, saving ? '保存中…' : '保存记忆')))
    }

    function MemoryLibrary({ openSession }) {
      const [scope, setScope] = React.useState({})
      const [data, setData] = React.useState(null)
      const [tab, setTab] = React.useState('全部')
      const [search, setSearch] = React.useState('')
      const [draft, setDraft] = React.useState(null)
      const [ids, setIds] = React.useState([])
      const [tips, setTips] = React.useState([])
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const file = React.useRef(null)
      const read = signal => contextRequest('library', signal, { action: 'list', ...scope })
      React.useEffect(() => {
        const controller = new AbortController()
        setData(null)
        setError('')
        setIds([])
        setTips([])
        setDraft(null)
        read(controller.signal).then(value => { if (!controller.signal.aborted) setData(value) })
          .catch(e => { if (!controller.signal.aborted) setError(e.message) })
        return () => controller.abort()
      }, [scope])
      const button = (label, onClick, disabled = false, primary = false) =>
        h('button', { type: 'button', disabled: busy || disabled, onClick, className: primary ? 'ag-primary' : '' }, label)
      const actions = (...children) => h('div', { className: 'pc-actions' }, ...children)
      const feedback = error && h('div', { role: 'alert', className: 'ag-message' }, error, ' ',
        button('刷新', () => setScope({ ...scope })))
      if (!data) return feedback || h('p', null, '正在读取记忆…')
      const demand = !!scope.workspaceId
      const proposal = tab === '待审批'
      const history = tab === '历史'
      const today = new Date()
      const date = new Date(today.getTime() - today.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
      const expired = row => row.expires && row.expires <= date
      const quiet = row => !row.onDemand && row.importance !== 3 &&
        (row.recall?.at ?? row.approvedAt ?? Date.now()) < Date.now() - 30 * 86400000
      const rows = (proposal ? data.proposals : data.records).filter(row =>
        (proposal || tab === '全部' || (tab === '常驻' && !row.onDemand) || (tab === '按需' && row.onDemand) ||
          (tab === '整理' && (expired(row) || quiet(row)))) &&
        [row.content, row.appliesWhen, row.origin?.excerpt, row.request?.content, row.before].join(' ').toLowerCase().includes(search.trim().toLowerCase()))
      const chosen = rows.filter(row => ids.includes(row.id))
      const change = body => contextRequest('library', undefined, { ...scope, revision: data.revision, ...body })
      async function run(task) {
        if (busy) return
        setBusy(true)
        setError('')
        try {
          const result = await task()
          if (result?.suggestions) {
            setTips(result.suggestions)
            if (!result.suggestions.length) setError('未发现可合并的重复或冲突。')
          } else if (result) {
            setData(result)
            setDraft(null)
            setIds([])
            setTips([])
          }
        } catch (e) { setError(e.message) }
        finally { setBusy(false) }
      }
      function edit(items, content) {
        const row = items[0]
        setDraft({ ids: items.map(r => r.id), content: content ?? items.map(r => r.content).join('\n'),
          importance: Math.max(1, ...items.map(r => r.importance ?? 2), items.length ? 1 : 2),
          expires: row?.expires ?? '', appliesWhen: row?.appliesWhen ?? '', onDemand: demand || row?.onDemand || tab === '按需' })
      }
      function decide(decision) {
        if (!window.confirm((decision === 'approve' ? '批准' : '拒绝') + '所选 ' + chosen.length + ' 项提议？')) return
        run(async () => {
          let failed = 0
          for (const { id } of chosen) {
            try { await contextRequest('approvals', undefined, { id, decision }) }
            catch { failed++ }
          }
          if (failed) setError(failed + ' 项未处理，请核对是否存在版本冲突。')
          return read()
        })
      }
      function backup() {
        const link = document.createElement('a')
        link.href = URL.createObjectURL(new Blob([JSON.stringify({ version: 1, records: data.records }, null, 2)], { type: 'application/json' }))
        link.download = 'agent-plus-memory-' + date + '.json'
        link.click()
        setTimeout(() => URL.revokeObjectURL(link.href), 1000)
      }
      const field = (key, title, type = 'text') => h('label', { className: 'pc-agent-field' }, title,
        h(key === 'content' ? 'textarea' : 'input', { type, rows: 4, value: draft[key], disabled: busy,
          onChange: e => setDraft({ ...draft, [key]: e.target.value }) }))
      const scopeSelect = (key, label, items) => h('select', { 'aria-label': label, value: scope[key] ?? '', disabled: busy || !!draft,
        onChange: e => setScope({ ...scope, ...(key === 'agentId' && { workspaceId: undefined }), [key]: e.target.value || undefined }) },
        h('option', { value: '' }, label), ...items.map(r => h('option', { key: r.id, value: r.id }, r.title || r.name)))
      return h('div', { className: 'pc-agent-details', style: { overflowWrap: 'anywhere' } },
        h('header', { className: 'ag-heading' }, h('h2', null, '记忆管理'),
          button('＋ 新建', () => { setTab('全部'); edit([]) }, !!draft, true)),
        h('div', { className: 'ag-group' },
          h('label', null, '归属', scopeSelect('agentId', '个人上下文', data.agents)),
          h('label', null, '范围', scopeSelect('workspaceId', '全局', data.workspaces))),
        h('small', { className: 'pc-hint' }, demand ? '工作区记忆在对应工作区收到消息时自动匹配召回。' :
          '常驻 ' + data.used + ' / ' + data.limit + ' 字 · 剩余 ' + Math.max(0, data.limit - data.used) +
          ' 字 · 约 ' + Math.ceil(data.used * 0.75) + ' tokens（粗估）'),
        h('div', { className: 'ag-tabs' }, ...['全部', '常驻', '按需', '整理', '待审批', '历史'].map(name =>
          h('button', { key: name, type: 'button', disabled: busy || !!draft, 'aria-pressed': tab === name,
            onClick: () => { setTab(name); setIds([]); setTips([]); setSearch('') } },
          name + (name === '待审批' ? ' ' + data.proposals.length : '')))),
        feedback,
        draft ? h('div', { className: 'pc-session-row' },
          field('content', draft.ids.length > 1 ? '合并为一条（将替换所选条目）' : '记忆内容'),
          field('appliesWhen', '适用条件'), field('expires', '到期提醒', 'date'),
          h('div', { className: 'ag-group' },
            h('label', null, '重要程度', h('select', { value: draft.importance,
              onChange: e => setDraft({ ...draft, importance: Number(e.target.value) }) },
            ...['低', '普通', '高'].map((v, i) => h('option', { key: v, value: i + 1 }, v)))),
            h('label', null, '仅按需检索', h('input', { type: 'checkbox', checked: draft.onDemand,
              disabled: demand, onChange: e => setDraft({ ...draft, onDemand: e.target.checked }) }))),
          actions(button('取消', () => setDraft(null)), button(draft.ids.length > 1 ? '确认合并' : '保存记忆',
            () => run(() => change({ action: 'save', ids: draft.ids, entry: { ...draft, expires: draft.expires || undefined } })),
            !draft.content.trim(), true))) :
        history ? h(React.Fragment, null, h('p', null, '保存最近 20 个修改前的版本。恢复会替换当前范围内的全部记忆。'),
          ...data.history.map(row => h('details', { key: row.id, className: 'pc-session-row' },
            h('summary', null, new Date(row.at).toLocaleString() + ' · ' + row.records.length + ' 条'),
            ...row.records.map((r, i) => h('p', { key: i }, r.content)),
            button('恢复此版本', () => window.confirm('确认恢复此版本并替换当前全部条目？') && run(() => change({ action: 'restore', id: row.id })))))) :
        h(React.Fragment, null,
          h('label', { className: 'ag-search' }, agentIcon('search'), h('input', { type: 'search', placeholder: '搜索当前范围',
            value: search, onChange: e => { setSearch(e.target.value); setIds([]) } })),
          tab === '整理' && h('small', null, '显示已到期或超过 30 天未检索的普通、低优先级常驻条目。可在「全部」中选择条目进行语义分析。'),
          actions(button('全选', () => setIds(rows.map(r => r.id))), button('取消选择', () => setIds([]), !ids.length),
            ...(proposal ? [button('批准所选', () => decide('approve'), !chosen.length, true), button('拒绝所选', () => decide('reject'), !chosen.length)] :
              [button('合并', () => edit(chosen), chosen.length < 2 || chosen.length > 100),
              button('语义分析', () => window.confirm('将所选记忆发送给当前默认模型，分析重复、冲突和补充信息。继续？') &&
                run(() => change({ action: 'analyze', ids })), chosen.length < 2 || chosen.length > 100),
              button('导出备份', backup), button('导入', () => file.current.click())])),
          h('input', { hidden: true, type: 'file', accept: '.json', ref: file, onChange: e => {
            const f = e.target.files[0]
            e.target.value = ''
            if (f) run(async () => {
              if (f.size > 5000000) throw new Error('备份文件过大。')
              const value = JSON.parse(await f.text())
              if (value.version !== 1 || !Array.isArray(value.records)) throw new Error('备份格式不正确。')
              if (window.confirm('将 ' + value.records.length + ' 条记忆追加至当前范围？重复文本跳过，来源和召回统计不导入。')) {
                return change({ action: 'import', entries: value.records })
              }
            })
          } }),
          ...tips.map((tip, i) => h('div', { key: i, className: 'ag-message' }, h('strong', null, tip.kind + ' · ' + tip.reason),
            ...data.records.filter(r => tip.ids.includes(r.id)).map(r => h('p', { key: r.id }, r.content)),
            button('审阅合并建议', () => edit(data.records.filter(r => tip.ids.includes(r.id)), tip.content)))),
          !rows.length && h('p', { className: 'pc-hint' }, '当前范围暂无匹配条目。'),
          ...rows.map((row, index) => h('article', { key: row.id + index, className: 'pc-session-row' },
            h('label', null, h('input', { type: 'checkbox', checked: ids.includes(row.id),
              onChange: e => setIds(e.target.checked ? [...ids, row.id] : ids.filter(id => id !== row.id)) }), ' ',
            proposal ? approvalActions[row.request.action] + ' · ' + approvalTargets[row.request.target] :
              (row.onDemand ? '按需' : '常驻') + ' · ' + ['低', '普通', '高'][(row.importance ?? 2) - 1] + '重要度',
            ' · ', ({ chat: '对话提议', review: '自动复盘', manual: '手动' })[row.source] ?? (row.origin ? '对话' : '手动')),
            row.before && h('del', null, row.before),
            h('p', { className: 'pc-preview' }, row.content ?? row.request?.content),
            (row.appliesWhen || row.request?.applies_when) && h('small', null, '适用条件 · ', row.appliesWhen || row.request.applies_when),
            row.origin?.excerpt && h('blockquote', null, row.origin.excerpt),
            !proposal && h('p', { className: 'pc-hint' }, '检索召回 ' + (row.recall?.count ?? 0) + ' 次',
              row.recall && ' · 最近 ' + new Date(row.recall.at).toLocaleString(),
              row.expires && ' · ' + row.expires + (expired(row) ? ' 已到期，建议清理' : ' 到期'), quiet(row) && ' · 建议转为按需'),
            actions(row.origin?.sessionId && button('来源会话', () => openSession(row.origin.sessionId)),
              !proposal && button('编辑', () => edit([row])),
              !proposal && button('删除', () => window.confirm('删除此条记忆？') && run(() => change({ action: 'remove', id: row.id }))))))))
    }

    function mentionProvider() {
      return {
        trigger: '@', name: 'agent-plus', order: -5, showGroupTitle: false,
        async candidates({ sessionId }, { position, query, signal, quoted, drilled }) {
          if (position !== 'leading' || quoted || drilled) return []
          const { sourceId, targets } = await contextRequest('delegation', signal, { action: 'mentions', sessionId })
          return targets.filter(t => t.name.toLowerCase().includes(query.toLowerCase())).map(t => ({
            name: targets.some(other => other.id !== t.id && other.name === t.name) ? t.name + '-' + t.id.slice(0, 6) : t.name,
            icon: 'session', section: '委派给智能体', description: t.description || '作为当前对话的子 Agent 执行任务，完成后返回结果',
            value: JSON.stringify({ sourceId, sessionId, targetId: t.id, targetSessionId: t.sessionId }),
          }))
        },
        onPick({ candidate, session, position }) {
          const route = JSON.parse(candidate.value)
          if (position !== 'leading' || route.sessionId !== session.sessionId) return
          let attempt
          return { claim: {
            name: 'agent-plus-delegate', token: '@' + candidate.name + ' ', hint: '输入委派任务…', attachments: false,
            async submit(args) {
              const task = args.trim()
              if (!task || task.length > 6000) return { kind: 'error', text: '请输入 1 至 6000 字的委派任务。' }
              if (attempt?.task !== task) attempt = { task, requestKey: crypto.randomUUID() }
              try {
                const result = await contextRequest('delegation', undefined, { action: 'mention', ...route, ...attempt })
                window.dispatchEvent(new window.CustomEvent('agent-plus-delegation', { detail: route.sessionId }))
                if (result.status === 'failed' && !result.messageId) {
                  attempt = undefined
                  return { kind: 'error', text: '子 Agent 启动失败，请检查智能体模型及 DSH 子 Agent 配置后重试。' }
                }
                if (['sending', 'unknown'].includes(result.status)) {
                  return { kind: 'success', text: '委派已登记，投递待核对，请勿重复发送。' }
                }
                return { kind: 'success' }
              } catch (error) {
                return { kind: 'error', text: error.message }
              }
            },
          } }
        },
      }
    }

    const delegationActive = status => ['running', 'queued', 'sending', 'unknown'].includes(status)
    const delegationLabels = { sending: '投递中', unknown: '投递待核对', queued: '排队中', running: '执行中',
      completed: '已完成', failed: '失败', interrupted: '已中断', ambiguous: '结果归属待核对' }

    function useDelegationPolling(sessionId, action, id, anchor, enabled = true, live = true, unknown = false, exhausted = false) {
      const [result, setResult] = React.useState(null)
      const [error, setError] = React.useState('')
      React.useEffect(() => {
        if (action !== 'historyCard') setResult(null)
        setError('')
        if (!enabled) return
        let timer, pending, disposed = false, unknownChecks = 0, checksExhausted = exhausted
        async function refresh() {
          clearTimeout(timer)
          pending?.abort()
          const controller = pending = new AbortController()
          let succeeded = false
          let keepPolling = live
          try {
            const data = await contextRequest('delegation', controller.signal,
              { action, sessionId, ...(action === 'historyCard' ? { anchor, anchorId: id } : { id }) })
            if (controller.signal.aborted) return
            if (action === 'historyCard' && data.item) {
              checksExhausted = data.item.status === 'unknown' && data.item.checksExhausted === true
              keepPolling = delegationActive(data.item.status) && !checksExhausted
              unknownChecks = data.item.status === 'unknown' && data.item.checksExhausted === undefined ? unknownChecks + 1 : 0
            } else if (unknown) unknownChecks++
            if (!controller.signal.aborted) { setResult(data); setError(''); succeeded = true }
          } catch (failure) {
            if (!controller.signal.aborted) setError(failure.message)
          } finally {
            if (!disposed && !controller.signal.aborted && !checksExhausted && (keepPolling || !succeeded)) {
              timer = setTimeout(refresh, Math.min(300000, 2000 * 2 ** Math.min(unknownChecks, 8)))
            }
          }
        }
        const onDelegation = event => { if (event.detail === sessionId) void refresh() }
        window.addEventListener('agent-plus-delegation', onDelegation)
        void refresh()
        return () => {
          disposed = true
          clearTimeout(timer)
          pending?.abort()
          window.removeEventListener('agent-plus-delegation', onDelegation)
        }
      }, [sessionId, action, id, anchor, enabled, live, unknown, exhausted])
      return { result, error }
    }

    function DelegationMarkdown({ text, renderFactorySlot }) {
      const fallback = h('div', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, text)
      return h('div', { style: { minWidth: 0, maxWidth: '100%', overflowX: 'auto' } },
        typeof renderFactorySlot === 'function'
          ? renderFactorySlot('conversation.chat.reasoning.content', { text, running: false }, { fallback })
          : fallback)
    }

    function DelegationCard({ item, sessionId, openSession, renderFactorySlot }) {
      const [expanded, setExpanded] = React.useState(false)
      const active = delegationActive(item.status)
      const exhausted = item.status === 'unknown' && item.checksExhausted === true
      const { result: trace, error } = useDelegationPolling(sessionId, 'trace', item.id, undefined, expanded, active && !exhausted,
        item.status === 'unknown' && item.checksExhausted === undefined, exhausted)
      const textStyle = { minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: '4px 0' }
      const label = delegationLabels[item.status] ?? item.status
      const linkStyle = { border: 0, background: 'none', color: 'inherit', opacity: .78, cursor: 'pointer', fontSize: 12, padding: '2px 0' }
      return h('div', { style: { minWidth: 0, boxSizing: 'border-box', border: '1px solid color-mix(in srgb, currentColor 13%, transparent)', borderRadius: 'var(--dsw-radius-lg, 16px)', padding: '8px 10px',
        background: 'var(--dsw-alias-bg-layer-1, Canvas)' } },
        h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, minWidth: 0 } },
          h('button', { type: 'button', 'aria-expanded': expanded, 'aria-label': (expanded ? '收起委派任务 ' : '展开委派任务 ') + item.targetName,
            onClick: () => setExpanded(value => !value), style: { ...linkStyle, display: 'flex', alignItems: 'center', textAlign: 'left', flex: 1, minWidth: 0, gap: 6, opacity: 1 } },
            h('span', { 'aria-hidden': true, style: { opacity: .6 } }, expanded ? '▾' : '▸'),
            h('strong', { style: { minWidth: 0, overflowWrap: 'anywhere', fontWeight: 600 } }, '委派给 ' + item.targetName)),
          h('span', { role: 'status', style: { flexShrink: 0, color: item.status === 'completed' ? 'var(--color-success, #46865a)' : 'inherit', opacity: .8 } }, label),
          h('button', { type: 'button', style: { ...linkStyle, whiteSpace: 'nowrap' }, onClick: () => openSession(item.targetSessionId) }, '打开会话')),
        !expanded && h('button', { type: 'button', 'aria-label': '展开任务详情 · ' + item.targetName,
          style: { ...linkStyle, display: 'block', textAlign: 'left', minWidth: 0, width: '100%', boxSizing: 'border-box',
            paddingLeft: 12, margin: '4px 0 1px', opacity: 1 }, onClick: () => setExpanded(true) },
          h('span', { title: item.task, style: { ...textStyle, display: '-webkit-box', WebkitBoxOrient: 'vertical',
            WebkitLineClamp: 2, overflow: 'hidden', opacity: .85 } }, item.task),
          item.reply && h('span', { style: { ...textStyle, display: '-webkit-box', WebkitBoxOrient: 'vertical',
            WebkitLineClamp: 2, overflow: 'hidden', opacity: .75 } }, '结果：' + item.reply)),
        expanded && h('div', { role: 'region', 'aria-label': '委派任务详情 · ' + item.targetName,
          style: { minWidth: 0, padding: '6px 6px 2px 12px',
            display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4 } },
          h('div', { style: textStyle }, item.task),
          h('strong', { style: { fontWeight: 600, opacity: .8 } }, '执行过程'),
          error ? h('div', { role: 'status' }, exhausted ? '暂时无法读取执行过程。' : '暂时无法读取执行过程，正在重试。') :
            !trace ? h('div', { style: { opacity: .6 } }, '正在读取…') :
            trace.mixed ? h('div', { style: { opacity: .7 } }, '目标会话的输入已变更或混合，无法确认此任务的独立过程。') :
            !trace.items.length ? h('div', { style: { opacity: .6 } }, '暂无执行记录') : h(React.Fragment, null,
              trace.omitted > 0 && h('div', { style: { opacity: .6 } }, '更早的记录请打开目标会话查看。'),
              ...trace.items.map((entry, index) => h('div', { key: index, style: { minWidth: 0, margin: '4px 0', paddingLeft: 8,
                borderLeft: '2px solid color-mix(in srgb, currentColor 14%, transparent)' } },
                entry.kind === 'tool' ? '工具 · ' + entry.name + ' · ' + (entry.status === 'running' && !active ? '未完成' : delegationLabels[entry.status]) :
                  h(DelegationMarkdown, { text: entry.text, renderFactorySlot })))),
          item.reply && h('div', { style: { borderTop: '1px solid color-mix(in srgb, currentColor 12%, transparent)', paddingTop: 6 } },
            h('strong', { style: { fontWeight: 600 } }, '最终结果'), h(DelegationMarkdown, { text: item.reply, renderFactorySlot }))))
    }

    function DelegationHistoryCard({ sessionId, anchor, anchorId, pending = false, commandError, receiptText, renderFactorySlot, openSession }) {
      const { result, error } = useDelegationPolling(sessionId, 'historyCard', anchorId, anchor, true, pending)
      if (!result?.item) {
        // If the plugin record is missing (for example in a fork), retain
        // access to the original receipt instead of losing history.
        if (receiptText && (error || (result && result.receiptKnown !== true))) {
          return h('details', { style: { minWidth: 0, fontSize: 12, lineHeight: 1.55, marginBlock: 4 } },
            h('summary', { style: { cursor: 'pointer', opacity: .8 } }, '委派回执（原始记录）'),
            h('div', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', marginTop: 6 } }, receiptText))
        }
        if (commandError) return h('div', { role: 'alert' }, commandError)
        if (error) return h('div', { role: 'status' }, '委派记录加载失败，正在重试。')
        return pending ? h('div', { role: 'status', style: { opacity: .7 } }, '正在登记委派任务…') : null
      }
      // Native children are already rendered and opened by DSH's own subagent catalog.
      if (result.item.native) {
        if (result.item.status === 'unknown' || result.item.status === 'sending') return h('div', { role: 'status' }, '子 Agent 启动结果待核对')
        if (result.item.status === 'failed' && !result.item.messageId) return h('div', { role: 'alert' }, '子 Agent 启动失败')
        return null
      }
      return h('section', { 'aria-label': '委派任务', style: { minWidth: 0, width: '100%', boxSizing: 'border-box',
        fontSize: 12, lineHeight: 1.55, marginBlock: 4 } },
        h(DelegationCard, { key: result.item.id, item: result.item, sessionId, openSession, renderFactorySlot }))
    }

    // Keep the source event as the card's stable history position. The live
    // record is resolved independently, so reloads and paged history work.
    const delegationHistoryDefinition = {
      kind: 'agent-plus-delegation',
      target: 'chat',
      match(event) {
        const { type, data } = event
        if (type === 'command/run' && data.name === 'agent-plus-delegate') return { id: 'command:' + data.commandId, role: 'start' }
        if (type === 'command/done') return { id: 'command:' + data.commandId, role: 'update' }
        if (type === 'tool/call' && data.name === 'agent_delegate') return { id: 'tool:' + data.callId, role: 'start' }
        if (type === 'tool/ptc-dispatch-start' && data.name === 'agent_delegate') return { id: 'tool:' + data.subCallId, role: 'start' }
        if (type === 'tool/result' && data.message?.toolCallId) return { id: 'tool:' + data.message.toolCallId, role: 'update' }
        if (type === 'tool/ptc-dispatch' && data.name === 'agent_delegate') return { id: 'tool:' + data.subCallId, role: 'update' }
        if (type === 'user/message' && data.source?.kind === 'user' &&
            /^delegate-reply-[0-9a-f-]{36}$/.test(data.source.rpcId ?? '') &&
            data.content?.length === 1 && data.content[0].type === 'text' &&
            data.content[0].text.startsWith('[Agent delegation receipt]\n')) {
          // Only claim the original chat row; the durable model input and
          // all other projections continue to see the unchanged message.
          return { id: 'receipt:' + data.source.rpcId, role: 'start', exclusive: true }
        }
        return null
      },
      start(_context, match) {
        const { event } = match
        if (event.type === 'command/run') return { anchor: 'command', anchorId: event.data.commandId, seq: event.seq, pending: true }
        if (event.type === 'user/message') return { anchor: 'receipt', anchorId: event.data.source.rpcId, seq: event.seq,
          pending: false, receiptText: event.data.content[0].text }
        if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
          return { anchor: 'tool', anchorId: event.data.callId ?? event.data.subCallId, seq: event.seq, pending: true }
        }
      },
      update(context, match) {
        return { ...context.state, pending: false,
          ...(match?.event.type === 'command/done' && match.event.data.kind === 'error'
            ? { commandError: match.event.data.text ?? '委派失败。' } : {}) }
      },
      buildViewNode(context) {
        const state = context.state
        if (!state) return null
        const location = context.start?.location ?? { kind: 'unresolved' }
        const receipt = state.anchor === 'receipt'
        return { key: context.key, id: context.id, kind: 'agent-plus-delegation', target: 'chat',
          anchorSeq: state.seq + (receipt ? 0 : .1), location,
          groupTree: receipt ? (location.kind === 'step' && location.step.step === 1 ? 'exchange' : 'input') : 'turn',
          visibility: 'visible', data: state }
      },
    }

    function chatAgents(ctx, manage) {
      const listeners = new Set()
      const subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn) }
      let directory = { bySession: new Map() }
      const snapshot = () => directory
      let pending
      async function refresh() {
        pending?.abort()
        const controller = pending = new AbortController()
        try {
          const { items } = await contextRequest('agents', controller.signal, { action: 'directory' })
          if (controller.signal.aborted) return
          const bySession = new Map()
          for (const agent of items) {
            if (agent.primary) bySession.set(agent.primary, { agent, auxiliary: false, preset: agent.primaryPreset })
            for (const id of agent.auxiliary) bySession.set(id, { agent, auxiliary: true, preset: agent.sessionPresets?.[id] })
          }
          directory = { bySession }
          for (const notify of listeners) notify()
        } catch (error) {
          if (!controller.signal.aborted) console.warn('读取智能体列表失败', error)
        }
      }
      const chip = { display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%', padding: '4px 8px',
        fontSize: 12, lineHeight: '18px', color: 'inherit', background: 'transparent', cursor: 'pointer',
        border: '1px solid color-mix(in srgb, currentColor 15%, transparent)', borderRadius: 8, WebkitAppRegion: 'no-drag' }
      function Badge({ sessionId, compact }) {
        const entry = React.useSyncExternalStore(subscribe, snapshot).bySession.get(sessionId)
        if (!entry) return null
        const { agent, auxiliary } = entry
        const label = (auxiliary ? '任务会话' : '固定会话') + (agent.archived ? ' · 已归档' : !agent.enabled ? ' · 已停用' : '')
        const title = agent.name + ' · ' + label
        const avatar = h('span', { title, 'aria-label': compact ? title : undefined, 'aria-hidden': !compact, style: { display: 'inline-grid', placeItems: 'center',
          flexShrink: 0, height: 19, minWidth: 19, maxWidth: 36, overflow: 'hidden', whiteSpace: 'nowrap', borderRadius: 6,
          fontSize: 12, background: 'color-mix(in srgb, currentColor 9%, transparent)' } }, agentAvatar(agent.avatar, 14))
        if (compact) return avatar
        return h('button', { type: 'button', style: chip, 'aria-label': '管理智能体 · ' + title, title: '管理智能体 · ' + title, onClick: () => manage(agent.id) },
          avatar, h('span', { style: { maxWidth: '14ch', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' } }, agent.name),
          h('span', { style: { opacity: .7, whiteSpace: 'nowrap' } }, label))
      }
      function ManagedSessionOptions({ sessionId }) {
        const { bySession } = React.useSyncExternalStore(subscribe, snapshot)
        const [busy, setBusy] = React.useState(false)
        const [error, setError] = React.useState('')
        const currentPreset = React.useSyncExternalStore(watch,
          () => ctx.sessions.list.getSnapshot().byId[sessionId]?.projectionValues?.agentPreset)
        const binding = bySession.get(sessionId)
        if (!binding) return null
        const owner = binding.agent
        const expectedPreset = binding.preset
        const mismatch = owner.enabled && currentPreset && expectedPreset && expectedPreset !== currentPreset
        return h(React.Fragment, null, h(Badge, { sessionId }),
          mismatch && h('button', { type: 'button', style: chip, disabled: busy, onClick: async () => {
            setBusy(true)
            setError('')
            try {
              await contextRequest('agents', undefined, { action: 'restorePreset', id: owner.id, sessionId })
            } catch (failure) { setError(failure.message) } finally { setBusy(false) }
          } }, '预设不匹配，发送前请恢复会话原有预设'),
          error && h('span', { role: 'alert' }, error))
      }
      const watch = fn => ctx.sessions.list.subscribe(fn)
      const slot = (name, component) => ctx.slots.inject(name, () => ctx.slots.register({ name, id: 'agent-plus-chat', order: -20 }, component))
      const cleanup = [
        slot('conversation.session.header.actions', Badge),
        slot('sidebar.session.row.trailing', ({ sessionId }) => h(Badge, { sessionId, compact: true })),
        slot('conversation.hero.options', ManagedSessionOptions),
      ]
      if (ctx.uiConversation?.events?.register) {
        const openSession = id => ctx.uiWorkspace.openSession(id)
        cleanup.push(
          ctx.uiConversation.events.register(delegationHistoryDefinition),
          ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
            name: 'conversation.chat.node', key: 'agent-plus-delegation',
          }, ({ sessionId, node, renderFactorySlot }) => h(DelegationHistoryCard, {
            key: sessionId + ':' + node.id, sessionId, ...node.data, renderFactorySlot, openSession,
          }))),
          ctx.slots.inject('conversation.chat.commandview', () => ctx.slots.register({
            name: 'conversation.chat.commandview', key: 'agent-plus-delegate',
          }, () => null)), // The dedicated history node renders this command at its dispatch position.
        )
      }
      cleanup.push(ctx.inputTriggers.registerSource(mentionProvider()))
      agentChanges.add(refresh)
      window.addEventListener('focus', refresh)
      void refresh()
      return () => {
        pending?.abort()
        agentChanges.delete(refresh)
        window.removeEventListener('focus', refresh)
        for (const dispose of cleanup) dispose()
      }
    }

    function isPersonalChat(session) {
      return session?.projectionValues?.agentPreset === personalChatPreset
    }

    function installKanban(ctx) {
      const panel = 'agent-plus-kanban'
      const requestBoard = body => contextRequest('kanban', undefined, body)
      function readAttachment(file) {
        return new Promise((resolve, reject) => {
          const reader = new FileReader()
          reader.onerror = () => reject(new Error('附件读取失败。'))
          reader.onload = () => resolve({ name: file.name, content: reader.result.split(',')[1] })
          reader.readAsDataURL(file)
        })
      }
      const columns = [['todo', '待办'], ['ready', '就绪'], ['running', '执行中'], ['blocked', '阻塞'], ['review', '审阅'], ['done', '完成']]
      const labels = Object.fromEntries([...columns, ['archived', '已归档']])
      function dropTargets(task, autoDispatch) {
        const waiting = task.waiting.length > 0
        const locked = task.currentRunId || task.pendingVerificationRunId
        switch (task.status) {
          case 'todo': return waiting ? ['blocked'] : ['ready', 'blocked']
          case 'ready': {
            const targets = ['blocked']
            if (!locked && (!autoDispatch || !task.assigneeId)) targets.push('todo')
            if (!locked && !waiting) targets.push('done')
            return targets
          }
          case 'blocked': return locked ? [] : waiting ? ['todo'] : ['ready', 'done']
          case 'review': return ['blocked', ...(!locked ? ['ready'] : []), ...(task.candidate ? ['done'] : [])]
          case 'done': return ['archived']
          default: return []
        }
      }

      const runLabels = { preparing: '准备中', sending: '投递中', queued: '排队中', running: '执行中',
        completed: '已提交结果', incomplete: '未提交结果', interrupted: '已中断', unknown: '结果不明',
        timed_out: '已超时', canceled: '已取消', failed: '失败' }
      const waits = { missing: '父任务已删除', unfinished: '等待父任务完成', 'no-summary': '父任务缺少完成摘要',
        'run-unsettled': '父任务的执行尚未结算', 'verification-pending': '父任务的执行待人工核对' }
      const parentStates = { missing: '已删除', unfinished: '未完成', 'no-summary': '缺少完成摘要',
        'run-unsettled': '执行尚未结算', 'verification-pending': '执行待人工核对' }

      // One operation ID per submission; a retry of the same draft reuses it.
      function useOperation() {
        const ref = React.useRef(null)
        return {
          id: () => (ref.current ??= crypto.randomUUID()),
          done: () => { ref.current = null },
        }
      }

      const KanbanIcon = ({ size = 18 }) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M3 4h5v16H3zM10 4h5v10h-5zM17 4h4v7h-4z' }))

      const paths = {
        plus: 'M12 5v14M5 12h14', close: 'M6 6l12 12M18 6 6 18', arrow: 'm8 5 7 7-7 7',
        manage: 'M4 6h16M4 12h16M4 18h16M8 4v4m8 2v4m-6 2v4',
        archive: 'M3 4h18v5H3zM5 9v11h14V9M10 13h4',
        user: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21a8 7 0 0 1 16 0',
        clip: 'M20 11 11 20a6 6 0 0 1-8.5-8.5l9-9a4 4 0 0 1 5.7 5.7l-9 9a2 2 0 0 1-2.8-2.8l8.2-8.2',
        link: 'M9 15l6-6M7 11l-2 2a5 5 0 0 0 7 7l2-2M17 13l2-2a5 5 0 0 0-7-7l-2 2',
        branch: 'M6 3v12m0 0a3 3 0 1 0 0 6 3 3 0 0 0 0-6M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM6 15c7 0 12-1 12-6',
        message: 'M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H9l-5 3v-4a3 3 0 0 1-1-2V7a3 3 0 0 1 3-3Z',
        todo: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0',
        ready: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12h8m-4-4 4 4-4 4',
        running: 'M12 3a9 9 0 1 1-9 9M12 7v5l3 2M4 8l.5-1M7 4.5 8 4',
        blocked: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M6 6l12 12',
        review: 'M2 12Q12-4 22 12 12 28 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
        done: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l3 3 5-6',
      }
      function icon(name, size = 16) {
        return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
          strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: paths[name] }))
      }

      const style = `
        .dsh-kanban {
          --ink:var(--dsw-alias-label-primary,CanvasText); --muted:var(--dsw-alias-label-tertiary,GrayText);
          --secondary:var(--dsw-alias-label-secondary,var(--muted)); --base:var(--dsw-alias-bg-base,Canvas);
          --surface:var(--dsw-alias-bg-layer-2,var(--base)); --line:var(--dsw-alias-border-l3,color-mix(in srgb,currentColor 15%,transparent));
          --hover:var(--dsw-alias-interactive-bg-hover,color-mix(in srgb,currentColor 6%,transparent));
          --focus:var(--dsw-alias-state-business-primary,Highlight); --radius:var(--dsw-radius-md,12px);
          --hairline:var(--dsh-hairline-width,1px); --error:var(--dsw-alias-state-error-primary,#d64b4b);
          container-type:inline-size; color:var(--ink); background:var(--base); font:14px/22px var(--dsw-font-family,system-ui);
          display:flex; flex-direction:column; height:100%; min-height:0; overflow:auto;
          padding:calc(24px + var(--dsh-frame-top-clearance,0px)) clamp(12px,2.5%,28px) 20px; box-sizing:border-box;
        }
        .dsh-kanban *, .dsh-kanban *::before { box-sizing:border-box; }
        .dsh-kanban svg { flex:none; }
        .dsh-kanban h2 { font-size:20px; line-height:28px; font-weight:500; margin:0; }
        .dsh-kanban h3 { font-size:14px; font-weight:500; margin:16px 0 6px; }
        .dsh-kanban small, .dsh-kanban .kb-muted { color:var(--muted); font-size:12px; line-height:18px; display:block; }
        .dsh-kanban :is(button,select,input,textarea) { font:inherit; color:inherit; margin:0; min-width:0; }
        .dsh-kanban button { display:inline-flex; align-items:center; justify-content:center; gap:5px; cursor:pointer;
          border:none; border-radius:var(--radius); padding:0 14px; min-height:36px; background:transparent;
          box-shadow:inset 0 0 0 var(--hairline) var(--line); }
        .dsh-kanban :is(button,input,select,textarea):disabled { opacity:.45; cursor:not-allowed; }
        .dsh-kanban :is(button,summary,input[type=checkbox]):focus-visible { outline:2px solid var(--focus); outline-offset:1px; }
        .dsh-kanban :is(input:not(:where([type=checkbox],[type=file])),textarea,select) { width:100%; height:36px;
          padding:6px 10px; border:var(--hairline) solid var(--dsw-alias-border-l4,var(--line)); border-radius:var(--radius);
          background-color:var(--dsw-alias-bg-layer-1,var(--base)); color:var(--ink); font-size:14px; line-height:22px; font-weight:400; }
        .dsh-kanban :is(input:not([type=checkbox]),textarea,select):focus { outline:none; border-color:var(--focus); }
        .dsh-kanban :is(input,textarea)::placeholder { color:var(--muted); }
        .dsh-kanban select { cursor:pointer; appearance:none; padding-right:30px; text-overflow:ellipsis;
          background-image:linear-gradient(45deg,transparent 48%,var(--secondary) 50% 65%,transparent 67%),
            linear-gradient(-45deg,transparent 48%,var(--secondary) 50% 65%,transparent 67%);
          background-position:right 16px center,right 11px center; background-size:5px 6px; background-repeat:no-repeat; }
        .dsh-kanban input[type=checkbox] { width:15px; height:15px; accent-color:var(--dsw-alias-brand-primary,Highlight); cursor:pointer; }
        .dsh-kanban textarea { min-height:88px; resize:vertical; }
        .dsh-kanban form, .dsh-kanban .kb-stack { display:grid; gap:8px; min-width:0; }
        .dsh-kanban .kb-row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
        .dsh-kanban .kb-grow { flex:1; min-width:0; }
        .dsh-kanban .kb-primary { background:var(--dsw-alias-button-primary-fill,var(--ink));
          color:var(--dsw-alias-label-primary-foreground,var(--base)); box-shadow:none; }
        .dsh-kanban .kb-ghost { color:var(--secondary); box-shadow:none; padding:0 9px; }
        .dsh-kanban .kb-icon { min-height:28px; width:28px; padding:0; border-radius:var(--dsw-radius-sm,8px); }
        .dsh-kanban .kb-head { display:flex; gap:10px; align-items:center; flex-wrap:wrap; margin-bottom:20px; flex:none; }
        .dsh-kanban .kb-switcher { display:flex; align-items:center; gap:4px; max-width:45%; }
        .dsh-kanban .kb-switcher::before { content:''; height:16px; border-left:1px solid var(--line); margin-right:4px; }
        .dsh-kanban .kb-switcher select { width:auto; field-sizing:content; max-width:210px; color:var(--secondary);
          background-color:transparent; border-color:transparent; }
        .dsh-kanban .kb-switcher button { flex:none; }
        .dsh-kanban .kb-switcher select { min-width:0; }
        .dsh-kanban .kb-create.kb-manage { width:min(460px,calc(100% - 32px)); overflow-wrap:anywhere; }
        .dsh-kanban .kb-manage .kb-section { border-top:var(--hairline) solid var(--line); padding-top:14px; }
        .dsh-kanban .kb-manage small { color:var(--secondary); line-height:1.5; }
        .dsh-kanban .kb-manage .kb-danger { color:var(--error); }
        .dsh-kanban .kb-manage .kb-name { flex:1 1 160px; min-width:0; }
        .dsh-kanban .kb-mode { display:flex; gap:6px; align-items:center; color:var(--secondary); font-size:13px; }
        .dsh-kanban .kb-mode::before { content:''; border-radius:50%; width:7px; height:7px; background:var(--muted); }
        .dsh-kanban .kb-mode[data-auto=true]::before { background:var(--dsw-alias-state-success-primary,#249869); }
        .dsh-kanban .kb-head [aria-pressed=true] { color:var(--focus); background:var(--dsw-alias-button-ghost-active-fill,var(--hover)); }
        .dsh-kanban .kb-new-board { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:16px; }
        .dsh-kanban .kb-new-board input { flex:1 1 140px; max-width:320px; }
        .dsh-kanban .kb-board { flex:1 0 140px; display:grid; grid-template-rows:minmax(0,1fr); gap:10px; overflow-x:auto; }
        .dsh-kanban .kb-column { display:grid; grid-template-rows:auto minmax(0,1fr); min-width:0;
          border-radius:var(--dsw-radius-lg,16px); background:var(--dsw-alias-bg-module-platform,var(--hover)); }
        body[data-ds-dark-theme] .dsh-kanban .kb-column { background:var(--dsw-alias-bg-layer-1,var(--hover)); }
        .dsh-kanban .kb-column > header { display:flex; gap:6px; align-items:center; padding:13px 12px 10px; font-weight:500; }
        .dsh-kanban .kb-column > header svg { color:var(--muted); }
        .dsh-kanban [data-status=ready] > header svg { color:var(--focus); }
        .dsh-kanban [data-status=running] > header svg { color:var(--dsw-alias-state-warn-primary,#cc8a23); }
        .dsh-kanban [data-status=blocked] > header svg { color:var(--error); }
        .dsh-kanban [data-status=review] > header svg { color:var(--dsw-static-violet-400,#9a76df); }
        .dsh-kanban [data-status=done] > header svg { color:var(--dsw-alias-state-success-primary,#249869); }
        .dsh-kanban .kb-count { margin-left:auto; color:var(--secondary); font-size:12px; font-weight:400;
          line-height:20px; min-width:20px; padding:0 5px; border-radius:7px; background:var(--hover); text-align:center; }
        .dsh-kanban .kb-cards { overflow:auto; min-width:0; padding:2px 8px 8px; }
        .dsh-kanban .kb-card { display:grid; gap:7px; grid-template-columns:minmax(0,1fr); width:100%; text-align:left;
          box-shadow:inset 0 0 0 var(--hairline) var(--dsw-alias-border-l1,var(--line)),0 1px 3px rgb(0 0 0 / 6%);
          background:var(--surface); border-radius:var(--radius); margin:0 0 8px; padding:12px; overflow-wrap:anywhere; }
        .dsh-kanban .kb-card[draggable=true] { cursor:grab; }
        .dsh-kanban .kb-card[data-dragging=true] { opacity:.55; }
        .dsh-kanban .kb-column[data-drop-target=true] { outline:1px dashed var(--focus); outline-offset:-2px; }
        .dsh-kanban .kb-column[data-drop-over=true] { outline-style:solid; outline-width:2px; }
        .dsh-kanban .kb-card .kb-title { font-weight:500; line-height:21px; }
        .dsh-kanban .kb-card small { display:flex; align-items:center; gap:5px; color:var(--secondary); }
        .dsh-kanban .kb-card .kb-wait { color:var(--dsw-alias-state-warn-label,var(--secondary)); }
        .dsh-kanban .kb-create { position:fixed; inset:0; margin:auto; padding:0; width:min(540px,calc(100% - 32px));
          max-width:none; max-height:none; overflow:hidden; color:var(--ink); background:var(--surface);
          border:0; border-radius:var(--dsw-radius-panel,28px); box-shadow:var(--dsw-elevation-prominent,0 18px 60px rgb(0 0 0 / 20%)); }
        .dsh-kanban .kb-create::backdrop { background:var(--dsw-alias-bg-mask-1,rgb(0 0 0 / 28%)); backdrop-filter:var(--dsw-mask-blur,none); }
        .dsh-kanban .kb-create form { max-height:calc(100dvh - 2 * max(24px,var(--dsh-frame-overlay-top,24px)));
          grid-template-rows:auto minmax(0,1fr) auto; grid-template-columns:minmax(0,1fr); gap:0; }
        .dsh-kanban .kb-create header { padding:20px 24px 12px; }
        .dsh-kanban .kb-create h2 { font-size:16px; line-height:24px; }
        .dsh-kanban .kb-create footer { padding:16px 24px 24px; justify-content:flex-end; }
        .dsh-kanban .kb-create footer button { min-width:72px; }
        .dsh-kanban .kb-create [role=alert] { margin:0; flex:1 1 160px; overflow-wrap:anywhere; }
        .dsh-kanban .kb-create fieldset { margin:0; padding:4px 24px; border:0; min-width:0; min-height:0;
          display:grid; grid-template-columns:minmax(0,1fr); gap:16px; overflow:auto; overscroll-behavior:contain; }
        .dsh-kanban .kb-create label:not(.kb-row) { display:grid; gap:6px; min-width:0; color:var(--secondary); font-size:13px; line-height:20px; }
        .dsh-kanban .kb-assignment { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr)); align-items:start; gap:12px; }
        .dsh-kanban .kb-assignment > .kb-stack { display:contents; }
        .dsh-kanban .kb-assignment .kb-workspace { order:1; grid-column:1/-1; }
        .dsh-kanban .kb-attachments { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
        .dsh-kanban .kb-attachments button { font-size:13px; min-height:32px; }
        .dsh-kanban .kb-attachment { display:flex; gap:6px; align-items:center; color:var(--secondary); font-size:13px; }
        .dsh-kanban .kb-attachment span { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
        .dsh-kanban .kb-create details { border-top:var(--hairline) solid var(--line); padding-top:12px; }
        .dsh-kanban .kb-create summary { display:flex; gap:7px; align-items:center; cursor:pointer; color:var(--secondary); font-size:13px; }
        .dsh-kanban .kb-create summary::-webkit-details-marker { display:none; }
        .dsh-kanban .kb-create summary svg:last-child { margin-left:auto; }
        .dsh-kanban .kb-create details[open] > summary svg:last-child { transform:rotate(90deg); }
        .dsh-kanban .kb-create details[open] > summary { margin-bottom:12px; }
        .dsh-kanban .kb-parents { display:grid; gap:2px; max-height:150px; overflow:auto; }
        .dsh-kanban .kb-parents label { cursor:pointer; padding:5px; flex-wrap:nowrap; overflow-wrap:anywhere; }
        .dsh-kanban .kb-parents input { flex:none; }
        @media (hover:hover) {
          .dsh-kanban button:enabled:hover, .dsh-kanban .kb-switcher select:hover, .dsh-kanban .kb-parents label:hover { background-color:var(--hover); }
          .dsh-kanban .kb-primary:enabled:hover { background:var(--dsw-alias-button-primary-hover,var(--ink)); }
          .dsh-kanban .kb-card:enabled:hover { background:var(--surface); box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l4,var(--line)),0 2px 5px rgb(0 0 0 / 6%); }
        }
        @container (max-width:720px) {
          .dsh-kanban .kb-mode { order:2; font-size:12px; }
          .dsh-kanban .kb-archive span { display:none; }
          .dsh-kanban .kb-head { gap:6px; }
        }
        @container (max-width:480px) {
          .dsh-kanban .kb-switcher { order:1; flex:1 1 50%; max-width:100%; }
          .dsh-kanban .kb-switcher::before { display:none; }
          .dsh-kanban .kb-switcher select { max-width:calc(100% - 64px); }
        }
        @media (pointer:coarse) {
          .dsh-kanban :is(input:not(:where([type=checkbox],[type=file])),textarea,select) { font-size:16px; }
        }
        .dsh-kanban .kb-detail { position:fixed; overflow-wrap:anywhere; inset:0 0 0 auto; width:min(520px,100%); display:flex; flex-direction:column; overflow:hidden; box-sizing:border-box;
          background:var(--dsw-alias-bg-base,Canvas); border-left:1px solid var(--line); box-shadow:-8px 0 24px rgb(0 0 0 / 12%); }
        .dsh-kanban .kb-detail-head { flex:none; padding:16px 20px; border-bottom:1px solid var(--line); }
        .dsh-kanban .kb-detail-head .kb-delete:enabled { color:var(--error); }
        .dsh-kanban .kb-detail-head h2 { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; }
        .dsh-kanban .kb-detail-body { flex:1; min-height:0; overflow:auto; overscroll-behavior:contain; padding:12px 20px 20px; }
        .dsh-kanban .kb-list > li { margin-bottom:6px; }
        .dsh-kanban [role=alert] { color:var(--error); }
        .dsh-kanban pre { white-space:pre-wrap; margin:0; font:inherit; }
      `

      // A bare prefix is a pending workspace choice, never a persisted assignment.
      const defaultChoice = 'default:'
      function assigneeLabel(task) {
        if (!task.assigneeName) return task.assigneeId ? '负责人不可用' : '未指定负责人'
        return task.assigneeName + (task.assigneeEnabled === false ? '（已停用）' : '')
      }
      function Assignee({ agents, draft, setDraft, operation, disabled }) {
        const workspaces = agents.filter(agent => agent.defaultAgent && agent.enabled)
        const isDefault = draft.assigneeId.startsWith(defaultChoice)
        const workspaceId = draft.workspaceId || (isDefault ? draft.assigneeId.slice(defaultChoice.length) : '')
        const selected = workspaces.find(agent => agent.workspaceId === workspaceId)
        function change(event) {
          operation.done()
          const value = event.target.value
          const nextWorkspace = selected?.workspaceId ?? (workspaces.length === 1 ? workspaces[0].workspaceId : '')
          setDraft(current => ({ ...current, workspaceId: nextWorkspace, executionSessionId: '', executionSourceTaskId: '',
            assigneeId: value === defaultChoice && nextWorkspace ? defaultChoice + nextWorkspace : value }))
        }
        function changeWorkspace(event) {
          operation.done()
          const value = event.target.value
          setDraft(current => ({ ...current, workspaceId: value.slice(defaultChoice.length), executionSessionId: '', executionSourceTaskId: '',
            assigneeId: isDefault ? value : current.assigneeId }))
        }
        return h('div', { className: 'kb-stack', style: { gridTemplateColumns: 'minmax(0,1fr)' } },
          h('label', null, '负责智能体',
            h('select', { 'aria-label': '负责智能体', value: isDefault ? defaultChoice : draft.assigneeId, onChange: change, disabled },
              h('option', { value: '' }, '不指定负责人'),
              h('option', { value: defaultChoice, disabled: !workspaces.length }, workspaces.length ? '默认 Agent' : '默认 Agent（暂无可用工作区）'),
              agents.filter(agent => !agent.defaultAgent).map(agent =>
                h('option', { key: agent.id, value: agent.id }, agent.name + (agent.enabled ? '' : '（已停用）'))))),
          h('label', { className: 'kb-workspace' }, '执行工作区',
            h('select', { 'aria-label': '执行工作区', title: selected?.workspace,
              value: selected?.id ?? defaultChoice, onChange: changeWorkspace, disabled },
              h('option', { value: defaultChoice }, workspaceId && !selected ? '原工作区不可用' : '请选择工作区'),
              workspaces.map(agent => h('option', { key: agent.id, value: agent.id }, agent.workspace)))))
      }

      function ExecutionSession({ draft, setDraft, operation, send, tasks, taskId, disabled }) {
        const [sessions, setSessions] = React.useState(null)
        const [error, setError] = React.useState('')
        const existing = draft.executionMode === 'existing'
        const sourceMode = draft.executionMode === 'source'
        const sources = tasks.filter(task => task.id !== taskId && task.assigneeId === draft.assigneeId &&
          task.workspaceId === draft.workspaceId && !task.worktree)
        const eligible = draft.workspaceId && draft.assigneeId && draft.assigneeId !== defaultChoice
        React.useEffect(() => {
          let live = true
          setSessions(null)
          setError('')
          if (existing && eligible) {
            send({ action: 'executionSessions', workspaceId: draft.workspaceId, assigneeId: draft.assigneeId }).then(rows => {
              if (live) setSessions(rows)
            }).catch(failure => { if (live) setError(failure.message) })
          }
          return () => { live = false }
        }, [existing, draft.workspaceId, draft.assigneeId, send])
        const selected = sessions?.some(row => row.id === draft.executionSessionId)
        return h('div', { className: 'kb-stack' },
          h('label', null, '执行会话',
            h('select', { 'aria-label': '执行会话', value: draft.executionMode, disabled, onChange: event => {
              operation.done()
              const mode = event.target.value
              setDraft(current => ({ ...current, executionMode: mode, executionSessionId: '', executionSourceTaskId: '', ...(['existing', 'source'].includes(mode) && { worktree: false }) }))
            } },
              h('option', { value: 'auto' }, '复用上次执行会话（默认）'),
              h('option', { value: 'new' }, '每次新建会话'),
              h('option', { value: 'existing', disabled: !eligible && !existing }, '使用已有会话'),
              h('option', { value: 'source', disabled: !eligible && !sourceMode }, '复用其他任务的会话'))),
          draft.executionMode === 'auto' && h('small', null, draft.worktree ? '独立工作树每次执行都会新建会话。' : '首次执行时新建会话，之后优先复用本任务的上次会话。'),
          existing && h('label', null, '选择已有会话',
            h('select', { 'aria-label': '选择已有会话', disabled: disabled || !eligible || !sessions, value: draft.executionSessionId,
              onChange: event => { operation.done(); setDraft(current => ({ ...current, executionSessionId: event.target.value })) } },
              h('option', { value: '' }, !eligible ? '先选择负责人和工作区' : sessions ? '请选择会话' : '正在读取会话…'),
              draft.executionSessionId && !selected && h('option', { value: draft.executionSessionId, disabled: true }, sessions ? '原会话不可用' : '已选会话'),
              ...(sessions ?? []).map(row => h('option', { key: row.id, value: row.id }, row.title + (row.running ? '（执行中）' : ''))))),
          existing && error && h('small', { role: 'alert' }, error),
          existing && sessions?.length === 0 && h('small', null, '当前工作区没有与负责人匹配的会话。普通会话需先选中对应智能体。'),
          existing && h('small', null, '任务将在所选会话空闲后执行，停止任务时保留原会话。'),
          sourceMode && h('label', null, '会话来源任务',
            h('select', { 'aria-label': '会话来源任务', value: draft.executionSourceTaskId, disabled: disabled || !eligible,
              onChange: event => { operation.done(); setDraft(current => ({ ...current, executionSourceTaskId: event.target.value })) } },
              h('option', { value: '' }, eligible ? (sources.length ? '请选择任务' : '暂无匹配的来源任务') : '先选择负责人和工作区'),
              draft.executionSourceTaskId && !sources.some(task => task.id === draft.executionSourceTaskId) &&
                h('option', { value: draft.executionSourceTaskId, disabled: true }, '原来源任务不可用'),
              sources.map(task => h('option', { key: task.id, value: task.id }, task.title)))),
          sourceMode && h('small', null, '自动添加来源任务为依赖，等待其执行完成后复用会话。'))
      }

      const missingExecutionSession = draft => (draft.executionMode === 'existing' && !draft.executionSessionId) ||
        (draft.executionMode === 'source' && !draft.executionSourceTaskId)
      const missingExecutionWorkspace = (draft, agents) => Boolean(draft.assigneeId &&
        !agents.some(agent => agent.defaultAgent && agent.enabled && agent.workspaceId === draft.workspaceId))

      function reviewContent(context) {
        return h('details', null, h('summary', null, '原任务 · ' + context.title),
          h('pre', null, context.body), h('h3', null, '候选摘要'), h('pre', null, context.summary))
      }

      function NotificationSelect({ label, value, onChange, targets, im, inherited }) {
        const missing = value && value !== 'inherit' && !targets.some(target => target.id === value)
        return h('label', null, label,
          h('select', { 'aria-label': label, value, onChange, disabled: !value && !targets.length },
            inherited && h('option', { value: 'inherit' }, '跟随看板 · ' + inherited),
            h('option', { value: '' }, '不通知'),
            missing && h('option', { value, disabled: true }, '原目标不可用'),
            targets.map(target => h('option', { key: target.id, value: target.id }, target.label))),
          !targets.length && h('small', null, im ? '暂无已授权的 IM 会话。' : 'IM 投递未启用或不可用。'))
      }

      function TaskDialog({ send, agents, tasks, onDone, onCancel, worktrees, im, targets, defaultNotify, source }) {
        const dialog = React.useRef(null)
        const title = React.useRef(null)
        const picker = React.useRef(null)
        React.useLayoutEffect(() => {
          const node = dialog.current
          node.showModal()
          title.current.focus()
          return () => node.close()
        }, [])
        const operation = useOperation()
        const inherited = targets.find(target => target.id === defaultNotify)
        const [draft, setDraft] = React.useState({ title: source?.title ?? '', body: source?.body ?? '',
          assigneeId: '', workspaceId: source?.workspaceId ?? '', executionMode: 'auto', executionSessionId: '', executionSourceTaskId: '', parents: [], reviewerId: '', worktree: false, notify: inherited ? 'inherit' : '', files: [] })
        const notifyTarget = draft.notify === 'inherit' ? inherited?.id : draft.notify
        const recipient = targets.find(target => target.id === notifyTarget)
        const notifyLabel = recipient ? (draft.notify === 'inherit' ? '跟随看板 · ' : '') + recipient.label : '不通知'
        const reuseSession = ['existing', 'source'].includes(draft.executionMode)
        const worktreeHint = reuseSession ? '任务将沿用原会话的执行环境，无法单独指定工作树。'
          : !worktrees ? '当前不支持独立工作树，任务仍可在所选工作区中执行。' : ''
        const [error, setError] = React.useState('')
        const [busy, setBusy] = React.useState(false)
        const edit = field => event => { operation.done(); setDraft({ ...draft, [field]: event.target.value }) }
        async function submit(event) {
          event.preventDefault()
          setBusy(true)
          setError('')
          try {
            const attachments = await Promise.all(draft.files.map(readAttachment))
            await send({ action: 'create', operationId: operation.id(), title: draft.title, body: draft.body,
              reviewSourceId: source?.id, reviewerId: draft.reviewerId || undefined, worktree: draft.worktree, notifyTarget: notifyTarget || null, attachments,
              assigneeId: draft.assigneeId || null, workspaceId: draft.workspaceId || null, freshSession: draft.executionMode === 'new', executionSessionId: draft.executionSessionId || null, executionSourceTaskId: draft.executionSourceTaskId || null, parents: draft.parents })
            operation.done()
            onDone()
          } catch (failure) {
            setError(failure.message)
          } finally {
            setBusy(false)
          }
        }
        const choices = agents.filter(agent => agent.enabled)
        const parents = tasks.filter(task => task.status !== 'archived')
        const parentCount = new Set([...draft.parents, ...(draft.executionSourceTaskId ? [draft.executionSourceTaskId] : [])]).size
        function updateFiles(files) {
          operation.done()
          setError('')
          setDraft(current => ({ ...current, files }))
        }
        function attach(event) {
          const files = [...draft.files, ...event.target.files]
          event.target.value = ''
          if (files.length > 4 || files.some(file => file.size > 2 * 1024 * 1024)) {
            setError('最多添加 4 个附件，每个不超过 2 MiB。')
            return
          }
          updateFiles(files)
        }
        return h('dialog', { className: 'kb-create', ref: dialog, 'aria-label': '新建任务',
          onCancel: event => {
            // The attachment picker also emits a bubbling cancel event.
            if (event.target !== event.currentTarget) return
            event.preventDefault()
            if (!busy) onCancel()
          } },
          h('form', { onSubmit: submit, 'aria-label': '新建任务' },
            h('header', { className: 'kb-row' },
              h('h2', { className: 'kb-grow' }, '新建任务'),
              h('button', { type: 'button', className: 'kb-ghost kb-icon', 'aria-label': '关闭', disabled: busy, onClick: onCancel }, icon('close', 18))),
            h('fieldset', { disabled: busy },
              h('label', null, '标题', h('input', { ref: title, 'aria-label': '标题', placeholder: '输入任务标题',
                value: draft.title, onChange: edit('title'), required: true, maxLength: 200 })),
              h('label', null, '正文', h('textarea', { 'aria-label': '正文', placeholder: '描述任务目标和要求', value: draft.body, onChange: edit('body') })),
              source?.reviewContext && reviewContent(source.reviewContext),
              h('div', { className: 'kb-assignment' },
                h(Assignee, { agents: choices, draft, setDraft, operation }),
                h(ExecutionSession, { draft, setDraft, operation, send, tasks }),
                h('label', null, '审阅智能体', h('select', { 'aria-label': '审阅智能体', value: draft.reviewerId, onChange: edit('reviewerId') },
                  h('option', { value: '' }, '仅人工审阅'),
                  choices.filter(agent => !agent.defaultAgent).map(agent => h('option', { key: agent.id, value: agent.id }, '协助审阅 · ' + agent.name))))),
              h('div', { className: 'kb-stack' },
                h('div', { className: 'kb-attachments' },
                  h('input', { type: 'file', hidden: true, multiple: true, ref: picker, onChange: attach }),
                  h('button', { type: 'button', disabled: draft.files.length >= 4, onClick: () => picker.current.click() }, icon('clip'), '添加附件'),
                  h('small', null, '最多 4 个，每个不超过 2 MiB')),
                draft.files.map((file, index) => h('div', { className: 'kb-attachment', key: index },
                  icon('clip', 14), h('span', { className: 'kb-grow', title: file.name }, file.name),
                  h('small', null, Math.ceil(file.size / 1024) + ' KiB'),
                  h('button', { type: 'button', className: 'kb-ghost kb-icon', 'aria-label': '移除附件 ' + file.name,
                    onClick: () => updateFiles(draft.files.filter((_, i) => i !== index)) }, icon('close'))))),
              parents.length > 0 && h('details', null,
                h('summary', null, icon('link'), '父任务', h('small', null, parentCount ? '已选 ' + parentCount + ' 项' : '可多选'), icon('arrow', 14)),
                h('div', { className: 'kb-parents', role: 'group', 'aria-label': '父任务' },
                  parents.map(task => h('label', { className: 'kb-row', key: task.id },
                    h('input', { type: 'checkbox', checked: draft.parents.includes(task.id) || draft.executionSourceTaskId === task.id, disabled: draft.executionSourceTaskId === task.id, onChange: event => {
                      operation.done()
                      const checked = event.target.checked
                      setDraft(current => ({ ...current, parents: checked ? [...current.parents, task.id] : current.parents.filter(id => id !== task.id) }))
                    } }), task.title)))),
              h('details', null,
                h('summary', null, icon('branch'), '执行环境', h('small', null, reuseSession ? '沿用原会话' : draft.worktree ? '独立工作树' : '所选工作区'), icon('arrow', 14)),
                h('div', { className: 'kb-stack' },
                  h('label', { className: 'kb-row' }, h('input', { type: 'checkbox', checked: draft.worktree, disabled: !worktrees || reuseSession,
                    'aria-describedby': worktreeHint ? 'kb-worktree-hint' : undefined,
                    onChange: event => { operation.done(); setDraft({ ...draft, worktree: event.target.checked }) } }),
                    '在独立 Git 工作树中执行'),
                  worktreeHint && h('small', { id: 'kb-worktree-hint' }, worktreeHint))),
              h('details', null,
                h('summary', null, icon('message'), '消息通知', h('small', null, notifyLabel), icon('arrow', 14)),
                h('div', { className: 'kb-stack' },
                  h(NotificationSelect, { label: '通知目标', value: draft.notify, onChange: edit('notify'), targets, im,
                    inherited: inherited?.label || (draft.notify === 'inherit' ? '默认目标不可用' : undefined) }),
                  recipient && h('small', null, '任务完成、阻塞或待审阅时，发送任务标题、状态和 ID。'),
                  defaultNotify && !inherited && !recipient && h('small', null, '看板默认目标不可用，本次不会发送通知。')))),
            h('footer', { className: 'kb-row' },
              error && h('p', { role: 'alert' }, error),
              h('button', { type: 'button', disabled: busy, onClick: onCancel }, '取消'),
              h('button', { type: 'submit', className: 'kb-primary', disabled: busy || !draft.title.trim() || missingExecutionWorkspace(draft, agents) || missingExecutionSession(draft) }, busy ? '创建中…' : '创建'))))
      }

      function Detail({ id, agents, tasks, close, changed, send, select, copyReview, autoDispatch }) {
        const [detail, setDetail] = React.useState(null)
        const [error, setError] = React.useState('')
        const [draft, replaceDraft] = React.useState(null)
        const dirty = React.useRef(false)
        const setDraft = update => { dirty.current = true; replaceDraft(update) }
        const draftFrom = task => ({ baseRevision: task.revision, title: task.title, body: task.body, assigneeId: task.assigneeId ?? '', workspaceId: task.workspaceId ?? '',
          executionMode: task.executionSourceTaskId ? 'source' : task.executionSessionId ? 'existing' : task.freshSession ? 'new' : 'auto', executionSessionId: task.executionSessionId ?? '', executionSourceTaskId: task.executionSourceTaskId ?? '', worktree: !!task.worktree })
        const [text, setText] = React.useState({ comment: '', summary: '', reason: '', parent: '' })
        const [busy, setBusy] = React.useState(false)
        const operation = useOperation()
        const loadSequence = React.useRef(0)
        const load = React.useCallback(async (valid = () => true) => {
          const sequence = ++loadSequence.current
          const result = await send({ action: 'detail', id, archived: true })
          if (sequence !== loadSequence.current || !valid()) return
          setDetail(result)
          replaceDraft(current => current && dirty.current ? current : draftFrom(result.task))
        }, [id, send])
        React.useEffect(() => { load().catch(failure => setError(failure.message)) }, [load])
        const listed = tasks.find(task => task.id === id)
        React.useEffect(() => {
          if (!busy && detail && listed && (listed.revision > detail.task.revision ||
              (listed.revision === detail.task.revision && listed.status !== detail.task.status))) {
            load().catch(failure => setError(failure.message))
          }
        }, [listed?.revision, listed?.status, detail?.task.revision, detail?.task.status, busy, load])
        async function act(body, after) {
          setBusy(true)
          setError('')
          try {
            await send({ ...body, operationId: operation.id() })
            operation.done()
            if (body.action === 'update') dirty.current = false
            after?.()
            if (body.action === 'delete') {
              close()
              changed()
              return
            }
            await load()
            changed()
          } catch (failure) {
            // Keep the draft; show the current record next to it.
            if (failure.current) {
              operation.done()
              await load().catch(() => setDetail(current => current && { ...current, task: { ...current.task, ...failure.current } }))
            }
            setError(failure.message)
          } finally {
            setBusy(false)
          }
        }
        React.useEffect(() => {
          if (!detail || busy) return
          // A retired or released reservation can still surface as a late host session.
          let refreshIn = detail.task.currentRunId ? 3000 : Infinity
          for (const run of detail.runs) {
            if (!run.stop || run.archived || run.cleanupConfirmed || (!run.sessionId && !run.reservationId)) continue
            const dormant = !run.sessionId && (run.reservationReleased || run.reconcileRetired)
            const delay = run.reconcileAfter ? run.reconcileAfter - Date.now() : dormant ? 30000 : 3000
            refreshIn = Math.min(refreshIn, Math.max(3000, delay))
          }
          if (!Number.isFinite(refreshIn)) return
          let active = true
          const timer = setTimeout(async () => {
            try {
              await load(() => active)
            } catch (error) { if (active) setError(error.message) }
          }, refreshIn)
          return () => { active = false; clearTimeout(timer) }
        }, [detail, busy, id, load])
        if (!detail) return h('aside', { className: 'kb-detail' },
          h('div', { className: 'kb-detail-body' }, error ? h('p', { role: 'alert' }, error) : '加载中…'))
        async function download(fileId) {
          try {
            const { content, name } = await send({ action: 'download', id, fileId })
            const data = Uint8Array.from(atob(content), char => char.charCodeAt(0))
            const link = document.createElement('a')
            link.href = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }))
            link.download = name
            link.click()
            setTimeout(() => URL.revokeObjectURL(link.href), 1000)
          } catch (failure) { setError(failure.message) }
        }
        const { task } = detail
        const active = detail.runs.find(run => run.id === task.currentRunId)
        const stopping = Boolean(active?.stop)
        const verification = detail.runs.find(run => run.id === task.pendingVerificationRunId)
        const locked = Boolean(task.currentRunId) || task.status === 'archived'
        const revision = task.revision
        const field = name => event => { operation.done(); setDraft({ ...draft, [name]: event.target.value }) }
        const typed = name => event => {
          const value = event.target.value
          operation.done()
          setText(current => ({ ...current, [name]: value }))
        }
        // Only clear the submitted value. Other fields and newer drafts can change while the request is pending.
        const clearSubmitted = name => () => setText(current =>
          current[name] === text[name] ? { ...current, [name]: '' } : current)
        const transition = (to, extra = {}, after) => act({ action: 'transition', id, revision, to, ...extra }, after)
        const dependencyEditable = ['todo', 'ready', 'blocked'].includes(task.status)
        const showStatusActions = !['done', 'archived'].includes(task.status) || !!task.pendingVerificationRunId
        const relatedReviewTasks = tasks.filter(row => row.reviewOf?.taskId === id)
        const deleteBlocked = [task, ...relatedReviewTasks].some(row => row.status === 'running' || row.currentRunId || row.pendingVerificationRunId)
        function deleteTask() {
          const message = '删除「' + task.title + '」及其评论和看板历史？关联依赖将解除，下游任务可能自动就绪。' +
            (relatedReviewTasks.some(row => !['done', 'archived'].includes(row.status)) ? '待处理的关联审阅将被取消并归档。' : '') +
            '此操作无法撤销。已产生的执行会话、工作树和文件将保留。'
          if (window.confirm(message)) {
            operation.done()
            void act({ action: 'delete', id, revision })
          }
        }
        const header = h('div', { className: 'kb-row kb-detail-head' },
          h('h2', { className: 'kb-grow', title: task.title }, task.title),
          h('button', { onClick: () => load().catch(error => setError(error.message)) }, '刷新'),
          task.status === 'done' && h('button', { disabled: busy, onClick: () => transition('archived') }, '归档'),
          h('button', { className: 'kb-delete', disabled: busy || deleteBlocked, title: deleteBlocked ? '先停止执行并完成核对' : '删除任务',
            'aria-label': '删除任务', onClick: deleteTask }, '删除'),
          h('button', { onClick: close }, '关闭'))
        const body = h('div', { className: 'kb-detail-body' },
          h('small', null, labels[task.status] + ' · 修订 ' + revision + (task.assigneeId ? ' · ' + assigneeLabel(task) : '')),
          error && h('p', { role: 'alert' }, error),
          deleteBlocked && h('small', null, '删除前请先停止任务或关联审阅的执行，等待结算并完成待核对项。'),
          h('h3', null, '编辑'),
          draft.baseRevision !== revision && h('div', { className: 'kb-stack', role: 'status' },
            h('p', null, '任务已变化，请核对当前内容后重试。'),
            h('strong', null, task.title), h('pre', null, task.body),
            h('button', { disabled: busy, onClick: () => { operation.done(); dirty.current = false; replaceDraft(draftFrom(task)); setError('') } }, '使用当前任务内容')),
          h('div', { className: 'kb-stack' },
            h('input', { 'aria-label': '标题', value: draft.title, onChange: field('title'), disabled: locked || busy }),
            h('textarea', { 'aria-label': '正文', placeholder: '正文', value: draft.body, onChange: field('body'), disabled: locked || busy }),
            h(Assignee, { agents, draft, setDraft, operation, disabled: locked || busy }),
            h(ExecutionSession, { draft, setDraft, operation, send, tasks, taskId: id, disabled: locked || busy }),
            h('div', { className: 'kb-row' }, h('button', { disabled: busy || locked || !draft.title.trim() || missingExecutionWorkspace(draft, agents) || missingExecutionSession(draft), onClick: () => act({ action: 'update', id, revision: draft.baseRevision,
              title: draft.title, body: draft.body, assigneeId: draft.assigneeId || null, workspaceId: draft.workspaceId || null,
              freshSession: draft.executionMode === 'new', executionSessionId: draft.executionSessionId || null, executionSourceTaskId: draft.executionSourceTaskId || null, worktree: draft.worktree }) }, '保存'),
            locked && h('small', null, task.currentRunId ? '有未结束的执行，暂不能编辑。' : '已归档任务不能编辑。'))),
          task.worktree && h('small', null, '使用独立 Git 工作树'),
          task.reviewContext && reviewContent(task.reviewContext),
          task.reviewOf && tasks.some(row => row.id === task.reviewOf.taskId) && h('button', { onClick: () => select(task.reviewOf.taskId) }, '查看原任务'),
          task.reviewOf && task.status === 'archived' && h('button', {
            disabled: !task.reviewContext, title: task.reviewContext ? undefined : '缺少本次审阅的原任务或候选摘要',
            onClick: () => copyReview(task),
          }, '复制为独立任务'),
          task.reviewTaskId && h('button', { onClick: () => select(task.reviewTaskId) }, '查看审阅任务'),
          task.requireHumanReview && h('small', null, '必须由人工审核，智能体不可直接完成'),
          task.reviewerId && h('small', null, '协助审阅 · ' + (agents.find(a => a.id === task.reviewerId)?.name ?? '不可用')),
          [['附件', task.attachments], ['产出物', task.artifacts]].map(([label, files]) => files?.length ?
            h('div', { key: label }, h('h3', null, label), files.map(file => h('button', { key: file.id, onClick: () => download(file.id) },
              file.name + ' · ' + file.size + ' B ↓'))) : null),
          detail.notifications?.map((notice, index) => h('small', { key: index }, 'IM 通知 · ' +
            ({ pending: '等待发送', sending: '发送中', sent: '已发送', failed: '发送失败', unknown: '回执不明' })[notice.status] +
            ' · ' + new Date(notice.at).toLocaleString())),
          task.retryAt > Date.now() && h('small', null, '最早重试时间为 ' + new Date(task.retryAt).toLocaleString()),
          task.summary && h('div', null, h('h3', null, '完成摘要'), h('pre', null, task.summary)),
          task.candidate && h('div', null, h('h3', null, '候选摘要'), h('pre', null, task.candidate.summary)),
          showStatusActions && h('h3', null, '状态'),
          showStatusActions && h('div', { className: 'kb-stack' },
            h('div', { className: 'kb-row' },
              task.status === 'todo' && h('button', { disabled: busy || task.waiting.length > 0, onClick: () => transition('ready') }, '推进为就绪'),
              task.status === 'ready' && dropTargets(task, autoDispatch).includes('todo') &&
                h('button', { disabled: busy, onClick: () => transition('todo') }, '移回待办'),
              task.status === 'running' && h('button', { disabled: busy || stopping,
                onClick: () => act({ action: 'stop', id, runId: task.currentRunId }) }, stopping ? '正在停止' : '停止执行'),
              task.pendingVerificationRunId && h('button', { disabled: busy, onClick: () => {
                const effect = task.status !== 'blocked' ? '确认后保留当前任务状态。'
                  : verification?.stop?.kind === 'user' ? '确认后任务仍会阻塞，可手动完成或解除阻塞。'
                    : '确认后任务将按依赖状态回到待办或就绪，开启自动派发时可能重新执行。'
                if (window.confirm('已核对原会话，确认执行已停止、消息不会再次执行？' + effect)) {
                  act({ action: 'verify', id, revision, runId: task.pendingVerificationRunId })
                }
              } }, '确认已核对'),
              task.status === 'blocked' && h('button', { disabled: busy || Boolean(task.currentRunId || task.pendingVerificationRunId), onClick: () => transition('ready') }, '解除阻塞'),
              task.status === 'review' && h('button', { disabled: busy, onClick: () => transition('done', { runId: task.candidate?.runId }) }, '批准')),
            ['ready', 'blocked'].includes(task.status) && !locked && !task.pendingVerificationRunId && !task.waiting.length &&
              h('div', { className: 'kb-row' },
              h('input', { 'aria-label': '完成摘要', placeholder: '完成摘要', value: text.summary, onChange: typed('summary') }),
              h('button', { disabled: busy || !text.summary.trim(), onClick: () => transition('done', { summary: text.summary }, clearSubmitted('summary')) }, '完成')),
            ['todo', 'ready', 'review'].includes(task.status) && !stopping && h('div', { className: 'kb-row' },
              h('input', { 'aria-label': '原因', placeholder: task.status === 'review' ? '退回或阻塞原因' : '阻塞原因', value: text.reason, onChange: typed('reason') }),
              h('button', { disabled: busy || !text.reason.trim(), onClick: () => transition('blocked', { reason: text.reason }, clearSubmitted('reason')) }, '阻塞'),
              task.status === 'review' && h('button', { disabled: busy || !!task.currentRunId || !!task.pendingVerificationRunId || !text.reason.trim(), onClick: () => transition('ready', { reason: text.reason, runId: task.candidate?.runId }, clearSubmitted('reason')) }, '退回'))),
          detail.runs.length > 0 && h('div', null, h('h3', null, '执行记录'),
            h('ul', { className: 'kb-list' }, detail.runs.map(run => h('li', { key: run.id },
              h('small', null, new Date(run.claimedAt).toLocaleString() + ' · ' + (run.stop && !run.endedAt ? '正在停止' : runLabels[run.status] ?? run.status)),
              run.archived && h('small', null, '执行会话已归档'),
              run.reusedSession && h('small', null, run.cleanupConfirmed ? '已停止，保留原会话' : '使用已有会话'),
              run.reconcileAfter && !run.archived && !run.cleanupConfirmed && h('div', { className: 'kb-row' },
                h('small', null, '会话清理未完成，下次重试不早于 ' + new Date(run.reconcileAfter).toLocaleString()),
                h('button', { disabled: busy, onClick: () => act({ action: 'retryCleanup', id, runId: run.id }) }, '立即重试清理')),
              run.sessionId && h('button', { onClick: () => ctx.uiWorkspace.openSession(run.sessionId) }, '打开执行会话'),
              run.worktree && h('pre', null, run.worktree.branch + '\n' + run.worktree.path),
              run.endReason && h('pre', null, run.endReason),
              run.activations?.filter(child => !child.end).map(child => h('button', { key: child.runId,
                onClick: () => ctx.uiWorkspace.openSession(child.id) }, '核对子代理 ' + child.id)),
              run.estimate && h('small', null, run.estimate.chars + ' 字符 · ' + (run.estimate.window ?
                '估算 ' + run.estimate.tokens + ' / ' + run.estimate.available + ' Token' : '未核验 Token 预算')))))),
          h('h3', null, '依赖'),
          h('ul', { className: 'kb-list' }, detail.parents.map(parent => h('li', { key: parent.id },
            (parent.title ?? parent.id) + ' · ' + (labels[parent.status] ?? '已删除') + (parent.wait && parent.wait !== 'unfinished' ? ' · ' + parentStates[parent.wait] : ''),
            parent.sessionId && h('button', { onClick: () => ctx.uiWorkspace.openSession(parent.sessionId) }, '查看父任务执行'),
            dependencyEditable && parent.id !== task.executionSourceTaskId && h('button', { disabled: busy, onClick: () => act({ action: 'unlink', parentId: parent.id, childId: id, revision }) }, '移除')))),
          dependencyEditable && h('div', { className: 'kb-row' },
            h('select', { 'aria-label': '添加父任务', value: text.parent, onChange: typed('parent') },
              h('option', { value: '' }, '选择父任务'),
              tasks.filter(other => other.id !== id && !detail.parents.some(parent => parent.id === other.id))
                .map(other => h('option', { key: other.id, value: other.id }, other.title))),
            h('button', { disabled: busy || !text.parent, onClick: () => act({ action: 'link', parentId: text.parent, childId: id, revision }, clearSubmitted('parent')) }, '添加')),
          detail.children.length > 0 && h('small', null, '下游：' + detail.children.map(child => child.title).join('、')),
          h('h3', null, '评论'),
          h('ul', { className: 'kb-list' }, detail.comments.map(comment => h('li', { key: comment.id },
            h('small', null, author(comment.author, agents) + ' · ' + new Date(comment.createdAt).toLocaleString()), h('pre', null, comment.body)))),
          task.status !== 'archived' && h('div', { className: 'kb-stack' },
            h('textarea', { 'aria-label': '评论', value: text.comment, onChange: typed('comment') }),
            h('div', null, h('button', { disabled: busy || !text.comment.trim(), onClick: () => act({ action: 'comment', id, body: text.comment }, clearSubmitted('comment')) }, '评论'))),
          h('h3', null, '历史'),
          h('ul', { className: 'kb-list' }, detail.events.map(event => h('li', { key: event.revision },
            h('small', null, '#' + event.revision + ' · ' + author(event.actor, agents) + ' · ' + new Date(event.at).toLocaleString() +
              (event.to ? ' · ' + (event.from ? labels[event.from] + ' → ' : '') + labels[event.to] : '') +
              (event.changes.length ? ' · ' + event.changes.map(change => change.replace(/[+-][0-9a-f-]{36}$/, match => match[0])).join(', ') : ''))))))
        return h('aside', { className: 'kb-detail', 'aria-label': '任务详情' }, header, body)
      }

      function author(actor, agents) {
        if (actor.kind === 'session') return '普通会话'
        if (actor.kind === 'agent') return agents.find(agent => agent.id === actor.agentId)?.name ?? '智能体'
        return actor.kind === 'user' ? '用户' : '系统'
      }

      function BoardManager({ board, tasks, deleteToken, send, close, changed, deleted, targets, im }) {
        const dialog = React.useRef(null)
        const [name, setName] = React.useState(board.name)
        const [baseRevision] = React.useState(board.revision)
        const [defaultNotify, setDefaultNotify] = React.useState(board.defaultNotify ?? '')
        const [confirm, setConfirm] = React.useState(null)
        const confirming = confirm !== null
        const [busy, setBusy] = React.useState(false)
        const [error, setError] = React.useState('')
        const blocked = board.id === 'default' ? '默认看板不能删除。' :
          tasks.some(task => task.status === 'running' || task.currentRunId) ? '有任务正在运行或尚未结算，暂不能删除。' :
          tasks.some(task => task.pendingVerificationRunId) ? '请先完成待核对的执行记录。' : ''
        React.useLayoutEffect(() => {
          const node = dialog.current
          node.showModal()
          return () => node.close()
        }, [])
        React.useLayoutEffect(() => {
          dialog.current.querySelector('input')?.focus()
        }, [confirming])
        async function submit(action, fields) {
          if (busy) return
          setBusy(true)
          setError('')
          try {
            await send({ action, operationId: crypto.randomUUID(), revision: board.revision, ...fields })
            if (action === 'deleteBoard') return deleted()
            await changed()
            close()
          } catch (failure) {
            setError(failure.message)
            await changed()
            setBusy(false)
          }
        }
        const heading = confirm ? '确认删除看板' : '管理看板'
        const cancel = () => { setError(''); setConfirm(null) }
        const changedTasks = confirm && confirm.token !== deleteToken
        const canDelete = confirm && !blocked && !changedTasks && confirm.name.trim() === board.name
        const canRename = name.trim() && name.trim() !== board.name
        return h('dialog', { ref: dialog, className: 'kb-create kb-manage', 'aria-label': heading,
          onCancel: event => { event.preventDefault(); if (!busy) confirm ? cancel() : close() } },
          h('form', { onSubmit: event => {
            event.preventDefault()
            if (canDelete) void submit('deleteBoard', { confirmName: confirm.name.trim(), deleteToken: confirm.token })
            else if (!confirm && canRename) void submit('renameBoard', { name: name.trim() })
          } },
            h('header', { className: 'kb-row' }, h('h2', null, heading), h('div', { className: 'kb-grow' }),
              h('button', { type: 'button', className: 'kb-ghost kb-icon', disabled: busy, 'aria-label': '关闭', onClick: close }, icon('close'))),
            h('fieldset', { disabled: busy }, confirm ? h(React.Fragment, null,
              h('div', null, '将永久删除「', h('strong', null, board.name), '」及全部 ', confirm.count,
                ' 个任务（含已归档任务）、依赖、评论和看板历史。此操作无法撤销。'),
              h('label', null, '输入看板名称「' + board.name + '」以确认',
                h('input', { 'aria-label': '确认看板名称', autoComplete: 'off', value: confirm.name,
                  onChange: event => setConfirm({ ...confirm, name: event.target.value }) })),
              (blocked || changedTasks) && h('small', { role: 'alert' }, blocked || '任务已变化，请返回后重新确认。')
            ) : h(React.Fragment, null,
              h('div', { className: 'kb-row' },
                h('input', { className: 'kb-name', 'aria-label': '看板名称', placeholder: '输入看板名称', value: name, maxLength: 80,
                  onChange: event => setName(event.target.value) }),
                h('button', { type: 'submit', disabled: !canRename }, '重命名')),
              h('div', { className: 'kb-section kb-stack' },
                h(NotificationSelect, { label: '默认通知目标', value: defaultNotify, targets, im,
                  onChange: event => setDefaultNotify(event.target.value) }),
                h('div', { className: 'kb-row' },
                  h('small', { className: 'kb-grow' }, '仅应用于之后创建的任务。'),
                  h('button', { type: 'button', disabled: defaultNotify === (board.defaultNotify ?? ''),
                    onClick: () => submit('setBoardNotification', { defaultNotify: defaultNotify || null }) }, '保存通知设置'))),
              h('div', { className: 'kb-section kb-stack' },
                h('div', { className: 'kb-row' }, h('strong', null, board.archived ? '已归档' : '归档'),
                  h('div', { className: 'kb-grow' }),
                  h('button', { type: 'button', onClick: () => submit('archiveBoard', { archived: !board.archived }) },
                    board.archived ? '恢复看板' : '归档看板')),
                h('small', null, board.archived ? '恢复后，符合条件的任务可继续自动派发。' : '归档后暂停新建任务和自动派发。正在运行的任务会继续执行。')),
              h('div', { className: 'kb-section kb-stack' },
                h('div', { className: 'kb-row' }, h('strong', null, '删除'), h('div', { className: 'kb-grow' }),
                  h('button', { type: 'button', className: 'kb-danger', disabled: !!blocked,
                    onClick: () => { setError(''); setConfirm({ name: '', token: deleteToken, count: tasks.length }) } }, '删除看板')),
                h('small', null, blocked || '将同时删除全部 ' + tasks.length + ' 个任务，无法撤销。')))),
            h('footer', { className: 'kb-row' }, error && h('span', { role: 'alert' }, error),
              board.revision !== baseRevision && h('small', { role: 'status' }, '看板已变化，当前名称为「' + board.name + '」。请核对后重试。'),
              h('button', { type: 'button', disabled: busy, onClick: confirm ? cancel : close }, confirm ? '取消' : '完成'),
              confirm && h('button', { type: 'submit', className: 'kb-danger', disabled: busy || !canDelete }, '确认删除'))))
      }

      const lastBoardKey = 'dsh-plugin-agent-plus.kanban.lastBoardId'
      function lastBoard() {
        try {
          const id = window.localStorage.getItem(lastBoardKey)
          if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) return id
        } catch { /* Storage can be disabled in the host. */ }
        return 'default'
      }

      function Board() {
        const [boardId, setBoardId] = React.useState(lastBoard)
        const switchBoard = React.useCallback(id => {
          setBoardId(id)
          // Persist selections, not background refreshes from other windows.
          try {
            if (id === 'default') window.localStorage.removeItem(lastBoardKey)
            else window.localStorage.setItem(lastBoardKey, id)
          } catch { /* Keep switching available without persistent storage. */ }
        }, [])
        return h(BoardPage, { key: boardId, boardId, switchBoard })
      }

      function BoardPage({ boardId, switchBoard }) {
        const [managing, setManaging] = React.useState(false)
        const [dismissed, setDismissed] = React.useState({})
        const [boardName, setBoardName] = React.useState(null)
        const operation = useOperation()
        const send = React.useCallback(body => requestBoard({ boardId, ...body }), [boardId])
        async function createBoard(event) {
          event.preventDefault()
          try {
            const result = await send({ action: 'createBoard', operationId: operation.id(), name: boardName })
            switchBoard(result.board.id)
          } catch (failure) { setError(failure.message) }
        }
        const [state, setState] = React.useState(null)
        const [error, setError] = React.useState('')
        const [creating, setCreating] = React.useState(null)
        const [selected, setSelected] = React.useState(null)
        const [archived, setArchived] = React.useState(false)
        const [dragging, setDragging] = React.useState(null)
        const [dropOver, setDropOver] = React.useState(null)
        const [move, setMove] = React.useState(null)
        const [moveBusy, setMoveBusy] = React.useState(false)
        const [moveError, setMoveError] = React.useState('')
        function endDrag() {
          setDragging(null)
          setDropOver(null)
        }
        async function submitMove(draft) {
          setMoveBusy(true)
          setMoveError('')
          const { task, to, field, value, operationId } = draft
          try {
            await send({ action: 'transition', id: task.id, revision: task.revision, to, operationId,
              ...(field && { [field]: value.trim() }),
              ...(task.status === 'review' && to !== 'blocked' && { runId: task.candidate?.runId }) })
            setMove(null)
            await load()
          } catch (failure) {
            if (failure.current) {
              setMove(null)
              await load()
            }
            setMoveError(failure.message)
          } finally {
            setMoveBusy(false)
          }
        }
        function dropTask(event, to) {
          if (!dragging || !dropTargets(dragging, state.autoDispatch).includes(to)) return
          event.preventDefault()
          const field = to === 'blocked' || (dragging.status === 'review' && to === 'ready') ? 'reason'
            : to === 'done' && dragging.status !== 'review' ? 'summary' : null
          const draft = { task: dragging, to, field, value: '', operationId: crypto.randomUUID() }
          endDrag()
          setMoveError('')
          if (field || dragging.status === 'review') setMove(draft)
          else void submitMove(draft)
        }
        const latest = React.useRef(0)
        const load = React.useCallback(async () => {
          const seq = ++latest.current
          try {
            const result = await (boardId === 'default' ? requestBoard() : send({ action: 'snapshot' }))
            if (seq === latest.current) { setState(result); setError('') }
          } catch (failure) {
            if (seq !== latest.current) return
            if (failure.boardMissing) switchBoard('default')
            else setError(failure.message)
          }
        }, [send, boardId, switchBoard])
        React.useEffect(() => {
          load()
          const timer = setInterval(() => { if (!document.hidden) load() }, 10000)
          return () => { clearInterval(timer); latest.current++ }
        }, [load])
        if (!state) return h('section', { className: 'dsh-kanban' }, h('style', null, style), error ? h('p', { role: 'alert' }, error) : '加载中…')
        if (!state.enabled) return h('section', { className: 'dsh-kanban' }, h('style', null, style), h('p', null, '看板未启用。可在设置中开启。'))
        if (state.halted) return h('section', { className: 'dsh-kanban' }, h('style', null, style), h('p', { role: 'alert' }, state.halted))
        const tasks = state.tasks.slice().sort((a, b) => a.createdAt - b.createdAt)
        const board = state.boards.find(item => item.id === boardId)
        const pending = state.deletionRequests?.find(item => dismissed[item.id ?? boardId] !== item.expires)
        const target = pending?.id ? tasks.find(task => task.id === pending.id) : board
        const option = item => h('option', { key: item.id, value: item.id }, item.name + (item.archived ? '（已归档）' : ''))
        const shown = archived ? [...columns, ['archived', '已归档']] : columns
        return h('section', { className: 'dsh-kanban' }, h('style', null, style),
          h('div', { className: 'kb-head' },
            h('h2', null, '看板'),
            h('div', { className: 'kb-switcher' },
              h('select', { 'aria-label': '切换看板', value: boardId, onChange: event => switchBoard(event.target.value) },
                state.boards.filter(item => !item.archived).map(option),
                state.boards.some(item => item.archived) && h('optgroup', { label: '已归档看板' }, state.boards.filter(item => item.archived).map(option))),
              h('button', { className: 'kb-ghost kb-icon', title: '管理看板', 'aria-label': '管理看板',
                onClick: () => { operation.done(); setBoardName(null); setManaging(true) } }, icon('manage')),
              h('button', { className: 'kb-ghost kb-icon', title: '新建看板', 'aria-label': '新建看板', onClick: () => setBoardName('') }, icon('plus'))),
            h('div', { className: 'kb-grow' }),
            h('span', { className: 'kb-mode', 'data-auto': !board.archived && state.autoDispatch }, board.archived ? '已归档 · 暂停派发' : state.autoDispatch ? '自动派发已开启' : '手动推进'),
            h('button', { className: 'kb-archive kb-ghost', 'aria-label': '显示归档', 'aria-pressed': archived,
              title: archived ? '隐藏归档' : '显示归档', onClick: () => setArchived(!archived) }, icon('archive'), h('span', null, '显示归档')),
            h('button', { className: 'kb-primary', 'aria-haspopup': 'dialog', disabled: !!board.archived, onClick: () => setCreating({}) }, icon('plus'), '新建任务')),
          pending && target && h('div', { className: 'kb-row', role: 'status' },
            h('span', { className: 'kb-grow' }, '对话请求删除', pending.id ? '任务「' + target.title : '看板「' + board.name, '」。尚未删除。'),
            h('button', { onClick: () => pending.id ? setSelected(pending.id) : setManaging(true) }, pending.id ? '查看任务' : '查看看板'),
            h('button', { onClick: () => setDismissed({ ...dismissed, [target.id]: pending.expires }) }, '忽略')),
          managing && h(BoardManager, { key: board.id, board, tasks, targets: state.notificationTargets ?? [], im: state.im, deleteToken: state.deleteToken, send,
            close: () => setManaging(false), changed: load, deleted: () => switchBoard('default') }),
          error && h('p', { role: 'alert' }, error),
          moveError && h('p', { role: 'alert' }, moveError),
          move && h('form', { className: 'kb-new-board', 'aria-label': '移动任务', onSubmit: event => { event.preventDefault(); void submitMove(move) } },
            h('span', null, move.task.title + ' → ' + labels[move.to]),
            move.field && h('input', {
              'aria-label': move.field === 'summary' ? '完成摘要' : '原因',
              placeholder: move.field === 'summary' ? '完成摘要' : move.to === 'ready' ? '退回意见' : '阻塞原因',
              autoFocus: true, required: true, disabled: moveBusy, value: move.value,
              onChange: event => setMove({ ...move, value: event.target.value, operationId: crypto.randomUUID() }),
            }),
            h('button', { type: 'submit', disabled: moveBusy || Boolean(move.field && !move.value.trim()) },
              moveBusy ? '正在移动…' : '确认移动'),
            h('button', { type: 'button', disabled: moveBusy, onClick: () => { setMove(null); setMoveError('') } }, '取消')),
          boardName !== null && h('form', { className: 'kb-new-board', onSubmit: createBoard, 'aria-label': '新建看板' },
            h('input', { 'aria-label': '看板名称', placeholder: '看板名称', value: boardName, maxLength: 80,
              onChange: event => { operation.done(); setBoardName(event.target.value) } }),
            h('div', { className: 'kb-row' },
              h('button', { type: 'submit', className: 'kb-primary', disabled: !boardName.trim() }, '创建看板'),
              h('button', { type: 'button', onClick: () => setBoardName(null) }, '取消'))),
          creating && h(TaskDialog, { send, targets: state.notificationTargets ?? [], defaultNotify: board.defaultNotify, source: creating, onCancel: () => setCreating(null), worktrees: state.worktrees, im: state.im, agents: state.agents, tasks, onDone: () => { setCreating(null); load() } }),
          h('div', { className: 'kb-board', style: { gridTemplateColumns: `repeat(${shown.length},minmax(140px,1fr))` } }, shown.map(([status, label]) => {
            const items = tasks.filter(task => task.status === status)
            const canDrop = Boolean(dragging && dropTargets(dragging, state.autoDispatch).includes(status))
            return h('section', { key: status, className: 'kb-column', 'data-status': status, 'aria-label': label,
              'data-drop-target': canDrop, 'data-drop-over': canDrop && dropOver === status,
              onDragOver: canDrop ? event => {
                event.preventDefault()
                event.dataTransfer.dropEffect = 'move'
                setDropOver(status)
              } : undefined,
              onDragLeave: canDrop ? event => {
                const next = event.relatedTarget
                if (!next?.nodeType || !event.currentTarget.contains(next)) setDropOver(current => current === status ? null : current)
              } : undefined,
              onDrop: canDrop ? event => dropTask(event, status) : undefined,
            },
              h('header', null, icon(status === 'archived' ? 'archive' : status), label, h('span', { className: 'kb-count' }, items.length)),
              h('div', { className: 'kb-cards' }, items.map(task => h('button', { key: task.id, className: 'kb-card', onClick: () => setSelected(task.id),
                draggable: !move && !moveBusy && dropTargets(task, state.autoDispatch).some(target => shown.some(([status]) => status === target)),
                'data-dragging': dragging?.id === task.id,
                onDragStart: event => {
                  if (!event.currentTarget.draggable) return
                  event.dataTransfer.effectAllowed = 'move'
                  event.dataTransfer.setData('text/plain', task.title)
                  setDragging(task)
                },
                onDragEnd: endDrag,
              },
                h('div', { className: 'kb-title' }, task.title),
                h('small', null, icon('user', 14), assigneeLabel(task)),
                task.workspaceId && !task.assigneeId?.startsWith(defaultChoice) && h('small', null,
                  state.agents.find(agent => agent.defaultAgent && agent.workspaceId === task.workspaceId)?.workspace || '工作区不可用'),
                task.reviewOf && h('small', null, icon('review', 14), '审阅任务'),
                task.executionSessionId && h('small', null, '使用已有会话'),
                task.executionSourceTaskId && h('small', null, '复用会话 · ' + (tasks.find(row => row.id === task.executionSourceTaskId)?.title ?? '来源任务不可用')),
                task.worktree && h('small', null, icon('branch', 14), 'Git 工作树'),
                task.attachments?.length > 0 && h('small', null, icon('clip', 14), task.attachments.length + ' 个附件'),
                task.lastCommentAt && h('small', { title: '最近评论 ' + new Date(task.lastCommentAt).toLocaleString() },
                  icon('message', 14), new Date(task.lastCommentAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })),
                task.waiting.length > 0 && h('small', { className: 'kb-wait' }, icon('link', 14), waits[task.waiting[0].reason] + (task.waiting.length > 1 ? ` 等 ${task.waiting.length} 项` : '')),
                task.pendingVerificationRunId && h('small', null, '待人工核对')))))
          })),
          selected && h(Detail, { key: selected, id: selected, send, select: setSelected, copyReview: setCreating, autoDispatch: state.autoDispatch, agents: state.agents, tasks, close: () => setSelected(null), changed: load }))
      }

      let read
      let page
      function refresh() {
        read?.abort()
        const controller = new AbortController()
        read = controller
        contextRequest('settings', controller.signal).then(({ values }) => {
          if (controller.signal.aborted) return
          if (values.kanban && !page) {
            page = [
              ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: panel }, Board)),
              ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
                name: 'sidebar.panellist', id: panel, order: 10, label: '看板',
              }, KanbanIcon)),
            ]
          } else if (!values.kanban && page) {
            for (const remove of page.reverse()) remove()
            page = undefined
          }
        }).catch(() => {}) // Retry on focus or the next settings change.
      }
      refresh()
      window.addEventListener('focus', refresh)
      window.addEventListener('agent-plus-settings', refresh)
      return () => {
        read?.abort()
        window.removeEventListener('focus', refresh)
        window.removeEventListener('agent-plus-settings', refresh)
        if (page) for (const remove of page.reverse()) remove()
      }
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

      let requestedAgent
      const manage = id => {
        requestedAgent = id
        ctx.layout.selectPanel('dsh-personal-context-agents')
      }
      // Optional navigation from other DSH panels. Agent data stays in this plugin.
      const openAgent = event => {
        if (typeof event.detail === 'string' && event.detail) manage(event.detail)
      }
      if (ctx.layout) window.addEventListener('dsh-agent-plus:open-agent', openAgent)
      const unregisterChat = ctx.uiWorkspace && ctx.layout && ctx.inputTriggers && chatAgents(ctx, manage)

      function PersonalChatView({ sessionId, useSession, useSessions }) {
        const visible = useSessions((state) => knownManaged.has(sessionId) || isPersonalChat(state.byId[sessionId]))
        return visible ? h(PersonalContextView, { key: sessionId, sessionId, useSession }) : null
      }

      function ChatToolsView({ sessionId, useSession }) {
        const running = useSession(session => session.running)
        return h('div', { className: namespace }, h('style', null, styles),
          h('div', { className: 'pc-card' }, h(SessionToolSearch, { key: sessionId, sessionId, running })))
      }

      const Settings = () => h(AgentPlusSettings, { sessions })
      const unregisterSettings = [
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'agent-plus-task-delivery',
        }, TaskDeliveryOverlay)),
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'dsh-plugin-agent-plus', order: 26, label: 'Agent Plus',
        }, Settings)),
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon', id: 'dsh-plugin-agent-plus',
        }, ({ size = 16 }) => h('svg', { width: size, height: size, viewBox: '0 0 16 16',
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M8 3.5H5A3.5 3.5 0 0 0 1.5 7v2.5a3.5 3.5 0 0 0 2.5 3.36V15l3.25-2H11a3.5 3.5 0 0 0 3.5-3.5V8' }),
        h('path', { d: 'M6 7.5V9m4-1.5V9', strokeWidth: 1.65 }),
        h('path', { d: 'M12.5 1v5M10 3.5h5', strokeWidth: 1.6 })))),
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config', key: 'dsh-plugin-agent-plus',
        }, Settings)),
      ]
      // DSH 0.2.3-alpha.4 moved the catalog from remote.session.modelCatalog to remote.models.catalog.
      const loadModels = async () => {
        const models = ctx.get('remote.models')
        const response = await (models ? models.catalog() : ctx.get('remote.session')?.modelCatalog?.())
        if (!response?.ok) throw new Error('模型列表读取失败')
        return response.value
      }
      const unregisterPanels = ctx.uiWorkspace ? [
        installKanban(ctx),
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: 'agent-plus-memory',
        }, () => h('div', { className: 'ap-agents' }, h('style', null, agentStyles),
          h('div', { className: 'ag-scroll' }, h('section', { className: 'ag-content' },
            h(MemoryLibrary, { openSession: id => ctx.uiWorkspace.openSession(id) })))))),
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'agent-plus-memory', order: 12, label: '记忆',
        }, ({ size }) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
          stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true },
          h('path', { d: 'M6 3h13v18H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM8 3v18m3-13h5m-5 4h4' })))),
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: 'dsh-personal-context-agents',
        }, () => h(ManagedAgentsView, {
          openSession: enterManaged, loadModels, initialAgent: requestedAgent, onOpened: () => { requestedAgent = undefined },
        }))),
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'dsh-personal-context-agents', order: 11, label: '智能体',
        }, ({ size }) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
          stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true },
        h('circle', { cx: 12, cy: 8, r: 3.5 }), h('path', { d: 'M5 20v-2a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v2' })))),
      ] : []
      const unregisterConversation = ctx.slots.inject('conversation.view', () => {
        // Keep personal editors out of ordinary chats while sharing the session control.
        let unregister, registeredView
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
          const personal = knownManaged.has(sessionId) || isPersonalChat(active)
          const view = !sessionId ? undefined : personal ? PersonalChatView : ChatToolsView
          if (registeredView === view) return
          registeredView = view
          unregister?.()
          unregister = view && ctx.slots.register({
            name: 'conversation.view', id: personal ? namespace : namespace + '-tools',
            order: 10.5, label: personal ? '个人上下文' : '会话工具',
          }, view)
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
        window.removeEventListener('dsh-agent-plus:open-agent', openAgent)
        unregisterChat?.()
        unregisterConversation()
        for (const unregister of unregisterSettings) unregister()
        for (const unregister of unregisterPanels) unregister()
      }
    }

    return { inject: ['slots', 'sessions', 'uiWorkspace', 'uiConversation', 'layout', 'inputTriggers', 'remote'], apply }
  },
})
