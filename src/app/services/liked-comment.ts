import { eq } from 'drizzle-orm'

import type { Actor } from '../../core/auth/provider'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { RetryLater } from '../../core/jobs'
import { shift } from '../../core/time'
import { LIKES_DAYS } from '../liked'
import { platform } from '../platforms'
import { posts } from '../schema'
import { numbersOf } from './analytics'
import { called } from './audit'
import * as channels from './channels'
import { comment, isCommenting } from './comment'
import { get } from './post-list'
import { notify } from './push'
import { outOn, type ToRepost } from './repost'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** Once a post is out on a channel, since `out`: looks there for its likes, until its comment may follow. */
export const commentOnceLiked = (inst: Instance, to: ToRepost, out: Date) =>
  inst.jobs.enqueue('post.liked', to, {
    runAt: shift(out, 30 * MINUTE),
    dedupeKey: `liked:${to.postId}:${to.channelId}`,
    maxAttempts: 50,
  })

/** Where the comment still waits, unless it was taken off or another one took its place. */
function waiting(inst: Instance, to: ToRepost) {
  const d = outOn(inst, to)
  const plan = d?.post.likedComment
  const { firstComment } = d?.post ?? {}
  if (!plan || !d?.out || (firstComment && firstComment !== plan.text)) return
  const age = +inst.now() - +d.out
  return age < LIKES_DAYS * 24 * HOUR ? { ...d, plan, age } : undefined
}

/** Adds the comment if the post has its likes by now, else looks again later: less often as it gets older. */
export async function lookAtLikes(inst: Instance, to: ToRepost) {
  const was = waiting(inst, to)
  if (!was) return
  const likes = (await numbersOf(inst, to))?.likes ?? 0
  // Taken off, or changed, while the likes were asked for.
  const d = waiting(inst, to)
  if (!d) return
  if (likes < d.plan.likes) {
    const paid = platform(d.r.platform).likesCost
    const wait = d.age < 6 * HOUR ? 30 * MINUTE : d.age < 24 * HOUR ? HOUR : 3 * HOUR
    throw new RetryLater('Not enough likes yet', paid ? Math.max(wait, 2 * HOUR) : wait)
  }
  // On another channel, at this moment.
  if (isCommenting(to.postId)) throw new RetryLater('Its comment is being sent elsewhere', MINUTE)
  const { failed } = await comment(inst, null, {
    id: to.postId,
    channels: [to.channelId],
    text: d.plan.text,
  }).catch((e) => {
    if (!(e instanceof UserError)) throw e
    return { failed: [{ error: errMsg(e), again: false }] }
  })
  const [no] = failed
  if (!no) return
  if (no.again) throw new RetryLater(no.error, 30 * MINUTE)
  notAdded(inst, to, no.error)
}

/** It is not tried again: says so. */
function notAdded(inst: Instance, to: ToRepost, why: string) {
  const d = waiting(inst, to)
  if (!d) return
  const failed = [...(d.plan.failed ?? []), to.channelId]
  inst.db
    .update(posts)
    .set({ likedComment: { ...d.plan, failed } })
    .where(eq(posts.id, to.postId))
    .run()
  const post = called(inst, d.post)
  const line = channels.line(channels.nameOf(inst, to.channelId), why)
  inst.audit.add(
    null,
    'post.liked.failed',
    `Could not add the comment to ${post}. ${line}`,
    to.postId,
  )
  notify(inst, {
    title: 'A post has its likes, but not its comment',
    body: `${post}: ${line}`,
    url: inst.url(`?post=${to.postId}`),
    tag: `liked-${to.postId}`,
  }).catch(() => {})
}

/** A post that is out gets no comment by itself after all. */
export function cancelLikedComment(inst: Instance, actor: Actor, id: string) {
  const post = get(inst, id)
  if (!post.likedComment) return post
  inst.db
    .update(posts)
    .set({ likedComment: null, updatedAt: inst.now() })
    .where(eq(posts.id, id))
    .run()
  inst.audit.add(
    actor,
    'post.liked.off',
    `Called off the comment that ${called(inst, post)} was to get once it is liked`,
    id,
  )
  return get(inst, id)
}
