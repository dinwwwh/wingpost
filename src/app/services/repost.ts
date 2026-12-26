import { and, eq } from 'drizzle-orm'

import type { Instance } from '../../core/instance'
import { PermanentError, RetryLater } from '../../core/jobs'
import { shift } from '../../core/time'
import { ApiError, AuthExpiredError, isRetryable, platform, said } from '../platforms'
import { posts, postTargets } from '../schema'
import { snip } from './audit'
import * as channels from './channels'
import { notify } from './push'

export type ToRepost = { postId: string; channelId: string }

const HOUR = 3600_000

/** Once a post is out on a channel, since `out`: queues its repost there, if it is to have one. */
export function repostLater(inst: Instance, to: ToRepost, hours: number | null, out: Date) {
  if (!hours || !platform(channels.row(inst, to.channelId).platform).repost) return
  inst.jobs.enqueue('post.repost', to, {
    runAt: shift(out, hours * HOUR),
    dedupeKey: `repost:${to.postId}:${to.channelId}`,
    maxAttempts: 8,
  })
}

/** The post and where it is out, while it still is to be reposted there. */
function due(inst: Instance, { postId, channelId }: ToRepost) {
  const found = inst.db
    .select()
    .from(posts)
    .innerJoin(postTargets, eq(postTargets.postId, posts.id))
    .where(and(eq(posts.id, postId), eq(postTargets.channelId, channelId)))
    .get()
  const r = channels.find(inst, channelId)
  // Deleted, its repost taken off, or the channel removed or moved to another account since.
  if (!found?.posts.repost || found.posts.status === 'deleting' || !r?.enabled) return
  const { remoteId } = found.post_targets
  if (!remoteId || channels.fromOther(inst, r, found.post_targets)) return
  return { post: found.posts, remoteId, r }
}

/** Reposts it. Asked twice (its answer was lost), it is still one repost: each platform sees to that. */
export async function repost(inst: Instance, to: ToRepost) {
  const d = due(inst, to)
  if (!d) return
  const ctx = channels.ctxOf(inst, d.r)
  try {
    await platform(d.r.platform).repost!(ctx, d.remoteId)
  } catch (e) {
    // Reposted on an earlier try or by hand, or deleted there: nothing left to do.
    if (e instanceof ApiError && (e.status === 404 || /already/i.test(e.message))) return
    const msg = said(e, ctx.log)
    if (e instanceof AuthExpiredError) channels.markExpired(inst, ctx, msg)
    if (!isRetryable(e)) throw new PermanentError(msg)
    const wait = e instanceof ApiError && e.retryAfterMs
    throw wait ? new RetryLater(msg, wait) : new Error(msg)
  }
  inst.audit.add(
    null,
    'post.repost',
    `Reposted “${snip(d.post.text)}” on ${channels.nameOf(inst, to.channelId)}`,
    to.postId,
  )
}

/** No more tries: says so. */
export function repostFailed(inst: Instance, to: ToRepost, why: string) {
  const d = due(inst, to)
  if (!d) return
  const line = channels.line(channels.nameOf(inst, to.channelId), why)
  inst.audit.add(
    null,
    'post.repost.failed',
    `Could not repost “${snip(d.post.text)}”. ${line}`,
    to.postId,
  )
  notify(inst, {
    title: 'A post was not reposted',
    body: `${line} Post: “${snip(d.post.text)}”`,
    url: inst.url(`?post=${to.postId}`),
    tag: `repost-${to.postId}`,
  }).catch(() => {})
}
