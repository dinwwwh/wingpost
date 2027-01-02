import { addDays, fromZoned, isDate, zoned } from '../time'
import { CLOCK, hasRole, saidIn, THE_DAY } from './columns'
import { DAY, isDay } from './layouts'
import type { Columns } from './read'
import { dayOfWeek, isDayName } from './times'
import { dayFirst, placeOf, type When, whenIn } from './when'
import { inEnglish } from './words'

const OTHER_DAY = /\b(due|deadline|created|edited|shoot|review)\b/i

/** When someone worked on a row, as Asana, ClickUp, Trello, Notion and Airtable tell: never its day. */
const WORKED_ON =
  /^(date (created|updated|done|closed)|(created|completed|modified|updated|edited)\b|last (activity|edited|modified|updated))/i

const two = (n: string | number) => String(n).padStart(2, '0')

/**
 * A plan that says only "Monday", "Tuesday" and so on, as assistants write one: for the next Monday, the
 * Tuesday after it, and a Monday below them a week later.
 */
export function onNextDays(rows: string[][], { titles, col }: Columns, tz: string) {
  // "Monday", "Mon, 9:00 AM" or "Day 1 (Monday)": the day, what is behind it and what stands before.
  const split = (c = '') => {
    if (c.length > 60) return null
    const before = /^\s*(?:(?:day|week|ngày|tuần) \d+\W+)?/iu.exec(c)![0]
    const said = c.slice(before.length).trim().replace(/\)$/, '')
    for (const { 0: between, index } of said.matchAll(/$|[\s,@–(-]+/g)) {
      const name = said.slice(0, index)
      const rest = said.slice(index + between.length)
      const on = isDayName(name) ? dayOfWeek(name) : undefined
      if (on !== undefined && (!rest || whenIn(rest)?.t)) return { before, on, rest }
    }
    return null
  }
  const isOnDay = (r: string[], i: number) => !!split(r[i])
  const at = (titles ?? []).findIndex(
    (t, i) => i !== col && DAY.test(t) && !OTHER_DAY.test(t) && rows.some((r) => isOnDay(r, i)),
  )
  if (at < 0 || rows.some((r) => r.some((c, i) => i !== col && whenIn(c)?.d))) return rows
  const week = titles!.findIndex((t) => /^week\b/i.test(t))
  let day = zoned(new Date(), tz).date
  let last = ''
  let inWeek = ''
  return rows.map((r) => {
    inWeek = r[week]?.trim() || inWeek
    // A cell that is empty is of the day above it.
    const said = split(r[at])
    if (!said && r[at]?.trim()) return r
    const { before, on, rest } = said ?? { before: '', on: undefined, rest: '' }
    const own = `${inWeek}|${before}|${on}`
    if (said && own !== last) {
      do day = addDays(day, 1)
      while (new Date(day).getUTCDay() !== on)
      last = own
    }
    return last ? r.with(at, `${day} ${rest}`.trim()) : r
  })
}

/** When each of these `rows` goes out, and where. `isUsed`: whether a column tells when. */
export function whensOf(rows: string[][], cols: Columns, tz: string, usual: boolean) {
  const { names, titles, col, where, tags, place } = cols
  // Beside the day it is due, work on it starts on the other.
  const hasDue = titles?.some((t) => /^due\b/i.test(t))
  const isWork = (i: number) => {
    const t = titles?.[i] ?? ''
    return WORKED_ON.test(t) || (!!hasDue && /^start (date|time)/i.test(t))
  }
  const clocks = (titles ?? []).flatMap((t, i) => (CLOCK.test(t) ? [i] : []))
  // "Time of day" says it less exactly than "Time" beside it.
  clocks.sort((a, b) => +/of day/i.test(titles![a]) - +/of day/i.test(titles![b]))
  const isClock = (i: number) => clocks.includes(i)
  const days = (titles ?? []).flatMap((name, i) =>
    DAY.test(name) &&
    !OTHER_DAY.test(name) &&
    !isWork(i) &&
    !hasRole(name) &&
    (rows.every((r) => !r[i]?.trim()) || rows.some((r) => whenIn(r[i] ?? '')))
      ? [i]
      : [],
  )
  const dated = (titles ?? []).flatMap((t, i) =>
    days.includes(i) ||
    (THE_DAY.test(t) && !isWork(i)) ||
    // Also "Due date", where no other has the day.
    (!days.length && !isWork(i) && !hasRole(t) && rows.some((r) => whenIn(r[i] ?? '')?.d))
      ? [i]
      : [],
  )
  const others = rows.map((r) =>
    r.map((c, i) =>
      i === col ||
      tags.includes(i) ||
      isWork(i) ||
      (days.length && OTHER_DAY.test(titles![i] ?? ''))
        ? ''
        : c,
    ),
  )
  // "Date (MM/DD/YYYY)"
  const order = /\((m|d)\w*\s*[-/.]\s*[md]/i.exec(names?.join(' ') ?? '')?.[1]
  // Only in English does the month come first.
  const abroad = !!names?.some(inEnglish)
  const day1 = order ? /d/i.test(order) : dayFirst(others.flat(), usual || abroad)
  const now = zoned(new Date(), tz).date
  // Cells that are one cell in the sheet, as a day over its posts, come filled in the first row only.
  const byDay =
    rows.some(isDay) && !rows.some((r, n) => r[col]?.trim() && others[n].some((c) => whenIn(c)?.d))
  let day: When['d']
  let dayCell = ''
  let noDay = false
  let on = ''
  const whens = rows.map((row, n) => {
    const r = saidIn(row)
    const found = others[n].map((c, i) => whenIn(c, isClock(i)))
    const timed = (w: When | null) => !!w?.t
    const { t, zone, area } = clocks.map((i) => found[i]).find(timed) ?? found.find(timed) ?? {}
    const own = found.findIndex((w) => w?.d)
    // "TBD" for a time, or for its day.
    const isLost = (i: number) => !!r[i]?.trim() && !found[i] && !isDayName(r[i].trim())
    const badDay = own < 0 ? dated.find(isLost) : undefined
    if (own >= 0 || badDay !== undefined) {
      // The rows below a day that nobody can tell have none either.
      noDay = own < 0
      day = found[own]?.d
      dayCell = r[noDay ? badDay! : own].trim()
    }
    const inherits = !!t || byDay
    const badTime = clocks.slice(0, 1).find(isLost)
    const lost =
      badTime === undefined
        ? noDay && (inherits || badDay !== undefined)
          ? dayCell
          : undefined
        : r[badTime].trim()
    const d = inherits || own >= 0 ? day : undefined
    on = isDay(r) ? '' : r[where]?.trim() || (byDay ? on : '')
    let scheduledAt: Date | null = null
    let at = ''
    let unread = lost
    if (d && lost === undefined) {
      const md = d.day
        ? `-${two(d.month)}-${two(d.day)}`
        : day1
          ? `-${two(d.b)}-${two(d.a)}`
          : `-${two(d.a)}-${two(d.b)}`
      // Without a year it is this year's, or next year's when that passed over a month ago.
      const year = +now.slice(0, 4)
      // (In January, "12/28" is last week.)
      const near = [year - 1, year].find((y) => y + md >= addDays(now, -31)) ?? year + 1
      const date = `${d.year || near}${md}`
      // A day with no time: 9 in the morning.
      // "14:00 PM" is 14:00.
      const h = t ? (t[3] && +t[1] <= 12 ? (+t[1] % 12) + (/p/i.test(t[3]) ? 12 : 0) : +t[1]) : 9
      // Of a place nobody knows, a wrong time would be worse than none.
      const its = area ?? r[place]?.trim()
      const here = zone === undefined ? (its ? placeOf(its) : tz) : 'UTC'
      const time = `${two(h)}:${t?.[2] ?? '00'}`
      const ms = here ? +fromZoned(date, time, here) - (zone ?? 0) * 60_000 : NaN
      if (isDate(date) && !Number.isNaN(ms)) {
        scheduledAt = new Date(ms)
        at = `${d.year || ''}${md} ${time} ${here} ${zone ?? ''}`
      } else unread = isDate(date) ? its : dayCell
    }
    return { scheduledAt, at, unread, on }
  })
  const isUsed = (i: number) =>
    (isClock(i) || days.includes(i)) && rows.some((r) => whenIn(r[i] ?? '', isClock(i)))
  return { whens, isUsed }
}
