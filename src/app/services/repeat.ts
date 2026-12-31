import { and, eq } from 'drizzle-orm'

import { newId } from '../../core/auth/tokens'
import type { Instance } from '../../core/instance'
import { shift } from '../../core/time'
import { postMedia, posts, postTargets } from '../schema'
import { addDays, fromZoned, nextRepeat, zoned } from '../time'
import { auditPost } from './audit'
import * as channels from './channels'
import { get, must, type PostRow } from './post-list'
import { row, storyOf } from './post-rules'
import { queuePublish } from './posts'
import { tz } from './settings'
import { clockOf, nextSlot } from './slots'

const DAY = 24 * 3600_000

/**
 * A post that goes out as a story too is out: its first photo or video follows as a post of its own,
 * at once or some days later, so it is retried, seen and deleted like any other.
 */
export function storyFollows(inst: Instance, id: string, atOnce: boolean) {
  const p = must(inst, id)
  const t = inst.now()
  const at = shift(p.publishedAt!, (p.storyAfter ?? 0) * 3600_000)
  // After a restore, one that went out long ago can be found: its day is over.
  if (!p.storyToo || p.story || at < shift(t, -DAY)) return
  const on = inst.db
    .select()
    .from(postTargets)
    .where(and(eq(postTargets.postId, id), eq(postTargets.status, 'published')))
    .all()
    .map((tg) => tg.channelId)
  const files = inst.db
    .select()
    .from(postMedia)
    .where(eq(postMedia.postId, id))
    .orderBy(postMedia.position)
    .all()
  const { channels: to, media } = storyOf(inst, on, {
    ...p,
    media: files.map((m) => ({ ...m, id: m.mediaId })),
  })
  if (!to.length) return
  const postId = newId()
  // Out before a restore: its story may be too, so it is looked for first.
  const before = +at <= inst.settings.get('restoredAt', 0)
  const later = at > t
  inst.db.transaction((tx) => {
    tx.insert(posts)
      .values({
        id: postId,
        status: 'scheduled',
        story: true,
        text: p.text,
        ai: p.ai,
        tags: p.tags,
        labels: p.labels,
        createdBy: p.createdBy,
        scheduledAt: before || later ? at : t,
        createdAt: t,
        updatedAt: t,
      })
      .run()
    tx.insert(postTargets)
      .values(
        to.map((channelId) => ({ postId, channelId, ...(before && { sending: 0, sentAt: at }) })),
      )
      .run()
    tx.insert(postMedia)
      .values(media.map(({ id: _, ...m }, position) => ({ ...m, postId, position })))
      .run()
    queuePublish(inst, postId, later ? at : t, atOnce && !later)
  })
  auditPost(inst, null, later ? 'post.story.later' : 'post.story', get(inst, postId))
}

const NEVER = { repeat: null, repeatUntil: null, repeatTexts: null }

/** When a post that repeats goes out again on these channels: its next time still to come, if any. */
function againAt(inst: Instance, p: PostRow, on: string[]) {
  const t = inst.now()
  if (p.repeat !== 'queue')
    return (
      p.repeat &&
      nextRepeat(
        p.repeatFrom ?? p.scheduledAt ?? t,
        p.repeat,
        clockOf(inst, p.id),
        t,
        p.repeatUntil,
        tz(inst),
      )
    )
  // Out a little after its time, it can have the same one a week later.
  const zone = tz(inst)
  const planned = p.scheduledAt && +t - +p.scheduledAt < DAY ? p.scheduledAt : t
  const { date, time } = zoned(planned, zone)
  let at = fromZoned(addDays(date, 7), time, zone)
  try {
    at = nextSlot(inst, on, p.labels, shift(at, -2 * 60_000))
  } catch {
    // No posting time is free for months: it goes out all the same.
  }
  return p.repeatUntil && zoned(at, zone).date > p.repeatUntil ? null : at
}

/** The channels of a post that are still here. */
const targetsOf = (inst: Instance, id: string) =>
  inst.db
    .select()
    .from(postTargets)
    .where(eq(postTargets.postId, id))
    .all()
    .filter((tg) => channels.exists(inst, tg.channelId))
const idsOf = (on: { channelId: string }[]) => on.map((tg) => tg.channelId)

/**
 * A post that repeats failed. It goes on repeating, so once it is mended all later ones are too.
 * Not mended by its next time, a copy of it goes out then.
 */
export function repeatFailed(inst: Instance, id: string) {
  const at = againAt(inst, must(inst, id), idsOf(targetsOf(inst, id)))
  if (at)
    inst.jobs.enqueue(
      'post.repeat',
      { postId: id, at: +at },
      { runAt: at, dedupeKey: `repeat:${id}` },
    )
}
export function repeatDue(inst: Instance, id: string, at: Date) {
  // Published: a restore found that it went out after all.
  if (['failed', 'published'].includes(row(inst, id)?.status ?? '')) repeatLater(inst, id, at)
}

/**
 * A post that repeats is out: a copy of it, scheduled for the next time still to come, repeats
 * from now on. So one post waits at a time, and an edit counts for all after it.
 */
export function repeatLater(inst: Instance, id: string, due?: Date) {
  const { repeat, ...p } = must(inst, id)
  if (!repeat) return
  const t = inst.now()
  const on = targetsOf(inst, id)
  const at = due ?? againAt(inst, { ...p, repeat }, idsOf(on))
  if (!on.length) return
  if (!at) {
    // Its last day came: it was out for the last time.
    inst.db
      .update(posts)
      .set({ ...NEVER })
      .where(eq(posts.id, id))
      .run()
    return
  }
  const files = inst.db.select().from(postMedia).where(eq(postMedia.postId, id)).all()
  const [text, ...rest] = [...(p.repeatTexts ?? []), p.text]
  const postId = newId()
  inst.db.transaction((tx) => {
    tx.insert(posts)
      .values({
        ...p,
        id: postId,
        status: 'scheduled',
        text,
        repeatTexts: rest.length ? rest : null,
        repeat,
        repeatFrom: null,
        sharedAt: null,
        remarks: [],
        before: null,
        scheduledAt: at,
        publishedAt: null,
        failReason: null,
        attempts: 0,
        lastTryAt: null,
        saveKey: null,
        createdAt: t,
        updatedAt: t,
      })
      .run()
    tx.insert(postTargets)
      .values(
        on.map(({ channelId, textOverride: own, asSent }) => ({
          postId,
          channelId,
          textOverride: asSent ? null : own,
        })),
      )
      .run()
    if (files.length)
      tx.insert(postMedia)
        .values(files.map((m) => ({ ...m, postId })))
        .run()
    // A change saved in a composer opened before is refused: it would make this one repeat too.
    tx.update(posts)
      .set({ ...NEVER, updatedAt: t })
      .where(eq(posts.id, id))
      .run()
    queuePublish(inst, postId, at)
  })
  auditPost(inst, null, 'post.repeat', get(inst, postId))
}
