// A post that does far better than usual is worth knowing of while people still look at it.
import { and, desc, eq, isNull, lt, or, sql } from 'drizzle-orm'

import type { Instance } from '../../core/instance'
import { RetryLater } from '../../core/jobs'
import { shift } from '../../core/time'
import { platform } from '../platforms'
import { metrics, posts, postTargets } from '../schema'
import { engagementsOf, numbersOf, typical } from './analytics'
import { called } from './audit'
import * as channels from './channels'
import { heard, notify } from './push'
import { outOn, type ToRepost } from './repost'

const HOUR = 3600_000
/** How many hours after a post is out it is looked at: few times, as each is a request. */
const LOOKS = [1, 3, 8, 24]
/** Far better: so many times the usual, and never fewer engagements than that. */
const TIMES = 3
const LEAST = 20
/** So many earlier posts say what is usual. */
const ENOUGH = 5

/** Whether a channel's numbers can be looked at by themselves: free, and newer than a day. */
function looks(inst: Instance, id: string) {
  const r = channels.find(inst, id)
  if (!r || channels.paidReads(inst).includes(id)) return false
  const { metrics: has, appOf } = platform(r.platform)
  return !!has && appOf !== 'Buffer' && !channels.cannot(inst, id, 'analytics')
}

/** Looks a few times in its first day how a post does on a channel. */
export function watchIt(inst: Instance, to: ToRepost, out: Date) {
  if (looks(inst, to.channelId))
    inst.jobs.enqueue('post.takes-off', to, {
      runAt: shift(out, LOOKS[0] * HOUR),
      dedupeKey: `takes-off:${to.postId}:${to.channelId}`,
      maxAttempts: 8,
    })
}

/** What a post on this channel usually gets, by its last 30 that are two days old, or null with too few to say. */
function usual(inst: Instance, r: NonNullable<ReturnType<typeof channels.find>>) {
  const got = inst.db
    .select()
    .from(postTargets)
    .innerJoin(
      metrics,
      and(eq(metrics.postId, postTargets.postId), eq(metrics.channelId, postTargets.channelId)),
    )
    .innerJoin(posts, eq(posts.id, postTargets.postId))
    .where(
      and(
        eq(postTargets.channelId, r.id),
        or(isNull(postTargets.accountId), eq(postTargets.accountId, r.accountId ?? '')),
        eq(postTargets.status, 'published'),
        eq(posts.story, false),
        lt(postTargets.publishedAt, shift(inst.now(), -48 * HOUR)),
        // Read when it had most of them.
        sql`${metrics.fetchedAt} >= ${postTargets.publishedAt} + ${24 * HOUR}`,
      ),
    )
    .orderBy(desc(postTargets.publishedAt))
    .limit(30)
    .all()
    .filter((x) => !channels.fromOther(inst, r, x.post_targets))
  return got.length < ENOUGH ? null : typical(got.map((x) => engagementsOf(x.metrics)))
}

/** Tells once when it gets far more than usual; else looks again later, until its first day is over. */
export async function lookHowItDoes(inst: Instance, to: ToRepost) {
  const d = outOn(inst, to)
  if (!d?.out || !looks(inst, to.channelId) || !heard(inst)) return
  const hours = (+inst.now() - +d.out) / HOUR
  // The server was off for long: no news any more.
  if (hours > LOOKS.at(-1)! + 2) return
  const often = usual(inst, d.r)
  if (often === null) return
  const now = await numbersOf(inst, to)
  if (!outOn(inst, to)) return
  const got = now ? engagementsOf(now) : 0
  if (got < Math.max(LEAST, TIMES * often)) {
    const next = LOOKS.find((h) => h > hours)
    if (next) throw new RetryLater('Nothing special yet', (next - hours) * HOUR)
    return
  }
  const than = often
    ? `${Math.floor(got / often)} times your usual`
    : 'where most of your posts get none'
  await notify(inst, {
    title: 'A post takes off',
    body: `${called(inst, d.post)} has ${got} engagements on ${channels.nameOf(inst, to.channelId)}, ${than}. A good moment to answer its comments.`,
    url: inst.url(`?post=${to.postId}`),
    tag: `takes-off-${to.postId}`,
    about: 'news',
  })
}
