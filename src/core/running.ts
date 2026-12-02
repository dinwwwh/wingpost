import { Database } from 'bun:sqlite'
import { accessSync, constants, existsSync, mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { BRAND } from '../brand'

/**
 * Takes the data folder for a command that must be alone on it: the server, restore or rollback.
 * The lock is an exclusive SQLite lock on a small file, held until `release()` or until the process
 * ends, so a crash or `kill -9` frees it too. Throws when another of those commands holds it.
 */
export function lockData(dataDir: string): () => void {
  makeDataDir(dataDir)
  const file = join(dataDir, `${BRAND.bin}.lock`)
  // SQLite opens a file it cannot write read-only, and takes no lock on it then.
  if (existsSync(file)) {
    try {
      accessSync(file, constants.W_OK)
    } catch (e) {
      throw new Error(`Cannot write to ${file}. Give this user write access to it, or delete it.`, {
        cause: e,
      })
    }
  }
  const db = new Database(file)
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

/** Makes the data folder if needed, and says plainly when this process cannot write to it. */
export function makeDataDir(dataDir: string) {
  if (existsSync(dataDir) && !statSync(dataDir).isDirectory())
    throw new Error(`The data folder ${dataDir} is a file. Point --data at a folder.`)
  try {
    mkdirSync(dataDir, { recursive: true })
    accessSync(dataDir, constants.R_OK | constants.W_OK | constants.X_OK)
  } catch (e: any) {
    if (e?.code !== 'EACCES' && e?.code !== 'EPERM' && e?.code !== 'EROFS') throw e
    const uid = process.getuid?.()
    const who = uid === undefined ? 'this user' : `user ${uid}`
    // The Docker image runs as 65532: a folder from the host belongs to someone else.
    const host =
      uid === 65532 ? ' (a folder from the host: sudo chown -R 65532:65532 <that folder>)' : ''
    throw new Error(
      `Cannot use the data folder ${dataDir}. Give ${who} read and write access to it${host}.`,
      { cause: e },
    )
  }
}

/** Keeps each open lock referenced, so the connection (and its lock) is never collected early. */
const held = new Set<Database>()
