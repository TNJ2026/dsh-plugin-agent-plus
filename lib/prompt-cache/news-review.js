import { source } from './web-evidence.js'

const day = 86400000
const zone = 8 * 3600000
const roundup = /一周回顾|本周回顾|过去一周|周报|weekly (?:roundup|recap)/i
const dates = /(?:(20\d\d)[年./-])?(\d{1,2})月(\d{1,2})日(?:\s*(\d{1,2}):(\d\d))?|\b(20\d\d)[./-](\d{1,2})[./-](\d{1,2})(?:[ T](\d{1,2}):(\d\d)(?::\d\d)?(Z|[+-]\d\d:\d\d)?)?/g

// An undated time of day cannot be inferred from a calendar date. Keep
// yesterday eligible if its interval overlaps the 24-hour window.
function timestamp(match, now) {
  let [, year, month, date, hour, minute] = match
  if (!month) [, , , , , , year, month, date, hour, minute] = match
  const offset = match[11]
  const today = new Date(now + zone)
  let y = year ? Number(year) : today.getUTCFullYear()
  if (!year && month == 12 && today.getUTCMonth() === 0) y--
  if (!year && month == 1 && today.getUTCMonth() === 11) y++
  const time = Date.UTC(y, month - 1, +date, +(hour ?? 0), +(minute ?? 0))
  const d = new Date(time)
  if (d.getUTCMonth() !== month - 1 || d.getUTCDate() !== +date || +hour > 23 || +minute > 59) return
  const delta = !offset ? zone : offset === 'Z' ? 0 :
    (offset[0] === '-' ? -1 : 1) * (+offset.slice(1, 3) * 60 + +offset.slice(4)) * 60000
  return { start: time - delta, end: time - delta + (hour == null ? day : 60000) }
}

export function outsideWindow(text, now) {
  const normalized = text.replace(/(\d)\s*([年月])\s*/g, '$1$2').replace(/(\d)\s+日/g, '$1日')
  const intervals = [...normalized.matchAll(dates)].map(m => timestamp(m, now)).filter(Boolean)
  return intervals.length > 0 && intervals.every(t => t.end <= now - day || t.start > now)
}

export function newsReview(message, now) {
  const prompt = message.content.map(p => p.text ?? '').join('\n')
  if (!/新闻|早报|晨报|news/i.test(prompt) || !/当天|今日|24\s*(小时|hours?)|today/i.test(prompt)) return
  const sources = new Map()
  const stamp = new Date(now + zone).toISOString().slice(0, 10)
  const guidance = '新闻验收日期 ' + stamp + '（北京时间）。仅用本次搜索或成功抓取的原始网址。' +
    '逐条检查事件发生或新增进展是否在近24小时内，排除周报、旧闻和无依据的数据。日期不明请核实或标待确认。' +
    '保留有依据的主题，每条附来源。写入被退回时先按提示修正再写，禁止绕过校验。'

  function collect(name, data) {
    if (data.message.isError) return
    const { meta } = data
    if (name === 'web_search') {
      for (const s of meta?.sources ?? []) {
        const key = source(s.url, true)
        if (key) sources.set(key, { title: s.title ?? '', snippet: s.snippet ?? '' })
      }
    }
    if (name === 'web_fetch' && meta?.statusCode >= 200 && meta.statusCode < 300) {
      const key = source(meta.url, true)
      const body = data.message.content?.[0]?.text ?? ''
      const published = body.match(/(?:发布时间|发布日期|Published)\s*[:：]?\s*([^\n]{1,30})/i)
      if (key && published) sources.set(key, { title: sources.get(key)?.title ?? '', snippet: published[1] })
    }
  }

  function validate(text, evidence, full) {
    const issues = []
    const clean = text.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    const sections = clean.split(/(?=<h[23]\b|^#{2,3}\s+|^\s*\d+[.、]\s*\*\*)/gim)
    let count = 0
    for (const [i, section] of sections.entries()) {
      const links = [...section.matchAll(/<a\b[^>]*?(?<=[\s<])href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))|(?<!!)\[[^\]\n]*\]\(([^\s)]+)\)/gi)]
        .filter(match => {
          const raw = match[1] ?? match[2] ?? match[3] ?? match[4] ?? ''
          return !/^(?:#|\/(?!\/)|\.\/|mailto:)/i.test(raw)
        })
      const headline = section.match(/^<h[23]\b[^>]*>([\s\S]*?)<\/h[23]>|^(?:#{2,3}\s+|\s*\d+[.、]\s*\*\*)([^\n]+)/i)
      const title = (headline?.[1] ?? headline?.[2] ?? '').replace(/<[^>]+>|https?:\/\/\S+/gi, ' ')
      if (full && headline && !links.length && /<p\b|\n.{16}/i.test(section) && !/总结|关注|主线/.test(title)) issues.push('第' + i + '段缺来源')
      if (!links.length) continue
      const body = section.split(/<\/article>|<footer\b/i, 1)[0].replace(/<[^>]+>|https?:\/\/\S+/gi, ' ')
      if (roundup.test(title) || outsideWindow(title, now) || outsideWindow(body, now)) {
        issues.push('第' + i + '段日期超出近24小时或为周报')
      }
      let current = false
      for (const match of links) {
        count++
        const key = source(match[1] ?? match[2] ?? match[3] ?? match[4], true)
        const status = evidence.get(key)
        if (!key || !status || status === 'failed') {
          issues.push('链接' + count + (status === 'failed' ? '抓取失败' : '非本次来源'))
          continue
        }
        const item = sources.get(key)
        if (!item || (!roundup.test(item.title) && !outsideWindow(item.title + ' ' + item.snippet, now))) current = true
      }
      if (!current && links.some(m => sources.has(source(m[1] ?? m[2] ?? m[3] ?? m[4], true)))) {
        issues.push('第' + i + '段缺当期依据')
      }
    }
    if (full && !count && !/今日无重大更新/.test(clean)) issues.push('缺少来源链接')
    return issues
  }
  return { guidance, collect, validate }
}
