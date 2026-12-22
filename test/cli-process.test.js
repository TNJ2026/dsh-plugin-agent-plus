import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execCli, killCli, resolveCli, spawnCli } from '../lib/cli-process.js'

function files(entries) {
  return {
    statSync(file) { return { isFile: () => Object.hasOwn(entries, file), size: entries[file]?.length } },
    accessSync(file) { if (entries[file] === false) throw new Error('no access') },
    readFileSync(file) { return entries[file] },
  }
}

const home = 'C:/用户/李 明'
const npm = 'C:\\用户\\李 明\\AppData\\Roaming\\npm'
const win = { home, platform: 'win32', env: { Path: '"D:\\CLI 工具";.;relative', AppData: home + '/AppData/Roaming' } }

for (const name of ['codex', 'claude', 'agy']) {
  test(name + ' resolves Windows PATH and local installs without invoking a shell', () => {
    const exe = 'D:\\CLI 工具\\' + name + '.exe'
    const local = 'C:\\用户\\李 明\\.local\\bin\\' + name + '.exe'
    const plan = resolveCli(name, { ...win, io: files({ [exe]: '', [local]: '' }) })
    assert.equal(plan.file, exe)
    assert.equal(plan.env.Path, undefined)
    assert.ok(!plan.env.PATH.includes('relative'))
    assert.equal(resolveCli(name, { ...win, io: files({ [local]: '' }) }).file, local)
    assert.throws(() => resolveCli(name, { ...win, io: files({ [name + '.exe']: '' }) }), /找不到/)
  })

  test(name + ' resolves Linux and macOS GUI paths and respects explicit overrides', () => {
    for (const platform of ['linux', 'darwin']) {
      const path = (platform === 'linux' ? '/snap/bin/' : '/opt/homebrew/bin/') + name
      const options = { platform, home: '/home/test', io: files({ [path]: '', ['/bad/' + name]: false }) }
      assert.equal(resolveCli(name, { ...options, env: { PATH: '/bad' } }).file, path)
      for (const bad of ['relative', '/missing']) {
        assert.throws(() => resolveCli(name, { ...options, env: { ['DSH_' + name.toUpperCase() + '_BIN']: bad } }), /找不到/)
      }
    }
  })
}

test('Windows npm launcher requires a real target and node.exe and rejects traversal', () => {
  const cmd = npm + '\\codex.cmd'
  const target = 'node_modules\\@openai\\codex\\bin\\codex.js'
  const node = 'D:\\CLI 工具\\node.exe'
  const entries = { [cmd]: '"%_prog%" "%dp0%\\' + target + '" %*', [npm + '\\' + target]: '' }
  const resolve = () => resolveCli('codex', { ...win, io: files(entries) })
  assert.throws(resolve, /找不到/)
  entries[node] = ''
  assert.equal(resolve().file, node)
  assert.deepEqual(resolve().args, [npm + '\\' + target])
  delete entries[npm + '\\' + target]
  assert.throws(resolve, /找不到/)
  entries[cmd] = '"%~dp0\\node_modules\\..\\node.exe"'
  entries[npm + '\\node.exe'] = ''
  assert.throws(resolve, /找不到/)
  entries[cmd] = 'echo arbitrary'
  assert.throws(resolve, /找不到/)
})

test('native launch preserves Unicode, spaces and literal metacharacters and cancels a live process', { timeout: 10000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), '工具 测试 '))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const script = join(dir, '模拟 命令.cjs')
  writeFileSync(script, 'console.log(JSON.stringify(process.argv.slice(2))); if(process.argv[2]==="wait") setInterval(()=>{}, 1000)')
  const plan = resolveCli('agy', { env: { ...process.env, DSH_AGY_BIN: process.execPath } })
  plan.args.push(script)
  const args = ['中文 路径', '"&| %PATH% $HOME', 'a\\b']
  assert.deepEqual(JSON.parse((await execCli(plan, args, { cwd: dir })).stdout), args)
  const child = spawnCli(plan, ['wait'], { cwd: dir })
  t.after(() => killCli(child, 'SIGKILL'))
  const closed = once(child, 'close')
  await once(child.stdout, 'data')
  killCli(child)
  await closed
  assert.ok(child.signalCode || child.exitCode !== null)
})
