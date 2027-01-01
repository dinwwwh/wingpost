import { and, eq, inArray } from 'drizzle-orm'

import { BRAND } from '../../brand'
import type { Actor } from '../../core/auth/provider'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { type JobRow, RetryLater } from '../../core/jobs'
import { shift } from '../../core/time'
import { andList } from '../../core/words'
import { ApiError, AuthExpiredError, isRetryable, platformFor, said } from '../platforms'
import { posts, postTargets, type Takedown } from '../schema'
import { auditPost, called } from './audit'
import * as channels from './channels'
import { find as findLost, foundAs, itemName } from './lost'
import { get as getPost, type PostDTO } from './post-list'
import { row as postRow } from './post-rules'
import { ATTEMPTS } from './posts'
import { notify } from './push'

// A deleted post that is out somewhere is taken down there first, in a background job that goes
// on after a restart. It stays here, marked "deleting", until every channel is done, so a post
// that could not be taken down is never lost from sight.

type TargetRow = typeof postTargets.$inferSelect

/** Out on its channel, or may be: a part has a remote id, or a send never heard back. */
export const isLive = (t: TargetRow) =>
  !!t.remoteId || !!t.remoteParts?.some(Boolean) || t.sending != null

export const queue = (inst: Instance, postId: string) =>
  inst.jobs.enqueue(
    'post.takedown',
    { postId },
    { dedupeKey: `takedown:${postId}`, maxAttempts: ATTEMPTS },
  )

/** A story shows for 24 hours. */
const STORY_MS = 86400_000

const where = (postId: string, channelId: string) =>
  and(eq(postTargets.postId, postId), eq(postTargets.channelId, channelId))

/**
 * Puts back the job of a post left deleting with channels still to do (stopped before its job was
 * queued), when the server starts.
 */
export function resume(inst: Instance) {
  const ids = inst.db
    .selectDistinct({ id: postTargets.postId })
    .from(postTargets)
    .innerJoin(posts, eq(posts.id, postTargets.postId))
    .where(and(eq(posts.status, 'deleting'), eq(postTargets.takedown, 'pending')))
    .all()
  for (const { id } of ids) queue(inst, id)
}

/** The channel is signed in again: the deletes that failed there go on by themselves. */
export function signedIn(inst: Instance, channelId: string) {
  const ids = inst.db
    .update(postTargets)
    .set({ takedown: 'pending', error: null })
    .where(and(eq(postTargets.channelId, channelId), eq(postTargets.takedown, 'failed')))
    .returning({ id: postTargets.postId })
    .all()
  for (const { id } of ids) queue(inst, id)
}

// Runs for one post go one after another: a Try again never races a run still going.
const runs = new WeakMap<Instance, Map<string, Promise<unknown>>>()

/** Job handler for "post.takedown": takes the post down on each channel still to do. */
export function run(inst: Instance, postId: string, job: JobRow) {
  const m = runs.get(inst) ?? runs.set(inst, new Map()).get(inst)!
  const next = (m.get(postId) ?? Promise.resolve())
    .catch(() => {})
    .then(() => runOnce(inst, postId, job))
  m.set(postId, next)
  void next.catch(() => {}).then(() => m.get(postId) === next && m.delete(postId))
  return next
}

/** Said of a post that a platform would not delete in time, so it was replaced. */
const replacedNote = (name: string) =>
  `${name} lets ${BRAND.name} delete posts for 48 hours only, so its words and files were replaced with “Removed”.`

async function runOnce(inst: Instance, postId: string, job: JobRow) {
  const post = postRow(inst, postId)
  if (post?.status !== 'deleting') return
  const todo = inst.db
    .select()
    .from(postTargets)
    .where(and(eq(postTargets.postId, postId), eq(postTargets.takedown, 'pending')))
    .all()
  // The queue gives up after maxAttempts tries, or twice as many runs counting waits.
  const last = job.attempts - job.waits >= job.maxAttempts || job.attempts >= job.maxAttempts * 2
  // Channels that can pass with time try again; how long the longest of them must wait.
  const again: string[] = []
  let wait = 0
  await Promise.all(
    todo.map(async (tg) => {
      const set = (v: Partial<TargetRow>) =>
        inst.db.update(postTargets).set(v).where(where(postId, tg.channelId)).run()
      const byHand = (why: string) => set({ takedown: 'manual', error: why })
      const at = tg.publishedAt ?? post.publishedAt ?? post.updatedAt
      // A story is gone by itself after a day.
      if (post.story && at < shift(inst.now(), -STORY_MS))
        return set({ takedown: 'done', error: null })
      const r = channels.find(inst, tg.channelId)
      if (!r) return byHand(`The channel was removed, so ${BRAND.name} cannot reach the post.`)
      const p = platformFor(r.platform, post)
      if (!p.remove)
        return byHand(p.noRemove ?? `${p.name} does not let ${BRAND.name} delete posts.`)
      if (channels.fromOther(inst, r, tg))
        return byHand(
          `It went out from the account this channel had before, so ${BRAND.name} cannot delete it.`,
        )
      const ctx = channels.ctxOf(inst, r)
      const note = replacedNote(p.name)
      // Kept with each part, so a restart still says so.
      let replaced = tg.error === note
      try {
        // A part whose answer never came may be out all the same: ask, if the platform can tell.
        while (tg.sending != null) {
          const id = await findLost(inst, ctx, post, tg).catch((e) => {
            if (isRetryable(e) || e instanceof AuthExpiredError) throw e
          })
          if (id === undefined) break
          const v = id ? foundAs(inst, post, tg, id, r.accountId) : { sending: null }
          set(v)
          Object.assign(tg, v)
        }
        // A repost that is a post of its own would stay, with nothing in it.
        if (tg.repostId) {
          await p.remove(ctx, { id: tg.repostId, i: 0, first: tg.repostId, at, alone: false })
          set({ repostId: null })
        }
        // Each part as it is taken down leaves the list, so a restart goes on from where it was.
        const ids = [...(tg.remoteParts ?? (tg.remoteId ? [tg.remoteId] : []))]
        const first = ids[0] ?? tg.remoteId ?? ''
        for (let i = ids.length - 1; i >= 0; i--) {
          if (
            ids[i] &&
            (await p.remove(ctx, { id: ids[i], i, first, at, alone: post.story })) === 'replaced'
          )
            replaced = true
          set({ remoteParts: ids.slice(0, i), ...(replaced && { error: note }) })
        }
      } catch (e) {
        const msg = said(e, ctx.log)
        if (e instanceof AuthExpiredError) channels.markExpired(inst, ctx, msg)
        if (!last && isRetryable(e)) {
          again.push(msg)
          if (e instanceof ApiError) wait = Math.max(wait, e.retryAfterMs ?? 0)
          return set({ error: replaced ? note : msg })
        }
        return set({ takedown: 'failed', error: msg })
      }
      // Only the person can look for it.
      if (tg.sending != null)
        return byHand(
          `${BRAND.name} cannot tell whether ${itemName(inst, post, tg, tg.sending)} is out. If you see it on ${p.name}, delete it there.`,
        )
      if (tg.repostId === '')
        return byHand(
          `${BRAND.name} cannot tell whether its repost is out. If you see it on ${p.name}, delete it there.`,
        )
      set({ takedown: 'done', error: replaced ? note : null })
    }),
  )
  if (again.length) {
    const msg = again.join('\n')
    throw wait ? new RetryLater(msg, wait) : new Error(msg)
  }
  finish(inst, postId)
}

/**
 * After the person pressed Delete again: the channels that failed are tried again, or with
 * `byHand`, those that failed or must be done by hand count as taken down. True once deleted.
 */
export function again(inst: Instance, actor: Actor, p: PostDTO, byHand: boolean): boolean {
  const left = p.targets.filter((t) => t.takedown === 'failed' || t.takedown === 'manual')
  const ids = left.filter((t) => byHand || t.takedown === 'failed').map((t) => t.channelId)
  // Still going: its job goes on (queued again, in case it was lost).
  if (!byHand && p.targets.some((t) => t.takedown === 'pending')) queue(inst, p.id)
  if (!ids.length) {
    if (left.length)
      throw new UserError(
        `Delete it on ${names(inst, left)} yourself, then say it is done.`,
        'CONFLICT',
      )
    return false
  }
  inst.db
    .update(postTargets)
    .set({ takedown: byHand ? 'hand' : 'pending', ...(byHand ? {} : { error: null }) })
    .where(and(eq(postTargets.postId, p.id), inArray(postTargets.channelId, ids)))
    .run()
  const on = andList(channels.namesOf(inst, ids))
  if (byHand) {
    auditPost(inst, actor, 'post.takedown.hand', p, `By hand: ${on}`)
    return finish(inst, p.id)
  }
  auditPost(inst, actor, 'post.takedown.retry', p, `Again: ${on}`)
  queue(inst, p.id)
  return false
}

const names = (inst: Instance, ts: { channelId: string }[]) =>
  andList(
    channels.namesOf(
      inst,
      ts.map((t) => t.channelId),
    ),
  )

/** Deletes the post once it is down everywhere, else says where it is not. True once deleted. */
function finish(inst: Instance, postId: string): boolean {
  const p = getPost(inst, postId)
  const by = Map.groupBy(p.targets, (t): Takedown => t.takedown ?? 'done')
  if (by.has('pending')) return false
  const notes = p.targets.flatMap((t) =>
    t.takedown === 'done' && t.error
      ? [channels.line(channels.nameOf(inst, t.channelId), t.error)]
      : [],
  )
  const stuck = [...(by.get('failed') ?? []), ...(by.get('manual') ?? [])]
  if (!stuck.length) {
    inst.db.delete(posts).where(eq(posts.id, postId)).run()
    auditPost(inst, null, 'post.deleted', p, notes.join(' '))
    return true
  }
  // Each one where it is still up: why, and where to delete it by hand.
  const lines = stuck.map(
    (t) =>
      channels.line(channels.nameOf(inst, t.channelId), t.error ?? 'failed') +
      (t.remoteUrl ? ` ${t.remoteUrl}` : ''),
  )
  const up = { ...p, channels: stuck.map((t) => t.channelId) }
  auditPost(inst, null, 'post.takedown.failed', up, lines.join(' '))
  notify(inst, {
    title: 'A post is still up',
    body: `${called(inst, p)} could not be taken down on ${names(inst, stuck)}. Open it to try again or delete it there yourself.`,
    url: inst.url(`?post=${postId}`),
    tag: `takedown-${postId}`,
  }).catch(() => {})
  return false
}
