// Photos and videos in the backup storage. They never change, so each is sent once, to media/
// beside the backups, and stays there until no kept backup needs it.
import { closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { Decrypter, Encrypter, generateX25519Identity, identityToRecipient } from 'age-encryption'
import type { S3Client } from 'bun'
import { eq, sql } from 'drizzle-orm'

import { listFiles } from './files'
import type { Instance } from './instance'
import { inTime, listAll, send, watched } from './s3'
import { storedFiles } from './schema'
import { indexTar } from './tar'

const FOLDER = 'media/'

/**
 * What encrypts them, made once for each backup password: opening a file with a password takes half
 * a second, and thousands of them an hour. Each backup holds it, and is itself encrypted.
 */
export const FILES_KEY = 'backup.filesKey'

/** Named in each backup: the files it needs from media/, and the key that opens them. */
export const NEEDS = 'files.json'
export type Needs = { key?: string; files: { file: string; as: string }[] }

export type Place = { s3: S3Client; prefix: string }

/** A small picture made from a file, or its cover, can change: each backup has it inside. */
export const goesInside = (file: string) => file.endsWith('.thumb.webp')

/** The files here that a backup needs from the storage, and what each is called there. */
export async function needsNow(inst: Instance, encrypted: boolean): Promise<Needs> {
  let key: string | undefined
  // The name says which key opens it: with another password, files are sent again.
  let suffix = ''
  if (encrypted) {
    key = inst.secrets.get<string>(FILES_KEY)
    if (!key) inst.secrets.set(FILES_KEY, (key = await generateX25519Identity()))
    suffix = `.${(await identityToRecipient(key)).slice(4, 12)}.age`
  }
  const files = listFiles(inst.files.root)
    .filter((f) => !f.endsWith('.part') && !goesInside(f))
    .map((file) => ({ file, as: `${FOLDER}${file}${suffix}` }))
  return { key, files }
}

/** The names of all files in the storage. */
export async function inStorage(inst: Instance, c: Place): Promise<Set<string>> {
  const names = new Set<string>()
  for await (const o of listAll(inst, c.s3, { prefix: c.prefix + FOLDER }))
    names.add(o.key.slice(c.prefix.length))
  return names
}

/** Sends the files the storage does not have (`there`). `mark` is told of each before it goes. */
export async function sendFiles(
  inst: Instance,
  c: Place,
  needs: Needs,
  there: Set<string>,
  mark: (as: string) => void,
) {
  for (const { file, as } of needs.files) {
    const f = inst.files.file(file)
    // Deleted in Media since the list was made: left out.
    if (there.has(as) || !(await f.exists())) continue
    let body: ReadableStream<Uint8Array> = f.stream()
    if (needs.key) {
      const e = new Encrypter()
      e.addRecipient(await identityToRecipient(needs.key))
      body = await e.encrypt(body)
    }
    mark(as)
    await send(inst, c.s3.file(c.prefix + as), body, f.size)
    there.add(as)
  }
}

/** Notes that these files are needed by `backup`. Of two made at once, the newer one counts. */
export function markStored(inst: Instance, names: string[], backup: string) {
  inst.db.transaction((tx) => {
    for (const name of names)
      tx.insert(storedFiles)
        .values({ name, backup })
        .onConflictDoUpdate({
          target: storedFiles.name,
          set: { backup: sql`max(backup, excluded.backup)` },
        })
        .run()
  })
}

/**
 * Deletes the files this server sent that only backups older than all the kept ones needed, and
 * older than `dayAgo`: one still being made (from the command line), or restored, may need them.
 */
export async function dropStored(inst: Instance, c: Place, kept: string[], dayAgo: string) {
  const oldest = [...kept, dayAgo].toSorted()[0]
  const old = inst.db
    .select()
    .from(storedFiles)
    .all()
    .filter((r) => r.backup < oldest)
  for (const { name } of old)
    // One the storage would not delete (busy for a moment) is tried again next time.
    await Promise.resolve(inTime(inst, c.s3.delete(c.prefix + name))).then(
      () => inst.db.delete(storedFiles).where(eq(storedFiles.name, name)).run(),
      () => {},
    )
}

/** What a backup (a plain tar file) needs from media/ in the storage. */
export function readNeeds(tar: string): Needs {
  const e = indexTar(tar).find((x) => x.name === NEEDS)
  if (!e) return { files: [] }
  const buf = Buffer.alloc(e.size)
  const fd = openSync(tar, 'r')
  try {
    readSync(fd, buf, 0, e.size, e.offset)
  } finally {
    closeSync(fd)
  }
  const needs = JSON.parse(buf.toString()) as Needs
  // A backup made up by someone else never writes outside media/.
  const inside = (f: string) => !f.includes('\\') && !f.split('/').some((p) => !p || p === '..')
  return { ...needs, files: needs.files.filter((f) => inside(f.file)) }
}

/** Where files wait for the restore that needs them. One tried again goes on with those here. */
export const FETCHED = '.restore-files'

/** Where a file a backup needs is in the data folder, or null. */
export const findHere = (dataDir: string, file: string) =>
  ['media', FETCHED].map((d) => join(dataDir, d, file)).find((f) => existsSync(f)) ?? null

export const notHere = (dataDir: string, needs: Needs) =>
  needs.files.filter((f) => !findHere(dataDir, f.file))

/**
 * Gets the files a backup needs, before it is restored. Returns how many the storage no longer has.
 */
export async function fetchFiles(
  p: { upstreamTimeoutMs: number },
  c: Place,
  dataDir: string,
  needs: Needs,
): Promise<number> {
  const lost = new Set<string>()
  // Until none is missing: one that was here may be deleted in Media while the others come.
  for (;;) {
    const todo = notHere(dataDir, needs).filter((f) => !lost.has(f.as))
    if (!todo.length) return lost.size
    for (const { file, as } of todo) {
      const to = join(dataDir, FETCHED, file)
      const part = `${to}.${crypto.randomUUID()}.part`
      mkdirSync(join(to, '..'), { recursive: true })
      try {
        let body = watched(p, c.s3.file(c.prefix + as).stream())
        if (as.endsWith('.age')) {
          const d = new Decrypter()
          d.addIdentity(needs.key!)
          body = await d.decrypt(body)
        }
        await Bun.write(part, new Response(body))
        renameSync(part, to)
      } catch (e: any) {
        if (e?.code !== 'NoSuchKey') throw e
        lost.add(as)
      } finally {
        rmSync(part, { force: true })
      }
    }
  }
}
