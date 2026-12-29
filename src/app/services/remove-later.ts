import { and, eq, inArray, sql } from 'drizzle-orm'

import type { Actor } from '../../core/auth/provider'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { posts, postTargets } from '../schema'
import { called } from './audit'
import { get } from './post-list'
import { takeAway } from './posts'
import { repeatLater } from './repeat'

const HOUR = 3600_000

/**
 * Deletes the posts whose time is over, as if the person had pressed Delete. It counts from the last
 * channel a post went out on. One still to go out somewhere waits for that.
 */
export async function removeDue(inst: Instance) {
  const due = inst.db
    .select({ id: posts.id, repeat: posts.repeat })
    .from(posts)
    .innerJoin(postTargets, eq(postTargets.postId, posts.id))
    // A story is gone after a day by itself.
    .where(and(inArray(posts.status, ['published', 'failed']), eq(posts.story, false)))
    .groupBy(posts.id)
    .having(sql`max(${postTargets.publishedAt}) + ${posts.removeAfter} * ${HOUR} <= ${+inst.now()}`)
    .all()
  for (const { id, repeat } of due) {
    // It failed somewhere, so it still repeats itself: a copy does from now on.
    if (repeat) repeatLater(inst, id)
    takeAway(inst, null, get(inst, id))
  }
}

/** A post that is out stays after all. */
export function cancelRemove(inst: Instance, actor: Actor, id: string) {
  const post = get(inst, id)
  if (post.status === 'deleting') throw new UserError('It is being deleted already.', 'CONFLICT')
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
