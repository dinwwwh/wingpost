import { and, eq } from 'drizzle-orm'

import type { Instance } from '../../core/instance'
import { RetryLater } from '../../core/jobs'
import { shift } from '../../core/time'
import { ApiError, platform, said } from '../platforms'
import { posts, postTargets } from '../schema'
import { STORY_MS } from './analytics'
import { called } from './audit'
import * as channels from './channels'
import { notify } from './push'
import { repostLater, type ToRepost } from './repost'

const MINUTE = 60_000

/** What follows on a channel once a post is out there, since `out`. */
export function onceOut(
  inst: Instance,
  to: ToRepost,
  post: { repost: number | null; pin: boolean; story: boolean },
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
  if (post.story && p.storyMetrics)
    inst.jobs.enqueue('story.numbers', to, {
      runAt: shift(out, STORY_MS - 30 * MINUTE),
      dedupeKey: `story.numbers:${to.postId}:${to.channelId}`,
    })
  if (p.takenBack)
    inst.jobs.enqueue('post.stays', to, {
      runAt: shift(out, 10 * MINUTE),
      dedupeKey: `stays:${to.postId}:${to.channelId}`,
    })
}

/** Looks whether the platform kept a post it took, and tells the person when it did not. */
export async function lookWhetherItStays(inst: Instance, { postId, channelId }: ToRepost) {
  const here = and(eq(postTargets.postId, postId), eq(postTargets.channelId, channelId))
  const find = () =>
    inst.db
      .select()
      .from(posts)
      .innerJoin(postTargets, eq(postTargets.postId, posts.id))
      .where(and(here, eq(postTargets.status, 'published')))
      .get()
  const r = channels.find(inst, channelId)
  const was = find()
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
  // Deleted here while it was asked.
  const now = find()
  if (!why || !now || now.posts.status === 'deleting') return
  const line = channels.line(channels.nameOf(inst, channelId), why)
  const error = [now.post_targets.error, line].filter(Boolean).join(' ')
  inst.db.update(postTargets).set({ error }).where(here).run()
  inst.audit.add(null, 'post.taken-back', `${line} Post: ${called(inst, now.posts)}`, postId)
  await notify(inst, {
    title: 'A post is out, but not as it should be',
    body: `${called(inst, now.posts)}: ${line}`,
    url: inst.url(`?post=${postId}`),
    tag: `note-${postId}`,
  })
}
