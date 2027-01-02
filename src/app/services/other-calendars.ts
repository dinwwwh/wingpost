import type ICAL from 'ical.js'
import { z } from 'zod'

import type { Actor } from '../../core/auth/provider'
import { newId } from '../../core/auth/tokens'
import { errMsg, httpUrl, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublic, PrivateAddress } from '../../core/public-fetch'
import { clean, shown } from '../../core/words'
import { inCalendar } from '../plan/links'
import { cut } from '../platforms/count'
import { addDays, fromZoned, isDate, zoned } from '../time'
import { list as notes } from './day-notes'
import { tz } from './settings'

// Other calendars, shown on the days of this one: public holidays, a shop's events, one's own
// (iCalendar, RFC 5545). An address often is the key to a private calendar: it is a secret.

const DAY = 86400_000
const KEY = 'otherCalendars'
const MAX = 10
const MAX_BYTES = 10_000_000
/** Of one calendar, over 14 months: a dozen a day. */
const MAX_EVENTS = 5000
/** Times one event may come again: fifty years of every day. */
const MAX_AGAIN = 20_000

/** On whole days (both dates included), or from one moment to another. */
type Event = {
  title: string
  /** What tells this time of this event from all others, also when it is moved. None: read before. */
  id?: string
  place?: string
  about?: string
  link?: string
} & ({ first: string; last: string } | { from: number; to: number })
type Calendar = {
  id: string
  name: string
  /** Whose server it is on. The address itself is not shown again. */
  host: string
  /** It was on one's own network when it was added: only then may its address lead there. */
  home?: true
  events: Event[]
  error: string | null
}
const all = (inst: Instance) => inst.settings.get<Calendar[]>(KEY, [])
const urlOf = (id: string) => `calendar.${id}`

export const list = (inst: Instance) =>
  all(inst).map(({ events, ...c }) => ({ ...c, events: events.length }))

export const has = (inst: Instance, id: string) => all(inst).some((c) => c.id === id)

export const addInput = z.object({
  url: z
    .string()
    .overwrite(shown)
    .max(2000)
    .transform((u) => inCalendar(u) ?? u)
    .refine((u) => /^https?:$/.test(URL.parse(u)?.protocol ?? ''), {
      error: 'Enter the whole address, starting with https:// or webcal://.',
    }),
})

export async function add(inst: Instance, actor: Actor, { url }: z.infer<typeof addInput>) {
  const no = (e: unknown) => {
    throw new UserError(errMsg(e))
  }
  let home: true | undefined
  const read = await load(inst, url)
    .catch((e) => {
      // Only a Full session gives an address, and a calendar is often on a server at home.
      if (!(e instanceof PrivateAddress)) throw e
      home = true
      return load(inst, url, home)
    })
    .catch(no)
  const now = all(inst)
  if (now.some((c) => inst.secrets.get(urlOf(c.id)) === url))
    throw new UserError(`${read.name} is in the list already.`, 'CONFLICT')
  if (now.length >= MAX) throw new UserError(`You can add ${MAX} at most.`)
  const id = newId()
  inst.secrets.set(urlOf(id), url)
  inst.settings.set(KEY, [...now, { ...read, id, host: new URL(url).host, home, error: null }])
  inst.audit.add(actor, 'settings.calendar', `Added the calendar “${read.name}”`)
  return { name: read.name }
}

export function remove(inst: Instance, actor: Actor, id: string) {
  const c = all(inst).find((x) => x.id === id)
  if (!c) return { ok: true }
  inst.settings.set(
    KEY,
    all(inst).filter((x) => x.id !== id),
  )
  inst.secrets.delete(urlOf(id))
  inst.audit.add(actor, 'settings.calendar', `Removed the calendar “${c.name}”`)
  return { ok: true }
}

/** Reads them all again, or one. One that cannot be read keeps what it had. */
export async function refresh(inst: Instance, only?: string) {
  for (const { id, home } of all(inst)) {
    if (only && id !== only) continue
    const url = inst.secrets.get<string>(urlOf(id))
    if (!url) continue
    const now: Partial<Calendar> = await load(inst, url, home).then(
      (read) => ({ ...read, error: null }),
      (e) => ({ error: errMsg(e) }),
    )
    // It may have been removed meanwhile.
    inst.settings.set(
      KEY,
      all(inst).map((c) => (c.id === id ? { ...c, ...now } : c)),
    )
  }
}

/** The events of one that are not over, the next first, each with when it begins. */
export function toCome(inst: Instance, id: string) {
  const c = all(inst).find((x) => x.id === id)
  if (!c) return null
  const zone = tz(inst)
  const events = c.events
    .map((e) => ({
      ...e,
      date: 'from' in e ? zoned(new Date(e.from), zone).date : e.first,
      begins: 'from' in e ? new Date(e.from) : fromZoned(e.first, '00:00', zone),
      whole: !('from' in e),
    }))
    .filter((e) => e.date >= zoned(inst.now(), zone).date)
  return { name: c.name, events }
}

export const daysInput = z
  .object({ from: z.string(), to: z.string() })
  .refine(({ from, to }) => isDate(from) && isDate(to), 'Give both days, like 2026-11-30.')

/** What they and one's own notes have from one date to another, both included: for each day, whole days first. */
export function days(inst: Instance, { from, to }: { from: string; to: string }) {
  const zone = tz(inst)
  // Reading a clock takes longest: only near those days.
  const [start, end] = [Date.parse(from) - DAY, Date.parse(to) + 2 * DAY]
  const found = [...notes(inst), ...all(inst).flatMap((c) => c.events)]
    .filter((e) => !('from' in e) || (e.to > start && e.from < end))
    .flatMap((e) => {
      const at = 'from' in e ? zoned(new Date(e.from), zone) : null
      const first = 'from' in e ? at!.date : e.first
      // One that ends at midnight is not on the next day.
      const last = 'from' in e ? zoned(new Date(Math.max(e.from, e.to - 1)), zone).date : e.last
      const out: { date: string; time: string | null; title: string }[] = []
      for (let d = first < from ? from : first; d <= last && d <= to; d = addDays(d, 1))
        out.push({ date: d, time: d === first ? (at?.time ?? null) : null, title: e.title })
      return out
    })
  // New Year is in the calendars of two countries: said once.
  const once = new Map(found.map((d) => [`${d.date} ${d.time ?? ''} ${d.title}`, d]))
  return [...once].toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([, d]) => d)
}

/** What to keep of an event besides. `again`: it is one time of several. */
type More<T> = (event: ICAL.Component, again: boolean) => T

export async function load<T>(inst: Instance, url: string, home?: true, more?: More<T>) {
  const file = await fetchPublic(inst, url, MAX_BYTES, false, {
    home: home ? new URL(url).origin : undefined,
  }).catch((e) => {
    if (!url.startsWith('https://calendar.google.com/')) throw e
    throw new Error(
      'Google does not give this calendar. In its settings in Google Calendar, copy the “Secret address in iCal format”, and paste that.',
      { cause: e },
    )
  })
  const text = await file.text()
  const ICAL = (await import('ical.js')).default
  let calendars: ICAL.Component[]
  try {
    if (!/^\s*BEGIN:VCALENDAR/i.test(text)) throw new Error()
    // One line that makes no sense would cost the whole calendar.
    const lines = text.trim().match(/^([\w-]+[:;]|[ \t]).*$/gm)!
    const read = ICAL.parse(
      withoutPast(
        lines,
        new Date(+inst.now() - 40 * DAY).toISOString().slice(0, 10).replaceAll('-', ''),
      ).join('\r\n'),
    )
    // A file can hold several.
    calendars = (Array.isArray(read[0]) ? read : [read]).map((c: any[]) => new ICAL.Component(c))
  } catch {
    throw new Error(
      'There is no calendar at this address. Use the one your calendar app gives for other apps, often ending in .ics.',
    )
  }
  const named = calendars[0].getFirstPropertyValue('x-wr-calname')
  return {
    name: cut(clean(String(named ?? '')), 60) || new URL(url).host,
    events: withoutPrefix(await eventsOf(inst, ICAL, calendars, more)),
  }
}

/** Far more than anyone says of an event: one of megabytes would hold everything else up. */
export const MAX_SAID = 100_000

/** What is over for good is left out first, as years of it take much memory, and the rest of what is too long. */
function withoutPast(lines: string[], since: string) {
  const kept: string[] = []
  let [begun, said] = [0, 0]
  for (const line of lines) {
    // A long one goes on in the next lines, each after a space.
    said = /^[ \t]/.test(line) ? said + line.length : 0
    if (said > MAX_SAID) continue
    if (/^BEGIN:VEVENT/i.test(line)) begun = kept.length
    kept.push(line.slice(0, MAX_SAID))
    if (!/^END:VEVENT/i.test(line)) continue
    const its = kept.slice(begun)
    const days = its.map((l) => /^DT(?:START|END)\b.*:(\d{8})/i.exec(l)?.[1] ?? '')
    const isOnce = !its.some((l) => /^(?:RRULE|RDATE|RECURRENCE-ID|DURATION)\b/i.test(l))
    if (isOnce && days.some(Boolean) && days.every((d) => d < since)) kept.length = begun
  }
  return kept
}

/** The events from a month ago to a year ahead. */
async function eventsOf<T>(
  inst: Instance,
  { Event: One }: typeof ICAL,
  calendars: ICAL.Component[],
  more?: More<T>,
) {
  const now = +inst.now()
  const [start, end] = [now - 32 * DAY, now + 400 * DAY]
  const zone = tz(inst)
  const out: (Event & T)[] = []
  const add = (e: ICAL.Event, from: ICAL.Time, to: ICAL.Time, again?: ICAL.Time) => {
    if (e.component.getFirstPropertyValue('status') === 'CANCELLED') return
    const title = cut(clean(e.summary ?? ''), 100)
    const ends = to.compare(from) > 0 ? to : from
    if ((!title && !more) || +momentOf(e, ends, zone) < start || +momentOf(e, from, zone) > end)
      return
    const said = (name: string, max: number) =>
      cut(
        clean(String(e.component.getFirstPropertyValue(name) ?? '').replace(/<[^<>]*>/g, ' ')),
        max,
      )
    const [place, about] = [said('location', 200), said('description', 300)]
    const of = {
      title,
      id: `${e.uid} ${again?.toString() ?? ''}`,
      place: /^https?:/i.test(place) ? undefined : place || undefined,
      about: about || undefined,
      link: pageIn([said('url', 1000), said('location', 1000), said('description', 5000)]),
      ...(more?.(e.component, !!again) as T),
    }
    if (from.isDate) {
      const first = dateOf(from)
      // Its end is the day after its last.
      const last = addDays(dateOf(ends), -1)
      out.push({ ...of, first, last: last < first ? first : last })
    } else out.push({ ...of, from: +momentOf(e, from, zone), to: +momentOf(e, ends, zone) })
  }
  const byId = Map.groupBy(
    calendars.flatMap((c) => c.getAllSubcomponents('vevent')),
    (e) => String(e.getFirstPropertyValue('uid')),
  )
  let steps = 0
  for (const same of byId.values()) {
    const [changed, own] = [true, false].map((is) =>
      same.filter((e) => e.hasProperty('recurrence-id') === is),
    )
    const moved = new Set<number>()
    for (const c of own.length ? changed : [])
      try {
        const e = new One(c)
        add(e, e.startDate, e.endDate, e.recurrenceId)
        moved.add(e.recurrenceId.toUnixTime())
      } catch {
        // As below.
      }
    for (const c of own.length ? own : changed)
      try {
        const e = new One(c, { exceptions: own.length ? changed : [] })
        const long = +momentOf(e, e.endDate, zone) - +momentOf(e, e.startDate, zone)
        if (!e.isRecurring()) {
          add(e, e.startDate, e.endDate)
          continue
        }
        // Every hour, or more often: that is no event.
        if (Object.keys(e.getRecurrenceTypes()).some((t) => /^(HOUR|MINUTE|SECOND)LY$/.test(t)))
          continue
        const again = e.iterator()
        for (let i = 0; i < MAX_AGAIN; i++) {
          const next = again.next()
          const day = next ? Date.parse(dateOf(next)) : NaN
          if (!(day <= end)) break
          if (day + long > start - 2 * DAY) {
            const one = e.getOccurrenceDetails(next)
            // One that was moved was added above, wherever it came from.
            if (!moved.has(next.toUnixTime())) add(one.item, one.startDate, one.endDate, next)
          }
          // A big calendar keeps nothing else waiting.
          if (++steps % 500 === 0) await Bun.sleep(0)
        }
      } catch {
        // One event that makes no sense is left out.
      }
    if (++steps % 500 === 0) await Bun.sleep(0)
  }
  return out.toSorted((a, b) => begins(a) - begins(b)).slice(0, MAX_EVENTS)
}

/** Links to join a call: not for everyone to see. */
const CALL =
  /^https?:\/\/(?:[\w.-]+\.)?(?:zoom\.us|meet\.google\.com|support\.google\.com|teams\.microsoft\.com|teams\.live\.com|webex\.com)\//i
/** The page of an event: Luma has it as the place, and many write it in the words. */
const pageIn = (said: string[]) =>
  said
    .flatMap((s) => s.match(/https?:\/\/[^\s<>"')\]]+/gi) ?? [])
    .map((l) => l.replace(/[.,;:!?]+$/, ''))
    .find((l) => httpUrl(l) && !CALL.test(l))

const begins = (e: Event) => ('from' in e ? e.from : Date.parse(e.first))
const dateOf = (t: ICAL.Time) => t.toString().slice(0, 10)

/** When it is. With no zone of its own, on the clock here. */
function momentOf(e: ICAL.Event, t: ICAL.Time, zone: string): Date {
  const [date, time = '00:00'] = t.toString().split('T')
  if (t.isDate) return fromZoned(date, '00:00', zone)
  if (t.zone && t.zone.tzid !== 'floating') return t.toJSDate()
  const named = String(e.component.getFirstProperty('dtstart')?.getParameter('tzid') ?? '')
  return fromZoned(date, time.slice(0, 5), isZone(named) ? named : zone)
}

function isZone(name: string) {
  try {
    return !!name && !!zoned(new Date(0), name)
  } catch {
    return false
  }
}

/** "Vietnam: Independence Day", when every title starts so: there is little room for one. */
function withoutPrefix<T extends Event>(events: T[]) {
  const [prefix] = /^[^:]{1,40}: /.exec(events[0]?.title ?? '') ?? []
  return prefix && events.length > 1 && events.every((e) => e.title.startsWith(prefix))
    ? events.map((e) => ({ ...e, title: e.title.slice(prefix.length) }))
    : events
}
