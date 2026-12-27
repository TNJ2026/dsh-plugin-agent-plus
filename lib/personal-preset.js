export const inject = ['agentPresets', 'loader']

function hasEntry(rows, wanted) {
  return rows.some(row => (wanted.id !== undefined && row.id === wanted.id) ||
    (wanted.name !== undefined && row.name === wanted.name) ||
    (row.group === true && Array.isArray(row.config) && hasEntry(row.config, wanted)))
}

export async function apply(ctx, { persona, plugins = [], ...definition }) {
  // Read the composed Loader row so host upgrades and profile overlays both
  // feed the preset. Keep child expressions intact for the preset's Loader.
  const standard = [...ctx.loader.entries()].find(entry =>
    entry.options.name === '@deepseek-ai/dsh-agent-preset' && entry.options.config?.id === 'standard')
  const rows = standard?.options.config.plugins
  if (!Array.isArray(rows)) throw new Error('Agent Plus requires the DSH Standard preset to load Personal Assistant.')

  const defaultPersona = rows.find(row => row.name === '@deepseek-ai/dsh-persona')
  const personalPersona = {
    id: 'persona',
    name: '@deepseek-ai/dsh-persona',
    ...defaultPersona,
    config: { ...defaultPersona?.config, prefix: persona },
  }
  const inherited = defaultPersona
    ? rows.map(row => row === defaultPersona ? personalPersona : row)
    : [personalPersona, ...rows]
  const context = ctx.extend({ baseUrl: standard.ctx.baseUrl })
  await ctx.effect(async function* () {
    yield await context.agentPresets.register({
      ...definition,
      plugins: [...inherited, ...plugins.filter(row => !hasEntry(inherited, row))],
    })
  })
}
