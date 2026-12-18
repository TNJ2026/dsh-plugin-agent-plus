// CNY per million tokens, checked 2026-12-18.
// https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
// Published State Council holiday breaks (MMDD, inclusive). Weekends always
// use off-peak rates, even on a compensating workday.
const holidays = {
  2026: [[101, 103], [215, 223], [404, 406], [501, 505], [619, 621], [925, 927], [1001, 1007]],
  2027: [[101, 103], [205, 213], [403, 405], [501, 505], [609, 609], [915, 915], [1001, 1007]],
}
const flash = new Set(['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'])

export function deepseekPrice(provider, model, started) {
  if (provider !== 'deepseek-official' || (!flash.has(model) && model !== 'deepseek-v4-pro')) return
  const date = new Date(started + 8 * 3600000)
  const breaks = holidays[date.getUTCFullYear()]
  if (!breaks) return
  const day = (date.getUTCMonth() + 1) * 100 + date.getUTCDate()
  const hour = date.getUTCHours()
  const peak = date.getUTCDay() >= 1 && date.getUTCDay() <= 5 &&
    ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18)) &&
    !breaks.some(([start, end]) => day >= start && day <= end)
  const [read, input, output] = flash.has(model)
    ? (peak ? [0.04, 2, 8] : [0.02, 1, 4])
    : (peak ? [0.30, 9, 27] : [0.15, 4.5, 13.5])
  return { read, input, write: input, output, fee: 0, refresh: false,
    version: 'deepseek-cny-2026-12-18-' + (peak ? 'peak' : 'off-peak') }
}
