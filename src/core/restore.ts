import { Database } from 'bun:sqlite'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { Decrypter } from 'age-encryption'

import { BRAND } from '../brand'
import type { Actor } from './auth/provider'
import {
  client,
  connect,
  explain,
  PASSWORD,
  remote,
  savedPassword,
  SECRET,
  stillSignedIn,
  type Storage,
} from './backup'
import { isSound, openDatabase } from './db'
import { errMsg, UserError } from './errors'
import { shellArg } from './files'
import type { Instance } from './instance'
import { diskFull, noAccess } from './running'
import { watched } from './s3'
import {
  FETCHED,
  fetchFiles,
  FILES_KEY,
  findHere,
  notHere,
  type Place,
  readNeeds,
} from './stored-files'
import { extractTo, indexTar } from './tar'

// Restoring a backup, going back a version, and the copies of the database kept on the way.

const AGE = 'age-encryption.org/v1'

/** Decrypts into `dest`. False when the password is wrong. */
async function decrypt(src: ReadableStream<Uint8Array>, password: string, dest: string) {
  const d = new Decrypter()
  d.addPassphrase(password)
  try {
    await Bun.write(dest, new Response(await d.decrypt(src)))
    return true
  } catch (e) {
    if (errMsg(e).includes('no identity matched')) return false
    // The storage stopped answering, or the disk is full: said as it is, not as a damaged backup.
    if (e instanceof UserError) throw e
    const full = diskFull(dirname(dest), e)
    if (full) throw full
    throw new UserError('The backup is cut short or damaged. Nothing was changed.')
  }
}

/**
 * Finishes a restore cut off while it was put in place, and removes what one cut off before left
 * (Ctrl-C, a crash): copies of opened backups and the half-unpacked `.restore` folder, each holding
 * every key and token in plain. Only for one holding the folder's lock, so none is in use.
 */
export function dropOpened(dataDir: string) {
  putInPlace(dataDir)
  rmSync(join(dataDir, STAGE), { recursive: true, force: true })
  const dir = join(dataDir, 'backups')
  if (!existsSync(dir)) return
  for (const f of readdirSync(dir))
    if (f.startsWith('.open-')) rmSync(join(dir, f), { force: true })
}

/**
 * A backup as a plain tar file, ready to check and restore: a local file, or one fetched from
 * storage by name. An encrypted one opens with the password saved in `here` (opened only when
 * needed), else with `ask`; with neither, `locked` says what to do. Call `done()` after to remove
 * the copy made on the way.
 */
export async function openBackup(
  dataDir: string,
  from: { file: string } | { name: string },
  o: {
    here: () => Instance | null
    ask?: () => Promise<string>
    /** What to do when the saved password does not open it, or (`noPassword`) none is saved. */
    locked: string
    noPassword?: string
  },
): Promise<{ file: string; done: () => void }> {
  const tmp = join(backupsDir(dataDir), `.open-${Date.now()}.tar`)
  const done = () => rmSync(tmp, { force: true })
  try {
    let src: Blob
    let read = (): ReadableStream<Uint8Array> => src.stream()
    if ('file' in from) {
      src = Bun.file(from.file)
      const head = await src
        .slice(0, AGE.length)
        .text()
        .catch((e: { code?: string }) => {
          // As `backup` makes it (only its owner may read it), then copied to another machine.
          if (e?.code !== 'EACCES' && e?.code !== 'EPERM') throw e
          const uid = process.getuid?.()
          throw new UserError(
            `Cannot read ${from.file}. Give ${uid === undefined ? 'this user' : `user ${uid}`} read access to it${uid === 65532 ? ` (on the host, in the file's folder: sudo chown 65532:65532 ${shellArg(basename(from.file))})` : ''}.`,
          )
        })
      if (head !== AGE) return { file: from.file, done }
    } else {
      const inst = o.here()
      if (!inst) throw new UserError('Set up backup storage first')
      src = await remote(inst, from.name)
      read = () => watched(inst, src.stream())
      // Encrypted backups are named .tar.age.
      if (!from.name.endsWith('.age')) {
        await Bun.write(tmp, new Response(read()))
        return { file: tmp, done }
      }
    }
    const inst = o.here()
    const saved = inst ? savedPassword(inst) : undefined
    if (!(saved && (await decrypt(read(), saved, tmp)))) {
      if (!o.ask) throw new UserError(saved ? o.locked : (o.noPassword ?? o.locked))
      if (!(await decrypt(read(), await o.ask(), tmp)))
        throw new UserError('Wrong backup password. Nothing was changed.')
    }
    return { file: tmp, done }
  } catch (e) {
    done()
    throw diskFull(dataDir, e) ?? explain(e)
  }
}

/** backups/ in the data folder, made when missing. */
export function backupsDir(dataDir: string) {
  const dir = join(dataDir, 'backups')
  // Copies of the database hold every saved key.
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

/** Keeps a copy of the database in backups/ as <kind>-<time>.sqlite. */
export function copyDatabase(dataDir: string, db: Database, kind: string, t: number) {
  const file = join(backupsDir(dataDir), `${kind}-${t}.sqlite`)
  try {
    db.query('VACUUM INTO ?').run(file)
    chmodSync(file, 0o600)
  } catch (e: any) {
    // Half a copy (a full disk) is no copy. One never made may not be removable either.
    try {
      rmSync(file, { force: true })
    } catch {}
    // backups/ made by another user (a command run with sudo): that is the folder to fix.
    const code = String(e?.code ?? '')
    if (code.startsWith('SQLITE_CANTOPEN') || ['EACCES', 'EPERM', 'EROFS'].includes(code))
      throw noAccess(`the folder ${dirname(file)}`, e)
    throw diskFull(dirname(file), e) ?? e
  }
  return file
}

/** Removes the copies of a kind older than `file`. */
export function dropOlderCopies(dataDir: string, kind: string, file: string) {
  const dir = backupsDir(dataDir)
  for (const f of readdirSync(dir))
    if (f.startsWith(`${kind}-`) && join(dir, f) !== file) rmSync(join(dir, f), { force: true })
}

const dbFiles = (file: string) => [file, `${file}-wal`, `${file}-shm`]

/**
 * Whether a database file is a sound Wingpost database, and the migrations it has that `known`
 * lacks (it was made by a newer version).
 */
function inspect(file: string, known: string[], readonly = false) {
  let db: Database | undefined
  try {
    db = new Database(file, { readonly })
    const ours = db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_migrations'")
      .get()
    const ok = ours && isSound(db)
    if (!ok) return { sound: false, newer: [] }
    const ids = db.query<{ id: string }, []>('SELECT id FROM _migrations').all()
    return { sound: true, newer: ids.map((r) => r.id).filter((id) => !known.includes(id)) }
  } catch (e: any) {
    // A full disk or a file that cannot be read is not damage: say so rather than set it aside.
    if (!/^SQLITE_(CORRUPT|NOTADB)/.test(e?.code ?? '')) throw e
    return { sound: false, newer: [] }
  } finally {
    db?.close()
  }
}

/**
 * Keeps a copy of the current database as backups/<kind>-<t>.sqlite, before another replaces it. Of
 * a damaged one the files are copied as they are, to backups/damaged-<t>.sqlite, and null is
 * returned (nothing in it can be used).
 */
function keepCopy(dataDir: string, kind: string, t: number): string | null {
  const current = join(dataDir, BRAND.dbFile)
  if (!existsSync(current)) return null
  if (!inspect(current, [], true).sound) {
    const to = join(backupsDir(dataDir), `damaged-${t}.sqlite`)
    for (const [i, f] of dbFiles(current).entries())
      if (existsSync(f)) copyFileSync(f, dbFiles(to)[i])
    return null
  }
  const db = openDatabase(current)
  try {
    const kept = copyDatabase(dataDir, db, kind, t)
    dropOlderCopies(dataDir, kind, kept)
    return kept
  } finally {
    db.close()
  }
}

/** Moves a database over the current one, which is never missing in between. */
function replaceDatabase(dataDir: string, file: string) {
  const [current, ...logs] = dbFiles(join(dataDir, BRAND.dbFile))
  for (const f of logs) rmSync(f, { force: true })
  renameSync(file, current)
}

/**
 * How many photos and videos a backup needs that are not here: a stored backup only names them, and
 * they are beside it in the storage.
 */
export function filesToGet(dataDir: string, file: string, known: string[], name: string) {
  checkBackup(dataDir, file, known, name)
  return notHere(dataDir, readNeeds(file)).length
}

/**
 * Gets those, from `place` or the storage the backup itself was made to. Returns how many are not
 * there any more. Nothing is changed here until the backup is restored.
 */
export async function getFiles(dataDir: string, file: string, place: Place | null) {
  try {
    const c = place ?? placeIn(dataDir, file)
    return await fetchFiles({ upstreamTimeoutMs: 120_000 }, c, dataDir, readNeeds(file))
  } catch (e) {
    throw diskFull(dataDir, e) ?? explain(e)
  }
}

/** The storage in a backup's own settings: a new server has none yet. */
function placeIn(dataDir: string, file: string): Place {
  const copy = join(backupsDir(dataDir), `.open-${Date.now()}.sqlite`)
  try {
    extractTo(
      file,
      indexTar(file).find((e) => e.name === BRAND.dbFile)!,
      copy,
      0o600,
    )
    using db = new Database(copy)
    const read = <T>(table: string, column: string, name: string): T | undefined => {
      const row = db
        .query<{ value: string }, [string]>(`SELECT value FROM ${table} WHERE ${column} = ?`)
        .get(name)
      return row ? JSON.parse(row.value) : undefined
    }
    const st = read<Storage>('settings', 'key', 'backupStorage')
    const secret = read<string>('secrets', 'name', SECRET)
    if (!st || !secret) throw new UserError('This backup does not say which storage it was in.')
    return { s3: client(st, secret), prefix: st.prefix }
  } finally {
    for (const f of dbFiles(copy)) rmSync(f, { force: true })
  }
}

/** What a backup may put back: the database, media files, and the key of a backup made before plain secrets. Nothing else, nothing outside the folder. */
function restorable(name: string): boolean {
  if (
    name.startsWith('/') ||
    name.includes('\\') ||
    name.split('/').some((p) => p === '..' || p === '')
  )
    return false
  return name === BRAND.dbFile || name === 'secret.key' || name.startsWith('media/')
}

/**
 * Checks a backup tar before anything is touched: it must hold a sound Wingpost database that this
 * version can open. Returns the entries a restore puts back.
 */
function checkBackup(dataDir: string, file: string, known: string[], name: string) {
  const damaged = () =>
    new UserError(`${name} is not a ${BRAND.name} backup or is damaged. Nothing was changed.`)
  let entries
  try {
    entries = indexTar(file).filter((e) => restorable(e.name))
  } catch {
    throw damaged()
  }
  const dbEntry = entries.find((e) => e.name === BRAND.dbFile)
  if (!dbEntry)
    throw new UserError(`${name} does not contain ${BRAND.dbFile}. Nothing was changed.`)
  const check = join(backupsDir(dataDir), `.open-${Date.now()}.sqlite`)
  let found
  try {
    extractTo(file, dbEntry, check)
    found = inspect(check, known)
  } catch (e) {
    throw diskFull(dataDir, e) ?? damaged()
  } finally {
    for (const f of dbFiles(check)) rmSync(f, { force: true })
  }
  if (!found.sound) throw damaged()
  if (found.newer.length)
    throw new UserError(
      `This backup was made by a newer ${BRAND.name}. Upgrade first, then restore it. Nothing was changed.`,
    )
  return entries
}

const NOTE = 'restored.json'
/** `access`: the database replaced, whose sign-ins stay (null: sign everyone out). */
type RestoreNote = {
  name: string
  by?: string
  failed?: string
  access?: string | null
  /** Photos and videos the storage no longer had. */
  lost?: number
}

/**
 * A restore put in place but not started yet: the database here is that backup's, with nobody
 * signed in, and who could sign in before is in the copy its note names. A second restore or a
 * rollback keeps that copy, not this one. Also drops a restore staged from Settings: the newer one
 * asked for wins.
 */
function waiting(dataDir: string): { access: string | null } | null {
  rmSync(join(backupsDir(dataDir), PENDING), { force: true })
  rmSync(join(backupsDir(dataDir), `${PENDING}.json`), { force: true })
  try {
    const n: RestoreNote = JSON.parse(readFileSync(join(backupsDir(dataDir), NOTE), 'utf8'))
    return n.failed || n.access === undefined ? null : { access: accessFile(dataDir, n.access) }
  } catch {
    return null
  }
}
/** Kept as a name in backups/, so the folder can move (into Docker, say) before the start. */
const accessFile = (dataDir: string, access: string | null) =>
  access && join(backupsDir(dataDir), basename(access))

/**
 * Replaces the data folder contents with a backup tar. Run only while the server is stopped.
 * The backup's database is checked before anything is touched, and the current database is
 * kept as backups/pre-restore-<time>.sqlite. A backup from before plain secrets may hold
 * secret.key; the next start opens its secrets with it. Sign-ins and agent tokens stay as they
 * are (`keepAccess`, at the next start: once an older backup is upgraded, every column lines up).
 * `note` is logged then.
 */
export function restoreBackup(
  dataDir: string,
  file: string,
  known: string[],
  note: RestoreNote,
): { kept: string | null } {
  const entries = checkBackup(dataDir, file, known, note.name)
  // Unpacked inside the data folder first: if that fails (a full disk), nothing here has changed.
  const stage = join(dataDir, STAGE)
  const ready = join(stage, NOTE)
  rmSync(stage, { recursive: true, force: true })
  try {
    mkdirSync(join(stage, 'media'), { recursive: true })
    for (const e of entries) {
      const p = join(stage, e.name)
      mkdirSync(dirname(p), { recursive: true })
      extractTo(file, e, p, e.name === 'secret.key' || e.name === BRAND.dbFile ? 0o600 : undefined)
    }
    // What the backup only names is here already (`getFiles`), or the storage lost it.
    for (const { file: f } of readNeeds(file).files) {
      const from = findHere(dataDir, f)
      if (!from) continue
      const to = join(stage, 'media', f)
      mkdirSync(dirname(to), { recursive: true })
      try {
        linkSync(from, to)
      } catch {
        copyFileSync(from, to) // a disk without links
      }
    }
    const had = existsSync(join(dataDir, BRAND.dbFile))
    // Until the next start, nobody signs in with the backup's sign-ins.
    if (had) {
      const db = openDatabase(join(stage, BRAND.dbFile))
      try {
        keepAccess(db, null)
      } finally {
        db.close()
      }
    }
    const before = file === join(backupsDir(dataDir), PENDING) ? null : waiting(dataDir)
    const kept = before ? before.access : keepCopy(dataDir, 'pre-restore', Date.now())
    // The note says all is ready: stopped before it, nothing has changed; after it, the next start
    // finishes the restore.
    writeFileSync(
      `${ready}.part`,
      JSON.stringify(had ? { ...note, access: kept && basename(kept) } : note),
    )
    renameSync(`${ready}.part`, ready)
    putInPlace(dataDir)
    dropFetched(dataDir)
    return { kept }
  } catch (e) {
    throw diskFull(dataDir, e) ?? e
  } finally {
    if (!existsSync(ready)) rmSync(stage, { recursive: true, force: true })
  }
}

const dropFetched = (dataDir: string) =>
  rmSync(join(dataDir, FETCHED), { recursive: true, force: true })

/** Where a backup is unpacked, in the data folder. */
const STAGE = '.restore'

/**
 * Moves an unpacked backup into place, once its note says it is ready. Each step is a rename, and
 * one already done is skipped, so a restore stopped here goes on at the next start.
 */
function putInPlace(dataDir: string) {
  const at = (name: string) => join(dataDir, STAGE, name)
  if (!existsSync(at(NOTE))) return
  const backups = backupsDir(dataDir)
  // Restored now: the next start must not do it again, over its copy of the data from before.
  for (const f of [PENDING, `${PENDING}.json`]) rmSync(join(backups, f), { force: true })
  if (existsSync(at(BRAND.dbFile))) replaceDatabase(dataDir, at(BRAND.dbFile))
  if (existsSync(at('secret.key'))) renameSync(at('secret.key'), join(dataDir, 'secret.key'))
  if (existsSync(at('media'))) {
    // The old media goes with the stage after: a large library takes a while to delete.
    const media = join(dataDir, 'media')
    if (existsSync(at('.old-media'))) rmSync(media, { recursive: true, force: true })
    else if (existsSync(media)) renameSync(media, at('.old-media'))
    renameSync(at('media'), media)
  }
  renameSync(at(NOTE), join(backups, NOTE))
}

/**
 * Who can sign in is not part of a restore: sign-ins, agent tokens and sign-in codes stay as they
 * are now, so a revoked one stays revoked and the person restoring stays signed in. Only columns
 * both databases have are copied; if that fails, or the database here was damaged, everyone is
 * signed out (never the backup's: a revoked one would work again). Only a restore into an empty
 * folder takes the backup's.
 * Nor is the backup setup, once there is one: its storage, keys, password and schedule stay as
 * they are now, so restoring an older backup never turns encryption off or brings back an old key.
 * Nor are the app's `keep` settings (what agents may do), so a blocked tool stays blocked.
 */
function keepAccess(db: Database, from: string | null, keep: string[] = []) {
  const tables = ['sessions', 'api_tokens', 'access_codes']
  const clear = () => tables.forEach((t) => db.run(`DELETE FROM main."${t}"`))
  if (!from) return clear()
  db.run('ATTACH ? AS now', [from])
  /** Copies table `t` over from the replaced database, in the columns both have. */
  const carry = (t: string) => {
    const cols = db
      .query<{ name: string }, [string]>(
        "SELECT name FROM pragma_table_info(?1) WHERE name IN (SELECT name FROM pragma_table_info(?1, 'now'))",
      )
      .all(t)
      .map((c) => `"${c.name}"`)
      .join(', ')
    if (cols) db.run(`INSERT INTO main."${t}" (${cols}) SELECT ${cols} FROM now."${t}"`)
  }
  try {
    db.transaction(() => {
      clear()
      tables.forEach(carry)
    })()
  } catch {
    clear() // the two don't line up: sign in again with a new code
  }
  // The activity log goes on: a restore never takes back the record of what happened since.
  try {
    db.transaction(() => {
      db.run('DELETE FROM main.audit')
      carry('audit')
    })()
  } catch {
    // A replaced database without a log keeps the backup's.
  }
  // The address the server is at now, not the one it had then.
  keep = [...keep, 'publicUrl']
  try {
    const keys = keep.map(() => '?').join(', ')
    db.transaction(() => {
      db.run(`DELETE FROM main.settings WHERE key IN (${keys})`, keep)
      db.run(
        `INSERT INTO main.settings (key, value) SELECT key, value FROM now.settings WHERE key IN (${keys})`,
        keep,
      )
    })()
  } catch {
    // An old backup laid out differently keeps its own.
  }
  try {
    db.transaction(() => {
      if (!db.query("SELECT 1 FROM now.settings WHERE key = 'backupStorage'").get()) return
      const keys = `'backupStorage', 'backupSchedule', 'backupStatus', 'backupsMade'`
      const names = `'${SECRET}', '${PASSWORD}', '${FILES_KEY}'`
      db.run('DELETE FROM main.stored_files')
      carry('stored_files')
      db.run(`DELETE FROM main.settings WHERE key IN (${keys})`)
      db.run(
        `INSERT INTO main.settings (key, value) SELECT key, value FROM now.settings WHERE key IN (${keys})`,
      )
      db.run(`DELETE FROM main.secrets WHERE name IN (${names})`)
      db.run(
        `INSERT INTO main.secrets (name, value, updated_at) SELECT name, value, updated_at FROM now.secrets WHERE name IN (${names})`,
      )
    })()
  } catch {
    // An old backup laid out differently keeps its own backup setup.
  } finally {
    db.run('DETACH now')
  }
}

/**
 * The Activity line for the last restore (the restored database has no record of it), whether it
 * was restored, and the copy of the database it replaced, if there is one. Run after migrations: it puts back who could sign in before. Until
 * `dropRestoreNote`, a start stopped halfway does all this again.
 */
export function restoreNote(
  dataDir: string,
  db: Database,
  keep?: string[],
): { text: string; restored: boolean; replaced: string | null } | null {
  const f = join(dataDir, 'backups', NOTE)
  if (!existsSync(f)) return null
  try {
    const n: RestoreNote = JSON.parse(readFileSync(f, 'utf8'))
    const access = accessFile(dataDir, n.access ?? null)
    const replaced = access && existsSync(access) ? access : null
    if (n.access !== undefined) keepAccess(db, replaced, keep)
    if (n.failed)
      return {
        text: `Could not restore ${n.name}: ${n.failed.replace(/\.$/, '')}.`,
        restored: false,
        replaced,
      }
    const text =
      (n.by
        ? `Restored ${n.name}, asked by ${n.by}.`
        : `Restored ${n.name} from the command line.`) +
      (n.lost ? ` Photos and videos the storage no longer had: ${n.lost}.` : '')
    return { text, restored: true, replaced }
  } catch {
    dropRestoreNote(dataDir)
    return null
  }
}

export const dropRestoreNote = (dataDir: string) =>
  rmSync(join(dataDir, 'backups', NOTE), { force: true })

/** The copy made before an upgrade, named by when it was made (epoch ms). */
const COPY = /^pre-migrate-(\d+)\.sqlite$/

/**
 * The copy `rollback` would put back, and when it was made. Throws, saying what to do instead,
 * when there is none, it is damaged, or there is nothing to undo.
 */
export function rollbackCopy(dataDir: string, known: string[]): { file: string; copiedAt: Date } {
  const dir = backupsDir(dataDir)
  const copy = readdirSync(dir)
    .filter((f) => COPY.test(f))
    .toSorted()
    .at(-1)
  if (!copy)
    throw new Error(
      `There is no copy from before an upgrade in ${dir}. Restore a backup instead: ${BRAND.bin} restore`,
    )
  // A version that opens the folder as it is has no upgrade to undo: the copy may be months old.
  const current = join(dataDir, BRAND.dbFile)
  const now = inspect(current, known, true)
  if (now.sound && !now.newer.length)
    throw new Error(
      `${BRAND.name} ${BRAND.version} already opens this data folder: there is no upgrade to undo. Run rollback with the older version you want to go back to.`,
    )
  const file = join(dir, copy)
  const { sound, newer } = inspect(file, known, true)
  if (!sound) throw new Error(`${file} is damaged. Restore a backup instead: ${BRAND.bin} restore`)
  if (newer.length)
    throw new Error(
      `The copy from before the last upgrade needs a newer ${BRAND.name} too (${newer.join(', ')}). Roll back with that version instead, or restore a backup: ${BRAND.bin} restore`,
    )
  return { file, copiedAt: new Date(Number(copy.match(COPY)![1])) }
}

/**
 * Puts back the copy of the database made before the last upgrade, so an older version can run
 * again. Run it with the older version, while the server is stopped. The database it replaces is
 * kept as backups/pre-rollback-<time>.sqlite. Sign-ins and agent tokens stay as they are now.
 */
export function rollback(
  dataDir: string,
  known: string[],
): { copiedAt: Date; kept: string | null } {
  const dir = backupsDir(dataDir)
  const { file, copiedAt } = rollbackCopy(dataDir, known)
  const current = join(dataDir, BRAND.dbFile)
  // Made ready beside it first: if that fails (a full disk), the current database stays.
  const next = `${current}.rollback`
  copyFileSync(file, next)
  const db = openDatabase(next)
  try {
    keepAccess(db, null)
  } finally {
    db.close()
  }
  // Like a restore: the next start puts back who can sign in now, pauses the queue and logs it. The
  // note goes before the swap: a rollback cut short after that is refused on a second try (nothing
  // left to undo).
  const before = waiting(dataDir)
  const kept = before ? before.access : keepCopy(dataDir, 'pre-rollback', Date.now())
  const note: RestoreNote = {
    name: `the database from before the upgrade (${copiedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC)`,
    access: kept && basename(kept),
  }
  writeFileSync(join(dir, NOTE), JSON.stringify(note))
  replaceDatabase(dataDir, next)
  // Versions before plain secrets need the key that sealed them (kept by the upgrade).
  const key = join(dir, 'secret.key')
  if (existsSync(key) && !existsSync(join(dataDir, 'secret.key')))
    copyFileSync(key, join(dataDir, 'secret.key'))
  rmSync(file)
  return { copiedAt, kept }
}

const PENDING = 'restore-pending.tar'

/**
 * Restore from Settings while running: fetches a stored backup, or takes a file sent from the
 * browser, opens it with the saved password or the one given, checks it, and leaves it in backups/
 * for the next start. The caller then restarts the server, and `applyPendingRestore` puts it in
 * place before the database opens.
 */
export async function stageRestore(
  inst: Instance,
  { name, file, password }: { name: string; file?: string; password?: string },
  known: string[],
  actor: Actor | null,
) {
  const b = await openBackup(inst.dataDir, file ? { file } : { name }, {
    here: () => inst,
    ask: password ? () => Promise.resolve(password) : undefined,
    locked: 'This backup needs a password other than the one saved here. Enter it.',
    noPassword: 'This backup is encrypted. Enter its password.',
  })
  let opened = b.file
  try {
    if (opened === file) {
      // Unfinished uploads are swept up after an hour, and getting the photos can take longer.
      opened = join(backupsDir(inst.dataDir), `.open-${Date.now()}-sent.tar`)
      renameSync(file, opened)
    }
    // A file may come from a server with a storage of its own: the backup says which.
    const lost = filesToGet(inst.dataDir, opened, known, name)
      ? await getFiles(inst.dataDir, opened, file ? null : connect(inst))
      : 0
    stillSignedIn(inst, actor)
    const dir = backupsDir(inst.dataDir)
    writeFileSync(
      join(dir, `${PENDING}.json`),
      JSON.stringify({ name, by: actor?.name ?? 'Someone', lost } satisfies RestoreNote),
    )
    renameSync(opened, join(dir, PENDING))
    if (file) rmSync(file, { force: true })
  } finally {
    b.done()
    if (file) rmSync(opened, { force: true })
  }
}

/**
 * Puts a restore staged from Settings in place, before the database opens. Returns why it could not,
 * with nothing changed; one that stops half way throws, as neither the old data nor the new is whole.
 */
export function applyPendingRestore(dataDir: string, known: string[]): string | null {
  const file = join(dataDir, 'backups', PENDING)
  // Left by a restore that was given up.
  if (!existsSync(file)) return (dropFetched(dataDir), null)
  const meta = `${file}.json`
  let note: RestoreNote = { name: 'a backup', by: 'Someone' }
  try {
    note = JSON.parse(readFileSync(meta, 'utf8'))
  } catch {}
  try {
    restoreBackup(dataDir, file, known, note)
    return null
  } catch (e) {
    if (existsSync(join(dataDir, STAGE, NOTE))) throw e
    // Said in Activity at this start, else the page reloads to the old data without a word.
    try {
      writeFileSync(join(dataDir, 'backups', NOTE), JSON.stringify({ ...note, failed: errMsg(e) }))
    } catch {}
    return errMsg(e)
  } finally {
    rmSync(file, { force: true })
    rmSync(meta, { force: true })
  }
}
