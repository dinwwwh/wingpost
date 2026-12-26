import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  notInArray,
  or,
  type SQL,
  sql,
} from 'drizzle-orm'
import { z } from 'zod'

import type { Actor } from '../../core/auth/provider'
import { newId } from '../../core/auth/tokens'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublic } from '../../core/public-fetch'
import { jobs } from '../../core/schema'
import { allows, type Scope } from '../../core/scopes'
import { shift } from '../../core/time'
import { platform } from '../platforms'
import { cut, filesPerPart, onChannel, textFor } from '../platforms/count'
import { type LinkCard, loadCard } from '../platforms/link-card'
import { media, postMedia, posts, type PostStatus, postTargets } from '../schema'
import { fromZoned, nextRepeat, zoned } from '../time'
import { auditPost } from './audit'
import * as channels from './channels'
import * as lost from './lost'
import {
  mediaRows,
  NOT_IN_LIBRARY,
  once,
  OPTIONS,
  outOn,
  problems,
  row,
  type SaveInput,
  saveInput,
  someOut,
} from './post-rules'
import { queuePaused, tz } from './settings'
import { laterTimes, minute, nextSlot, timesFor } from './slots'
import * as takedown from './takedown'

type PostRow = typeof posts.$inferSelect
type TargetRow = typeof postTargets.$inferSelect

/** When a post sits on the calendar: published, else scheduled, else last edited (epoch ms). */
const when = sql<number>`COALESCE(${posts.publishedAt}, ${posts.scheduledAt}, ${posts.updatedAt})`

export type PostDTO = ReturnType<typeof toDTO>

function toDTO(
  p: PostRow,
  targets: TargetRow[],
  media: {
    id: string
    name: string
    kind: string
    alt: string
    path: string
    width: number | null
    height: number | null
    cover: number | null
    coverPhoto: Date | null
    ai: boolean
    part: number
    skip: string[]
  }[],
) {
  const { saveKey: _, ...rest } = p
  return {
    ...rest,
    channels: targets.map((t) => t.channelId),
    targets: targets.map(({ postId: _p, remoteParts: _r, ...t }) => t),
    /** Text written for one channel only, by channel id. */
    overrides: Object.fromEntries(
      targets.flatMap((t) => (t.textOverride === null ? [] : [[t.channelId, t.textOverride]])),
    ) as Record<string, string>,
    media,
  }
}

/** The files on these posts in order, with the alt text written for the post, else the file's own. */
export const mediaOf = (inst: Instance, ids: string[]) =>
  inst.db
    .select({
      postId: postMedia.postId,
      id: media.id,
      name: media.name,
      kind: media.kind,
      mime: media.mime,
      size: media.size,
      width: media.width,
      height: media.height,
      seconds: media.seconds,
      cover: media.cover,
      coverPhoto: media.coverPhoto,
      ai: media.ai,
      part: postMedia.part,
      skip: postMedia.skip,
      alt: sql<string>`COALESCE(${postMedia.alt}, ${media.alt})`,
      fileKey: media.fileKey,
    })
    .from(postMedia)
    .innerJoin(media, eq(media.id, postMedia.mediaId))
    .where(inArray(postMedia.postId, ids))
    .orderBy(asc(postMedia.position))
    .all()

function load(inst: Instance, rows: PostRow[]): PostDTO[] {
  if (!rows.length) return []
  // SQLite takes at most 32766 values in one query: a long calendar range loads in batches.
  if (rows.length > 1000)
    return Array.from({ length: Math.ceil(rows.length / 1000) }, (_, i) =>
      load(inst, rows.slice(i * 1000, (i + 1) * 1000)),
    ).flat()
  const ids = rows.map((r) => r.id)
  const targets = inst.db.select().from(postTargets).where(inArray(postTargets.postId, ids)).all()
  const targetsOf = Map.groupBy(targets, (t) => t.postId)
  const filesOf = Map.groupBy(mediaOf(inst, ids), (m) => m.postId)
  return rows.map((r) =>
    toDTO(
      r,
      targetsOf.get(r.id) ?? [],
      (filesOf.get(r.id) ?? []).map(
        ({ fileKey, id, name, kind, alt, width, height, cover, coverPhoto, ai, part, skip }) => ({
          id,
          name,
          kind,
          alt,
          path: `media/${fileKey}`,
          width,
          height,
          cover,
          coverPhoto,
          ai,
          part,
          skip,
        }),
      ),
    ),
  )
}

/** The post's row, or a "not found" error. */
function must(inst: Instance, id: string) {
  const r = row(inst, id)
  if (!r) throw new UserError('Post not found', 'NOT_FOUND')
  return r
}

export const get = (inst: Instance, id: string): PostDTO => load(inst, [must(inst, id)])[0]

const busy = () => new UserError('This post is being published right now.', 'CONFLICT')
const deleting = () => new UserError('This post is being deleted.', 'CONFLICT')
/** Out already, going out right now, or being taken down: it cannot be changed any more. */
const isOut = (s: PostStatus) => s === 'published' || s === 'publishing' || s === 'deleting'
/** Earlier than a minute ago (a minute of slack for a slow click). */
const inPast = (inst: Instance, at: Date) => at < shift(inst.now(), -60_000)

/** Draft access may change only drafts. Returns the post. */
export function changeable(inst: Instance, scope: Scope, id: string, verb: string) {
  const p = get(inst, id)
  if (!allows(scope, 'write') && p.status !== 'draft')
    throw new UserError(`Draft access can only ${verb} drafts.`, 'FORBIDDEN')
  return p
}

/** Posts that go to any of these channels. */
const onChannels = (inst: Instance, ids: string[]) =>
  inArray(
    posts.id,
    inst.db
      .select({ id: postTargets.postId })
      .from(postTargets)
      .where(inArray(postTargets.channelId, ids)),
  )

/** Posts with every word of `q` in what they say on any channel, thread and first comment included. */
const saying = (q: string | undefined) =>
  q?.trim()
    ? sql`has_words(concat_ws(' ', ${posts.text}, ${posts.thread}, ${posts.firstComment}, (select group_concat(${postTargets.textOverride}, ' ') from ${postTargets} where ${postTargets.postId} = ${posts.id})), ${q})`
    : undefined

export function list(
  inst: Instance,
  opts: {
    q?: string
    from?: Date
    to?: Date
    status?: PostStatus[]
    channels?: string[]
    /** Only those that go out again and again. */
    repeating?: boolean
    /** Oldest first by default. 'next': posts still to come, soonest first, then the rest newest first. */
    order?: 'newest' | 'next'
    /** Default 1000, or no cap for a from-to range (the calendar's). */
    limit?: number | 'all'
    /**
     * By id, those after this one: the export goes a page at a time, and a post edited meanwhile
     * keeps its place ('' starts).
     */
    after?: string
  } = {},
): PostDTO[] {
  const t = inst.now()
  const where: (SQL | undefined)[] = []
  if (opts.channels) where.push(onChannels(inst, opts.channels))
  where.push(saying(opts.q))
  if (opts.from !== undefined) where.push(gte(when, opts.from.getTime()))
  if (opts.to !== undefined) where.push(lt(when, opts.to.getTime()))
  if (opts.status?.length) where.push(inArray(posts.status, opts.status))
  if (opts.repeating) where.push(isNotNull(posts.repeat))
  if (opts.after !== undefined) where.push(gt(posts.id, opts.after))
  const q = inst.db
    .select()
    .from(posts)
    .where(and(...where))
    .orderBy(
      ...(opts.after !== undefined
        ? []
        : opts.order === 'next'
          ? [sql`${when} < ${+t}`, sql`case when ${when} >= ${+t} then ${when} end`, desc(when)]
          : [opts.order === 'newest' ? desc(when) : asc(when)]),
      // Posts at the same time always in the same order, so pages never overlap.
      asc(posts.id),
    )
  const limit = opts.limit ?? (opts.from && opts.to ? 'all' : 1000)
  return load(inst, (limit === 'all' ? q : q.limit(limit)).all())
}

/** Posts that repeat and are not out, as they will be at each later time from `from` until `to`. */
export function repeats(
  inst: Instance,
  { from, to, ...opts }: { from: Date; to: Date; channels?: string[] },
) {
  const all = list(inst, {
    ...opts,
    repeating: true,
    to,
    status: ['scheduled', 'failed'],
    limit: 'all',
  })
  return all.flatMap((p) =>
    laterTimes(inst, p, from, to).map((scheduledAt) => ({
      ...p,
      status: 'scheduled' as const,
      failReason: null,
      scheduledAt,
    })),
  )
}

/** The post's next try is by `at`: not one waiting out a backoff or a rate limit. */
const triesBy = (at: Date) =>
  sql`exists (select 1 from ${jobs} where ${jobs.dedupeKey} = 'post:' || ${posts.id} and ${jobs.status} = 'pending' and ${jobs.runAt} <= ${+at})`

/** True while a post is publishing or tries within a minute, so the screens on show look often. */
export function publishingSoon(inst: Instance) {
  // Being taken down counts too: the screens show how it goes.
  const going = or(
    eq(posts.status, 'publishing'),
    and(
      eq(posts.status, 'deleting'),
      sql`exists (select 1 from ${postTargets} where ${postTargets.postId} = ${posts.id} and ${postTargets.takedown} = 'pending')`,
    ),
  )
  // Nothing new starts while the queue is paused.
  const due = and(eq(posts.status, 'scheduled'), triesBy(shift(inst.now(), 60_000)))
  return !!inst.db
    .select({ id: posts.id })
    .from(posts)
    .where(queuePaused(inst) ? going : or(going, due))
    .limit(1)
    .get()
}

/**
 * Wingpost was off for more than a day past a post's time `due`. The time the queue was paused
 * after it came due does not count (that was your call): a post held over a weekend goes on
 * resume. Sending it so late could do harm, so you decide. A restore pauses the queue too: a
 * post already late in the backup was late before that pause.
 */
export function missed(inst: Instance, due: Date) {
  const now = +inst.now()
  const paused = inst.settings.get('queuePausedAt', 0)
  // Still paused: as if resumed now.
  const resumed = queuePaused(inst) ? now : inst.settings.get('queueResumedAt', 0)
  let late = now - +due
  // A resume saved while the clock ran ahead is not one.
  if (paused <= resumed && resumed <= now) late -= Math.max(0, resumed - Math.max(paused, +due))
  return late > MISSED_MS
}
const MISSED_MS = 24 * 3600_000

/** Scheduled posts whose next try has come, the oldest first: they go out now (not held as missed). */
export const overdue = (inst: Instance) =>
  inst.db
    .select({ id: posts.id, text: posts.text, at: jobs.runAt, job: jobs.payload })
    .from(posts)
    .innerJoin(jobs, eq(jobs.dedupeKey, sql`'post:' || ${posts.id}`))
    .where(
      and(eq(posts.status, 'scheduled'), eq(jobs.status, 'pending'), lte(jobs.runAt, inst.now())),
    )
    .orderBy(jobs.runAt)
    .all()
    .filter((j) => !missed(inst, j.at))

/**
 * Gives the posts that came due while the queue was paused the next free posting times, the oldest
 * the soonest, so they do not all go out at once. Says how many.
 */
export async function spread(inst: Instance, actor: Actor) {
  await Promise.all(overdue(inst).map(({ id }) => findLost(inst, id)))
  // One that is out somewhere already goes on as soon as the queue does.
  const due = overdue(inst).filter(({ id }) => !get(inst, id).targets.some((t) => t.remoteId))
  for (const { id } of due)
    move(inst, actor, id, nextSlot(inst, get(inst, id).channels, inst.now(), id))
  return due.length
}

/** Scheduled posts still to go out on a channel. */
export const scheduledOn = (inst: Instance, channelId: string) =>
  inst.db
    .select({ n: sql<number>`count(*)` })
    .from(postTargets)
    .innerJoin(posts, eq(posts.id, postTargets.postId))
    .where(
      and(
        eq(postTargets.channelId, channelId),
        eq(postTargets.status, 'pending'),
        eq(posts.status, 'scheduled'),
      ),
    )
    .get()!.n

/** Posts by status; only those going to these channels, or with these words, when given. */
export function counts(inst: Instance, channelIds?: string[], q?: string) {
  const rows = inst.db
    .select({ status: posts.status, n: sql<number>`count(*)` })
    .from(posts)
    .where(and(channelIds && onChannels(inst, channelIds), saying(q)))
    .groupBy(posts.status)
    .all()
  const c: Record<PostStatus, number> = {
    draft: 0,
    scheduled: 0,
    publishing: 0,
    published: 0,
    failed: 0,
    deleting: 0,
  }
  for (const r of rows) c[r.status] = r.n
  return c
}

/** Drafts with no time yet: they are on no day of the calendar. */
export const undated = (inst: Instance) =>
  inst.db
    .select({ n: sql<number>`count(*)` })
    .from(posts)
    .where(and(eq(posts.status, 'draft'), isNull(posts.scheduledAt)))
    .get()!.n

/** In SQL over post_targets joined with posts: the text a channel got (its own version, else the post's). */
export const channelText = sql<string>`COALESCE(${postTargets.textOverride}, ${posts.text})`

const CHANGED = '|changed'
const changedSince = () =>
  new UserError(
    'This post changed since you opened it. Copy your text, then close it and open it again.',
    'CONFLICT',
  )

/** The post a save with this key made, if any (also when it was changed since without a key). */
export const byKey = (inst: Instance, key: string | undefined) =>
  key
    ? inst.db
        .select()
        .from(posts)
        .where(inArray(posts.saveKey, [key, key + CHANGED]))
        .get()
    : undefined

/** Which files a post has, on which of its thread posts, and which channels do not get them. */
const places = (files: { id: string; part?: number; skip?: string[] }[] = []) =>
  files.map((m) => [m.id, m.part ?? 0, ...(m.skip ?? []).toSorted()].join(' '))

/** True when `input` asks for what post `id` already holds, on the channels it is not out on yet. */
function sameAs(inst: Instance, id: string, input: SaveInput) {
  const was = get(inst, id)
  const out = outOn(inst, id)
  const json = (x: unknown) => JSON.stringify(x)
  return (
    input.text === was.text &&
    (input.story ?? was.story) === was.story &&
    OPTIONS.every((k) => input[k] === undefined || json(input[k]) === json(was[k])) &&
    json(input.thread ?? []) === json(was.thread) &&
    json(input.channels.toSorted()) === json(was.channels.toSorted()) &&
    (input.firstComment?.trim() ? input.firstComment : null) === was.firstComment &&
    json(places(input.media)) === json(places(was.media)) &&
    input.channels.every(
      (ch) => out.has(ch) || (input.overrides?.[ch] ?? null) === (was.overrides[ch] ?? null),
    )
  )
}

/** A draft that `input` would leave as it is: the same content, planned time and alt text. */
function unchanged(inst: Instance, id: string, input: SaveInput) {
  const was = get(inst, id)
  return (
    was.status === 'draft' &&
    (input.scheduledAt?.getTime() ?? null) === (was.scheduledAt?.getTime() ?? null) &&
    (input.media ?? []).every((m, i) => m.alt == null || m.alt === was.media[i]?.alt) &&
    sameAs(inst, id, input)
  )
}

/** Saves a post for `actor` and logs it. Draft access keeps to drafts. */
export function save(inst: Instance, actor: Actor, input: SaveInput): PostDTO {
  if (input.action !== 'draft' && !allows(actor.scope, 'write'))
    throw new UserError('This session can save drafts only.', 'FORBIDDEN')
  // Sent again after its answer was lost: it changes what the first one saved, and a post that
  // went out meanwhile is left as it is.
  const again = byKey(inst, input.key)
  if (again && input.id && input.id !== again.id)
    throw new UserError('That save key belongs to another post. Use a new one.', 'CONFLICT')
  if (again) {
    if (again.status === 'deleting') throw deleting()
    if (again.status === 'publishing' || again.status === 'published' || someOut(inst, again.id)) {
      // The same save again: done. A change made after the lost answer never goes in (a channel,
      // a version, the comment or the files too).
      if (input.action !== 'draft' && sameAs(inst, again.id, input)) return get(inst, again.id)
      throw new UserError(
        'This post went out meanwhile, as it was before your change. Copy your text, then close it and open it again.',
        'CONFLICT',
      )
    }
    // Changed by someone else since (an agent): not written over.
    if (again.saveKey !== input.key) throw changedSince()
    input = { ...input, id: again.id, updatedAt: undefined }
  }
  if (input.id) changeable(inst, actor.scope, input.id, 'change')
  // A draft saved again as it is: nothing is written or logged, so a change saved meanwhile in
  // another window is not refused because of it.
  if (input.id && input.action === 'draft' && unchanged(inst, input.id, input))
    return get(inst, input.id)
  const p = store(inst, input, actor.name)
  auditPost(inst, actor, `post.${input.action}`, p)
  return p
}

/** A post the app writes itself, named after what it is `from`. One not ready to go out is a draft. */
export function saveFrom(
  inst: Instance,
  from: string,
  become: 'draft' | 'queue' | 'now',
  input: Pick<SaveInput, 'channels' | 'text' | 'media'>,
) {
  const put = (what: typeof become) => {
    const action = what === 'now' ? 'schedule' : what
    // Scheduled for now, not published now: a paused queue holds it.
    const at = what === 'now' ? { scheduledAt: inst.now() } : {}
    const p = store(inst, { ...input, ...at, action }, from)
    auditPost(inst, null, `post.${action}`, p)
    return p
  }
  try {
    return put(become)
  } catch (e) {
    if (become === 'draft' || !(e instanceof UserError)) throw e
    return put('draft')
  }
}

/** Many posts at once, as drafts (rows of a spreadsheet): all of them, or none. */
export const draftsInput = z.object({
  posts: z
    .array(
      z.object({
        text: saveInput.shape.text,
        scheduledAt: z.date().nullable(),
        channels: saveInput.shape.channels,
        media: saveInput.shape.media,
        firstComment: saveInput.shape.firstComment,
      }),
    )
    .min(1)
    .max(500, 'Add at most 500 posts at once.'),
  /** Sent again with the same key after a lost answer, they are not added twice. */
  key: z.string().min(16).max(60),
})
export function saveDrafts(inst: Instance, actor: Actor, input: z.infer<typeof draftsInput>) {
  const added = input.posts.length
  if (byKey(inst, `${input.key}-0`)) return { added }
  inst.db.transaction(() => {
    for (const [i, p] of input.posts.entries())
      store(inst, { ...p, action: 'draft', key: `${input.key}-${i}` }, actor.name)
  })
  const what = added === 1 ? 'a draft' : `${added} drafts`
  inst.audit.add(actor, 'post.drafts', `Added ${what} from a spreadsheet`)
  return { added }
}

/**
 * Schedules these drafts: one planned for a time still to come goes out then, the others at the
 * next free posting times, the one written first the soonest. One not ready to go out is left.
 */
export function scheduleAll(inst: Instance, actor: Actor, ids: string[]) {
  const drafts = load(
    inst,
    inst.db
      .select()
      .from(posts)
      .where(and(inArray(posts.id, ids), eq(posts.status, 'draft')))
      .orderBy(asc(posts.createdAt), asc(posts.id))
      .all(),
  )
  return saveEach(inst, drafts, (p) => {
    const planned = p.scheduledAt && p.scheduledAt > inst.now()
    save(inst, actor, { ...asSaved(p), action: planned ? 'schedule' : 'queue' })
  })
}

/** Posts of which nothing is out (or may be) yet, but not those with such a target. */
const nothingOut = (inst: Instance, but?: SQL) =>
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

/** Saves each of these posts with a change, all in one go. One it does not suit is left as it is: says why. */
const saveEach = (inst: Instance, all: PostDTO[], change: (p: PostDTO) => void) =>
  inst.db.transaction(() => {
    const why = new Set<string>()
    let done = 0
    for (const p of all)
      try {
        change(p)
        done++
      } catch (e) {
        if (!(e instanceof UserError)) throw e
        why.add(e.message)
      }
    return { done, left: all.length - done, why: [...why] }
  })

/** A post as it is, to save again with a change. */
const asSaved = (p: PostDTO) => ({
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
  // In any case, as they are found. Taken out, the space before them goes too.
  const words = new RegExp((by ? '' : ' ?') + RegExp.escape(find), 'giu')
  const put = (s: string) => s.replace(words, () => by)
  const has = (s: string | null) => !!s && s.search(words) >= 0
  const all = notOut(inst, ids, ['draft', 'scheduled']).filter((p) =>
    [p.text, ...p.thread, p.firstComment, ...Object.values(p.overrides)].some(has),
  )
  const r = saveEach(inst, all, (p) =>
    store(
      inst,
      {
        ...asSaved(p),
        text: put(p.text),
        thread: p.thread.map(put),
        firstComment: p.firstComment && put(p.firstComment),
        overrides: Object.fromEntries(
          Object.entries(p.overrides).map(([id, text]) => [id, text && put(text)]),
        ),
        action: p.status === 'draft' ? 'draft' : 'schedule',
      },
      actor.name,
    ),
  )
  const what = by ? `Replaced “${cut(find, 60)}” with “${cut(by, 60)}”` : `Took “${cut(find, 60)}”`
  if (r.done)
    inst.audit.add(
      actor,
      'post.words',
      `${what} ${by ? 'in' : 'out of'} ${r.done === 1 ? 'a post' : `${r.done} posts`}`,
    )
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

const waitingWithout = (inst: Instance, channel: string) =>
  waiting(inst, eq(postTargets.channelId, channel))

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
    inst.audit.add(
      actor,
      'post.schedule',
      `Added ${name} to ${r.done === 1 ? 'a scheduled post' : `${r.done} scheduled posts`}`,
    )
  return r
}

/** The parts of a thread already out on a channel cannot change: the rest is matched to them by position. */
function keepLiveParts(inst: Instance, post: PostRow, input: SaveInput) {
  const sent = inst.db.select().from(postTargets).where(eq(postTargets.postId, post.id)).all()
  const liveFiles = mediaOf(inst, [post.id])
  for (const tg of sent) {
    const n = tg.remoteParts?.length ?? 0
    if (!n || tg.status === 'published' || !input.channels.includes(tg.channelId)) continue
    const ch = channels.find(inst, tg.channelId)
    if (!ch) continue
    const p = platform(ch.platform)
    // One text only (Telegram): the adapter itself splits it. With its files out, the words may still
    // be to come, and can change; the second part says that they are out.
    const whole = !p.threads && !p.firstComment
    const oneText = whole && n === 1
    const on = channels.nameOf(inst, ch.id)
    // The photos and videos of what is out: changed, the post would show what is not there.
    // Telegram can still send the text alone.
    const now = onChannel(
      tg.channelId,
      { ...input, noThread: input.noThread ?? post.noThread },
      input.media ?? [],
    )
    const was = onChannel(tg.channelId, post, liveFiles)
    const out = (all: { id: string; part: number }[]) =>
      all.flatMap((m) => (filesPerPart(p.threads) ? (m.part < n ? `${m.id} ${m.part}` : []) : m.id))
    const files = out(now.files)
    const were = out(was.files)
    // Each photo of a story went out on its own: those still to come may change.
    if (post.story) {
      if (files.slice(0, n).join() === were.slice(0, n).join()) continue
      throw new UserError(
        `${n === 1 ? 'The first photo or video is' : `The first ${n} photos and videos are`} already live on ${on}: leave ${n === 1 ? 'it' : 'them'} in place.`,
        'CONFLICT',
      )
    }
    if (files.join() !== were.join() && !(oneText && !files.length))
      throw new UserError(
        `The photos and videos of this post are already live on ${on}: leave them as they are.`,
        'CONFLICT',
      )
    if (oneText) continue
    const parts = (text: string, thread: string[], comment: string | null | undefined) => {
      const out = textFor(p.threads, text, thread)
      if (p.firstComment && comment?.trim()) out.push(comment)
      return JSON.stringify(out.slice(0, n))
    }
    const before = parts(tg.textOverride ?? post.text, was.thread, post.firstComment)
    const after = parts(
      input.overrides?.[tg.channelId] ?? input.text,
      now.thread,
      input.firstComment,
    )
    if (before !== after)
      throw new UserError(
        whole
          ? `The words of this post are already live on ${on}: leave them as they are.`
          : n === 1
            ? `The first part of this post is already live on ${on}: leave it as it is.`
            : `The first ${n} parts of this post are already live on ${on}: leave them as they are.`,
        'CONFLICT',
      )
  }
}

function store(inst: Instance, raw: SaveInput, createdBy: string): PostDTO {
  const t = inst.now()
  const existing = raw.id ? must(inst, raw.id) : undefined
  const input = { ...once(raw), story: raw.story ?? existing?.story ?? false }
  if (existing?.status === 'publishing') throw busy()
  if (existing?.status === 'published')
    throw new UserError('This post is already published and cannot be changed.', 'CONFLICT')
  if (existing?.status === 'deleting') throw deleting()
  // Someone (an AI agent, another tab) saved it meanwhile: never write over their change unseen.
  if (existing && input.updatedAt && +existing.updatedAt !== +input.updatedAt) throw changedSince()
  if (existing) keepLiveParts(inst, existing, input)
  if (existing && existing.story !== input.story && someOut(inst, existing.id))
    throw new UserError(
      `This post is out on some channels already, so it stays ${existing.story ? 'a story' : 'a normal post'}.`,
      'CONFLICT',
    )
  // Votes already cast are for the answers as they were.
  if (
    existing &&
    input.poll !== undefined &&
    JSON.stringify(input.poll) !== JSON.stringify(existing.poll) &&
    someOut(inst, existing.id)
  )
    throw new UserError(
      'This post is out on some channels already, so its poll stays as it is.',
      'CONFLICT',
    )
  if (input.action === 'draft' && existing && someOut(inst, existing.id))
    throw new UserError(
      'This post is out on some channels already, so it cannot be a draft again. Schedule it instead.',
      'CONFLICT',
    )
  // A channel the post is already out on may since be removed or turned off: that part is done.
  const done = outOn(inst, existing?.id)
  const due = input.channels.filter((c) => !done.has(c))
  for (const id of due)
    if (!channels.exists(inst, id))
      throw new UserError(
        `There is no channel “${id}”: it was removed, or its id is wrong.`,
        'NOT_FOUND',
      )
  if (mediaRows(inst, input.media ?? []).length !== (input.media?.length ?? 0))
    throw new UserError(NOT_IN_LIBRARY)

  if (input.scheduledAt && Number.isNaN(+input.scheduledAt))
    throw new UserError('Pick a real date and time.')
  let status: PostStatus = 'draft'
  // Left out: as it was. Null: cleared.
  let at: Date | null =
    input.scheduledAt === undefined ? (existing?.scheduledAt ?? null) : input.scheduledAt
  // Published now, a post that repeats goes out again at its usual time.
  const sameTime = input.action !== 'queue' && +(at ?? 0) === +(existing?.scheduledAt ?? 0)
  const repeatFrom = (sameTime && existing?.repeatFrom) || (input.action === 'now' ? at : null)
  if (input.action !== 'draft') {
    const errs = problems(inst, input)
    if (errs.length) throw new UserError(errs.join(' '))
    status = 'scheduled'
    if (input.action === 'now') at = t
    else if (input.action === 'queue') at = nextSlot(inst, due, t, input.id)
    else {
      if (!at) throw new UserError('Pick a date and time.')
      // A scheduled post held past its time (a paused queue, a rate limit) keeps it when edited.
      // The composer shows minutes only, so the same minute counts.
      const old = existing?.status === 'scheduled' ? existing.scheduledAt : null
      if (old && minute(at) === minute(old)) at = old
      else if (inPast(inst, at))
        throw new UserError('That time is in the past. Pick a later time or use Publish now.')
    }
  }

  const id = existing?.id ?? newId()
  const fields = {
    // Drizzle leaves alone what is undefined.
    ...Object.fromEntries(OPTIONS.map((k) => [k, input[k]])),
    status,
    text: input.text,
    thread: input.thread ?? [],
    firstComment: input.firstComment?.trim() ? input.firstComment : null,
    story: input.story,
    repeatFrom,
    scheduledAt: at,
    // An edit without a key (an agent's) marks the key: the composer's save sent again after a lost
    // answer then finds the post changed, rather than make it again or write over it.
    saveKey:
      input.key ??
      (existing?.saveKey && !existing.saveKey.endsWith(CHANGED)
        ? existing.saveKey + CHANGED
        : (existing?.saveKey ?? null)),
    updatedAt: t,
  }
  inst.db.transaction((tx) => {
    if (existing)
      tx.update(posts)
        .set({ ...fields, failReason: null })
        .where(eq(posts.id, id))
        .run()
    else
      tx.insert(posts)
        .values({ ...fields, id, createdBy, createdAt: t })
        .run()
    // Channels that already have this post (or part of it) keep their row: an edit never resends it there.
    const picked = (ch: string) => input.channels.includes(ch)
    const rows = tx
      .select()
      .from(postTargets)
      .where(eq(postTargets.postId, id))
      .all()
      .filter(
        (r) =>
          r.status === 'published' ||
          !!r.remoteParts?.length ||
          // A send still to be settled, or a wait for a rate limit, stays only on a channel the
          // post still goes to.
          (picked(r.channelId) && (r.sending != null || (!!r.retryAt && r.retryAt > t))),
      )
    const live = rows.map((r) => r.channelId)
    // A channel the post is out on keeps the text it went out with, as its own version.
    if (existing && existing.text !== input.text)
      for (const r of rows)
        if (r.status === 'published' && r.textOverride === null)
          tx.update(postTargets)
            .set({ textOverride: existing.text })
            .where(and(eq(postTargets.postId, id), eq(postTargets.channelId, r.channelId)))
            .run()
    tx.delete(postTargets)
      .where(and(eq(postTargets.postId, id), notInArray(postTargets.channelId, live)))
      .run()
    const kept = (ch: string) =>
      and(
        eq(postTargets.postId, id),
        eq(postTargets.channelId, ch),
        ne(postTargets.status, 'published'),
      )
    for (const r of rows.filter((r) => r.status !== 'published'))
      if (picked(r.channelId))
        // Kept and not out yet: it takes the new version. An edit is the person's go-ahead too, so
        // one that failed is tried again, also when its last answer was lost.
        tx.update(postTargets)
          .set({
            textOverride: input.overrides?.[r.channelId] ?? null,
            ...(r.status === 'failed' && { status: 'pending', error: null, sending: null }),
          })
          .where(kept(r.channelId))
          .run()
      // Taken off the post with part of it out: what is out stays, nothing more goes there.
      else
        tx.update(postTargets)
          .set({ status: 'published', sending: null, error: null, publishedAt: t })
          .where(kept(r.channelId))
          .run()
    const fresh = input.channels.filter((ch) => !live.includes(ch))
    if (fresh.length)
      tx.insert(postTargets)
        .values(
          fresh.map((ch) => ({
            postId: id,
            channelId: ch,
            textOverride: input.overrides?.[ch] ?? null,
          })),
        )
        .run()
    tx.delete(postMedia).where(eq(postMedia.postId, id)).run()
    const m = input.media ?? []
    // Alt text the same as the file's own is not the post's: it follows the file's when changed.
    const own = new Map(mediaRows(inst, m).map((r) => [r.id, r.alt]))
    if (m.length)
      tx.insert(postMedia)
        .values(
          m.map((x, i) => ({
            postId: id,
            mediaId: x.id,
            position: i,
            part: x.part ?? 0,
            skip: x.skip ?? [],
            alt: x.alt == null || x.alt === own.get(x.id) ? null : x.alt,
          })),
        )
        .run()
    // A kept time that has passed goes as soon as it can (never counted as missed).
    if (status === 'scheduled') queuePublish(inst, id, at! < t ? t : at!, input.action === 'now')
    else inst.jobs.cancel(`post:${id}`)
  })
  return get(inst, id)
}

/**
 * Tries to publish (or take down) a post this many times before it shows as failed: over about an
 * hour, so it outlives an outage of its platform or of the server's own internet.
 */
export const ATTEMPTS = 8

/**
 * Queues the publish job for a post, replacing any queued one. In the same transaction as the
 * post's own change: on a full disk or in a power cut it would else say Scheduled and never go out.
 * `atOnce`: not from the queue.
 */
const queuePublish = (inst: Instance, id: string, at: Date, atOnce = false) =>
  inst.jobs.enqueue(
    'post.publish',
    { postId: id, atOnce },
    { runAt: at, dedupeKey: `post:${id}`, maxAttempts: ATTEMPTS },
  )

/** When a post that repeats goes out again: its next time still to come. */
const againAt = (inst: Instance, p: PostRow) =>
  p.repeat &&
  nextRepeat(p.repeatFrom ?? p.scheduledAt ?? inst.now(), p.repeat, tz(inst), inst.now())

/**
 * A post that repeats failed. It goes on repeating, so once it is mended all later ones are too.
 * Not mended by its next time, a copy of it goes out then.
 */
export function repeatFailed(inst: Instance, id: string) {
  const at = againAt(inst, must(inst, id))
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
  const at = due ?? againAt(inst, { ...p, repeat })
  const on = inst.db
    .select({ channelId: postTargets.channelId, textOverride: postTargets.textOverride })
    .from(postTargets)
    .where(eq(postTargets.postId, id))
    .all()
    .filter((tg) => channels.exists(inst, tg.channelId))
  if (!at || !on.length) return
  const files = inst.db.select().from(postMedia).where(eq(postMedia.postId, id)).all()
  const postId = newId()
  inst.db.transaction((tx) => {
    tx.insert(posts)
      .values({
        ...p,
        id: postId,
        status: 'scheduled',
        repeat,
        repeatFrom: null,
        sharedAt: null,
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
      .values(on.map((tg) => ({ ...tg, postId })))
      .run()
    if (files.length)
      tx.insert(postMedia)
        .values(files.map((m) => ({ ...m, postId })))
        .run()
    // A change saved in a composer opened before is refused: it would make this one repeat too.
    tx.update(posts).set({ repeat: null, updatedAt: t }).where(eq(posts.id, id)).run()
    queuePublish(inst, postId, at)
  })
  auditPost(inst, null, 'post.repeat', get(inst, postId))
}

/**
 * Deletes a post for `actor` and logs it. Draft access keeps to drafts. A post out somewhere is
 * taken down there first, in the background; it is deleted here once that is done. Asked again
 * while it is taken down, it tries the channels that failed again, or with `byHand`, takes the
 * person's word that they took it down there themselves.
 */
export function remove(inst: Instance, actor: Actor, id: string, byHand = false) {
  const p = changeable(inst, actor.scope, id, 'delete')
  if (p.status === 'publishing') throw busy()
  if (p.status === 'deleting') return { ok: true, deleted: takedown.again(inst, actor, p, byHand) }
  const targets = inst.db.select().from(postTargets).where(eq(postTargets.postId, id)).all()
  const live = targets.filter(takedown.isLive).map((t) => t.channelId)
  if (!live.length) {
    inst.db.transaction((tx) => {
      tx.delete(posts).where(eq(posts.id, id)).run() // its targets, media links and stats go with it
      inst.jobs.cancel(`post:${id}`)
    })
    auditPost(inst, actor, 'post.delete', p)
    return { ok: true, deleted: true }
  }
  inst.db.transaction((tx) => {
    tx.update(posts)
      .set({ status: 'deleting', failReason: null, updatedAt: inst.now() })
      .where(eq(posts.id, id))
      .run()
    for (const t of targets)
      tx.update(postTargets)
        .set({
          takedown: live.includes(t.channelId) ? 'pending' : 'done',
          error: null,
          retryAt: null,
        })
        .where(and(eq(postTargets.postId, id), eq(postTargets.channelId, t.channelId)))
        .run()
    inst.jobs.cancel(`post:${id}`)
    takedown.queue(inst, id)
  })
  auditPost(inst, actor, 'post.takedown', p)
  return { ok: true, deleted: false }
}

/** Deletes these drafts. One scheduled meanwhile is left. */
export function removeDrafts(inst: Instance, actor: Actor, ids: string[]) {
  const gone = inst.db
    .delete(posts)
    .where(and(inArray(posts.id, ids), eq(posts.status, 'draft')))
    .returning({ id: posts.id })
    .all().length
  if (gone)
    inst.audit.add(actor, 'post.delete', `Deleted ${gone === 1 ? 'a draft' : `${gone} drafts`}`)
  return { deleted: gone }
}

/** Moves a post to another time for `actor` (drag and drop on the calendar) and logs it. A failed post moved later is tried again then. */
export function move(inst: Instance, actor: Actor, id: string, at: Date) {
  const p = changeable(inst, actor.scope, id, 'move')
  if (p.status === 'publishing') throw busy()
  if (isOut(p.status)) throw new UserError('Published posts stay where they are.', 'CONFLICT')
  if (p.scheduledAt && +p.scheduledAt === +at) return p
  if (p.status !== 'draft' && inPast(inst, at)) throw new UserError('That time is in the past.')
  if (p.status === 'failed') reschedule(inst, id, at, false)
  else
    inst.db.transaction((tx) => {
      // A new time is a fresh go-ahead, as an edit is: a channel that failed is tried again, and
      // an old "Trying again at …" no longer applies. Not one that may be out already ("Not sure
      // X got the post"): only Retry sends that again.
      tx.update(posts)
        .set({ scheduledAt: at, repeatFrom: null, failReason: null, updatedAt: inst.now() })
        .where(eq(posts.id, id))
        .run()
      tx.update(postTargets)
        .set({ status: 'pending', error: null, sending: null })
        .where(
          and(
            eq(postTargets.postId, id),
            eq(postTargets.status, 'failed'),
            isNull(postTargets.sending),
          ),
        )
        .run()
      if (p.status === 'scheduled') queuePublish(inst, id, at)
    })
  const moved = get(inst, id)
  auditPost(inst, actor, 'post.move', moved)
  return moved
}

/** Posting times that were changed: each with the channel it was one of. */
export type OldTimes = { channel: string; time: string }[]

/** Scheduled posts still at an old posting time, the soonest first. One that repeats keeps its time. */
export function atOldTimes(inst: Instance, old: OldTimes) {
  const all = inst.db
    .select()
    .from(posts)
    .where(and(waiting(inst), gt(posts.scheduledAt, inst.now()), isNull(posts.repeat)))
    .orderBy(asc(posts.scheduledAt), asc(posts.createdAt))
    .all()
  return load(inst, all).filter((p) => {
    const { time } = zoned(p.scheduledAt!, tz(inst))
    return (
      old.some((o) => o.time === time && p.channels.includes(o.channel)) &&
      !timesFor(inst, p.channels).includes(time)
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
      move(inst, actor, p.id, nextSlot(inst, p.channels, from, p.id))
    }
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
  for (const p of all) {
    const { date, time } = zoned(p.at!, before)
    const at = fromZoned(date, time, tz(inst))
    if (at > inst.now()) move(inst, actor, p.id, at)
  }
}

/** Two scheduled posts take each other's time. Answers with the first. */
export const swap = (inst: Instance, actor: Actor, id: string, other: string) =>
  inst.db.transaction(() => {
    const [a, b] = [id, other].map((x) => must(inst, x))
    if (a.status !== 'scheduled' || b.status !== 'scheduled')
      throw new UserError('Only scheduled posts can trade times.', 'CONFLICT')
    move(inst, actor, b.id, a.scheduledAt!)
    return move(inst, actor, a.id, b.scheduledAt!)
  })

/**
 * Tries a failed post again now, for `actor`, and logs it. What may be out already is looked for
 * first: found, it is not sent twice.
 */
export async function retry(inst: Instance, actor: Actor, id: string, unsure = true) {
  const failed = () => {
    if (must(inst, id).status !== 'failed')
      throw new UserError('Only failed posts can be retried.', 'CONFLICT')
  }
  failed()
  await findLost(inst, id)
  failed()
  const maybeOut = and(eq(postTargets.postId, id), isNotNull(postTargets.sending))
  if (!unsure && inst.db.select().from(postTargets).where(maybeOut).get())
    throw new UserError('A post that may be out already is left: open it to check.')
  reschedule(inst, id, inst.now())
  const p = get(inst, id)
  auditPost(inst, actor, 'post.retry', p)
  return p
}

/** Tries these failed posts again now. One that may be out already is left: it needs a look first. */
export async function retryAll(inst: Instance, actor: Actor, ids: string[]) {
  const all = await Promise.allSettled(ids.map((id) => retry(inst, actor, id, false)))
  const left = all.flatMap((r) => (r.status === 'rejected' ? [errMsg(r.reason)] : []))
  return { retried: ids.length - left.length, why: [...new Set(left)] }
}

/**
 * Marks as out what a platform has after all, though its answer never came. Before a post is changed,
 * moved or tried again: else its new words would go out beside the old ones.
 */
export async function findLost(inst: Instance, id: string) {
  const post = row(inst, id)
  // One going out right now looks by itself.
  if (!post || post.status === 'publishing') return
  const targets = inst.db.select().from(postTargets).where(eq(postTargets.postId, id)).all()
  const looks = Promise.all(
    targets.map(async (tg) => {
      const r = channels.find(inst, tg.channelId)
      if (!r?.enabled || tg.status === 'published') return
      while (tg.sending != null) {
        const found = await lost
          .find(inst, channels.ctxOf(inst, r), post, tg)
          .catch(() => undefined)
        if (found === undefined) return
        const now = found ? lost.foundAs(inst, post, tg, found) : { sending: null }
        inst.db
          .update(postTargets)
          .set(now)
          .where(
            and(
              eq(postTargets.postId, id),
              eq(postTargets.channelId, tg.channelId),
              eq(postTargets.status, tg.status),
              eq(postTargets.sending, tg.sending),
            ),
          )
          .run()
        Object.assign(tg, now)
      }
    }),
  )
  // A platform that is slow to answer holds up nobody.
  await Promise.race([looks, Bun.sleep(10_000)])
}

/**
 * Schedules a failed post again at `at`: what did not go out is sent then. `unsure`: also what
 * may be out already (Retry is the person's go-ahead for that; a move is not).
 */
function reschedule(inst: Instance, id: string, at: Date, unsure = true) {
  // A channel turned off would only fail again: said now, as Publish now does.
  const due = inst.db
    .select({ id: postTargets.channelId })
    .from(postTargets)
    .where(and(eq(postTargets.postId, id), ne(postTargets.status, 'published')))
    .all()
    .map((t) => t.id)
  const off = due.filter((c) => !channels.row(inst, c).enabled)
  if (off.length)
    throw new UserError(
      channels
        .namesOf(inst, off)
        .map((n) => `${n} is turned off.`)
        .join(' '),
    )
  inst.db.transaction((tx) => {
    tx.update(postTargets)
      .set({ status: 'pending', error: null, sending: null })
      .where(
        and(
          eq(postTargets.postId, id),
          ne(postTargets.status, 'published'),
          unsure ? undefined : isNull(postTargets.sending),
        ),
      )
      .run()
    tx.update(posts)
      .set({
        status: 'scheduled',
        failReason: null,
        scheduledAt: at,
        // Tried again now, it still repeats at its usual time.
        repeatFrom: unsure ? sql`coalesce(${posts.repeatFrom}, ${posts.scheduledAt})` : null,
        updatedAt: inst.now(),
      })
      .where(eq(posts.id, id))
      .run()
    queuePublish(inst, id, at, true)
  })
}

/**
 * The link card a post with this link may get, for the composer's preview, its picture inline
 * (the browser cannot be sent to any address a post names).
 */
export async function linkCard(inst: Instance, url: string): Promise<LinkCard | null> {
  const got = await loadCard((u, max, cut) => fetchPublic(inst, u, max, cut), url).catch(() => null)
  if (!got) return null
  const { card, pic } = got
  return {
    ...card,
    image: pic
      ? `data:${pic.type.split(';')[0]};base64,${Buffer.from(await pic.bytes()).toString('base64')}`
      : null,
  }
}
