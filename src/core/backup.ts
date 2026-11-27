import { Database } from 'bun:sqlite'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

import { Decrypter, Encrypter } from 'age-encryption'
import { S3Client } from 'bun'

import { BRAND } from '../brand'
import { openDatabase } from './db'
import { errMsg, httpUrl, UserError } from './errors'
import { listFiles } from './files'
import type { Instance } from './instance'
import { extractTo, indexTar, type TarSource, tarStream } from './tar'
import { shift } from './time'

// Backups go to S3-compatible storage as tar files: plain, or encrypted when a backup password is
// set (age format, so the `age` tool can open them too). They hold the database (with saved keys
// and tokens, so a restore needs no reconnecting) and media. Locally there is only `backups/`:
// the last copy of the database made before an upgrade, a restore or a rollback, and a restore
// staged from Settings until the next start.

export type Storage = {
  endpoint: string
  bucket: string
  region: string
  /** Folder in the bucket: '' or ending in '/'. */
  prefix: string
  accessKeyId: string
}
/** `every` is in hours; 0 means only when someone clicks Back up now. */
export type Schedule = { every: 0 | 6 | 12 | 24 | 168; keep: number }
export type RemoteBackup = { name: string; size: number; createdAt: Date }
export type BackupStatus = {
  last: { name: string; size: number; at: Date } | null
  error: { message: string; at: Date } | null
}

const SECRET = 'backup.secretAccessKey'
const PASSWORD = 'backup.password'
const NAME = new RegExp(`^${BRAND.bin}-\\d{8}-\\d{6}\\.tar(\\.age)?$`)
// 64 MB of memory and about half a second: fine for a small server, still slow to guess.
const SCRYPT_LOG_N = 16

const stamp = (t: Date) => t.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')

/** The database (a consistent copy taken now) and media, as a tar stream. */
export function backupTar(inst: Instance): ReadableStream<Uint8Array> {
  const entries: TarSource[] = [{ name: BRAND.dbFile, data: inst.sqlite.serialize() }]
  for (const f of listFiles(inst.files.root))
    entries.push({ name: `media/${f}`, file: join(inst.files.root, f) })
  return tarStream(entries)
}

// ---- Settings ----

export function storage(inst: Instance): Storage | null {
  return inst.settings.get<Storage | null>('backupStorage', null)
}

export function schedule(inst: Instance): Schedule {
  return { every: 24, keep: 14, ...inst.settings.get('backupSchedule', {}) }
}

export function status(inst: Instance): BackupStatus {
  const s = inst.settings.get<{ last?: any; error?: any }>('backupStatus', {})
  return {
    last: s.last ? { ...s.last, at: new Date(s.last.at) } : null,
    error: s.error ? { ...s.error, at: new Date(s.error.at) } : null,
  }
}

/**
 * When the next automatic backup is due: null when they are off or there is no storage. The
 * hourly check makes it within half an hour of this time, or at once if it has passed.
 */
export function nextAt(inst: Instance): Date | null {
  const { every } = schedule(inst)
  if (!every || !storage(inst)) return null
  const last = status(inst).last
  return last ? shift(last.at, every * 3600_000) : inst.now()
}

function setStatus(inst: Instance, s: BackupStatus) {
  inst.settings.set('backupStatus', {
    last: s.last && { ...s.last, at: s.last.at.getTime() },
    error: s.error && { ...s.error, at: s.error.at.getTime() },
  })
}

/** The backup password saved here, for `restore` to try first. */
export const savedPassword = (inst: Instance) => inst.secrets.get<string>(PASSWORD)

/** What the screen may show: never the secret key or the password, only when they were saved. */
export function describeStorage(inst: Instance) {
  return {
    storage: storage(inst),
    secretUpdatedAt: inst.secrets.updatedAt(SECRET),
    passwordUpdatedAt: inst.secrets.updatedAt(PASSWORD),
  }
}

export type StorageInput = Storage & {
  secretAccessKey?: string
  /** Optional: new backups are encrypted with it. */
  password?: string
  /** Stop encrypting new backups. */
  clearPassword?: boolean
}

/** Checks the storage works (writes, reads and deletes a small file), then saves it. An empty secret keeps the saved one. */
export async function saveStorage(inst: Instance, input: StorageInput): Promise<Storage> {
  const endpoint = input.endpoint.trim().replace(/\/+$/, '')
  if (!httpUrl(endpoint))
    throw new UserError('Enter the endpoint as a full URL, like https://s3.us-east-1.amazonaws.com')
  const prefix = input.prefix.trim().replace(/^\/+|\/+$/g, '')
  const st: Storage = {
    endpoint,
    bucket: input.bucket.trim(),
    region: input.region.trim(),
    prefix: prefix ? `${prefix}/` : '',
    accessKeyId: input.accessKeyId.trim(),
  }
  if (!st.bucket || !st.accessKeyId) throw new UserError('Enter the bucket and access key ID')
  const secret = input.secretAccessKey?.trim() || inst.secrets.get<string>(SECRET)
  if (!secret) throw new UserError('Enter the secret access key')
  if (input.password && input.password.length < 10)
    throw new UserError('Use a backup password of at least 10 characters, or leave it empty')
  await check(client(st, secret), st.prefix)
  inst.settings.set('backupStorage', st)
  if (input.secretAccessKey?.trim()) inst.secrets.set(SECRET, secret)
  if (input.password) inst.secrets.set(PASSWORD, input.password)
  else if (input.clearPassword) inst.secrets.delete(PASSWORD)
  return st
}

export function removeStorage(inst: Instance) {
  inst.settings.delete('backupStorage')
  inst.secrets.delete(SECRET)
  inst.secrets.delete(PASSWORD)
  setStatus(inst, { last: null, error: null })
}

export function saveSchedule(inst: Instance, s: Schedule) {
  inst.settings.set('backupSchedule', s)
}

function client(st: Storage, secretAccessKey: string) {
  return new S3Client({
    endpoint: st.endpoint,
    bucket: st.bucket,
    region: st.region || 'auto',
    accessKeyId: st.accessKeyId,
    secretAccessKey,
  })
}

function connect(inst: Instance) {
  const st = storage(inst)
  const secret = inst.secrets.get<string>(SECRET)
  if (!st || !secret) throw new UserError('Set up backup storage first')
  return { s3: client(st, secret), prefix: st.prefix, password: inst.secrets.get<string>(PASSWORD) }
}

/** S3 errors are terse codes; say what to fix. */
function explain(e: unknown): UserError {
  if (e instanceof UserError) return e
  const code = (e as { code?: string })?.code ?? ''
  const msg = errMsg(e)
  const hint: Record<string, string> = {
    NoSuchBucket: 'The bucket does not exist. Check its name and the endpoint.',
    InvalidAccessKeyId: 'The access key ID is not valid.',
    SignatureDoesNotMatch: 'The secret access key does not match the access key ID.',
    AccessDenied: 'Access denied. Give the key permission to read, write, list and delete.',
    ConnectionRefused: 'Could not reach the endpoint.',
  }
  const err = new UserError(hint[code] ?? (code && code !== msg ? `${msg} (${code})` : msg))
  err.cause = e
  return err
}

async function check(s3: S3Client, prefix: string) {
  const key = `${prefix}.${BRAND.bin}-test`
  try {
    await s3.write(key, 'ok')
    if ((await s3.file(key).text()) !== 'ok') throw new Error('The storage gave back other data')
    await s3.list({ prefix, maxKeys: 1 })
    await s3.delete(key)
  } catch (e) {
    throw explain(e)
  }
}

export async function testStorage(inst: Instance) {
  const c = connect(inst)
  await check(c.s3, c.prefix)
}

// ---- Backing up ----

export async function listRemote(inst: Instance): Promise<RemoteBackup[]> {
  const c = connect(inst)
  const out: RemoteBackup[] = []
  try {
    let token: string | undefined
    do {
      const r = await c.s3.list({ prefix: c.prefix, continuationToken: token })
      for (const o of r.contents ?? []) {
        const name = o.key.slice(c.prefix.length)
        if (NAME.test(name))
          out.push({
            name,
            size: o.size ?? 0,
            createdAt: o.lastModified ? new Date(o.lastModified) : new Date(0),
          })
      }
      token = r.isTruncated ? r.nextContinuationToken : undefined
    } while (token)
  } catch (e) {
    throw explain(e)
  }
  // Names carry the time, so they sort newest first.
  return out.toSorted((a, b) => b.name.localeCompare(a.name))
}

/** Streams a fresh backup (encrypted on the fly when a password is set) into storage, then deletes all but the newest `keep`. */
export async function backUp(inst: Instance): Promise<RemoteBackup> {
  const t = inst.now()
  try {
    const c = connect(inst)
    const name = `${BRAND.bin}-${stamp(t)}.tar${c.password ? '.age' : ''}`
    let body = backupTar(inst)
    if (c.password) {
      const e = new Encrypter()
      e.setPassphrase(c.password)
      e.setScryptWorkFactor(SCRYPT_LOG_N)
      body = await e.encrypt(body)
    }
    // A multipart upload, so a large media library never has to fit in memory.
    const w = c.s3.file(c.prefix + name).writer({ partSize: 8 * 1024 * 1024, retry: 3 })
    let size = 0
    for await (const chunk of body) {
      size += chunk.length
      await w.write(chunk)
    }
    await w.end()
    const keep = schedule(inst).keep
    for (const old of (await listRemote(inst)).slice(keep))
      await c.s3.delete(c.prefix + old.name).catch(() => {})
    setStatus(inst, { last: { name, size, at: t }, error: null })
    return { name, size, createdAt: t }
  } catch (err) {
    const e = explain(err)
    setStatus(inst, { ...status(inst), error: { message: e.message, at: t } })
    throw e
  }
}

/** Downloads a backup from storage as it is stored (encrypted or not). */
export async function fetchRemote(inst: Instance, name: string, dest: string) {
  if (!NAME.test(name)) throw new Error(`${name} is not a ${BRAND.name} backup name`)
  const c = connect(inst)
  try {
    if (!(await c.s3.exists(c.prefix + name)))
      throw new Error(`${name} is not in the backup storage`)
    await Bun.write(dest, c.s3.file(c.prefix + name))
  } catch (e) {
    throw explain(e)
  }
}

const AGE = 'age-encryption.org/v1'

export async function isEncrypted(file: string): Promise<boolean> {
  return (await Bun.file(file).slice(0, AGE.length).text()) === AGE
}

export async function decryptTo(src: ReadableStream<Uint8Array>, password: string, dest: string) {
  const d = new Decrypter()
  d.addPassphrase(password)
  try {
    await Bun.write(dest, new Response(await d.decrypt(src)))
  } catch (e) {
    rmSync(dest, { force: true })
    if ((e as Error)?.message?.includes('no identity matched'))
      throw new Error('Wrong backup password. Nothing was changed.', { cause: e })
    throw e
  }
}

// ---- Restoring and safety copies ----

/** Keeps a copy of the database in backups/ as <kind>-<time>.sqlite, and only the newest of each kind. */
export function safetyCopy(
  dataDir: string,
  db: { query: (s: string) => any },
  kind: string,
  t: number,
) {
  const dir = join(dataDir, 'backups')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${kind}-${t}.sqlite`)
  db.query('VACUUM INTO ?').run(file)
  for (const f of readdirSync(dir))
    if (f.startsWith(`${kind}-`) && f !== `${kind}-${t}.sqlite`)
      rmSync(join(dir, f), { force: true })
  return file
}

const dbFiles = (file: string) => [file, `${file}-wal`, `${file}-shm`]
const intact = (db: Database) =>
  db.query<{ quick_check: string }, []>('PRAGMA quick_check').get()?.quick_check === 'ok'
/** Migrations a database has that this version does not know: it was made by a newer one. */
const newerThan = (db: Database, known: string[]) =>
  db
    .query<{ id: string }, []>('SELECT id FROM _migrations')
    .all()
    .map((r) => r.id)
    .filter((id) => !known.includes(id))

/** Keeps the current database as backups/<kind>-<t>.sqlite and removes it from the data folder. */
function setAside(dataDir: string, kind: string, t: number): string | null {
  const current = join(dataDir, BRAND.dbFile)
  let kept: string | null = null
  if (existsSync(current)) {
    const db = openDatabase(current)
    try {
      kept = safetyCopy(dataDir, db, kind, t)
    } finally {
      db.close()
    }
  }
  for (const f of dbFiles(current)) rmSync(f, { force: true })
  return kept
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
 * Checks a backup tar before anything is touched: it must hold a sound Wingpost database, and
 * (when `known` is given) one this version can open. Returns the entries a restore puts back.
 */
function checkBackup(dataDir: string, file: string, known?: string[]) {
  const damaged = () =>
    new Error(`${file} is not a ${BRAND.name} backup or is damaged. Nothing was changed.`)
  let entries
  try {
    entries = indexTar(file).filter((e) => restorable(e.name))
  } catch {
    throw damaged()
  }
  const dbEntry = entries.find((e) => e.name === BRAND.dbFile)
  if (!dbEntry) throw new Error(`${file} does not contain ${BRAND.dbFile}`)
  mkdirSync(join(dataDir, 'backups'), { recursive: true })
  const check = join(dataDir, 'backups', `.restore-${Date.now()}.sqlite`)
  let newer: string[] = []
  try {
    extractTo(file, dbEntry, check)
    const db = openDatabase(check)
    try {
      const ours = db
        .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_migrations'")
        .get()
      if (!intact(db) || !ours) throw new Error('bad')
      if (known) newer = newerThan(db, known)
    } finally {
      db.close()
    }
  } catch {
    throw damaged()
  } finally {
    for (const f of dbFiles(check)) rmSync(f, { force: true })
  }
  if (newer.length)
    throw new Error(
      `This backup was made by a newer ${BRAND.name}. Upgrade first, then restore it. Nothing was changed.`,
    )
  return entries
}

/**
 * Replaces the data folder contents with a backup tar. Run only while the server is stopped.
 * The backup's database is checked before anything is touched, and the current database is
 * kept as backups/pre-restore-<time>.sqlite. A backup from before plain secrets may hold
 * secret.key; the next start opens its secrets with it.
 */
export function restoreBackup(dataDir: string, file: string): { kept: string | null } {
  const entries = checkBackup(dataDir, file)
  const kept = setAside(dataDir, 'pre-restore', Date.now())
  rmSync(join(dataDir, 'media'), { recursive: true, force: true })
  for (const e of entries) {
    const p = join(dataDir, e.name)
    mkdirSync(dirname(p), { recursive: true })
    extractTo(file, e, p, e.name === 'secret.key' ? 0o600 : undefined)
  }
  openDatabase(join(dataDir, BRAND.dbFile)).close()
  return { kept }
}

/** The copy made before an upgrade, named by when it was made (epoch ms). */
const COPY = /^pre-migrate-(\d+)\.sqlite$/

/**
 * Puts back the copy of the database made before the last upgrade, so an older version can run
 * again. Run it with the older version, while the server is stopped. The database it replaces is
 * kept as backups/pre-rollback-<time>.sqlite.
 */
export function rollback(
  dataDir: string,
  known: string[],
): { copiedAt: Date; kept: string | null } {
  const dir = join(dataDir, 'backups')
  const copy = (existsSync(dir) ? readdirSync(dir) : [])
    .filter((f) => COPY.test(f))
    .toSorted()
    .at(-1)
  if (!copy)
    throw new Error(
      `There is no copy from before an upgrade in ${dir}. Restore a backup instead: ${BRAND.bin} restore`,
    )
  const file = join(dir, copy)
  const check = new Database(file, { readonly: true })
  let newer: string[]
  try {
    if (!intact(check))
      throw new Error(`${file} is damaged. Restore a backup instead: ${BRAND.bin} restore`)
    newer = newerThan(check, known)
  } finally {
    check.close()
  }
  if (newer.length)
    throw new Error(
      `The copy from before the last upgrade needs a newer ${BRAND.name} too (${newer.join(', ')}). Run rollback with that version first.`,
    )
  const current = join(dataDir, BRAND.dbFile)
  const kept = setAside(dataDir, 'pre-rollback', Date.now())
  copyFileSync(file, current)
  // Versions before plain secrets need the key that sealed them (kept by the upgrade).
  const key = join(dir, 'secret.key')
  if (existsSync(key) && !existsSync(join(dataDir, 'secret.key')))
    copyFileSync(key, join(dataDir, 'secret.key'))
  rmSync(file)
  return { copiedAt: new Date(Number(copy.match(COPY)![1])), kept }
}

const PENDING = 'restore-pending.tar'

/**
 * Restore from Settings while running: fetches a stored backup, opens it with the saved
 * password, checks it, and leaves it in backups/ for the next start. The caller then restarts
 * the server, and `applyPendingRestore` puts it in place before the database opens.
 */
export async function stageRestore(inst: Instance, name: string, known: string[], by: string) {
  const dir = join(inst.dataDir, 'backups')
  mkdirSync(dir, { recursive: true })
  const raw = join(dir, `.fetch-${Date.now()}`)
  const plain = `${raw}.tar`
  try {
    await fetchRemote(inst, name, raw)
    let file = raw
    if (await isEncrypted(raw)) {
      const password = savedPassword(inst)
      const fail = () =>
        new Error(
          'This backup needs a password other than the one saved here. Restore it with the command below.',
        )
      if (!password) throw fail()
      await decryptTo(Bun.file(raw).stream(), password, plain).catch(() => {
        throw fail()
      })
      file = plain
    }
    checkBackup(inst.dataDir, file, known)
    renameSync(file, join(dir, PENDING))
    await Bun.write(join(dir, `${PENDING}.json`), JSON.stringify({ name, by }))
  } finally {
    rmSync(raw, { force: true })
    rmSync(plain, { force: true })
  }
}

/** Puts a restore staged from Settings in place. Returns what was restored, for the activity log. */
export function applyPendingRestore(dataDir: string): { name: string; by: string } | null {
  const file = join(dataDir, 'backups', PENDING)
  if (!existsSync(file)) return null
  const meta = `${file}.json`
  let info = { name: 'a backup', by: 'Someone' }
  try {
    info = JSON.parse(readFileSync(meta, 'utf8'))
  } catch {}
  try {
    restoreBackup(dataDir, file)
  } finally {
    rmSync(file, { force: true })
    rmSync(meta, { force: true })
  }
  return info
}
