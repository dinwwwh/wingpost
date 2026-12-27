// What a post may hold, and whether it can go out on its channels as it is.
import { existsSync } from 'node:fs'

import { and, eq, inArray, isNotNull, or } from 'drizzle-orm'
import { z } from 'zod'

import type { Instance } from '../../core/instance'
import { shift } from '../../core/time'
import { BACKGROUND_MAX, BACKGROUND_NAMES } from '../backgrounds'
import { fromChannel } from '../from-channel'
import { labelsIn, MAX_LABEL, MAX_LABELS } from '../labels'
import { platform } from '../platforms'
import {
  askFor,
  bytesFor,
  countFor,
  filesPerPart,
  letters,
  linkCount,
  MAX_ALT,
  MAX_THREAD,
  onChannel,
  textFor,
  tidyThread,
  toThread,
  warningLength,
  X_CASHTAG,
} from '../platforms/count'
import { needsPublicUrl, reachable } from '../platforms/meta'
import { leaveOut, REPLY_FROM, REPOSTS, VISIBILITY } from '../platforms/types'
import { quotedIn, sentFor, withQuotes } from '../quotes'
import { media, posts, postTargets } from '../schema'
import { isDate, REPEATS } from '../time'
import * as channels from './channels'
import { fileProblems } from './file-problems'
import { general } from './settings'

export const row = (inst: Instance, id: string) =>
  inst.db.select().from(posts).where(eq(posts.id, id)).get()

const YEAR = 366 * 24 * 3600_000

/** Files one post and its thread may hold. Each platform takes fewer in one post. */
export const MAX_FILES = 100

/**
 * Text as written, each letter with its accents as one character: text copied from a Mac's file name
 * or a PDF may hold them apart, and a #tag written so is another tag. An agent on Windows ends lines
 * with two characters, which would count twice, and Word and PowerPoint have a sign of their own for
 * a new line. Signs nobody sees are left out: X and some servers refuse a post with one.
 */
export const words = z
  .string()
  .normalize('NFC')
  .overwrite((s) =>
    s.replace(/\r\n?|\v/g, '\n').replace(/[^\P{Cc}\n\t]|[\uFEFF\uFFFE\uFFFF]/gu, ''),
  )

/** "The reply is 3 characters too long": every length check says by how much. */
export const tooLong = (what: string, over: number) =>
  `${what} is ${over} character${over > 1 ? 's' : ''} too long`

/** Instagram usernames, each once, with or without the @. */
const usernames = (max: number, what: string) =>
  z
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
    .max(max, `Instagram takes at most ${max} ${what}.`)
    .transform((names) => [...new Set(names)])

/** Labels of a post, each once. */
export const labels = z
  .array(words)
  .transform((all) => labelsIn(all.join()))
  .refine((all) => all.length <= MAX_LABELS, `A post takes at most ${MAX_LABELS} labels.`)
  .refine(
    (all) => all.every((l) => l.length <= MAX_LABEL),
    `A label takes at most ${MAX_LABEL} characters.`,
  )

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
  /** A story shows the post's text, where the platform can: else that is only a note. */
  storyText: z.boolean().optional(),
  /** The song on its one video, on Instagram. Null: none. Left out: as it was. */
  music: z
    .object({
      id: z.string().regex(/^\d{1,30}$/, 'Not the id of a song.'),
      title: words.max(300),
      artist: words.max(300),
      only: z.boolean().default(false),
    })
    .nullable()
    .optional(),
  /** Who can reply, on X, Threads, Bluesky and Instagram (nobody). Null: everyone. Left out: as it was. */
  replyFrom: z.enum(REPLY_FROM).nullable().optional(),
  /** Shown in place of the post until it is opened, on Mastodon. Left out: as it was. */
  warning: words
    .trim()
    .max(500, 'A content warning takes at most 500 characters.')
    .transform((s) => s || null)
    .nullable()
    .optional(),
  /** Arrives without a sound, on Telegram and Discord. Left out: as it was. */
  silent: z.boolean().optional(),
  /** Channels that get only the first post of the thread. Left out: as it was. */
  noThread: z.array(z.string()).max(1000).optional(),
  /** Who can see it, on YouTube. Null: everyone. Left out: as it was. */
  visibility: z.enum(VISIBILITY).nullable().optional(),
  /** The name of the playlist it goes on, on YouTube. Null: none. Left out: as it was. */
  playlist: words
    .max(150)
    .transform((s) => s.trim() || null)
    .nullable()
    .optional(),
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
  /** Reposted this many hours after it is out, on X, Threads, Bluesky and Mastodon. Null: not. Left out: as it was. */
  repost: z.literal(REPOSTS).nullable().optional(),
  /** Goes out again and again, this long apart or back into the queue. Null: once. Left out: as it was. */
  repeat: z.enum(REPEATS).nullable().optional(),
  /** The last day it may. Null: until it is stopped. Left out: as it was. */
  repeatUntil: z
    .string()
    .refine(isDate, 'The last day to repeat on must be a real date, such as 2026-12-31.')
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
  'carousel',
  'poll',
  'ai',
  'paid',
  'brands',
  'collaborators',
  'tags',
  'trial',
  'reelsOnly',
  'storyText',
  'visibility',
  'playlist',
  'music',
  'replyFrom',
  'warning',
  'silent',
  'topic',
  'background',
  'labels',
  'note',
  'repost',
  'repeat',
  'repeatUntil',
] as const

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
function withRest(input: SaveInput, was: ReturnType<typeof row>): SaveInput {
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

/**
 * A text too long for some of its channels: a thread on those, and whole on the others. Nothing when
 * it fits everywhere, or one it is too long for has no threads.
 */
function longAsThread(
  inst: Instance,
  { channels: ids, text, thread: has }: Pick<SaveInput, 'channels' | 'text' | 'thread'>,
) {
  if (has?.length) return
  const { sites } = general(inst)
  const fits = (id: string, text: string) => {
    const r = channels.row(inst, id)
    const p = platform(r.platform)
    const look = p.look ?? p.id
    const sent = fromChannel(text, look, sites)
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
  const [first, ...thread] = toThread(text, (part) => short.every((id) => fits(id, part)))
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
 * goes where it has none (a video on YouTube has one for all). `late`: where that post should be,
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

/** True when the post's files make a reel: one video, and nothing else. */
const isReel = (files: { kind: string }[]) => files.length === 1 && files[0].kind === 'video'

/**
 * Checks a post can go out on its channels; returns human-readable problems. `wordsOnly`: it is out,
 * files and all, and only gets other words.
 */
export function problems(inst: Instance, raw: SaveInput, wordsOnly = false): string[] {
  const was = raw.id ? row(inst, raw.id) : undefined
  const input = withRest(once(raw), was)
  const done = outOn(inst, input.id)
  const due = input.channels.filter((c) => !done.has(c))
  const out: string[] = []
  if (!input.channels.length) out.push('Pick at least one channel.')
  // Each file with the alt text written for this post, else its own, and the thread post it is on.
  const media = mediaRows(inst, input.media ?? []).map((m) => {
    const { alt, part = 0, skip } = input.media!.find((r) => r.id === m.id)!
    return { ...m, alt: alt ?? m.alt, part, skip }
  })
  /** What a channel gets: its platform, thread and files, and the files on each post of the thread. */
  const gets = (id: string) => {
    const p = platform(channels.row(inst, id).platform)
    const { thread, files } = onChannel(id, input, media)
    const each = filesPerPart(p.threads)
      ? [undefined, ...thread].map((_, i) => files.filter((m) => m.part === i))
      : [files]
    return { p, thread, files, each }
  }
  if (media.length !== (input.media?.length ?? 0)) out.push(NOT_IN_LIBRARY)
  for (const m of media) {
    const gone = missingFile(inst, m)
    if (gone) out.push(gone)
  }
  const names = channels.namesOf(inst, due)
  if (input.story) {
    if (!input.media?.length) out.push('A story needs a photo or video.')
    if (
      input.firstComment?.trim() ||
      [...(input.thread ?? []), ...Object.values(input.overrides ?? {})].some((t) => t?.trim())
    )
      out.push('A story takes no thread, first comment or per-channel text. Leave them empty.')
    if (input.collaborators?.length) out.push('A story takes no collaborators. Leave them out.')
  }
  const { poll, warning } = input
  if (poll) {
    if (input.story) out.push('A story takes no poll.')
    if (media.length) {
      const without = due.flatMap((id, i) => {
        const { p, each } = gets(id)
        return p.poll && !p.poll.files && each[0].length ? [names[i]] : []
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
  if (input.trial && due.some((id) => gets(id).p.trial)) {
    if (input.story || due.map(gets).some((x) => x.p.trial && !isReel(x.files)))
      out.push('A trial reel needs one video and no other file, and is not a story.')
    if (input.collaborators?.length)
      out.push('A trial reel takes no collaborators. Leave them out.')
  }
  if (input.reelsOnly && due.some((id) => gets(id).p.reelsOnly)) {
    if (input.story || due.map(gets).some((x) => x.p.reelsOnly && !isReel(x.files)))
      out.push('“Reels tab only” needs one video and no other file, and is not for a story.')
    if (input.trial)
      out.push('A trial reel is not on your grid either. Turn off “Reels tab only” or the trial.')
  }
  if (input.music && due.map(gets).some((x) => x.p.music && (input.story || !isReel(x.files))))
    out.push('Music needs one video and no other file, and is not for a story.')
  if (
    input.visibility === 'private' &&
    input.firstComment?.trim() &&
    due.some((id) => gets(id).p.noPrivateComments)
  )
    out.push(
      'A private video on YouTube takes no comments. Take the first comment off, or make the video unlisted.',
    )
  if (/[.&]/.test(input.topic ?? '') && due.some((id) => gets(id).p.topic))
    out.push('A topic on Threads takes no “.” or “&”. Leave them out.')
  // Nothing written for any channel: say it once, not once per channel.
  const blank =
    !input.story &&
    !media.length &&
    ![input.text, ...(input.thread ?? []), ...Object.values(input.overrides ?? {})].some((t) =>
      t?.trim(),
    )
  if (blank && input.channels.length) out.push('Write the post first.')
  // These are the same words on every channel, so they cannot hold a link of each.
  if ([...(input.thread ?? []), input.firstComment ?? ''].some((t) => quotedIn(t).length))
    out.push('A link to a post of yours here works in the first post only. Move it there.')
  // When it goes out at the latest, as far as known: the look a day before knows a queued one's time.
  const by =
    input.action === 'now'
      ? inst.now()
      : (input.action === 'schedule' && (input.scheduledAt ?? was?.scheduledAt)) ||
        shift(inst.now(), YEAR)
  const { sites } = general(inst)
  for (const [n, id] of due.entries()) {
    const r = channels.row(inst, id)
    const { p, thread, files, each } = gets(id)
    const name = names[n]
    const { text, late } = quoting(inst, id, input.overrides?.[id] ?? input.text, by)
    const wait = `The post you quote will not be out on ${late} by then. Publish it first, or take its link out.`
    // Said once, though several channels may get the link of one video.
    if (late && !input.story && !out.includes(wait)) out.push(wait)
    const as = shownAs({ story: !!input.story, carousel: input.carousel ?? false }, files)
    const look = p.look ?? p.id
    const count = (text: string) => countFor(look, fromChannel(text, look, sites))
    const { media: takes, ...most } = channels.limitsOf(inst, r, as)
    // Every part goes out with the warning, whose words count too.
    const warned = p.warning && warning ? warningLength(p.look ?? p.id, warning) : 0
    if (p.maxWarning && warned > p.maxWarning)
      out.push(`${tooLong('The content warning', warned - p.maxWarning)} for ${name}.`)
    const limit = most.limit - warned
    const commentLimit = most.commentLimit - warned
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
    if (input.story && media.length && !files.length)
      out.push(`${name} gets no photo or video, and a story needs one.`)
    if (poll && !input.story) {
      if (!p.poll) {
        out.push(`${name} has no polls. Take it off, or turn off the poll.`)
        continue
      }
      if (warning && p.warning === 'covers')
        out.push(`${name} cannot hide a poll. Turn off the content warning or the poll.`)
      const { options, option, question = Infinity, rest = Infinity, alone } = p.poll
      if (alone) {
        // The first comment goes out as a thread too.
        if (thread.length || input.firstComment?.trim())
          out.push(
            `${name} takes no thread or first comment after a poll. Leave them out, or turn off the poll.`,
          )
        const over = count(text) - alone
        if (over > 0 && limit > alone)
          out.push(`${tooLong('The text of the poll', over)} for ${name}.`)
      }
      if (poll.options.length > options)
        out.push(`${name} takes at most ${options} answers in a poll.`)
      for (const o of poll.options)
        if (letters(o) > option)
          out.push(`${tooLong(`The poll answer “${o}”`, letters(o) - option)} for ${name}.`)
      const ask = askFor(p.threads, text, thread)
      if (!ask.question && files.length)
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
    const [t] = !input.story
      ? textFor(p.threads, text, thread)
      : [p.storyText && input.storyText ? text : '']
    if (takes.needed && !files.length && !wordsOnly)
      out.push(`${name} needs a ${takes.maxImages ? 'photo or video' : 'video'}.`)
    else if (!blank && !input.story && !t.trim() && !each[0].length)
      out.push(`The ${name} version is empty.`)
    if (count(t) > limit) out.push(`${tooLong(`The ${name} version`, count(t) - limit)}.`)
    if (p.background && !input.story && input.background) {
      if (files.length)
        out.push(
          `A background on ${name} takes no photos or video. Take them off, or turn off the background.`,
        )
      const over = count(t) - BACKGROUND_MAX
      if (over > 0) out.push(`${tooLong('The text on the background', over)} for ${name}.`)
    }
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
      for (const [i, part] of thread.entries()) {
        if (count(part) > commentLimit)
          out.push(`${tooLong(`Thread post ${i + 2}`, count(part) - commentLimit)} for ${name}.`)
        perPart(`Thread post ${i + 2}`, part)
      }
    if (p.firstComment && !input.story && input.firstComment?.trim()) {
      const over = count(input.firstComment) - commentLimit
      if (over > 0) out.push(`${tooLong('The first comment', over)} for ${name}.`)
      perPart('The first comment', input.firstComment)
      if (p.replyFrom?.length === 1 && input.replyFrom === 'nobody')
        out.push(
          `With comments off, ${name} hides the first comment too. Leave it empty, or let people reply.`,
        )
    }
    // Found out now, not when the post is due.
    if (takes.byUrl && files.length && !reachable(inst.baseUrl)) out.push(needsPublicUrl(name))
    const ai = madeWithAi(input, files)
    for (const own of each) out.push(...fileProblems(name, p, takes, own, as, ai))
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
  // Known now, not once the post is out and its story fails.
  if (!input.story && input.storyToo) {
    // On the channels the post is out on already too: the story comes once it is out on all.
    const story = storyOf(inst, input.channels, input)
    const { ai, tags, action } = input
    if (story.channels.length)
      out.push(
        ...problems(inst, { ...story, text: '', story: true, ai, tags, action })
          // What is wrong with the channel is said already.
          .filter((x) => !out.includes(x))
          .map((x) => `As a story: ${x}`),
      )
    else if (due.some((id) => gets(id).p.story))
      out.push('To go out as a story too, the post needs a photo or video.')
  }
  // Two files of one name, or two equal answers, can have the same thing wrong.
  return [...new Set(out)]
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
