import { cliToolDefaults } from './cli-tools.js'
import { killCli, resolveCli, spawnCli } from './cli-process.js'
import { homedir } from 'node:os'
import { createInterface } from 'node:readline'

export const codexProvider = 'agent-plus-codex'
export const restrictedFeatures = [
  'apps', 'plugins', 'hooks', 'multi_agent', 'multi_agent_v2', 'view_image', 'goals', 'image_generation',
  'shell_tool', 'code_mode', 'computer_use', 'browser_use', 'browser_use_external', 'in_app_browser',
  'standalone_web_search', 'agent_message_board', 'agent_message_board_mcp', 'skill_mcp_dependency_install',
]

export function executable() { return resolveCli('codex') }

// One private stdio process per operation. No socket, shell interpolation,
// shared stdin or access to a desktop app's running thread.
export function startServer(signal, binary = executable(), nativeAccess, timeoutSeconds = cliToolDefaults.cliGenerationTimeoutSeconds) {
  signal.throwIfAborted()
  const full = nativeAccess === 'full'
  const args = ['app-server', '--stdio', '-c', 'sandbox_mode="' + (full ? 'danger-full-access' : 'read-only') + '"',
    '-c', 'approval_policy="never"']
  if (!full) {
    for (const setting of [...restrictedFeatures.map(feature => 'features.' + feature + '=false'),
      'web_search="disabled"', 'mcp_servers={}']) args.push('-c', setting)
  }
  const child = spawnCli(binary, args, { cwd: homedir(), stdio: ['pipe', 'pipe', 'ignore'] })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const reader = lines[Symbol.asyncIterator]()
  let seq = 0
  let ended = false
  let failure
  let turn
  let starting = false
  let timer
  let resolveExited
  const exited = new Promise(resolve => { resolveExited = resolve })
  child.once('close', () => resolveExited())
  function write(value, { optional = false } = {}) {
    if (!child.stdin.writable) {
      if (optional) return
      throw new Error('Codex App Server 连接已关闭。')
    }
    child.stdin.write(JSON.stringify(value) + '\n')
  }
  function close(force = false) {
    if (ended) return
    ended = true
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
    const hadTurn = Boolean(turn)
    if (hadTurn) write({ method: 'turn/interrupt', id: ++seq, params: turn }, { optional: true })
    child.stdin.end()
    lines.close()
    if (child.exitCode !== null || child.signalCode !== null) { resolveExited(); return }
    let term
    if (signal.aborted || force) {
      if (hadTurn) {
        term = setTimeout(() => killCli(child), 250)
        term.unref()
      } else {
        killCli(child)
      }
    }
    const kill = setTimeout(() => killCli(child, 'SIGKILL'), 2000)
    kill.unref()
    child.once('exit', () => { clearTimeout(term); clearTimeout(kill) })
  }
  const onAbort = () => close(true)
  function fail() {
    failure ??= new Error('Codex App Server 进程异常，请检查 CLI 安装和登录状态。')
    close(true)
    resolveExited()
  }
  child.on('error', fail)
  child.stdin.on('error', fail)
  child.stdout.on('error', fail)
  signal.addEventListener('abort', onAbort, { once: true })
  function deadline(ms) {
    clearTimeout(timer)
    timer = setTimeout(() => { failure = new Error(`Codex App Server 响应超时（${ms / 1000} 秒）。`); close(true) }, ms)
    timer.unref()
  }
  async function read() {
    while (true) {
      signal.throwIfAborted()
      const line = await reader.next()
      signal.throwIfAborted()
      if (failure) throw failure
      if (line.done || ended) throw new Error('Codex App Server 连接已关闭。')
      if (!line.value.trim()) continue
      let frame
      try { frame = JSON.parse(line.value) } catch { throw new Error('Codex App Server 返回了无效的协议消息。') }
      if (!frame || typeof frame !== 'object') throw new Error('无效的 Codex 响应。')
      if (turn && frame.params?.threadId === turn.threadId && (frame.params.turnId ?? frame.params.turn?.id) === turn.turnId) {
        deadline(timeoutSeconds * 1000)
      }
      if (frame.method && frame.id != null) {
        if (frame.method === 'item/tool/call' && (turn || starting)) return frame
        // Never grant a native approval on behalf of the user.
        write({ id: frame.id, error: { code: -32601, message: 'Interactive requests are disabled' } })
        continue
      }
      return frame
    }
  }
  // RPC calls are sequential. A fast server may publish turn events before
  // acknowledging turn/start, so retain those events until we know the turn id.
  const early = []
  async function call(method, params) {
    const id = ++seq
    deadline(30000)
    write({ method, id, params })
    while (true) {
      const frame = await read()
      if (frame.method || frame.id !== id) {
        if (method === 'turn/start' && frame.method && early.length < 1000) early.push(frame)
        continue
      }
      clearTimeout(timer)
      if (frame.error || !frame.result) {
        throw new Error(method === 'thread/resume' ? '无法恢复 Codex 会话。请检查登录和线程状态，或新建普通会话并从「我的智能体」选择该智能体。'
          : 'Codex 请求失败（' + method + '），请检查 CLI 版本、登录和模型权限。')
      }
      return frame.result
    }
  }
  async function initialize() {
    await call('initialize', { clientInfo: { name: 'dsh_agent_plus', title: 'Agent Plus', version: '0.31.1' }, capabilities: { experimentalApi: true } })
    write({ method: 'initialized' })
    const { account } = await call('account/read', { refreshToken: false })
    if (account?.type !== 'chatgpt') throw new Error('请先在终端运行 codex login 并使用 ChatGPT 账号登录。')
    return account.type
  }
  async function* stream(threadId, text, model, effort) {
    starting = true
    const result = await call('turn/start', {
      threadId, model, ...(effort && { effort }), approvalPolicy: 'never',
      sandboxPolicy: full ? { type: 'dangerFullAccess' } : { type: 'readOnly', networkAccess: false },
      input: [{ type: 'text', text, text_elements: [] }],
    })
    starting = false
    const turnId = result.turn?.id
    if (!turnId) throw new Error('Codex 没有返回执行标识。')
    turn = { threadId, turnId }
    deadline(timeoutSeconds * 1000)
    const parts = new Map()
    let answer = ''
    while (true) {
      const { method, params, id } = early.shift() ?? await read()
      if (method === 'item/tool/call' && id != null) {
        if (params?.threadId !== threadId || params.turnId !== turnId || params.namespace != null ||
            !params.callId || typeof params.callId !== 'string') {
          write({ id, error: { code: -32602, message: 'Invalid tool request' } })
          continue
        }
        clearTimeout(timer)
        const result = yield { request: params }
        signal.throwIfAborted()
        if (!result || ended) throw new Error('Codex 工具请求已失效。')
        deadline(timeoutSeconds * 1000)
        write({ id, result })
        parts.clear()
        answer = ''
        continue
      }
      if (params?.threadId !== threadId || (params.turnId ?? params.turn?.id) !== turnId) continue
      if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
        parts.set(params.itemId, (parts.get(params.itemId) ?? '') + params.delta)
        clearTimeout(timer)
        yield params.delta
        deadline(timeoutSeconds * 1000)
      }
      if (method === 'item/completed' && params.item?.type === 'agentMessage') {
        if (params.item.phase !== 'commentary') answer = params.item.text
        parts.set(params.item.id, params.item.text)
      }
      if (method === 'turn/completed') {
        turn = undefined
        clearTimeout(timer)
        if (params?.turn?.status !== 'completed') throw new Error('Codex 执行未完成，请检查模型权限、配额或网络连接。')
        const final = params.turn.items?.findLast(item => item.type === 'agentMessage' && item.phase !== 'commentary')
        const output = final?.text || answer || [...parts.values()].at(-1)
        if (!output?.trim()) throw new Error('Codex 未返回文本答复。')
        yield { output }
        return
      }
    }
  }
  return { initialize, call, stream, close, exited }
}

export async function discoverModels(signal, start = startServer) {
  const server = start(signal)
  try {
    const auth = await server.initialize()
    const models = new Map()
    let cursor
    const seen = new Set()
    do {
      if (seen.has(cursor) || seen.size >= 20) throw new Error('Codex 模型列表分页异常。')
      seen.add(cursor)
      const page = await server.call('model/list', { limit: 100, cursor, includeHidden: false, modelProvider: 'openai' })
      for (const entry of page.data) {
        const id = entry.model || entry.id
        if (!id || entry.hidden) continue
        const efforts = (entry.supportedReasoningEfforts ?? []).map(({ reasoningEffort }) => ({ id: reasoningEffort, name: reasoningEffort }))
        models.set(id, { provider: codexProvider, id, name: entry.displayName || id,
          ...(efforts.length && { reasoning: { efforts } }) })
      }
      cursor = page.nextCursor
    } while (cursor && models.size < 500)
    if (!models.size) throw new Error('当前 Codex 账号没有可用模型。')
    return { auth, models: [...models.values()] }
  } finally { server.close() }
}
