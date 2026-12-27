// Pack the committed release tree, not main or an uncommitted local runtime.
// npm pack is local packaging; this command never publishes to npm or GitHub.
import { execFileSync } from 'node:child_process'
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const [tag, output, ...extra] = process.argv.slice(2)
if (!/^v\d+\.\d+\.\d+$/.test(tag ?? '') || extra.length) {
  throw new Error('Usage: npm run pack:release -- vX.Y.Z [output-directory]')
}
const version = tag.slice(1)
const name = 'dsh-plugin-agent-plus'
const destination = resolve(output ?? join(root, 'release-artifacts', tag))
const names = [`${name}-${version}.tgz`, `${name}.tgz`]
const targets = names.map(filename => join(destination, filename))
if (targets.some(existsSync)) throw new Error('Release artifacts already exist; choose an empty output directory.')

const scratch = mkdtempSync(join(tmpdir(), 'agent-plus-release-'))
const created = []
try {
  const source = join(scratch, 'source')
  mkdirSync(source)
  const archive = join(scratch, 'source.tar')
  execFileSync('git', ['-C', root, 'archive', '--format=tar', '--output=' + archive, 'refs/tags/' + tag])
  execFileSync('tar', ['-xf', archive, '-C', source])
  const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
  if (manifest.name !== name || manifest.version !== version) {
    throw new Error(`Tag ${tag} must contain package ${name}@${version}.`)
  }
  const npmExec = process.env.npm_execpath
  const [cmd, args] = npmExec
    ? [process.execPath, [npmExec, 'pack', '--json', '--pack-destination', scratch]]
    : [process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', '--json', '--pack-destination', scratch]]
  const result = JSON.parse(execFileSync(cmd, args, {
    cwd: source, encoding: 'utf8',
  }))
  const [packed] = Array.isArray(result) ? result : Object.values(result)
  if (!packed || packed.name !== name || packed.version !== version || packed.filename !== names[0]) {
    throw new Error('Packed identity does not match the release tag.')
  }
  const files = new Set(packed.files.map(file => file.path))
  for (const path of [
    'package.json', 'lib/index.js', 'lib/client.js', 'cordis.patch.yml', 'automation.patch.yml',
    'automation/runtime/schedule/index.js', 'automation/runtime/schedule/service.js',
    'automation/runtime/schedule/typert.host.js', 'automation/runtime/schedule/package.json',
    'automation/runtime/remotes/index.js', 'automation/runtime/remotes/client.js', 'automation/runtime/remotes/package.json',
    'automation/runtime/primitives/index.js', 'automation/runtime/primitives/client.js', 'automation/runtime/primitives/package.json',
    'automation/runtime/ui/index.js', 'automation/runtime/ui/client.js', 'automation/runtime/ui/package.json',
  ]) {
    if (!files.has(path)) throw new Error('Missing packed runtime file: ' + path)
  }
  mkdirSync(destination, { recursive: true })
  for (const target of targets) {
    copyFileSync(join(scratch, packed.filename), target, constants.COPYFILE_EXCL)
    created.push(target)
  }
  console.log(`Packed ${name}@${version} from ${tag}:`)
  for (const target of targets) console.log(target)
} catch (error) {
  for (const target of created) rmSync(target, { force: true })
  throw error
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
