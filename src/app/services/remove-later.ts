import { eq } from 'drizzle-orm'

import type { Actor } from '../../core/auth/provider'
import type { Instance } from '../../core/instance'
import { RetryLater } from '../../core/jobs'
import { shift } from '../../core/time'
import { posts } from '../schema'
import { called } from './audit'
import { get } from './post-list'
import { row } from './post-rules'
import { takeAway } from './posts'
import { repeatLater } from './repeat'

const HOUR = 3600_000

/** Once a post is out on a channel, since `out`: queues its delete, if it is not to stay. The last channel counts. */
export function removeLater(inst: Instance, postId: string, hours: number | null, out: Date) {
  if (!hours) return
  inst.jobs.enqueue(
    'post.remove',
    { postId },
    {
      runAt: shift(out, hours * HOUR),
      dedupeKey: `remove:${postId}`,
    },
  )
}

/** Its time is over: it is deleted as if the person had pressed Delete, also where the rest never went out. */
export async function removeNow(inst: Instance, postId: string) {
  const post = row(inst, postId)
  // Deleted, or to stay, since.
  if (!post?.removeAfter || post.status === 'deleting') return
  if (post.status === 'publishing') throw new RetryLater('It is going out right now', 60_000)
  // It failed somewhere, so it still repeats itself: a copy does from now on.
  if (post.repeat) repeatLater(inst, postId)
  takeAway(inst, null, get(inst, postId))
}

/** A post that is out stays after all. */
export function cancelRemove(inst: Instance, actor: Actor, id: string) {
  const post = get(inst, id)
  if (!post.removeAfter) return post
  inst.db
    .update(posts)
    .set({ removeAfter: null, updatedAt: inst.now() })
    .where(eq(posts.id, id))
    .run()
  inst.audit.add(
    actor,
    'post.remove.off',
    `Kept ${called(inst, post)}: it is not deleted later`,
    id,
  )
  return get(inst, id)
}
