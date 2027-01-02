import type { WordAnswer } from '../app/auto-answer'
import type { Background } from '../app/backgrounds'
import { labelsIn } from '../app/labels'
import { threadWith } from '../app/platforms/count'
import type {
  Button,
  Music,
  Poll,
  PostEvent,
  Remove,
  ReplyFrom,
  Repost,
  Sensitive,
  Visibility,
} from '../app/platforms/types'
import { nameFrom } from '../app/profile-link'
import type { Repeat } from '../app/time'
import { BASE, type Post, wordsStore } from './lib'
import { pollSent } from './pages/PollFields'

export type M = {
  id: string
  name: string
  kind: string
  alt: string
  path?: string
  width: number | null
  height: number | null
  cover?: number | null
  coverPhoto?: Date | null
  subtitlesIn?: string | null
  ai?: boolean
  /** The thread post it goes with; none, or 0: the first post. */
  part?: number
  /** Channels that do not get it. */
  skip?: string[]
}
/** What a post can have besides its words and files. Null or false: it has not. */
export type Options = {
  /** Channels that get only the first post of the thread. */
  noThread: string[]
  fc: string | null
  poll: Poll | null
  story: boolean
  storyToo: boolean
  /** Hours after the post. Null: at once. */
  storyAfter: Repost | null
  carousel: boolean
  /** Usernames as typed: "@anna, ben". */
  collabs: string | null
  tags: string | null
  trial: boolean
  reelsOnly: boolean
  commentPrompt: boolean
  igStory: boolean
  storyText: boolean
  /** Null: everyone. */
  visibility: Visibility | null
  /** Its name. Empty: not picked yet. */
  playlist: string | null
  board: string | null
  category: string | null
  newsletter: string | null
  button: Button | null
  event: PostEvent | null
  /** Without an id: no song is picked yet. */
  music: Music | { id?: undefined } | null
  /** The same on TikTok. */
  sound: Music | { id?: undefined } | null
  /** Null: everyone. */
  replyFrom: ReplyFrom | null
  warning: string | null
  /** Null: for everyone. */
  sensitive: Sensitive | null
  silent: boolean
  /** Its links show no preview. */
  noCard: boolean
  textAbove: boolean
  /** It waits in the TikTok app for the person to post it. */
  finish: boolean
  /** Where it leads to on the links page. Empty: not typed yet. */
  bioLink: string | null
  /** Where an article was first. */
  original: string | null
  /** What an article is about. Empty: not typed yet. */
  summary: string | null
  asArticle: boolean
  /** @everyone and @here notify people, on Discord. */
  ping: boolean
  topic: string | null
  background: Background | null
  /** As typed: "Tips, Launch". */
  labels: string | null
  /** For the person only. */
  note: string | null
  /** Hours after it is out. Null: not reposted. */
  repost: Repost | null
  /** Pinned as soon as it is out. */
  pin: boolean
  removeAfter: Remove | null
  /** A comment that follows once the post has this many likes. */
  likedComment: { text: string; likes: number } | null
  /** Comments that say the word are answered so. */
  wordAnswer: WordAnswer | null
  /** Null: as its files say. */
  ai: boolean | null
  paid: boolean
  /** Usernames as typed, of the brands named with `paid`. */
  brands: string | null
  /** Null: goes out once. */
  repeat: Repeat | null
  repeatUntil: string | null
  /** Other words for its next times. */
  repeatTexts: string[] | null
}

// Unsent words survive closing the composer by accident (Escape, a tap outside, a reload): a new
// post's (on a computer in this tab only: see `wordsStore`), and the changes to a
// saved one (kept only while nobody else has changed that post).
const UNSENT = `${BASE}unsent`
const LAST = `${BASE}last-channels`
/** Where the last new post made on this device goes. */
export function lastChannels(): string[] | undefined {
  try {
    return JSON.parse(localStorage.getItem(LAST) ?? '') as string[]
  } catch {}
}
export function keepChannels(ids: string[]) {
  try {
    localStorage.setItem(LAST, JSON.stringify(ids))
  } catch {}
}

const storeFor = (post: Post | null) => (post ? localStorage : wordsStore())
export type Unsent = Options & {
  text: string
  thread: string[]
  ov: Record<string, string>
  media: M[]
  channels?: string[]
  // The page ended while a file was going up: that one is not among `media`.
  goingUp?: boolean
  // A new post's time (or another one picked for an old one), and its save key once a save was sent: sent again, it is the post it may
  // have made already.
  date?: string
  time?: string
  /** The time zone of that time. */
  tz?: string
  key?: string
}
const unsentKey = (post: Post | null) => (post ? `${UNSENT}:${post.id}` : UNSENT)
/** The files as kept with unsent words: what the composer shows of them. */
export const files = (ms: M[]) =>
  ms.map(
    ({
      id,
      name,
      kind,
      alt,
      path,
      width,
      height,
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
      path,
      width,
      height,
      cover,
      coverPhoto,
      subtitlesIn,
      ai,
      part: part || undefined,
      skip: skip?.length ? skip.toSorted() : undefined,
    }),
  )

/** Usernames as typed ("@anna, ben", or links of profiles) and as sent, each once. */
const withAt = (names: string[]) => names.map((name) => `@${name}`).join(' ')
export const usernames = (typed: string) => [
  ...new Set(
    typed
      .split(/[\s,]+/)
      .map((name) => nameFrom(name, 'instagram').toLowerCase())
      .filter(Boolean),
  ),
]

/** The options as they are kept and sent: one left empty is none. */
export const tidy = (
  o: Partial<Options>,
): Options & { music: Music | null; sound: Music | null } => ({
  noThread: (o.noThread ?? []).toSorted(),
  fc: o.fc?.trim() ? o.fc : null,
  poll: o.poll ? pollSent(o.poll) : null,
  story: !!o.story,
  storyToo: !!o.storyToo,
  storyAfter: (o.storyToo && o.storyAfter) || null,
  carousel: !!o.carousel,
  collabs: withAt(usernames(o.collabs ?? '')) || null,
  tags: withAt(usernames(o.tags ?? '')) || null,
  trial: !!o.trial,
  reelsOnly: !!o.reelsOnly,
  commentPrompt: !!o.commentPrompt,
  igStory: !!o.igStory,
  storyText: !!o.storyText,
  visibility: o.visibility ?? null,
  playlist: o.playlist || null,
  board: o.board || null,
  category: o.category || null,
  newsletter: o.newsletter || null,
  button: o.button ?? null,
  event: o.event ?? null,
  music: o.music?.id ? o.music : null,
  sound: o.sound?.id ? o.sound : null,
  replyFrom: o.replyFrom ?? null,
  warning: o.warning?.trim() || null,
  sensitive: o.sensitive ?? null,
  silent: !!o.silent,
  noCard: !!o.noCard,
  textAbove: !!o.textAbove,
  finish: !!o.finish,
  bioLink: o.bioLink?.trim() || null,
  original: o.original?.trim() || null,
  summary: o.summary?.trim() || null,
  asArticle: !!o.asArticle,
  ping: !!o.ping,
  topic: o.topic?.replace(/^[\s#]+/, '').trim() || null,
  background: o.background ?? null,
  labels: labelsIn(o.labels ?? '').join(', ') || null,
  note: o.note?.trim() || null,
  repost: o.repost ?? null,
  pin: !!o.pin,
  removeAfter: o.removeAfter ?? null,
  likedComment: o.likedComment?.text.trim()
    ? { text: o.likedComment.text, likes: o.likedComment.likes }
    : null,
  // One half alone is told when it is saved.
  wordAnswer: o.wordAnswer?.word.trim() || o.wordAnswer?.answer.trim() ? o.wordAnswer : null,
  ai: o.ai ?? null,
  paid: !!o.paid,
  brands: (o.paid && withAt(usernames(o.brands ?? ''))) || null,
  repeat: o.repeat ?? null,
  repeatUntil: o.repeatUntil ?? null,
  repeatTexts: o.repeatTexts?.some((t) => t.trim()) ? o.repeatTexts.filter((t) => t.trim()) : null,
})

export const asSaved = (post: Post): Unsent => ({
  text: post.text,
  thread: post.thread,
  ov: post.overrides,
  media: files(post.media),
  ...tidy({
    ...post,
    fc: post.firstComment,
    collabs: withAt(post.collaborators),
    tags: withAt(post.tags),
    brands: withAt(post.brands),
    labels: post.labels.join(),
  }),
  channels: post.channels.toSorted(),
})
export const sameWords = (a: object, b: object) => JSON.stringify(a) === JSON.stringify(b)
/** What was written here (`mine`) in a post that was changed meanwhile: what was left as it was is as it is now. */
export function withMine(mine: Unsent, was: Unsent, now: Unsent): Unsent {
  const same = (a: unknown, b: unknown) => sameWords([a], [b])
  const mix = (mine: any, was: any, now: any) =>
    Object.fromEntries(
      Object.keys({ ...now, ...mine })
        .map((k) => [k, same(mine[k], was[k]) ? now[k] : mine[k]])
        .filter(([, v]) => v !== undefined),
    )
  const mixed = { ...mix(mine, was, now), ov: mix(mine.ov, was.ov, now.ov) } as Unsent
  const longer = mine.thread.length > now.thread.length ? mine.thread : now.thread
  return { ...mixed, thread: threadWith(mixed.thread, longer, mixed.media) }
}
export function readUnsent(post: Post | null): Unsent | null {
  try {
    const u = JSON.parse(storeFor(post).getItem(unsentKey(post)) ?? 'null')
    if (!u || !post || u.at === new Date(post.updatedAt).getTime()) return u
    // The time picked for it is not: the post may have been moved since.
    const { at: _, saved, date: _d, time: _t, tz: _z, ...mine } = u
    // Kept by an older version, it may lack a newer option: that is off.
    const full = (x: Unsent): Unsent => ({ ...x, ...tidy(x) })
    const now = asSaved(post)
    const mixed = withMine(full(mine), full(saved), now)
    return sameWords({ ...now, ...mixed }, now) ? null : mixed
  } catch {
    return null
  }
}
/** A deleted post's unsent words go to New post (when that has none of its own): true if moved. */
export function keepAsNew(id: string) {
  try {
    const kept = localStorage.getItem(`${UNSENT}:${id}`)
    localStorage.removeItem(`${UNSENT}:${id}`)
    if (!kept || storeFor(null).getItem(UNSENT)) return false
    storeFor(null).setItem(UNSENT, kept)
    return true
  } catch {
    return false
  }
}

/** The post being written, by its id (none: a new one), while it has words not saved yet. */
const WRITING = `${BASE}writing`
/** Only that post's: a phone's other tab may be at another. */
export const stopWriting = (post: Post | null) => {
  try {
    if (wordsStore().getItem(WRITING) === (post?.id ?? '')) wordsStore().removeItem(WRITING)
  } catch {}
}
/**
 * What was being written when the page ended, for the page that comes after it: the same one loaded
 * again. On a phone, which opens an app it ended at its first page, any.
 */
export function leftWriting(): { id?: string } | null {
  try {
    const id = wordsStore().getItem(WRITING)
    wordsStore().removeItem(WRITING)
    const [nav] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[]
    if (id === null || (nav.type === 'navigate' && wordsStore() !== localStorage)) return null
    return { id: id || undefined }
  } catch {
    return null
  }
}
/** Words of a new post that are drafts now. Newer ones stay. */
export function dropUnsent(these: Unsent | null) {
  if (these && JSON.stringify(readUnsent(null)) === JSON.stringify(these)) writeUnsent(null, null)
}
export function writeUnsent(post: Post | null, u: Unsent | null) {
  try {
    const keep = post
      ? u && JSON.stringify(u) !== JSON.stringify(asSaved(post))
      : u &&
        (u.media.length > 0 ||
          u.goingUp ||
          [u.text, u.fc, ...u.thread, ...Object.values(u.ov)].some((t) => t?.trim()))
    if (keep) {
      storeFor(post).setItem(
        unsentKey(post),
        JSON.stringify({
          ...u,
          at: post && new Date(post.updatedAt).getTime(),
          saved: post && asSaved(post),
        }),
      )
      // After the words: they are kept also where this one finds no room.
      wordsStore().setItem(WRITING, post?.id ?? '')
    } else {
      stopWriting(post)
      storeFor(post).removeItem(unsentKey(post))
    }
  } catch {}
}
