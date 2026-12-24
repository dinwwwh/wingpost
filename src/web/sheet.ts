import { parse, unparse } from 'papaparse'

import { fromZoned, isDate } from '../app/time'

export type SheetPost = { text: string; scheduledAt: Date | null }

const TEXT = /^(post|text|content|caption|message|copy|tweet)s?( text| content)?$/i
const DATE = /^(?:(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})|(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}))/
const TIME = /^(\d{1,2})(?::(\d{2}))?(?::\d{2}(?:\.\d+)?)?\s*([ap])?\.?(?:m\.?)?$/i

const MONTHS = 'janfebmaraprmayjunjulaugsepoctnovdec'
/** "Mon, Jan 5, 2026" or "5 January 2026", at the start of a cell. */
const WORDS =
  /^(?:[a-z]{3,9},?\s+)?(?:(\d{1,2})[-\s]+([a-z]{3})[a-z]*|([a-z]{3})[a-z]*\.?\s+(\d{1,2}))[-,\s]+(\d{4})/i

/** A cell that is a date, a time or both, and nothing else. */
function whenIn(cell: string) {
  const c = cell.trim().replace(WORDS, (all, d1, m1, m2, d2, year) => {
    const month = MONTHS.indexOf((m1 ?? m2).toLowerCase()) / 3
    return month >= 0 && month % 1 === 0 ? `${year}-${month + 1}-${d1 ?? d2}` : all
  })
  const d = DATE.exec(c)
  const rest = c.slice(d?.[0].length ?? 0).replace(/^[T,\s]+/, '')
  const t = TIME.exec(rest)
  // A lone number is not a time ("9"); "9 AM" and "9:00" are.
  if (rest ? !t || !(t[2] || t[3]) : !d) return null
  return { d, t }
}

/** Whether 01/02/2026 is a day first: as the other dates here show, else as this browser writes them. */
function dayFirst(cells: string[]) {
  const dates = cells.map((c) => whenIn(c)?.d).filter((d) => d?.[4])
  if (dates.some((d) => +d![4] > 12)) return true
  if (dates.some((d) => +d![5] > 12)) return false
  const order = new Intl.DateTimeFormat().formatToParts(new Date()).map((p) => p.type)
  return order.indexOf('day') < order.indexOf('month')
}

const two = (n: string | number) => String(n).padStart(2, '0')

/**
 * Posts in rows copied from a spreadsheet, or in a CSV file: one in each row, with the date and
 * time found in it. The text is the column named so, else the one with the most words.
 */
export function readSheet(raw: string, tz: string): SheetPost[] {
  const cut = (delimiter: string) =>
    parse<string[]>(raw, { delimiter, skipEmptyLines: 'greedy' }).data
  const named = (rows: string[][]) => rows[0]?.findIndex((c) => TEXT.test(c.trim())) ?? -1
  // Copied cells have tabs between them. Commas only count in what is clearly a CSV: elsewhere
  // they belong to the text, and each line is a post.
  let rows = cut(raw.includes('\t') ? '\t' : '')
  if (!raw.includes('\t') && named(rows) < 0 && !rows.some((r) => r.some(whenIn))) rows = cut('\t')

  const heads = named(rows)
  const size = (i: number) =>
    rows.reduce((n, r) => {
      const c = r[i]?.trim() ?? ''
      return n + (whenIn(c) || /^https?:\S+$/.test(c) ? 0 : c.length)
    }, 0)
  const cols = Array.from({ length: Math.max(0, ...rows.map((r) => r.length)) }, (_, i) => i)
  const col = heads >= 0 ? heads : cols.reduce((a, b) => (size(b) > size(a) ? b : a), 0)
  // The first row names the columns when it has a word where the next one has a time.
  if (
    heads >= 0 ||
    rows[0]?.some((c, i) => i !== col && c.trim() && !whenIn(c) && whenIn(rows[1]?.[i] ?? ''))
  )
    rows = rows.slice(1)

  const others = rows.map((r) => r.filter((_, i) => i !== col))
  const day1 = dayFirst(others.flat())
  return rows
    .map((r, n) => {
      const found = others[n].map(whenIn)
      const d = found.find((w) => w?.d)?.d
      const t = found.find((w) => w?.t)?.t
      let scheduledAt: Date | null = null
      if (d) {
        const [m, day] = d[1] ? [d[2], d[3]] : day1 ? [d[5], d[4]] : [d[4], d[5]]
        const date = `${d[1] ?? d[6]}-${two(m)}-${two(day)}`
        // A day with no time: 9 in the morning.
        const h = t ? (t[3] ? (+t[1] % 12) + (/p/i.test(t[3]) ? 12 : 0) : +t[1]) : 9
        const at = fromZoned(date, `${two(h)}:${t?.[2] ?? '00'}`, tz)
        if (isDate(date) && !Number.isNaN(+at)) scheduledAt = at
      }
      return { text: (r[col] ?? '').trim(), scheduledAt }
    })
    .filter((p) => p.text)
}

/** A CSV file as the cells copied from a spreadsheet would paste. */
export const asCells = (csv: string) =>
  unparse(parse<string[]>(csv, { skipEmptyLines: 'greedy' }).data, { delimiter: '\t' })

/** Saves rows as a CSV file, one that Excel opens with its accents right. */
export function saveSheet(name: string, rows: Record<string, unknown>[]) {
  const a = document.createElement('a')
  // A post that starts with "=" stays text in a spreadsheet. (Papa Parse's own check, `true`,
  // misses one of several lines.)
  const csv = `\uFEFF${unparse(rows, { escapeFormulae: /^[=+\-@\t\r]/ })}`
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }))
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
}
