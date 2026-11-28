import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { BRAND } from '../brand'

/**
 * Takes the data folder for a command that must be alone on it: the server, restore or rollback.
 * The lock is an exclusive SQLite lock on a small file, held until `release()` or until the process
 * ends, so a crash or `kill -9` frees it too. Throws when another of those commands holds it.
 */
export function lockData(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true })
  const db = new Database(join(dataDir, `${BRAND.bin}.lock`))
  try {
    db.run('PRAGMA busy_timeout = 0')
    db.query('PRAGMA journal_mode = MEMORY').get() // no -journal file beside it
    // In exclusive mode the lock taken by the first write stays held until the connection closes.
    db.run('PRAGMA locking_mode = EXCLUSIVE')
    db.run('BEGIN EXCLUSIVE')
    db.run('COMMIT')
  } catch {
    db.close()
    throw new Error(
      `${BRAND.name} is already running on ${dataDir}, or a restore or rollback is. Stop it first (docker stop ${BRAND.bin}), then run this again.`,
    )
  }
  held.add(db)
  return () => {
    held.delete(db)
    db.close()
  }
}

/** Keeps each open lock referenced, so the connection (and its lock) is never collected early. */
const held = new Set<Database>()
