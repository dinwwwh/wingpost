import { Database } from 'bun:sqlite'
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import { BRAND } from '../brand'
import { UserError } from './errors'

/**
 * Takes the data folder for a command that must be alone on it: the server, restore or rollback.
 * The lock is an exclusive SQLite lock on a small file, held until `release()` or until the process
 * ends, so a crash or `kill -9` frees it too. Throws when another of those commands holds it.
 */
export function lockData(dataDir: string, again = true): () => void {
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
  } catch (e: any) {
    db.close()
    // A lock file a power cut left damaged holds nothing: a held one is always a whole database.
    if (again && (e?.code === 'SQLITE_NOTADB' || e?.code === 'SQLITE_CORRUPT')) {
      rmSync(file, { force: true })
      return lockData(dataDir, false)
    }
    if (e?.code !== 'SQLITE_BUSY')
      throw new Error(`Cannot lock ${file}: ${e?.message}`, { cause: e })
    throw new Error(
      `${BRAND.name} is already running on ${dataDir}, or a restore or rollback is. Stop it first (docker stop ${BRAND.bin}), then run this again.${
        onShare(dataDir)
          ? " If none is, this network share cannot lock files: keep the data folder on this machine's own disk."
          : ''
      }`,
      { cause: e },
    )
  }
  held.add(db)
  return () => {
    held.delete(db)
    db.close()
  }
}

/** Whether a folder is on a network share, by its file system: NFS, SMB (three kinds). */
const onShare = (dir: string) =>
  [0x6969, 0x517b, 0xff534d42, 0xfe534d42].includes(statfsSync(dir).type >>> 0)

/** Makes the data folder if needed, and says plainly when this process cannot write to it. */
export function makeDataDir(dataDir: string) {
  if (existsSync(dataDir) && !statSync(dataDir).isDirectory())
    throw new Error(`The data folder ${dataDir} is a file. Point --data at a folder.`)
  try {
    mkdirSync(dataDir, { recursive: true })
    accessSync(dataDir, constants.R_OK | constants.W_OK | constants.X_OK)
  } catch (e: any) {
    // A disk with errors is remounted read-only, and a :ro volume is too: no chown fixes that.
    if (e?.code === 'EROFS')
      throw new Error(`The data folder ${dataDir} is on a read-only disk. Mount it read-write.`, {
        cause: e,
      })
    if (e?.code !== 'EACCES' && e?.code !== 'EPERM') throw e
    throw noAccess(`the data folder ${dataDir}`, e)
  }
}

/** A write failed for want of space (SQLite says only "disk I/O error" when it cannot grow a file). */
export function diskFull(dir: string, e: any): UserError | null {
  const code = String(e?.code ?? '')
  let full = code === 'SQLITE_FULL' || code === 'ENOSPC'
  if (!full && code.startsWith('SQLITE_IOERR'))
    try {
      const fs = statfsSync(dir)
      full = fs.bavail * fs.bsize < MB
    } catch {}
  return full
    ? new UserError(`The disk holding ${dir} is full. Free some space, then try again.`)
    : null
}

const MB = 1024 * 1024

/** The bytes left on the disk that holds `dir`, or null where it does not say. */
export function freeOn(dir: string): number | null {
  try {
    const fs = statfsSync(dir)
    return fs.bavail * fs.bsize || null
  } catch {
    return null
  }
}

/** Whether the disk has room for what the app saves while it works. */
export function hasRoom(dir: string): boolean {
  if ((freeOn(dir) ?? 0) > 20 * MB) return true
  // Nearly full, or it only looks so (some disks do not say, and root may use a reserve): try.
  const file = join(dir, '.room')
  try {
    writeFileSync(file, Buffer.alloc(MB))
    return true
  } catch (e: any) {
    return e?.code !== 'ENOSPC' && e?.code !== 'EDQUOT'
  } finally {
    rmSync(file, { force: true })
  }
}

/** Says plainly that this process cannot read and write `what`, and how to fix it. */
export function noAccess(what: string, cause: unknown) {
  const uid = process.getuid?.()
  const who = uid === undefined ? 'this user' : `user ${uid}`
  // The Docker image runs as 65532: a folder from the host belongs to someone else.
  const host =
    uid === 65532 ? ' (a folder from the host: sudo chown -R 65532:65532 <that folder>)' : ''
  return new Error(`Cannot use ${what}. Give ${who} read and write access to it${host}.`, {
    cause,
  })
}

/** Keeps each open lock referenced, so the connection (and its lock) is never collected early. */
const held = new Set<Database>()
