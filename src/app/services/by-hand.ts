import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'

import type { Actor } from '../../core/auth/provider'
import { httpUrl, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { shift } from '../../core/time'
import { shown } from '../../core/words'
import { withoutMarkdown } from '../markdown'
import { cut } from '../platforms/count'
import { posts, postTargets } from '../schema'
import { called, orFile, snip } from './audit'
import * as channels from './channels'
import { linkLater } from './once-out'
import { notify } from './push'
import { toDo, waiting } from './to-do'

// A post on a reminder channel counts as out once the person was told of it, and so does one that
// waits in the platform's app. Its remote id is '' until they say they posted it.
export const waits = (t: { remoteId: string | null }) => t.remoteId === ''
const POSTED = 'by hand'

/** `inApp`: it is in the platform's app already, to be finished there. */
type Due = { id: string; text: string; inApp: boolean }

/** Tells the person that a post is due where only they can post it. */
export function remind(inst: Instance, post: Due, channelId: string) {
  const name = channels.nameOf(inst, channelId)
  inst.audit.add(
    null,
    'post.due',
    `“${snip(orFile(inst, post.id, post.text))}” is due on ${name}, for you to post`,
    post.id,
  )
  void tell(inst, `Time to post on ${name}`, post, channelId)
  tellAgain(inst, { postId: post.id, channelId }, 1)
}

/** One reminder waits at a time: a new one takes the place of the last. */
const tellAgain = (inst: Instance, waiting: Waiting, hours: number) =>
  inst.jobs.enqueue('by-hand.again', waiting, {
    runAt: shift(inst.now(), hours * 3600_000),
    dedupeKey: `by-hand ${waiting.postId} ${waiting.channelId}`,
  })

const tell = (inst: Instance, title: string, { id, text, inApp }: Due, channelId: string) =>
  notify(inst, {
    title,
    body:
      (inApp ? 'It waits in the inbox of the app. ' : '') +
      (cut(withoutMarkdown(text), 160) || (inApp ? '' : 'Open it to share its files.')),
    url: inst.url(`?post=${id}`),
    badge: toDo(inst),
    tag: `by-hand-${id}-${channelId}`,
  }).catch((e) => inst.log.warn('push failed', e))

export type Waiting = { postId: string; channelId: string }
/** An hour later, once, for who missed it. Or the next day, when they asked for that. */
export async function remindAgain(inst: Instance, { postId, channelId }: Waiting) {
  const post = waiting(inst).find((w) => w.id === postId && w.channelId === channelId)
  if (post) await tell(inst, `Still to post on ${post.name}`, post, channelId)
}

const waitsOn = (id: string, channelId: string) =>
  and(
    eq(postTargets.postId, id),
    eq(postTargets.channelId, channelId),
    eq(postTargets.remoteId, ''),
  )
const OVER = 'This post does not wait for you there any more.'

export const pageLink = z
  .string()
  .overwrite(shown)
  .max(2000)
  .refine((s) => !!httpUrl(s), 'Paste the whole link. It starts with https://')

/** Not now: the person is told again at this time tomorrow. */
export function tomorrow(inst: Instance, actor: Actor, id: string, channelId: string) {
  const post = waiting(inst).find((w) => w.id === id && w.channelId === channelId)
  if (!post) throw new UserError(OVER, 'CONFLICT')
  tellAgain(inst, { postId: id, channelId }, 24)
  const what = `Put off posting “${snip(orFile(inst, id, post.text))}” on ${post.name} until tomorrow`
  inst.audit.add(actor, 'post.by-hand', what, id)
  return { ok: true }
}

/** The person posted it there. `url`: where it can be seen. */
export function posted(inst: Instance, actor: Actor, id: string, channelId: string, url?: string) {
  const done = inst.db
    .update(postTargets)
    .set({
      // One that waited in the app: its link is asked for by this, once the platform tells.
      remoteId: sql`coalesce(json_extract(${postTargets.remoteParts}, '$[0]'), ${POSTED})`,
      remoteUrl: url,
      publishedAt: inst.now(),
    })
    .where(waitsOn(id, channelId))
    .returning({ parts: postTargets.remoteParts })
    .get()
  if (!done) throw new UserError(OVER, 'CONFLICT')
  if (done.parts?.length) linkLater(inst, { postId: id, channelId }, inst.now())
  const post = inst.db.select().from(posts).where(eq(posts.id, id)).get()!
  const name = channels.nameOf(inst, channelId)
  inst.audit.add(actor, 'post.by-hand', `Posted ${called(inst, post)} on ${name} by hand`, id)
  return { ok: true }
}

/** Where a post can be seen that the person, or a flow of theirs, put there. */
export function setLink(inst: Instance, actor: Actor, id: string, channelId: string, url: string) {
  const own = ['reminder', 'webhook'].includes(channels.row(inst, channelId).platform)
  const done =
    own &&
    inst.db
      .update(postTargets)
      .set({ remoteUrl: url })
      .where(
        and(
          eq(postTargets.postId, id),
          eq(postTargets.channelId, channelId),
          eq(postTargets.status, 'published'),
          // No id at all: the flow gave no answer, and the person says it went out.
          sql`${postTargets.remoteId} IS NOT ''`,
        ),
      )
      .returning({ id: postTargets.postId })
      .get()
  if (!done) throw new UserError('This post takes no link of yours there.', 'CONFLICT')
  const post = inst.db.select().from(posts).where(eq(posts.id, id)).get()!
  const name = channels.nameOf(inst, channelId)
  inst.audit.add(actor, 'post.by-hand', `Added the link of ${called(inst, post)} on ${name}`, id)
  return { ok: true }
}

/** The person will not post it there. With nowhere else to go, the post is a draft again. */
export function skip(inst: Instance, actor: Actor, id: string, channelId: string) {
  const name = channels.nameOf(inst, channelId)
  const { post, draft } = inst.db.transaction((tx) => {
    const post = tx.select().from(posts).where(eq(posts.id, id)).get()
    const targets = tx.select().from(postTargets).where(eq(postTargets.postId, id)).all()
    if (!post || !targets.some((t) => t.channelId === channelId && waits(t)))
      throw new UserError(OVER, 'CONFLICT')
    const draft = targets.length === 1
    if (draft) {
      tx.update(postTargets)
        .set({
          status: 'pending',
          remoteId: null,
          remoteParts: null,
          publishedAt: null,
          accountId: null,
        })
        .where(waitsOn(id, channelId))
        .run()
      tx.update(posts)
        .set({
          status: 'draft',
          scheduledAt: null,
          publishedAt: null,
          // A new post to the platform: the one it has is not looked for again.
          createdAt: inst.now(),
          updatedAt: inst.now(),
        })
        .where(eq(posts.id, id))
        .run()
    } else tx.delete(postTargets).where(waitsOn(id, channelId)).run()
    return { post, draft }
  })
  inst.audit.add(actor, 'post.by-hand', `Did not post ${called(inst, post)} on ${name}`, id)
  return { draft }
}
