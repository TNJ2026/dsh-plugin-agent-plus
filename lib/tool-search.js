import { createHash } from 'node:crypto'
import { z } from 'zod'

export const TOOL_SEARCH_NAME = 'tool_search'
export const toolSearchDefaults = {
  enabled: false,
  tools: ['mcp__*'],
  disclosure: 'summary',
  maxResults: 5,
  summaryMaxLength: 120,
}

// Okapi BM25 parameters; name terms count three times because a name states what a tool does.
const K1 = 1.2
const B = 0.75
const NAME_WEIGHT = 3
const segmenter = new Intl.Segmenter(['en', 'zh'], { granularity: 'word' })
// English function words that carry no capability; a shared one would match unrelated tools.
const STOPWORDS = new Set(['a', 'an', 'and', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'into', 'is', 'it', 'of', 'on', 'or', 'the', 'this', 'that', 'to', 'use', 'when', 'with'])

/**
 * Conservative English stem so inflections match: plural `s`/`ies`, then `ing`/`ed`, then a final `e`
 * (`meetings` and `meeting` give `meet`, `scheduling` and `schedule` give `schedul`). Other words stay unchanged.
 */
function stem(word) {
  if (!/^[a-z]+$/.test(word) || word.length <= 3) return word
  let stemmed = word
  if (stemmed.endsWith('ies') && stemmed.length > 4) stemmed = stemmed.slice(0, -3) + 'y'
  else if (stemmed.endsWith('s') && !stemmed.endsWith('ss') && stemmed.length > 3) stemmed = stemmed.slice(0, -1)
  if (stemmed.endsWith('ing') && stemmed.length > 5) stemmed = stemmed.slice(0, -3)
  else if (stemmed.endsWith('ed') && stemmed.length > 4) stemmed = stemmed.slice(0, -2)
  if (stemmed.endsWith('e') && stemmed.length > 4) stemmed = stemmed.slice(0, -1)
  return stemmed
}

/** Lowercase, stemmed terms of a name, description, or query; identifiers split on separators and camelCase, prose on word boundaries, including CJK. */
export function searchTerms(text) {
  const spaced = text
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replaceAll(/[_\-.:/]+/g, ' ')
    .normalize('NFKC')
    .toLowerCase()
  const terms = []
  for (const { segment, isWordLike } of segmenter.segment(spaced)) {
    if (isWordLike && !STOPWORDS.has(segment)) terms.push(stem(segment))
  }
  return terms
}

function parameterTerms(parameters) {
  const properties = parameters?.properties
  if (typeof properties !== 'object' || properties === null) return []
  return Object.entries(properties).flatMap(([key, value]) => {
    const description = typeof value === 'object' && value !== null ? value.description : undefined
    return [...searchTerms(key), ...(typeof description === 'string' ? searchTerms(description) : [])]
  })
}

function documentTerms(tool) {
  const name = searchTerms(tool.name)
  return [...Array.from({ length: NAME_WEIGHT }, () => name).flat(), ...searchTerms(tool.description), ...parameterTerms(tool.parameters)]
}

/** Rank tools against a query with BM25 over name, description, and parameter text; an exact name ranks first and input order breaks ties. */
export function rankTools(tools, query) {
  const queryTerms = [...new Set(searchTerms(query))]
  if (queryTerms.length === 0 || tools.length === 0) return []
  const documents = tools.map((tool) => {
    const counts = new Map()
    const terms = documentTerms(tool)
    for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + 1)
    return { tool, counts, length: terms.length }
  })
  const averageLength = documents.reduce((sum, document) => sum + document.length, 0) / documents.length
  const frequency = new Map(queryTerms.map(term => [term, documents.filter(document => document.counts.has(term)).length]))
  const exact = query.trim()
  return documents
    .map(({ tool, counts, length }, index) => {
      let score = tool.name === exact ? Number.POSITIVE_INFINITY : 0
      for (const term of queryTerms) {
        const tf = counts.get(term) ?? 0
        if (tf === 0) continue
        const df = frequency.get(term)
        const idf = Math.log(1 + (documents.length - df + 0.5) / (df + 0.5))
        score += idf * (tf * (K1 + 1)) / (tf + K1 * (1 - B + B * length / averageLength))
      }
      return { tool, score, index }
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ tool }) => tool)
}

function patternMatcher(pattern) {
  const escaped = pattern.split('*').map(part => part.replaceAll(/[\\^$.|?+()[\]{}]/g, '\\$&')).join('.*')
  return new RegExp(`^${escaped}$`)
}

function firstLine(description, limit) {
  const [first = ''] = description.trim().split('\n', 1)
  const line = first.replaceAll(/\s+/g, ' ').trim()
  const characters = Array.from(line)
  return characters.length <= limit ? line : characters.slice(0, limit - 3).join('').trimEnd() + '...'
}

const searchInput = z.strictObject({
  query: z.string().max(240).optional(),
  names: z.array(z.string().min(1).max(128)).max(20).optional(),
})
const { $schema, ...searchParameters } = z.toJSONSchema(z.strictObject({
  query: z.string().max(240).describe('Capability to look for, in a few words.').optional(),
  names: z.array(z.string().min(1).max(128)).max(20).describe('Exact names of tools to make available.').optional(),
}))

/**
 * Root tool registry for one Agent whose deferred tools reach the Agent's
 * declarations only after `tool_search` makes them available. `get()` resolves
 * a deferred tool only once it is available, so the executor refuses an earlier
 * direct call as an unknown tool. Availability starts from the tools the
 * Session's last request declared, which restores it after resume.
 */
export class DeferringToolRoot {
  #sources = []
  #own = new Map()
  #matchers
  #options
  #available

  constructor(agent, options) {
    this.agent = agent
    this.#options = options
    this.#matchers = options.tools.map(patternMatcher)
    const declared = agent.session.requestHeader()?.tools ?? []
    this.#available = new Set(declared.map(tool => tool.name).filter(name => this.deferred(name)))
    this.search = {
      name: TOOL_SEARCH_NAME,
      description: 'Find tools that are not in your tool list yet and make them available. Describe the capability you need in `query`, or pass exact tool names in `names`. Matching tools become callable from your next step; call them directly then.',
      parameters: searchParameters,
      output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
      execute: async (args, { agent }) => {
        if (agent !== this.agent) throw new Error(`${TOOL_SEARCH_NAME} is unavailable outside its conversation.`)
        const input = searchInput.safeParse(args)
        if (!input.success) throw new Error('Pass a query of at most 240 characters or at most 20 tool names.')
        return this.#find(input.data.query, input.data.names)
      },
    }
  }

  /** Whether a tool name is deferred; `tool_search` never is. */
  deferred(name) {
    return name !== TOOL_SEARCH_NAME && this.#matchers.some(matcher => matcher.test(name))
  }

  register(tool) {
    if (this.#own.has(tool.name)) throw new Error(`Tool "${tool.name}" is already registered in the personal tool search root.`)
    this.#own.set(tool.name, tool)
    return () => { if (this.#own.get(tool.name) === tool) this.#own.delete(tool.name) }
  }

  include(registry) {
    const entry = { registry }
    this.#sources.push(entry)
    return () => {
      const index = this.#sources.indexOf(entry)
      if (index !== -1) this.#sources.splice(index, 1)
    }
  }

  catalogNames() {
    return this.#entries(this.agent).map(entry => entry.name)
  }

  #entries(scope) {
    return [...this.#own.values(), ...this.#sources.flatMap(({ registry }) => registry.getAll(scope))]
  }

  #entry(name, scope) {
    if (this.#own.has(name)) return this.#own.get(name)
    for (const { registry } of this.#sources) {
      const entry = registry.get(name, scope)
      if (entry !== undefined) return entry
    }
    return undefined
  }

  #seesDeferred(scope) {
    return this.#entries(scope).some(entry => this.deferred(entry.name))
  }

  get(name, scope) {
    if (name === TOOL_SEARCH_NAME) return this.#seesDeferred(scope) ? this.search : undefined
    const entry = this.#entry(name, scope)
    if (entry === undefined || scope === undefined || !this.deferred(name)) return entry
    return this.#available.has(name) ? entry : undefined
  }

  getAll(scope) {
    const all = this.#entries(scope)
    if (!all.some(entry => this.deferred(entry.name))) return all
    if (scope === undefined) return [...all, this.search]
    return [...all.filter(entry => !this.deferred(entry.name) || this.#available.has(entry.name)), this.search]
  }

  /** System prompt catalog of the deferred tools the Agent sees; it does not depend on availability, so searching keeps the prompt unchanged. */
  catalog() {
    const { disclosure, summaryMaxLength } = this.#options
    if (disclosure === 'none') return ''
    const lines = this.#entries(this.agent)
      .filter(entry => this.deferred(entry.name))
      .map((entry) => {
        const summary = disclosure === 'summary' ? firstLine(entry.description, summaryMaxLength) : ''
        return summary === '' ? `- ${entry.name}` : `- ${entry.name}: ${summary}`
      })
      .sort()
    if (lines.length === 0) return ''
    return [
      '### Searchable tools',
      `These tools are not in your tool list. Make one available with ${TOOL_SEARCH_NAME} before calling it.`,
      [...new Set(lines)].join('\n'),
    ].join('\n\n')
  }

  #find(query, requested) {
    const names = [...new Set(requested ?? [])]
    const text = query?.trim() ?? ''
    if (names.length === 0 && text === '') throw new Error(`${TOOL_SEARCH_NAME} requires a query or tool names.`)
    const deferred = this.#entries(this.agent).filter(entry => this.deferred(entry.name))
    const byName = new Map(deferred.map(entry => [entry.name, entry]))
    const unknown = names.filter(name => !byName.has(name) && this.#entry(name, this.agent) === undefined)
    if (unknown.length > 0) {
      throw new Error(`No tool is named ${unknown.map(name => `"${name}"`).join(', ')}; search with a query instead.`)
    }
    const matches = [
      ...names.flatMap(name => byName.get(name) ?? []),
      ...(text === '' ? [] : rankTools(deferred, text).slice(0, this.#options.maxResults)),
    ]
    const added = []
    const present = []
    for (const entry of new Set(matches)) {
      if (this.#available.has(entry.name)) present.push(entry.name)
      else {
        this.#available.add(entry.name)
        added.push(entry)
      }
    }
    // Requested names that are already declared count as present.
    present.push(...names.filter(name => !byName.has(name)))
    if (added.length === 0 && present.length === 0) return `No tools matched "${text}". Try other words for the capability.`
    return [
      ...(added.length > 0 ? ['Available from your next step:', ...added.map(entry => `- ${entry.name}: ${firstLine(entry.description, this.#options.summaryMaxLength)}`)] : []),
      ...(present.length > 0 ? [`Already available: ${present.join(', ')}.`] : []),
    ].join('\n')
  }
}

const switchRecord = z.object({ enabled: z.boolean() })

/**
 * Persisted tool search switch and the decision locked for each Session. The
 * switch applies to Sessions whose first request follows the change.
 */
export async function openToolSearchSettings(ctx, defaultEnabled) {
  const profile = createHash('sha256').update(ctx.profileContext.dir).digest('hex')
  const domain = await ctx.storageDomain.open({
    name: 'dsh_personal_tool_search_' + profile,
    version: 1,
    layout: 'per-record',
    tables: { settings: { valueSchema: switchRecord }, sessions: { valueSchema: switchRecord } },
  })
  const settings = domain.table('settings')
  const sessions = domain.table('sessions')
  return {
    close: () => domain.close(),
    enabled: () => settings.get('switch')?.enabled ?? defaultEnabled,
    setEnabled: enabled => settings.put('switch', { enabled }),
    session: id => sessions.get(id)?.enabled,
    lockSession: (id, enabled) => sessions.put(id, { enabled }),
  }
}

/** Whether the host's tools service lets an Agent scope select its own root registry. */
export function hostSupportsToolSearch(tools) {
  return typeof tools?.setRoot === 'function' && typeof tools?.getAll === 'function'
}

/**
 * Install tool search for personal chat Agents. A new Session locks the switch
 * at its first Agent; a Session that already sent requests without a locked
 * decision keeps every tool declared. An Agent whose nearest root is a PTC
 * root, or whose scope already has a root, keeps it.
 */
export function installToolSearch(ctx, isPersonalChat, settings, options) {
  const roots = new WeakMap()
  ctx.on('agent/created', async ({ agent }) => {
    const { session } = agent
    if (!isPersonalChat(session)) return
    let enabled = settings.session(session.id)
    if (enabled === undefined) {
      enabled = session.requestHeader() ? false : settings.enabled()
      await settings.lockSession(session.id, enabled)
    }
    if (!enabled) return
    const tools = agent.ctx.tools
    if (!hostSupportsToolSearch(tools)) {
      ctx.logger.warn('个人工具搜索未启用：会话 %s 所在的 DSH 版本不支持为单个会话设置工具注册表。', session.id)
      return
    }
    if (tools.getAll(agent).some(tool => tool.name === 'run_code')) {
      ctx.logger.warn('个人工具搜索未启用：会话 %s 使用程序化工具调用。', session.id)
      return
    }
    const root = new DeferringToolRoot(agent, options)
    try {
      tools.setRoot(root)
    } catch (error) {
      ctx.logger.warn('个人工具搜索未启用：会话 %s 已有工具注册表（%s）。', session.id, String(error))
      return
    }
    roots.set(agent, root)
  })
  ctx.systemPrompt.section({
    name: 'personal-tool-search',
    order: 3050,
    interpolate: false,
    text: ({ agent }) => (agent && roots.get(agent)?.catalog()) || '',
  })
  return agent => roots.get(agent)?.catalogNames()
}
