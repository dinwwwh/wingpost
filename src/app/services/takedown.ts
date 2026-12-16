import { and, eq, inArray } from 'drizzle-orm'

import { BRAND } from '../../brand'
import type { Actor } from '../../core/auth/provider'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { type JobRow, RetryLater } from '../../core/jobs'
import { ApiError, AuthExpiredError, isRetryable, platform } from '../platforms'
import { posts, postTargets, type Takedown } from '../schema'
import { auditPost } from './audit'
import * as channels from './channels'
import { get as getPost, type PostDTO, row as postRow } from './posts'
import { notify } from './push'

// A deleted post that is out somewhere is taken down there first, in a background job that goes
// on after a restart. It stays here, marked "deleting", until every channel is done, so a post
// that could not be taken down is never lost from sight.

type TargetRow = typeof postTargets.$inferSelect

/** Out on its channel, or may be: a part has a remote id, or a send never heard back. */
export const isLive = (t: TargetRow) =>
  !!t.remoteId || !!t.remoteParts?.some(Boolean) || t.sending != null

const TRIES = 4

export const queue = (inst: Instance, postId: string) =>
  inst.jobs.enqueue(
    'post.takedown',
    { postId },
    { dedupeKey: `takedown:${postId}`, maxAttempts: TRIES },
  )

const where = (postId: string, channelId: string) =>
  and(eq(postTargets.postId, postId), eq(postTargets.channelId, channelId))

/** Job handler for "post.takedown": takes the post down on each channel still to do. */
export async function run(inst: Instance, postId: string, job: JobRow) {
  const post = postRow(inst, postId)
  if (post?.status !== 'deleting') return
  const todo = inst.db
    .select()
    .from(postTargets)
    .where(and(eq(postTargets.postId, postId), eq(postTargets.takedown, 'pending')))
    .all()
  const last = job.attempts - job.waits >= job.maxAttempts
  // Channels that can pass with time try again; how long the longest of them must wait.
  const again: string[] = []
  let wait = 0
  await Promise.all(
    todo.map(async (tg) => {
      const set = (v: Partial<TargetRow>) =>
        inst.db.update(postTargets).set(v).where(where(postId, tg.channelId)).run()
      const byHand = (why: string) => set({ takedown: 'manual', error: why })
      const r = channels.find(inst, tg.channelId)
      if (!r) return byHand(`The channel was removed, so ${BRAND.name} cannot reach the post.`)
      const p = platform(r.platform)
      if (!p.remove)
        return byHand(p.noRemove ?? `${p.name} does not let ${BRAND.name} delete posts.`)
      if (tg.publishedAt && channels.accountSince(inst, r.id) > tg.publishedAt)
        return byHand(
          `It went out from the account this channel had before, so ${BRAND.name} cannot delete it.`,
        )
      const ctx = channels.ctxOf(inst, r)
      // Each part as it is taken down leaves the list, so a restart goes on from where it was.
      const ids = [...(tg.remoteParts ?? (tg.remoteId ? [tg.remoteId] : []))]
      const first = ids[0] ?? tg.remoteId ?? ''
      const at = tg.publishedAt ?? post.publishedAt ?? post.updatedAt
      let replaced = false
      try {
        for (let i = ids.length - 1; i >= 0; i--) {
          if (ids[i] && (await p.remove(ctx, { id: ids[i], i, first, at })) === 'replaced')
            replaced = true
          set({ remoteParts: ids.slice(0, i) })
        }
      } catch (e) {
        const msg = errMsg(e)
        if (e instanceof AuthExpiredError) channels.markExpired(inst, ctx, msg)
        if (!last && isRetryable(e)) {
          again.push(msg)
          if (e instanceof ApiError) wait = Math.max(wait, e.retryAfterMs ?? 0)
          return set({ error: msg })
        }
        return set({ takedown: 'failed', error: msg })
      }
      // A part whose answer never came may be out all the same, where only the person can look.
      if (tg.sending != null)
        return byHand(
          `${BRAND.name} never heard back when it sent part ${tg.sending + 1}, so it may be out. Check your ${p.name} account.`,
        )
      set({
        takedown: 'done',
        error: replaced
          ? `${p.name} lets ${BRAND.name} delete posts for 48 hours only, so its words and files were replaced with “Removed”.`
          : null,
      })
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
  const on = channels.namesOf(inst, ids).join(', ')
  if (byHand) {
    auditPost(inst, actor, 'post.takedown.hand', p, `By hand: ${on}`)
    return finish(inst, p.id)
  }
  auditPost(inst, actor, 'post.takedown.retry', p, `Again: ${on}`)
  queue(inst, p.id)
  return false
}

const names = (inst: Instance, ts: { channelId: string }[]) =>
  new Intl.ListFormat('en').format(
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
    t.takedown === 'done' && t.error ? [`${channels.nameOf(inst, t.channelId)}: ${t.error}`] : [],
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
      `${channels.nameOf(inst, t.channelId)}: ${t.error ?? 'failed'}${t.remoteUrl ? ` ${t.remoteUrl}` : ''}`,
  )
  auditPost(inst, null, 'post.takedown.failed', p, lines.join(' '))
  notify(inst, {
    title: 'A post is still up',
    body: `Could not take it down on ${names(inst, stuck)}. Open it to try again or delete it there yourself.`,
    url: inst.url(`?post=${postId}`),
    tag: `takedown-${postId}`,
  }).catch(() => {})
  return false
}
