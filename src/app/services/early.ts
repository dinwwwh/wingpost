import { and, eq, gt, inArray, lte } from 'drizzle-orm'

import type { Instance } from '../../core/instance'
import { shift } from '../../core/time'
import { AuthExpiredError, platform, type PublishPart, said } from '../platforms'
import { posts, postTargets } from '../schema'
import { called } from './audit'
import * as channels from './channels'
import { mediaFiles, partsOf, postOn } from './lost'
import { mediaOf } from './post-list'
import { notify } from './push'
import { when } from './send'
import { queuePaused } from './settings'

/**
 * Videos sent before their post is due, private there until it is: a large one takes long to send,
 * and YouTube works on it for hours before it shows in full quality.
 */
type Early = {
  /** Its id there. */
  id: string
  /** The video it is, as a post may get another one. */
  file: string
  accountId: string | null
  at: number
  /** Whether the platform can use it is known. */
  looked?: true
}
/** One post on one channel. */
type To = { postId: string; channelId: string }

const MINUTE = 60_000
/** How long before the post is due. */
const AHEAD_MS = 3 * 60 * MINUTE

const KEPT = 'early'
const keyOf = (to: To) => `${to.postId} ${to.channelId}`
const kept = (inst: Instance) => inst.settings.get<Record<string, Early>>(KEPT, {})
function keep(inst: Instance, to: To, early?: Early) {
  const { [keyOf(to)]: _, ...rest } = kept(inst)
  inst.settings.set(KEPT, early ? { ...rest, [keyOf(to)]: early } : rest)
}

/** What is being sent now, one at a time, and what failed lately and when. */
const states = new WeakMap<
  Instance,
  { now?: { key: string; done: Promise<void> }; failed: Map<string, number> }
>()
const stateOf = (inst: Instance) =>
  states.get(inst) ?? states.set(inst, { failed: new Map() }).get(inst)!

/** The video of a post, and whether people are told of it, which is said as it is sent. */
const fileOf = (part: PublishPart) => {
  const video = part.media.find((m) => m.kind === 'video')
  return video && `${video.id}${part.silent ? ' silent' : ''}`
}

/** A post on a channel while it is still to go out there, as the channel gets it. */
function waiting(inst: Instance, to: To) {
  const row = inst.db
    .select()
    .from(posts)
    .innerJoin(postTargets, eq(postTargets.postId, posts.id))
    .where(
      and(
        eq(posts.id, to.postId),
        eq(postTargets.channelId, to.channelId),
        inArray(posts.status, ['scheduled', 'publishing', 'failed']),
        inArray(postTargets.status, ['pending', 'failed']),
      ),
    )
    .get()
  const r = channels.find(inst, to.channelId)
  if (!row || !r) return
  const { post, rows } = postOn(row.posts, mediaOf(inst, [to.postId]), to.channelId)
  const [part] = partsOf(platform(r.platform), post, row.post_targets, mediaFiles(inst, rows), rows)
  return { part, file: fileOf(part), due: row.posts.scheduledAt! }
}

/** Sends the videos of the next hours, and deletes those there whose post no longer wants them. */
export async function sendEarly(inst: Instance) {
  await dropUnwanted(inst)
  await tellRefused(inst)
  const state = stateOf(inst)
  if (state.now) return
  // Beside the job, which has a slot that posts need.
  void sendAll(inst, state).catch((e) => inst.log.warn('sending ahead failed', e))
}

async function sendAll(inst: Instance, state: ReturnType<typeof stateOf>) {
  const now = inst.now()
  const soon = inst.db
    .select({ postId: posts.id, channelId: postTargets.channelId })
    .from(posts)
    .innerJoin(postTargets, eq(postTargets.postId, posts.id))
    .where(
      and(
        eq(posts.status, 'scheduled'),
        eq(postTargets.status, 'pending'),
        gt(posts.scheduledAt, shift(now, MINUTE)),
        lte(posts.scheduledAt, shift(now, AHEAD_MS)),
      ),
    )
    .orderBy(posts.scheduledAt)
    .all()
  for (const to of soon) {
    const key = keyOf(to)
    // Half an hour after a failure; when the post is due, it is sent as any other.
    if (kept(inst)[key] || +inst.now() - (state.failed.get(key) ?? 0) < 30 * MINUTE) continue
    if (inst.jobs.draining || queuePaused(inst)) return
    const r = channels.find(inst, to.channelId)
    if (!r?.enabled || r.status === 'expired') continue
    const p = platform(r.platform)
    if (!p.early) continue
    const post = waiting(inst, to)
    // The one before it may have taken an hour.
    if (!post?.file || post.due <= shift(inst.now(), MINUTE)) continue
    const ctx = channels.ctxOf(inst, r)
    const done = p.early(ctx, post.part).then(
      (id) => keep(inst, to, { id, file: post.file!, accountId: r.accountId, at: +inst.now() }),
      (e) => {
        const why = said(e, ctx.log)
        if (e instanceof AuthExpiredError) channels.markExpired(inst, ctx, why)
        state.failed.set(key, +inst.now())
        inst.log.warn(`sending ${to.postId} ahead to ${to.channelId} failed`, why)
      },
    )
    state.now = { key, done }
    await done.finally(() => (state.now = undefined))
  }
}

/** A video the platform cannot use is told while there is time for another one. */
async function tellRefused(inst: Instance) {
  for (const [key, early] of Object.entries(kept(inst))) {
    // As for a post that is out: it is known about ten minutes later.
    if (early.looked || +inst.now() - early.at < 10 * MINUTE) continue
    const [postId, channelId] = key.split(' ')
    const to = { postId, channelId }
    const r = channels.find(inst, channelId)
    if (!r?.enabled || r.accountId !== early.accountId) continue
    const ctx = channels.ctxOf(inst, r)
    const why = await platform(r.platform)
      .takenBack?.(ctx, early.id)
      .catch((e) => inst.log.warn(`looking at ${early.id} failed`, said(e, ctx.log)))
    // Not known yet, or changed or sent while it was asked.
    if (why === undefined || kept(inst)[key]?.id !== early.id) continue
    keep(inst, to, { ...early, looked: true })
    const post = inst.db.select().from(posts).where(eq(posts.id, postId)).get()
    if (!why || post?.status !== 'scheduled' || waiting(inst, to)?.file !== early.file) continue
    const line = channels.line(channels.nameOf(inst, channelId), why)
    inst.db.update(posts).set({ failReason: line }).where(eq(posts.id, postId)).run()
    await notify(inst, {
      title: 'A post will not go out',
      body: `${called(inst, post)}, due ${when(inst, post.scheduledAt!)}: ${line}`,
      url: inst.url(`?post=${postId}`),
      tag: `note-${postId}`,
    })
  }
}

async function dropUnwanted(inst: Instance) {
  for (const [key, early] of Object.entries(kept(inst))) {
    const [postId, channelId] = key.split(' ')
    const to = { postId, channelId }
    if (waiting(inst, to)?.file === early.file) continue
    const r = channels.find(inst, channelId)
    const out = inst.db
      .select({ id: postTargets.postId })
      .from(postTargets)
      .where(and(eq(postTargets.channelId, channelId), eq(postTargets.remoteId, early.id)))
      .get()
    // Never one that went out: also not one that did after the backup this was restored from.
    const mine =
      !out && r?.accountId === early.accountId && early.at > inst.settings.get('restoredAt', 0)
    if (mine && r) {
      const ctx = channels.ctxOf(inst, r)
      let failed = false
      await platform(r.platform).dropEarly!(ctx, early.id).catch((e) => {
        failed = true
        inst.log.warn(`deleting ${early.id} from ${channelId} failed`, said(e, ctx.log))
      })
      // Again at the next look, for a week.
      if (failed && +inst.now() - early.at < 7 * 24 * 60 * MINUTE) continue
    }
    keep(inst, to)
  }
}

/** The id of the video that is there already, once it is: one still being sent is waited for. */
export async function sentEarly(inst: Instance, jobId: number, to: To, part: PublishPart) {
  const { now } = stateOf(inst)
  if (now?.key === keyOf(to)) await inst.jobs.aside(jobId, now.done)
  const early = kept(inst)[keyOf(to)]
  const same = early?.accountId === channels.row(inst, to.channelId).accountId
  return same && early.file === fileOf(part) ? early.id : undefined
}

/** It is out now, as its post. */
export function usedEarly(inst: Instance, to: To, id: string) {
  if (kept(inst)[keyOf(to)]?.id === id) keep(inst, to)
}
