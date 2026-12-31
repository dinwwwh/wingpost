import { join } from 'node:path'

import { Encrypter } from 'age-encryption'
import { S3Client } from 'bun'

import { BRAND } from '../brand'
import type { Actor } from './auth/provider'
import { isSound } from './db'
import { errMsg, httpUrl, UserError } from './errors'
import { listFiles } from './files'
import type { Instance } from './instance'
import { inTime, listAll, send } from './s3'
import { storedFiles } from './schema'
import {
  dropStored,
  FILES_KEY,
  goesInside,
  inStorage,
  markStored,
  NEEDS,
  needsNow,
  sendFiles,
} from './stored-files'
import { tarStream } from './tar'
import { shift } from './time'
import { shown } from './words'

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
  /** The last try failed; `since` is when the first one after a good backup did. */
  error: { message: string; at: Date; since: Date } | null
}

export const SECRET = 'backup.secretAccessKey'
export const PASSWORD = 'backup.password'
const NAME = new RegExp(`^${BRAND.bin}-\\d{8}-\\d{6}\\.tar(\\.age)?$`)
// 64 MB of memory and about half a second: fine for a small server, still slow to guess.
const SCRYPT_LOG_N = 16

const stamp = (t: Date) => t.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')

/** A damaged database could not be restored, and each copy of it pushes a good backup out. */
function checkSound(inst: Instance) {
  if (!isSound(inst.sqlite))
    throw new UserError(
      'The database is damaged, most often by a failing disk. No backup was made of it, so the good ones before it are kept: restore the newest of them.',
    )
}

/** A consistent copy of the database, taken now. */
function databaseOf(inst: Instance) {
  checkSound(inst)
  return { name: BRAND.dbFile, data: inst.sqlite.serialize() }
}

const mediaFiles = (inst: Instance) =>
  listFiles(inst.files.root)
    .filter((f) => !f.endsWith('.part'))
    .map((f) => ({ name: `media/${f}`, file: join(inst.files.root, f) }))

/** The database and all media, as one tar stream: a backup saved as a file. */
export const backupTar = (inst: Instance): ReadableStream<Uint8Array> =>
  tarStream([databaseOf(inst), ...mediaFiles(inst)])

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
    error: s.error
      ? { ...s.error, at: new Date(s.error.at), since: new Date(s.error.since ?? s.error.at) }
      : null,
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
    error: s.error && { ...s.error, at: s.error.at.getTime(), since: s.error.since.getTime() },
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

/** A field left out keeps the saved one: a tab open since never undoes a change made elsewhere. */
type StorageInput = Partial<Storage> & {
  secretAccessKey?: string
  /** Optional: new backups are encrypted with it. */
  password?: string
}

/** Storages whose pages show an address that starts with the bucket's name. */
const BUCKET_FIRST =
  /(amazonaws|backblazeb2|digitaloceanspaces|linodeobjects|wasabisys|your-objectstorage)\.com$/

/** The endpoint, from what the storage's page shows: maybe without https://, or with the bucket in it. */
function readEndpoint(typed: string, bucket: string): string {
  let s = typed.replace(/\/+$/, '')
  if (s && !s.includes('://')) s = `https://${s}`
  if (bucket && s.endsWith(`/${bucket}`)) s = s.slice(0, -bucket.length - 1)
  const u = httpUrl(s)
  if (!u)
    throw new UserError('Enter the endpoint as a full URL, like https://s3.us-east-1.amazonaws.com')
  return BUCKET_FIRST.test(u.hostname) ? s.replace(`://${bucket}.`, '://') : s
}

/** The storage as typed, tidied and checked for blanks, with its secret (an empty one is the saved one). */
function readStorage(inst: Instance, input: StorageInput) {
  const saved = storage(inst)
  const field = (k: keyof Storage) => shown(input[k] ?? saved?.[k] ?? '')
  const bucket = field('bucket')
  const endpoint = readEndpoint(field('endpoint'), bucket)
  const prefix = field('prefix').replace(/^\/+|\/+$/g, '')
  const st: Storage = {
    endpoint,
    bucket,
    region: field('region'),
    prefix: prefix ? `${prefix}/` : '',
    accessKeyId: field('accessKeyId'),
  }
  if (!st.bucket || !st.accessKeyId) throw new UserError('Enter the bucket and access key ID')
  const secret = shown(input.secretAccessKey ?? '') || inst.secrets.get<string>(SECRET)
  if (!secret) throw new UserError('Enter the secret access key')
  return { st, secret }
}

/** Signed out (or its token revoked) while a slow step ran: nothing changes after that. */
export function stillSignedIn(inst: Instance, actor: Actor | null) {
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
  // One way to write "é", as another keyboard may write it another way when it is typed to restore.
  const password = input.password?.normalize('NFC')
  if (password && password.length < 10)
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
    inst.settings.delete('backupTried')
    inst.db.delete(storedFiles).run()
    setStatus(inst, { last: null, error: null })
  }
  inst.settings.set('backupStorage', st)
  if (input.secretAccessKey?.trim()) inst.secrets.set(SECRET, secret)
  if (password) {
    inst.secrets.set(PASSWORD, password)
    // Who knew the old password could open what was sent with its key.
    inst.secrets.delete(FILES_KEY)
  }
  const log = (msg: string) => inst.audit.add(actor, 'backup.storage', msg)
  log(`Saved the backup storage: ${st.bucket} at ${st.endpoint}`)
  if (password) log(had ? 'Changed the backup password' : 'Set a backup password')
  return st
}

/** New backups are no longer encrypted. Backups made with the password still need it. */
export function removePassword(inst: Instance, actor: Actor | null) {
  if (!savedPassword(inst)) return
  inst.secrets.delete(PASSWORD)
  // Plain backups must not hold what opens the encrypted files.
  inst.secrets.delete(FILES_KEY)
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
  inst.settings.delete('backupTried')
  inst.db.delete(storedFiles).run()
  inst.secrets.delete(SECRET)
  inst.secrets.delete(PASSWORD)
  inst.secrets.delete(FILES_KEY)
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

export function client(st: Storage, secretAccessKey: string) {
  return new S3Client({
    endpoint: st.endpoint,
    bucket: st.bucket,
    // Without one, Bun works the region out from the endpoint (AWS) or uses 'auto' (R2, MinIO...).
    ...(st.region && { region: st.region }),
    accessKeyId: st.accessKeyId,
    secretAccessKey,
  })
}

export function connect(inst: Instance) {
  const st = storage(inst)
  const secret = inst.secrets.get<string>(SECRET)
  if (!st || !secret) throw new UserError('Set up backup storage first')
  return { s3: client(st, secret), prefix: st.prefix, password: inst.secrets.get<string>(PASSWORD) }
}

const HINTS: Record<string, string> = {
  NoSuchKey: 'This backup is not in the storage any more.',
  NoSuchBucket: 'The bucket does not exist. Check its name and the endpoint.',
  InvalidAccessKeyId: 'The access key ID is not valid.',
  SignatureDoesNotMatch: 'The secret access key does not match the access key ID.',
  AccessDenied: 'Access denied. Give the key permission to read, write, list and delete.',
  RequestTimeTooSkewed: 'This server’s clock is wrong. Set its time, then try again.',
  AuthorizationHeaderMalformed: 'Wrong region. Enter the bucket’s region, such as eu-west-1.',
  PermanentRedirect:
    'The bucket is in another region. Use the endpoint of its region, such as https://s3.eu-west-1.amazonaws.com.',
  ConnectionRefused: 'Could not reach the endpoint.',
  DNSResolveFailed: 'Could not find the endpoint’s host. Check the endpoint.',
  TLSHandshakeFailed:
    'Could not open a secure connection. Check the endpoint, and whether it starts with http:// or https://.',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'The endpoint’s certificate is self-signed, so it is not trusted.',
  SELF_SIGNED_CERT_IN_CHAIN: 'The endpoint’s certificate is self-signed, so it is not trusted.',
  CERT_HAS_EXPIRED: 'The endpoint’s certificate has expired.',
}

const NOT_S3 = 'The endpoint did not answer as S3 storage does. Check it.'

/** S3 errors are terse codes; say what to fix. */
export function explain(e: unknown): UserError {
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
              ? code === 'UnknownError'
                ? // Asked only whether a file is there, storage refuses without words.
                  'The storage refused, without saying why. Check that its key may read, then try again.'
                : `Could not reach the storage (${code}).`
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
    for await (const o of listAll(inst, c.s3, { prefix: c.prefix, delimiter: '/' })) {
      const name = o.key.slice(c.prefix.length)
      if (NAME.test(name))
        out.push({
          name,
          size: o.size ?? 0,
          createdAt: o.lastModified ? new Date(o.lastModified) : new Date(0),
        })
    }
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
  const dayAgo = `${BRAND.bin}-${stamp(shift(inst.now(), -24 * 3600_000))}`
  await dropStored(inst, c, inst.settings.get<string[]>('backupsMade', []), dayAgo)
}

// One backup at a time: Back up now during the automatic one gets that one, if it goes to the
// same storage; storage changed meanwhile gets a backup of its own after it.
const running = new WeakMap<Instance, { at: string; p: Promise<RemoteBackup> }>()
const placeOf = (inst: Instance) => {
  const s = storage(inst)
  return JSON.stringify([s?.endpoint, s?.bucket, s?.prefix])
}

/**
 * Streams a fresh backup (encrypted on the fly when a password is set) into storage, after the
 * photos and videos that are not there yet, then deletes all but the newest `keep`. `joined`: it
 * is the backup already going there, logged by its caller.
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
    const there = await inStorage(inst, c)
    const sendNew = async () => {
      const needs = await needsNow(inst, !!c.password)
      await sendFiles(inst, c, needs, there, (as) => here() && markStored(inst, [as], name))
      return needs
    }
    // The first ones can take hours: the database is copied after, and then what came meanwhile.
    checkSound(inst)
    await sendNew()
    const db = databaseOf(inst)
    // It says where its photos are, and how they are encrypted: start again when that changed.
    if (!here() || inst.secrets.get(PASSWORD) !== c.password) {
      if (!storage(inst)) throw new UserError('The backup storage was removed meanwhile.')
      return await makeBackup(inst)
    }
    const needs = await sendNew()
    needs.files = needs.files.filter((f) => there.has(f.as))
    // Before it is sent: another backup ending first must not delete them.
    if (here())
      markStored(
        inst,
        needs.files.map((f) => f.as),
        name,
      )
    const inside = mediaFiles(inst).filter((f) => goesInside(f.name))
    let body = tarStream([
      db,
      { name: NEEDS, data: new TextEncoder().encode(JSON.stringify(needs)) },
      ...inside,
    ])
    if (c.password) {
      const e = new Encrypter()
      e.setPassphrase(c.password)
      e.setScryptWorkFactor(SCRYPT_LOG_N)
      body = await e.encrypt(body)
    }
    const size = await send(inst, c.s3.file(c.prefix + name), body, db.data.length)
    if (here()) {
      setStatus(inst, { last: { name, size, at: t }, error: null })
      // The backup is stored: storage slow to delete old ones does not make it a failure.
      await Promise.resolve(inTime(inst, prune(inst, c, name))).catch(() => {})
    }
    return { name, size, createdAt: t }
  } catch (err) {
    const e = explain(err)
    if (here()) {
      const was = status(inst)
      const since = was.error?.since ?? t
      setStatus(inst, { ...was, error: { message: e.message, at: t, since } })
    }
    throw e
  }
}

/** A backup in storage, by its name. */
export async function remote(inst: Instance, name: string) {
  if (!NAME.test(name)) throw new UserError(`${name} is not a ${BRAND.name} backup name`)
  const c = connect(inst)
  const f = c.s3.file(c.prefix + name)
  if (!(await Promise.resolve(inTime(inst, f.exists())).catch((e) => Promise.reject(explain(e)))))
    throw new UserError(`${name} is not in the backup storage`)
  return f
}
