// Posting times: which of them are free, for "Add to queue" and "Open times".

import { and, eq, gt, inArray, isNotNull, isNull, lt, ne, or } from 'drizzle-orm'

import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { shift } from '../../core/time'
import { sameLabel } from '../labels'
import { posts, postTargets } from '../schema'
import {
  addDays,
  changeSlots,
  fromZoned,
  nextRepeat,
  type Repeat,
  slotLabel,
  slotOn,
  slotTime,
  withDefault,
  zoned,
} from '../time'
import * as channels from './channels'
import { outOn } from './post-rules'
import { general, tz } from './settings'

/** How far ahead a free posting time is looked for. */
const DAYS_AHEAD = 120

/** The later times of a post that repeats, from `from` (not before now) until `to`: `most` at most. */
export function laterTimes(
  inst: Instance,
  p: {
    scheduledAt: Date | null
    repeat: Repeat | null
    repeatFrom: Date | null
    repeatUntil: string | null
  },
  from: Date,
  to: Date,
  most = DAYS_AHEAD,
) {
  const zone = tz(inst)
  const start = new Date(Math.max(+from - 1, +inst.now()))
  const times: Date[] = []
  let at = p.repeatFrom ?? p.scheduledAt
  while (at && p.repeat && times.length < most) {
    at = nextRepeat(at, p.repeat, zone, at > start ? at : start, p.repeatUntil)
    if (!at || at >= to) break
    times.push(at)
  }
  return times
}

/** The posting times of these channels together; a channel with none uses the default time. */
export function timesFor(inst: Instance, ids: string[]): string[] {
  const { defaultTime } = general(inst)
  const all = ids.flatMap((id) => withDefault(channels.row(inst, id).postingTimes, defaultTime))
  return changeSlots(all.length ? all : [defaultTime], {})
}

/** Those of them for a post with these labels: the times kept for one of them, else those for any post. */
function timesOf(inst: Instance, ids: string[], labels: string[]) {
  const all = timesFor(inst, ids)
  const own = all.filter((s) => labels.some((l) => sameLabel(l, slotLabel(s))))
  return own.length ? own : all.filter((s) => !slotLabel(s))
}

/** The minutes each of these channels has a post at, or will: one that repeats has its later times too. */
function taken(inst: Instance, ids: string[], exceptPost?: string) {
  const by = new Map(ids.map((id) => [id, new Set<number>()]))
  const rows = inst.db
    .select({
      id: posts.id,
      channel: postTargets.channelId,
      scheduledAt: posts.scheduledAt,
      repeat: posts.repeat,
      repeatFrom: posts.repeatFrom,
      repeatUntil: posts.repeatUntil,
    })
    .from(posts)
    .innerJoin(postTargets, eq(postTargets.postId, posts.id))
    .where(
      and(
        or(
          inArray(posts.status, ['scheduled', 'publishing']),
          and(eq(posts.status, 'failed'), isNotNull(posts.repeat)),
        ),
        inArray(postTargets.channelId, ids),
        // A channel the post is out on already gets nothing at that time.
        ne(postTargets.status, 'published'),
        ne(posts.id, exceptPost ?? ''),
      ),
    )
    .all()
  const now = inst.now()
  const until = shift(now, (DAYS_AHEAD + 1) * 86400_000)
  for (const of of Map.groupBy(rows, (r) => r.id).values()) {
    const [p] = of
    const times = [p.scheduledAt ?? new Date(0), ...laterTimes(inst, p, now, until)].map(minute)
    for (const { channel } of of) for (const t of times) by.get(channel)!.add(t)
  }
  return by
}

export const minute = (d: Date) => Math.floor(d.getTime() / 60_000)

/** The next posting time for a post with these labels, on these channels, that no scheduled post uses yet. */
export function nextSlot(
  inst: Instance,
  ids: string[],
  labels: string[],
  after: Date,
  exceptPost?: string,
): Date {
  // A post already out on a channel goes again only to the rest, so only their times count.
  const out = outOn(inst, exceptPost)
  ids = ids.filter((c) => !out.has(c))
  return freeAfter(inst, ids, labels, after, taken(inst, ids, exceptPost))
}

function freeAfter(
  inst: Instance,
  ids: string[],
  labels: string[],
  after: Date,
  used: ReturnType<typeof taken>,
): Date {
  const zone = tz(inst)
  const times = timesOf(inst, ids, labels)
  const start = zoned(after, zone).date
  const soonest = shift(after, 60_000)
  for (let d = 0; d < DAYS_AHEAD; d++) {
    const date = addDays(start, d)
    // In time order: on a clock-change day a skipped time (02:30) lands after a later one (03:00).
    // One the clocks skip past midnight (Greenland) is the next day's: not this day's, as in Open times.
    const ats = times
      .filter((s) => slotOn(s, date))
      .map((s) => fromZoned(date, slotTime(s), zone))
      .filter((at) => zoned(at, zone).date === date)
      .toSorted((a, b) => +a - +b)
    for (const at of ats)
      if (at > soonest && !ids.some((id) => used.get(id)!.has(minute(at)))) return at
  }
  throw new UserError(
    `No free posting time in the next ${DAYS_AHEAD} days. Add more posting times.`,
  )
}

/**
 * The next posting time of each of these channels by itself, soonest first, with the channels that
 * share it. Empty when they all have the same, or one has none free.
 */
export function ownSlots(inst: Instance, ids: string[], labels: string[], exceptPost?: string) {
  const own: { at: Date; channels: string[] }[] = []
  const used = taken(inst, ids, exceptPost)
  try {
    for (const id of ids) {
      const at = freeAfter(inst, [id], labels, inst.now(), used)
      const same = own.find((o) => +o.at === +at)
      if (same) same.channels.push(id)
      else own.push({ at, channels: [id] })
    }
  } catch (e) {
    if (!(e instanceof UserError)) throw e
    return []
  }
  return own.length > 1 ? own.toSorted((a, b) => +a.at - +b.at) : []
}

/**
 * The posts that wait before `end` at the posting times a post with these labels could take, for
 * these same channels: it can go before them, and each takes the time of the next. Not one put at
 * a time of its own, one that repeats, or one that is held to try again.
 */
export function inLine(
  inst: Instance,
  ids: string[],
  labels: string[],
  end: Date,
  exceptPost?: string,
) {
  const out = outOn(inst, exceptPost)
  const mine = ids.filter((c) => !out.has(c)).toSorted()
  const zone = tz(inst)
  const times = timesOf(inst, mine, labels)
  const rows = inst.db
    .select({ id: posts.id, at: posts.scheduledAt })
    .from(posts)
    .where(
      and(
        eq(posts.status, 'scheduled'),
        isNull(posts.repeat),
        isNull(posts.failReason),
        gt(posts.scheduledAt, shift(inst.now(), 60_000)),
        lt(posts.scheduledAt, end),
        ne(posts.id, exceptPost ?? ''),
      ),
    )
    .orderBy(posts.scheduledAt)
    .all()
  return rows.flatMap(({ id, at }) => {
    const { date, time } = zoned(at!, zone)
    if (!times.some((s) => slotOn(s, date) && slotTime(s) === time)) return []
    const to = inst.db
      .select({ c: postTargets.channelId })
      .from(postTargets)
      .where(eq(postTargets.postId, id))
      .all()
    return to
      .map((x) => x.c)
      .toSorted()
      .join() === mine.join()
      ? [{ id, at: at! }]
      : []
  })
}

/**
 * Free posting times on each of these days, for "Open times" in the queue: the turned-on
 * channels that are set up, or only `only` of them ("Show posts for").
 */
export function openTimes(inst: Instance, dates: string[], only?: string[]) {
  const zone = tz(inst)
  const now = inst.now()
  const byTime = new Map<string, string[]>()
  // A channel with no posting times of its own uses the default time, as "Add to queue" does.
  const { defaultTime } = general(inst)
  // Only channels a post can be scheduled for: not one still waiting for its keys or sign-in.
  for (const c of channels.all(inst))
    if (
      c.enabled &&
      (!only || only.includes(c.id)) &&
      ['ok', 'ready', 'expired'].includes(channels.statusOf(inst, c))
    )
      for (const t of withDefault(c.postingTimes, defaultTime))
        byTime.set(t, [...(byTime.get(t) ?? []), c.id])
  const slots = [...byTime].toSorted((a, b) => a[0].localeCompare(b[0]))
  const used = taken(inst, [...new Set(slots.flatMap(([, chs]) => chs))])
  return Object.fromEntries(
    dates.map((date) => {
      // A time the clocks skip that day (02:30 when they jump to 03:00) shows as the time it
      // becomes, together with any posting time already there.
      const byAt = new Map<string, { time: string; label?: string; at: Date; channels: string[] }>()
      for (const [slot, chs] of slots) {
        if (!slotOn(slot, date)) continue
        const at = fromZoned(date, slotTime(slot), zone)
        const label = slotLabel(slot) || undefined
        const key = `${+at} ${label?.toLowerCase()}`
        const o = byAt.get(key) ?? { time: zoned(at, zone).time, label, at, channels: [] }
        o.channels = [...new Set([...o.channels, ...chs])]
        byAt.set(key, o)
      }
      const open = [...byAt.values()]
        .toSorted((a, b) => +a.at - +b.at)
        // Open for the channels free at that minute; another channel's post there takes only its own.
        .map((o) => ({ ...o, channels: o.channels.filter((c) => !used.get(c)!.has(minute(o.at))) }))
        // One the clocks skip past midnight (Greenland) is the next day's: not offered on this one.
        .filter((o) => o.at > now && o.channels.length && zoned(o.at, zone).date === date)
      return [date, open]
    }),
  )
}
