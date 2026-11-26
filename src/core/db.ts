import { Database } from 'bun:sqlite'

import { drizzle, type BunSQLiteDatabase } from 'drizzle-orm/bun-sqlite'

/** The typed query builder every store and handler uses. */
export type DB = BunSQLiteDatabase
export const orm = (sqlite: Database): DB => drizzle({ client: sqlite, casing: 'snake_case' })

export type Migration = { id: string; up: string | ((db: Database) => void) }

export function openDatabase(file: string): Database {
  const db = new Database(file, { create: true, strict: true })
  db.exec(
    'PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;',
  )
  return db
}

/**
 * Applies migrations in order, once each. Ids are namespaced ("core:001", "app:001")
 * so core and app migrations can live in separate folders.
 */
export function migrate(db: Database, migrations: Migration[]): string[] {
  db.exec(
    'CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)',
  )
  const done = new Set(
    db
      .query<{ id: string }, []>('SELECT id FROM _migrations')
      .all()
      .map((r) => r.id),
  )
  const applied: string[] = []
  for (const m of migrations) {
    if (done.has(m.id)) continue
    db.transaction(() => {
      if (typeof m.up === 'string') db.exec(m.up)
      else m.up(db)
      db.query('INSERT INTO _migrations (id, applied_at) VALUES (?, ?)').run(m.id, Date.now())
    })()
    applied.push(m.id)
  }
  return applied
}

export function pendingMigrations(db: Database, migrations: Migration[]): string[] {
  db.exec(
    'CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)',
  )
  const done = new Set(
    db
      .query<{ id: string }, []>('SELECT id FROM _migrations')
      .all()
      .map((r) => r.id),
  )
  return migrations.filter((m) => !done.has(m.id)).map((m) => m.id)
}
