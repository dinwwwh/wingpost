import { and, eq } from 'drizzle-orm'

import type { Actor } from '../../core/auth/provider'
import type { Instance } from '../../core/instance'
import { PermanentError, RetryLater } from '../../core/jobs'
import { shift } from '../../core/time'
import {
  ApiError,
  AuthExpiredError,
  isRetryable,
  platform,
  type PlatformCtx,
  said,
} from '../platforms'
import { posts, postTargets } from '../schema'
import { called } from './audit'
import * as channels from './channels'
import { get, missed } from './post-list'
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

/** The post and where it is out, while something is still to be done with it there. */
export function outOn(inst: Instance, { postId, channelId }: ToRepost) {
  const found = inst.db
    .select()
    .from(posts)
    .innerJoin(postTargets, eq(postTargets.postId, posts.id))
    .where(and(eq(posts.id, postId), eq(postTargets.channelId, channelId)))
    .get()
  const r = channels.find(inst, channelId)
  // Deleted, or the channel removed or moved to another account since.
  if (!found || found.posts.status === 'deleting' || !r?.enabled) return
  const { remoteId, repostId } = found.post_targets
  if (!remoteId || channels.fromOther(inst, r, found.post_targets)) return
  return { post: found.posts, remoteId, repostId, r, out: found.post_targets.publishedAt }
}

/** The same, unless its repost was taken off since. */
function due(inst: Instance, to: ToRepost) {
  const d = outOn(inst, to)
  return d?.post.repost ? d : undefined
}

/** What a job throws when a platform refuses: whether and when it is tried again. */
export function jobError(inst: Instance, ctx: PlatformCtx, e: unknown) {
  const msg = said(e, ctx.log)
  if (e instanceof AuthExpiredError) channels.markExpired(inst, ctx, msg)
  if (!isRetryable(e)) return new PermanentError(msg)
  const wait = e instanceof ApiError && e.retryAfterMs
  return wait ? new RetryLater(msg, wait) : new Error(msg)
}

/**
 * Reposts it. Asked twice (its answer was lost), it is still one repost: most platforms see to
 * that. Where it is a post of its own, it is asked for once.
 */
export async function repost(inst: Instance, to: ToRepost) {
  const d = due(inst, to)
  if (!d) return
  const name = channels.nameOf(inst, to.channelId)
  const what = `${called(inst, d.post)} on ${name}`
  // The server was off for days, or this is an old backup: they would all go out at once.
  if (d.out && missed(inst, shift(d.out, d.post.repost! * HOUR))) {
    const why = `Did not repost ${what}: its time was over a day ago`
    return inst.audit.add(null, 'post.repost.late', why, to.postId)
  }
  const ctx = channels.ctxOf(inst, d.r)
  const p = platform(d.r.platform)
  const made = (repostId: string | null) =>
    p.repostIsPost &&
    inst.db
      .update(postTargets)
      .set({ repostId })
      .where(and(eq(postTargets.postId, to.postId), eq(postTargets.channelId, to.channelId)))
      .run()
  if (d.repostId) return
  const unsure = `${p.name} did not answer, so it may be reposted all the same. Look on ${p.name}.`
  if (d.repostId === '') throw new PermanentError(unsure)
  made('')
  try {
    const id = await p.repost!(ctx, d.remoteId, d.post.visibility)
    if (p.repostIsPost) made(id as string)
  } catch (e) {
    if (p.repostIsPost && !channels.answered(e)) {
      said(e, ctx.log)
      throw new PermanentError(unsure)
    }
    made(null)
    // Reposted on an earlier try or by hand, or deleted there: nothing left to do.
    if (
      e instanceof ApiError &&
      (e.status === 404 || (!p.repostIsPost && /already/i.test(e.message)))
    )
      return
    throw jobError(inst, ctx, e)
  }
  inst.audit.add(null, 'post.repost', `Reposted ${what}`, to.postId)
}

/** No more tries: says so. */
export function repostFailed(inst: Instance, to: ToRepost, why: string) {
  const d = due(inst, to)
  if (!d) return
  const line = channels.line(channels.nameOf(inst, to.channelId), why)
  inst.audit.add(
    null,
    'post.repost.failed',
    `Could not repost ${called(inst, d.post)}. ${line}`,
    to.postId,
  )
  notify(inst, {
    title: 'A post was not reposted',
    body: `${called(inst, d.post)}: ${line}`,
    url: inst.url(`?post=${to.postId}`),
    tag: `repost-${to.postId}`,
  }).catch(() => {})
}

/** A post that is out is not reposted after all. */
export function cancelRepost(inst: Instance, actor: Actor, id: string) {
  const post = get(inst, id)
  if (!post.repost) return post
  inst.db.update(posts).set({ repost: null, updatedAt: inst.now() }).where(eq(posts.id, id)).run()
  inst.audit.add(actor, 'post.repost.off', `Took the repost off ${called(inst, post)}`, id)
  return get(inst, id)
}
