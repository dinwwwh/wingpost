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
  or,
  type SQL,
  sql,
} from 'drizzle-orm'

import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { jobs } from '../../core/schema'
import { shift } from '../../core/time'
import { onChannel } from '../platforms/count'
import { media, postMedia, posts, type PostStatus, postTargets } from '../schema'
import * as channels from './channels'
import * as labels from './labels'
import { row, type SaveInput } from './post-rules'
import { queuePaused } from './settings'
import { laterTimes } from './slots'

export type PostRow = typeof posts.$inferSelect
type TargetRow = typeof postTargets.$inferSelect

/** When a post sits on the calendar: published, else scheduled, else last edited (epoch ms). */
export const when = sql<number>`COALESCE(${posts.publishedAt}, ${posts.scheduledAt}, ${posts.updatedAt})`

export type PostDTO = ReturnType<typeof toDTO>

type Shown = {
  id: string
  name: string
  kind: string
  alt: string
  path: string
  width: number | null
  height: number | null
  seconds: number | null
  cover: number | null
  coverPhoto: Date | null
  subtitlesIn: string | null
  ai: boolean
  part: number
  skip: string[]
}

/** What a reader sees of a post, made short. */
function versionOf(p: PostRow, targets: TargetRow[], media: Shown[]) {
  const { text, thread, noThread, firstComment, story, storyText, carousel, poll } = p
  const { collaborators, tags, music, topic, background, warning, sensitive } = p
  const seen = [
    [text, thread, noThread, firstComment, story, storyText, carousel, poll],
    [collaborators, tags, music, topic, background, warning, sensitive],
    ...(p.textAbove ? ['above'] : []),
    ...(p.commentPrompt ? ['prompt'] : []),
    ...(p.asArticle ? ['article'] : []),
    ...(p.button ? [p.button] : []),
    ...(p.event ? [p.event] : []),
    ...(p.summary ? [p.summary] : []),
    ...(p.sound ? [p.sound] : []),
    ...(p.likedComment ? [p.likedComment.text] : []),
    ...(p.wordAnswer ? [p.wordAnswer] : []),
    targets.map((t) => JSON.stringify([t.channelId, t.textOverride])).toSorted(),
    media.map((m) => [m.id, m.part, m.skip, m.cover, m.coverPhoto]),
  ]
  return Bun.hash(JSON.stringify(seen)).toString(36)
}

function toDTO(p: PostRow, targets: TargetRow[], media: Shown[]) {
  const { saveKey: _, ...rest } = p
  const version = versionOf(p, targets, media)
  return {
    ...rest,
    /** Another one once its words, files or channels change, and not when it only moves. */
    version,
    /** `now`: said of the post as it is. "Looks good" also holds once it is scheduled or moved. */
    remarks: p.remarks.map(({ of, ...r }) => ({
      ...r,
      now: r.at >= +p.updatedAt || (r.ok && of === version),
    })),
    channels: targets.map((t) => t.channelId),
    /** `parts`: how many of its posts are out there, its first comment among them. */
    targets: targets.map(({ postId: _p, remoteParts, ...t }) => ({
      ...t,
      parts: remoteParts?.length ?? null,
    })),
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
      subtitlesIn: media.subtitlesIn,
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
/** The first photo or video of a post (that went to one of `on`), for a small picture beside its words. */
export function firstFile(inst: Instance, id: string, on?: string[]) {
  const m = mediaOf(inst, [id]).find((x) => !on || on.some((c) => !x.skip.includes(c)))
  return m ? { kind: m.kind, name: m.name, cover: m.cover, path: `media/${m.fileKey}` } : null
}

export function load(inst: Instance, rows: PostRow[]): PostDTO[] {
  if (!rows.length) return []
  // SQLite takes at most 32766 values in one query: a long calendar range loads in batches.
  if (rows.length > 1000)
    return Array.from({ length: Math.ceil(rows.length / 1000) }, (_, i) =>
      load(inst, rows.slice(i * 1000, (i + 1) * 1000)),
    ).flat()
  const ids = rows.map((r) => r.id)
  // Channels in the order they have everywhere, removed ones last.
  const order = channels.all(inst).map((c) => c.id)
  const place = (t: TargetRow) => order.indexOf(t.channelId) + 1 || order.length + 1
  const targets = inst.db
    .select()
    .from(postTargets)
    .where(inArray(postTargets.postId, ids))
    .all()
    .toSorted((a, b) => place(a) - place(b))
  const targetsOf = Map.groupBy(targets, (t) => t.postId)
  const filesOf = Map.groupBy(mediaOf(inst, ids), (m) => m.postId)
  return rows.map((r) =>
    toDTO(
      r,
      targetsOf.get(r.id) ?? [],
      (filesOf.get(r.id) ?? []).map(
        ({
          fileKey,
          id,
          name,
          kind,
          alt,
          width,
          height,
          seconds,
          cover,
          coverPhoto,
          subtitlesIn,
          ai,
          part,
          skip,
        }) => ({
          id,
          name,
          kind,
          alt,
          path: `media/${fileKey}`,
          width,
          height,
          seconds,
          cover,
          coverPhoto,
          subtitlesIn,
          ai,
          part,
          skip,
        }),
      ),
    ),
  )
}

/** The post's row, or a "not found" error. */
export function must(inst: Instance, id: string) {
  const r = row(inst, id)
  if (!r) throw new UserError('Post not found', 'NOT_FOUND')
  return r
}

export const get = (inst: Instance, id: string): PostDTO => load(inst, [must(inst, id)])[0]

/** Posts that go to any of these channels. */
export const onChannels = (inst: Instance, ids: string[]) =>
  inArray(
    posts.id,
    inst.db
      .select({ id: postTargets.postId })
      .from(postTargets)
      .where(inArray(postTargets.channelId, ids)),
  )

/** Posts with this file, in the thread too. */
const withFile = (inst: Instance, id: string) =>
  inArray(
    posts.id,
    inst.db.select({ id: postMedia.postId }).from(postMedia).where(eq(postMedia.mediaId, id)),
  )

/**
 * Posts with every word of `q` in what they say on any channel, thread and first comment included, or
 * in their labels or note. `files`: or in the names and alt texts of their photos and videos.
 */
const saying = (q: string | undefined, files?: 'files') =>
  q?.trim()
    ? sql`has_words(concat_ws(' ', ${posts.text}, ${posts.thread}, ${posts.firstComment}, ${posts.likedComment} ->> 'text', ${posts.wordAnswer} ->> 'answer', ${posts.wordAnswer} ->> 'others', ${posts.summary}, ${posts.labels}, ${posts.note}, (select group_concat(${postTargets.textOverride}, ' ') from ${postTargets} where ${postTargets.postId} = ${posts.id})${
        files &&
        sql`, (select group_concat(concat_ws(' ', ${media.name}, coalesce(${postMedia.alt}, ${media.alt})), ' ') from ${postMedia} join ${media} on ${media.id} = ${postMedia.mediaId} where ${postMedia.postId} = ${posts.id})`
      }), ${q})`
    : undefined

/** The files of the posts that say `q`: a photo straight from a phone has no name to find it by. */
export const filesSaying = (inst: Instance, q: string) =>
  inst.db
    .selectDistinct({ id: postMedia.mediaId })
    .from(postMedia)
    .innerJoin(posts, eq(posts.id, postMedia.postId))
    .where(saying(q))
    .all()
    .map((m) => m.id)

export function list(
  inst: Instance,
  opts: {
    q?: string
    from?: Date
    to?: Date
    status?: PostStatus[]
    channels?: string[]
    label?: string
    file?: string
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
    /** In the order 'next', those past this post: `placeOf` the last one, as it was listed. */
    past?: string
  } = {},
): PostDTO[] {
  // Held against the same moment as the pages before: a post due meanwhile hides none of the rest.
  const [asked, at, id] = opts.past?.split('|') ?? []
  const t = asked ? new Date(+asked) : inst.now()
  const where: (SQL | undefined)[] = []
  if (opts.channels) where.push(onChannels(inst, opts.channels))
  if (opts.label) where.push(labels.having(inst, opts.label))
  if (opts.file) where.push(withFile(inst, opts.file))
  where.push(saying(opts.q, 'files'))
  if (opts.from !== undefined) where.push(gte(when, opts.from.getTime()))
  if (opts.to !== undefined) where.push(lt(when, opts.to.getTime()))
  if (opts.status?.length) where.push(inArray(posts.status, opts.status))
  if (opts.repeating) where.push(isNotNull(posts.repeat))
  if (opts.after !== undefined) where.push(gt(posts.id, opts.after))
  if (asked) {
    const beside = and(sql`${when} = ${+at}`, gt(posts.id, id))
    const older = lt(when, Math.min(+at, +t))
    where.push(+at < +t ? or(beside, older) : or(beside, gt(when, +at), older))
  }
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

/** Where a post stands in a list in the order 'next' made at `now`, for its `past`. */
export const placeOf = (p: PostDTO, now: Date) =>
  [+now, +(p.publishedAt ?? p.scheduledAt ?? p.updatedAt), p.id].join('|')

/** Posts that repeat and are not out, as they will be at each later time from `from` until `to`. */
export function repeats(
  inst: Instance,
  { from, to, ...opts }: { from: Date; to: Date; channels?: string[]; label?: string },
) {
  const all = list(inst, {
    ...opts,
    repeating: true,
    to,
    status: ['scheduled', 'failed'],
    limit: 'all',
  })
  return all.flatMap((p) => {
    const says = [p.text, ...(p.repeatTexts ?? [])]
    const before = says.length > 1 ? laterTimes(inst, p, new Date(0), from, Infinity).length : 0
    // Words that are only what went out are not those of its next times.
    const sent = p.targets.flatMap((t) => (t.asSent ? [[t.channelId, null]] : []))
    return laterTimes(inst, p, from, to).map((scheduledAt, i) => ({
      ...p,
      text: says[(before + i + 1) % says.length],
      overrides: { ...p.overrides, ...Object.fromEntries(sent) },
      status: 'scheduled' as const,
      failReason: null,
      scheduledAt,
    }))
  })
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
    .select({
      id: posts.id,
      text: posts.text,
      thread: posts.thread,
      story: posts.story,
      at: jobs.runAt,
      job: jobs.payload,
    })
    .from(posts)
    .innerJoin(jobs, eq(jobs.dedupeKey, sql`'post:' || ${posts.id}`))
    .where(
      and(eq(posts.status, 'scheduled'), eq(jobs.status, 'pending'), lte(jobs.runAt, inst.now())),
    )
    .orderBy(jobs.runAt)
    .all()
    .filter((j) => !missed(inst, j.at))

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

/** Posts by status; only those going to these channels, with this label or with these words, when given. */
export function counts(
  inst: Instance,
  { channels, label, q }: { channels?: string[]; label?: string; q?: string } = {},
) {
  const rows = inst.db
    .select({ status: posts.status, n: sql<number>`count(*)` })
    .from(posts)
    .where(
      and(
        channels && onChannels(inst, channels),
        label ? labels.having(inst, label) : undefined,
        saying(q, 'files'),
      ),
    )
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

/** The channels with something still to go out. */
export const waitingOn = (inst: Instance) =>
  inst.db
    .selectDistinct({ id: postTargets.channelId })
    .from(postTargets)
    .innerJoin(posts, eq(posts.id, postTargets.postId))
    .where(
      and(eq(postTargets.status, 'pending'), inArray(posts.status, ['scheduled', 'publishing'])),
    )
    .all()
    .map((t) => t.id)

/** Drafts with no time yet: they are on no day of the calendar. */
export const undated = (inst: Instance) =>
  inst.db
    .select({ n: sql<number>`count(*)` })
    .from(posts)
    .where(and(eq(posts.status, 'draft'), isNull(posts.scheduledAt)))
    .get()!.n

/** In SQL over post_targets joined with posts: the text a channel got (its own version, else the post's). */
export const channelText = sql<string>`COALESCE(${postTargets.textOverride}, ${posts.text})`

const WEEK = 7 * 86400_000
/**
 * A post with the same words and files on one of the same channels: still to go out (the soonest
 * first), out in the last week, or a draft. One that repeats is the same each time.
 */
export function twin(inst: Instance, input: SaveInput) {
  if (input.story || input.repeat) return null
  const words = [...new Set(input.channels.map((id) => input.overrides?.[id] ?? input.text))]
  // All that one channel gets: its text, the thread and the files of each.
  const sent = (
    id: string,
    p: Pick<SaveInput, 'text' | 'overrides' | 'media' | 'thread' | 'noThread'>,
  ) => {
    const { thread, files } = onChannel(id, p, p.media ?? [])
    return JSON.stringify([p.overrides?.[id] ?? p.text, thread, files.map((m) => [m.id, m.part])])
  }
  const own = inst.db
    .select({ id: postTargets.postId })
    .from(postTargets)
    .where(inArray(postTargets.textOverride, words))
  const like = inst.db
    .select()
    .from(posts)
    .where(
      and(
        ne(posts.id, input.id ?? ''),
        eq(posts.story, false),
        isNull(posts.repeat),
        or(inArray(posts.text, words), inArray(posts.id, own)),
        or(
          inArray(posts.status, ['draft', 'scheduled', 'publishing']),
          and(eq(posts.status, 'published'), gt(posts.publishedAt, shift(inst.now(), -WEEK))),
        ),
      ),
    )
    // As they are spelled: scheduled, published or publishing, draft.
    .orderBy(desc(posts.status), asc(when))
    .all()
  for (const p of load(inst, like)) {
    const on = p.channels.filter(
      (id) => input.channels.includes(id) && sent(id, p) === sent(id, input),
    )
    if (on.length) return { id: p.id, status: p.status, at: p.publishedAt ?? p.scheduledAt, on }
  }
  return null
}
