// The cells that say when a post goes out.
import { zoneName } from '../time'
import { plainDay, saidTime } from './times'

/** 2027-01-05, 5/1/2027, 5.1.27, or 1/5 with no year. */
const DATE =
  /^(?:(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})|(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d\d)|(\d{1,2})\/(\d{1,2}))(?![-/.\d])/

const TIME = /^(\d{1,2})(?::(\d{2}))?(?::\d{2}(?:\.\d+)?)?\s*([ap])?\.?(?:m\.?)?$/i

/** What a program writes behind a time, as in 2027-01-05T09:00:00Z: "UTC", "GMT+2" or "-05:00". */
const ZONE = /(?<!\s)\s*\(?(Z|UTC|GMT|(?=[+-]))([+-]\d\d?)?(?::?(\d\d))?\)?$/i

/** What people write behind a time: "10:00 AM EST". Most say so in summer too, so it is the place. */
const PLACES: Record<string, string> = {
  E: 'America/New_York',
  C: 'America/Chicago',
  M: 'America/Denver',
  P: 'America/Los_Angeles',
  CET: 'Europe/Paris',
  CEST: 'Europe/Paris',
  BST: 'Europe/London',
  IST: 'Asia/Kolkata',
  AEST: 'Australia/Sydney',
  AEDT: 'Australia/Sydney',
}

export const placeOf = (word: string) =>
  PLACES[word.toUpperCase().replace(/^([ECMP])[SD]?T$/, '$1')] ?? zoneName(word)

const AREA = /(?<!\s)\s*\(?(?<![A-Z])([ECMP][SD]?T|CES?T|BST|IST|AE[SD]T)\)?$/i

/** Without such a time, "9:00-10:00" is from one to the other. */
const BY_PROGRAM = /^\d{4}-\d\d-\d\d(?:T| \d\d:\d\d:\d\d)/

/**
 * A cell that is a date, a time or both, and nothing else. `zone`: minutes ahead of UTC, or `area`: where
 * that time is, if it says so. `clock`: in a column for times.
 */
export function whenIn(cell: string, clock = false) {
  // Of the days Notion writes as "January 5, 2027 → January 7, 2027", the first.
  const first = cell.replace(/→.*/, '').trim()
  const c = plainDay(first)
  const d = DATE.exec(c)
  const rest = c.slice(d?.[0].length ?? 0).replace(/^[T,\s]+/, '')
  if (!rest && !d) return null
  const own = timeIn(rest, BY_PROGRAM.test(c))
  const said = rest && !own && (d || clock) ? saidTime(rest, clock) : null
  const time = said ? timeIn(said, false) : own
  if (rest && !time) return null
  if (!d) return time?.t ? time : null
  const [, year, month, day, a = d[7], b = d[8], y = '0000'] = d
  return {
    ...time,
    d: { year: +(year ?? (y.length === 2 ? `20${y}` : y)), month, day, a, b },
  }
}

export type When = {
  t?: RegExpExecArray
  zone?: number
  area?: string
  d?: { year: number; month: string; day: string; a: string; b: string }
}

function timeIn(words: string, byProgram: boolean): When | null {
  let rest = words
  const area = AREA.exec(rest)?.[1]
  if (area) rest = rest.replace(AREA, '')
  const z = ZONE.exec(rest)
  const has = z && (z[1] || byProgram)
  if (has) rest = rest.slice(0, z.index)
  const zone = has ? +(z[2] ?? 0) * 60 + +`${z[2]?.[0] ?? '+'}${z[3] ?? 0}` : undefined
  // A day with its zone alone.
  if (!rest) return { zone, area }
  const t = TIME.exec(rest)
  // An id such as "65a".
  if (!t || +t[1] > 24) return null
  // A lone number is not a time ("9"); "9 AM" and "9:00" are.
  return t[2] || t[3] ? { t, zone, area } : null
}

/** Whether this browser writes the day of a date first. */
export function usualDayFirst() {
  const order = new Intl.DateTimeFormat().formatToParts(new Date()).map((p) => p.type)
  return order.indexOf('day') < order.indexOf('month')
}

/** Whether 01/02/2027 is a day first: as the other dates here show, else as `usual`. */
export function dayFirst(cells: string[], usual: boolean) {
  // With dots it always is.
  if (cells.some((c) => /^\s*\d+\.\d+\.\d/.test(c))) return true
  const dates = cells.map((c) => whenIn(c)?.d).filter((d) => d?.a)
  if (dates.some((d) => +d!.a > 12)) return true
  if (dates.some((d) => +d!.b > 12)) return false
  return usual
}
