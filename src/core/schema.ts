// The core tables. Column names are snake_case in SQLite and camelCase in code (drizzle `casing`).
// Change a table here, then run `bun run db:generate` to write the migration.
import { blob, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import type { Scope } from './scopes'

export const settings = sqliteTable('settings', {
  key: text().primaryKey(),
  value: text().notNull(),
})

export const accessCodes = sqliteTable('access_codes', {
  codeHash: text().primaryKey(),
  scope: text().$type<Scope>().notNull(),
  name: text(),
  createdAt: integer().notNull(),
  expiresAt: integer().notNull(),
  usedAt: integer(),
})

export const sessions = sqliteTable('sessions', {
  id: text().primaryKey(),
  tokenHash: text().notNull().unique(),
  scope: text().$type<Scope>().notNull(),
  name: text().notNull(),
  userAgent: text(),
  createdAt: integer().notNull(),
  lastSeenAt: integer().notNull(),
  revokedAt: integer(),
})

export const apiTokens = sqliteTable('api_tokens', {
  id: text().primaryKey(),
  tokenHash: text().notNull().unique(),
  name: text().notNull(),
  scope: text().$type<Scope>().notNull(),
  createdAt: integer().notNull(),
  lastUsedAt: integer(),
  revokedAt: integer(),
})

export type JobStatus = 'pending' | 'running' | 'done' | 'failed' | 'cancelled'
export const jobs = sqliteTable(
  'jobs',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    kind: text().notNull(),
    payload: text().notNull(),
    runAt: integer().notNull(),
    attempts: integer().notNull().default(0),
    maxAttempts: integer().notNull().default(5),
    status: text().$type<JobStatus>().notNull().default('pending'),
    lastError: text(),
    lockedUntil: integer(),
    dedupeKey: text().unique(),
    createdAt: integer().notNull(),
    updatedAt: integer().notNull(),
  },
  (t) => [index('jobs_due').on(t.status, t.runAt)],
)

/** Encrypted values. Never selected by anything that answers a client (see CLAUDE.md). */
export const secrets = sqliteTable('secrets', {
  name: text().primaryKey(),
  value: blob({ mode: 'buffer' }).notNull(),
  updatedAt: integer().notNull(),
})

export const audit = sqliteTable(
  'audit',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    at: integer().notNull(),
    actorKind: text().notNull(),
    actorId: text(),
    actorLabel: text().notNull(),
    action: text().notNull(),
    target: text(),
    summary: text().notNull(),
  },
  (t) => [index('audit_at').on(t.at), index('audit_action').on(t.action, t.at)],
)
