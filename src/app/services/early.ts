import { and, eq, gt, inArray, lte } from 'drizzle-orm'

import type { Instance } from '../../core/instance'
import { shift } from '../../core/time'
import { namedIn } from '../from-channel'
import {
  ApiError,
  isRetryable,
  type Platform,
  platform,
  platformFor,
  type PublishPart,
  said,
} from '../platforms'
import { posts, postTargets } from '../schema'
import { called } from './audit'
import { rest, resting } from './background'
import * as channels from './channels'
import { itemsOf, mediaFiles, partsOf, postOn } from './lost'
import * as media from './media'
import { mediaOf } from './post-list'
import { shownAs } from './post-rules'
import { notify } from './push'
import { when } from './send'
import { general, queuePaused } from './settings'

/**
 * Videos sent before their post is due, which nobody sees until it is: a large one takes long to
 * send, the platform works on it for minutes or hours, and one it refuses is told in time.
 */
type Early = {
  /** Its id there. */
  id: string
  /** What was sent, as a post may change (see `sentOf`). */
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
/** How long one that is not deleted from here can be used: Meta keeps it for a day. */
const GOOD_MS = 20 * 60 * MINUTE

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
  {
    now?: { key: string; done: Promise<void> }
    failed: Map<string, { file: string; refused: boolean; at: number }>
  }
>()
const stateOf = (inst: Instance) =>
  states.get(inst) ?? states.set(inst, { failed: new Map() }).get(inst)!

/** What is sent early of a post with a video, in short: something else once that changes. */
const sentOf = (p: Platform, part: PublishPart) => {
  const video = part.media.find((m) => m.kind === 'video')
  if (!video || part.story) return
  const files = part.media.map((m) => [m.id, m.alt, m.cover, m.coverPhoto, m.subtitles])
  const held = p.early?.holds?.(part) ?? { ...part, media: files }
  return Bun.hash(JSON.stringify(held)).toString(36)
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
  const p = platformFor(r.platform, post)
  // Its words as they will go out, with people's names on this channel (see `sendTo`).
  const { sites, people, linksVia } = general(inst)
  const words = itemsOf(inst, p, post, { ...row.post_targets, sites: [], people: [] }, rows.length)
  const named = { ...row.post_targets, sites, linksVia, people: namedIn(words, people) }
  const [part] = partsOf(inst, p, post, named, mediaFiles(inst, rows), rows)
  const { media: takes } = channels.limitsOf(inst, r, shownAs(post, rows), post)
  return { post: row.posts, part, takes, file: sentOf(p, part), due: row.posts.scheduledAt! }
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
    if (kept(inst)[key]) continue
    if (inst.jobs.draining || queuePaused(inst)) return
    const r = channels.find(inst, to.channelId)
    if (!r?.enabled || r.status === 'expired' || resting(inst, r.id)) continue
    const p = platform(r.platform)
    if (!p.early) continue
    const post = waiting(inst, to)
    // The one before it may have taken an hour.
    if (!post?.file || post.due <= shift(inst.now(), MINUTE)) continue
    // Half an hour after a failure. One refused is not sent again before the post is due.
    const failed = state.failed.get(key)
    if (
      failed &&
      (failed.refused ? failed.file === post.file : +inst.now() - failed.at < 30 * MINUTE)
    )
      continue
    const ctx = channels.ctxOf(inst, r)
    const send = async () => {
      const files = await media.fitAll(post.part.media, post.takes)
      return p.early!.send(ctx, { ...post.part, media: files })
    }
    const done = send().then(
      (id) => keep(inst, to, { id, file: post.file!, accountId: r.accountId, at: +inst.now() }),
      (e) => {
        const why = said(e, ctx.log)
        rest(inst, ctx, e)
        const refused = e instanceof ApiError && !isRetryable(e)
        state.failed.set(key, { file: post.file!, refused, at: +inst.now() })
        inst.log.warn(`sending ${to.postId} ahead to ${to.channelId} failed`, why)
        if (refused) tell(inst, to, post.file!, why)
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
    const look = r && platform(r.platform).early?.refused
    if (!look || !r.enabled || r.accountId !== early.accountId) continue
    const ctx = channels.ctxOf(inst, r)
    const why = await look(ctx, early.id).catch((e) =>
      inst.log.warn(`looking at ${early.id} failed`, said(e, ctx.log)),
    )
    // Not known yet, or changed or sent while it was asked.
    if (why === undefined || kept(inst)[key]?.id !== early.id) continue
    keep(inst, to, { ...early, looked: true })
    if (why) tell(inst, to, early.file, why)
  }
}

/** Says on the post, and to phones, why its video will not do, unless the post changed meanwhile. */
function tell(inst: Instance, to: To, file: string, why: string) {
  const now = waiting(inst, to)
  if (now?.post.status !== 'scheduled' || now.file !== file) return
  const line = channels.line(channels.nameOf(inst, to.channelId), why)
  inst.db.update(posts).set({ failReason: line }).where(eq(posts.id, to.postId)).run()
  void notify(inst, {
    title: 'A post will not go out',
    body: `${called(inst, now.post)}, due ${when(inst, now.due)}: ${line}`,
    url: inst.url(`?post=${to.postId}`),
    tag: `note-${to.postId}`,
  }).catch(() => {})
}

async function dropUnwanted(inst: Instance) {
  for (const [key, early] of Object.entries(kept(inst))) {
    const [postId, channelId] = key.split(' ')
    const to = { postId, channelId }
    if (waiting(inst, to)?.file === early.file) continue
    const r = channels.find(inst, channelId)
    const drop = r && platform(r.platform).early?.drop
    const out = inst.db
      .select({ id: postTargets.postId })
      .from(postTargets)
      .where(and(eq(postTargets.channelId, channelId), eq(postTargets.remoteId, early.id)))
      .get()
    // Never one that went out: also not one that did after the backup this was restored from.
    const mine =
      !out && r?.accountId === early.accountId && early.at > inst.settings.get('restoredAt', 0)
    if (mine && r && drop) {
      const ctx = channels.ctxOf(inst, r)
      let failed = false
      await drop(ctx, early.id).catch((e) => {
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
  if (!early) return
  const r = channels.row(inst, to.channelId)
  const p = platform(r.platform)
  const good = !!p.early?.drop || +inst.now() - early.at < GOOD_MS
  return good && r.accountId === early.accountId && early.file === sentOf(p, part)
    ? early.id
    : undefined
}

/** It is used: out now, as its post, or the next try makes a new one. */
export const forgetEarly = (inst: Instance, to: To) => keep(inst, to)
