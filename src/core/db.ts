import { Database } from 'bun:sqlite'

import { type BunSQLiteDatabase, drizzle } from 'drizzle-orm/bun-sqlite'

/** The typed query builder every store and handler uses. */
export type DB = BunSQLiteDatabase
export const orm = (sqlite: Database): DB => drizzle({ client: sqlite, casing: 'snake_case' })

export type Migration = { id: string; up: string | ((db: Database) => void) }

export function openDatabase(file: string): Database {
  const db = new Database(file, { create: true, strict: true })
  try {
    db.exec(
      'PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;',
    )
  } catch (e) {
    db.close() // Not a database: let go of the file, or Windows can't delete it.
    throw e
  }
  return db
}

const applied = (db: Database) => {
  db.exec(
    'CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)',
  )
  return new Set(
    db
      .query<{ id: string }, []>('SELECT id FROM _migrations')
      .all()
      .map((r) => r.id),
  )
}

/**
 * Applies migrations in order, once each, forward only. Ids are namespaced ("core:0000", "app:0000")
 * so core and app migrations can live in separate folders.
 *
 * Each migration runs in its own transaction with foreign keys off (SQLite ignores that PRAGMA inside
 * a transaction, and a table rebuild would otherwise cascade-delete child rows). Broken references
 * roll the migration back.
 */
export function migrate(db: Database, migrations: Migration[]): string[] {
  const done = applied(db)
  const known = new Set(migrations.map((m) => m.id))
  const unknown = [...done].filter((id) => !known.has(id))
  if (unknown.length)
    throw new Error(
      `This data folder was upgraded by a newer Wingpost (${unknown.join(', ')}). Run that version or newer, or restore a backup.`,
    )
  const ran: string[] = []
  db.exec('PRAGMA foreign_keys = OFF')
  try {
    for (const m of migrations) {
      if (done.has(m.id)) continue
      db.transaction(() => {
        if (typeof m.up === 'string') db.exec(m.up)
        else m.up(db)
        const broken = db.query('PRAGMA foreign_key_check').all()
        if (broken.length) throw new Error(`${m.id} left ${broken.length} broken references`)
        db.query('INSERT INTO _migrations (id, applied_at) VALUES (?, ?)').run(m.id, Date.now())
      })()
      ran.push(m.id)
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON')
  }
  return ran
}

export function pendingMigrations(db: Database, migrations: Migration[]): string[] {
  const done = applied(db)
  return migrations.filter((m) => !done.has(m.id)).map((m) => m.id)
}
