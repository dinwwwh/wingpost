import { and, asc, eq, ne } from 'drizzle-orm'

import type { Actor } from '../../core/auth/provider'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { shift } from '../../core/time'
import { cut } from '../platforms/count'
import { channels as channelTable, posts, postTargets } from '../schema'
import { snip } from './audit'
import * as channels from './channels'
import { notify } from './push'

// A post on a reminder channel counts as out once the person was told of it. Its remote id is ''
// until they say they posted it.
export const waits = (t: { remoteId: string | null }) => t.remoteId === ''
const POSTED = 'by hand'

/** Tells the person that a post is due where only they can post it. */
export function remind(inst: Instance, post: { id: string; text: string }, channelId: string) {
  const name = channels.nameOf(inst, channelId)
  inst.audit.add(
    null,
    'post.due',
    `“${snip(post.text)}” is due on ${name}, for you to post`,
    post.id,
  )
  void tell(inst, `Time to post on ${name}`, post, channelId)
  inst.jobs.enqueue('by-hand.again', { postId: post.id, channelId } satisfies Waiting, {
    runAt: shift(inst.now(), 3600_000),
  })
}

const tell = (
  inst: Instance,
  title: string,
  { id, text }: { id: string; text: string },
  channelId: string,
) =>
  notify(inst, {
    title,
    body: cut(text, 160) || 'Open it to share its files.',
    url: inst.url(`?post=${id}`),
    tag: `by-hand-${id}-${channelId}`,
  }).catch((e) => inst.log.warn('push failed', e))

export type Waiting = { postId: string; channelId: string }
/** An hour later, once: for who missed it. */
export async function remindAgain(inst: Instance, { postId, channelId }: Waiting) {
  const post = waiting(inst).find((w) => w.id === postId && w.channelId === channelId)
  if (post) await tell(inst, `Still to post on ${post.name}`, post, channelId)
}

/** The posts that wait for the person, the oldest first. */
export function waiting(inst: Instance) {
  return inst.db
    .select({
      id: posts.id,
      channelId: postTargets.channelId,
      text: posts.text,
      name: channelTable.accountName,
    })
    .from(postTargets)
    .innerJoin(posts, eq(posts.id, postTargets.postId))
    .innerJoin(channelTable, eq(channelTable.id, postTargets.channelId))
    .where(and(eq(postTargets.remoteId, ''), ne(posts.status, 'deleting')))
    .orderBy(asc(postTargets.publishedAt))
    .all()
    .map((w) => ({ ...w, text: snip(w.text) }))
}

/** The person posted it there. */
export function posted(inst: Instance, actor: Actor, id: string, channelId: string) {
  const done = inst.db
    .update(postTargets)
    .set({ remoteId: POSTED, publishedAt: inst.now() })
    .where(
      and(
        eq(postTargets.postId, id),
        eq(postTargets.channelId, channelId),
        eq(postTargets.remoteId, ''),
      ),
    )
    .returning({ id: postTargets.postId })
    .get()
  if (!done) throw new UserError('This post does not wait for you there any more.', 'CONFLICT')
  const post = inst.db.select({ text: posts.text }).from(posts).where(eq(posts.id, id)).get()!
  const name = channels.nameOf(inst, channelId)
  inst.audit.add(actor, 'post.by-hand', `Posted “${snip(post.text)}” on ${name} by hand`, id)
  return { ok: true }
}
