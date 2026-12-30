import { Database } from 'bun:sqlite'
import { copyFileSync, existsSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'

import { type BunSQLiteDatabase, drizzle } from 'drizzle-orm/bun-sqlite'

import { BRAND } from '../brand'
import { errMsg } from './errors'
import { shellArg } from './files'
import { hasWords } from './words'

/** The typed query builder every store and handler uses. */
export type DB = BunSQLiteDatabase
export function orm(sqlite: Database): DB {
  const db = drizzle({ client: sqlite, casing: 'snake_case' })
  const transaction = db.transaction.bind(db)
  // Each takes its turn to write as it begins. One that reads first fails at once if a command
  // (such as the one that makes a sign-in code) wrote since: SQLite waits only at the start.
  db.transaction = (work, config) => transaction(work, { behavior: 'immediate', ...config })
  return db
}

export type Migration = { id: string; up: string | ((db: Database) => void) }

export function openDatabase(file: string): Database {
  const db = new Database(file, { create: true, strict: true })
  // For SQL: its own lower() and LIKE know only A to Z.
  db.function('has_words', (text: string, q: string) => Number(hasWords(text, q)))
  try {
    // temp_store: temporary files stay in memory, as /tmp may be read-only (`docker run --read-only`).
    db.exec(
      'PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON; PRAGMA temp_store = MEMORY;',
    )
  } catch (e) {
    db.close() // Not a database: let go of the file, or Windows can't delete it.
    throw e
  }
  return db
}

/** Whether every page of the database can still be read (a failing disk damages some first). */
export function isSound(db: Database): boolean {
  try {
    const r = db.query<{ quick_check: string }, []>('PRAGMA quick_check(1)').get()
    return r?.quick_check === 'ok'
  } catch (e: any) {
    if (!/^SQLITE_(CORRUPT|NOTADB)/.test(e?.code ?? '')) throw e
    return false
  }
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

const meta = (db: Database) => {
  db.exec('CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  return db.query<{ value: string }, [string]>('SELECT value FROM _meta WHERE key = ?')
}

/** The Wingpost version that last opened this database, if it recorded one. */
function lastVersion(db: Database): string | null {
  return meta(db).get('version')?.value ?? null
}

/** How to go back to this version once a newer one has upgraded the data folder at `file`. */
const rollbackHint = (file: string) =>
  `To go back to ${BRAND.name} ${BRAND.version}, run: ${
    existsSync('/.dockerenv')
      ? `docker stop ${BRAND.bin}; docker run --rm -v ${BRAND.bin}:/data ${BRAND.image}:${BRAND.version} rollback`
      : `${BRAND.bin} rollback --data ${shellArg(dirname(file))}`
  }. It puts back the copy made before the upgrade.`

/**
 * Applies migrations in order, once each, forward only. Ids are namespaced ("core:0000", "app:0000")
 * so core and app migrations can live in separate folders.
 *
 * All pending migrations run in one transaction with foreign keys off (SQLite ignores that PRAGMA
 * inside a transaction, and a table rebuild would otherwise cascade-delete child rows). If any of
 * them fails or leaves broken references, none of them is kept.
 */
export function migrate(
  db: Database,
  migrations: Migration[],
  /** Runs before an upgrade (not on first run), e.g. to keep a copy of the database. */
  beforeUpgrade?: () => void,
): string[] {
  const done = applied(db)
  const known = new Set(migrations.map((m) => m.id))
  const unknown = [...done].filter((id) => !known.has(id))
  const prev = lastVersion(db)
  if (unknown.length)
    throw new Error(
      `This data folder was upgraded by ${prev && prev !== BRAND.version ? `${BRAND.name} ${prev}` : `a newer ${BRAND.name} (${unknown.join(', ')})`}. ${rollbackHint(db.filename)} Or run that version or newer.`,
    )
  const todo = migrations.filter((m) => !done.has(m.id))
  if (todo.length && done.size) beforeUpgrade?.()
  db.exec('PRAGMA foreign_keys = OFF')
  try {
    db.transaction(() => {
      for (const m of todo) {
        try {
          if (typeof m.up === 'string') db.exec(m.up)
          else m.up(db)
          const broken = db.query('PRAGMA foreign_key_check').all()
          if (broken.length) throw new Error(`it left ${broken.length} broken references`)
        } catch (e) {
          const back = prev ? ` Start the version you had before again: ${BRAND.image}:${prev}` : ''
          throw new Error(
            `Could not upgrade the database to ${BRAND.name} ${BRAND.version} (${m.id}: ${errMsg(e)}). Nothing was changed.${back}`,
            { cause: e },
          )
        }
        db.query('INSERT INTO _migrations (id, applied_at) VALUES (?, ?)').run(m.id, Date.now())
      }
      db.query('INSERT OR REPLACE INTO _meta (key, value) VALUES (?, ?)').run(
        'version',
        BRAND.version,
      )
    })()
  } finally {
    db.exec('PRAGMA foreign_keys = ON')
  }
  return todo.map((m) => m.id)
}

/** A copy at `to` of the database `file`, which an older version may have made, as this version has it. */
export function upgradedCopy(file: string, to: string, migrations: Migration[]) {
  dropDatabase(to)
  copyFileSync(file, to)
  const db = openDatabase(to)
  try {
    migrate(db, migrations)
  } finally {
    db.close()
  }
}

/** The columns of table `t` that the attached database `other` has too: it may be of another version. */
export const columnsOfBoth = (db: Database, t: string, other: string) =>
  db
    .query<{ name: string }, [string, string]>(
      'SELECT name FROM pragma_table_info(?1) WHERE name IN (SELECT name FROM pragma_table_info(?1, ?2))',
    )
    .all(t, other)
    .map((c) => `"${c.name}"`)
    .join(', ')

export const dropDatabase = (file: string) => {
  for (const end of ['', '-wal', '-shm']) rmSync(file + end, { force: true })
}
