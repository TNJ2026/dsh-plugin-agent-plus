import { copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'

const commit = 'da0d9842537f4ce472691d53ad9467eaa5a0b0a8'
if (process.argv.length !== 3) throw new Error('Pass the built DSH checkout with automation/source/schedule.patch applied.')
const dsh = resolve(process.argv[2])
const revision = execFileSync('git', ['-C', dsh, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
if (revision !== commit) throw new Error('Expected DSH revision ' + commit + ', got ' + revision)
execFileSync('git', ['-C', dsh, 'apply', '--reverse', '--check', '--exclude=apps/web/tests/*', join(import.meta.dirname, 'source/schedule.patch')])

const shippedPackages = [
  ['schedule', 'schedule/schedule'],
  ['remotes', 'api/remotes'],
  ['primitives', 'client/ui-primitives'],
  ['ui', 'client/ui-schedule'],
]

for (const [name, modulePath] of shippedPackages) {
  const source = join(dsh, 'packages', modulePath)
  const output = join(import.meta.dirname, 'runtime', name)
  const { name: packageName, version, license, dsh: clientConfig } = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
  const manifest = { name: packageName, version, license, type: 'module', exports: { '.': './index.js' } }
  const peers = new Set()
  rmSync(output, { recursive: true, force: true })
  mkdirSync(output, { recursive: true })
  if (clientConfig) {
    manifest.dsh = clientConfig
    manifest.exports['./client'] = './client.js'
    for (const filename of readdirSync(join(source, 'lib'))) {
      if (/^client(?:\.[\w-]+)?\.js$/.test(filename)) {
        copyFileSync(join(source, 'lib', filename), join(output, filename))
      }
    }
  }
  if (name === 'primitives') {
    manifest.exports['./assets/*'] = './lib/assets/*'
    cpSync(join(source, 'lib/assets'), join(output, 'lib/assets'), { recursive: true })
  }
  const readBundle = filename => readFileSync(join(source, 'lib', filename), 'utf8')
  const emitHostModule = (filename, code) => {
    for (const match of code.matchAll(/(?:^|\n)\s*(?:import|export)[\s\S]*?\bfrom\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']/g)) {
      const specifier = match[1] ?? match[2]
      if (!specifier || specifier.startsWith('.') || isBuiltin(specifier)) continue
      peers.add(specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/'))
    }
    writeFileSync(join(output, filename), code)
  }
  if (name === 'schedule') {
    // Reuse the input error class that the stock reminder tools catch.
    manifest.name = 'dsh-plugin-agent-plus-schedule-host'
    const errorClass = /^var ScheduleInputError = class extends Error \{[\s\S]*?^\};\n/m
    const service = readBundle('index.js')
    if (!errorClass.test(service)) throw new Error('The bundled ScheduleInputError declaration changed.')
    emitHostModule('service.js', service.replace(errorClass,
      'import { ScheduleInputError } from "@deepseek-ai/dsh-schedule";\n'))
    emitHostModule('typert.host.js', readBundle('typert.host.js'))
    copyFileSync(join(import.meta.dirname, 'schedule-host.js'), join(output, 'index.js'))
  } else {
    emitHostModule('index.js', readBundle('index.js'))
  }
  if (peers.size) manifest.peerDependencies = Object.fromEntries([...peers].sort().map(name => [name, '*']))
  writeFileSync(join(output, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
}
