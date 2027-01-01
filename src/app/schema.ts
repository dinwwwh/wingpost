// Wingpost's tables. snake_case in SQLite, camelCase in code (drizzle `casing`).
// JSON columns use mode 'json' and fixed values use `enum`, so code never encodes them by hand.
// Change a table here, then run `bun run db:generate` to write the migration.
import { sql } from 'drizzle-orm'
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  unique,
} from 'drizzle-orm/sqlite-core'

import type { WordAnswer } from './auto-answer'
import { BACKGROUND_NAMES } from './backgrounds'
import type { Person } from './from-channel'
import { HEARS } from './hears'
import {
  BUTTONS,
  type Music,
  type Poll,
  type PostEvent,
  type Remove,
  REPLY_FROM,
  type ReplyFile,
  type Repost,
  SENSITIVE,
  VISIBILITY,
} from './platforms/types'
import { REPEATS } from './time'

const CHANNEL_STATUSES = ['off', 'need', 'ready', 'ok', 'expired'] as const
export type ChannelStatus = (typeof CHANNEL_STATUSES)[number]
/**
 * One account on a platform. Ids are the platform id for the first one ("x"), then "x-2", "x-3".
 * Accounts that share an app (the same X or Facebook keys) have the same `appId`; platforms
 * without app keys (Bluesky, Mastodon) have none.
 */
export const channels = sqliteTable('channels', {
  id: text().primaryKey(),
  platform: text().notNull(),
  appId: text(),
  enabled: integer({ mode: 'boolean' }).notNull().default(false),
  status: text({ enum: CHANNEL_STATUSES }).notNull().default('off'),
  accountName: text(),
  accountHandle: text(),
  accountId: text(),
  lastTestAt: integer({ mode: 'timestamp_ms' }),
  lastError: text(),
  /** "09:00", or "09:00 67" on some days only (Monday is 1). */
  postingTimes: text({ mode: 'json' }).$type<string[]>().notNull().default([]),
  /** Where its posting times are on the clock. Null: in the workspace's time zone. */
  timezone: text(),
  inboxCursor: text(),
  updatedAt: integer({ mode: 'timestamp_ms' }).notNull(),
})

/** 'deleting': being taken down where it is out, before it is deleted here. */
export const POST_STATUSES = [
  'draft',
  'scheduled',
  'publishing',
  'published',
  'failed',
  'deleting',
] as const
export type PostStatus = (typeof POST_STATUSES)[number]
/** `failed`: the channels where it could not be added. */
export type LikedComment = { text: string; likes: number; failed?: string[] }

/**
 * `ok`: it looks good to them. Else `text` is what they would change. `of`: the version they saw.
 * `words`: the text of the post as they would have it. `by`: who they say they are.
 */
export type Remark = {
  at: number
  ok: boolean
  text: string
  words?: string
  of: string
  by?: string
}
/** The words of a post as they were before an AI agent changed them, and which one did (`by`). */
export type Before = {
  text: string
  thread: string[]
  overrides: Record<string, string>
  firstComment: string | null
  by: string
}
const FILES_WERE = ['photo', 'photos', 'video'] as const
export const posts = sqliteTable(
  'posts',
  {
    id: text().primaryKey(),
    status: text({ enum: POST_STATUSES }).notNull(),
    text: text().notNull().default(''),
    thread: text({ mode: 'json' }).$type<string[]>().notNull().default([]),
    /** Channels that get only the first post of the thread. */
    noThread: text({ mode: 'json' }).$type<string[]>().notNull().default([]),
    firstComment: text(),
    /** Shows its photo or video for 24 hours (Instagram, Facebook). Its text is a note, not sent. */
    story: integer({ mode: 'boolean' }).notNull().default(false),
    /** Several photos go out as one carousel to swipe through, where the platform has it (LinkedIn). */
    carousel: integer({ mode: 'boolean' }).notNull().default(false),
    /** Its followers vote on these answers, for this many days. */
    poll: text({ mode: 'json' }).$type<Poll>(),
    /** Its photos or video get the platform's "made with AI" label. Null: when one of its files says so. */
    ai: integer({ mode: 'boolean' }),
    /** Once it is out, its first photo or video goes out as a story too, a post of its own. */
    storyToo: integer({ mode: 'boolean' }).notNull().default(false),
    /** That story follows this many hours later. Null: at once. */
    storyAfter: integer().$type<Repost>(),
    /** Instagram makes a story of it, for a day, from the post on Threads. */
    igStory: integer({ mode: 'boolean' }).notNull().default(false),
    /** Someone pays for it: it gets the platform's "paid partnership" label. */
    paid: integer({ mode: 'boolean' }).notNull().default(false),
    /** Usernames of the brands that pay for it: Instagram names them in the label. */
    brands: text({ mode: 'json' }).$type<string[]>().notNull().default([]),
    /** Usernames invited to share it: once they accept, it is on their profile too (Instagram). */
    collaborators: text({ mode: 'json' }).$type<string[]>().notNull().default([]),
    /** Usernames tagged on its first photo or video (Instagram). */
    tags: text({ mode: 'json' }).$type<string[]>().notNull().default([]),
    /** Its one video goes out as a trial reel, where the platform has them (Instagram). */
    trial: integer({ mode: 'boolean' }).notNull().default(false),
    /** A story shows the post's text too, where the platform can (Instagram). Else that is a note. */
    storyText: integer({ mode: 'boolean' }).notNull().default(false),
    /** Its one video is only under Reels there, not on the profile's grid (Instagram). */
    reelsOnly: integer({ mode: 'boolean' }).notNull().default(false),
    /** Its text asks people to answer in the comments, and the platform says so too (Instagram). */
    commentPrompt: integer({ mode: 'boolean' }).notNull().default(false),
    /** Who can see it, where the platform can say so (YouTube). Null: everyone. */
    visibility: text({ enum: VISIBILITY }),
    /** The name of the playlist it goes on, where the platform has them (YouTube, PeerTube). */
    playlist: text(),
    /** The name of the board it is pinned to, where the platform has them (Pinterest). Null: the usual one. */
    board: text(),
    /** The name of the category it is filed under, where the platform has them (WordPress). Null: the usual one. */
    category: text(),
    /** The name of the newsletter that it is also emailed as (Ghost). Null: it is not. */
    newsletter: text(),
    /** What its button says, where the platform has one (Google). Null: "Learn more", for a link. */
    button: text({ enum: BUTTONS }),
    /** The event or offer it is about, where the platform has them (Google). */
    event: text({ mode: 'json' }).$type<PostEvent>(),
    /** Made outside Wingpost, and brought in for its words and numbers. */
    outside: integer({ mode: 'boolean' }).notNull().default(false),
    /** What its files were, once one is deleted here after it went out, or when they never were here. */
    filesWere: text({ enum: FILES_WERE }),
    /** The song that plays with its one video, where the platform has them (Instagram). */
    music: text({ mode: 'json' }).$type<Music>(),
    /** The same on TikTok, which has songs of its own. */
    sound: text({ mode: 'json' }).$type<Music>(),
    /** Who can reply, where the platform can say so (X, Threads, Bluesky). Null: everyone. */
    replyFrom: text({ enum: REPLY_FROM }),
    /** Words shown in place of the post until it is opened, where the platform has them (Mastodon). */
    warning: text(),
    /** What its photos and videos show that is not for everyone, where the platform can mark or cover them. */
    sensitive: text({ enum: SENSITIVE }),
    /** Arrives without a sound on its readers' phones, where the platform can (Telegram, Discord). */
    silent: integer({ mode: 'boolean' }).notNull().default(false),
    /** Its links show no preview, where the platform lets an app say so (Telegram, Discord...). */
    noCard: integer({ mode: 'boolean' }).notNull().default(false),
    /** Its text goes above its photos and videos, where the platform puts it below. */
    textAbove: integer({ mode: 'boolean' }).notNull().default(false),
    /** It waits in the platform's app for the person to finish and post it, where that is possible (TikTok). */
    finish: integer({ mode: 'boolean' }).notNull().default(false),
    /** Where it leads to on the links page. Null: to the first link in its words. */
    bioLink: text(),
    /** Where an article was first, for search engines, where the platform can say so (dev.to, Ghost). */
    original: text(),
    /** What an article is about, for lists and search engines, where the platform has that. */
    summary: text(),
    /** It goes out as an article where the platform has those besides posts (X). */
    asArticle: integer({ mode: 'boolean' }).notNull().default(false),
    /** Its @everyone and @here notify people, where the platform has them (Discord). */
    ping: integer({ mode: 'boolean' }).notNull().default(false),
    /** The topic it is listed under, where the platform has them (Threads). */
    topic: text(),
    /** The colour its words stand on, where the platform has them (Facebook). */
    background: text({ enum: BACKGROUND_NAMES }),
    /** The person's own, to find and compare posts by. Never sent. */
    labels: text({ mode: 'json' }).$type<string[]>().notNull().default([]),
    /** For the person only, such as the song to add when posting it by hand. Never sent. */
    note: text(),
    /** Reposted this many hours after it is out, where the platform has reposts. */
    repost: integer().$type<Repost>(),
    /** Pinned to the top as soon as it is out, where the platform lets an app do so. */
    pin: integer({ mode: 'boolean' }).notNull().default(false),
    /** Taken down and deleted this many hours after it is out, such as an offer that ends. */
    removeAfter: integer().$type<Remove>(),
    /** Goes under it on each channel once it has this many likes there. */
    likedComment: text({ mode: 'json' }).$type<LikedComment>(),
    /** A comment that says this word is answered by itself. */
    wordAnswer: text({ mode: 'json' }).$type<WordAnswer>(),
    /** Since when anyone with its link may see how it will look. Null: nobody. */
    sharedAt: integer({ mode: 'timestamp_ms' }),
    /** What people with that link said of it, the oldest first. */
    remarks: text({ mode: 'json' }).$type<Remark[]>().notNull().default([]),
    /** Kept from an agent's first change until the person saves the post. */
    before: text({ mode: 'json' }).$type<Before>(),
    /** Goes out again: once it is out, a copy due at the next time takes this over. */
    repeat: text({ enum: REPEATS }),
    /** The last day it may, such as 2026-12-31. Null: until the person stops it. */
    repeatUntil: text(),
    /** Other words for its next times, taken in turn; what it says now comes again after them. */
    repeatTexts: text({ mode: 'json' }).$type<string[]>(),
    /** The time its repeats keep to, when it goes out at another: published at once, or tried again. */
    repeatFrom: integer({ mode: 'timestamp_ms' }),
    scheduledAt: integer({ mode: 'timestamp_ms' }),
    publishedAt: integer({ mode: 'timestamp_ms' }),
    failReason: text(),
    attempts: integer().notNull().default(0),
    lastTryAt: integer({ mode: 'timestamp_ms' }),
    createdBy: text(),
    /** The composer's key for its last save: the same save sent again changes this post, never makes another. */
    saveKey: text().unique(),
    createdAt: integer({ mode: 'timestamp_ms' }).notNull(),
    /** The last edit (by a person or an agent): a publish run leaves it, so an edit is not refused as changed. */
    updatedAt: integer({ mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [index('posts_sched').on(t.status, t.scheduledAt)],
)

const TAKEDOWNS = ['pending', 'done', 'hand', 'failed', 'manual'] as const
export type Takedown = (typeof TAKEDOWNS)[number]
export const postTargets = sqliteTable(
  'post_targets',
  {
    postId: text()
      .notNull()
      .references(() => posts.id, { onDelete: 'cascade' }),
    channelId: text().notNull(),
    textOverride: text(),
    /**
     * `textOverride` is only what went out here: the post's text with a link filled in, or as it was
     * before a change. Nobody wrote it for this channel, so a next post does not take it over.
     */
    asSent: integer({ mode: 'boolean' }).notNull().default(false),
    /** The sites whose links name this channel, as set when it was sent: each try has the same words. */
    sites: text({ mode: 'json' }).$type<string[]>(),
    /** Where links to those sites go first, to be counted, as set then (see `counted-links.ts`). */
    linksVia: text(),
    /** The people it names, as they were then. */
    people: text({ mode: 'json' }).$type<Person[]>(),
    status: text({ enum: ['pending', 'published', 'failed'] })
      .notNull()
      .default('pending'),
    remoteId: text(),
    remoteUrl: text(),
    remoteParts: text({ mode: 'json' }).$type<string[]>(),
    error: text(),
    publishedAt: integer({ mode: 'timestamp_ms' }),
    /** The account its first part went out from: the channel may move to another one later. */
    accountId: text(),
    /** Its repost, where that is a post of its own. '': asked for, and whether it is out is not known. */
    repostId: text(),
    /** Index of the part being sent right now. Still set after a crash or a lost answer: the outcome is unknown. */
    sending: integer(),
    /** When that was, whatever the post's time is now. */
    sentAt: integer({ mode: 'timestamp_ms' }),
    /** A rate limit said to wait until then: the post's other channels go on without it. */
    retryAt: integer({ mode: 'timestamp_ms' }),
    /**
     * Taking the post down here, once it is deleted: to do, done, done by hand ('hand'), failed,
     * or to do by hand ('manual', the platform cannot). `error` says why for the last two.
     */
    takedown: text({ enum: TAKEDOWNS }),
  },
  (t) => [
    primaryKey({ columns: [t.postId, t.channelId] }),
    // A reply is matched to its post by the post's id on the platform.
    index('post_targets_remote').on(t.channelId, t.remoteId),
    // ...or to a later part of a thread: only threads are searched for that.
    index('post_targets_threads')
      .on(t.channelId)
      .where(sql`json_array_length(${t.remoteParts}) > 1`),
  ],
)

export const media = sqliteTable(
  'media',
  {
    id: text().primaryKey(),
    name: text().notNull(),
    kind: text({ enum: ['image', 'video'] }).notNull(),
    mime: text().notNull(),
    size: integer().notNull(),
    width: integer(),
    height: integer(),
    /** A video's length in seconds (to the millisecond), when its header says. */
    seconds: real(),
    /** The moment of a video, in seconds, that its cover (the still kept with it) shows. */
    cover: real(),
    /** Its cover is a photo of the person's own instead, since then. */
    coverPhoto: integer({ mode: 'timestamp_ms' }),
    /** A video's subtitles, as SRT, and their language. */
    subtitles: text(),
    subtitlesIn: text(),
    /** The file says it was made with AI (ChatGPT, Gemini, Firefly... write it in). */
    ai: integer({ mode: 'boolean' }).notNull().default(false),
    /** A PNG or WebP with see-through parts, which a JPEG copy turns black. */
    seeThrough: integer({ mode: 'boolean' }).notNull().default(false),
    /** A video in HEVC, as iPhones and Macs film. */
    hevc: integer({ mode: 'boolean' }).notNull().default(false),
    alt: text().notNull().default(''),
    /** Words of the person's own to find it by. */
    labels: text({ mode: 'json' }).$type<string[]>().notNull().default([]),
    fileKey: text().notNull(),
    createdAt: integer({ mode: 'timestamp_ms' }).notNull(),
  },
  // Files are served by key.
  (t) => [index('media_file').on(t.fileKey)],
)

export const postMedia = sqliteTable(
  'post_media',
  {
    postId: text()
      .notNull()
      .references(() => posts.id, { onDelete: 'cascade' }),
    mediaId: text()
      .notNull()
      .references(() => media.id, { onDelete: 'cascade' }),
    position: integer().notNull(),
    /** The thread post it goes with: 0 is the first post. */
    part: integer().notNull().default(0),
    /** Channels that do not get it. */
    skip: text({ mode: 'json' }).$type<string[]>().notNull().default([]),
    alt: text(),
  },
  // The index counts a file's posts and finds them when it is deleted.
  (t) => [primaryKey({ columns: [t.postId, t.mediaId] }), index('post_media_media').on(t.mediaId)],
)

export const inbox = sqliteTable(
  'inbox',
  {
    id: text().primaryKey(),
    channelId: text().notNull(),
    remoteId: text().notNull(),
    threadKey: text().notNull(),
    postId: text(),
    postText: text(),
    authorName: text().notNull(),
    authorHandle: text(),
    text: text().notNull(),
    mine: integer({ mode: 'boolean' }).notNull().default(false),
    replyRef: text(),
    createdAt: integer({ mode: 'timestamp_ms' }).notNull(),
    read: integer({ mode: 'boolean' }).notNull().default(false),
    done: integer({ mode: 'boolean' }).notNull().default(false),
    /** An answer to this message an AI agent wrote, for a person to look over and send. */
    suggestion: text({ mode: 'json' }).$type<{ text: string; by: string }>(),
    /** Liked from here: what the platform calls the like, or '1' where it needs no name. */
    liked: text(),
    /** It said the word of its post: that answer is on its way to its author, who gets no other. On one of yours: it is that answer. */
    saidWord: integer({ mode: 'boolean' }).notNull().default(false),
    /** Hidden from others on its platform, from here. */
    hidden: integer({ mode: 'boolean' }).notNull().default(false),
    /** Where it is on its platform. */
    url: text(),
    /** A post of someone else, found by this word you watch for. */
    foundBy: text(),
    /** It invites you to be a collaborator on a post: what you said, or `gone` when it was not answered here. */
    invite: text({ enum: ['open', 'yes', 'no', 'gone'] }),
    /** The photos and videos in it. */
    files: text({ mode: 'json' }).$type<ReplyFile[]>(),
  },
  (t) => [
    unique().on(t.channelId, t.remoteId),
    index('inbox_thread').on(t.threadKey, t.createdAt),
    // The comments under a post, which can be thousands.
    index('inbox_post').on(t.postId),
    // The few unread replies, so the badge never reads the whole history.
    index('inbox_unread')
      .on(t.threadKey)
      .where(sql`${t.mine} = 0 AND ${t.read} = 0`),
  ],
)

export const metrics = sqliteTable(
  'metrics',
  {
    postId: text()
      .notNull()
      .references(() => posts.id, { onDelete: 'cascade' }),
    channelId: text().notNull(),
    impressions: integer().notNull().default(0),
    likes: integer().notNull().default(0),
    reposts: integer().notNull().default(0),
    replies: integer().notNull().default(0),
    saves: integer().notNull().default(0),
    clicks: integer().notNull().default(0),
    /** A video: how long people watched on average, and how many of 100 skipped it in 3 seconds. */
    watchedSeconds: real(),
    skippedPercent: real(),
    fetchedAt: integer({ mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.postId, t.channelId] })],
)

/** How many followers a channel's account had: one count a day, read when someone looks. */
export const followers = sqliteTable(
  'followers',
  {
    channelId: text()
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    accountId: text().notNull(),
    /** A date in the workspace's time zone, like 2026-12-26. */
    day: text().notNull(),
    count: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.channelId, t.accountId, t.day] })],
)

/** How often the links page was opened and what is on it was pressed, day by day (links-count.ts). */
export const linkVisits = sqliteTable(
  'link_visits',
  {
    /** '' for the page itself, a post by its id, a link of the person's own by its address. */
    key: text().notNull(),
    /** A date in the workspace's time zone, like 2026-12-26. */
    day: text().notNull(),
    count: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.key, t.day] })],
)

/** Where the counted links in posts lead to. Their clicks are in `link_visits`. */
export const countedLinks = sqliteTable(
  'counted_links',
  {
    code: text().primaryKey(),
    url: text().notNull(),
    // Not tied to the post or the channel: the link is out there, and works without them.
    postId: text().notNull(),
    channelId: text().notNull(),
  },
  (t) => [index('counted_links_post').on(t.postId)],
)

export const mcpLog = sqliteTable('mcp_log', {
  id: integer().primaryKey({ autoIncrement: true }),
  tokenId: text(),
  tokenName: text(),
  tool: text().notNull(),
  ok: integer({ mode: 'boolean' }).notNull(),
  note: text(),
  at: integer({ mode: 'timestamp_ms' }).notNull(),
})

export const pushSubs = sqliteTable('push_subs', {
  endpoint: text().primaryKey(),
  p256dh: text().notNull(),
  auth: text().notNull(),
  sessionId: text(),
  hears: text({ enum: HEARS }).notNull().default('news'),
  createdAt: integer({ mode: 'timestamp_ms' }).notNull(),
})

/** A named set of channels, to post to them all at once and to see only their posts. */
export const channelGroups = sqliteTable('channel_groups', {
  id: text().primaryKey(),
  name: text().notNull(),
  createdAt: integer({ mode: 'timestamp_ms' }).notNull(),
  /** Since when anyone with its link may see what is planned for it. Null: nobody. */
  sharedAt: integer({ mode: 'timestamp_ms' }),
  /** A draft someone with that link says looks good goes out at its time. */
  likedGoOut: integer({ mode: 'boolean' }).notNull().default(false),
  /** How to write for it, which AI assistants keep to. */
  notes: text().notNull().default(''),
})

export const groupChannels = sqliteTable(
  'group_channels',
  {
    groupId: text()
      .notNull()
      .references(() => channelGroups.id, { onDelete: 'cascade' }),
    // A removed channel leaves its groups.
    channelId: text()
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.groupId, t.channelId] }),
    index('group_channels_channel').on(t.channelId),
  ],
)
