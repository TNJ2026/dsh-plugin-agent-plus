import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { isMap, parseDocument } from 'yaml'

export const skillNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const skillLimits = { name: 64, description: 300, body: 8000, reason: 400 }
// Sources whose files a user owns and may rewrite; runtime, bundled and custom skills ship with their installers.
export const editableSkillSources = ['project-dsh', 'project-agents', 'user-dsh', 'user-agents']

export class SkillWriteError extends Error {
  constructor(message) {
    super(message)
    this.name = 'SkillWriteError'
  }
}

/**
 * Mirror `dsh-skill-filesystem`: the nearest ancestor holding `.git`, else the workspace itself.
 * @param {string} workspace - absolute real path of the Session's opening directory.
 * @returns {string} the project root whose `.dsh/skills` holds project skills.
 */
export function projectRoot(workspace) {
  let current = workspace
  while (true) {
    if (existsSync(join(current, '.git'))) return current
    const parent = dirname(current)
    if (parent === current) return workspace
    current = parent
  }
}

/**
 * @param {string} configured - `personalSkillDir` from config; empty selects the skill-filesystem default.
 * @returns {string} absolute personal skill root.
 */
export function personalSkillRoot(configured) {
  return configured ? resolve(configured) : join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'skills')
}

export const projectSkillRoot = (project) => join(project, '.dsh', 'skills')
export const skillPath = (root, name) => join(root, name, 'SKILL.md')

/**
 * @param {{ name: string, description: string, body: string }} skill - validated skill fields.
 * @param {string} [before] - original skill text for an update.
 * @returns {string | null} Complete SKILL.md, or null when the original header cannot be updated.
 */
export function skillMarkdown({ name, description, body }, before) {
  let frontmatter = `name: ${name}\ndescription: ${JSON.stringify(description)}\n`
  if (before !== undefined) {
    const header = /^---\r?\n([\s\S]*?)^---(?:\r?\n|$)/m.exec(before)
    if (header?.index !== 0) return null
    const document = parseDocument(header[1])
    if (document.errors.length || !isMap(document.contents) || document.get('name') !== name) {
      return null
    }
    document.set('description', description)
    frontmatter = document.toString()
  }
  return `---\n${frontmatter}---\n\n${body.trim()}\n`
}

export const textRevision = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

/**
 * @param {string} path - SKILL.md path.
 * @returns {{ text: string, revision: string } | undefined} current file, or undefined when absent.
 */
export function readSkill(path) {
  try {
    const text = readFileSync(path, 'utf8')
    return { text, revision: textRevision(text) }
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
    throw error
  }
}

function within(realRoot, target) {
  const rel = relative(realRoot, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function assertSafeAncestors(root, path) {
  const resolvedRoot = resolve(root)
  const resolvedPath = resolve(path)
  const rel = relative(resolvedRoot, resolvedPath)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new SkillWriteError('技能目录解析到了技能根目录之外。')
  }
  let realRoot
  try {
    realRoot = realpathSync.native(resolvedRoot)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  let current = resolvedRoot
  const parts = rel.split(/[\\/]+/).filter(Boolean)
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i])
    let stat
    try {
      stat = lstatSync(current)
    } catch (error) {
      if (error.code === 'ENOENT') break
      if (error.code === 'ENOTDIR') throw new SkillWriteError('技能目录路径无效。')
      throw error
    }
    if (stat.isSymbolicLink()) {
      if (i === parts.length - 1 || !realRoot) throw new SkillWriteError('技能目录解析到了技能根目录之外。')
      let realTarget
      try {
        realTarget = realpathSync.native(current)
      } catch {
        throw new SkillWriteError('技能目录解析到了技能根目录之外。')
      }
      if (!within(realRoot, realTarget)) throw new SkillWriteError('技能目录解析到了技能根目录之外。')
    }
  }
}

function contained(root, path) {
  const realRoot = realpathSync.native(root)
  const realParent = realpathSync.native(dirname(path))
  if (!within(realRoot, realParent)) {
    throw new SkillWriteError('技能目录解析到了技能根目录之外。')
  }
}

/**
 * Write a skill file atomically. A create never replaces an existing file; an update requires the
 * file to still match `expectedRevision`.
 * @param {string} root - skill root that must contain the written file after symlink resolution.
 * @param {string} path - SKILL.md path under `root`.
 * @param {string} text - complete file text.
 * @param {string | null} expectedRevision - null to create, else the revision the proposal was reviewed against.
 * @returns {boolean} false when the file exists (create) or changed (update).
 */
export function writeSkill(root, path, text, expectedRevision) {
  assertSafeAncestors(root, path)
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 })
  contained(root, path)
  if (expectedRevision !== null && readSkill(path)?.revision !== expectedRevision) return false
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temporary, text, { encoding: 'utf8', flag: 'wx', mode: 0o644 })
    if (expectedRevision !== null) {
      renameSync(temporary, path)
      return true
    }
    try {
      linkSync(temporary, path)
      return true
    } catch (error) {
      if (error.code === 'EEXIST') return false
      throw error
    }
  } finally {
    rmSync(temporary, { force: true })
  }
}
