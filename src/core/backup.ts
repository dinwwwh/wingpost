import { Database } from 'bun:sqlite'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { Decrypter, Encrypter } from 'age-encryption'
import { S3Client } from 'bun'

import { BRAND } from '../brand'
import type { Actor } from './auth/provider'
import { openDatabase } from './db'
import { errMsg, httpUrl, UserError } from './errors'
import { dirSize, listFiles, shellArg } from './files'
import type { Instance } from './instance'
import { diskFull, noAccess } from './running'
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
/** How often automatic backups run, in hours, as Activity says it. */
export const EVERY = {
  0: 'only when someone clicks Back up now',
  6: 'every 6 hours',
  12: 'every 12 hours',
  24: 'every day',
  168: 'every week',
} as const
export type Schedule = { every: keyof typeof EVERY; keep: number }
type RemoteBackup = { name: string; size: number; createdAt: Date }
type BackupStatus = {
  last: { name: string; size: number; at: Date } | null
  error: { message: string; at: Date } | null
}

const SECRET = 'backup.secretAccessKey'
const PASSWORD = 'backup.password'
const NAME = new RegExp(`^${BRAND.bin}-\\d{8}-\\d{6}\\.tar(\\.age)?$`)
// 64 MB of memory and about half a second: fine for a small server, still slow to guess.
const SCRYPT_LOG_N = 16

const stamp = (t: Date) => t.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')

/**
 * The size of each piece of an upload to the backup storage. S3 takes at most 10,000 of them, so
 * they are larger than 8 MB once the media library is over some 70 GB.
 */
const partSize = (inst: Instance) =>
  Math.max(8, Math.ceil(dirSize(inst.files.root) / 9000 / 1024 / 1024)) * 1024 * 1024

/** The database (a consistent copy taken now) and media, as a tar stream. */
export function backupTar(inst: Instance): ReadableStream<Uint8Array> {
  const entries: TarSource[] = [{ name: BRAND.dbFile, data: inst.sqlite.serialize() }]
  for (const f of listFiles(inst.files.root).filter((f) => !f.endsWith('.part')))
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
  // A last backup in the future (made while the clock was ahead) must not hold the next one off.
  return last && last.at <= inst.now() ? shift(last.at, every * 3600_000) : inst.now()
}

function setStatus(inst: Instance, s: BackupStatus) {
  inst.settings.set('backupStatus', {
    last: s.last && { ...s.last, at: s.last.at.getTime() },
    error: s.error && { ...s.error, at: s.error.at.getTime() },
  })
}

/** The backup password saved here, for `restore` to try first. */
const savedPassword = (inst: Instance) => inst.secrets.get<string>(PASSWORD)

/** What the screen may show: never the secret key or the password, only when they were saved. */
export function describeStorage(inst: Instance) {
  return {
    storage: storage(inst),
    secretUpdatedAt: inst.secrets.updatedAt(SECRET),
    passwordUpdatedAt: inst.secrets.updatedAt(PASSWORD),
  }
}

/** A field left out keeps the saved one: a tab open since never undoes a change made elsewhere. */
type StorageInput = Partial<Storage> & {
  secretAccessKey?: string
  /** Optional: new backups are encrypted with it. */
  password?: string
}

/** The storage as typed, tidied and checked for blanks, with its secret (an empty one is the saved one). */
function readStorage(inst: Instance, input: StorageInput) {
  const saved = storage(inst)
  const field = (k: keyof Storage) => (input[k] ?? saved?.[k] ?? '').trim()
  const endpoint = field('endpoint').replace(/\/+$/, '')
  if (!httpUrl(endpoint))
    throw new UserError('Enter the endpoint as a full URL, like https://s3.us-east-1.amazonaws.com')
  const prefix = field('prefix').replace(/^\/+|\/+$/g, '')
  const st: Storage = {
    endpoint,
    bucket: field('bucket'),
    region: field('region'),
    prefix: prefix ? `${prefix}/` : '',
    accessKeyId: field('accessKeyId'),
  }
  if (!st.bucket || !st.accessKeyId) throw new UserError('Enter the bucket and access key ID')
  const secret = input.secretAccessKey?.trim() || inst.secrets.get<string>(SECRET)
  if (!secret) throw new UserError('Enter the secret access key')
  return { st, secret }
}

/** Signed out (or its token revoked) while a slow step ran: nothing changes after that. */
function stillSignedIn(inst: Instance, actor: Actor | null) {
  if (actor && !inst.auth.active(actor))
    throw new UserError('This sign-in was ended, so nothing was changed.', 'FORBIDDEN')
}

/** Checks the storage works (writes, reads and deletes a small file), then saves it and logs it. An empty secret keeps the saved one. */
export async function saveStorage(
  inst: Instance,
  actor: Actor | null,
  input: StorageInput,
): Promise<Storage> {
  const { st, secret } = readStorage(inst, input)
  if (input.password && input.password.length < 10)
    throw new UserError('Use a backup password of at least 10 characters, or leave it empty')
  await check(inst, client(st, secret), st.prefix)
  stillSignedIn(inst, actor)
  const had = !!savedPassword(inst)
  const before = storage(inst)
  // Another bucket or folder: its own backups are counted afresh, and the first is made soon.
  if (
    before?.endpoint !== st.endpoint ||
    before.bucket !== st.bucket ||
    before.prefix !== st.prefix
  ) {
    inst.settings.delete('backupsMade')
    setStatus(inst, { last: null, error: null })
  }
  inst.settings.set('backupStorage', st)
  if (input.secretAccessKey?.trim()) inst.secrets.set(SECRET, secret)
  if (input.password) inst.secrets.set(PASSWORD, input.password)
  const log = (msg: string) => inst.audit.add(actor, 'backup.storage', msg)
  log(`Saved the backup storage: ${st.bucket} at ${st.endpoint}`)
  if (input.password) log(had ? 'Changed the backup password' : 'Set a backup password')
  return st
}

/** New backups are no longer encrypted. Backups made with the password still need it. */
export function removePassword(inst: Instance, actor: Actor | null) {
  if (!savedPassword(inst)) return
  inst.secrets.delete(PASSWORD)
  inst.audit.add(
    actor,
    'backup.storage',
    'Removed the backup password. New backups are not encrypted.',
  )
}

export function removeStorage(inst: Instance, actor: Actor | null) {
  const had = !!savedPassword(inst)
  inst.settings.delete('backupStorage')
  inst.settings.delete('backupsMade')
  inst.secrets.delete(SECRET)
  inst.secrets.delete(PASSWORD)
  setStatus(inst, { last: null, error: null })
  inst.audit.add(
    actor,
    'backup.storage',
    `Removed the backup storage${had ? ' and its backup password' : ''}. Backups already in it are left there.`,
  )
}

export function saveSchedule(inst: Instance, actor: Actor | null, s: Schedule) {
  const was = schedule(inst)
  inst.settings.set('backupSchedule', s)
  if (was.every !== s.every || was.keep !== s.keep)
    inst.audit.add(
      actor,
      'backup.schedule',
      `Set backups to run ${EVERY[s.every]}, keeping the last ${s.keep}`,
    )
}

function client(st: Storage, secretAccessKey: string) {
  return new S3Client({
    endpoint: st.endpoint,
    bucket: st.bucket,
    // Without one, Bun works the region out from the endpoint (AWS) or uses 'auto' (R2, MinIO...).
    ...(st.region && { region: st.region }),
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

const HINTS: Record<string, string> = {
  NoSuchBucket: 'The bucket does not exist. Check its name and the endpoint.',
  InvalidAccessKeyId: 'The access key ID is not valid.',
  SignatureDoesNotMatch: 'The secret access key does not match the access key ID.',
  AccessDenied: 'Access denied. Give the key permission to read, write, list and delete.',
  RequestTimeTooSkewed: 'This server’s clock is wrong. Set its time, then try again.',
  AuthorizationHeaderMalformed: 'Wrong region. Enter the bucket’s region, such as eu-west-1.',
  ConnectionRefused: 'Could not reach the endpoint.',
  DNSResolveFailed: 'Could not find the endpoint’s host. Check the endpoint.',
  TLSHandshakeFailed:
    'Could not open a secure connection. Check whether the endpoint starts with http:// or https://.',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'The endpoint’s certificate is self-signed, so it is not trusted.',
  SELF_SIGNED_CERT_IN_CHAIN: 'The endpoint’s certificate is self-signed, so it is not trusted.',
  CERT_HAS_EXPIRED: 'The endpoint’s certificate has expired.',
}

const NOT_S3 = 'The endpoint did not answer as S3 storage does. Check it.'

/** S3 errors are terse codes; say what to fix. */
function explain(e: unknown): UserError {
  if (e instanceof UserError) return e
  const code = (e as { code?: string })?.code ?? ''
  const msg = errMsg(e)
  const err = new UserError(
    // Backblaze refuses this way too when its free 10 GB are full: "storage cap exceeded".
    (code === 'AccessDenied' && !/^access ?denied\.?$/i.test(msg)
      ? `The storage refused: ${msg.replace(/\.?$/, '.')} If its key is the reason, let it read, write, list and delete.`
      : HINTS[code]) ??
      // A web page (the storage's own site, or a sign-in page) is given back whole.
      (/^\s*<(!doctype )?html/i.test(msg)
        ? NOT_S3
        : !code
          ? msg
          : code === msg
            ? `The storage answered ${code}.`
            : // Bun's network errors carry only a code.
              /unexpected error/i.test(msg)
              ? `Could not reach the storage (${code}).`
              : code === 'UnknownError'
                ? `The storage answered: ${msg}`
                : `${msg} (${code})`),
  )
  err.cause = e
  return err
}

async function check(inst: Instance, s3: S3Client, prefix: string) {
  const key = `${prefix}.${BRAND.bin}-test`
  try {
    await inTime(inst, s3.write(key, 'ok'))
    if ((await inTime(inst, s3.file(key).text())) !== 'ok') throw new UserError(NOT_S3)
    await inTime(inst, s3.list({ prefix, maxKeys: 1 }))
    await inTime(inst, s3.delete(key))
  } catch (e) {
    throw explain(e)
  }
}

/** Checks the storage as typed, before it is saved. */
export async function testStorage(inst: Instance, input: StorageInput) {
  const { st, secret } = readStorage(inst, input)
  await check(inst, client(st, secret), st.prefix)
}

// ---- Backing up ----

export async function listRemote(inst: Instance): Promise<RemoteBackup[]> {
  const c = connect(inst)
  const out: RemoteBackup[] = []
  try {
    let token: string | undefined
    do {
      const r = await inTime(inst, c.s3.list({ prefix: c.prefix, continuationToken: token }))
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

/**
 * Deletes all but the newest `keep` backups this server made, in the order it made them. Another
 * server's backups in the same folder, or one named by a clock that was ahead, are never counted.
 */
async function prune(inst: Instance, c: ReturnType<typeof connect>, name: string) {
  const made = [...inst.settings.get<string[]>('backupsMade', []).filter((n) => n !== name), name]
  const keep = schedule(inst).keep
  // Saved before the deletes, which take a while: a backup made meanwhile (from the command line,
  // or the next one here) adds itself to this list, and is not lost when this one is saved.
  inst.settings.set('backupsMade', made.slice(-keep))
  // One the storage would not delete (busy for a moment) is tried again next time.
  const left: string[] = []
  for (const old of made.slice(0, -keep))
    await c.s3.delete(c.prefix + old).catch(() => left.push(old))
  if (left.length)
    inst.settings.set('backupsMade', [...left, ...inst.settings.get<string[]>('backupsMade', [])])
}

/**
 * Storage that stops answering fails the backup instead of holding it, and every one after it,
 * forever (Bun's S3 writer has no timeout). Each step may take five times the usual wait: a part
 * is 8 MB, which a slow line takes a while to send.
 */
function inTime<T>(inst: Instance, step: T | Promise<T>): T | Promise<T> {
  // Most writes only buffer and answer at once; only a pending one needs a timer.
  if (!(step instanceof Promise)) return step
  let timer: Timer | undefined
  const stalled = new Promise<never>((_, fail) => {
    timer = setTimeout(
      () => fail(new UserError('The backup storage stopped answering. Try again later.')),
      inst.upstreamTimeoutMs * 5,
    )
  })
  return Promise.race([step, stalled]).finally(() => clearTimeout(timer))
}

// One backup at a time: Back up now during the automatic one gets that one, if it goes to the
// same storage; storage changed meanwhile gets a backup of its own after it.
const running = new WeakMap<Instance, { at: string; p: Promise<RemoteBackup> }>()
const placeOf = (inst: Instance) => {
  const s = storage(inst)
  return JSON.stringify([s?.endpoint, s?.bucket, s?.prefix])
}

/**
 * Streams a fresh backup (encrypted on the fly when a password is set) into storage, then deletes
 * all but the newest `keep`. `joined`: it is the backup already going there, logged by its caller.
 */
export async function backUp(inst: Instance): Promise<RemoteBackup & { joined: boolean }> {
  for (;;) {
    const r = running.get(inst)
    if (!r) break
    if (r.at === placeOf(inst)) return { ...(await r.p), joined: true }
    await r.p.catch(() => {})
  }
  const p = makeBackup(inst).finally(() => running.delete(inst))
  running.set(inst, { at: placeOf(inst), p })
  return { ...(await p), joined: false }
}

async function makeBackup(inst: Instance): Promise<RemoteBackup> {
  const t = inst.now()
  // Storage moved to another bucket or folder meanwhile: this backup says nothing about it.
  const was = storage(inst)
  const here = () => {
    const now = storage(inst)
    return (
      now?.endpoint === was?.endpoint && now?.bucket === was?.bucket && now?.prefix === was?.prefix
    )
  }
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
    const part = partSize(inst)
    const w = c.s3.file(c.prefix + name).writer({ partSize: part, retry: 3 })
    let size = 0
    let held = 0
    for await (const chunk of body) {
      size += chunk.length
      held += chunk.length
      await inTime(inst, w.write(chunk))
      // write() only buffers: wait for each part to go out before reading more (two parts held
      // at once doubled the memory a backup takes).
      if (held >= part) {
        await inTime(inst, w.flush())
        held = 0
      }
    }
    // A failed multipart upload can still end, with nothing stored.
    if ((await inTime(inst, w.end())) !== size)
      throw new UserError('The backup storage did not keep the whole backup. Try again later.')
    if (here()) {
      setStatus(inst, { last: { name, size, at: t }, error: null })
      // The backup is stored: storage slow to delete old ones does not make it a failure.
      await Promise.resolve(inTime(inst, prune(inst, c, name))).catch(() => {})
    }
    return { name, size, createdAt: t }
  } catch (err) {
    const e = explain(err)
    if (here()) setStatus(inst, { ...status(inst), error: { message: e.message, at: t } })
    throw e
  }
}

/** A backup in storage, by its name. */
async function remote(inst: Instance, name: string) {
  if (!NAME.test(name)) throw new UserError(`${name} is not a ${BRAND.name} backup name`)
  const c = connect(inst)
  const f = c.s3.file(c.prefix + name)
  if (!(await Promise.resolve(inTime(inst, f.exists())).catch((e) => Promise.reject(explain(e)))))
    throw new UserError(`${name} is not in the backup storage`)
  return f
}

const AGE = 'age-encryption.org/v1'

/** A download from storage that stops answering fails, as a backup does, instead of waiting forever. */
function watched(inst: Instance, src: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  let timer: Timer | undefined
  const arm = (c: TransformStreamDefaultController<Uint8Array>) => {
    clearTimeout(timer)
    timer = setTimeout(
      () => c.error(new UserError('The backup storage stopped answering. Nothing was changed.')),
      inst.upstreamTimeoutMs * 5,
    )
  }
  return src.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start: arm,
      transform(chunk, c) {
        arm(c)
        c.enqueue(chunk)
      },
      flush: () => clearTimeout(timer),
    }),
  )
}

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

// ---- Restoring and safety copies ----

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
    const ok =
      ours &&
      db.query<{ quick_check: string }, []>('PRAGMA quick_check').get()?.quick_check === 'ok'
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
type RestoreNote = { name: string; by?: string; failed?: string; access?: string | null }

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
    return { kept }
  } catch (e) {
    throw diskFull(dataDir, e) ?? e
  } finally {
    if (!existsSync(ready)) rmSync(stage, { recursive: true, force: true })
  }
}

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
      const names = `'${SECRET}', '${PASSWORD}'`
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
    const text = n.by
      ? `Restored ${n.name}, asked by ${n.by}.`
      : `Restored ${n.name} from the command line.`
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
    name: `the database from before the upgrade (${copiedAt.toISOString()})`,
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
 * Restore from Settings while running: fetches a stored backup, opens it with the saved
 * password, checks it, and leaves it in backups/ for the next start. The caller then restarts
 * the server, and `applyPendingRestore` puts it in place before the database opens.
 */
export async function stageRestore(
  inst: Instance,
  name: string,
  known: string[],
  actor: Actor | null,
) {
  const b = await openBackup(
    inst.dataDir,
    { name },
    {
      here: () => inst,
      locked:
        'This backup needs a password other than the one saved here. Restore it with the command below.',
      noPassword:
        'This backup is encrypted, and no backup password is saved here. Restore it with the command below, which asks for it.',
    },
  )
  try {
    checkBackup(inst.dataDir, b.file, known, name)
    stillSignedIn(inst, actor)
    const dir = backupsDir(inst.dataDir)
    writeFileSync(
      join(dir, `${PENDING}.json`),
      JSON.stringify({ name, by: actor?.name ?? 'Someone' }),
    )
    renameSync(b.file, join(dir, PENDING))
  } finally {
    b.done()
  }
}

/**
 * Puts a restore staged from Settings in place, before the database opens. Returns why it could not,
 * with nothing changed; one that stops half way throws, as neither the old data nor the new is whole.
 */
export function applyPendingRestore(dataDir: string, known: string[]): string | null {
  const file = join(dataDir, 'backups', PENDING)
  if (!existsSync(file)) return null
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
