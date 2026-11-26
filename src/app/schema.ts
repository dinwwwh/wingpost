// Wingpost's tables. snake_case in SQLite, camelCase in code (drizzle `casing`).
// Change a table here, then run `bun run db:generate` to write the migration.
import { index, integer, primaryKey, sqliteTable, text, unique } from 'drizzle-orm/sqlite-core'

export type ChannelStatus = 'off' | 'need' | 'ready' | 'ok' | 'expired'
export const channels = sqliteTable('channels', {
  id: text().primaryKey(),
  enabled: integer({ mode: 'boolean' }).notNull().default(false),
  status: text().$type<ChannelStatus>().notNull().default('off'),
  accountName: text(),
  accountHandle: text(),
  accountId: text(),
  lastTestAt: integer(),
  lastError: text(),
  postingTimes: text().notNull().default('[]'),
  inboxCursor: text(),
  updatedAt: integer().notNull(),
})

export type PostStatus = 'draft' | 'scheduled' | 'publishing' | 'published' | 'failed'
export const posts = sqliteTable(
  'posts',
  {
    id: text().primaryKey(),
    status: text().$type<PostStatus>().notNull(),
    text: text().notNull().default(''),
    thread: text().notNull().default('[]'),
    firstComment: text(),
    scheduledAt: integer(),
    publishedAt: integer(),
    failReason: text(),
    attempts: integer().notNull().default(0),
    lastTryAt: integer(),
    createdBy: text(),
    createdAt: integer().notNull(),
    updatedAt: integer().notNull(),
  },
  (t) => [index('posts_sched').on(t.status, t.scheduledAt)],
)

export const postTargets = sqliteTable(
  'post_targets',
  {
    postId: text()
      .notNull()
      .references(() => posts.id, { onDelete: 'cascade' }),
    channelId: text().notNull(),
    textOverride: text(),
    status: text().$type<'pending' | 'published' | 'failed'>().notNull().default('pending'),
    remoteId: text(),
    remoteUrl: text(),
    remoteParts: text(),
    error: text(),
    publishedAt: integer(),
    /** Index of the part being sent right now. Still set after a crash or a lost answer: the outcome is unknown. */
    sending: integer(),
  },
  (t) => [primaryKey({ columns: [t.postId, t.channelId] })],
)

export const media = sqliteTable('media', {
  id: text().primaryKey(),
  name: text().notNull(),
  kind: text().$type<'image' | 'video'>().notNull(),
  mime: text().notNull(),
  size: integer().notNull(),
  width: integer(),
  height: integer(),
  alt: text().notNull().default(''),
  fileKey: text().notNull(),
  createdAt: integer().notNull(),
})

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
    alt: text(),
  },
  (t) => [primaryKey({ columns: [t.postId, t.mediaId] })],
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
    createdAt: integer().notNull(),
    read: integer({ mode: 'boolean' }).notNull().default(false),
    done: integer({ mode: 'boolean' }).notNull().default(false),
  },
  (t) => [unique().on(t.channelId, t.remoteId), index('inbox_thread').on(t.threadKey, t.createdAt)],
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
    clicks: integer().notNull().default(0),
    fetchedAt: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.postId, t.channelId] })],
)

export const mcpLog = sqliteTable('mcp_log', {
  id: integer().primaryKey({ autoIncrement: true }),
  tokenId: text(),
  tokenName: text(),
  tool: text().notNull(),
  ok: integer({ mode: 'boolean' }).notNull(),
  note: text(),
  at: integer().notNull(),
})

export const pushSubs = sqliteTable('push_subs', {
  endpoint: text().primaryKey(),
  p256dh: text().notNull(),
  auth: text().notNull(),
  sessionId: text(),
  createdAt: integer().notNull(),
})
