// The core tables. Column names are snake_case in SQLite and camelCase in code (drizzle `casing`).
// JSON columns use mode 'json' and fixed values use `enum`, so code never encodes them by hand.
// Change a table here, then run `bun run db:generate` to write the migration.
import { blob, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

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
  revokedAt: integer({ mode: 'timestamp_ms' }),
})

export const apiTokens = sqliteTable('api_tokens', {
  id: text().primaryKey(),
  tokenHash: text().notNull().unique(),
  name: text().notNull(),
  scope: text({ enum: SCOPES }).notNull(),
  createdAt: integer({ mode: 'timestamp_ms' }).notNull(),
  lastUsedAt: integer({ mode: 'timestamp_ms' }),
  revokedAt: integer({ mode: 'timestamp_ms' }),
})

export const JOB_STATUSES = ['pending', 'running', 'done', 'failed', 'cancelled'] as const
export type JobStatus = (typeof JOB_STATUSES)[number]
export const jobs = sqliteTable(
  'jobs',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    kind: text().notNull(),
    payload: text({ mode: 'json' }).notNull(),
    runAt: integer({ mode: 'timestamp_ms' }).notNull(),
    attempts: integer().notNull().default(0),
    maxAttempts: integer().notNull().default(5),
    status: text({ enum: JOB_STATUSES }).notNull().default('pending'),
    lastError: text(),
    lockedUntil: integer({ mode: 'timestamp_ms' }),
    dedupeKey: text().unique(),
    createdAt: integer({ mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer({ mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [index('jobs_due').on(t.status, t.runAt)],
)

/** Encrypted values. Never selected by anything that answers a client (see CLAUDE.md). */
export const secrets = sqliteTable('secrets', {
  name: text().primaryKey(),
  value: blob({ mode: 'buffer' }).notNull(),
  updatedAt: integer({ mode: 'timestamp_ms' }).notNull(),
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
