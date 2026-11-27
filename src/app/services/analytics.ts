import { and, eq, gte, isNotNull, sql } from 'drizzle-orm'
import { z } from 'zod'

import { errMsg } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { shift } from '../../core/time'
import { platform } from '../platforms'
import { metrics, posts, postTargets } from '../schema'
import { addDays, zoned } from '../time'
import { rest, resting } from './background'
import * as channels from './channels'
import { tz } from './settings'

const HOUR = 60 * 60_000
const DAY = 24 * HOUR

/**
 * Numbers settle as a post ages, and X charges for every read: the background check asks for a
 * post's numbers hourly in its first 2 days, every 6 hours until a week, then daily until 30 days.
 */
function due(now: number, publishedAt: Date, fetchedAt: Date | null) {
  if (!fetchedAt) return true
  const age = now - publishedAt.getTime()
  const every = age < 2 * DAY ? HOUR : age < 7 * DAY ? 6 * HOUR : DAY
  // Five minutes of slack, so an hourly tick that comes a little early still counts.
  return now - fetchedAt.getTime() >= every - 5 * 60_000
}

/**
 * Refreshes numbers for posts published in the last 30 days: one post, the ones that are due
 * (the background check), or all of them ("Refresh numbers").
 */
export async function syncMetrics(inst: Instance, opts: { post?: string; due?: boolean } = {}) {
  const now = inst.now()
  const rows = inst.db
    .select({
      postId: postTargets.postId,
      channelId: postTargets.channelId,
      remoteId: postTargets.remoteId,
      publishedAt: postTargets.publishedAt,
      fetchedAt: metrics.fetchedAt,
    })
    .from(postTargets)
    .leftJoin(
      metrics,
      and(eq(metrics.postId, postTargets.postId), eq(metrics.channelId, postTargets.channelId)),
    )
    .where(
      and(
        eq(postTargets.status, 'published'),
        gte(postTargets.publishedAt, shift(now, -30 * DAY)),
        isNotNull(postTargets.remoteId),
        opts.post ? eq(postTargets.postId, opts.post) : undefined,
      ),
    )
    .all()
    .filter((r) => !opts.due || due(now.getTime(), r.publishedAt!, r.fetchedAt))
  const byCh = Map.groupBy(rows, (r) => r.channelId)
  // Only channels that are on and signed in.
  const live = new Set(channels.usable(inst).map((c) => c.id))
  for (const [ch, list] of byCh) {
    const p = platform(ch)
    if (
      !p.metrics ||
      !live.has(ch) ||
      !channels.featureOn(inst, ch, 'analytics') ||
      resting(inst, ch)
    )
      continue
    try {
      const m = await p.metrics(
        channels.ctxFor(inst, ch),
        list.map((r) => r.remoteId!),
      )
      // One write to disk for the whole batch.
      inst.db.transaction(() => {
        for (const r of list) {
          const v = m[r.remoteId!]
          if (!v) continue
          const vals = {
            impressions: v.impressions,
            likes: v.likes,
            reposts: v.reposts,
            replies: v.replies,
            clicks: v.clicks,
            fetchedAt: inst.now(),
          }
          inst.db
            .insert(metrics)
            .values({ postId: r.postId, channelId: ch, ...vals })
            .onConflictDoUpdate({ target: [metrics.postId, metrics.channelId], set: vals })
            .run()
        }
      })
    } catch (e) {
      rest(inst, ch, e)
      inst.log.warn(`metrics ${ch}`, errMsg(e))
    }
  }
}

type Row = {
  postId: string
  channelId: string
  publishedAt: Date
  text: string
  impressions: number | null
  likes: number | null
  reposts: number | null
  replies: number | null
  clicks: number | null
}

const BLOCKS = [
  [6, 9],
  [9, 12],
  [12, 15],
  [15, 18],
  [18, 21],
  [21, 24],
] as const
const DOWS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

/** The periods a report covers, in days. */
export const DAYS = z.union([z.literal(7), z.literal(30), z.literal(90)])

export function report(inst: Instance, opts: { days: z.infer<typeof DAYS>; channel?: string }) {
  const zone = tz(inst)
  const now = inst.now()
  const from = shift(now, -opts.days * 86400_000)
  const prevFrom = shift(from, -opts.days * 86400_000)
  const all: Row[] = inst.db
    .select({
      postId: postTargets.postId,
      channelId: postTargets.channelId,
      publishedAt: sql`${postTargets.publishedAt}`.mapWith(postTargets.publishedAt),
      text: sql<string>`COALESCE(${postTargets.textOverride}, ${posts.text})`,
      impressions: metrics.impressions,
      likes: metrics.likes,
      reposts: metrics.reposts,
      replies: metrics.replies,
      clicks: metrics.clicks,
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
        gte(postTargets.publishedAt, prevFrom),
        opts.channel ? eq(postTargets.channelId, opts.channel) : undefined,
      ),
    )
    .all()
  const cur = all.filter((r) => r.publishedAt >= from)
  const prev = all.filter((r) => r.publishedAt < from)
  const eng = (r: Row) => (r.likes ?? 0) + (r.reposts ?? 0) + (r.replies ?? 0) + (r.clicks ?? 0)
  const sum = (rs: Row[], f: (r: Row) => number) => rs.reduce((a, r) => a + f(r), 0)
  const kpi = (rs: Row[]) => {
    const impr = sum(rs, (r) => r.impressions ?? 0),
      e = sum(rs, eng)
    return {
      posts: new Set(rs.map((r) => r.postId)).size,
      impressions: impr,
      engagements: e,
      rate: impr ? e / impr : 0,
      replies: sum(rs, (r) => r.replies ?? 0),
    }
  }
  const k = kpi(cur),
    kp = kpi(prev)

  const startDate = zoned(from, zone).date
  const days: { date: string; impressions: number; engagements: number }[] = []
  for (let i = 1; i <= opts.days; i++)
    days.push({ date: addDays(startDate, i), impressions: 0, engagements: 0 })
  const dayIdx = new Map(days.map((d, i) => [d.date, i]))
  const heat = DOWS.map(() => BLOCKS.map(() => 0))
  for (const r of cur) {
    const z = zoned(r.publishedAt, zone)
    const i = dayIdx.get(z.date)
    if (i !== undefined) {
      days[i].impressions += r.impressions ?? 0
      days[i].engagements += eng(r)
    }
    const dow = (new Date(z.date + 'T00:00:00Z').getUTCDay() + 6) % 7
    const b = BLOCKS.findIndex(([a, c]) => z.hour >= a && z.hour < c)
    if (b >= 0) heat[dow][b] += eng(r)
  }

  // The day and time block with the most engagement, or null before there is any.
  const blocks = BLOCKS.map(([a, b]) => `${a}–${b}`)
  let best: { dow: string; block: string } | null = null
  for (let i = 0, top = 0; i < DOWS.length; i++)
    for (let j = 0; j < blocks.length; j++)
      if (heat[i][j] > top) {
        top = heat[i][j]
        best = { dow: DOWS[i], block: blocks[j] }
      }

  const byChannel = channels
    .summaries(inst)
    .filter((c) => c.enabled || cur.some((r) => r.channelId === c.id))
    .map((c) => {
      const rs = cur.filter((r) => r.channelId === c.id)
      const x = kpi(rs)
      return { id: c.id, name: c.name, short: c.short, ...x }
    })

  const top = [...cur]
    .toSorted((a, b) => eng(b) - eng(a) || (b.impressions ?? 0) - (a.impressions ?? 0))
    .slice(0, 5)
    .map((r) => ({
      postId: r.postId,
      channelId: r.channelId,
      text: r.text,
      at: r.publishedAt,
      impressions: r.impressions ?? 0,
      engagements: eng(r),
    }))

  return {
    kpis: { current: k, previous: kp },
    days,
    heat: { dows: DOWS, blocks, cells: heat, best },
    byChannel,
    top,
    hasImpressions: cur.some((r) => (r.impressions ?? 0) > 0),
    /** Channels with posts in this period whose platform does not count impressions. */
    noImpressions: byChannel
      .filter((c) => c.posts && platform(c.id).impressions === false)
      .map((c) => c.name),
  }
}
