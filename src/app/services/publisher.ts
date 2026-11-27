import { and, asc, eq, ne, sql } from 'drizzle-orm'

import { errMsg } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { PermanentError, RetryLater } from '../../core/jobs'
import { shift } from '../../core/time'
import {
  ApiError,
  AuthExpiredError,
  isRetryable,
  type MediaFile,
  platform,
  type Progress,
  type PublishPart,
} from '../platforms'
import { joinThread } from '../platforms/count'
import { media, postMedia, posts, postTargets } from '../schema'
import { zoned } from '../time'
import { auditPost } from './audit'
import * as channels from './channels'
import { get as getPost, PUBLISH_ATTEMPTS } from './posts'
import { queuePaused, tz } from './settings'

function mediaFiles(inst: Instance, postId: string): MediaFile[] {
  return inst.db
    .select({
      id: media.id,
      name: media.name,
      kind: media.kind,
      mime: media.mime,
      size: media.size,
      width: media.width,
      height: media.height,
      alt: sql<string>`COALESCE(${postMedia.alt}, ${media.alt})`,
      fileKey: media.fileKey,
    })
    .from(postMedia)
    .innerJoin(media, eq(media.id, postMedia.mediaId))
    .where(eq(postMedia.postId, postId))
    .orderBy(asc(postMedia.position))
    .all()
    .map(({ fileKey, ...m }) => ({ ...m, file: inst.files.file(fileKey) }))
}

// Posts being published right now, so two jobs for one post (say a resumed "paused" check
// and a retry) can never send it twice. Jobs run side by side since the queue went concurrent.
const busy = new WeakMap<Instance, Set<string>>()

/** Job handler for "post.publish". Publishes to every target that is not done yet. */
export async function publishPost(inst: Instance, postId: string, attempt: number) {
  const mine = busy.get(inst) ?? busy.set(inst, new Set()).get(inst)!
  if (mine.has(postId)) return
  mine.add(postId)
  try {
    await publishOnce(inst, postId, attempt)
  } finally {
    mine.delete(postId)
  }
}

async function publishOnce(inst: Instance, postId: string, attempt: number) {
  const post = inst.db.select().from(posts).where(eq(posts.id, postId)).get()
  if (!post || (post.status !== 'scheduled' && post.status !== 'publishing')) return
  // Moved to a later time since this job was queued: the job for the new time will run it.
  if (
    post.status === 'scheduled' &&
    post.scheduledAt != null &&
    post.scheduledAt > shift(inst.now(), 5_000)
  )
    return
  if (queuePaused(inst)) {
    // Look again later (a minute by default); resuming the queue runs it at once.
    inst.jobs.enqueue(
      'post.publish',
      { postId },
      {
        runAt: shift(inst.now(), inst.jobs.retryBaseMs * 2),
        dedupeKey: `post:${postId}:paused`,
        maxAttempts: PUBLISH_ATTEMPTS,
      },
    )
    return
  }
  const t = inst.now()
  inst.db
    .update(posts)
    .set({ status: 'publishing', attempts: attempt, lastTryAt: t, updatedAt: t })
    .where(eq(posts.id, postId))
    .run()

  const targets = inst.db.select().from(postTargets).where(eq(postTargets.postId, postId)).all()
  const thread = post.thread
  const files = mediaFiles(inst, postId)
  let retryable = false
  let retryAfterMs = 0

  // Each channel goes out at once, so a slow one holds up no other.
  const one = async (tg: (typeof targets)[number]): Promise<string | undefined> => {
    if (tg.status === 'published') return
    const p = platform(tg.channelId)
    // Failed for good on an earlier try (bad login, rejected post): left alone until Retry or an edit.
    if (tg.status === 'failed') {
      return `${p.name}: ${tg.error ?? 'failed'}`
    }
    // Turned off since the post was scheduled: nothing goes out there.
    if (!channels.row(inst, p.id).enabled) {
      const msg = `${p.name} is turned off. Turn it on in Settings, then use Retry.`
      inst.db
        .update(postTargets)
        .set({ status: 'failed', error: msg })
        .where(and(eq(postTargets.postId, postId), eq(postTargets.channelId, p.id)))
        .run()
      return `${p.name}: ${msg}`
    }
    const ctx = channels.ctxFor(inst, p.id)
    const where = and(eq(postTargets.postId, postId), eq(postTargets.channelId, p.id))
    const set = (v: Partial<typeof postTargets.$inferInsert>) =>
      inst.db.update(postTargets).set(v).where(where).run()
    const done = [...(tg.remoteParts ?? [])]
    const key = (i: number) => `${post.createdAt.getTime()}|${postId}.${p.id}|${i}`

    if (tg.sending != null) {
      // The last try sent this item and never heard back (a timeout or a crash): it may be live.
      const found = p.findByKey
        ? await p.findByKey(ctx, key(tg.sending)).catch(() => undefined)
        : undefined
      if (found) done[tg.sending] = found
      if (found === undefined) {
        const msg = unsure(p.name, tg.sending, done.length)
        set({ status: 'failed', error: msg })
        return `${p.name}: ${msg}` // never resend on a guess; Retry is the person's call
      }
      set({ sending: null, remoteParts: done, remoteId: done[0] ?? null })
    }

    const main = tg.textOverride ?? post.text
    const parts: PublishPart[] = p.threads
      ? [
          { text: main, media: files },
          ...thread.filter((s) => s.trim()).map((text) => ({ text, media: [] })),
        ]
      : [{ text: joinThread(main, thread), media: files }]
    let inflight: number | null = null
    const progress: Progress = {
      done,
      key,
      sending(i) {
        inflight = i
        set({ sending: i })
      },
      created(i, id) {
        inflight = null
        done[i] = id
        set({ sending: null, remoteParts: done, remoteId: done[0] })
      },
    }
    try {
      const r = await p.publish(
        ctx,
        parts,
        p.firstComment ? (post.firstComment ?? undefined) : undefined,
        progress,
      )
      set({
        status: 'published',
        sending: null,
        remoteId: r.id,
        remoteUrl: r.url ?? null,
        remoteParts: r.parts ?? [r.id],
        error: null,
        publishedAt: inst.now(),
      })
    } catch (e) {
      let msg = errMsg(e)
      // No answer to a create request: it may have gone through. A platform that can look it up
      // settles it on the next try; anywhere else it is never sent again on a guess.
      const lost = inflight !== null && !answered(e)
      const settleLater = lost && !!p.findByKey
      if (lost && !settleLater) msg = `${msg}. ${unsure(p.name, inflight!, done.length)}`
      if (!lost && inflight !== null) set({ sending: null })
      if (e instanceof AuthExpiredError) channels.markExpired(inst, p.id, msg)
      // Each channel decides for itself: one that can pass with time stays pending, the rest fail.
      const again = !(e instanceof AuthExpiredError) && (!lost || settleLater) && isRetryable(e)
      set({ status: again ? 'pending' : 'failed', error: msg })
      if (again) {
        retryable = true
        if (e instanceof ApiError) retryAfterMs = Math.max(retryAfterMs, e.retryAfterMs ?? 0)
      }
      inst.log.warn(`publish ${postId} to ${p.id} failed`, msg)
      return `${p.name}: ${msg}`
    }
  }
  const errors = (await Promise.all(targets.map(one))).filter((e) => e !== undefined)

  if (!errors.length) {
    inst.db
      .update(posts)
      .set({
        status: 'published',
        publishedAt: inst.now(),
        failReason: null,
        updatedAt: inst.now(),
      })
      .where(eq(posts.id, postId))
      .run()
    auditPost(inst, null, 'post.published', getPost(inst, postId))
    inst.jobs.enqueue(
      'metrics.post',
      { postId },
      { runAt: shift(inst.now(), 30 * 60_000), dedupeKey: `metrics:${postId}` },
    )
    return
  }
  const msg = errors.join('\n')
  const permanent = !retryable
  // A long wait (a daily limit) says when the next try is, in the person's time zone.
  const later =
    !permanent && retryAfterMs >= 10 * 60_000 && attempt < PUBLISH_ATTEMPTS
      ? `\nTrying again at ${when(inst, shift(inst.now(), retryAfterMs))}.`
      : ''
  inst.db
    .update(posts)
    .set({ status: 'scheduled', failReason: msg + later, updatedAt: inst.now() })
    .where(eq(posts.id, postId))
    .run()
  // Retrying only helps when some target failed for a reason that can pass.
  throw permanent
    ? new PermanentError(msg)
    : retryAfterMs
      ? new RetryLater(msg, retryAfterMs)
      : new Error(msg)
}

function when(inst: Instance, at: Date) {
  const z = zoned(at, tz(inst)),
    today = zoned(inst.now(), tz(inst))
  return z.date === today.date ? z.time : `${z.time} on ${z.date}`
}

/** The platform answered (even with an error), or the request never left: either way nothing went out unseen. */
function answered(e: unknown): boolean {
  const code = String((e as any)?.code ?? '')
  return (
    e instanceof ApiError ||
    ['ConnectionRefused', 'ECONNREFUSED', 'ENOTFOUND', 'FailedToOpenSocket'].includes(code)
  )
}

function unsure(name: string, item: number, parts: number) {
  const what = item === 0 ? 'the post' : `part ${item + 1}`
  return `Not sure ${name} got ${what}: the answer never came. Check your ${name} account, then use Retry to send ${parts > 0 || item > 0 ? 'what is missing' : 'it'}.`
}

/** Called when the job gives up: the post shows as failed with the reason. */
export function markFailed(inst: Instance, postId: string, reason: string) {
  inst.db
    .update(postTargets)
    .set({ status: 'failed' })
    .where(and(eq(postTargets.postId, postId), eq(postTargets.status, 'pending')))
    .run()
  const r = inst.db
    .update(posts)
    .set({ status: 'failed', failReason: reason, updatedAt: inst.now() })
    .where(and(eq(posts.id, postId), ne(posts.status, 'published')))
    .returning({ id: posts.id })
    .get()
  if (r)
    auditPost(inst, null, 'post.failed', getPost(inst, postId), reason.split('\n')[0].slice(0, 200))
}
