// Posting times: which of them are free, for "Add to queue" and "Open times".

import { and, eq, gt, inArray, isNotNull, isNull, lt, ne, or } from 'drizzle-orm'

import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { shift } from '../../core/time'
import { sameLabel } from '../labels'
import { channels as channelTable, posts, postTargets } from '../schema'
import {
  addDays,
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

/**
 * The clock a post repeats by: that of its readers, where all its channels have the same one, so it
 * stays at 9:00 for them when their clocks change.
 */
export function clockOf(inst: Instance, postId: string) {
  const zones = inst.db
    .selectDistinct({ zone: channelTable.timezone })
    .from(postTargets)
    .innerJoin(channelTable, eq(channelTable.id, postTargets.channelId))
    .where(eq(postTargets.postId, postId))
    .all()
  return (zones.length === 1 && zones[0].zone) || tz(inst)
}

/** The later times of a post that repeats, from `from` (not before now) until `to`: `most` at most. */
export function laterTimes(
  inst: Instance,
  p: {
    id: string
    scheduledAt: Date | null
    repeat: Repeat | null
    repeatFrom: Date | null
    repeatUntil: string | null
  },
  from: Date,
  to: Date,
  most = DAYS_AHEAD,
) {
  if (!p.repeat) return []
  const zone = clockOf(inst, p.id)
  const start = new Date(Math.max(+from - 1, +inst.now()))
  const times: Date[] = []
  let at = p.repeatFrom ?? p.scheduledAt
  while (at && times.length < most) {
    at = nextRepeat(at, p.repeat, zone, at > start ? at : start, p.repeatUntil, tz(inst))
    if (!at || at >= to) break
    times.push(at)
  }
  return times
}

/** A posting time, and the time zone it is in. */
type Slot = { slot: string; zone: string }

/** The posting times of a channel; one with none uses the default time. */
export function timesFor(inst: Instance, id: string): Slot[] {
  const zone = channels.zoneOf(inst, id)
  return withDefault(channels.row(inst, id).postingTimes, general(inst).defaultTime)
    .toSorted()
    .map((slot) => ({ slot, zone }))
}

/** Those of these channels for a post with these labels: the times kept for one of them, else those for any post. */
function timesOf(inst: Instance, ids: string[], labels: string[]) {
  const all = ids.length
    ? ids.flatMap((id) => timesFor(inst, id))
    : [{ slot: general(inst).defaultTime, zone: tz(inst) }]
  const own = all.filter((s) => labels.some((l) => sameLabel(l, slotLabel(s.slot))))
  return own.length ? own : all.filter((s) => !slotLabel(s.slot))
}

/** Whether a posting time is at this moment. */
export function isAt({ slot, zone }: Slot, at: Date) {
  const { date, time } = zoned(at, zone)
  return slotTime(slot) === time && slotOn(slot, date)
}

/**
 * When a posting time is on this day of the workspace. Elsewhere that day may be another: 9:00 in
 * New York is the evening in Saigon. One the clocks skip past midnight (Greenland) is the next day's.
 */
const on = ({ slot, zone }: Slot, date: string, here: string) =>
  (zone === here ? [date] : [-1, 0, 1].map((n) => addDays(date, n)))
    .filter((d) => slotOn(slot, d))
    .map((d) => fromZoned(d, slotTime(slot), zone))
    .filter((at) => zoned(at, here).date === date)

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
    const ats = times.flatMap((s) => on(s, date, zone)).toSorted((a, b) => +a - +b)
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
    if (!times.some((s) => isAt(s, at!))) return []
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
  // Only channels a post can be scheduled for: not one still waiting for its keys or sign-in.
  const ids = channels
    .all(inst)
    .filter(
      (c) =>
        c.enabled &&
        (!only || only.includes(c.id)) &&
        ['ok', 'ready', 'expired'].includes(channels.statusOf(inst, c)),
    )
    .map((c) => c.id)
  const slots = ids
    .flatMap((id) => timesFor(inst, id).map((s) => ({ ...s, id })))
    .toSorted((a, b) => a.slot.localeCompare(b.slot))
  const used = taken(inst, ids)
  return Object.fromEntries(
    dates.map((date) => {
      // A time the clocks skip that day (02:30 when they jump to 03:00) shows as the time it
      // becomes, together with any posting time already there.
      const byAt = new Map<string, { time: string; label?: string; at: Date; channels: string[] }>()
      for (const s of slots)
        for (const at of on(s, date, zone)) {
          const label = slotLabel(s.slot) || undefined
          const key = `${+at} ${label?.toLowerCase()}`
          const o = byAt.get(key) ?? { time: zoned(at, zone).time, label, at, channels: [] }
          o.channels = [...new Set([...o.channels, s.id])]
          byAt.set(key, o)
        }
      const open = [...byAt.values()]
        .toSorted((a, b) => +a.at - +b.at)
        // Open for the channels free at that minute; another channel's post there takes only its own.
        .map((o) => ({ ...o, channels: o.channels.filter((c) => !used.get(c)!.has(minute(o.at))) }))
        .filter((o) => o.at > now && o.channels.length)
      return [date, open]
    }),
  )
}
