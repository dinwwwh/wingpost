// "Not sure X got the post": a while later it is looked for again, so most settle by themselves.
import { and, eq, inArray } from 'drizzle-orm'

import type { Instance } from '../../core/instance'
import { andList } from '../../core/words'
import { posts, postTargets } from '../schema'
import { called } from './audit'
import * as channels from './channels'
import { itemName } from './lost'
import { row } from './post-rules'
import { findLost, queuePublish } from './posts'
import { notify } from './push'

/**
 * Minutes after it failed. A list there may miss a new post for some minutes, so only after an
 * hour does "not there" mean that it never went out.
 */
const LOOKS = [10, 61, 6 * 60]

type Look = { postId: string; since: number; n: number }

export function lookLater(inst: Instance, postId: string, since = +inst.now(), n = 0) {
  if (LOOKS[n])
    inst.jobs.enqueue('post.look', { postId, since, n } satisfies Look, {
      runAt: new Date(since + LOOKS[n] * 60_000),
      dedupeKey: `look:${postId}`,
      maxAttempts: 1,
    })
}

/** Found: it counts as out, and what is left of its thread follows. Never sent again on its own. */
export async function lookAgain(inst: Instance, { postId, since, n }: Look) {
  const failed = () =>
    row(inst, postId)?.status === 'failed'
      ? inst.db
          .select()
          .from(postTargets)
          .where(and(eq(postTargets.postId, postId), eq(postTargets.status, 'failed')))
          .all()
      : []
  const unsure = failed().filter((t) => t.sending !== null)
  if (!unsure.length) return
  await findLost(inst, postId, true)
  // The person may have settled it meanwhile.
  const now = failed()
  const post = row(inst, postId)
  if (!post || !now.length) return
  if (now.some((t) => t.sending !== null)) lookLater(inst, postId, since, n + 1)
  const settled = unsure.flatMap((was) => {
    const tg = now.find((t) => t.channelId === was.channelId && t.sending === null)
    return tg ? [{ ...tg, out: !!tg.remoteParts?.[was.sending!], item: was.sending! }] : []
  })
  if (!settled.length) return
  const name = (t: { channelId: string }) => channels.namesOf(inst, [t.channelId])[0]
  const found = settled.filter((t) => t.out)
  const none = settled.filter((t) => !t.out)
  const never = new Map(
    none.map((t) => [
      t.channelId,
      `${name(t)} never got ${itemName(inst, post, t, t.item)}. Use Retry to send it.`,
    ]),
  )
  inst.db.transaction((tx) => {
    const where = (id: string) => and(eq(postTargets.postId, postId), eq(postTargets.channelId, id))
    for (const [id, error] of never) tx.update(postTargets).set({ error }).where(where(id)).run()
    if (found.length)
      tx.update(postTargets)
        .set({ status: 'pending', error: null })
        .where(
          and(
            eq(postTargets.postId, postId),
            inArray(
              postTargets.channelId,
              found.map((t) => t.channelId),
            ),
          ),
        )
        .run()
    tx.update(posts)
      .set({
        updatedAt: inst.now(),
        ...(found.length
          ? { status: 'scheduled', failReason: null }
          : {
              failReason: now
                .map((t) =>
                  channels.line(name(t), never.get(t.channelId) ?? t.error ?? 'Not sent.'),
                )
                .join('\n'),
            }),
      })
      .where(eq(posts.id, postId))
      .run()
    // Finished as any other: it gets its link there, and one that repeats goes on.
    if (found.length) queuePublish(inst, postId, inst.now(), true)
  })
  await notify(inst, {
    title: none.length ? 'A post never went out' : 'A post is out after all',
    body: [
      ...(found.length ? [`${called(inst, post)} is on ${andList(found.map(name))}.`] : []),
      ...never.values(),
    ].join(' '),
    url: inst.url(`?post=${postId}`),
    // In place of the one that said it failed.
    tag: `fail-${postId}`,
  })
}
