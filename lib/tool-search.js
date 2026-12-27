import { createHash } from 'node:crypto'
import { z } from 'zod'
import { inspectSession } from './session-observation.js'

export const TOOL_SEARCH_NAME = 'tool_search'
// Never defer core DSH interactions or the registry entry points. This
// takes precedence over both wildcard patterns and older per-tool overrides.
const fixedTools = new Set([
  TOOL_SEARCH_NAME, 'run_code',
  'ask_user_question', 'todo_write', 'exit_plan_mode',
  'read', 'glob', 'grep', 'bash', 'edit', 'write',
])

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
  return [...Array.from({ length: NAME_WEIGHT }, () => name).flat(), ...searchTerms(tool.description ?? ''), ...parameterTerms(tool.parameters)]
}

/** Rank tools against a query with BM25 over name, description, and parameter text; an exact name ranks first and input order breaks ties. */
export function rankTools(tools, query) {
  const exact = query.trim()
  const queryTerms = [...new Set(searchTerms(query))]
  if ((!exact && queryTerms.length === 0) || tools.length === 0) return []
  const documents = tools.map((tool) => {
    const counts = new Map()
    const terms = documentTerms(tool)
    for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + 1)
    return { tool, counts, length: terms.length }
  })
  const averageLength = (documents.reduce((sum, document) => sum + document.length, 0) / documents.length) || 1
  const frequency = new Map(queryTerms.map(term => [term, documents.filter(document => document.counts.has(term)).length]))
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
  const escaped = pattern.replace(/\*+/g, '*').split('*').map(part => part.replaceAll(/[\\^$.|?+()[\]{}]/g, '\\$&')).join('.*')
  return new RegExp(`^${escaped}$`)
}

function firstLine(description = '', limit) {
  const [first = ''] = description.trim().split('\n', 1)
  const line = first.replaceAll(/\s+/g, ' ').trim()
  const characters = Array.from(line)
  return characters.length <= limit ? line : characters.slice(0, limit - 3).join('').trimEnd() + '...'
}

// DSH does not require plugin metadata on a ToolDefinition.
function toolGroup(tool) {
  const { name } = tool
  const server = /^mcp__(.+?)__/.exec(name)?.[1]
  if (server) return 'MCP · ' + server
  const owner = [tool.pluginName, tool.pluginId, tool.plugin?.name, tool.plugin, tool.source?.plugin]
    .find(value => typeof value === 'string' && value.trim())
  if (owner) return owner
  if (name.startsWith('mcp__')) return 'MCP'
  if (/^(list_mcp_resources|list_mcp_resource_templates|read_mcp_resource)$/.test(name)) return 'DSH · MCP 资源'
  if (/^team_task_(create|get|list|update)$/.test(name)) return 'DSH · 团队任务'
  if (name.startsWith('dsh_im_')) return 'DSH · 即时消息'
  if (name.startsWith('kanban_')) return 'Agent Plus · 看板'
  if (/^(memory(_search)?|agent_(session_search|task_list|task_view|delegate|delegation_targets|delegation_status))$/.test(name)) return 'Agent Plus'
  if (/^(read_image|read_file|write_file|edit_file|apply_patch|list_dir)$/.test(name)) return 'DSH · 文件'
  if (/^(shell|pwsh)$/.test(name)) return 'DSH · 终端'
  if (/^(web_search|web_fetch)$/.test(name)) return 'DSH · 网络'
  if (/^(spawn_agent|list_subagent_models|interrupt_agent|send_message|list_agents|wait_agent)$/.test(name)) return 'DSH · 子智能体'
  if (/^im_(history|members|read|read_file|read_image|reply|send|send_file)$/.test(name)) return 'DSH · 即时消息'
  if (/^(plugin_market|plugin_manager|str_replace_editor)$/.test(name)) return 'DSH 内置工具'
  return '其他工具'
}

export function toolLoadingCatalog(tools, patterns, overrides) {
  const matchers = patterns.map(patternMatcher)
  const items = []
  const seen = new Set(fixedTools)
  for (const tool of tools) {
    const { name } = tool
    if (!name || seen.has(name)) continue
    seen.add(name)
    items.push({ name, group: toolGroup(tool), description: firstLine(tool.description, 140),
      defaultDeferred: matchers.some(matcher => matcher.test(name)), override: overrides.get(name)?.deferred ?? null })
  }
  return items.sort((a, b) => a.group.localeCompare(b.group, 'zh-CN') || a.name.localeCompare(b.name))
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
  #available = new Set()
  #enabled
  #rules
  #previousRules

  constructor(agent, options, enabled = () => true, rules = () => undefined, inheritedHeader) {
    this.#enabled = enabled
    this.#rules = rules
    this.#previousRules = rules()
    this.agent = agent
    this.#options = options
    this.#matchers = options.tools.map(patternMatcher)
    // A full tool list from a disabled turn is not a set of search results.
    const previous = (inheritedHeader ?? agent.session.requestHeader())?.tools ?? []
    const declared = previous.some(tool => tool.name === TOOL_SEARCH_NAME) ? previous : []
    // Resident tools also appeared in the old header. If their mode changed
    // since that turn started, the old declaration is not proof of a search.
    const events = declared.length && this.#previousRules?.size ? agent.session.snapshotEvents?.() : undefined
    const header = events?.findLast(event => event.type === 'request/header')
    const started = header && events.findLast(event => event.type === 'turn/start' && event.seq < header.seq)
    const declaredAt = started?.time ?? header?.time ?? 0
    this.#available = new Set(declared.map(tool => tool.name).filter(name => {
      const rule = this.#previousRules?.get(name)
      // A fork starts from the declarations at its actual seed boundary.
      // Even a tool whose profile rule later changed was callable there.
      return (inheritedHeader || !rule || rule.changedAt < declaredAt) && this.deferred(name)
    }))
    this.search = {
      name: TOOL_SEARCH_NAME,
      description: 'Find tools that are not in your tool list yet and make them available. Describe the capability you need in `query`, or pass exact tool names in `names`. Matching tools become callable from your next step; call them directly then.',
      parameters: searchParameters,
      output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
      execute: async (args, { agent }) => {
        if (agent !== this.agent || !this.#enabled()) throw new Error(`${TOOL_SEARCH_NAME} is unavailable outside its conversation.`)
        const input = searchInput.safeParse(args)
        if (!input.success) throw new Error('Pass a query of at most 240 characters or at most 20 tool names.')
        return this.#find(input.data.query, input.data.names)
      },
    }
  }

  /** Whether a tool name is deferred; `tool_search` never is. */
  deferred(name) {
    if (fixedTools.has(name)) return false
    const rules = this.#rules()
    if (rules !== this.#previousRules) {
      // A newly deferred tool must be searched again, even if previously loaded.
      for (const loaded of this.#available) {
        if (rules?.get(loaded) !== this.#previousRules?.get(loaded)) this.#available.delete(loaded)
      }
      this.#previousRules = rules
    }
    return rules?.get(name)?.deferred ?? this.#matchers.some(matcher => matcher.test(name))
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

  catalogEntries() {
    return this.#entries(this.agent)
  }

  catalogNames() {
    return this.#entries(this.agent).map(entry => entry.name)
  }

  #entries(scope) {
    const seen = new Set()
    const list = []
    for (const entry of [...this.#own.values(), ...this.#sources.flatMap(({ registry }) => registry.getAll(scope))]) {
      if (seen.has(entry.name)) continue
      seen.add(entry.name)
      list.push(entry)
    }
    return list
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
    if (!this.#enabled()) return this.#entry(name, scope)
    if (name === TOOL_SEARCH_NAME) return this.#seesDeferred(scope) ? this.search : undefined
    const entry = this.#entry(name, scope)
    if (entry === undefined || scope === undefined || !this.deferred(name)) return entry
    return this.#available.has(name) ? entry : undefined
  }

  getAll(scope) {
    const all = this.#entries(scope)
    if (!this.#enabled() || !all.some(entry => this.deferred(entry.name))) return all
    const withoutSearch = all.filter(entry => entry.name !== TOOL_SEARCH_NAME)
    if (scope === undefined) return [...withoutSearch, this.search]
    return [...withoutSearch.filter(entry => !this.deferred(entry.name) || this.#available.has(entry.name)), this.search]
  }

  /** System prompt catalog of the deferred tools the Agent sees; it does not depend on availability, so searching keeps the prompt unchanged. */
  catalog() {
    const { disclosure, summaryMaxLength } = this.#options
    if (!this.#enabled() || disclosure === 'none') return ''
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
const loadingRule = z.object({ deferred: z.boolean().nullable(), changedAt: z.number() })
const loadingRecord = z.object({ entries: z.array(z.tuple([z.string(), loadingRule])) })
const policyRecord = z.object({ policy: z.object({
  enabled: z.boolean(),
  rules: z.array(z.tuple([z.string(), loadingRule])),
  options: z.object({ tools: z.array(z.string()), disclosure: z.enum(['summary', 'name', 'none']),
    maxResults: z.number().int().positive(), summaryMaxLength: z.number().int().positive() }),
}) })
const policyReference = z.object({ policyHash: z.string(), at: z.number().optional() })

function packPolicy(policy) {
  return { enabled: policy.enabled, rules: [...(policy.rules ?? [])], options: policy.options }
}

function unpackPolicy(record) {
  const parsed = policyRecord.safeParse(record)
  if (!parsed.success) return undefined
  const { policy } = parsed.data
  return { ...policy, rules: new Map(policy.rules) }
}

const storageKey = (prefix, value) => prefix + '-' + createHash('sha256').update(value).digest('hex')

function requestPolicyKey(event) {
  if (event?.type === 'assistant/message' && event.data?.message?.id) return storageKey('message-policy', event.data.message.id)
  if (event?.type === 'request/header' && event.data?.header) {
    // Fork seeds retain the original request header, sequence and time even
    // when an ordinary fork does not retain its source Session ID.
    return storageKey('header-policy', JSON.stringify([event.seq, event.time, event.data.header]))
  }
}

// Old sessions stored an automatic first-use snapshot. Only explicit choices
// override the current profile value, including for sessions created before upgrade.
const sessionRecord = switchRecord.extend({ explicit: z.literal(true).optional() })
export async function openToolSearchSettings(ctx, defaultEnabled) {
  const profile = createHash('sha256').update(ctx.profileContext.dir).digest('hex')
  const domain = await ctx.storageDomain.open({
    name: 'dsh_personal_tool_search_' + profile,
    version: 1,
    layout: 'per-record',
    tables: {
      settings: { valueSchema: z.union([switchRecord, loadingRecord]) },
      sessions: { valueSchema: sessionRecord },
      policies: { valueSchema: z.union([policyRecord, policyReference]) },
    },
  })
  const settings = domain.table('settings')
  const sessions = domain.table('sessions')
  const policies = domain.table('policies')
  let rules = new Map(settings.get('loading')?.entries)
  let pending = Promise.resolve()
  const pendingRecords = new Map()
  const snapshotWrites = new Map()
  const getRecord = key => pendingRecords.get(key) ?? policies.get(key)
  const maxPolicyRefs = 2000
  function enqueue(task) {
    const write = pending.then(task)
    pending = write.catch(() => {})
    return write
  }
  function saveRecord(key, value, prerequisite) {
    pendingRecords.set(key, value)
    const write = enqueue(async () => {
      if (prerequisite) await prerequisite
      await policies.put(key, value)
    }).finally(() => {
      if (pendingRecords.get(key) === value) pendingRecords.delete(key)
    })
    return write
  }
  let writesSincePrune = 0
  let prunes = 0
  async function prunePolicies() {
    const refs = []
    const snapshots = []
    for (const [key, value] of [...policies.entries()]) {
      if (key.startsWith('header-policy-') || key.startsWith('message-policy-')) refs.push([key, value])
      else if (key.startsWith('policy-')) snapshots.push(key)
    }
    if (refs.length <= maxPolicyRefs) return
    // Drop the oldest references first. References written before `at` existed sort first.
    refs.sort(([, a], [, b]) => (a?.at ?? 0) - (b?.at ?? 0))
    const excess = refs.length - maxPolicyRefs
    const toDelete = refs.slice(0, excess)
    const keptHashes = new Set(refs.slice(excess).map(([, value]) => value?.policyHash).filter(Boolean))
    for (const [key] of toDelete) {
      if (!pendingRecords.has(key)) await policies.delete(key)
    }
    for (const key of snapshots) {
      const hash = key.slice('policy-'.length)
      // Check pending writes at deletion time: a reference queued while this
      // prune runs may point at a snapshot that already existed.
      const pendingUse = [...pendingRecords.values()].some(value => value?.policyHash === hash)
      if (!keptHashes.has(hash) && !pendingUse && !pendingRecords.has(key)) await policies.delete(key)
    }
  }
  return {
    async close() { await pending; await domain.close() },
    rules: () => rules,
    updateRules(names, deferred) {
      // Serialize read-modify-write and keep the old map for turns already in progress.
      return enqueue(async () => {
        const next = new Map(rules)
        // Keep the reset time too, since a restored default can itself be deferred.
        const changedAt = Date.now()
        for (const name of names) {
          if ((next.get(name)?.deferred ?? null) !== deferred) next.set(name, { deferred, changedAt })
        }
        await settings.put('loading', { entries: [...next] })
        rules = next
      })
    },
    enabled: () => settings.get('switch')?.enabled ?? defaultEnabled,
    setEnabled: enabled => enqueue(() => settings.put('switch', { enabled })),
    session(id) {
      const saved = sessions.get(id)
      return saved?.explicit ? saved.enabled : null
    },
    setSession: (id, enabled) => enqueue(() => enabled === null ? sessions.delete(id) : sessions.put(id, { enabled, explicit: true })),
    inherited: id => unpackPolicy(getRecord(storageKey('inherit', id))),
    saveInherited: (id, policy) => saveRecord(storageKey('inherit', id), { policy: packPolicy(policy) }),
    requestPolicy(event) {
      const key = requestPolicyKey(event)
      if (!key) return undefined
      const ref = getRecord(key)
      return ref && unpackPolicy(getRecord('policy-' + ref.policyHash))
    },
    async recordRequestPolicy(event, policy) {
      const key = requestPolicyKey(event)
      if (!key) return
      const record = { policy: packPolicy(policy) }
      const policyHash = createHash('sha256').update(JSON.stringify(record)).digest('hex')
      const snapshotKey = 'policy-' + policyHash
      // Identical policies are shared across requests; write the snapshot first
      // so a failed snapshot write never leaves a dangling policyHash pointer.
      let snapshot = snapshotWrites.get(snapshotKey)
      // A stored snapshot needs no write while no prune is queued or running.
      // A running prune may already be deleting it, so re-check in the queue.
      if (!snapshot && (prunes || !policies.get(snapshotKey))) {
        // Check storage again inside the queue, after any in-flight pruning. Concurrent
        // references share the same result, including a failed snapshot write.
        pendingRecords.set(snapshotKey, record)
        snapshot = enqueue(async () => {
          if (!policies.get(snapshotKey)) await policies.put(snapshotKey, record)
        }).finally(() => {
          snapshotWrites.delete(snapshotKey)
          pendingRecords.delete(snapshotKey)
        })
        snapshotWrites.set(snapshotKey, snapshot)
      }
      await saveRecord(key, { policyHash, at: Date.now() }, snapshot)
      if (++writesSincePrune >= 200) {
        writesSincePrune = 0
        prunes++
        await enqueue(prunePolicies).finally(() => prunes--)
      }
    },
  }
}

/** Whether the host's tools service lets an Agent scope select its own root registry. */
export function hostSupportsToolSearch(tools) {
  return typeof tools?.setRoot === 'function' && typeof tools?.getAll === 'function'
}

function inheritedSession(session) {
  const header = session.header
  return Boolean(header?.isSeeded || (header?.parentSession && ['subagent', 'side'].includes(header.origin)))
}

async function forkEvents(session) {
  if (!session.header?.isSeeded) return []
  const count = session.inheritedEventCount
  if (count === 0) return []
  if (typeof session.readEvents === 'function') return session.readEvents(0, count)
  return (session.snapshotEvents?.() ?? []).slice(0, count)
}

function inheritedCatalog(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type !== 'system/message') continue
    const message = events[i].data?.message
    const section = message?.source?.sections?.find(item => item.name === 'personal-tool-search')
    if (section) return section.state === 'active' ? message.content[section.contentIndex]?.text : undefined
    if (message?.source?.reset) return undefined
    if (message?.source?.sections === undefined) {
      const text = message?.content?.filter(part => part.type === 'text').map(part => part.text).join('\n\n')
      const match = text?.match(/(?:^|\n)### Searchable tools\n\nThese tools are not in your tool list\. Make one available with tool_search before calling it\.\n\n((?:- [^\n]+\n?)+)/)
      if (match) return match[0].trim()
    }
  }
}

function legacyForkPolicy(events, header, base) {
  const enabled = !!header.tools?.some(tool => tool.name === TOOL_SEARCH_NAME)
  const directory = enabled && inheritedCatalog(events)
  if (!directory) return { ...base, enabled }
  // Before policy records existed, the directory still identified deferred
  // names. Recover those rules and the visible resident set at the cut.
  const entries = directory.split('\n').filter(line => line.startsWith('- ')).map(line => line.slice(2))
  const names = new Set(entries.map(line => line.split(': ', 1)[0]))
  const rules = new Map(base.rules)
  for (const tool of header.tools ?? []) {
    if (!fixedTools.has(tool.name)) rules.set(tool.name, { deferred: names.has(tool.name), changedAt: 0 })
  }
  for (const name of names) rules.set(name, { deferred: true, changedAt: 0 })
  const disclosure = entries.some(line => line.includes(': ')) ? 'summary' : 'name'
  return { ...base, enabled, rules, options: { ...base.options, disclosure } }
}

// The host installs a root only once. Keep a pass-through root when disabled
// and pin the mode before DSH captures tools for the first step of each turn.
export function installToolSearch(ctx, eligible, settings, options, inheritsGlobal = eligible) {
  const roots = new WeakMap()
  const turns = new WeakMap()
  const inherited = new WeakMap()
  const live = new Map()
  const defaultPolicy = session => ({ enabled: settings.enabled() && inheritsGlobal(session), rules: settings.rules?.(), options })
  const savedPolicy = session => inherited.get(session) ?? settings.inherited?.(session.id)
  function policyFor(session) {
    const base = savedPolicy(session) ?? defaultPolicy(session)
    return { ...base, enabled: settings.session(session.id) ?? base.enabled }
  }

  function activePolicy(session) {
    return turns.get(session) ?? policyFor(session)
  }

  async function parentPolicy(session, signal) {
    const id = session.header?.parentSession
    if (!id) return undefined
    const parent = live.get(id) ?? ctx.get?.('agents')?.get?.(id)
    if (parent) {
      // A PTC or unavailable parent registry must not confer tool deferral.
      return roots.has(parent) ? activePolicy(parent.session) : { ...policyFor(parent.session), enabled: false }
    }
    const saved = settings.inherited?.(id)
    if (saved) return { ...saved, enabled: settings.session(id) ?? saved.enabled }
    try {
      return await inspectSession(ctx, id, parentSession => {
        const policy = policyFor(parentSession)
        const declaration = parentSession.requestHeader()?.tools
        if (declaration?.some(tool => tool.name === 'run_code')) return { ...policy, enabled: false }
        return policy
      }, signal)
    } catch (error) {
      signal?.throwIfAborted()
      // Older or imported child sessions may have no accessible creator.
      if (error.code && error.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') ctx.logger.warn('无法读取父会话的工具按需加载策略：%s', String(error))
    }
  }

  async function inheritanceFor(session, signal, preloadedEvents) {
    if (!inheritedSession(session)) return undefined
    const saved = savedPolicy(session)
    if (saved) return saved
    const events = preloadedEvents ?? await forkEvents(session)
    const boundary = events.findLast(event => event.type === 'assistant/message' || event.type === 'request/header')
    const recorded = settings.requestPolicy?.(boundary)
    if (recorded) return recorded
    const parent = await parentPolicy(session, signal)
    const header = events.findLast(event => event.type === 'request/header')?.data.header
    if (header) {
      // Legacy forks may predate policy records. The inherited declarations
      // and catalog provide the policy that was effective at the cut.
      return legacyForkPolicy(events, header, parent ?? defaultPolicy(session))
    }
    return parent ?? { ...defaultPolicy(session), enabled: !session.header?.parentSession && defaultPolicy(session).enabled }
  }

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start' && (eligible(session) || inheritedSession(session))) turns.set(session, policyFor(session))
    if (event.type === 'turn/end') turns.delete(session)
    if (event.type === 'request/header' || event.type === 'assistant/message') {
      const agent = live.get(session.id)
      if (agent?.session === session && roots.has(agent)) {
        void settings.recordRequestPolicy?.(event, activePolicy(session))?.catch(error => {
          ctx.logger.warn('工具按需加载策略保存失败：%s', String(error))
        })
      }
    }
  })
  ctx.on('agent/created', async ({ agent, signal }) => {
    const { session } = agent
    if (!eligible(session) && !inheritedSession(session)) return
    live.set(session.id, agent)
    try {
      const seed = await forkEvents(session)
      if (signal?.aborted || live.get(session.id) !== agent) return
      const policy = await inheritanceFor(session, signal, seed)
      if (signal?.aborted || live.get(session.id) !== agent) return
      if (policy) {
        inherited.set(session, policy)
        if (!settings.inherited?.(session.id)) {
          try { await settings.saveInherited?.(session.id, policy) }
          catch (error) { ctx.logger.warn('子会话工具按需加载策略保存失败：%s', String(error)) }
        }
      }
      if (signal?.aborted || live.get(session.id) !== agent) return
      const tools = agent.ctx?.tools
      if (!hostSupportsToolSearch(tools)) {
        if (policyFor(session).enabled) ctx.logger.warn('工具按需加载未启用：会话 %s 所在的 DSH 版本不支持为单个会话设置工具注册表。', session.id)
        return
      }
      if (tools.getAll(agent).some(tool => tool.name === 'run_code')) {
        if (policyFor(session).enabled) ctx.logger.warn('工具按需加载未启用：会话 %s 使用程序化工具调用。', session.id)
        return
      }
      const boundary = seed.findLast(event => event.type === 'request/header')
      const lastHeader = session.requestHeader()
      // The active header is the seed header on a fresh fork. A resumed child
      // instead restores its own most recent declarations.
      const initialHeader = boundary && JSON.stringify(boundary.data.header) === JSON.stringify(lastHeader)
        ? boundary.data.header : undefined
      const root = new DeferringToolRoot(agent, policyFor(session).options,
        () => activePolicy(session).enabled, () => activePolicy(session).rules, initialHeader)
      try {
        tools.setRoot(root)
      } catch (error) {
        if (policyFor(session).enabled) ctx.logger.warn('工具按需加载未启用：会话 %s 已有工具注册表（%s）。', session.id, String(error))
        return
      }
      roots.set(agent, root)
    } catch (error) {
      if (live.get(session.id) === agent) live.delete(session.id)
      throw error
    }
  })
  ctx.on('agent/disposed', ({ agent }) => {
    if (live.get(agent.session.id) === agent) live.delete(agent.session.id)
    turns.delete(agent.session)
  })
  ctx.systemPrompt.section({
    name: 'personal-tool-search',
    order: 3050,
    interpolate: false,
    text: ({ agent }) => (agent && roots.get(agent)?.catalog()) || '',
  })
  return {
    catalogNames: agent => roots.get(agent)?.catalogNames(),
    entries: agent => roots.get(agent)?.catalogEntries() ?? [],
    supports: agent => roots.has(agent),
    state: async (session, signal) => {
      const base = await inheritanceFor(session, signal)
      return { enabled: settings.session(session.id) ?? base?.enabled ?? defaultPolicy(session).enabled,
        inheritedEnabled: base?.enabled, tools: (base?.options ?? options).tools }
    },
  }
}
