import { and, desc, isNotNull, max, sql } from 'drizzle-orm'

import type { Instance } from '../../core/instance'
import { tagsIn } from '../platforms/count'
import { posts, postTargets } from '../schema'
import { onChannels } from './post-list'

/**
 * The hashtags of your newest posts on these channels, those on most of them first, each as last
 * written. Not those of another client.
 */
export function used(inst: Instance, on: string[]) {
  const rows = inst.db
    .select({
      text: posts.text,
      // What single channels got instead.
      others: sql<
        string | null
      >`(SELECT group_concat(${postTargets.textOverride}, char(10)) FROM ${postTargets} WHERE ${postTargets.postId} = ${posts.id})`,
      thread: posts.thread,
      comment: posts.firstComment,
    })
    .from(posts)
    .where(on.length ? onChannels(inst, on) : undefined)
    .orderBy(desc(posts.updatedAt))
    .limit(500)
    .all()
  const tags = new Map<string, { tag: string; posts: number }>()
  for (const p of rows) {
    const words = [p.text, p.others ?? '', ...p.thread, p.comment ?? '']
    const own = new Map(words.flatMap(tagsIn).map((tag) => [tag.toLowerCase(), tag]))
    for (const [key, tag] of own) {
      const it = tags.get(key)
      if (it) it.posts++
      else tags.set(key, { tag, posts: 1 })
    }
  }
  return [...tags.values()]
    .toSorted((a, b) => b.posts - a.posts)
    .slice(0, 300)
    .map((x) => x.tag)
}

/** The topics on Threads last given to posts on these channels. */
export const topics = (inst: Instance, on: string[]) =>
  inst.db
    .select({ topic: sql<string>`${posts.topic}` })
    .from(posts)
    .where(and(isNotNull(posts.topic), onChannels(inst, on)))
    .groupBy(posts.topic)
    .orderBy(desc(max(posts.updatedAt)))
    .limit(6)
    .all()
    .map((x) => x.topic)
