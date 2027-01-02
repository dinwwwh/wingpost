// Changes to many posts at once: drafts from a spreadsheet, other words, another channel, new times.

import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  min,
  notInArray,
  or,
  type SQL,
} from 'drizzle-orm'
import { z } from 'zod'

import type { Actor } from '../../core/auth/provider'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { shift } from '../../core/time'
import { wordings } from '../auto-answer'
import { cut, MAX_SUMMARY } from '../platforms/count'
import { posts, postTargets } from '../schema'
import { addDays, fromZoned, zoned } from '../time'
import * as channels from './channels'
import { draftedBy } from './drafted'
import { get, load, overdue, type PostDTO } from './post-list'
import { saveInput } from './post-rules'
import { byKey, findLost, keepBefore, putAt, retry, store } from './posts'
import { tz } from './settings'
import { isAt, nextSlot, timesFor } from './slots'

/** Many posts at once, as drafts: all of them, or none. */
export const draftsInput = z.object({
  posts: z
    .array(saveInput.omit({ id: true, action: true, key: true, updatedAt: true }))
    .min(1)
    .max(500, 'Add at most 500 posts at once.'),
  /** Rows of a spreadsheet, photos, or drafts deleted a moment ago. */
  of: z.enum(['rows', 'files', 'deleted']).default('rows'),
  /** Sent again with the same key after a lost answer, they are not added twice. */
  key: z.string().min(16).max(60),
})
export function saveDrafts(
  inst: Instance,
  actor: Actor,
  input: z.infer<typeof draftsInput>,
  /** Of each post. */
  keys = input.posts.map((_, i) => `${input.key}-${i}`),
) {
  const added = input.posts.length
  const ids = inst.db.transaction(() =>
    input.posts.flatMap((p, i) =>
      byKey(inst, keys[i])
        ? []
        : store(inst, { ...p, action: 'draft', key: keys[i] }, actor.name).id,
    ),
  )
  if (!ids.length) return { added }
  const what = ids.length === 1 ? 'a draft' : `${ids.length} drafts`
  const did = {
    rows: `Added ${what} from a plan`,
    files: `Added ${what} from photos and videos`,
    deleted: `Put back ${what}`,
  }
  inst.audit.add(actor, 'post.drafts', did[input.of])
  if (input.of !== 'deleted') draftedBy(inst, actor, 'post', ids)
  return { added }
}

/** The posts with one of these texts, out or not. */
export const withTexts = (inst: Instance, texts: string[]) =>
  Array.from({ length: Math.ceil(texts.length / 500) }, (_, i) =>
    inst.db
      .select({ id: posts.id, text: posts.text, at: posts.scheduledAt })
      .from(posts)
      .where(inArray(posts.text, texts.slice(i * 500, (i + 1) * 500)))
      .all(),
  ).flat()

/** Which of these texts a post here has already. */
export const here = (inst: Instance, texts: string[]) =>
  Array.from(new Set(withTexts(inst, texts).map((p) => p.text)))

/** Those of these posts that are drafts, the one written first at the front. */
const drafts = (inst: Instance, ids: string[]) =>
  load(
    inst,
    inst.db
      .select()
      .from(posts)
      .where(and(inArray(posts.id, ids), eq(posts.status, 'draft')))
      .orderBy(asc(posts.createdAt), asc(posts.id))
      .all(),
  )

/**
 * Schedules these drafts: one planned for a time still to come goes out then, the others at the
 * next free posting times, the one written first the soonest. One not ready to go out is left.
 */
export function scheduleAll(inst: Instance, actor: Actor, ids: string[]) {
  const r = saveEach(inst, drafts(inst, ids), (p) => {
    const planned = p.scheduledAt && p.scheduledAt > inst.now()
    store(inst, { ...asSaved(p), action: planned ? 'schedule' : 'queue' }, actor.name)
  })
  if (r.done) inst.audit.add(actor, 'post.schedule', `Scheduled ${some(r.done, 'draft')}`)
  return r
}

/** For the activity log, where what is done to many posts at once is one line. */
const some = (n: number, what: string) => (n === 1 ? `a ${what}` : `${n} ${what}s`)

/** Posts of which nothing is out (or may be) yet, but not those with such a target. */
export const nothingOut = (inst: Instance, but?: SQL) =>
  notInArray(
    posts.id,
    inst.db
      .select({ id: postTargets.postId })
      .from(postTargets)
      .where(
        or(
          but,
          eq(postTargets.status, 'published'),
          isNotNull(postTargets.remoteId),
          isNotNull(postTargets.sending),
        ),
      ),
  )
const waiting = (inst: Instance, but?: SQL) =>
  and(eq(posts.status, 'scheduled'), nothingOut(inst, but))

/**
 * Why some of many posts were left, alike reasons as one, and two at most: each of hundreds of posts
 * can be too long by a number of its own.
 */
function reasons(why: string[]) {
  const alike = Map.groupBy(new Set(why), (w) => w.replace(/\d+/g, ''))
  const each = [...alike.values()].map((ws) =>
    ws[1] ? ws[0].replace(/ \d+ characters?(?= too long)/g, '') : ws[0],
  )
  return each.length > 2 ? [...each.slice(0, 2), 'Open each to see what else is wrong.'] : each
}

/** Saves each of these posts with a change, all in one go. One it does not suit is left as it is: says why. */
const saveEach = (inst: Instance, all: PostDTO[], change: (p: PostDTO) => void) =>
  inst.db.transaction(() => {
    const why: string[] = []
    let done = 0
    for (const p of all)
      try {
        change(p)
        done++
      } catch (e) {
        if (!(e instanceof UserError)) throw e
        why.push(e.message)
      }
    return { done, left: all.length - done, why: reasons(why) }
  })

/** A post as it is, to save again with a change. */
export const asSaved = (p: PostDTO) => ({
  ...p,
  media: p.media.map(({ id, alt, part, skip }) => ({ id, alt, part, skip })),
})

/** These drafts and scheduled posts, less those of which something is out. */
const notOut = (inst: Instance, ids: string[], status: ('draft' | 'scheduled')[]) =>
  load(
    inst,
    inst.db
      .select()
      .from(posts)
      .where(and(inArray(posts.id, ids), inArray(posts.status, status), nothingOut(inst)))
      .all(),
  )

/** Puts other words, or none, in the place of these in drafts and scheduled posts. */
export function replaceWords(
  inst: Instance,
  actor: Actor,
  { ids, find, by }: { ids: string[]; find: string; by: string },
) {
  // In any case, as they are found, and with the quote marks of a phone or a computer.
  const each = Array.from(find, (c) => {
    const marks = ["'‘’", '"“”'].find((m) => m.includes(c))
    return marks ? `[${marks}]` : RegExp.escape(c)
  })
  // Taken out, the space before them goes too.
  const words = new RegExp((by ? '' : ' ?') + each.join(''), 'giu')
  const put = (s: string) => s.replace(words, () => by)
  const has = (s: string | null) => !!s && s.search(words) >= 0
  const all = notOut(inst, ids, ['draft', 'scheduled']).filter((p) =>
    [
      p.text,
      ...p.thread,
      p.firstComment,
      p.likedComment?.text ?? null,
      ...(p.wordAnswer ? wordings(p.wordAnswer) : []),
      p.summary,
      ...Object.values(p.overrides),
    ].some(has),
  )
  const r = saveEach(inst, all, (p) => {
    const next = store(
      inst,
      {
        ...asSaved(p),
        text: put(p.text),
        thread: p.thread.map(put),
        firstComment: p.firstComment && put(p.firstComment),
        likedComment: p.likedComment && { ...p.likedComment, text: put(p.likedComment.text) },
        wordAnswer: p.wordAnswer && {
          ...p.wordAnswer,
          answer: put(p.wordAnswer.answer),
          others: p.wordAnswer.others?.map(put),
        },
        summary: p.summary && put(p.summary).slice(0, MAX_SUMMARY),
        overrides: Object.fromEntries(
          Object.entries(p.overrides).map(([id, text]) => [id, text && put(text)]),
        ),
        action: p.status === 'draft' ? 'draft' : 'schedule',
      },
      actor.name,
    )
    keepBefore(inst, actor, p, next)
  })
  const what = by ? `Replaced “${cut(find, 60)}” with “${cut(by, 60)}”` : `Took “${cut(find, 60)}”`
  if (r.done)
    inst.audit.add(actor, 'post.words', `${what} ${by ? 'in' : 'out of'} ${some(r.done, 'post')}`)
  return r
}

/** Scheduled posts become drafts, each with its time kept. */
export function toDrafts(inst: Instance, actor: Actor, ids: string[]) {
  const r = saveEach(inst, notOut(inst, ids, ['scheduled']), (p) =>
    store(inst, { ...asSaved(p), action: 'draft' }, actor.name),
  )
  if (r.done)
    inst.audit.add(
      actor,
      'post.draft',
      `Made ${r.done === 1 ? 'a scheduled post a draft' : `${r.done} scheduled posts drafts`}`,
    )
  return r
}

const far = (days: number) => `${some(Math.abs(days), 'day')} ${days < 0 ? 'earlier' : 'later'}`

/** Moves drafts and scheduled posts by some days, back with a minus: each keeps its time on the clock. */
export function moveDays(
  inst: Instance,
  actor: Actor,
  { ids, days }: { ids: string[]; days: number },
) {
  const zone = tz(inst)
  const all = notOut(inst, ids, ['draft', 'scheduled']).filter((p) => p.scheduledAt)
  const r = saveEach(inst, all, (p) => {
    const { date, time } = zoned(p.scheduledAt!, zone)
    const at = fromZoned(addDays(date, days), time, zone)
    if (at < inst.now()) throw new UserError('That time is in the past.')
    putAt(inst, actor, p.id, at)
  })
  if (r.done) {
    inst.audit.add(actor, 'post.move', `Moved ${some(r.done, 'post')} ${far(days)}`)
  }
  const other = ids.length - all.length
  if (!other) return r
  const untimed = notOut(inst, ids, ['draft']).some((p) => !p.scheduledAt)
  return {
    ...r,
    left: r.left + other,
    why: [...r.why, untimed ? 'It has no time yet.' : 'A channel has it already.'],
  }
}

/** What a copy of a sent post lacks: files that are no longer here. */
function gone({ filesWere, media }: PostDTO) {
  if (!filesWere) return null
  const many = media.length > 0 || filesWere === 'photos'
  const files = media.length ? 'Some of its files' : `Its ${filesWere}`
  return `${files} ${many ? 'are' : 'is'} only on the channel it was on. Add ${many ? 'them' : 'it'} here.`
}

/**
 * Copies posts to some days later, as drafts at the same time on the clock: for a campaign that comes
 * again. One sent again with the same key after a lost answer is not copied twice.
 */
export function copyDays(
  inst: Instance,
  actor: Actor,
  { ids, days, key }: { ids: string[]; days: number; key: string },
) {
  const zone = tz(inst)
  const all = load(inst, inst.db.select().from(posts).where(inArray(posts.id, ids)).all())
  const made: string[] = []
  const r = saveEach(inst, all, (p) => {
    const was = p.publishedAt ?? p.scheduledAt
    if (!was) throw new UserError('It has no time.')
    if (p.repeat) throw new UserError('It repeats by itself.')
    const { date, time } = zoned(was, zone)
    const at = fromZoned(addDays(date, days), time, zone)
    if (at < inst.now()) throw new UserError('That time is in the past.')
    const its = `${key}-${p.id}`
    if (byKey(inst, its)) return
    const asSent = new Set(p.targets.flatMap((t) => (t.asSent ? t.channelId : [])))
    const copy = {
      ...asSaved(p),
      id: undefined,
      updatedAt: undefined,
      channels: p.channels.filter((id) => channels.exists(inst, id)),
      overrides: Object.fromEntries(Object.entries(p.overrides).filter(([id]) => !asSent.has(id))),
      scheduledAt: at,
      note: cut([p.note, gone(p)].filter(Boolean).join('\n'), 1000) || null,
      action: 'draft' as const,
      key: its,
    }
    made.push(store(inst, copy, actor.name).id)
  })
  if (made.length) {
    inst.audit.add(actor, 'post.drafts', `Copied ${some(made.length, 'post')} ${far(days)}`)
    draftedBy(inst, actor, 'post', made)
  }
  return r
}

/** Posts from before the first one that goes to the channel: later ones leave it out on purpose. */
function waitingWithout(inst: Instance, channel: string) {
  const first = inst.db
    .select({ at: min(posts.createdAt) })
    .from(posts)
    .innerJoin(postTargets, eq(postTargets.postId, posts.id))
    .where(eq(postTargets.channelId, channel))
    .get()?.at
  return and(
    waiting(inst, eq(postTargets.channelId, channel)),
    first ? lt(posts.createdAt, first) : undefined,
  )
}

export const countWithout = (inst: Instance, channel: string) =>
  inst.db.$count(posts, waitingWithout(inst, channel))

/** Sends those posts to the channel too, each at its own time. One that does not fit is left as it is. */
export function addChannel(inst: Instance, actor: Actor, channel: string) {
  const name = channels.nameOf(inst, channels.row(inst, channel).id)
  const all = load(inst, inst.db.select().from(posts).where(waitingWithout(inst, channel)).all())
  const r = saveEach(inst, all, (p) =>
    store(
      inst,
      { ...asSaved(p), channels: [...p.channels, channel], action: 'schedule' },
      actor.name,
    ),
  )
  if (r.done)
    inst.audit.add(actor, 'post.schedule', `Added ${name} to ${some(r.done, 'scheduled post')}`)
  return r
}

/** Posting times that were changed: each with the channel it was one of. */
export type OldTimes = { channel: string; time: string }[]

/** Scheduled posts still at an old posting time, the soonest first. One that repeats at set times keeps its own. */
export function atOldTimes(inst: Instance, old: OldTimes) {
  const all = inst.db
    .select()
    .from(posts)
    .where(
      and(
        waiting(inst),
        gt(posts.scheduledAt, inst.now()),
        or(isNull(posts.repeat), eq(posts.repeat, 'queue')),
      ),
    )
    .orderBy(asc(posts.scheduledAt), asc(posts.createdAt))
    .all()
  return load(inst, all).filter((p) => {
    const zones = new Map(p.channels.map((id) => [id, channels.zoneOf(inst, id)]))
    const at = p.scheduledAt!
    return (
      old.some(
        (o) => zones.has(o.channel) && isAt({ slot: o.time, zone: zones.get(o.channel)! }, at),
      ) && !p.channels.some((id) => timesFor(inst, id).some((s) => isAt(s, at)))
    )
  })
}

/** Moves each of them to the next free posting time from its own day on. Says how many. */
export const leaveOldTimes = (inst: Instance, actor: Actor, old: OldTimes) =>
  inst.db.transaction(() => {
    const all = atOldTimes(inst, old)
    const zone = tz(inst)
    for (const p of all) {
      // Two minutes before its day: a posting time at midnight counts too.
      const day = shift(fromZoned(zoned(p.scheduledAt!, zone).date, '00:00', zone), -120_000)
      const from = new Date(Math.max(+day, +inst.now()))
      putAt(inst, actor, p.id, nextSlot(inst, p.channels, p.labels, from, p.id))
    }
    if (all.length)
      inst.audit.add(
        actor,
        'post.move',
        `Moved ${some(all.length, 'post')} to the new posting times`,
      )
    return all.length
  })

/**
 * After a change of time zone: scheduled posts keep their time on the clock, as 9:00, in the new
 * one. A post whose time there is past already stays at its moment.
 */
export function keepClockTimes(inst: Instance, actor: Actor, before: string) {
  const all = inst.db
    .select({ id: posts.id, at: posts.scheduledAt })
    .from(posts)
    .where(and(waiting(inst), gt(posts.scheduledAt, inst.now())))
    .all()
  let moved = 0
  for (const p of all) {
    const { date, time } = zoned(p.at!, before)
    const at = fromZoned(date, time, tz(inst))
    // That time is over there already: it goes out when it was to.
    if (at < inst.now()) continue
    // Its channels are on the clock of their readers, which stays.
    if (get(inst, p.id).channels.every((id) => channels.row(inst, id).timezone)) continue
    putAt(inst, actor, p.id, at)
    moved++
  }
  if (moved)
    inst.audit.add(
      actor,
      'post.move',
      `Moved ${some(moved, 'post')} to keep their time on the clock`,
    )
}

/**
 * Gives the posts that came due while the queue was paused the next free posting times, the oldest
 * the soonest, so they do not all go out at once. Says how many.
 */
export async function spread(inst: Instance, actor: Actor) {
  await Promise.all(overdue(inst).map(({ id }) => findLost(inst, id)))
  // One that is out somewhere already goes on as soon as the queue does.
  const due = overdue(inst).filter(({ id }) => !get(inst, id).targets.some((t) => t.remoteId))
  for (const { id } of due) {
    const p = get(inst, id)
    putAt(inst, actor, id, nextSlot(inst, p.channels, p.labels, inst.now(), id))
  }
  if (due.length)
    inst.audit.add(
      actor,
      'post.move',
      `Moved ${some(due.length, 'post')} to the next posting times`,
    )
  return due.length
}

/** Deletes these drafts. One scheduled meanwhile is left. */
export function removeDrafts(inst: Instance, actor: Actor, ids: string[]) {
  const deleted = drafts(inst, ids)
  const n = deleted.length
  if (!n) return { deleted }
  const gone = deleted.map((p) => p.id)
  inst.db.delete(posts).where(inArray(posts.id, gone)).run()
  inst.audit.add(actor, 'post.delete', `Deleted ${some(n, 'draft')}`)
  return { deleted }
}

/**
 * Tries failed posts again: now, or `later`, at the next free posting times, the oldest the soonest.
 * One that may be out already is left. Says why some are. `stopped`: why they may no longer go out.
 */
export async function retryAll(
  inst: Instance,
  actor: Actor,
  ids: string[],
  { later, stopped }: { later?: boolean; stopped?: () => string | undefined } = {},
) {
  const oldest = inst.db
    .select({ id: posts.id })
    .from(posts)
    .where(inArray(posts.id, ids))
    .orderBy(asc(posts.scheduledAt))
    .all()
  const all = await Promise.allSettled(
    oldest.map((p) => retry(inst, actor, p.id, { unsure: false, later, stopped })),
  )
  const left = all.flatMap((r) => (r.status === 'rejected' ? [errMsg(r.reason)] : []))
  return { retried: all.length - left.length, why: reasons(left) }
}
