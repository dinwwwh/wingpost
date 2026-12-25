import { existsSync } from 'node:fs'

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
import {
  askFor,
  bytesFor,
  countFor,
  linkCount,
  MAX_ALT,
  MAX_THREAD,
  textFor,
  X_CASHTAG,
} from '../platforms/count'
import { type LinkCard, loadCard } from '../platforms/link-card'
import { needsPublicUrl, reachable } from '../platforms/meta'
import { media, postMedia, posts, type PostStatus, postTargets } from '../schema'
import { addDays, fromZoned, zoned } from '../time'
import { auditPost } from './audit'
import * as channels from './channels'
import * as lost from './lost'
import { maxPixels, shrinks, tooLarge } from './media'
import { general, queuePaused, tz } from './settings'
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
    ai: boolean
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

/** True when the post's photos or video go out labelled as made with AI. */
export const madeWithAi = (p: { ai?: boolean | null }, files: { ai: boolean }[]) =>
  !!files.length && (p.ai ?? files.some((m) => m.ai))

/** How the post's files are sent: null as usual, or as a carousel (several photos, no video). */
export const shownAs = (p: { story: boolean; carousel: boolean }, files: { kind: string }[]) =>
  p.story
    ? 'story'
    : p.carousel && files.length > 1 && files.every((m) => m.kind === 'image')
      ? 'carousel'
      : undefined

/** True when the post's files can go out as a trial reel: one video, and nothing else. */
export const isReel = (files: { kind: string }[]) => files.length === 1 && files[0].kind === 'video'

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
      ai: media.ai,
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
        ({ fileKey, id, name, kind, alt, width, height, cover, ai }) => ({
          id,
          name,
          kind,
          alt,
          path: `media/${fileKey}`,
          width,
          height,
          cover,
          ai,
        }),
      ),
    ),
  )
}

export const row = (inst: Instance, id: string) =>
  inst.db.select().from(posts).where(eq(posts.id, id)).get()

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
export function spread(inst: Instance, actor: Actor) {
  const due = overdue(inst)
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

/** "The reply is 3 characters too long": every length check says by how much. */
export const tooLong = (what: string, over: number) =>
  `${what} is ${over} character${over > 1 ? 's' : ''} too long`

/** In SQL over post_targets joined with posts: the text a channel got (its own version, else the post's). */
export const channelText = sql<string>`COALESCE(${postTargets.textOverride}, ${posts.text})`

/** Files one post may hold: as many as the platform that takes the most (LinkedIn, Threads). */
export const MAX_FILES = 20

/**
 * Text as written, each letter with its accents as one character: text copied from a Mac's file name
 * or a PDF may hold them apart, and a #tag written so is another tag. An agent on Windows ends lines
 * with two characters, which would count twice.
 */
export const words = z
  .string()
  .normalize('NFC')
  .overwrite((s) => s.replace(/\r\n?/g, '\n'))

/** What a saved post may hold, the same for the app and for AI agents. */
export const saveInput = z.object({
  id: z.string().optional(),
  // As many as a channel group may hold.
  channels: z.array(z.string()).max(100, 'A post goes to at most 100 channels.'),
  text: words.max(70000),
  overrides: z.record(z.string(), words.max(70000).nullable()).optional(),
  thread: z
    .array(words.max(10000))
    .max(MAX_THREAD, `A thread takes at most ${MAX_THREAD + 1} posts.`)
    .optional(),
  firstComment: words.max(10000).nullable().optional(),
  /** Shows its photos and videos, one after another, for 24 hours. The text is a note, not sent. Left out: as it was. */
  story: z.boolean().optional(),
  /** Several photos go out as one carousel, where the platform has it (LinkedIn). Left out: as it was. */
  carousel: z.boolean().optional(),
  /** Answers to vote on, and for how many days. Null: none. Left out: as it was. */
  poll: z
    .object({
      // Empty ones are left out.
      options: z
        .array(words.trim().max(300))
        .max(10, 'A poll takes at most 10 answers.')
        .transform((all) => all.filter(Boolean)),
      days: z.union([z.literal(1), z.literal(3), z.literal(7)]),
    })
    .nullable()
    .optional(),
  /** Labelled as made with AI. Null: when one of its files says so. Left out: as it was. */
  ai: z.boolean().nullable().optional(),
  /** Instagram usernames invited to share the post. Left out: as it was. */
  collaborators: z
    .array(
      z
        .string()
        .trim()
        .toLowerCase()
        .transform((name) => name.replace(/^@/, ''))
        .refine((name) => /^[a-z0-9._]{1,30}$/.test(name), {
          error: (x) => `“${String(x.input)}” is not an Instagram username.`,
        }),
    )
    .max(3, 'Instagram takes at most 3 collaborators.')
    .transform((names) => [...new Set(names)])
    .optional(),
  /** Its one video goes out on Instagram as a trial reel. Left out: as it was. */
  trial: z.boolean().optional(),
  media: z
    .array(
      z.object({
        id: z.string(),
        alt: words
          .trim()
          .max(MAX_ALT, `Alt text takes at most ${MAX_ALT} characters.`)
          .nullable()
          .optional(),
      }),
    )
    .max(MAX_FILES, `A post takes at most ${MAX_FILES} files.`)
    .optional(),
  action: z.enum(['draft', 'schedule', 'now', 'queue']),
  scheduledAt: z.date().nullable().optional(),
  /** The post's updatedAt when it was opened: if it changed since, the save is refused. */
  updatedAt: z.date().optional(),
  /**
   * One key per opened composer, sent with each save. A save sent again because its answer was
   * lost (a bad connection) changes the post the first one made, instead of making a second.
   */
  key: z.string().min(16).max(64).optional(),
})
export type SaveInput = z.infer<typeof saveInput>

/** A channel or file picked twice (an agent may) is still one. */
const once = (input: SaveInput): SaveInput => ({
  ...input,
  channels: [...new Set(input.channels)],
  media: input.media?.filter((m, i, all) => all.findIndex((x) => x.id === m.id) === i),
})

/** Channels a saved post is already out on: kept as they are, never checked or sent again. */
function outOn(inst: Instance, id: string | undefined): Set<string> {
  if (!id) return new Set()
  const rows = inst.db
    .select({ id: postTargets.channelId })
    .from(postTargets)
    .where(and(eq(postTargets.postId, id), eq(postTargets.status, 'published')))
    .all()
  return new Set(rows.map((r) => r.id))
}

/** True once any part of the post is out on any channel. */
const someOut = (inst: Instance, id: string) =>
  !!inst.db
    .select({ id: postTargets.channelId })
    .from(postTargets)
    .where(
      and(
        eq(postTargets.postId, id),
        or(eq(postTargets.status, 'published'), isNotNull(postTargets.remoteId)),
      ),
    )
    .get()

/** A file gone from the data folder (a backup made while it was being deleted, a change by hand). */
export const missingFile = (inst: Instance, m: { name: string; fileKey: string }) =>
  existsSync(inst.files.path(m.fileKey))
    ? null
    : `${m.name} is missing from the media library. Take it off the post and add it again.`

const NOT_IN_LIBRARY =
  'A file in this post is not in the media library: it was deleted, or its id is wrong. Take it off the post.'

/** Checks a post can go out on its channels; returns human-readable problems. */
export function problems(inst: Instance, raw: SaveInput): string[] {
  const input = once(raw)
  const done = outOn(inst, input.id)
  const due = input.channels.filter((c) => !done.has(c))
  const out: string[] = []
  if (!input.channels.length) out.push('Pick at least one channel.')
  // Each file with the alt text written for this post, else its own.
  const media = mediaRows(inst, input.media ?? []).map((m) => ({
    ...m,
    alt: input.media?.find((r) => r.id === m.id)?.alt ?? m.alt,
  }))
  if (media.length !== (input.media?.length ?? 0)) out.push(NOT_IN_LIBRARY)
  for (const m of media) {
    const gone = missingFile(inst, m)
    if (gone) out.push(gone)
  }
  const was = input.id ? row(inst, input.id) : undefined
  const ai = madeWithAi({ ai: input.ai === undefined ? was?.ai : input.ai }, media)
  const as = shownAs(
    { story: !!input.story, carousel: input.carousel ?? was?.carousel ?? false },
    media,
  )
  const vids = media.filter((m) => m.kind === 'video').length
  const names = channels.namesOf(inst, due)
  if (input.story) {
    if (!input.media?.length) out.push('A story needs a photo or video.')
    if (
      input.firstComment?.trim() ||
      [...(input.thread ?? []), ...Object.values(input.overrides ?? {})].some((t) => t?.trim())
    )
      out.push('A story takes no thread, first comment or per-channel text. Leave them empty.')
    if ((input.collaborators ?? was?.collaborators)?.length)
      out.push('A story takes no collaborators. Leave them out.')
  }
  const poll = input.poll === undefined ? was?.poll : input.poll
  if (poll) {
    if (input.story) out.push('A story takes no poll.')
    if (media.length) {
      const without = due.flatMap((id, i) => {
        const p = platform(channels.row(inst, id).platform)
        return p.poll && !p.poll.files ? [names[i]] : []
      })
      if (without.length)
        out.push(
          `A poll on ${new Intl.ListFormat('en').format(without)} takes no photos or video. Take them off, or turn off the poll.`,
        )
    }
    if (poll.options.length < 2) out.push('A poll needs at least two answers.')
    if (new Set(poll.options).size < poll.options.length)
      out.push('Two answers of the poll are the same.')
  }
  if (
    (input.trial ?? was?.trial) &&
    due.some((id) => platform(channels.row(inst, id).platform).trial)
  ) {
    if (input.story || !isReel(media))
      out.push('A trial reel needs one video and no other file, and is not a story.')
    if ((input.collaborators ?? was?.collaborators)?.length)
      out.push('A trial reel takes no collaborators. Leave them out.')
  }
  // Nothing written for any channel: say it once, not once per channel.
  const blank =
    !input.story &&
    !media.length &&
    ![input.text, ...(input.thread ?? []), ...Object.values(input.overrides ?? {})].some((t) =>
      t?.trim(),
    )
  if (blank && input.channels.length) out.push('Write the post first.')
  for (const [n, id] of due.entries()) {
    const r = channels.row(inst, id)
    const p = platform(r.platform)
    const name = names[n]
    const count = (text: string) => countFor(p.look ?? p.id, text)
    const { limit, commentLimit, media: takes } = channels.limitsOf(inst, r, as)
    const status = channels.statusOf(inst, r)
    if (status === 'off') out.push(`${name} is turned off.`)
    // An expired sign-in may be renewed before the time, so only a channel never set up is refused.
    if (status === 'need') out.push(`${name} is not set up yet. Finish it in Settings › Channels.`)
    const unticked = status === 'need' ? [] : channels.notGranted(inst, r)
    if (unticked.length)
      out.push(
        `${name} was not given ${unticked.join(', ')}. Connect it again and allow every permission it asks for.`,
      )
    if (input.story && !p.story) {
      out.push(`${name} has no stories. Take it off, or send this as a normal post.`)
      continue
    }
    if (poll && !input.story) {
      if (!p.poll) {
        out.push(`${name} has no polls. Take it off, or turn off the poll.`)
        continue
      }
      const { options, option, question = Infinity, rest = Infinity, alone } = p.poll
      if (alone) {
        // The first comment goes out as a thread too.
        if ([...(input.thread ?? []), input.firstComment].some((x) => x?.trim()))
          out.push(
            `${name} takes no thread or first comment after a poll. Leave them out, or turn off the poll.`,
          )
        const over = count(input.overrides?.[id] ?? input.text) - alone
        if (over > 0 && limit > alone)
          out.push(`${tooLong('The text of the poll', over)} for ${name}.`)
      }
      if (poll.options.length > options)
        out.push(`${name} takes at most ${options} answers in a poll.`)
      for (const o of poll.options)
        if (letters(o) > option)
          out.push(`${tooLong(`The poll answer “${o}”`, letters(o) - option)} for ${name}.`)
      const ask = askFor(p.threads, input.overrides?.[id] ?? input.text, input.thread ?? [])
      if (!ask.question && media.length)
        out.push(`The poll on ${name} needs a question. Write it as the text of the post.`)
      if (letters(ask.question) > question)
        out.push(
          `${tooLong('The poll’s question (the last line of the post)', letters(ask.question) - question)} for ${name}.`,
        )
      if (letters(ask.rest) > rest)
        out.push(
          `${tooLong('The text beside the poll’s question', letters(ask.rest) - rest)} for ${name}.`,
        )
    }
    const [t] = input.story
      ? ['']
      : textFor(p.threads, input.overrides?.[id] ?? input.text, input.thread ?? [])
    if (takes.needed && !media.length) out.push(`${name} needs a photo or video.`)
    else if (!blank && !input.story && !t.trim() && !media.length)
      out.push(`The ${name} version is empty.`)
    if (count(t) > limit) out.push(`${tooLong(`The ${name} version`, count(t) - limit)}.`)
    // Each part goes out as its own post, so each has its own link, byte, hashtag and mention limits.
    const perPart = (what: string, text: string) => {
      const n = linkCount(text)
      if (p.maxLinks && n > p.maxLinks)
        out.push(`${what} has ${n} links; ${name} takes at most ${p.maxLinks}.`)
      // Emoji and some letters take several bytes, so a post can fit the characters but not the bytes.
      const b = p.maxBytes ? bytesFor(p.look ?? p.id, text) : 0
      if (p.maxBytes && b > p.maxBytes)
        out.push(`${what} is ${b} bytes; ${name} takes at most ${p.maxBytes}. Use fewer emoji.`)
      const tags = text.match(/#[\p{L}\p{M}\p{N}_]+/gu)?.length ?? 0
      if (p.maxHashtags && tags > p.maxHashtags)
        out.push(`${what} has ${tags} hashtags; ${name} takes at most ${p.maxHashtags}.`)
      const stocks = new Set(text.toUpperCase().match(X_CASHTAG)).size
      if (p.maxCashtags && stocks > p.maxCashtags)
        out.push(
          `${what} names ${stocks} stocks with a $; ${name} takes at most ${p.maxCashtags} from an app. Write the others without the $.`,
        )
      const mentions = text.match(/(?<![\w@])@[\w.]+/g)?.length ?? 0
      if (p.maxMentions && mentions > p.maxMentions)
        out.push(`${what} mentions ${mentions} accounts; ${name} takes at most ${p.maxMentions}.`)
    }
    perPart(`The ${name} version`, t)
    // Thread posts and the first comment go out as replies or comments, which may be shorter.
    if (p.threads && !input.story)
      // Blank parts are left out when sent, so they are neither checked nor counted.
      for (const [i, part] of (input.thread ?? []).filter((x) => x.trim()).entries()) {
        if (count(part) > commentLimit)
          out.push(`${tooLong(`Thread post ${i + 2}`, count(part) - commentLimit)} for ${name}.`)
        perPart(`Thread post ${i + 2}`, part)
      }
    if (p.firstComment && !input.story && input.firstComment?.trim()) {
      const over = count(input.firstComment) - commentLimit
      if (over > 0) out.push(`${tooLong('The first comment', over)} for ${name}.`)
      perPart('The first comment', input.firstComment)
    }
    // Found out now, not when the post is due.
    if (takes.byUrl && media.length && !reachable(inst.baseUrl)) out.push(needsPublicUrl(name))
    if (input.story && p.aiLabel === 'no photo stories' && vids < media.length && ai)
      out.push(
        `${name} has no “made with AI” label for a photo story. Take it off, or turn off Made with AI.`,
      )
    if (vids > 1 && !takes.mixed) out.push(`${name} takes one video in a post.`)
    else if (vids && media.length > 1 && !takes.mixed)
      out.push(`${name} takes one video on its own, with no images.`)
    else if (takes.gifAlone && media.length > 1 && media.some((m) => m.mime === 'image/gif'))
      out.push(`${name} takes one GIF on its own, with no other files.`)
    if (takes.mixed ? media.length > takes.maxImages : media.length - vids > takes.maxImages)
      out.push(
        `${name} takes ${
          input.story && takes.maxImages === 1
            ? 'one photo or video in a story'
            : `at most ${takes.maxImages} ${takes.mixed ? 'photos and videos' : 'images'}`
        }.`,
      )
    // A photo that is too big, or of a type the channel does not show, goes out as a JPEG copy,
    // where the file is sent itself or a JPEG copy is.
    const copies = (m: (typeof media)[number]) =>
      m.kind === 'image' && shrinks(m.mime) && (!takes.byUrl || !!takes.jpeg)
    // A photo that goes out smaller counts at its smaller size.
    const total = media.reduce(
      (n, m) =>
        n + (copies(m) && takes.maxImageBytes ? Math.min(m.size, takes.maxImageBytes) : m.size),
      0,
    )
    if (takes.maxTotalBytes && total > takes.maxTotalBytes)
      out.push(
        `These files are ${mb(total)} MB together; ${name} takes ${mb(takes.maxTotalBytes)} MB in one post.`,
      )
    for (const m of media) {
      const copy = copies(m)
      const types = m.kind === 'video' ? takes.videoTypes : takes.imageTypes
      const wrongType = !!types && !types.includes(m.mime) && !copy
      if (wrongType)
        out.push(
          as === 'carousel' && p.carousel
            ? `${m.name} is a GIF, which a carousel on ${name} cannot show.`
            : `${m.name}: ${name} takes only ${orList(types.map(typeName))} ${m.kind}s.`,
        )
      const max =
        m.kind === 'video'
          ? takes.maxVideoBytes
          : (m.mime === 'image/gif' && takes.maxGifBytes) || takes.maxImageBytes
      // A file that cannot go at all is not also too big.
      if (max && m.size > max && !copy && !wrongType)
        out.push(`${m.name} is larger than ${mb(max)} MB, the ${name} limit.`)
      // A JPEG copy has no see-through parts: they would show black.
      const big = tooLarge(m, takes)
      // A photo goes smaller; a GIF or a video cannot.
      const most = maxPixels(m, takes)
      if (most && (m.width ?? 0) * (m.height ?? 0) > most && !copy)
        out.push(
          `${m.name} is ${m.width} × ${m.height} pixels; ${name} takes ${m.kind === 'video' ? 'videos' : m.mime === 'image/gif' ? 'GIFs' : 'images'} up to ${+(most / 1_000_000).toFixed(1)} megapixels.`,
        )
      const asJpeg = takes.byUrl
        ? !!takes.jpeg
        : (!!types && !types.includes(m.mime)) || (!!max && m.size > max) || big
      if (copy && m.seeThrough && asJpeg)
        out.push(
          `${m.name} has see-through parts, which would show black on ${name}. Save it with a background first.`,
        )
      const alt = letters(m.alt ?? '')
      const sendsAlt = m.kind === 'image' || takes.videoAlt !== false
      if (takes.maxAlt && sendsAlt && alt > takes.maxAlt)
        out.push(
          `${m.name}: its alt text is ${alt.toLocaleString('en-US')} characters; ${name} takes up to ${takes.maxAlt.toLocaleString('en-US')}.`,
        )
      const longest =
        m.kind === 'video' &&
        ((media.length > 1 && takes.maxMixedVideoSeconds) || takes.maxVideoSeconds)
      if (longest && m.seconds && m.seconds > longest)
        out.push(
          `${m.name} is ${clock(m.seconds)} long; ${name} takes videos up to ${clock(longest)}${longest === takes.maxMixedVideoSeconds ? ' with other files' : ''}.`,
        )
      const shortest = m.kind === 'video' && takes.minVideoSeconds
      if (shortest && m.seconds != null && m.seconds < shortest)
        out.push(
          `${m.name} is ${Math.floor(m.seconds * 10) / 10} s long; ${name} takes videos of ${shortest} s or more.`,
        )
      const [narrowest, widest] = takes.aspect ?? []
      // A GIF goes as an animation (Telegram), not a photo: the photo shape rule is not its.
      const ratio =
        m.kind === 'image' && m.mime !== 'image/gif' && m.width && m.height ? m.width / m.height : 1
      // A pixel more or less from cropping is fine.
      if (narrowest && ratio < shape(narrowest) * 0.998)
        out.push(
          `${m.name} is too tall for ${name}, which takes photos up to ${narrowest}. Crop it first.`,
        )
      if (widest && ratio > shape(widest) * 1.002)
        out.push(
          `${m.name} is too wide for ${name}, which takes photos up to ${widest}. Crop it first.`,
        )
    }
  }
  // The app hides the field then; an agent would see its comment quietly left out.
  // One already out with it (X) keeps it: the rest go out without.
  if (
    input.firstComment?.trim() &&
    due.length &&
    !input.channels.some((id) => platform(channels.row(inst, id).platform).firstComment)
  )
    out.push(
      `${new Intl.ListFormat('en').format(names)} ${names.length > 1 ? 'take' : 'takes'} no first comment. Leave it empty.`,
    )
  return out
}

/** Counted as the platforms count alt text and answers: each letter and mark, not what shows as one. */
const letters = (s: string) => Array.from(s).length

/** 10_000_000 -> 10, in MB with at most one decimal. */
const mb = (bytes: number) => +(bytes / 1_000_000).toFixed(1)

/** A length as m:ss (130 -> "2:10"), rounded up: a limit is passed as soon as it is passed. */
const clock = (s: number) =>
  `${Math.floor(Math.ceil(s) / 60)}:${String(Math.ceil(s) % 60).padStart(2, '0')}`

/** '4:5' -> 0.8, width over height. */
const shape = (s: string) => {
  const [w, h] = s.split(':').map(Number)
  return w / h
}

/** video/mp4 -> MP4, video/quicktime -> MOV. */
const typeName = (mime: string) =>
  ({ 'video/quicktime': 'MOV', 'image/jpeg': 'JPEG', 'image/webp': 'WebP' })[mime] ??
  mime.split('/')[1].toUpperCase()

/** "A", "A or B", "A, B or C". */
const orList = (xs: string[]) =>
  xs.length > 1 ? `${xs.slice(0, -1).join(', ')} or ${xs.at(-1)}` : xs[0]

function mediaRows(inst: Instance, refs: { id: string }[]) {
  if (!refs.length) return []
  return inst.db
    .select({
      id: media.id,
      kind: media.kind,
      mime: media.mime,
      size: media.size,
      name: media.name,
      width: media.width,
      height: media.height,
      seconds: media.seconds,
      seeThrough: media.seeThrough,
      ai: media.ai,
      alt: media.alt,
      fileKey: media.fileKey,
    })
    .from(media)
    .where(
      inArray(
        media.id,
        refs.map((r) => r.id),
      ),
    )
    .all()
}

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

/** True when `input` asks for what post `id` already holds, on the channels it is not out on yet. */
function sameAs(inst: Instance, id: string, input: SaveInput) {
  const was = get(inst, id)
  const out = outOn(inst, id)
  const json = (x: unknown) => JSON.stringify(x)
  return (
    input.text === was.text &&
    (input.story ?? was.story) === was.story &&
    (input.carousel ?? was.carousel) === was.carousel &&
    (input.trial ?? was.trial) === was.trial &&
    (input.ai === undefined || input.ai === was.ai) &&
    (input.poll === undefined || json(input.poll) === json(was.poll)) &&
    (!input.collaborators || json(input.collaborators) === json(was.collaborators)) &&
    json(input.thread ?? []) === json(was.thread) &&
    json(input.channels.toSorted()) === json(was.channels.toSorted()) &&
    (input.firstComment?.trim() ? input.firstComment : null) === was.firstComment &&
    json((input.media ?? []).map((m) => m.id)) === json(was.media.map((m) => m.id)) &&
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

/** Many posts at once, as drafts (rows of a spreadsheet): all of them, or none. */
export const draftsInput = z.object({
  posts: z
    .array(
      z.object({
        text: saveInput.shape.text,
        scheduledAt: z.date().nullable(),
        channels: saveInput.shape.channels,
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
  const left: string[] = []
  for (const p of drafts)
    try {
      const planned = p.scheduledAt && p.scheduledAt > inst.now()
      save(inst, actor, {
        ...p,
        media: p.media.map(({ id, alt }) => ({ id, alt })),
        action: planned ? 'schedule' : 'queue',
      })
    } catch (e) {
      if (!(e instanceof UserError)) throw e
      left.push(e.message)
    }
  return { scheduled: drafts.length - left.length, why: [...new Set(left)] }
}

/** The parts of a thread already out on a channel cannot change: the rest is matched to them by position. */
function keepLiveParts(inst: Instance, post: PostRow, input: SaveInput) {
  const sent = inst.db.select().from(postTargets).where(eq(postTargets.postId, post.id)).all()
  const liveFiles = inst.db
    .select({ id: postMedia.mediaId })
    .from(postMedia)
    .where(eq(postMedia.postId, post.id))
    .orderBy(postMedia.position)
    .all()
    .map((m) => m.id)
  for (const tg of sent) {
    const n = tg.remoteParts?.length ?? 0
    if (!n || tg.status === 'published' || !input.channels.includes(tg.channelId)) continue
    const ch = channels.find(inst, tg.channelId)
    if (!ch) continue
    const p = platform(ch.platform)
    // One text only (Telegram): the adapter itself splits it, and sends what is left after an edit.
    const oneText = !p.threads && !p.firstComment
    const on = channels.nameOf(inst, ch.id)
    // The photos and videos went with the first part: changed, the post would show what is not
    // there. Telegram can still send the text alone.
    const files = input.media?.map((m) => m.id) ?? []
    // Each photo of a story went out on its own: those still to come may change.
    if (post.story) {
      if (files.slice(0, n).join() === liveFiles.slice(0, n).join()) continue
      throw new UserError(
        `${n === 1 ? 'The first photo or video is' : `The first ${n} photos and videos are`} already live on ${on}: leave ${n === 1 ? 'it' : 'them'} in place.`,
        'CONFLICT',
      )
    }
    if (files.join() !== liveFiles.join() && !(oneText && !files.length))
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
    const before = parts(tg.textOverride ?? post.text, post.thread, post.firstComment)
    const after = parts(
      input.overrides?.[tg.channelId] ?? input.text,
      input.thread ?? [],
      input.firstComment,
    )
    if (before !== after)
      throw new UserError(
        n === 1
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
    status,
    text: input.text,
    thread: input.thread ?? [],
    firstComment: input.firstComment?.trim() ? input.firstComment : null,
    story: input.story,
    carousel: input.carousel ?? existing?.carousel ?? false,
    poll: input.poll === undefined ? (existing?.poll ?? null) : input.poll,
    ai: input.ai === undefined ? (existing?.ai ?? null) : input.ai,
    collaborators: input.collaborators ?? existing?.collaborators ?? [],
    trial: input.trial ?? existing?.trial ?? false,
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
            alt: x.alt == null || x.alt === own.get(x.id) ? null : x.alt,
          })),
        )
        .run()
  })

  // A kept time that has passed goes as soon as it can (never counted as missed).
  if (status === 'scheduled') queuePublish(inst, id, at! < t ? t : at!, input.action === 'now')
  else inst.jobs.cancel(`post:${id}`)
  return get(inst, id)
}

/**
 * Tries to publish (or take down) a post this many times before it shows as failed: over about an
 * hour, so it outlives an outage of its platform or of the server's own internet.
 */
export const ATTEMPTS = 8

/** Queues the publish job for a post, replacing any queued one. `atOnce`: not from the queue. */
const queuePublish = (inst: Instance, id: string, at: Date, atOnce = false) =>
  inst.jobs.enqueue(
    'post.publish',
    { postId: id, atOnce },
    { runAt: at, dedupeKey: `post:${id}`, maxAttempts: ATTEMPTS },
  )

/**
 * Deletes a post for `actor` and logs it. Draft access keeps to drafts. A post out somewhere is
 * taken down there first, in the background; it is deleted here once that is done. Asked again
 * while it is taken down, it tries the channels that failed again, or with `byHand`, takes the
 * person's word that they took it down there themselves.
 */
export function remove(inst: Instance, actor: Actor, id: string, byHand = false) {
  const p = changeable(inst, actor.scope, id, 'delete')
  if (p.status === 'publishing') throw busy()
  inst.jobs.cancel(`post:${id}`)
  if (p.status === 'deleting') return { ok: true, deleted: takedown.again(inst, actor, p, byHand) }
  const targets = inst.db.select().from(postTargets).where(eq(postTargets.postId, id)).all()
  const live = targets.filter(takedown.isLive).map((t) => t.channelId)
  if (!live.length) {
    inst.db.delete(posts).where(eq(posts.id, id)).run() // its targets, media links and stats go with it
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
  })
  auditPost(inst, actor, 'post.takedown', p)
  takedown.queue(inst, id)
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
        .set({ scheduledAt: at, failReason: null, updatedAt: inst.now() })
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
    })
  if (p.status === 'scheduled') queuePublish(inst, id, at)
  const moved = get(inst, id)
  auditPost(inst, actor, 'post.move', moved)
  return moved
}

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
  // A platform that is slow to answer holds up no Retry.
  await Promise.race([findLost(inst, id), Bun.sleep(10_000)])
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

/** Marks as out what a platform has after all, though its answer never came. */
async function findLost(inst: Instance, id: string) {
  const post = row(inst, id)!
  const targets = inst.db.select().from(postTargets).where(eq(postTargets.postId, id)).all()
  await Promise.all(
    targets.map(async (tg) => {
      const r = channels.row(inst, tg.channelId)
      if (tg.sending == null || tg.status !== 'failed' || !r.enabled) return
      const found = await lost.find(inst, channels.ctxOf(inst, r), post, tg).catch(() => null)
      if (!found) return
      inst.db
        .update(postTargets)
        .set(lost.foundAs(inst, tg, found))
        .where(
          and(
            eq(postTargets.postId, id),
            eq(postTargets.channelId, tg.channelId),
            eq(postTargets.status, 'failed'),
            eq(postTargets.sending, tg.sending),
          ),
        )
        .run()
    }),
  )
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
      .set({ status: 'scheduled', failReason: null, scheduledAt: at, updatedAt: inst.now() })
      .where(eq(posts.id, id))
      .run()
  })
  queuePublish(inst, id, at, true)
}

/** The posting times of these channels together; a channel with none uses the default time. */
function timesFor(inst: Instance, ids: string[]): string[] {
  const set = new Set<string>()
  const fallback = general(inst).defaultTime
  for (const id of ids) {
    const own = channels.row(inst, id).postingTimes
    for (const t of own.length ? own : [fallback]) set.add(t)
  }
  if (!set.size) set.add(fallback)
  return [...set].toSorted()
}

function taken(inst: Instance, ids: string[], exceptPost?: string): Set<number> {
  if (!ids.length) return new Set()
  const rows = inst.db
    .selectDistinct({ at: posts.scheduledAt })
    .from(posts)
    .innerJoin(postTargets, eq(postTargets.postId, posts.id))
    .where(
      and(
        inArray(posts.status, ['scheduled', 'publishing']),
        inArray(postTargets.channelId, ids),
        // A channel the post is out on already gets nothing at that time.
        ne(postTargets.status, 'published'),
        ne(posts.id, exceptPost ?? ''),
      ),
    )
    .all()
  return new Set(rows.map((r) => minute(r.at ?? new Date(0))))
}

const minute = (d: Date) => Math.floor(d.getTime() / 60_000)

/** The next posting time for these channels that no scheduled post uses yet. */
export function nextSlot(inst: Instance, ids: string[], after: Date, exceptPost?: string): Date {
  // A post already out on a channel goes again only to the rest, so only their times count.
  const out = outOn(inst, exceptPost)
  ids = ids.filter((c) => !out.has(c))
  const zone = tz(inst)
  const times = timesFor(inst, ids)
  const used = taken(inst, ids, exceptPost)
  const start = zoned(after, zone).date
  const soonest = shift(after, 60_000)
  for (let d = 0; d < 120; d++) {
    const date = addDays(start, d)
    // In time order: on a clock-change day a skipped time (02:30) lands after a later one (03:00).
    // One the clocks skip past midnight (Greenland) is the next day's: not this day's, as in Open times.
    const ats = times
      .map((time) => fromZoned(date, time, zone))
      .filter((at) => zoned(at, zone).date === date)
      .toSorted((a, b) => +a - +b)
    for (const at of ats) {
      if (at > soonest && !used.has(minute(at))) return at
    }
  }
  throw new UserError('No free posting time in the next 120 days. Add more posting times.')
}

/**
 * Free posting times on each of these days, for "Open times" in the queue: the turned-on
 * channels that are set up, or only `only` of them ("Show posts for").
 */
export function openTimes(inst: Instance, dates: string[], only?: string[]) {
  const zone = tz(inst)
  const now = inst.now()
  const byTime = new Map<string, string[]>()
  // A channel with no posting times of its own uses the default time, as "Add to queue" does.
  const fallback = [general(inst).defaultTime]
  // Only channels a post can be scheduled for: not one still waiting for its keys or sign-in.
  for (const c of channels.all(inst))
    if (
      c.enabled &&
      (!only || only.includes(c.id)) &&
      ['ok', 'ready', 'expired'].includes(channels.statusOf(inst, c))
    )
      for (const t of c.postingTimes.length ? c.postingTimes : fallback)
        byTime.set(t, [...(byTime.get(t) ?? []), c.id])
  const slots = [...byTime].toSorted((a, b) => a[0].localeCompare(b[0]))
  const usedBy = new Map<string, Set<number>>() // one lookup per channel
  const used = (c: string) => {
    if (!usedBy.has(c)) usedBy.set(c, taken(inst, [c]))
    return usedBy.get(c)!
  }
  return Object.fromEntries(
    dates.map((date) => {
      // A time the clocks skip that day (02:30 when they jump to 03:00) shows as the time it
      // becomes, together with any posting time already there.
      const byAt = new Map<number, { time: string; at: Date; channels: string[] }>()
      for (const [time, chs] of slots) {
        const at = fromZoned(date, time, zone)
        const o = byAt.get(+at) ?? { time: zoned(at, zone).time, at, channels: [] }
        o.channels = [...new Set([...o.channels, ...chs])]
        byAt.set(+at, o)
      }
      const open = [...byAt.values()]
        .toSorted((a, b) => +a.at - +b.at)
        // Open for the channels free at that minute; another channel's post there takes only its own.
        .map((o) => ({ ...o, channels: o.channels.filter((c) => !used(c).has(minute(o.at))) }))
        // One the clocks skip past midnight (Greenland) is the next day's: not offered on this one.
        .filter((o) => o.at > now && o.channels.length && zoned(o.at, zone).date === date)
      return [date, open]
    }),
  )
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
