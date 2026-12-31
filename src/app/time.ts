import { labelsIn, MAX_LABEL, sameLabel } from './labels'

// Building a formatter is slow, and the calendar and nextSlot call this many times: keep one per zone.
const formats = new Map<string, Intl.DateTimeFormat>()

/** Wall-clock parts of an instant in a time zone. */
export function zoned(d: Date, tz: string) {
  let f = formats.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      weekday: 'short',
    })
    formats.set(tz, f)
  }
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]))
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    time: `${p.hour}:${p.minute}`,
    weekday: p.weekday,
    hour: Number(p.hour),
    minute: Number(p.minute),
  }
}

/** Offset (ms) of a zone at an instant: local wall time minus UTC. */
function offsetAt(ms: number, tz: string): number {
  const z = zoned(new Date(ms), tz)
  const asUtc = Date.parse(`${z.date}T${z.time}:00Z`)
  return asUtc - Math.floor(ms / 60_000) * 60_000
}

/** An instant on the clock of a zone: "2026-12-01T09:00:00.000+07:00". */
export function isoIn(d: Date, tz: string) {
  const offset = offsetAt(+d, tz)
  if (!offset) return d.toISOString()
  const [hours, minutes] = new Date(Math.abs(offset)).toISOString().slice(11, 16).split(':')
  const local = new Date(+d + offset).toISOString().slice(0, -1)
  return `${local}${offset < 0 ? '-' : '+'}${hours}:${minutes}`
}

/**
 * Instant for a wall-clock date ("2026-11-26") and time ("09:30") in a zone.
 * A time skipped by a clock change (02:30 when clocks jump 02:00 -> 03:00) moves forward by the gap;
 * a time that happens twice (clocks going back) is the first one.
 */
export function fromZoned(date: string, time: string, tz: string): Date {
  // An emptied date or time field. (With both empty, "T:00Z" is the year 2000 to Date.)
  const guess = date && time ? Date.parse(`${date}T${time}:00Z`) : NaN
  if (isNaN(guess)) return new Date(NaN)
  const key = `${guess} ${tz}`
  const known = moments.get(key)
  if (known !== undefined) return new Date(known)
  const before = guess - offsetAt(guess - 86400_000, tz)
  const after = guess - offsetAt(guess + 86400_000, tz)
  const ok = [before, after].filter((ms) => {
    const z = zoned(new Date(ms), tz)
    return z.date === date && z.time === time
  })
  const at = ok.length ? Math.min(...ok) : before
  if (moments.size >= 5000) moments.clear()
  moments.set(key, at)
  return new Date(at)
}
/** The answers of fromZoned: looking for free posting times asks for the same ones over and over. */
const moments = new Map<string, number>()

export function addDays(date: string, n: number): string {
  return new Date(Date.parse(date + 'T00:00:00Z') + n * 86400_000).toISOString().slice(0, 10)
}

export const isTime = (s: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s)

/** The days of the week as posting times number them: Monday is 1. */
export const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const
const EVERY_DAY = '1234567'
/**
 * A posting time: "09:00" on every day, or "09:00 67" on some of them (Saturday and Sunday). One for
 * posts with a label ends in it: "09:00 67 #Tips".
 */
const SLOT = /^(.{5})(?: ([1-7]{1,7}))?(?: #(.+))?$/
export function isSlot(s: string) {
  const [, time = '', , label = ''] = SLOT.exec(s) ?? []
  return isTime(time) && label.length <= MAX_LABEL && sameLabel(labelsIn(label)[0] ?? '', label)
}
export const slotTime = (s: string) => s.slice(0, 5)
export const slotDays = (s: string) => SLOT.exec(s)?.[2] ?? EVERY_DAY
/** The label of the posts it is for. None: any other post. */
export const slotLabel = (s: string) => SLOT.exec(s)?.[3] ?? ''
export const slotOn = (s: string, date: string) =>
  slotDays(s).includes(String(new Date(`${date}T00:00:00Z`).getUTCDay() || 7))
export function slotOf(time: string, days: string, label = '') {
  const all = [...new Set(days)].toSorted().join('')
  return [time, all !== EVERY_DAY && all, label && `#${label}`].filter(Boolean).join(' ')
}
/** Posting times with one taken off, then others put in: the same time on more days is one. */
export function changeSlots(
  now: string[],
  { add = [], remove }: { add?: string[]; remove?: string },
) {
  const key = (s: string) => slotOf(slotTime(s), EVERY_DAY, slotLabel(s)).toLowerCase()
  const all = new Map<string, string>()
  for (const s of [...now.filter((s) => !remove || key(s) !== key(remove)), ...add]) {
    const had = all.get(key(s)) ?? s
    all.set(key(s), slotOf(slotTime(s), slotDays(had) + slotDays(s), slotLabel(had)))
  }
  return [...all.values()].toSorted()
}
/** A channel's posting times. One with none for any post has the default time for those. */
export const withDefault = (times: string[], defaultTime: string) =>
  times.some((s) => !slotLabel(s)) ? times : [...times, defaultTime]
/** The days of a posting time in words: "Mon–Fri", "Mon, Wed", or nothing for every day. */
export function daysText(slot: string) {
  if (slotDays(slot) === EVERY_DAY) return ''
  const rows: string[] = []
  for (const d of slotDays(slot))
    if (+d === +(rows.at(-1)?.at(-1) ?? 9) + 1) rows[rows.length - 1] += d
    else rows.push(d)
  const name = (d: string) => WEEKDAYS[+d - 1]
  return rows
    .flatMap((r) => (r.length > 2 ? `${name(r[0])}–${name(r.at(-1)!)}` : Array.from(r, name)))
    .join(', ')
}

/** "09:00", or "09:00 (Sat, Sun) for Tips". */
export const slotText = (slot: string) =>
  slotTime(slot) +
  (daysText(slot) && ` (${daysText(slot)})`) +
  (slotLabel(slot) && ` for ${slotLabel(slot)}`)

const DATE = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' })
/** "Jan 5", or "Jan 5 to Jan 7". */
export const dateText = (first: string, last = first) =>
  [...new Set([first, last])].map((d) => DATE.format(new Date(d))).join(' to ')

/** A real calendar date like 2026-11-26 (not 2026-02-30). */
export const isDate = (s: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  new Date(Date.parse(`${s}T00:00:00Z`) || 0).toISOString().startsWith(s)

/** A time zone as it is named (`america/new_york` → `America/New_York`), or null if unknown. */
export function zoneName(tz: string): string | null {
  try {
    const z = new Intl.DateTimeFormat('en', { timeZone: tz }).resolvedOptions().timeZone
    // An offset ("+05:30") is not a place: older browsers cannot show it.
    return /^[+-]/.test(z) ? null : z
  } catch {
    return null
  }
}

/** "queue": back into the queue, for the next free posting time, a week later at the soonest. */
export const REPEATS = ['day', 'week', '2 weeks', 'month', 'queue'] as const
export type Repeat = (typeof REPEATS)[number]
export const repeatText = (r: Repeat) => (r === 'queue' ? 'Back into the queue' : `Every ${r}`)
/** Why Analytics cannot show these days, or null. */
export function wrongDates(from: string, to: string, today: string): string | null {
  if (!isDate(from) || !isDate(to)) return 'Give both days, like 2026-11-30.'
  if (from > to) return 'The first day comes after the last.'
  if (to > today) return 'The last day is still to come.'
  return addDays(from, 366) <= to ? 'Pick a year at most.' : null
}

const DAYS = { 'day': 1, 'week': 7, '2 weeks': 14 }

/**
 * When a post that went out at `at` goes out again: at the same time of day, the first time after
 * `after`. Every month is on the same day: a month without a 31st is left out. When one goes back into
 * the queue is known only once it is out. Null too past its last day, `until`, as it is `here`.
 */
export function nextRepeat(
  at: Date,
  repeat: Repeat,
  tz: string,
  after: Date,
  until?: string | null,
  here = tz,
): Date | null {
  if (repeat === 'queue') return null
  const { date, time } = zoned(at, tz)
  const [year, month] = date.split('-').map(Number)
  for (let n = 1; n < 10_000; n++) {
    const day =
      repeat === 'month'
        ? new Date(Date.UTC(year, month - 1 + n)).toISOString().slice(0, 8) + date.slice(8)
        : addDays(date, n * DAYS[repeat])
    const next = isDate(day) && fromZoned(day, time, tz)
    if (next && next > after) return until && zoned(next, here).date > until ? null : next
  }
  return null
}

/** The days a week starts at, somewhere in the world. */
export const WEEK_STARTS = ['Monday', 'Sunday', 'Saturday'] as const
export type WeekStart = (typeof WEEK_STARTS)[number]
