import { execFile, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { promisify } from 'node:util'

const labels = { codex: 'Codex CLI', claude: 'Claude Code', agy: 'Antigravity CLI' }

// Detection and execution use the same plan. Never probe an installation by running it.
export function resolveCli(name, { platform = process.platform, env = process.env, home = homedir(), io = fs } = {}) {
  const windows = platform === 'win32'
  const path = windows ? win32 : posix
  const { join, dirname, delimiter } = path
  const vars = windows ? Object.fromEntries(Object.entries(env).map(([key, value]) => [key.toUpperCase(), value])) : env
  const absolute = value => value && path.isAbsolute(value) && (!windows || /^(?:[a-z]:[\\/]|\\\\)/i.test(value))
  const under = (base, sub) => absolute(base) && join(base, sub)
  const prefix = vars.NPM_CONFIG_PREFIX
  const common = [join(home, '.local/bin'), under(vars.VOLTA_HOME, 'bin'), join(home, '.volta/bin'), vars.PNPM_HOME]
  const defaults = windows ? [
    ...common, prefix, under(vars.APPDATA, 'npm'), under(vars.LOCALAPPDATA, 'Microsoft/WinGet/Links'),
    under(vars.LOCALAPPDATA, 'Programs/Antigravity/bin'), under(vars.LOCALAPPDATA, 'Volta/bin'),
    vars.NVM_SYMLINK, under(vars.PROGRAMFILES, 'nodejs'), join(home, 'scoop/shims'),
  ] : [
    ...common, vars.NVM_BIN, under(prefix, 'bin'), join(home, '.npm-global/bin'),
    ...(platform === 'darwin' ? ['/opt/homebrew/bin'] : ['/home/linuxbrew/.linuxbrew/bin', '/snap/bin']),
    '/usr/local/bin', '/usr/bin', '/bin',
  ]
  const dirs = [...new Set([...(vars.PATH ?? '').split(delimiter).map(s => windows ? s.replace(/^"(.*)"$/, '$1') : s),
    ...defaults].filter(absolute))]
  const key = 'DSH_' + name.toUpperCase() + '_BIN'
  const override = vars[key]
  const candidates = override ? [override] : dirs.flatMap(dir => windows
    ? [join(dir, name + '.exe'), join(dir, name + '.cmd')] : [join(dir, name)])
  if (!override && platform === 'darwin' && name === 'codex') candidates.push(
    '/Applications/Codex.app/Contents/Resources/codex',
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  )
  function exists(file) {
    try {
      if (!io.statSync(file).isFile()) return false
      io.accessSync(file, windows ? fs.constants.R_OK : fs.constants.X_OK)
      return true
    } catch { return false }
  }
  for (const candidate of candidates) {
    if (!absolute(candidate) || !exists(candidate)) continue
    const dir = dirname(candidate)
    let file = candidate
    const args = []
    if (windows && /\.cmd$/i.test(file)) {
      // Resolve only npm's relative target. Do not pass CLI arguments through cmd.exe.
      let shim
      try {
        if (io.statSync(file).size > 65536) continue
        shim = io.readFileSync(file, 'utf8')
      } catch { continue }
      const target = shim.match(/"%(?:dp0%|~dp0)[\\/](node_modules[\\/][\w@.\\/-]+\.(?:[cm]?js|exe))"/i)?.[1]
      if (!target || target.split(/[\\/]/).includes('..')) continue
      file = join(dir, target)
      if (!exists(file)) continue
    }
    if (windows && /\.[cm]?js$/i.test(file)) {
      args.push(file)
      file = [dir, ...dirs].map(folder => join(folder, 'node.exe')).find(exists)
      if (!file) continue
    }
    if (windows && !/\.exe$/i.test(file)) continue
    const childEnv = { ...env }
    if (windows) for (const k of Object.keys(childEnv)) if (k.toUpperCase() === 'PATH') delete childEnv[k]
    childEnv.PATH = [...new Set([dir, ...dirs])].join(delimiter)
    return { file, args, env: childEnv }
  }
  throw new Error(`找不到 ${labels[name]}，请安装或将 ${key} 设置为可执行文件的绝对路径。`)
}

export function spawnCli(binary, args, options) {
  const plan = typeof binary === 'string' ? { file: binary, args: [], env: process.env } : binary
  return spawn(plan.file, [...plan.args, ...args], {
    ...options, env: plan.env, shell: false, windowsHide: true, detached: process.platform !== 'win32',
  })
}

export function execCli(plan, args, options) {
  return promisify(execFile)(plan.file, [...plan.args, ...args], {
    ...options, env: plan.env, shell: false, windowsHide: true,
  })
}

// Launchers can own a second native process. Stop the whole private CLI tree.
export function killCli(child, signal = 'SIGTERM') {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    const taskkill = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
    execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 1500 }, error => {
      if (error && child.exitCode === null && child.signalCode === null) child.kill(signal)
    })
  } else {
    try { process.kill(-child.pid, signal) } catch { child.kill(signal) }
  }
}
