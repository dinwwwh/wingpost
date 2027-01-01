import {
  and,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  ne,
  not,
  notInArray,
  or,
  type SQL,
  sql,
} from 'drizzle-orm'
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import { z } from 'zod'

import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { RetryLater } from '../../core/jobs'
import { shift } from '../../core/time'
import { PartlyRead, platform } from '../platforms'
import { firstLink, tagsIn } from '../platforms/count'
import type { Metrics, Platform, PlatformCtx } from '../platforms/types'
import { channels as channelRows, metrics, posts, postTargets } from '../schema'
import { addDays, fromZoned, wrongDates, zoned } from '../time'
import { regulars, usualWait } from './answers'
import { orFile } from './audit'
import { readFailed, resting } from './background'
import * as channels from './channels'
import { clicks, clicksOf } from './counted-links'
import * as fans from './followers'
import { found } from './found'
import { visits } from './links-count'
import { channelText, get } from './post-list'
import type { ToRepost } from './repost'
import { general, tz } from './settings'

/**
 * How long fetched numbers are shown as they are, so looking again soon costs nothing. Posts
 * older than two days barely change, so their numbers are kept for a day, and for a week once a post
 * is a month old: a video may be watched for years. Where reads cost money (X) that is the last time.
 */
const FRESH_MS = 15 * 60_000
const OLD_POST_MS = 2 * 86400_000
const OLD_FRESH_MS = 86400_000
const SETTLED_MS = 30 * 86400_000
const SETTLED_FRESH_MS = 7 * 86400_000
/** Posts over a month old whose numbers are fetched in one look, by channel: they take turns. */
const SETTLED_POSTS = 100
/** Hashtags shown, those on most posts. */
const MAX_TAGS = 10
/** How long a story shows, and has numbers. */
export const STORY_MS = 86400_000

/** Leaves out posts from before a channel moved to another account: they were the old one's. */
function ownedNow(inst: Instance) {
  const rows = new Map<string, typeof channelRows.$inferSelect | undefined>()
  return (t: { channelId: string; accountId: string | null; publishedAt: Date | null }) => {
    if (!rows.has(t.channelId)) rows.set(t.channelId, channels.find(inst, t.channelId))
    const r = rows.get(t.channelId)
    return !!t.publishedAt && !(r && channels.fromOther(inst, r, t))
  }
}

/**
 * Numbers are fetched when someone looks at them (Analytics, an agent), and those that cost nothing
 * once a week (week.ts): X charges for every read. Fetches the numbers of these posts that are missing or no
 * longer fresh, and returns the channels it asked.
 */
async function refresh(inst: Instance, which: SQL | undefined): Promise<Set<string>> {
  const now = inst.now()
  const settled = sql`${metrics.fetchedAt} >= ${postTargets.publishedAt} + ${SETTLED_MS}`
  const rows = inst.db
    .select({
      postId: postTargets.postId,
      channelId: postTargets.channelId,
      remoteId: postTargets.remoteId,
      remoteParts: postTargets.remoteParts,
      publishedAt: postTargets.publishedAt,
      accountId: postTargets.accountId,
      story: posts.story,
      ...madeOf,
      settled: sql<number>`${settled}`,
      fetchedAt: metrics.fetchedAt,
    })
    .from(postTargets)
    .innerJoin(posts, eq(posts.id, postTargets.postId))
    .leftJoin(
      metrics,
      and(eq(metrics.postId, postTargets.postId), eq(metrics.channelId, postTargets.channelId)),
    )
    .where(
      and(
        eq(postTargets.status, 'published'),
        or(eq(posts.story, false), gte(postTargets.publishedAt, shift(now, -STORY_MS))),
        // Being taken down: gone there, or about to be.
        isNull(postTargets.takedown),
        // '': it waits for the person to post it.
        ne(postTargets.remoteId, ''),
        which,
        or(
          isNull(metrics.fetchedAt),
          // Fetched while the clock ran ahead: not fresh.
          gt(metrics.fetchedAt, now),
          and(
            lt(metrics.fetchedAt, shift(now, -OLD_FRESH_MS)),
            or(
              not(settled),
              and(
                lt(metrics.fetchedAt, shift(now, -SETTLED_FRESH_MS)),
                notInArray(postTargets.channelId, channels.paidReads(inst)),
              ),
            ),
          ),
          and(
            gte(postTargets.publishedAt, shift(now, -OLD_POST_MS)),
            lt(metrics.fetchedAt, shift(now, -FRESH_MS)),
          ),
        ),
      ),
    )
    // In the order they went out: X is asked for a stretch of time.
    .orderBy(postTargets.publishedAt)
    .all()
    .filter(ownedNow(inst))
  // Channels at the same time: each platform answers at its own pace.
  const one = async (ch: string, list: typeof rows) => {
    if (channels.cannot(inst, ch, 'analytics')) return
    const p = channels.platformOf(inst, ch)
    // Only a story's own page asks for its numbers, so it comes alone.
    const { story } = list[0]
    const readAll = story ? p.storyMetrics && storyNumbers(p.storyMetrics, list) : p.metrics
    if (!readAll) return
    // The platform asked to wait (a reply check ran out of credits or went too fast): numbers that
    // are due say why they are missing, unless an earlier failure already does.
    if (resting(inst, ch)) {
      if (!inst.settings.get(`analytics:error:${ch}`, null))
        inst.settings.set(
          `analytics:error:${ch}`,
          `${p.name} asked to wait (too many requests, or no credits left). Numbers come once it allows.`,
        )
      return
    }
    // Numbers that arrive after the channel was removed or moved to another account are not kept.
    const account = channels.find(inst, ch)?.accountId
    // Your own thread parts and first comment are not replies from others: on X a thread's next
    // part is one reply to the first, on Facebook every part is a comment on the post.
    const own = (parts: string[] | null) => {
      if (story) return 0
      const n = Math.max((parts?.length ?? 1) - 1, 0)
      return p.threads === 'replies' ? Math.min(n, 1) : n
    }
    // 100 at a time, each kept as it comes: a later failure never throws away numbers already
    // paid for (on X every read costs money).
    const save = (list: typeof rows, m: Record<string, Metrics>) =>
      // One write to disk for the whole batch.
      inst.db.transaction(() => {
        if (channels.find(inst, ch)?.accountId !== account) return
        // A post removed while the numbers were on their way has nowhere to keep them.
        const ids = list.map((r) => r.postId)
        const live = new Set(
          inst.db
            .select({ id: posts.id })
            .from(posts)
            .where(inArray(posts.id, ids))
            .all()
            .map((r) => r.id),
        )
        for (const r of list) {
          if (!live.has(r.postId)) continue
          const v = m[r.remoteId!]
          if (story && !v) continue // taken down there
          // A post the platform no longer shows keeps its last numbers, but is not asked again
          // until they are old: on X every ask costs money.
          const set = v
            ? { ...v, replies: Math.max(v.replies - own(r.remoteParts), 0), fetchedAt: now }
            : { fetchedAt: now }
          inst.db
            .insert(metrics)
            .values({ postId: r.postId, channelId: ch, ...set })
            .onConflictDoUpdate({ target: [metrics.postId, metrics.channelId], set })
            .run()
        }
      })
    const ctx = channels.ctxFor(inst, ch)
    try {
      for (let i = 0; i < list.length; i += 100) {
        const part = list.slice(i, i + 100)
        const read = await readAll(
          ctx,
          part.map((r) => r.remoteId!),
          new Set(part.filter((r) => kindOf(r) === 'video').map((r) => r.remoteId!)),
        ).catch((e) => {
          // Stopped partway (a rate limit): the numbers read before it are kept, the rest read next time.
          if (!(e instanceof PartlyRead)) throw e
          const got = e.read as Record<string, Metrics>
          save(
            part.filter((r) => Object.hasOwn(got, r.remoteId!)),
            got,
          )
          throw e.cause
        })
        save(part, read)
      }
      inst.settings.delete(`analytics:error:${ch}`)
    } catch (e) {
      readFailed(inst, ctx, 'analytics', e)
    }
  }
  const due = Map.groupBy(rows, (r) => r.channelId)
  await Promise.all(
    [...due].map(([ch, list]) =>
      // The old ones last: a limit they run into never costs a newer post its numbers.
      one(ch, [
        ...list.filter((r) => !r.settled),
        ...list
          .filter((r) => r.settled)
          .toSorted((a, b) => +a.fetchedAt! - +b.fetchedAt!)
          .slice(0, SETTLED_POSTS),
      ]),
    ),
  )
  return new Set(due.keys())
}

/** A story of several files is told as one: seen as often as the file most people saw. */
const storyNumbers =
  (read: NonNullable<Platform['storyMetrics']>, [one]: { remoteParts: string[] | null }[]) =>
  async (ctx: PlatformCtx, [id]: string[]): Promise<Record<string, Metrics>> => {
    const got = await read(ctx, one.remoteParts ?? [id]).catch((e) => {
      // Some of its files alone would be told as the whole story.
      throw e instanceof PartlyRead ? e.cause : e
    })
    const all = Object.values(got)
    if (!all.length) return {}
    const sum = (k: keyof Metrics) => all.reduce((n, m) => n + (m[k] ?? 0), 0)
    return {
      [id]: {
        ...all[0],
        impressions: Math.max(...all.map((m) => m.impressions ?? 0)),
        reposts: sum('reposts'),
        replies: sum('replies'),
      },
    }
  }

const refreshing = new WeakMap<Instance, Promise<unknown>>()

/**
 * One fetch at a time: a second look (another tab, an agent) waits, then finds the numbers fresh
 * instead of paying X for them twice.
 */
function look(inst: Instance, which: SQL | undefined) {
  const mine = (refreshing.get(inst) ?? Promise.resolve())
    .catch(() => {}) // its caller saw its error
    .then(() => refresh(inst, which))
  refreshing.set(inst, mine)
  return mine.finally(() => refreshing.get(inst) === mine && refreshing.delete(inst))
}

/** Reads a story's numbers once more, shortly before they are gone. */
export async function lastLook(inst: Instance, { postId, channelId }: ToRepost) {
  if (channels.cannot(inst, channelId, 'analytics')) return
  await look(inst, eq(postTargets.postId, postId))
  const had = inst.db
    .select({ at: metrics.fetchedAt })
    .from(metrics)
    .where(and(eq(metrics.postId, postId), eq(metrics.channelId, channelId)))
    .get()
  // Not read: Instagram did not answer, or asked to wait.
  if (!had || had.at < shift(inst.now(), -STORY_MS / 24))
    throw new RetryLater('No numbers yet', 5 * 60_000)
}

/** What a post got on a channel, as just read there; undefined while that is not known. */
export async function numbersOf(inst: Instance, { postId, channelId }: ToRepost) {
  if (channels.cannot(inst, channelId, 'analytics')) return
  await look(inst, and(eq(postTargets.postId, postId), eq(postTargets.channelId, channelId)))
  return inst.db
    .select()
    .from(metrics)
    .where(and(eq(metrics.postId, postId), eq(metrics.channelId, channelId)))
    .get()
}

/** When half of a video's viewers had left (percent of its length), and how many saw its end. */
async function stayed(inst: Instance, channel: string, remoteId: string) {
  const ctx = channels.ctxFor(inst, channel)
  const all = await platform(channels.row(inst, channel).platform)
    .stayed?.(ctx, remoteId)
    .catch((e) => ctx.log('viewers who stayed', errMsg(e)))
  if (!all?.some(([, percent]) => percent)) return // not known yet
  const half = all.find(([, percent]) => percent <= 50)
  // The last moment is after the end for most players.
  const end = all.findLast(([part]) => part <= 0.97)
  return {
    ...(half && { halfLeftAtPercent: Math.round(half[0] * 100) }),
    ...(end && { sawEndPercent: Math.min(100, Math.round(end[1])) }),
  }
}

/** How one post does on each channel it is out on, where there are numbers. */
export async function ofPost(inst: Instance, id: string) {
  get(inst, id) // an unknown one says so
  const which = eq(postTargets.postId, id)
  await look(inst, which)
  const counted = new Set(channels.summaries(inst).flatMap((c) => (c.metrics ? c.id : [])))
  const rows = inst.db
    .select({
      channelId: postTargets.channelId,
      publishedAt: postTargets.publishedAt,
      accountId: postTargets.accountId,
      remoteId: postTargets.remoteId,
      impressions: metrics.impressions,
      likes: metrics.likes,
      reposts: metrics.reposts,
      replies: metrics.replies,
      saves: metrics.saves,
      clicks: metrics.clicks,
      watchedSeconds: metrics.watchedSeconds,
      skippedPercent: metrics.skippedPercent,
    })
    .from(postTargets)
    .innerJoin(
      metrics,
      and(eq(metrics.postId, postTargets.postId), eq(metrics.channelId, postTargets.channelId)),
    )
    .where(and(which, eq(postTargets.status, 'published')))
    .all()
    .filter((r) => counted.has(r.channelId))
    .filter(ownedNow(inst))
  const told = await Promise.all(
    rows.map(async ({ publishedAt: _, accountId: _a, remoteId, ...r }) => {
      const { watchedSeconds, skippedPercent, ...numbers } = r
      return {
        ...numbers,
        ...(watchedSeconds !== null && { watchedSeconds }),
        ...(skippedPercent !== null && { skippedPercent }),
        ...(watchedSeconds && remoteId && (await stayed(inst, r.channelId, remoteId))),
      }
    }),
  )
  // On links to the person's websites: also where a channel tells no numbers.
  const clicked = clicksOf(inst, id)
  const some = told.map((r) => ({ ...r, linkClicks: clicked.get(r.channelId) }))
  const more = [...clicked].filter(([channelId]) => !rows.some((r) => r.channelId === channelId))
  return [...some, ...more.map(([channelId, linkClicks]) => ({ channelId, linkClicks }))]
}

const DOWS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
/** The heat map's 3-hour blocks, the whole day: night posts count too (an audience far away). */
const BLOCKS = [0, 3, 6, 9, 12, 15, 18, 21].map((h) => `${h}–${h + 3}`)
/** The posts of a block, and what each got on each channel. */
const slot = () => ({ posts: new Set<string>(), got: [] as number[] })
export const engagementsOf = (
  n: Record<'likes' | 'reposts' | 'replies' | 'saves' | 'clicks', number>,
) => n.likes + n.reposts + n.replies + n.saves + n.clicks
/** What a post typically got: the middle one, so a single hit does not decide. */
export function typical(got: number[]) {
  const all = got.toSorted((a, b) => a - b)
  const mid = all.length / 2
  return all.length ? (all[Math.ceil(mid) - 1] + all[Math.floor(mid)]) / 2 : 0
}
/**
 * The hours whose posts did best, on any day. Null until two have enough posts to compare, and
 * while all do the same.
 */
function bestOf(hours: ReturnType<typeof slot>[]) {
  const known = hours
    .flatMap((x, i) =>
      x.posts.size >= 3 && x.got.length >= 3 ? [{ hours: BLOCKS[i], got: typical(x.got) }] : [],
    )
    .toSorted((a, b) => b.got - a.got)
  return known.length && known[0].got > known.at(-1)!.got ? known[0].hours : null
}
/** What says which kind a post is. */
const madeOf = {
  text: channelText,
  poll: posts.poll,
  was: posts.filesWere,
  files: sql<number>`(SELECT count(*) FROM post_media pm WHERE pm.post_id = ${posts.id})`,
  videos: sql<number>`(SELECT count(*) FROM post_media pm JOIN media ON media.id = pm.media_id
    WHERE pm.post_id = ${posts.id} AND media.kind = 'video')`,
}
/** What a post is made of: people ask which kind to make more of. */
function kindOf(r: {
  poll: unknown
  videos: number
  files: number
  was: string | null
  text: string
}) {
  if (r.poll) return 'poll'
  if (r.was) return r.was
  if (r.videos) return 'video'
  if (r.files) return r.files > 1 ? 'photos' : 'photo'
  return firstLink(r.text) ? 'link' : 'words'
}
const n = (c: SQLiteColumn) => sql<number>`COALESCE(${c}, 0)`

/** The period a report covers: the last days, a month that is over (a client's report), or any days (a launch). */
export const PERIOD = {
  days: z
    .number()
    .refine((n) => [7, 30, 90, 365].includes(n), 'Use 7, 30, 90 or 365 days.')
    .optional()
    .describe('The last 7, 30, 90 or 365 days; 30 when left out'),
  month: z
    .string()
    .regex(/^20\d\d-(0[1-9]|1[0-2])$/, 'Give the month like 2026-11.')
    .optional()
    .describe('A month that is over, like 2026-11, in place of days'),
  from: z
    .string()
    .optional()
    .describe('With to, in place of days: the first and the last day, like 2026-11-30'),
  to: z.string().optional(),
}
const monthBefore = (first: string) => `${addDays(first, -1).slice(0, 7)}-01`
const monthAfter = (first: string) => `${addDays(first, 31).slice(0, 7)}-01`

export async function report(
  inst: Instance,
  /**
   * `all`: also `each`, every post on every channel (to download them). `free`: reads only what
   * costs nothing (X bills each read); the rest is as last read. `kept`: reads nothing.
   */
  opts: {
    days?: number
    month?: string
    from?: string
    to?: string
    channels?: string[]
    all?: boolean
    free?: boolean
    kept?: boolean
  },
) {
  const zone = tz(inst)
  const now = inst.now()
  // Whole days in your time zone, today the last: the totals count what the chart shows.
  const today = zoned(now, zone).date
  const { month } = opts
  if (month && month >= today.slice(0, 7))
    throw new UserError('Pick a month that is over. For this one, use the last 30 days.')
  const dates = opts.from !== undefined || opts.to !== undefined
  const wrong = dates && wrongDates(opts.from ?? '', opts.to ?? '', today)
  if (wrong) throw new UserError(wrong)
  const first = month ? `${month}-01` : dates ? opts.from! : addDays(today, 1 - (opts.days ?? 30))
  const end = month ? monthAfter(first) : addDays(dates ? opts.to! : today, 1)
  const length = Math.round((Date.parse(end) - Date.parse(first)) / 86400_000)
  const from = fromZoned(first, '00:00', zone)
  const to = fromZoned(end, '00:00', zone)
  // The period before too, which the report compares with (its posts are old: fetched seldom).
  const prevFrom = fromZoned(month ? monthBefore(first) : addDays(first, -length), '00:00', zone)
  // The channels this look had to read: the others' numbers are fresh, so an older failure is
  // not theirs to show now.
  const [read, followers] = await Promise.all([
    opts.kept
      ? new Set<string>()
      : look(
          inst,
          and(
            gte(postTargets.publishedAt, prevFrom),
            lt(postTargets.publishedAt, to),
            // A story is no post to compare others with.
            eq(posts.story, false),
            opts.channels ? inArray(postTargets.channelId, opts.channels) : undefined,
            opts.free ? notInArray(postTargets.channelId, channels.paidReads(inst)) : undefined,
          ),
        ),
    opts.kept ? [] : fans.report(inst, first, addDays(end, -1), opts),
  ])
  const rows = inst.db
    .select({
      postId: postTargets.postId,
      channelId: postTargets.channelId,
      platform: channelRows.platform,
      publishedAt: sql`${postTargets.publishedAt}`.mapWith(postTargets.publishedAt),
      accountId: postTargets.accountId,
      url: postTargets.remoteUrl,
      ...madeOf,
      labels: posts.labels,
      thread: posts.thread,
      noThread: posts.noThread,
      comment: posts.firstComment,
      impressions: n(metrics.impressions),
      likes: n(metrics.likes),
      reposts: n(metrics.reposts),
      replies: n(metrics.replies),
      saves: n(metrics.saves),
      clicks: n(metrics.clicks),
      watchedSeconds: metrics.watchedSeconds,
      skippedPercent: metrics.skippedPercent,
      fetchedAt: metrics.fetchedAt,
    })
    .from(postTargets)
    .innerJoin(posts, eq(posts.id, postTargets.postId))
    // A removed channel's posts are not counted: they could not be shown by channel.
    .innerJoin(channelRows, eq(channelRows.id, postTargets.channelId))
    .leftJoin(
      metrics,
      and(eq(metrics.postId, postTargets.postId), eq(metrics.channelId, postTargets.channelId)),
    )
    .where(
      and(
        eq(postTargets.status, 'published'),
        // Not one that waits for the person to post it.
        sql`${postTargets.remoteId} IS NOT ''`,
        eq(posts.story, false),
        isNull(postTargets.takedown),
        gte(postTargets.publishedAt, prevFrom),
        lt(postTargets.publishedAt, to),
        opts.channels ? inArray(postTargets.channelId, opts.channels) : undefined,
      ),
    )
    .all()
  // Only channels with numbers: a Telegram post, or one with analytics off, would count as one
  // nobody reacted to.
  const summaries = channels.summaries(inst)
  const counted = new Set(summaries.filter((c) => c.metrics).map((c) => c.id))
  const all = rows.filter((r) => counted.has(r.channelId)).filter(ownedNow(inst))
  type Row = (typeof all)[number]
  const cur = all.filter((r) => r.publishedAt >= from)
  const prev = all.filter((r) => r.publishedAt < from)
  const eng = engagementsOf
  const sum = (rs: Row[], f: (r: Row) => number) => rs.reduce((a, r) => a + f(r), 0)
  const kpi = (rs: Row[]) => {
    const impressions = sum(rs, (r) => r.impressions)
    const engagements = sum(rs, eng)
    // The rate counts only posts with views: likes on Bluesky (no views) would inflate it.
    const seen = sum(rs, (r) => (r.impressions ? eng(r) : 0))
    return {
      posts: new Set(rs.map((r) => r.postId)).size,
      impressions,
      engagements,
      rate: impressions ? seen / impressions : 0,
      replies: sum(rs, (r) => r.replies),
    }
  }
  const current = kpi(cur)

  const curBy = Map.groupBy(cur, (r) => r.channelId)
  // Against what a post on its channel gets: 20 likes are many on one account and few on another.
  const usual = new Map([...curBy].map(([id, rs]) => [id, sum(rs, eng) / rs.length]))
  // A channel where nobody reacts yet compares nothing.
  const reacted = cur.filter((r) => usual.get(r.channelId))
  const times = (r: Row) => eng(r) / usual.get(r.channelId)!

  const days: { date: string; impressions: number; engagements: number }[] = []
  for (let date = first; date < end; date = addDays(date, 1))
    days.push({ date, impressions: 0, engagements: 0 })
  const dayIdx = new Map(days.map((d, i) => [d.date, i]))
  // By when posts went out. For a typical post, so the time most posts go out at does not look the best.
  const start = DOWS.indexOf(general(inst).weekStart.slice(0, 3))
  const dows = [...DOWS.slice(start), ...DOWS.slice(0, start)]
  const sent = dows.map(() => BLOCKS.map(() => slot()))
  const hours = BLOCKS.map(() => slot())
  const hoursOn = new Map([...curBy.keys()].map((id) => [id, BLOCKS.map(() => slot())]))
  for (const r of cur) {
    const z = zoned(r.publishedAt, zone)
    const i = dayIdx.get(z.date)
    if (i !== undefined) {
      days[i].impressions += r.impressions
      days[i].engagements += eng(r)
    }
    const block = Math.floor(z.hour / 3)
    const day = sent[dows.indexOf(z.weekday)]
    for (const x of [day[block], hours[block], hoursOn.get(r.channelId)![block]]) {
      x.posts.add(r.postId)
      if (usual.get(r.channelId)) x.got.push(times(r))
    }
  }

  const compared = <K extends string>(by: (r: Row) => K[]) =>
    [
      ...Map.groupBy(
        reacted.flatMap((r) => by(r).map((kind) => ({ kind, r }))),
        (x) => x.kind,
      ),
    ]
      .map(([kind, all]) => ({
        kind,
        posts: new Set(all.map(({ r }) => r.postId)).size,
        /** 2: a typical one gets twice what its channel usually gets. */
        times: typical(all.map(({ r }) => times(r))),
      }))
      .filter((k) => k.posts >= 3)
      .toSorted((a, b) => b.times - a.times)
  const kinds = compared((r) => [kindOf(r)])
  // #Bread and #bread are one, also in a thread or the first comment.
  const spelled = new Map<string, string>()
  const commented = new Set(summaries.filter((c) => c.firstComment).map((c) => c.id))
  const tagsOf = (r: Row) => [
    ...new Set(
      [
        r.text,
        ...(r.noThread.includes(r.channelId) ? [] : r.thread),
        ...(commented.has(r.channelId) ? [r.comment ?? ''] : []),
      ].flatMap((words) =>
        tagsIn(words).map((tag) => {
          const key = tag.toLowerCase()
          if (!spelled.has(key)) spelled.set(key, tag)
          return key
        }),
      ),
    ),
  ]
  const byChannel = summaries
    // Some channels picked: only those, not the others at zero.
    .filter(
      (c) =>
        c.metrics &&
        (opts.channels?.includes(c.id) ?? ((c.enabled && c.account) || curBy.has(c.id))),
    )
    .map((c) => ({
      id: c.id,
      platform: c.platform,
      name: c.name,
      account: c.account?.name ?? null,
      short: c.short,
      ...kpi(curBy.get(c.id) ?? []),
      bestHours: bestOf(hoursOn.get(c.id) ?? []),
      /** When most of its followers are online, where the platform tells (Instagram). */
      followersOnline: fans.mostOnline(inst, c.id),
    }))

  const counts = (rs: Row[]) => ({
    impressions: sum(rs, (r) => r.impressions),
    engagements: sum(rs, eng),
    likes: sum(rs, (r) => r.likes),
    reposts: sum(rs, (r) => r.reposts),
    replies: sum(rs, (r) => r.replies),
    saves: sum(rs, (r) => r.saves),
    clicks: sum(rs, (r) => r.clicks),
  })
  const told = (r: Row) => ({
    postId: r.postId,
    text: orFile(inst, r.postId, r.text).trim() || '(no text)',
    labels: r.labels,
    at: r.publishedAt,
  })
  const ranked = cur.toSorted((a, b) => eng(b) - eng(a) || b.impressions - a.impressions)
  // A post counts once, with what it got on all of its channels, the best one first.
  const top = [...Map.groupBy(ranked, (r) => r.postId).values()]
    .map((rs) => ({
      ...told(rs[0]),
      url: rs[0].url,
      channels: rs.map((r) => r.channelId),
      ...counts(rs),
    }))
    .toSorted((a, b) => b.engagements - a.engagements || b.impressions - a.impressions)
    .slice(0, 5)
  const each = ranked.map((r) => ({
    ...told(r),
    channelId: r.channelId,
    url: r.url,
    ...counts([r]),
    watchedSeconds: r.watchedSeconds,
    skippedPercent: r.skippedPercent,
  }))
  const fetched = cur.flatMap((r) => (r.fetchedAt ? [r.fetchedAt.getTime()] : []))
  // Channels with posts in this period whose numbers are not read.
  const unread = summaries.filter(
    (c) => !c.metrics && rows.some((r) => r.channelId === c.id && r.publishedAt >= from),
  )

  return {
    kpis: { current, previous: kpi(prev) },
    /** How long people usually wait for an answer, now and before; null with too few to say. */
    answers: usualWait(inst, { before: prevFrom, from, to }, opts.channels),
    /** Who wrote to you most. */
    regulars: regulars(inst, { from, to }, opts.channels),
    days,
    /**
     * How a typical post did by when it went out (2: twice what its channel usually gets), and how
     * many posts that was.
     */
    heat: {
      dows,
      blocks: BLOCKS,
      cells: sent.map((row) => row.map((x) => typical(x.got))),
      posts: sent.map((row) => row.map((x) => x.posts.size)),
      best: bestOf(hours),
    },
    /** Which kinds of posts do best. Empty until two have enough posts to compare. */
    kinds: kinds.length > 1 ? kinds : [],
    /** The same for the person's own labels, those on enough posts. */
    labels: compared((r) => r.labels),
    /** And for the hashtags used most. */
    hashtags: compared(tagsOf)
      .toSorted((a, b) => b.posts - a.posts)
      .slice(0, MAX_TAGS)
      .toSorted((a, b) => b.times - a.times)
      .map((x) => ({ ...x, kind: spelled.get(x.kind)! })),
    byChannel,
    followers,
    /** How people found the businesses on Google, in 30 days. */
    found: found(inst, opts.channels),
    /** What people did on the links page, which is no channel's. */
    /** Clicks on links to the person's own websites in posts, when those are counted. */
    clicks: clicks(inst, first, addDays(end, -1), opts.channels),
    linksPage: opts.channels || opts.kept ? null : visits(inst, first, addDays(end, -1)),
    top,
    ...(opts.all && { each }),
    hasImpressions: current.impressions > 0,
    /** When the oldest numbers shown were fetched, or null before any were. */
    fetchedAt: fetched.length ? new Date(Math.min(...fetched)) : null,
    /** Channels with posts in this period whose numbers were not read yet: they count as none. */
    notRead: byChannel.filter((c) => curBy.get(c.id)?.some((r) => !r.fetchedAt)).map((c) => c.name),
    /** Channels with posts in this period whose platform does not count impressions. */
    noImpressions: byChannel
      .filter((c) => c.posts && platform(c.platform).impressions === false)
      .map((c) => c.name),
    /** Why a channel's posts may all have no views (a small Facebook Page). */
    noViews: [
      ...new Set(
        byChannel.flatMap((c) => {
          const why = platform(c.platform).noViews
          const read = curBy.get(c.id)?.some((r) => r.fetchedAt)
          return why && read && !c.impressions ? [why] : []
        }),
      ),
    ],
    /** Channels with posts in this period whose numbers could not be fetched, and why. */
    failed: [
      ...byChannel.flatMap((c) => {
        const why =
          channels.cannot(inst, c.id, 'analytics') ??
          (read.has(c.id)
            ? inst.settings.get<string | null>(`analytics:error:${c.id}`, null)
            : null)
        return c.posts && why ? [{ name: c.name, error: why }] : []
      }),
      // Analytics wanted, but the platform did not grant it: say how to fix it.
      // (A platform with no numbers at all, like Telegram, is only left out.)
      ...unread.flatMap((c) => {
        const why =
          !channels.turnedOff(inst, c.id, 'analytics') && channels.cannot(inst, c.id, 'analytics')
        return why ? [{ name: c.name, error: why }] : []
      }),
    ],
    /** Channels with posts in this period but no numbers (Telegram, or analytics off), left out. */
    noNumbers: unread
      .filter(
        (c) =>
          !channels.hasNumbers(inst, channels.find(inst, c.id)!) ||
          channels.turnedOff(inst, c.id, 'analytics'),
      )
      .map((c) => c.name),
  }
}

/**
 * The hours at which each channel's posts of the last 90 days did best, where that shows, or else at
 * which most of its followers are online. From the numbers as last read, so it is there at once.
 */
export async function bestHours(inst: Instance) {
  const { byChannel } = await report(inst, { days: 90, kept: true })
  return Object.fromEntries(
    byChannel.flatMap(({ id, bestHours, followersOnline }) => {
      const hours = bestHours ?? followersOnline
      return hours ? [[id, { hours, online: !bestHours }]] : []
    }),
  )
}
