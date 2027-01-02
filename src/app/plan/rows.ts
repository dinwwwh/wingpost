import { parse } from 'papaparse'

import { leftIn } from '../leftover'
import { isNetwork, tabOn, wordsIn } from './channels'
import {
  ALSO_TEXT,
  FILES,
  isText,
  named,
  NOTHING,
  TEXT,
  THREAD,
  UNDER_HEADS,
  WHERE,
} from './columns'
import { titlesOnNextDays, weekdayIn } from './days'
import { rowsOfJson } from './json'
import {
  byNetwork,
  DAY,
  inMonth,
  inSections,
  isDay,
  isMonth,
  isPlan,
  ofDays,
  ofTasks,
  ofTimes,
  stacked,
  turned,
  WEEK,
} from './layouts'
import { isDayName, monthIn } from './times'
import { fromWall } from './wall'
import { whenIn } from './when'
import { saidPosts } from './written'

/** The column with the texts. -1 for none. */
export const textIn = (rows: string[][]) => {
  const names = rows[0]?.map(named) ?? []
  // Beside "Caption", "Content" says what it is about, and "Post" may only count them.
  const by = [/\b(caption|copy)/i, /text|message|tweet|body/i, TEXT, ALSO_TEXT]
  const all = by.flatMap((is, n) =>
    names.flatMap((c, i) => ((n === 3 || TEXT.test(c)) && is.test(c) ? [i] : [])),
  )
  return all.find((i) => rows.some((r, n) => n && r[i]?.trim())) ?? all[0] ?? -1
}

/** Without the sign some put before a name or a day: "🟢 Monday". */
const noSign = (c: string) =>
  c.replace(/^(?:\p{Extended_Pictographic}|[\uFE0F\u200D])+\s+(?=\S)/u, '')

/** A table as an assistant writes it, where only the words of posts stay bold: a day or a network is none. */
function tableIn(raw: string) {
  const rows = raw
    .normalize('NFC')
    .split('\n')
    .filter((line) => /[^\s|]/.test(line) && !UNDER_HEADS.test(line))
    // A "|" that belongs to the words has a \ before it.
    .map((line) =>
      line.split(/(?<!\\)\|/).map((c) =>
        c
          .trim()
          .replaceAll('\\|', '|')
          .replace(/<br ?\/?>/gi, '\n'),
      ),
    )
  const plainly = (c: string) =>
    c.includes('://') ? c : noSign(c.replace(/\*\*|__/g, '').replace(/^([*_`])(.*)\1$/s, '$2'))
  // A title may stand above it.
  const heads = rows.findIndex((r) => r.filter(Boolean).length > 1)
  const isWords = (rows[heads] ?? [])
    .map((c) => named(plainly(c)))
    .map((n) => isText(n) || THREAD.test(n) || wordsIn(n).some(isNetwork))
  // "## Monday" stands between two tables.
  const title = (c: string) =>
    plainly(c)
      .replace(/^#{1,6}\s+/, '')
      .replace(/[:：]\s*$/, '')
  // Of one column, the words below its name.
  const isOne =
    heads < 0 && rows.every((r) => r.length > 1) && isText(named(rows[0]?.find(Boolean) ?? ''))
  return rows.map((r, n) =>
    isOne && n
      ? r
      : r.length === 1
        ? r.map(title)
        : r.map((c, i) => (n > heads && isWords[i] ? c : plainly(c))),
  )
}

/**
 * The rows of a plan, with the names of its columns first (`hasNames`), however it is laid out: with a
 * title above, the names again each week, a column for each network or each post, or as on a wall.
 * `tab`: what the tab they are in is called. `tz`: where "Monday" alone over some posts is the next one.
 */
export function rowsIn(raw: string, tab: string, tz?: string) {
  const cut = (delimiter: string) =>
    parse<string[]>(raw, { delimiter, skipEmptyLines: 'greedy' }).data.map((r) =>
      // The mark that keeps "=1" a text in a file (`saveSheet`) is no part of the words.
      // One that a second one closes is a quotation: '@bun' is.
      r.map((c) => c.normalize('NFC').replace(/^'(?=[=+\-@])(?!.+'(\W|$))/s, '')),
    )
  // Copied cells have tabs between them. Commas only count in what is clearly a CSV: elsewhere
  // they belong to the text, and each line is a post.
  // A table as an AI writes it has its own sign for a new line.
  const isTable = UNDER_HEADS.test(raw)
  const json = rowsOfJson(raw)
  let rows =
    json ??
    (isTable
      ? tableIn(raw)
      : (!raw.includes('\t') && saidPosts(raw)) || cut(raw.includes('\t') ? '\t' : ''))
  const days = tz ? titlesOnNextDays(rows, tz) : { rows, soon: false }
  rows = days.rows
  const wall = fromWall(rows)
  rows = wall?.rows ?? turned(rows) ?? ofDays(rows) ?? ofTimes(rows) ?? rows
  // A title may stand above the heads.
  const top = rows
    .slice(0, 10)
    .findIndex(
      (r, i) =>
        r.filter((c) => c.trim()).length > 1 &&
        (textIn([r]) >= 0 || isPlan(r) || isMonth(rows.slice(i, i + 5))),
    )
  const title = (top > 0 && rows[top - 1]) || []
  const above = [title, wall?.above ?? rows.slice(0, Math.max(top, 0))]
  const over = rows.slice(0, Math.max(top, 0))
  if (top > 0) rows = rows.slice(top)
  // The day of the first posts, over their heads. The others have theirs between them.
  const first = over.at(-1)
  const isOnly = () => !rows[0].some((c) => DAY.test(named(c)))
  if (first && isDay(first) && (rows.slice(1).some(isDay) || isOnly())) rows.splice(1, 0, first)
  // Above each week some write the heads again, and "Week 2 | Sunday | Monday".
  const again = (r: string[]) => {
    const said = r.flatMap((c, i) => (c.trim() ? [c.trim() === rows[0][i]?.trim()] : []))
    const same = said.filter(Boolean).length
    return same * 2 > said.length && (same > 1 || rows[0].length === 1)
  }
  // In monday.com's file each group has its name above its heads, and the last line is about monday.com.
  const alone = (r: string[]) => r.findIndex((c) => c.trim()) === r.findLastIndex((c) => c.trim())
  const isGroup = (r: string[], i: number) =>
    top > 0 &&
    /^name$/i.test(rows[0][0].trim()) &&
    alone(title) &&
    alone(r) &&
    !monthIn(r.join(' ')) &&
    !tabOn(r.join('')) &&
    !!rows[i + 1] &&
    again(rows[i + 1])
  if (top >= 0)
    rows = rows.filter(
      (r, i) =>
        !i ||
        (!again(r) &&
          !isGroup(r, i) &&
          !/^powered by monday\.com$/i.test(r.join('').trim()) &&
          !r.every((c) => WEEK.test(c.trim()) || isDayName(c.trim()))),
    )
  if (top >= 0) rows = ofTasks(inSections(rows, over))
  const hasWords = top >= 0 && (textIn(rows) >= 0 || rows[0].some((c) => WHERE.test(named(c))))
  rows = hasWords ? stacked(rows, title) : byNetwork(rows)
  rows = inMonth(rows, [tab, ...above.map((x) => x.flat().join(' '))])
  const clue = (c: string) => whenIn(c) && !/^\s*\d+\/\d+\s*$/.test(c) // "1/2" may count a thread
  const hasFiles = json?.[0].some((c) => FILES.test(named(c)))
  if (
    !isTable &&
    !hasFiles &&
    !raw.includes('\t') &&
    textIn(rows) < 0 &&
    !rows.some((r) => r.some(clue))
  )
    rows = cut('\t')

  // "Tags" are often hashtags: they say so themselves.
  rows[0]?.forEach((c, i) => {
    const said = rows
      .slice(1)
      .flatMap((r) => r[i]?.trim() || [])
      .filter((x) => !NOTHING.test(x) && !leftIn([x]))
    if (/^(post )?tags?$/i.test(named(c)) && said.length && said.every((x) => x.startsWith('#')))
      rows[0][i] = 'Hashtags'
    // And in German it is the day.
    if (/^tag$/i.test(c.trim()) && said.length && said.every((x) => weekdayIn(x) || whenIn(x)?.d))
      rows[0][i] = 'Day'
  })
  return { rows, hasNames: top >= 0 || !!hasFiles, soon: days.soon }
}
