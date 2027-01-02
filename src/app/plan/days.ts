import { addDays, fromZoned, isDate, zoned } from '../time'
import { CLOCK, hasRole, isText, named, saidIn, THE_DAY } from './columns'
import { DAY, isDay, withCell } from './layouts'
import type { Columns } from './read'
import { dayAlone, dayOfWeek, isDayName, monthIn } from './times'
import { dayFirst, placeOf, type When, whenIn } from './when'
import { inEnglish } from './words'

const OTHER_DAY = /\b(due|deadline|created|edited|shoot|review)\b/i

/** When someone worked on a row, as Asana, ClickUp, Trello, Notion and Airtable tell: never its day. */
const WORKED_ON =
  /^(date (created|updated|done|closed)|(created|completed|modified|updated|edited)\b|last (activity|edited|modified|updated))/i

const two = (n: string | number) => String(n).padStart(2, '0')

/** A day with its month and day as `md`. Without a year it is this year's, or next year's when that passed over a month ago. */
function dateOf(d: { year: number }, md: string, now = new Date().toISOString().slice(0, 10)) {
  const year = +now.slice(0, 4)
  // (In January, "12/28" is last week.)
  const near = [year - 1, year].find((y) => y + md >= addDays(now, -31)) ?? year + 1
  return `${d.year || near}${md}`
}

/**
 * "Monday", "Mon, 9:00 AM" or "Day 1 (Monday)": the day, what is behind it and what stands before. Also
 * "Monday: Motivation", without what it is about.
 */
export function weekdayIn(c = '') {
  if (c.length > 60) return null
  const before = /^\s*(?:(?:day|week|ngày|tuần) \d+\W+)?/iu.exec(c)![0]
  const said = c.slice(before.length).trim().replace(/\)$/, '')
  for (const { 0: between, index } of said.matchAll(/$|[\s,@–(:-]+(?:(?:at|um|lúc) )?/g)) {
    const name = said.slice(0, index)
    const rest = said.slice(index + between.length)
    const on = isDayName(name) ? dayOfWeek(name) : undefined
    if (on === undefined) continue
    if (!rest || whenIn(rest, true)?.t) return { before, on, rest }
    // But "Mon–Fri" is more than one day.
    if (/[–(:-]/.test(between) && !isDayName(rest.split(/[^\p{L}]/u)[0]) && !whenIn(rest)?.d)
      return { before, on, rest: '' }
  }
  return null
}

type Week = { from?: string; name: string }
/**
 * Gives the next Monday, the Tuesday after it, and so on, or that of the `week`. The same twice is one day,
 * unless the week is another.
 */
function nextDays(tz: string) {
  let day = zoned(new Date(), tz).date
  let last = ''
  return (
    { before, on, rest }: NonNullable<ReturnType<typeof weekdayIn>>,
    week: Week = { name: '' },
  ) => {
    const own = `${week.name}|${before}|${on}`
    if (own !== last) {
      day = week.from ?? addDays(day, 1)
      while (new Date(day).getUTCDay() !== on) day = addDays(day, 1)
    }
    last = own
    return `${day} ${rest}`.trim()
  }
}

const TO = '(?:[–—-]|to|al|au|bis|a|đến|tot|до|по)'
/** The year a week begins in, when the one it ends in is written. */
const yearOf = (month: string, to = month, year = '') => (year ? +year - +(+month > +to) : 0)
/** "11/01 – 17/01": a week is one only when read one way. */
const RANGE = new RegExp(
  `(\\d{1,2})([/.])(\\d{1,2})\\.?(?:[/.]?(20\\d\\d))?\\s*${TO}\\s*(\\d{1,2})[/.](\\d{1,2})(?!\\d)(?:[/.]+(20\\d\\d))?`,
  'u',
)
function rangeIn(words: string) {
  const [, a, , b, own, c, d, last] = RANGE.exec(words) ?? []
  if (!a) return
  const days = (m1: string, d1: string, m2: string, d2: string) =>
    (Date.UTC(2027, +m2 - 1, +d2) - Date.UTC(2027, +m1 - 1, +d1)) / 86_400_000
  const isWeek = (n: number) => [n, n + 365].some((x) => x > 2 && x < 8)
  const from = isWeek(days(b, a, d, c))
    ? { month: b, day: a, to: d }
    : isWeek(days(a, b, c, d))
      ? { month: a, day: b, to: c }
      : undefined
  return from && { ...from, year: own ? +own : yearOf(from.month, from.to, last) }
}

const DAYS = new RegExp(`(\\d{1,2})\\.?\\s*${TO}\\s*\\d{1,2}(?=\\.? (?:de |di )?\\p{L})`, 'u')

const WEEKS =
  '(?:week|wk|kw|tuần|semana|kalenderwoche|woche|semaine|settimana|minggu|неделя|тиждень)(?!\\p{L})'
const NUMBERED = new RegExp(`^${WEEKS} ?#?\\d{1,2}(?!\\d)`, 'iu')
const IN_WEEK = new RegExp(`^${WEEKS}`, 'iu')
/** "## Week of January 18" or "**Week 2**" over the posts of a week, without its signs. Else undefined. */
export function weekOver(line: string) {
  if (line.length > 100) return
  const said = line.replace(/[*_#:]+$|[*_#]|\p{Extended_Pictographic}|\uFE0F/gu, '').trim()
  if (!IN_WEEK.test(said)) return
  return NUMBERED.test(said) || weekIn(said)?.from ? said : undefined
}

/** A week as a title says it: the day it begins with, or its name. Null for one that says something else of time. */
export function weekIn(title: string): Week | null {
  const said = title.replace(/[()]/g, ' ').trim()
  const [name = ''] = NUMBERED.exec(said) ?? []
  const rest = said
    .slice(name.length)
    // "11–17 January", "del 11 al 17 de enero"
    .replace(DAYS, '$1')
    .replace(/(\d)\s*[–—]\s*[\p{L}\d].*$/u, '$1')
    .replace(/(\p{L} \d{1,2})\s*-\s*\d{1,2}(?!\d)/u, '$1')
  const words = rest.split(/\s+/).slice(0, 12)
  const d =
    rangeIn(said) ??
    words
      .flatMap((_, i) =>
        [4, 3, 2, 1].map(
          (n) =>
            whenIn(
              words
                .slice(i, i + n)
                .join(' ')
                .replace(/[,:]$/, ''),
            )?.d,
        ),
      )
      .find(Boolean)
  const end = whenIn(said.split(new RegExp(`\\s*${TO}\\s+`, 'u')).at(-1)!)?.d
  const year = d?.year || yearOf(d?.month ?? '', end?.month, /(?<!\d)20\d\d(?!\d)/.exec(said)?.[0])
  const from = d?.day && dateOf({ year }, `-${two(d.month)}-${two(d.day)}`)
  // There is no February 31.
  if (from && isDate(from)) return { from, name: title }
  return d || /\d/.test(rest) || monthIn(rest) ? null : { from: undefined, name }
}

/**
 * "Monday" alone over the posts of a day, or days across the top, as the next ones, and the days of a
 * week as `weekIn` tells. `soon`: whether nothing else says which Monday is meant.
 */
export function titlesOnNextDays(rows: string[][], tz: string) {
  const filled = (r: string[]) => r.filter((c) => c.trim())
  const heads = rows.findIndex((r) => filled(r).length > 1)
  const isTitle = (r: string[], i: number) => i < heads || r.length === 1
  const titles = rows.map((r, i) => {
    const words = isTitle(r, i) ? filled(r).join(' ') : ''
    return words && !weekdayIn(words) ? { week: weekIn(words) } : null
  })
  const soon =
    heads >= 0 &&
    titles.every((t) => !t || t.week) &&
    !rows.some((r) => r.some((c) => whenIn(c)?.d) || r.filter(dayAlone).length > 2)
  if (!soon) return { rows, soon }
  const isWords = rows[heads].map((c) => isText(named(c)))
  const next = nextDays(tz)
  let week: Week = { name: '' }
  const onDay = (c: string) => {
    const on = weekdayIn(c)
    return on ? next(on, week) : c
  }
  const all = rows.map((r, i) => {
    if (titles[i]?.week?.name) week = titles[i].week
    const said = filled(r)
    const isAlone = said.length === 1 && (r.length === 1 || isDayName(said[0].trim()))
    const isTop =
      i < heads + 5 && said.filter(weekdayIn).length > 1 && said.slice(1).every(weekdayIn)
    if (isAlone || isTop) return r.map(onDay)
    // Its day stands first, or it is nothing else. "Monday: fresh bread!" is the text of a post.
    const first = r.findIndex((c) => c.trim())
    const isDayAt = (c: string, x: number) => !isWords[x] && (x === first || isDayName(c.trim()))
    return week.name && !isTitle(r, i) ? r.map((c, x) => (isDayAt(c, x) ? onDay(c) : c)) : r
  })
  return { rows: all, soon }
}

/**
 * A plan that says only "Monday", "Tuesday" and so on, as assistants write one: for the next Monday, the
 * Tuesday after it, and a Monday below them a week later.
 */
export function onNextDays(rows: string[][], { titles, col }: Columns, tz: string) {
  const at = (titles ?? []).findIndex(
    (t, i) => i !== col && DAY.test(t) && !OTHER_DAY.test(t) && rows.some((r) => weekdayIn(r[i])),
  )
  if (at < 0 || rows.some((r) => r.some((c, i) => i !== col && whenIn(c)?.d))) return rows
  const inWeek = titles!.findIndex((t) => /^week\b/i.test(t))
  const next = nextDays(tz)
  let day = ''
  let last = ''
  let week: Week | null = { name: '' }
  return rows.map((r) => {
    const said = r[inWeek]?.trim()
    // A new week begins without a day.
    if (said && said !== last) day = ''
    last = said || last
    if (said) week = weekIn(said.replace(/^(?=\d{1,2}$)/, 'Week '))
    const on = weekdayIn(r[at])
    // A week that nobody can tell has no Monday either.
    if (on && !week) day = ''
    else if (on && week) {
      const when = next(on, week)
      day = when.split(' ')[0]
      return withCell(r, at, when)
    }
    // A cell that is empty is of the day above it, unless nobody can tell that one.
    if (!on && r[at]?.trim()) day = ''
    return day && !r[at]?.trim() ? withCell(r, at, day) : r
  })
}

/** Whether 05/02 is a day first, as the days of the week beside such dates tell: "Fri 05/02/2027". Undefined: they do not. */
function dayFirstBy(rows: string[][], now: string) {
  const fits = [0, 0]
  for (const r of rows) {
    const at = r.findIndex((c) => whenIn(c)?.d?.a)
    const d = at < 0 ? undefined : whenIn(r[at])!.d!
    const names = [/^thứ \p{L}+|^thứ \d|^chủ nhật/iu.exec(r[at] ?? '')?.[0] ?? '']
    names.push(...(r[at] ?? '').split(/[\s,()]+/), ...r.map((c) => c.trim()))
    const name = d && names.find((c) => isDayName(c) && dayOfWeek(c) !== undefined)
    if (!d || !name) continue
    for (const [i, [day, month]] of [
      [d.a, d.b],
      [d.b, d.a],
    ].entries()) {
      const date = dateOf(d, `-${two(month)}-${two(day)}`, now)
      if (isDate(date) && new Date(date).getUTCDay() === dayOfWeek(name)) fits[i]++
    }
  }
  return fits[0] === fits[1] ? undefined : fits[0] > fits[1]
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
  const now = zoned(new Date(), tz).date
  // Only in English does the month come first, and in Japan, China and Korea.
  const foreign = names?.filter(inEnglish) ?? []
  const isEast = foreign.some((n) =>
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(n),
  )
  const here = foreign.length ? !isEast : usual
  const day1 = order ? /d/i.test(order) : dayFirst(others.flat(), dayFirstBy(others, now) ?? here)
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
      const date = dateOf(d, md, now)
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
