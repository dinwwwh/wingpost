import { decodeHTML } from 'entities/decode'

import { BRAND } from '../../brand'
import { errMsg, isFault } from '../../core/errors'
import type { PublicFile } from '../../core/public-fetch'
import { andList } from '../../core/words'
import type { Background } from '../backgrounds'
import type { Company } from './companies'

export type KeyField = {
  key: string
  label: string
  placeholder?: string
  secret: boolean
  optional?: boolean
  /** Only used to sign in, and never written to the disk: a password where there are no app passwords. */
  once?: boolean
  /** A page of the address typed here, where the other keys are made. */
  page?: { path: string; label: string }
  /** Says nothing of where the secrets go: they stay when it changes. */
  loose?: boolean
  /** Belongs to the app (API key, App ID), which several accounts can share. Else to the account. */
  app?: boolean
}

/** One step of a setup guide. `copy` is a value to paste into the platform's form. */
export type GuideStep = {
  title: string
  text: string
  link?: { href: string; label: string }
  copy?: { label: string; value: string }
  /** Show the permission list on this step. */ perms?: boolean
}
/** What a guide can fill in from this server: its address, the callback URL, the permissions to ask for. */
export type GuideEnv = { baseUrl: string; callbackUrl: string; scopes: string[] }

/** Features a user can leave off when they need extra permissions. */
export type Feature = 'inbox' | 'analytics' | 'story'
/** How each feature is named: `label` in setup, `name` in a sentence ("Turned off the inbox"). */
export const FEATURES: Record<Feature, { label: string; name: string }> = {
  inbox: { label: 'Inbox: read and reply to comments', name: 'the inbox' },
  analytics: { label: 'Analytics: reach and clicks', name: 'analytics' },
  story: { label: 'Story: your post on Instagram too', name: 'the story on Instagram' },
}

/**
 * A permission or app setting the connection involves. "required" for posting, "optional" when only
 * `feature` needs it (asked for only if that feature is on), "no" when it should be left off.
 */
export type Permission = {
  id: string
  label: string
  why: string
  need: 'required' | 'optional' | 'no'
  feature?: Feature
  /** Its feature is off until the person turns it on, as an app made before does not have the permission. */
  offAtFirst?: boolean
}

export type MediaFile = {
  id: string
  /** Its number among the files of the post, from 1. */
  n?: number
  name: string
  kind: 'image' | 'video'
  mime: string
  size: number
  alt: string
  file: Blob
  width?: number | null
  height?: number | null
  /** A video's length, when its header says. */
  seconds?: number | null
  /** The moment its cover shows, in seconds, when it has one. */
  cover?: number | null
  /** Its cover is a photo of the person's own, since then. */
  coverPhoto?: Date | null
  /** A video's subtitles, as SRT, and their language (ISO 639-1). */
  subtitles?: { lang: string; srt: string }
  /** A video with no sound at all. */
  silent(): Promise<boolean>
  /** The picture of a video at its cover, a JPEG at most `side` px long, when it has one. */
  still(side?: number): Promise<Blob | null>
  /**
   * A link the platform can download the file from for some hours, for platforms that take media by URL.
   * `jpeg`: a JPEG copy of a photo, at most this many px wide (Instagram takes no other type), or of
   * a video's cover. `lasts`: it works for good, where the platform keeps no copy.
   */
  publicUrl(jpeg?: number, lasts?: boolean): Promise<string>
}

/** Said on a post whose video went out without its subtitles. */
export const NO_SUBTITLES = 'The subtitles were left off.'

/** Waits before look `n` at an upload still processing: 1, 2, 4, then every 5 seconds. */
export const pollWait = (ctx: PlatformCtx, n: number) => ctx.wait(Math.min(1000 * 2 ** n, 5000))
/** Looks at that pace in about 10 minutes. */
export const POLLS_10_MIN = 122
/**
 * Pages of replies one inbox check reads at most (newest first, until one reaches back to the last
 * check): 2,000 Mastodon mentions, 5,000 on X or Bluesky.
 */
export const REPLY_PAGES = 50

/**
 * Where comments are read post by post: which of the newest 100 to read now. The newest `always`,
 * and older ones whose count of comments went up since the last check (`before`, by post; not set
 * at the first one, which only learns the counts).
 */
export const toRead = <T extends { id: string }>(
  posts: T[],
  always: number,
  count: (post: T) => number,
  before: Record<string, number> | undefined,
) => posts.filter((x, i) => count(x) && (i < always || (before && count(x) > (before[x.id] ?? 0))))

type Turns = Record<string, { at: number; count?: number }>
/**
 * The same where that count is not told, or leaves out answers under a comment: the newest 10
 * posts, and 10 of the others, those with a higher count first and then those not read for longest.
 * `from`: when each was last read, and a little before; else the last check. `next`: `before` for
 * the next one, to keep once these are read.
 */
export function inTurns(
  posts: { id: string; count?: number }[],
  before: Turns | undefined,
  since: Date,
) {
  const at = (id: string) => before?.[id]?.at ?? +since
  const up = (x: (typeof posts)[number]) => Number((x.count ?? 0) > (before?.[x.id]?.count ?? 0))
  const some = posts.filter((x) => x.count !== 0)
  const others = some.slice(10).toSorted((a, b) => up(b) - up(a) || at(a.id) - at(b.id))
  const due = [...some.slice(0, 10), ...others.slice(0, 10)]
  const now = Date.now()
  const next: Turns = Object.fromEntries([
    // The first check only learns the counts.
    ...some.map((x) => [x.id, { at: at(x.id), count: before ? before[x.id]?.count : x.count }]),
    ...due.map((x) => [x.id, { at: now, count: x.count }]),
  ])
  return {
    due: due.map(({ id }) => ({ id, from: new Date(Math.min(+since, at(id) - 10 * 60_000)) })),
    next,
  }
}

/** Runs `fn` on each item, `n` at a time: one request per post, one by one, takes minutes. */
export async function fewAtATime<T, R>(items: T[], fn: (x: T) => Promise<R>, n = 10) {
  const out: R[] = []
  for (let i = 0; i < items.length; i += n)
    out.push(...(await Promise.all(items.slice(i, i + n).map((x) => fn(x)))))
  return out
}

/**
 * Sends photos 4 at a time, or has them downloaded from here: 20 at once on a slow line would each
 * take too long.
 */
export const uploadEach = <T, R>(files: T[], fn: (x: T) => Promise<R>) => fewAtATime(files, fn, 4)

const EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'video/quicktime': 'mov',
  'application/x-subrip': 'srt',
}
/**
 * The file's name with the extension of what it is now (a photo sent smaller is a JPEG, and a
 * file from a link may have none), as Discord shows a file by its name.
 */
export const fileName = (m: Pick<MediaFile, 'name' | 'mime'>) =>
  `${m.name.replace(/\.[a-z0-9]{1,5}$/i, '') || 'file'}.${EXT[m.mime] ?? m.mime.split('/')[1]}`

/** The file under its own name, for a form: a file on disk would otherwise go under its path. */
export const named = (m: MediaFile) => new File([m.file], fileName(m), { type: m.mime })

/** How the reason on a scheduled post begins when it is known beforehand that it cannot go out. */
export const WILL_NOT = 'Will not go out'

/** Two or more answers to vote on, for a number of days. */
export type Poll = { options: string[]; days: 1 | 3 | 7 }
/** A poll made on the platform. It may be open for any time there: the nearest one here. */
export const pollOf = (options: string[], from: string, to: string | undefined): Poll => {
  const days = to ? (Date.parse(to) - Date.parse(from)) / 86400_000 : 7
  return { options, days: days < 2 ? 1 : days < 5 ? 3 : 7 }
}

/** How a poll stands: its votes, and each answer's share of them (0 to 1), in order. */
export type Votes = { total: number; shares: number[] }
export const votesOf = (counts: number[]): Votes => {
  const total = counts.reduce((n, x) => n + x, 0)
  return { total, shares: counts.map((n) => (total ? n / total : 0)) }
}

/**
 * Where the names of tagged people go on a photo (0 to 1 from its left and top): two to a row, from
 * the bottom up, so that the names stay readable and off most faces.
 */
export const tagSpots = (names: string[]) =>
  names.map((username, i) => ({
    username,
    x: names.length === 1 ? 0.5 : i % 2 ? 0.75 : 0.25,
    y: Number((0.9 - 0.08 * Math.floor(i / 2)).toFixed(2)),
  }))

/** Who can reply to a post, when not everyone: people the account follows, people the post names, or nobody. */
export const REPLY_FROM = ['following', 'followers', 'mentioned', 'nobody'] as const
export type ReplyFrom = (typeof REPLY_FROM)[number]

/** Who can see a post, when not everyone. What each means is the platform's: see its `visibility`. */
/** What makes photos and videos not for everyone. */
export const SENSITIVE = ['suggestive', 'nudity', 'adult', 'graphic'] as const
export type Sensitive = (typeof SENSITIVE)[number]

export const VISIBILITY = ['unlisted', 'private'] as const
export type Visibility = (typeof VISIBILITY)[number]

/** What the button of a post says, on Google. Without one of these a link is under "Learn more". */
export const BUTTONS = ['book', 'order', 'shop', 'signup', 'call'] as const
export type Button = (typeof BUTTONS)[number]
export const BUTTON_NAMES: Record<Button, string> = {
  book: 'Book',
  order: 'Order online',
  shop: 'Shop',
  signup: 'Sign up',
  call: 'Call now',
}

/**
 * What a post on Google is about when it is on certain days only: an event, or an offer with a code
 * and conditions. Days are "2027-05-15" and times "09:00" as the clock there shows; '' is not given.
 */
export type PostEvent = {
  offer: boolean
  title: string
  from: string
  start: string
  to: string
  end: string
  code: string
  terms: string
}

/** How many hours after a post is out it can be reposted. */
export const REPOSTS = [8, 24, 72, 168] as const
export type Repost = (typeof REPOSTS)[number]
/** How many hours after a post is out it can be deleted. */
export const REMOVES = [24, 72, 168, 720] as const
export type Remove = (typeof REMOVES)[number]

/** A song put on a reel. `only`: without the sound of the video itself. */
export type Music = { id: string; title: string; artist: string; only: boolean }
export type Song = Omit<Music, 'only'> & { seconds: number }
export type Songs = {
  find(ctx: PlatformCtx, words: string): Promise<Song[]>
  link(ctx: PlatformCtx, id: string): Promise<string | null>
}

export type PublishPart = {
  text: string
  media: MediaFile[]
  /** Goes out as a story: its one photo or video, with no text (each part is one). Only where the platform has `story`. */
  story?: boolean
  /** Made with AI: goes out with the platform's label for it, where it has `ai`. */
  ai?: boolean
  /** Goes out with the platform's "paid partnership" label. Only on the first part, where the platform has `paid`. */
  paid?: boolean
  /** Usernames of the brands named in that label. Only where the platform has `brands`. */
  brands?: string[]
  /** The photos go out as one carousel to swipe through. Only where the platform has `carousel`. */
  carousel?: boolean
  /** Usernames invited to share the post. Only where the platform has `collaborators`. */
  collaborators?: string[]
  /** Usernames tagged on its first file. Only where the platform has `tags`. */
  tags?: string[]
  /** The video goes out as a trial reel. Only where the platform has `trial`. */
  trial?: boolean
  /** The video stays off the profile's grid. Only where the platform has `reelsOnly`. */
  reelsOnly?: boolean
  /** It is a story on Instagram too. Only where the platform has `igStory`. */
  igStory?: boolean
  /** People are asked to answer the text in the comments. Only where the platform has `commentPrompt`. */
  commentPrompt?: boolean
  /** Who can see it, when not everyone. Only where the platform has `visibility`. */
  visibility?: Visibility
  /** The name of the playlist it goes on. Only where the platform has `playlist`. */
  playlist?: string
  /** The name of the board it is pinned to. Only where the platform has `board`. */
  board?: string
  /** The name of the category it is filed under. Only where the platform has `category`. */
  category?: string
  /** The name of the newsletter it is also emailed as. Only where the platform has `newsletter`. */
  newsletter?: string
  /** Where the same article was first. Only where the platform has `original`. */
  original?: string
  /** What the article is about, in a line or two. Only where the platform has `summary`. */
  summary?: string
  /** What its button says. Only where the platform has `button`. */
  button?: Button
  /** The event or offer it is about. Only where the platform has `event`. */
  event?: PostEvent
  /** The song that plays with its video. Only where the platform has `music`. */
  music?: Music
  /** The song on it on TikTok. Only where the platform has `sound`. */
  sound?: Music
  /** Who can reply, when not everyone. Only on the first part, where the platform has `replyFrom`. */
  replyFrom?: ReplyFrom
  /** The topic it is listed under. Only on the first part, where the platform has `topic`. */
  topic?: string
  /** The colour the words stand on. Only on the first part, where the platform has `background`. */
  background?: Background
  /** Shown in place of this part until it is opened. Only where the platform has `warning`. */
  warning?: string
  /** Companies its words name. Only on the first part, where the platform has `companies`. */
  companies?: Company[]
  /** Its files are not for everyone. Only on a part with files, where the platform has `sensitive`. */
  sensitive?: Sensitive
  /** Arrives without a sound. Only where the platform has `silent`. */
  silent?: boolean
  /** Its links show no preview. Only where the platform has `noCard`. */
  noCard?: boolean
  /** Its text goes above its files. Only where the platform has `textAbove`. */
  textAbove?: boolean
  /** Waits in the platform's app for the person to finish. Only where the platform has `finish`. */
  finish?: boolean
  /** Its @everyone and @here notify people. Only where the platform has `ping`. */
  ping?: boolean
  /** The remote id of the post its first link leads to, when Wingpost sent that one. Only on the first part. */
  quotes?: string
  /**
   * Goes out with a poll. Only where the platform has `poll`. Where the question
   * is shown on its own, `rest` is the text without it.
   */
  poll?: Poll & { question: string; rest: string }
}

/** The post's remote id and link; each item's id is reported through `progress.created`. */
export type PublishResult = { id: string; url?: string }

/**
 * Where a publish stands, so a retry never sends a part twice. Items are the post's parts in
 * order, then the first comment. `done` holds the remote ids of items already live.
 */
export type Progress = {
  done: string[]
  /** A stable key for item `i` of this post on this channel (for platforms that can create by key). */
  key(i: number): string
  /** What `early` made of it before it was due. */
  early?: string
  /** Call right before the request that creates item `i`. */
  sending(i: number): void
  /** Call as soon as item `i` is live. `note`: what the platform left out of it, said for people. */
  created(i: number, id: string, note?: string): void
}

/** `alone`: part `i` does not go with the first one (each photo of a story is its own). */
export type RemoveItem = { id: string; i: number; first: string; at: Date; alone: boolean }

/** A file someone put in a reply. */
export type ReplyFile = {
  kind: 'photo' | 'video' | 'gif'
  /** A small picture of it, unless the platform gives none or marks it as sensitive. */
  picture?: string
  alt?: string
  /** The id in the library of one sent from here. */
  media?: string
}

export type RemoteReply = TheirReply | OwnReply

/** An answer of yours, given here or in the platform's own app. */
export type OwnReply = {
  mine: true
  remoteId: string
  /** Remote id of the message it answers. */
  postRemoteId: string
  text: string
  createdAt: Date
  url?: string
  files?: ReplyFile[]
}

/**
 * What a comment of yours answers, where every answer sits under the first comment (Instagram,
 * Facebook): the last thing said there by whoever it names first, else that first comment.
 */
export function answersTo(
  { text, at }: { text: string; at: Date },
  first: string,
  others: { id: string; name: string; at: Date }[],
) {
  const named = others.filter(
    (x) => x.at <= at && text.startsWith(x.name) && !/^[\w.]/.test(text.slice(x.name.length)),
  )
  return named.toSorted((a, b) => +a.at - +b.at).at(-1)?.id ?? first
}

/** A word you watch for, as the hashtag it is: "Rye & Salt" is #RyeSalt. */
export const tagOf = (word: string) => word.replace(/[^\p{L}\p{M}\p{N}_]/gu, '')

export type TheirReply = {
  mine?: undefined
  remoteId: string
  /** Groups messages into one inbox conversation. */
  threadKey: string
  /** Remote id of what this answers, when known: our post, or a message already in the inbox. */
  postRemoteId?: string
  authorName: string
  authorHandle?: string
  text: string
  createdAt: Date
  /**
   * Whatever the platform needs to reply to this message (uri/cid, comment id...). None where only
   * its own app can answer: someone's post that tags you, or any comment (dev.to, Blogger).
   */
  replyRef?: string
  /** Where it is on the platform. */
  url?: string
  files?: ReplyFile[]
  /** The word you watch for that it was found by. */
  foundBy?: string
  invite?: 'open'
  /** Nobody else sees it until you show it (YouTube holds it for review). */
  hidden?: boolean
  /** Its words, or who wrote it, are kept from the person there (muted words, spam): it comes in as done. */
  unwanted?: boolean
}

/** Someone wants you as a collaborator on their post: with your yes, it is on your profile too. */
export type Invite = { id: string; by?: string | null; text?: string | null; file?: string | null }

/** Someone invited to share a post of yours, and whether they said yes. */
export type Joined = { name: string; yes: boolean }

export type Metrics = {
  impressions?: number
  likes: number
  reposts: number
  replies: number
  /** People who kept it to look at again: a save on Instagram, a bookmark on X and Bluesky. */
  saves?: number
  clicks?: number
  /** A video: how long people watch it on average. */
  watchedSeconds?: number
  /** A video: how many of 100 people skip it in its first 3 seconds. */
  skippedPercent?: number
}

/** What files a channel takes. Sizes are per file, in bytes. */
export type Media = {
  /** The most files in one post: images, or photos and videos together when `mixed`. */
  maxImages: number
  /** One post may mix photos and videos (a carousel); else a video goes on its own. */
  mixed?: boolean
  /**
   * The only image and video types it takes; any type the library takes when not set. Another
   * photo type goes as a JPEG copy where one can be sent (`jpeg`, or not `byUrl`).
   */
  imageTypes?: string[]
  videoTypes?: string[]
  maxImageBytes?: number
  /** The longest side a photo may have, in pixels; a larger one goes as a smaller JPEG copy. */
  maxSide?: number
  /** The smallest a photo may be, in pixels: its width and height (Google: 400 x 300). */
  minPhoto?: [number, number]
  /** The most pixels a photo may have; a larger one goes as a smaller JPEG copy (Mastodon: 7680 x 4320). */
  maxPixels?: number
  /** The most pixels a GIF may have (Mastodon: 1280 x 720). */
  maxGifPixels?: number
  /** The most pixels a video may have (Mastodon: 3840 x 2160). */
  maxVideoPixels?: number
  /** Animated GIFs may be larger than other images (X: 15 MB); maxImageBytes when not set. */
  maxGifBytes?: number
  /** Takes an animated GIF, but shows it still (Facebook). */
  stillGifs?: true
  /** An animated GIF goes on its own, with no other files (Telegram). */
  gifAlone?: boolean
  maxVideoBytes?: number
  /** All the files in one post together (a Discord message: 25 MiB). */
  maxTotalBytes?: number
  /** The longest alt text a file may have, in characters; the rest is cut. */
  maxAlt?: number
  /** False when a video's alt text is not sent at all (Instagram), so its length does not matter. */
  videoAlt?: false
  /** The longest video, in seconds. */
  maxVideoSeconds?: number
  /** How an account comes to take longer videos, said with one that is too long. */
  longVideos?: string
  /** Why this account may send no video for now, said after its name (a Bluesky email not confirmed). */
  noVideo?: string
  /** Takes no video in HEVC, as iPhones and Macs film (X). */
  noHevc?: true
  /** Shows a picture of each video until it plays, and takes none without (LINE). */
  needsCover?: true
  /** The shortest video, in seconds (Instagram: 3). */
  minVideoSeconds?: number
  /** The longest video in a post with other files (an Instagram carousel: 60 s). */
  maxMixedVideoSeconds?: number
  /** The most text that can go with the files in one message (Telegram); more goes on its own. */
  caption?: number
  /**
   * Takes files by link (Threads), so a photo over maxImageBytes cannot be made smaller first, unless
   * `jpeg`. 'photos': a video can also be sent itself (Instagram). 'lasting': it shows them from
   * here, for as long as the post is there (dev.to, Blogger, LINE, Viber).
   */
  byUrl?: boolean | 'photos' | 'lasting'
  /** Shows a photo's file as sent, EXIF (such as its camera) and all (Bluesky). */
  keepsExif?: boolean
  /** Photos go as JPEG copies, so any size works (Threads, Instagram). */
  jpeg?: boolean
  /** A post needs a photo or video (Instagram). */
  needed?: boolean
  /** The narrowest and widest a photo may be, as width:height (Instagram: '3:4' to '1.91:1'). */
  aspect?: [string, string]
}

/** So many followers were online in the hour from `at` on. */
export type Online = { at: Date; count: number }

/** Who the followers are: how many are of each country (its code), city, age ("25-34") and gender (F, M or U). */
export const TRAITS = ['country', 'city', 'age', 'gender'] as const
export type Audience = Record<(typeof TRAITS)[number], [string, number][]>

/** How people found a business, and what they did then: how often in 30 days, and in the 30 before. */
export type Found = {
  /** The last of those days. */
  until: string
  counts: Record<
    'seen' | 'directions' | 'calls' | 'website' | 'bookings' | 'orders' | 'menu',
    [now: number, before: number]
  >
  /** What they searched for in the last months. `under`: fewer than that. */
  searches: { words: string; count: number; under: boolean }[]
}

/** The connected account. `limit` and the file sizes are set when its server allows other than the platform's defaults. */
export type Account = {
  id: string
  name: string
  handle?: string
  /** Its profile picture, shown in previews: a public link, or the file itself when its link is secret. */
  picture?: string | Blob
  limit?: number
  /** The server's limits could not be read this time: the saved ones stay. */
  keepLimits?: boolean
  /** The profile could not be read: the name is a stand-in. */
  partial?: boolean
  media?: Partial<Media>
  /**
   * Why fewer people see its posts, and what to do: the platform's moderators restricted it, or its
   * owner hid it. Null: nothing does. Left out: not known, so what was said before stays.
   */
  held?: string | null
}

/** A Facebook Page with an address. */
export type Place = { id: string; name: string }

/** Stored state for a connection. `keys` are what the user pasted, `token` is what OAuth or login returned. */
export type PlatformCtx = {
  /** The platform's name, where one module serves several (Mastodon, Pixelfed). */
  name: string
  keys: Record<string, string>
  token?: any
  /** Permission ids to ask for: the required ones plus the optional ones whose feature is on. */
  scopes: string[]
  /** The place to put on posts: the Facebook Page of the shop. Taken away here once Meta refused it. */
  place?: string
  saveToken(token: any): void
  fetch: typeof fetch
  /** Opens a WebSocket (Nostr's relays). */
  socket(url: string): WebSocket
  /** Downloads a link from post text (link cards): public addresses only, at most `maxBytes`. */
  fetchPublic(url: string, maxBytes: number, cut?: boolean): Promise<PublicFile>
  log: (msg: string, extra?: unknown) => void
  /** Waits for the platform to work on something. Publishing lets other posts go on meanwhile. */
  wait(ms: number): Promise<void>
  /** An address of this server that answers anyone, when it has one on https (Viber wants it). */
  address?: string
  /** The platform's own notes on this channel, kept between checks (Instagram: comments per post). */
  memo: { get<T>(): T | undefined; set(v: unknown): void }
}

/** Countries by their names, or how many they are. */
export const countries = (names: string[]) =>
  names.length > 5 ? `${names.length} countries` : andList(names)

/** Something missing or mistyped in the channel's setup. Nothing was sent, and trying again won't help. */
export class SetupError extends Error {}

/**
 * Marks a failure in a step that posts nothing (a Threads draft made before it is published): even
 * a lost answer there means nothing went out, so sending again is safe.
 */
export function sentNothing(e: unknown): unknown {
  if (e instanceof Error) Object.assign(e, { sentNothing: true })
  return e
}

/** Marks an error that came after the platform took the post: whether it is out is not known. */
export function unclear(e: unknown): unknown {
  return Object.assign(e instanceof Error ? e : new Error(String(e)), { unclear: true })
}

/** The platform turned the stored login down: the user must reconnect. */
export class AuthExpiredError extends SetupError {}

/** The account is on another server of the platform's than the one it is looked for on. */
export class OtherServerError extends AuthExpiredError {
  constructor(
    account: string,
    readonly server: string,
  ) {
    super(`${account} is on another server: ${server}. Enter that as the server.`)
  }
}

/**
 * A read stopped partway (a later page of replies, a rate limit on post numbers): what was read
 * before it is kept, as it was paid for, and the rest is read next time.
 */
export class PartlyRead<T = RemoteReply[]> extends Error {
  constructor(
    public read: T,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
  }
}

/** A part already out was deleted on the platform, so the rest has nothing to go under. */
export class PartGoneError extends SetupError {}

/**
 * What a post says where a content warning covers it: the warning's words, then the text, and where
 * that is (in UTF-16 units, as JavaScript counts).
 */
export function behind(text: string, warning?: string) {
  if (!warning || !text.trim()) return { text: warning ?? text }
  const before = `${warning}\n\n`
  return { text: before + text, covers: { offset: before.length, length: text.length } }
}

/** Item `i` of a post, sent with `progress.key(i)` some time after `since`. */
export type LostItem = {
  i: number
  key: string
  text: string
  /** It has photos or a video. */
  files: boolean
  /** The whole post, as `publish` gets it (its files as they are kept). */
  parts: PublishPart[]
  story?: boolean
  since: Date
  /** What went out before it. */
  done: string[]
  /** When it is not there, all that follows is sending it again just as it was, with the same key. */
  again: boolean
}

/**
 * What a list of the account's posts since then says of a lost item: the id of the one it is, null
 * when there is none at all, undefined when another one may be it, its words changed there.
 */
export function among(list: any[], done: string[], isIt: (x: any) => boolean) {
  const others = list.filter((x) => !done.includes(x.id))
  return others.length ? (others.find(isIt)?.id as string | undefined) : null
}

/** A post on a profile, made here or not. */
export type OnProfile = {
  id: string
  at: Date
  url?: string
  video: boolean
  several: boolean
  /** Where its picture is, unless `profilePicture` finds it. */
  picture?: string
}

/** A post on the account, whoever or whatever made it. Not an answer, nor someone else's post shared. */
export type OnAccount = {
  id: string
  /** Left out where nobody but its author can open it. */
  url?: string
  at: Date
  text: string
  /** The same with **bold**, _italic_ and [links](https://...), where it has any. */
  marked?: string
  /** The same with its quotes and code marked too, which stay where nothing shows them. */
  quoted?: string
  /** Names its words have only the start of: "ann" for ann@server.example. */
  names?: Record<string, string>
  /** A link shown as a card under it, which its words may not have. */
  link?: string
  files?: 'photo' | 'photos' | 'video'
  /** Its content warning. */
  warning?: string
  /** What its files show that is not for everyone. */
  sensitive?: Sensitive
  /** A part of it that is not told here, as the start of a sentence: "Its GIF". */
  untold?: string
  /** Only for followers. */
  closed?: boolean
  poll?: Poll
  /** The post it answers. One of your own: it is the next post of a thread. */
  after?: string
  /** Its files, where they can only be had along with it (`newPosts`). */
  has?: FileThere[]
}

/** A file of a post on the account. No `url`, nor `get`: the platform does not give it out. */
export type FileThere = {
  url?: string
  alt?: string
  /** Gets it where its address is a secret. */
  get?: () => Promise<Response>
}

export interface Platform {
  id: string
  name: string
  /** Its name where a person picks a platform to add, when another one has the same `name`. */
  addAs?: string
  short: string
  /** Another platform whose posts look the same, for previews (Instagram through Facebook). */
  look?: string
  /** Characters per post, counted as `countFor` in count.ts says. */
  limit: number
  /** A post of words only may be this long: see `longWords` in count.ts. */
  longText?: number
  /** A post of photos may have this many characters. */
  photoText?: number
  /** UTF-8 bytes one post may hold, besides `limit` (Bluesky: 3000). */
  maxBytes?: number
  /** Different links one post may hold (Threads: 5). */
  maxLinks?: number
  /** Hashtags one post may hold (Instagram: 30). */
  maxHashtags?: number
  /** Different stocks ("$AAPL") one post may hold (X: 1). */
  maxCashtags?: number
  /** What a post with a link costs, where that is much more than one without (X). */
  linkCost?: string
  /** What it costs to look for likes until a comment may go under a post (X). */
  likesCost?: string
  /** @mentions one post may hold (Instagram: 20). */
  maxMentions?: number
  /** Each file is a message of its own, and the text goes with the first (Zalo, Viber). */
  fileByFile?: boolean
  /** Nothing is sent: at its time the person is told, and posts it there. */
  byHand?: boolean
  /** The person names each of these: it goes by that name alone. */
  named?: boolean
  about: string
  hint: string
  /** What its sign-in page may say instead of asking to sign in, and what to do then. It sends nobody back. */
  stuck?: string
  /**
   * Someone else signs in with the person's own app, through a link: what the person does before
   * sending it, and what the other one should know when there. Without `oauth` they paste the keys
   * themselves, made at `link`.
   */
  guest?: {
    you?: string
    they: string
    link?: { href: string; label: string }
    /** Why these keys are not taken from them (their main password, say). */
    wrong?: (keys: Record<string, string>) => string | undefined
  }
  fields: KeyField[]
  /**
   * Its app keys are shared with every platform of the same `appOf` (one Zernio API key serves
   * X, LinkedIn...), which names them in the app picker.
   */
  appOf?: string
  /** What to do to add another account, when the one found is another channel's already. */
  addAnother?: string
  /** What to allow when creating the app or password, and what to leave off. */
  permissions: Permission[]
  /** Step-by-step: creating the app or password and getting the keys. Empty: there is nothing to make. */
  guide(env: GuideEnv): GuideStep[]
  /** Permission ids the platform says were granted, when it can tell. */
  granted?(ctx: PlatformCtx): string[] | undefined
  /** OAuth platforms show a callback URL and a "Connect" step. */
  oauth: boolean
  /** Signing in again ends the sign-in before it, for the same account and app, as on X. */
  oneSignIn?: boolean
  /** Takes only an https callback URL: Meta `always`, LinkedIn and Google `but on localhost`. */
  httpsCallback?: 'always' | 'but on localhost'
  /** Refuses `localhost` in a callback URL, though it takes 127.0.0.1, as X does. */
  noLocalhost?: boolean
  /**
   * How a thread goes out: as replies to the post (X), as comments under it (Facebook), as the
   * next messages (Discord), or `false`: joined into one post.
   */
  threads: 'replies' | 'comments' | 'messages' | false
  /** Characters per comment or reply, when lower than `limit`. */
  commentLimit?: number
  firstComment: boolean
  /** The first comment is sent along with the post: once that is out, only `comment` can send one. */
  commentsWithPost?: boolean
  media: Media
  /** What the photos and videos of a story may be, where stories can be posted (instead of `media`). */
  story?: Media
  /** What the photos of a carousel may be, where it is not how several photos show anyway. */
  carousel?: Media
  /** What a poll may hold, where one can be posted. */
  poll?: {
    options: number
    /** Characters per answer. */
    option: number
    /** Characters of the question, where it is shown on its own instead of in the text. */
    question?: number
    /** Characters of the text beside the question, when fewer than `limit`. */
    rest?: number
    /** The platform decides when it ends. */
    ownEnd?: boolean
    /** It goes under photos or a video (Instagram); elsewhere it takes none. */
    files?: boolean
    /** No thread or first comment follows a poll, and its text has at most this many characters. */
    alone?: number
  }
  /** Shows the cover picked for a video, alone in its post. */
  covers?: boolean
  /** Shows the subtitles of a video: in any language, or in English only. */
  subtitles?: 'any' | 'English'
  /** Has a label for photos and videos made with AI: on every post, on all but photo stories, on videos, or for words too. */
  ai?: 'all' | 'no photo stories' | 'videos' | 'words'
  /** Has a "paid partnership" label for posts someone pays for (not on stories). */
  paid?: boolean
  /** The label can name the brands. */
  brands?: boolean
  /** Other accounts can be invited to share a post. */
  collaborators?: boolean
  /** People can be tagged on photos, videos and stories. */
  tags?: boolean
  /** A video can go out as a trial reel: only to people who do not follow the account, at first. */
  trial?: boolean
  /** A story can show the text of the post. */
  storyText?: boolean
  /** A video can be under Reels only, and not on the profile's grid. */
  reelsOnly?: boolean
  /** A post can be a story on Instagram too, without that account here. */
  igStory?: boolean
  /** A post can ask people to answer its text in the comments. */
  commentPrompt?: boolean
  /** A post can be for fewer people than everyone: whom each choice it has means here. */
  visibility?: Partial<Record<Visibility, string>>
  /** Its private posts take no comments. */
  noPrivateComments?: boolean
  /** A video can go on one of these playlists of the channel: their names. */
  playlist?(ctx: PlatformCtx): Promise<string[]>
  /** A post is pinned to one of these boards of the account: their names. Else it goes to its usual one. */
  board?(ctx: PlatformCtx): Promise<string[]>
  /** A post is filed under one of these categories: their names. Else it goes under the usual one. */
  category?(ctx: PlatformCtx): Promise<string[]>
  /** A post can also be emailed as one of these newsletters: their names. */
  newsletter?(ctx: PlatformCtx): Promise<string[]>
  /** An article can say where it was first, for search engines. */
  original?: boolean
  /** An article can say what it is about, for lists and search engines. */
  summary?: boolean
  /** The first link of a post is a button, which can say something else than "Learn more". */
  button?: boolean
  /** A post can be an event or an offer, with a title and dates. */
  event?: boolean
  /** Songs that can go on a video alone in its post: found by words (with none, what is trending), and a link to hear one. */
  music?: Songs
  /** The same for TikTok, whose songs also go on photos. */
  sound?: Songs
  /** Who can reply to a post (and its thread) can be limited: to these. */
  replyFrom?: readonly ReplyFrom[]
  /** A post can be listed under a topic. */
  topic?: boolean
  /** A short post with no files can stand on a colour. */
  background?: boolean
  /**
   * A post can hide behind a content warning, whose words count toward the limit. 'own': it has a
   * place for one. 'covers': the words come first, and the text and files are covered until tapped.
   */
  warning?: 'own' | 'covers'
  /** Tags companies in a post, by the number of their page or by any address of it. */
  companies?: 'number' | 'any'
  /** Photos and videos can be covered until someone opens them, or marked with what they show. */
  sensitive?: boolean
  /** Characters a content warning may have, where that is few. */
  maxWarning?: number
  /** A post can arrive without a sound on its readers' phones, or without telling them (YouTube). */
  silent?: boolean
  /** A post can go out without the preview of what its first link leads to. */
  noCard?: boolean
  /** Puts the text below the files, or above them when the person wants that. */
  textAbove?: boolean
  /** Takes a post the person finishes and posts in its app: `publish` then gives '' as the id. */
  finish?: boolean
  /** A link in the words cannot be pressed there: posts get theirs on the links page. */
  bioLink?: boolean
  /** @everyone and @here in a post can notify the people of a server. */
  ping?: boolean

  /**
   * A post can go out as an article: this platform with the rules those have. The first comment
   * under one is still as on the platform itself.
   */
  asArticle?: Platform

  /** Checks the keys (and token) and returns the account. */
  test(ctx: PlatformCtx): Promise<Account>
  /**
   * Where to send the person to sign in. The callback brings `state` back, and gets what was
   * asked to `keep` for this sign-in.
   */
  authorize?(
    ctx: PlatformCtx,
    redirectUri: string,
    state: string,
  ): Promise<string | { url: string; keep: unknown }>
  /** Finishes OAuth; must call ctx.saveToken. */
  callback?(
    ctx: PlatformCtx,
    params: URLSearchParams,
    redirectUri: string,
    keep?: unknown,
  ): Promise<Account>

  /**
   * Sends the parts in order: the post, its thread posts (when `threads`), then the first comment
   * (when `firstComment`). Skips the ones in `progress.done`.
   */
  publish(ctx: PlatformCtx, parts: PublishPart[], progress: Progress): Promise<PublishResult>
  /**
   * Puts a comment under the post `id` that is out, where `publish` sends one only along with the
   * post (`commentsWithPost`), and gives its id. The same `key`: the same comment, tried again.
   */
  comment?(ctx: PlatformCtx, on: { id: string; text: string; key: string }): Promise<string>
  /**
   * Takes down item `i` of a published post: its remote id `id`, the post's `first` (item 0),
   * and when it went out (`at`). Called last item first. Must treat an item already gone as
   * done. 'replaced': the platform would not delete it, so its words and files were replaced
   * instead (Telegram after 48 hours). A platform whose comments go with the post may skip them.
   */
  remove?(ctx: PlatformCtx, item: RemoveItem): Promise<void | 'replaced'>
  /** Why posts cannot be taken down here, when `remove` is not set. */
  noRemove?: string
  /** Sends the video of a post that is not due yet, for nobody to see until then. */
  early?: {
    /** Its id there, which `publish` gets back as `progress.early`. */
    send(ctx: PlatformCtx, part: PublishPart): Promise<string>
    /** Deletes one again, unless people can see it by now. Left out where one not used is dropped there by itself, after a day. */
    drop?(ctx: PlatformCtx, id: string): Promise<unknown>
    /** Once it had time to be looked at: why it will not do, as `takenBack` says it. */
    refused?(ctx: PlatformCtx, id: string): Promise<string | null | undefined>
    /** What of the post is sent then: one that changes goes again. Left out: all of it. */
    holds?(part: PublishPart): unknown
  }
  /**
   * Changes the words of a post that is out (its first part); its files stay. `ids` are the remote
   * ids of its items. An ApiError 404 says that it is gone. Gives `movedTo` where it has a new
   * address after that, which is also its id.
   */
  edit?(
    ctx: PlatformCtx,
    post: { ids: string[]; text: string } & Pick<
      PublishPart,
      'warning' | 'noCard' | 'textAbove' | 'button' | 'companies'
    >,
  ): Promise<unknown>
  /** Where a change is taken only for a while after the post went out: how long, and its rules. */
  editLimit?: { minutes: number; rules: string }
  /**
   * Looks up an item whose answer was lost: its id, null when it is not there, undefined when it
   * cannot tell.
   */
  find?(ctx: PlatformCtx, item: LostItem): Promise<string | null | undefined>
  /** An item sent again with its key goes out once, for a while from the first try on: `since` is that one's time. */
  keyed?: true
  /** `find` looks in a list that may miss a new post: not there may mean not yet. */
  findLags?: boolean
  fetchReplies?(ctx: PlatformCtx, since: Date): Promise<RemoteReply[]>
  /**
   * Posts of others with this word since then, newest first (up to 40): someone speaks of you
   * without naming your account. Not where a read costs money (X).
   */
  watch?(ctx: PlatformCtx, word: string, since: Date): Promise<TheirReply[]>
  /** The invites that wait for an answer (`all`: not only the first of them), and a way to give it. */
  invites?: {
    open(ctx: PlatformCtx): Promise<{ list: Invite[]; all: boolean }>
    answer(ctx: PlatformCtx, id: string, yes: boolean): Promise<unknown>
  }
  /** How often to look for replies by default, in minutes (5 if not set). */
  inboxEvery?: number
  /** Shown beside that setting, e.g. what each check costs. */
  inboxNote?: string
  /**
   * Set where reading the account costs money (X), so it is not read again every day: tells an
   * account with the usual limit how to get a longer one.
   */
  longer?: string
  /** Each check costs money (X): wait longer between checks while no replies come in. */
  inboxBackoff?: boolean
  /** `photo`: what `replyPhoto` gave for the photo that goes with it; there may be no words then. */
  reply?(ctx: PlatformCtx, replyRef: string, text: string, photo?: any): Promise<{ id: string }>
  /** Readies a photo for a reply, where a reply can have one. Nothing is out yet. */
  replyPhoto?(ctx: PlatformCtx, photo: MediaFile): Promise<unknown>
  /**
   * Likes someone's message, or takes the like back (`on` false). What the platform calls the like
   * (Bluesky: its address) comes back as `liked`, to take it back.
   */
  like?(
    ctx: PlatformCtx,
    m: { id: string; ref: string; liked: string | null },
    on: boolean,
  ): Promise<string | void>
  /** Deletes a reply sent with `reply`, where `remove` does not do it. */
  removeReply?(ctx: PlatformCtx, id: string): Promise<unknown>
  /** Hides someone's comment on your post from other people, or shows it again (`on` false). */
  hide?(ctx: PlatformCtx, m: { id: string; ref: string }, on: boolean): Promise<unknown>
  /** Reposts a post of the account's own, so more of its followers see it. */
  repost?(ctx: PlatformCtx, id: string, to?: Visibility | null): Promise<unknown>
  /**
   * A repost there is a post of its own, whose id `repost` answers with: asked twice it is out
   * twice, and it stays when the post is deleted.
   */
  repostIsPost?: true
  /** Pins a post of the account's own to the top of its channel or profile. Pinned already is fine. */
  pin?(ctx: PlatformCtx, id: string): Promise<unknown>
  /** Who a reply must name to reach them (Mastodon: @name@server; Instagram: who replied under someone else's comment); `withMention` adds it. */
  replyMention?(replyRef: string): string | undefined
  /** A content warning a reply carries over (Mastodon); it counts against the limit too. */
  replyWarning?(replyRef: string): string | undefined
  /** Whether a reply is seen only by who it names, as what it answers was (Mastodon). */
  replyPrivate?(replyRef: string): boolean
  /**
   * Reads the votes in the poll of a post, where the platform tells them. Null: the post is gone.
   * `made` is the id its first part was reported with (Zernio's own, where `remoteId` is the network's).
   */
  votes?(ctx: PlatformCtx, remoteId: string, made: string): Promise<Votes | null>
  /** Who was invited to share a post that is out. */
  joined?(ctx: PlatformCtx, remoteId: string): Promise<Joined[]>
  /**
   * Where the platform names a post only some minutes after it took it (TikTok): its id and link by
   * now. A string: why it may not show there. Undefined: not known yet. `made`: as `votes` has it.
   */
  lateLink?(
    ctx: PlatformCtx,
    made: string,
  ): Promise<{ id: string; url: string } | string | undefined>
  /**
   * Whether everyone can see a post it took a while ago (YouTube works on a video first, a song in
   * one can close it to some countries), or whether its email went out (Ghost): why not, or null. Undefined: not known yet.
   * `shown`: others should see it by now.
   */
  takenBack?(
    ctx: PlatformCtx,
    remoteId: string,
    shown?: boolean,
  ): Promise<string | null | undefined>
  /** `videos`: those of the posts that are a video. */
  metrics?(
    ctx: PlatformCtx,
    remoteIds: string[],
    videos: Set<string>,
  ): Promise<Record<string, Metrics>>
  /** How many of 100 viewers still watch a video after so much of it (0 to 1), in order. */
  stayed?(ctx: PlatformCtx, remoteId: string): Promise<[part: number, percent: number][]>
  /** False once the platform would not tell this app its numbers: the channel then has none. */
  tellsNumbers?(ctx: PlatformCtx): boolean
  /** The numbers of a story's files, which are gone with it after a day. Leave out one that is gone. */
  storyMetrics?(ctx: PlatformCtx, remoteIds: string[]): Promise<Record<string, Metrics>>
  /** People whose @name or name starts with these words, the likeliest first. */
  people?(ctx: PlatformCtx, words: string): Promise<{ handle: string; name: string }[]>
  /** The newest posts on the account's profile, where people look at it as a grid (Instagram). */
  profile?(ctx: PlatformCtx): Promise<OnProfile[]>
  /** The newest 100 or so posts on the account, made here or not. Paid reads start at `since`. */
  posts?(ctx: PlatformCtx, since: Date | undefined): Promise<OnAccount[]>
  /** What reading those costs, where reads are paid (X). */
  postsCost?: string
  /** The files of one of those, so that it can be posted on other channels too. */
  filesOn?(ctx: PlatformCtx, id: string): Promise<FileThere[]>
  /** The posts made there in the last day, where older ones cannot be read (Telegram). */
  newPosts?(ctx: PlatformCtx): Promise<OnAccount[]>
  /** Where the picture of a post on `profile` is now, when that does not say. */
  profilePicture?(ctx: PlatformCtx, id: string): Promise<string | undefined>
  /** The Facebook Page that says where the account's shop is, to put on its posts; null without an address. */
  placeOf?(ctx: PlatformCtx): Promise<Place | null>
  /** How many people follow the account now, or nothing when the platform does not say. */
  followers?(ctx: PlatformCtx): Promise<number | undefined>
  /** How many of them were online at which hours of the last weeks. None: too few followers to say. */
  online?(ctx: PlatformCtx): Promise<Online[]>
  /** Who they are. Empty: too few to say. None: a permission for it is missing. */
  audience?(ctx: PlatformCtx): Promise<Audience | undefined>
  /** `audience` is of everyone who watches, not only of followers. */
  viewers?: boolean
  /** How people find the business. */
  found?(ctx: PlatformCtx): Promise<Found>
  /** False when the platform does not count impressions, so Analytics says so. */
  impressions?: boolean
  /** When it counts none though it can, said in Analytics while they are all 0. */
  noViews?: string
  /**
   * An account as everyone sees it, yours or someone else's, to compare them. Throws an ApiError 404
   * when there is none by that name. Not where a read costs money (X).
   */
  compare?(ctx: PlatformCtx, handle: string): Promise<AnAccount>
  /** Accounts this login can post as (a Facebook user's Pages), when there is a choice. */
  choices?(ctx: PlatformCtx): { id: string; name: string }[]
  /** Switches to one of `choices`; must call ctx.saveToken. */
  choose?(ctx: PlatformCtx, id: string): Promise<Account>
  /** Accounts on other platforms the same keys reach (Zernio). Those must have `choose`. */
  also?(ctx: PlatformCtx): { platform: string; id: string; name: string }[]
  /**
   * Called once a day: renews a sign-in that runs out when unused (Threads), or throws
   * AuthExpiredError once it has run out, before a scheduled post fails.
   */
  renew?(ctx: PlatformCtx): Promise<unknown>
  /** When a sign-in that cannot be renewed runs out (LinkedIn, Instagram through Facebook), so the owner can reconnect before. */
  signInEnds?(ctx: PlatformCtx): Date | undefined
}

/** What the posts of a network are like that Wingpost reaches only through a service (TikTok). */
export type Rules = Pick<
  Platform,
  'id' | 'name' | 'short' | 'limit' | 'threads' | 'firstComment' | 'media'
> &
  Partial<Platform>

/** What anyone can see of an account, and its newest posts (30 or so). */
export type AnAccount = {
  id: string
  name: string
  handle: string
  url: string
  followers?: number
  /** `views` where everyone sees them. */
  posts: { at: Date; url: string; text: string; engagements: number; views?: number }[]
  /** How far back it was read, when there may be older ones. */
  back?: Date
}

/** A platform API answered with an error. `retryable` and `retryAfterMs` say if and when to try again. */
export class ApiError extends Error {
  retryable?: boolean
  retryAfterMs?: number
  /** A limit of this one thing (Buffer: 100 answers a day): what is only read there goes on. */
  onlyThis?: boolean
  constructor(
    message: string,
    public status: number,
  ) {
    super(message)
  }
}

/**
 * The status of an error for a post that is there already. What a platform refuses for its link is
 * sent again without: never this one, as it could then go out twice.
 */
export const TWICE = 409

/**
 * What to tell the person of a platform call that failed. One whose answer lacked what it should
 * have (the platform changed its API, say) fails in code: that goes in the log.
 */
export function said(e: unknown, log: PlatformCtx['log']): string {
  if (!isFault(e)) return errMsg(e)
  log('an answer that could not be read', e)
  return `The answer could not be read. If this goes on, look for a newer ${BRAND.name}.`
}

/** An error answer's JSON, read without using up the body, or {}. */
export const peekJson = (res: Response): Promise<any> =>
  res
    .clone()
    .json()
    .catch(() => ({}))

/** The token traded for a sign-in's code. `keys`: which of the app's keys to copy again, and where. */
export async function tokenOrThrow(res: Response, name: string, keys: string) {
  const what = `${name} sign-in`
  // "Error validating client secret", "Invalid platform app", "invalid_client".
  if (!res.ok && /client|platform app/i.test(JSON.stringify(await peekJson(res))))
    throw new AuthExpiredError(`${what} failed: ${name} refused the ${keys}`)
  return jsonOrThrow(res, what)
}

/** An answer within 5 seconds, or none: what is checked before a sign-in never holds it up. */
const soon = (asked: Promise<Response>) =>
  Promise.race([
    asked.then(async (r) => ({
      status: r.status,
      to: r.headers.get('location') ?? '',
      text: await r.text(),
    })),
    Bun.sleep(5000),
  ]).catch(() => undefined)

/**
 * Asked before the person is sent to the platform's sign-in page: with keys of no app there, that
 * page only says that something went wrong. `asked` is a call that needs the app's keys alone. Any
 * answer but a clear no is fine: the sign-in tells the rest.
 */
export async function refuseWrongApp(asked: Promise<Response>, name: string, keys: string) {
  const a = await soon(asked)
  // "Invalid Client ID", "Invalid client_id: 123", "Error validating client secret.", "invalid_client".
  if (a && [400, 401].includes(a.status) && /client[ _](id|secret)|invalid_client/i.test(a.text))
    throw new SetupError(`${name} refused the ${keys}`)
}

/**
 * Opens the sign-in page before the person does, where it says without a sign-in what is wrong with
 * the app: its words, in English, and where it leads.
 */
export const lookAtSignIn = (ctx: PlatformCtx, page: string) =>
  soon(ctx.fetch(page, { redirect: 'manual', headers: { 'accept-language': 'en' } }))

/** How a file that a JPEG copy would blacken is refused, after its name: the composer looks for it. */
export const SEE_THROUGH = 'has see-through parts'

/** The longest side of a smaller copy of a video, in pixels (web/video.ts makes it). */
export const COPY_SIDE = 1920

/** The files one post takes: the first `maxImages` (photos and videos when `mixed`), else a video on its own. */
export function pickMedia<T extends { kind: string }>(
  media: T[],
  { maxImages, mixed }: Pick<Media, 'maxImages' | 'mixed'>,
): T[] {
  const videos = media.filter((m) => m.kind === 'video')
  return videos.length && !mixed ? videos.slice(0, 1) : media.slice(0, maxImages)
}

/**
 * The files of a post, each kept off (`skip`) the channels that have no room for it. `perPart`: each
 * post of a thread has files of its own there.
 */
export function leaveOut<T extends { kind: string; part?: number; skip?: string[] }>(
  files: T[],
  channels: { id: string; media: Pick<Media, 'maxImages' | 'mixed'>; perPart: boolean }[],
): T[] {
  const room = channels.map((c) => {
    const there = files.filter((m) => !m.skip?.includes(c.id))
    const posts = Map.groupBy(there, (m) => (c.perPart ? (m.part ?? 0) : 0))
    const fit = new Set([...posts.values()].flatMap((of) => pickMedia(of, c.media)))
    return { id: c.id, not: there.filter((m) => !fit.has(m)) }
  })
  return files.map((m) => {
    const off = room.filter((c) => c.not.includes(m)).map((c) => c.id)
    return off.length ? { ...m, skip: [...(m.skip ?? []), ...off] } : m
  })
}

/** Text from HTML: every named entity (&eacute;, &middot;...) and numeric one (&#8217; is ’). */
export const decode = (s: string) => decodeHTML(s)

/**
 * The sign-in page sent back an error instead of a code. Facebook's text for a cancel is only
 * "Permissions error.", so a cancel is named as one.
 */
export function signInRefused(params: URLSearchParams, name: string) {
  const e = params.get('error')
  if (!e) return
  if (e === 'access_denied' || e.startsWith('user_cancelled'))
    throw new Error(`${name} sign-in was cancelled. Connect again to finish.`)
  throw new Error(`${name} sign-in failed: ${params.get('error_description') ?? e}`)
}

/** The JSON answer, or an ApiError. `waitMs` is a platform's own idea of when to try again. */
export async function jsonOrThrow(res: Response, what: string, waitMs = 0): Promise<any> {
  const text = await res.text()
  let body: any = text
  try {
    body = text ? JSON.parse(text) : {}
  } catch {
    // A success cut short (or a proxy's page): it may have been done, so this is no answer.
    if (res.ok) throw new Error(`${what}: the answer could not be read`)
  }
  if (res.ok) return body
  // A proxy or firewall in front of the API may answer with a web page: show its title, not its HTML.
  const page =
    /^\s*</.test(text) &&
    (decode(/<title>([^<]*)/i.exec(text)?.[1] ?? '').trim() || 'it answered with a web page')
  const msg = String(
    page ||
      (typeof body === 'object'
        ? // Meta says it for people in error_user_msg; its message is often just "Invalid parameter".
          (body?.error?.error_user_msg ??
          body?.error?.message ??
          body?.error_message ??
          // Meta's upload server.
          body?.debug_info?.message ??
          body?.message ??
          // OAuth errors (LinkedIn, X): error_description says more than error's "invalid_request".
          body?.error_description ??
          // X v2 puts the useful part in errors[0]; its detail is only "One or more parameters...".
          body?.errors?.[0]?.message ??
          body?.detail ??
          body?.title ??
          (typeof body?.error === 'string' ? body.error : JSON.stringify(body).replace('{}', '')))
        : body),
  )
    // It may repeat the key it was sent ("Malformed access token EAAG..."), which is never shown:
    // a long run of letters and digits is one, or an id nobody misses.
    .replace(/[\w.:%-]{32,}/g, (s) => (/\d/.test(s) ? '…' : s))
    .slice(0, 300)
  const err = new ApiError(`${what} failed (${res.status})${msg && `: ${msg}`}`, res.status)
  // Meta's upload server, of a file it lost on the way: its docs say to send it again.
  const lost = body?.debug_info
  if (lost?.retriable || ['PartialRequestError', 'ProcessingFailedError'].includes(lost?.type))
    err.retryable = true
  const ra = res.headers.get('retry-after')
  let wait = waitMs
  if (ra) {
    const secs = Number(ra)
    wait = Math.max(wait, Number.isFinite(secs) ? secs * 1000 : Date.parse(ra) - Date.now())
  }
  if (wait > 0) err.retryAfterMs = Math.min(wait, 25 * 3600_000)
  throw err
}

/** What an answer must hold, such as the id of what was made: without it, it is no answer. */
export function must<T>(got: T | null | undefined, what: string): T {
  if (!got) throw new Error(`${what}: the answer could not be read`)
  return got
}

/** Worth trying again later: network trouble, timeouts, rate limits and server errors. A 4xx is the request's fault. */
export function isRetryable(e: unknown): boolean {
  if (e instanceof SetupError) return false
  if (!(e instanceof ApiError)) return true
  return e.retryable === true || e.status >= 500 || e.status === 408 || e.status === 429
}

// One renewal per refresh token, where each is taken only once. A call that started with the old one
// (a reply sent while a long video goes up) finds the new one here for as long as it may run.
const renewed = new Map<string, Promise<any>>()

/** The sign-in with what `next` gets for its refresh token, saved. */
export function renewOnce<T extends { refresh: string }>(
  ctx: PlatformCtx,
  old: T,
  next: () => Promise<Partial<T>>,
): Promise<T> {
  let p: Promise<T> | undefined = renewed.get(old.refresh)
  if (!p) {
    p = next().then((got) => {
      const t = { ...old, ...got }
      ctx.saveToken(t)
      return t
    })
    renewed.set(old.refresh, p)
    const forget = () => renewed.delete(old.refresh)
    p.then(() => setTimeout(forget, 3 * 3600_000).unref(), forget)
  }
  return p.then((t) => (ctx.token = t))
}
/** The sign-in after this one, where another call renewed it meanwhile. */
export const newest = async <T extends { refresh: string }>(t: T): Promise<T> =>
  (await renewed.get(t.refresh)) ?? t

/**
 * Sends a video in pieces, as Google's servers take them (PeerTube's too), and gives the answer to
 * the last one. It is there once that one is, so a piece cut off before posts nothing: `put` with no
 * body asks how far it got, and it goes on from there. `last`: called before the last piece.
 */
export async function putInPieces(
  ctx: PlatformCtx,
  what: string,
  { file, size }: MediaFile,
  piece: number,
  put: (range: string, body?: Blob) => Promise<Response>,
  last: () => void,
) {
  /** Up to where they have it: "bytes=0-999". */
  const got = (res: Response) => Number(res.headers.get('range')?.split('-')[1] ?? -1) + 1
  for (let at = 0, tries = 0; ;) {
    const end = Math.min(at + piece, size)
    if (end === size) last()
    let res: Response
    try {
      res = await put(`bytes ${at}-${end - 1}/${size}`, file.slice(at, end))
    } catch (e) {
      // Cut off, or a fault of theirs: they say what they have, or that the video is there.
      if ((e instanceof ApiError && e.status < 500) || tries++ > 4) throw e
      await pollWait(ctx, tries)
      res = await sendPiece(ctx, () => put(`bytes */${size}`))
    }
    if (res.status !== 308) return jsonOrThrow(res, what)
    const next = got(res)
    if (next > at) tries = 0
    else if (tries++ > 4) throw new ApiError(`${what} failed: ${ctx.name} takes no more of it`, 503)
    at = next
  }
}

/**
 * Sends one piece of a large file, again when it was cut off or the platform is busy: that costs
 * this piece, not the whole file.
 */
export async function sendPiece<T>(ctx: PlatformCtx, send: () => Promise<T>): Promise<T> {
  for (let tries = 0; ; tries++)
    try {
      return await send()
    } catch (e) {
      const wait = e instanceof ApiError && e.retryAfterMs
      // A long wait is the post's: the person sees until when, and other posts go on.
      if (!isRetryable(e) || tries > 4 || (wait && wait > 60_000)) throw e
      await (wait ? ctx.wait(wait) : pollWait(ctx, tries))
    }
}
