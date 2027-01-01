import { and, eq } from 'drizzle-orm'

import type { Instance } from '../../core/instance'
import { type JobRow, RetryLater } from '../../core/jobs'
import { shift } from '../../core/time'
import { ApiError, platform, said } from '../platforms'
import { posts, postTargets } from '../schema'
import { STORY_MS } from './analytics'
import { called } from './audit'
import * as channels from './channels'
import { commentOnceLiked } from './liked-comment'
import { notify } from './push'
import { repostLater, type ToRepost } from './repost'
import { watchIt } from './takes-off'

const MINUTE = 60_000

/** What follows on a channel once a post is out there, since `out`. */
export function onceOut(
  inst: Instance,
  to: ToRepost,
  post: { repost: number | null; pin: boolean; story: boolean; likedComment: object | null },
  out: Date,
) {
  const r = channels.find(inst, to.channelId)
  if (!r) return // removed since
  const p = platform(r.platform)
  repostLater(inst, to, post.repost, out)
  if (post.pin && p.pin && !post.story)
    inst.jobs.enqueue('post.pin', to, {
      runAt: out,
      dedupeKey: `pin:${to.postId}:${to.channelId}`,
      maxAttempts: 8,
    })
  if (post.likedComment && channels.countsLikes(inst, r)) commentOnceLiked(inst, to, out)
  if (post.story && p.storyMetrics)
    inst.jobs.enqueue('story.numbers', to, {
      runAt: shift(out, STORY_MS - 30 * MINUTE),
      dedupeKey: `story.numbers:${to.postId}:${to.channelId}`,
    })
  if (!post.story) watchIt(inst, to, out)
  if (p.takenBack)
    inst.jobs.enqueue('post.stays', to, {
      runAt: shift(out, 10 * MINUTE),
      dedupeKey: `stays:${to.postId}:${to.channelId}`,
    })
  if (p.lateLink) linkLater(inst, to, out)
}

/** Asks for the link of a post that the platform names only some minutes after `out`. */
export const linkLater = (inst: Instance, to: ToRepost, out: Date) =>
  inst.jobs.enqueue('post.link', to, {
    runAt: shift(out, 5 * MINUTE),
    dedupeKey: `link:${to.postId}:${to.channelId}`,
    maxAttempts: 8,
  })

const at = ({ postId, channelId }: ToRepost) =>
  and(eq(postTargets.postId, postId), eq(postTargets.channelId, channelId))
/** The post, while it is out there. */
const find = (inst: Instance, to: ToRepost) =>
  inst.db
    .select()
    .from(posts)
    .innerJoin(postTargets, eq(postTargets.postId, posts.id))
    .where(and(at(to), eq(postTargets.status, 'published')))
    .get()

/** Writes under a post that is out what is wrong with it there, and tells the person. */
async function tell(inst: Instance, to: ToRepost, title: string, why: string) {
  // Deleted here while it was asked.
  const now = find(inst, to)
  if (!now || now.posts.status === 'deleting') return
  const line = channels.line(channels.nameOf(inst, to.channelId), why)
  const error = [now.post_targets.error, line].filter(Boolean).join(' ')
  inst.db.update(postTargets).set({ error }).where(at(to)).run()
  const post = called(inst, now.posts)
  inst.audit.add(null, 'post.taken-back', `${line} Post: ${post}`, to.postId)
  await notify(inst, {
    title,
    body: `${post}: ${line}`,
    url: inst.url(`?post=${to.postId}`),
    tag: `note-${to.postId}`,
  })
}

/** Asks for the id and link of a post that the platform had not named yet when it took it. */
export async function askLink(inst: Instance, to: ToRepost, job: JobRow) {
  const r = channels.find(inst, to.channelId)
  const found = find(inst, to)
  const was = found?.post_targets
  const made = was?.remoteParts?.[0] ?? was?.remoteId
  if (!r?.enabled || !made || was!.remoteUrl || channels.fromOther(inst, r, was!)) return
  const ctx = channels.ctxOf(inst, r)
  const got = await platform(r.platform).lateLink!(ctx, made)
  /** In the app, until the person posts it: that may take them a day. */
  const waits = was!.remoteId === ''
  if (got && typeof got !== 'string') {
    const set = { remoteId: got.id, remoteUrl: got.url, ...(waits && { publishedAt: inst.now() }) }
    // Not one the person took back meanwhile.
    const same = and(at(to), eq(postTargets.remoteId, was!.remoteId!))
    inst.db.update(postTargets).set(set).where(same).run()
  }
  // One only its owner or friends see never gets a link.
  else if (job.attempts < (waits ? 14 : 5))
    throw new RetryLater('No link yet', job.attempts * (waits ? 15 : 10) * MINUTE)
  else if (got && !found!.posts.finish) await tell(inst, to, 'A post may not be out', got)
}

/** Looks whether the platform kept a post it took, and tells the person when it did not. */
export async function lookWhetherItStays(inst: Instance, to: ToRepost) {
  const r = channels.find(inst, to.channelId)
  const was = find(inst, to)
  const id = was?.post_targets.remoteId
  if (!r?.enabled || !id || channels.fromOther(inst, r, was.post_targets)) return
  const ctx = channels.ctxOf(inst, r)
  const shown = was.posts.visibility !== 'private'
  const why = await platform(r.platform).takenBack!(ctx, id, shown).catch((e) => {
    // Deleted there by the person.
    if (e instanceof ApiError && e.status === 404) return null
    throw new Error(said(e, ctx.log))
  })
  if (why === undefined) throw new RetryLater('Not known yet', 60 * MINUTE)
  if (why) await tell(inst, to, 'A post is out, but not as it should be', why)
}
