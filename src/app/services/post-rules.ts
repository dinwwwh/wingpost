// What a post may hold.
import { existsSync } from 'node:fs'

import { and, eq, inArray, isNotNull, or } from 'drizzle-orm'
import { z } from 'zod'

import type { Instance } from '../../core/instance'
import { clean, oneLine } from '../../core/words'
import { BACKGROUND_NAMES } from '../backgrounds'
import { fromChannel } from '../from-channel'
import { labelsIn, MAX_LABEL, MAX_LABELS } from '../labels'
import { FORMATS, withoutMarkdown } from '../markdown'
import { platform } from '../platforms'
import {
  bytesFor,
  countFor,
  filesPerPart,
  MAX_ALT,
  MAX_SUMMARY,
  MAX_THREAD,
  onChannel,
  tidyThread,
  toThread,
} from '../platforms/count'
import {
  BUTTONS,
  leaveOut,
  REMOVES,
  REPLY_FROM,
  REPOSTS,
  SENSITIVE,
  VISIBILITY,
} from '../platforms/types'
import { nameFrom } from '../profile-link'
import { sentFor, withQuotes } from '../quotes'
import { media, posts, postTargets } from '../schema'
import { isDate, REPEATS } from '../time'
import { pageLink } from './by-hand'
import * as channels from './channels'
import { general } from './settings'

export const row = (inst: Instance, id: string) =>
  inst.db.select().from(posts).where(eq(posts.id, id)).get()

/** Files one post and its thread may hold. Each platform takes fewer in one post. */
export const MAX_FILES = 100

/**
 * Text as written, each letter with its accents as one character: text copied from a Mac's file name
 * or a PDF may hold them apart, and a #tag written so is another tag. An agent on Windows ends lines
 * with two characters, which would count twice, and Word, PowerPoint and InDesign have signs of their
 * own for a new line. Signs nobody sees are left out: X and some servers refuse a post with one, and
 * a handle copied from bsky.app has two around it, with which it is no mention.
 */
export const words = z
  .string()
  .normalize('NFC')
  .overwrite((s) =>
    s
      .replace(/\r\n?|[\v\u2028\u2029]/g, '\n')
      .replace(/[^\P{Cc}\n\t]|[\uFEFF\uFFFE\uFFFF]/gu, '')
      .replace(/\u202A(@[\w.-]+)\u202C/g, '$1'),
  )

/** "The reply is 3 characters too long": every length check says by how much. */
export const tooLong = (what: string, over: number) =>
  `${what} is ${over} character${over > 1 ? 's' : ''} too long`

/** Instagram usernames, each once, with or without the @, or the links of their profiles. */
const usernames = (max: number, what: string) =>
  z
    .array(
      z
        .string()
        .transform((name) => nameFrom(name.replace(/\p{Cf}/gu, ''), 'instagram').toLowerCase())
        .refine((name) => /^[a-z0-9._]{1,30}$/.test(name), {
          error: (x) => `“${String(x.input)}” is not an Instagram username.`,
        }),
    )
    .max(max, `Instagram takes at most ${max} ${what}.`)
    .transform((names) => [...new Set(names)])

/** A list there (a playlist, a board, a category, a newsletter) by its name. */
export const LISTS = ['playlist', 'board', 'category', 'newsletter'] as const
const listName = words
  .max(180)
  .transform((s) => s.trim() || null)
  .nullable()
  .optional()

/** Labels of a post, each once. */
export const labels = z
  .array(words)
  .transform((all) => labelsIn(all.join()))
  .refine((all) => all.length <= MAX_LABELS, `At most ${MAX_LABELS} labels.`)
  .refine(
    (all) => all.every((l) => l.length <= MAX_LABEL),
    `A label takes at most ${MAX_LABEL} characters.`,
  )

/** A song on a post. Null: none. Left out: as it was. */
const song = z
  .object({
    id: z.string().regex(/^\d{1,30}$/, 'Not the id of a song.'),
    title: words.max(300),
    artist: words.max(300),
    only: z.boolean().default(false),
  })
  .nullable()
  .optional()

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
  /** Once it is out, its first photo or video goes out as a story too. Left out: as it was. */
  storyToo: z.boolean().optional(),
  /** The post on Threads is a story on Instagram too, for a day. Left out: as it was. */
  igStory: z.boolean().optional(),
  /** That story follows this many hours later. Null: at once. */
  storyAfter: z.literal(REPOSTS).nullable().optional(),
  /** Several photos go out as one carousel, where the platform has it (LinkedIn). Left out: as it was. */
  carousel: z.boolean().optional(),
  /** Answers to vote on, and for how many days. Null: none. Left out: as it was. */
  poll: z
    .object({
      // Empty ones are left out.
      options: z
        .array(words.trim().max(300))
        .max(12, 'A poll takes at most 12 answers.')
        .transform((all) => all.filter(Boolean)),
      days: z.literal([1, 3, 7]),
    })
    .nullable()
    .optional(),
  /** Labelled as made with AI. Null: when one of its files says so. Left out: as it was. */
  ai: z.boolean().nullable().optional(),
  /** Labelled as a paid partnership, on X and Instagram. Left out: as it was. */
  paid: z.boolean().optional(),
  /** Instagram usernames of the brands that pay for it, named in that label. Left out: as it was. */
  brands: usernames(2, 'brands').optional(),
  /** Instagram usernames invited to share the post. Left out: as it was. */
  collaborators: usernames(3, 'collaborators').optional(),
  /** Instagram usernames tagged on its first photo or video. Left out: as it was. */
  tags: usernames(20, 'tagged people').optional(),
  /** Its one video goes out on Instagram as a trial reel. Left out: as it was. */
  trial: z.boolean().optional(),
  /** Its one video is only under Reels on Instagram, not on the profile's grid. Left out: as it was. */
  reelsOnly: z.boolean().optional(),
  /** Instagram asks people to answer its text in the comments. Left out: as it was. */
  commentPrompt: z.boolean().optional(),
  /** A story shows the post's text, where the platform can: else that is only a note. */
  storyText: z.boolean().optional(),
  /** The song on its one video, on Instagram. Null: none. Left out: as it was. */
  music: song,
  /** The same on TikTok, on photos too. */
  sound: song,
  /** Who can reply, on X, Threads, Bluesky and Instagram (nobody). Null: everyone. Left out: as it was. */
  replyFrom: z.enum(REPLY_FROM).nullable().optional(),
  /** Shown in place of the post until it is opened, on Mastodon. Left out: as it was. */
  warning: words
    .trim()
    .max(500, 'A content warning takes at most 500 characters.')
    .transform((s) => s || null)
    .nullable()
    .optional(),
  /** Its photos and videos are not for everyone. Null: they are. Left out: as it was. */
  sensitive: z.enum(SENSITIVE).nullable().optional(),
  /** Arrives without a sound, on Telegram and Discord, or untold to subscribers, on YouTube. Left out: as it was. */
  silent: z.boolean().optional(),
  /** Its links show no preview. Left out: as it was. */
  noCard: z.boolean().optional(),
  /** Its text goes above its photos and videos, on Telegram. Left out: as it was. */
  textAbove: z.boolean().optional(),
  /** It waits in the TikTok app for the person to finish and post it. Left out: as it was. */
  finish: z.boolean().optional(),
  /** Where it leads to on the links page. Null: to the first link in its words. Left out: as it was. */
  bioLink: pageLink.nullable().optional(),
  /** @everyone and @here in it notify people, on Discord. Left out: as it was. */
  ping: z.boolean().optional(),
  /** Channels that get only the first post of the thread. Left out: as it was. */
  noThread: z.array(z.string()).max(1000).optional(),
  /** Who can see it, on YouTube. Null: everyone. Left out: as it was. */
  visibility: z.enum(VISIBILITY).nullable().optional(),
  /** The name of the playlist it goes on, on YouTube and PeerTube. Null: none. Left out: as it was. */
  playlist: listName,
  /** The name of the board it is pinned to, on Pinterest. Null: the usual one. Left out: as it was. */
  board: listName,
  /** The name of the category it is filed under, on WordPress. Null: the usual one. Left out: as it was. */
  category: listName,
  /** The name of the newsletter it is also emailed as, on Ghost. Null: none. Left out: as it was. */
  newsletter: listName,
  /** What its button says, on Google. Null: "Learn more", for a link. Left out: as it was. */
  button: z.enum(BUTTONS).nullable().optional(),
  /** The event or offer it is about, on Google. Null: none. Left out: as it was. */
  event: z
    .object({
      offer: z.boolean().default(false),
      title: words.transform(clean).pipe(z.string().max(200)).default(''),
      from: z.string().max(10).default(''),
      start: z.string().max(5).default(''),
      to: z.string().max(10).default(''),
      end: z.string().max(5).default(''),
      code: words.transform(clean).pipe(z.string().max(100)).default(''),
      terms: words.trim().max(2000).default(''),
    })
    .nullable()
    .optional(),
  /** Where the article was first, for search engines, on dev.to and Ghost. Null: nowhere else. Left out: as it was. */
  original: pageLink.nullable().optional(),
  /** What an article is about, for lists and search engines. Null: none. Left out: as it was. */
  summary: words
    .transform(oneLine)
    .refine((s) => s.length <= MAX_SUMMARY, `A summary takes at most ${MAX_SUMMARY} characters.`)
    .transform((s) => s || null)
    .nullable()
    .optional(),
  /** It goes out as an article where the platform has those (X). Left out: as it was. */
  asArticle: z.boolean().optional(),
  /** The topic it is listed under, on Threads. Left out: as it was. */
  topic: words
    .transform((s) => s.replace(/^[\s#]+/, '').trim())
    .refine((s) => s.length <= 50, 'A topic takes at most 50 characters.')
    .transform((s) => s || null)
    .nullable()
    .optional(),
  /** The colour a short text stands on, on Facebook. Null: none. Left out: as it was. */
  background: z.enum(BACKGROUND_NAMES).nullable().optional(),
  /** Your own, to find and compare posts by. Left out: as they were. */
  labels: labels.optional(),
  /** For the person only: never sent. Left out: as it was. */
  note: words
    .trim()
    .max(1000, 'A note takes at most 1,000 characters.')
    .transform((s) => s || null)
    .nullable()
    .optional(),
  /** Reposted this many hours after it is out, on X, Threads, LinkedIn, Bluesky and Mastodon. Null: not. Left out: as it was. */
  repost: z.literal(REPOSTS).nullable().optional(),
  /** Pinned to the top as soon as it is out, on Telegram, Bluesky and Mastodon. Left out: as it was. */
  pin: z.boolean().optional(),
  /** Taken down and deleted this many hours after it is out. Null: it stays. Left out: as it was. */
  removeAfter: z.literal(REMOVES).nullable().optional(),
  /** A comment that goes under it on each channel once it has this many likes there. Left out: as it was. */
  likedComment: z
    .object({
      text: words.max(10000).refine((t) => t.trim(), 'Write the comment first.'),
      likes: z
        .number('Say at how many likes the comment goes under the post.')
        .int()
        .min(1, 'The comment needs at least 1 like.')
        .max(1_000_000, 'The comment waits for at most 1,000,000 likes.'),
    })
    .nullable()
    .optional(),
  /** Comments that say this word are answered so by themselves, once for each person. Left out: as it was. */
  wordAnswer: z
    .object({
      word: words
        .transform(clean)
        .pipe(
          z
            .string()
            .min(1, 'Which word is answered?')
            .max(100, 'The word takes at most 100 characters.'),
        ),
      answer: words.trim().min(1, 'Write the answer first.').max(10000),
      others: z
        .array(words.trim().max(10000))
        .max(20, 'The answer takes at most 20 other wordings.')
        .transform((all) => all.filter(Boolean))
        .transform((all) => (all.length ? all : undefined))
        .optional(),
    })
    .nullable()
    .optional(),
  /** Goes out again and again, this long apart or back into the queue. Null: once. Left out: as it was. */
  repeat: z.enum(REPEATS).nullable().optional(),
  /** The last day it may. Null: until it is stopped. Left out: as it was. */
  repeatUntil: z
    .string()
    .refine(isDate, 'The last day to repeat on must be a real date, such as 2026-12-31.')
    .nullable()
    .optional(),
  /** Other words for its next times, taken in turn. Null: the same each time. Left out: as it was. */
  repeatTexts: z
    .array(words.max(70000))
    .max(50, 'A post that repeats takes at most 50 other wordings.')
    .transform((all) => all.filter((t) => t.trim()))
    .transform((all) => (all.length ? all : null))
    .nullable()
    .optional(),
  media: z
    .array(
      z.object({
        id: z.string(),
        alt: words
          .trim()
          .max(MAX_ALT, `Alt text takes at most ${MAX_ALT} characters.`)
          .nullable()
          .optional(),
        /** The thread post it goes with, where those have files of their own. 0, or left out: the first post. */
        part: z.number().int().min(0).max(MAX_THREAD).optional(),
        /** Channels that do not get it. */
        skip: z.array(z.string()).max(1000).optional(),
      }),
    )
    .max(MAX_FILES, `A post takes at most ${MAX_FILES} files.`)
    .optional(),
  action: z.enum(['draft', 'schedule', 'now', 'queue']),
  /** With "now": it goes out this much later, so there is time to press Undo. */
  undoMs: z.number().int().min(0).max(30_000).optional(),
  /** With `queue`: before the posts that wait there, each of which takes the time of the next. */
  first: z.boolean().optional(),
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

/** What a save may leave out: it stays as it was, and a new post has none of it. */
export const OPTIONS = [
  'noThread',
  'storyToo',
  'igStory',
  'storyAfter',
  'carousel',
  'poll',
  'ai',
  'paid',
  'brands',
  'collaborators',
  'tags',
  'trial',
  'reelsOnly',
  'commentPrompt',
  'storyText',
  'visibility',
  'playlist',
  'board',
  'category',
  'newsletter',
  'button',
  'event',
  'music',
  'sound',
  'replyFrom',
  'warning',
  'sensitive',
  'silent',
  'noCard',
  'textAbove',
  'finish',
  'bioLink',
  'original',
  'summary',
  'asArticle',
  'ping',
  'topic',
  'background',
  'labels',
  'note',
  'repost',
  'pin',
  'removeAfter',
  'likedComment',
  'wordAnswer',
  'repeat',
  'repeatUntil',
  'repeatTexts',
] as const

/** A comment under a post that is out. */
export const commentInput = z.object({
  id: z.string(),
  channels: saveInput.shape.channels.min(1),
  text: words.max(10_000).refine((t) => t.trim(), 'Write the comment first.'),
})
export type CommentInput = z.infer<typeof commentInput>

/** Auto-answer under a post that is out. Null turns it off. */
export const wordAnswerInput = z.object({
  id: z.string(),
  wordAnswer: saveInput.shape.wordAnswer.unwrap(),
})
export type WordAnswerInput = z.infer<typeof wordAnswerInput>

/** A channel or file picked twice (an agent may) is still one, and an empty thread post none. */
export function once(input: SaveInput): SaveInput {
  const { thread, files } = tidyThread(
    input.thread ?? [],
    (input.media ?? []).filter((m, i, all) => all.findIndex((x) => x.id === m.id) === i),
  )
  // A brand to name means that it pays.
  const paid = input.paid ?? (input.brands?.length ? true : undefined)
  return { ...input, channels: [...new Set(input.channels)], thread, media: files, paid }
}

/** With what the save leaves out, as the post has it. */
export function withRest(input: SaveInput, was: ReturnType<typeof row>): SaveInput {
  const rest = was ? OPTIONS.filter((k) => input[k] === undefined).map((k) => [k, was[k]]) : []
  return { ...input, ...Object.fromEntries(rest) }
}

/** Channels a saved post is already out on: kept as they are, never checked or sent again. */
export function outOn(inst: Instance, id: string | undefined): Set<string> {
  if (!id) return new Set()
  const rows = inst.db
    .select({ id: postTargets.channelId })
    .from(postTargets)
    .where(and(eq(postTargets.postId, id), eq(postTargets.status, 'published')))
    .all()
  return new Set(rows.map((r) => r.id))
}

/** True once any part of the post is out on any channel. */
export const someOut = (inst: Instance, id: string) =>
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

export const NOT_IN_LIBRARY =
  'A file in this post is not in the media library: it was deleted, or its id is wrong. Take it off the post.'

/** True when the post goes out labelled as made with AI. */
export const madeWithAi = (p: { ai?: boolean | null }, files: { ai: boolean }[]) =>
  p.ai ?? files.some((m) => m.ai)

/** How the post's files are sent: null as usual, or as a carousel (several photos, no video). */
export const shownAs = (p: { story: boolean; carousel: boolean }, files: { kind: string }[]) =>
  p.story
    ? 'story'
    : p.carousel && files.length > 1 && files.every((m) => m.kind === 'image')
      ? 'carousel'
      : undefined

/**
 * A text too long for some of its channels: a thread on those, and whole on the others. Nothing when
 * it fits everywhere, or one it is too long for has no threads.
 */
function longAsThread(
  inst: Instance,
  { channels: ids, text, thread: has }: Pick<SaveInput, 'channels' | 'text' | 'thread'>,
) {
  if (has?.length) return
  const own = general(inst)
  const fits = (id: string, text: string) => {
    const r = channels.row(inst, id)
    const p = platform(r.platform)
    const look = p.look ?? p.id
    const sent = fromChannel(text, look, own)
    return (
      countFor(look, sent) <= channels.limitsOf(inst, r).limit &&
      (!p.maxBytes || bytesFor(look, sent) <= p.maxBytes)
    )
  }
  const [whole, short] = [true, false].map((x) => ids.filter((id) => fits(id, text) === x))
  if (
    !short.length ||
    short.some((id) => !filesPerPart(platform(channels.row(inst, id).platform).threads))
  )
    return
  // Bold words may be cut in two: no marks where none of them shows it.
  const shows = short.some((id) => FORMATS.includes(channels.row(inst, id).platform))
  const words = shows ? text : withoutMarkdown(text)
  const [first, ...thread] = toThread(words, (part) => short.every((id) => fits(id, part)))
  return {
    text: first,
    thread,
    overrides: Object.fromEntries(whole.map((id) => [id, text])),
    noThread: whole,
  }
}

/**
 * What was written for one channel, made to fit the others as far as it goes. Without the photo or
 * video some need, it goes only to the rest, when there are any.
 */
export function toFit(
  inst: Instance,
  input: Pick<SaveInput, 'channels' | 'text' | 'thread' | 'media'>,
) {
  const kinds = new Map(mediaRows(inst, input.media ?? []).map((m) => [m.id, m.kind]))
  const able = input.channels.filter((id) => {
    const { needed, maxImages } = platform(channels.row(inst, id).platform).media
    return !needed || (maxImages ? kinds.size : [...kinds.values()].includes('video'))
  })
  const ids = able.length ? able : input.channels
  const to = { ...input, channels: ids }
  const files = leaveOut(
    (input.media ?? []).map((m) => ({ ...m, kind: kinds.get(m.id)! })),
    ids.map((id) => {
      const r = channels.row(inst, id)
      const perPart = filesPerPart(platform(r.platform).threads)
      return { id, media: channels.limitsOf(inst, r).media, perPart }
    }),
  )
  return {
    channels: ids,
    ...longAsThread(inst, to),
    media: files.map(({ kind: _, ...m }) => m),
  }
}

/** The platform of a channel, also when it is there through Zernio. */
export function lookOf(inst: Instance, channelId: string) {
  const r = channels.find(inst, channelId)
  const p = r && platform(r.platform)
  return p && (p.look ?? p.id)
}

/**
 * The text as a channel gets it: a link here to a post of yours becomes that post's link there, or
 * goes where it has none (an article or a video has one for all). `late`: where that post should be,
 * but is not out nor due by then, or was deleted.
 */
export function quoting(inst: Instance, channelId: string, text: string, by: Date) {
  let late: string | undefined
  const said = withQuotes(text, (id, link) => {
    const post = row(inst, id)
    if (!post) {
      // Of another site, which has posts too.
      if (link.startsWith(inst.baseUrl.href)) late ??= channels.nameOf(inst, channelId)
      return undefined
    }
    const targets = inst.db.select().from(postTargets).where(eq(postTargets.postId, id)).all()
    const t = sentFor(channelId, targets, (id) => lookOf(inst, id))
    if (!t) return null
    if (t.status === 'published' && !t.takedown) return t.remoteUrl
    const coming = post.status === 'scheduled' || post.status === 'publishing'
    const due = coming && t.status === 'pending' ? post.scheduledAt : null
    // At the same time will do: this one waits while that one goes out.
    if (!due || due > by) late ??= channels.nameOf(inst, t.channelId)
    return undefined
  })
  return { text: said, late }
}

/** The story a post makes on these channels: the first photo or video each one gets, where it has stories. */
export function storyOf<T extends { id: string; part?: number; skip?: string[] }>(
  inst: Instance,
  on: string[],
  post: { thread?: string[]; noThread?: string[]; media?: T[] },
) {
  const firsts = new Map<string, string>()
  for (const id of on) {
    const r = channels.find(inst, id)
    const first = r && platform(r.platform).story && onChannel(id, post, post.media ?? []).files[0]
    if (first) firsts.set(id, first.id)
  }
  const ids = [...firsts.keys()]
  return {
    channels: ids,
    media: (post.media ?? [])
      .filter((m) => ids.some((id) => firsts.get(id) === m.id))
      .map((m) => ({ ...m, part: 0, skip: ids.filter((id) => firsts.get(id) !== m.id) })),
  }
}

export function mediaRows(inst: Instance, refs: { id: string }[]) {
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
      cover: media.cover,
      coverPhoto: media.coverPhoto,
      hevc: media.hevc,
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
