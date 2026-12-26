// The core tables. Column names are snake_case in SQLite and camelCase in code (drizzle `casing`).
// JSON columns use mode 'json' and fixed values use `enum`, so code never encodes them by hand.
// Change a table here, then run `bun run db:generate` to write the migration.
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import { SCOPES } from './scopes'

export const settings = sqliteTable('settings', {
  key: text().primaryKey(),
  value: text({ mode: 'json' }).notNull(),
})

export const accessCodes = sqliteTable('access_codes', {
  codeHash: text().primaryKey(),
  scope: text({ enum: SCOPES }).notNull(),
  name: text(),
  createdAt: integer({ mode: 'timestamp_ms' }).notNull(),
  expiresAt: integer({ mode: 'timestamp_ms' }).notNull(),
  usedAt: integer({ mode: 'timestamp_ms' }),
})

export const sessions = sqliteTable('sessions', {
  id: text().primaryKey(),
  tokenHash: text().notNull().unique(),
  scope: text({ enum: SCOPES }).notNull(),
  name: text().notNull(),
  userAgent: text(),
  createdAt: integer({ mode: 'timestamp_ms' }).notNull(),
  lastSeenAt: integer({ mode: 'timestamp_ms' }).notNull(),
})

export const apiTokens = sqliteTable('api_tokens', {
  id: text().primaryKey(),
  tokenHash: text().notNull().unique(),
  name: text().notNull(),
  scope: text({ enum: SCOPES }).notNull(),
  /** The session that made it: revoking that session (a lost phone) ends it too. */
  sessionId: text(),
  createdAt: integer({ mode: 'timestamp_ms' }).notNull(),
  lastUsedAt: integer({ mode: 'timestamp_ms' }),
})

const JOB_STATUSES = ['pending', 'running', 'done', 'failed', 'cancelled'] as const
export const jobs = sqliteTable(
  'jobs',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    kind: text().notNull(),
    payload: text({ mode: 'json' }).notNull(),
    runAt: integer({ mode: 'timestamp_ms' }).notNull(),
    attempts: integer().notNull().default(0),
    /** Runs that only waited out a known reset (RetryLater): they are not tries. */
    waits: integer().notNull().default(0),
    maxAttempts: integer().notNull().default(5),
    status: text({ enum: JOB_STATUSES }).notNull().default('pending'),
    lastError: text(),
    dedupeKey: text().unique(),
    createdAt: integer({ mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer({ mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [index('jobs_due').on(t.status, t.runAt)],
)

/** Write-only values (JSON). Never selected by anything that answers a client (see AGENTS.md). */
export const secrets = sqliteTable('secrets', {
  name: text().primaryKey(),
  value: text({ mode: 'json' }).notNull(),
  updatedAt: integer({ mode: 'timestamp_ms' }).notNull(),
})

/** Photos and videos this server put in the backup storage, and the newest backup that needs each. */
export const storedFiles = sqliteTable('stored_files', {
  name: text().primaryKey(),
  backup: text().notNull(),
})

export const audit = sqliteTable(
  'audit',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    at: integer({ mode: 'timestamp_ms' }).notNull(),
    actorKind: text().notNull(),
    actorId: text(),
    actorLabel: text().notNull(),
    action: text().notNull(),
    target: text(),
    summary: text().notNull(),
  },
  (t) => [index('audit_at').on(t.at), index('audit_action').on(t.action, t.at)],
)
