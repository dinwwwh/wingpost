import { and, asc, count, eq, inArray, ne, sql } from 'drizzle-orm'

import type { Instance } from '../../core/instance'
import { channels, inbox, posts, postTargets } from '../schema'

/** Open conversations with an unread reply. Counted in SQL: `state` asks on every refresh. */
export function unreadCount(inst: Instance): number {
  // Only conversations with an unread reply are read (an index keeps them), not the whole inbox.
  const unread = inst.db
    .select({ key: inbox.threadKey })
    .from(inbox)
    .where(sql`${inbox.mine} = 0 AND ${inbox.read} = 0`)
  const threads = inst.db
    .select({ key: inbox.threadKey })
    .from(inbox)
    .where(inArray(inbox.threadKey, unread))
    .groupBy(inbox.threadKey)
    .having(sql`MIN(${inbox.done}) = 0`)
    .as('t')
  return inst.db.select({ n: count() }).from(threads).get()!.n
}

/** The posts that wait for the person, the oldest first. */
export function waiting(inst: Instance) {
  return inst.db
    .select({
      id: posts.id,
      channelId: postTargets.channelId,
      text: sql<string>`coalesce(${postTargets.textOverride}, ${posts.text})`,
      name: channels.accountName,
      /** It is in the platform's app already, to be finished there. */
      inApp: sql<boolean>`coalesce(json_array_length(${postTargets.remoteParts}), 0) > 0`.mapWith(
        Boolean,
      ),
    })
    .from(postTargets)
    .innerJoin(posts, eq(posts.id, postTargets.postId))
    .innerJoin(channels, eq(channels.id, postTargets.channelId))
    .where(and(eq(postTargets.remoteId, ''), ne(posts.status, 'deleting')))
    .orderBy(asc(postTargets.publishedAt))
    .all()
}

/** What the app icon counts: conversations to read, and posts to post by hand. */
export const toDo = (inst: Instance) => unreadCount(inst) + waiting(inst).length
