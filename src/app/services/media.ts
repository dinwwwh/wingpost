import { timingSafeEqual } from 'node:crypto'

import { and, desc, eq, inArray, sql } from 'drizzle-orm'

import type { Actor } from '../../core/auth/provider'
import { newId, newToken } from '../../core/auth/tokens'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import type { MediaFile } from '../platforms'
import { media, postMedia, posts } from '../schema'

type MediaRow = typeof media.$inferSelect

// The stored file's extension comes from this list, never from the uploaded name: a file is only
// ever served back as one of these types.
const EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
}
export const MAX_UPLOAD = 512 * 1024 * 1024

export function list(inst: Instance) {
  const used = sql<number>`(SELECT COUNT(*) FROM ${postMedia} WHERE ${postMedia.mediaId} = ${media.id})`
  return inst.db
    .select({ m: media, used })
    .from(media)
    .orderBy(desc(media.createdAt))
    .all()
    .map((r) => dto({ ...r.m, used: r.used }))
}

function dto(m: MediaRow & { used?: number }) {
  return {
    id: m.id,
    name: m.name,
    kind: m.kind,
    mime: m.mime,
    size: m.size,
    width: m.width,
    height: m.height,
    alt: m.alt,
    createdAt: m.createdAt,
    used: m.used ?? 0,
    path: `media/${m.fileKey}`,
  }
}

export const byKey = (inst: Instance, key: string) =>
  inst.db.select().from(media).where(eq(media.fileKey, key)).get()

/** The key that signs file links, made once. */
function linkKey(inst: Instance): string {
  let k = inst.secrets.get<string>('media:link-key')
  if (!k) inst.secrets.set('media:link-key', (k = newToken()))
  return k
}
const sign = (inst: Instance, key: string, exp: number) =>
  new Bun.CryptoHasher('sha256', linkKey(inst)).update(`${key}|${exp}`).digest('hex')

/**
 * A link that downloads a file without signing in, for a day. For platforms that fetch media from
 * a URL instead of taking an upload (Threads).
 */
export function publicLink(inst: Instance, key: string): string {
  const exp = inst.now().getTime() + 24 * 3600_000
  return inst.url(`media/${key}?exp=${exp}&sig=${sign(inst, key, exp)}`)
}

/** Whether a link from publicLink() is genuine and not out of date. */
export function linkValid(inst: Instance, key: string, q: URLSearchParams): boolean {
  const exp = Number(q.get('exp'))
  const sig = Buffer.from(q.get('sig') ?? '')
  if (!exp || exp < inst.now().getTime()) return false
  const want = Buffer.from(sign(inst, key, exp))
  return sig.length === want.length && timingSafeEqual(sig, want)
}

export function get(inst: Instance, id: string): MediaRow {
  const m = inst.db.select().from(media).where(eq(media.id, id)).get()
  if (!m) throw new UserError('File not found', 'NOT_FOUND')
  return m
}

/** The file's real type, read from its first bytes. The name and the declared type are only claims. */
function sniff(b: Uint8Array): string | null {
  const at = (o: number, ...xs: number[]) => xs.every((x, i) => b[o + i] === x)
  const ascii = (o: number, s: string) => at(o, ...s.split('').map((c) => c.charCodeAt(0)))
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png'
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return 'image/gif'
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp'
  if (at(0, 0x1a, 0x45, 0xdf, 0xa3)) return 'video/webm'
  if (ascii(4, 'ftyp')) {
    // The same box starts iPhone (HEIC) and AVIF photos and M4A audio, which are not video.
    const brand = String.fromCharCode(...b.slice(8, 12))
    if (NOT_VIDEO.has(brand)) return null
    return brand === 'qt  ' ? 'video/quicktime' : 'video/mp4'
  }
  return null
}
// prettier-ignore
const NOT_VIDEO = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1', 'avif', 'avis', 'M4A ', 'M4B ', 'M4P '])

/** Adds a file to the library for `actor` and logs it. */
export async function upload(inst: Instance, actor: Actor, file: File, alt = '') {
  if (file.size > MAX_UPLOAD) throw new UserError(`${file.name} is larger than 512 MB.`)
  const mime = sniff(new Uint8Array(await file.slice(0, 16).arrayBuffer()))
  // sniff() only knows the types in EXT.
  if (!mime)
    throw new UserError(
      `${file.name}: only JPEG, PNG, GIF, WebP, MP4, MOV and WebM files are supported.`,
    )
  const kind = mime.startsWith('image/') ? 'image' : 'video'
  const name = file.name.slice(0, 200)
  const id = newId()
  const ext = EXT[mime]
  const key = `${inst.now().toISOString().slice(0, 7)}/${id}.${ext}`
  // Written straight from the upload, never copied into memory; the size is read from the header.
  await inst.files.put(key, file)
  const dims =
    kind === 'image'
      ? imageSize(new Uint8Array(await file.slice(0, 512 * 1024).arrayBuffer()))
      : null
  inst.db
    .insert(media)
    .values({
      id,
      name,
      kind,
      mime,
      size: file.size,
      width: dims?.w ?? null,
      height: dims?.h ?? null,
      alt: alt.slice(0, 1500),
      fileKey: key,
      createdAt: inst.now(),
    })
    .run()
  inst.audit.add(actor, 'media.upload', `Uploaded ${name}`, id)
  return dto({ ...get(inst, id), used: 0 })
}

/** Changes a file's alt text for `actor` and logs it. */
export function setAlt(inst: Instance, actor: Actor, id: string, alt: string) {
  const m = inst.db.update(media).set({ alt }).where(eq(media.id, id)).returning().get()
  if (!m) throw new UserError('File not found', 'NOT_FOUND')
  inst.audit.add(actor, 'media.alt', `Changed the alt text of ${m.name}`, id)
  return dto(m)
}

/**
 * Deletes a file for `actor` and logs it. Drafts and sent posts that used it lose it; a post that
 * is due to go out keeps it, so nothing goes out different from what was scheduled.
 */
export function remove(inst: Instance, actor: Actor, id: string) {
  const m = get(inst, id)
  const due = inst.db
    .select({ n: sql<number>`count(*)` })
    .from(postMedia)
    .innerJoin(posts, eq(posts.id, postMedia.postId))
    .where(and(eq(postMedia.mediaId, id), inArray(posts.status, ['scheduled', 'publishing'])))
    .get()!.n
  if (due)
    throw new UserError(
      `${due === 1 ? 'A scheduled post uses' : `${due} scheduled posts use`} ${m.name}. Take it off ${due === 1 ? 'that post' : 'them'} first.`,
      'CONFLICT',
    )
  inst.db.delete(media).where(eq(media.id, id)).run()
  inst.files.remove(m.fileKey)
  inst.audit.add(actor, 'media.delete', `Deleted the file ${m.name}`, id)
  return { ok: true }
}

/** Width and height from PNG, GIF, JPEG or WebP headers. */
function imageSize(b: Uint8Array): { w: number; h: number } | null {
  // Every header below fits in 30 bytes; a shorter file is cut off.
  if (b.length < 30) return null
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength)
  if (b[0] === 0x89 && b[1] === 0x50) return { w: dv.getUint32(16), h: dv.getUint32(20) }
  if (b[0] === 0x47 && b[1] === 0x49) return { w: dv.getUint16(6, true), h: dv.getUint16(8, true) }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let o = 2
    while (o + 9 < b.length) {
      if (b[o] !== 0xff) {
        o++
        continue
      }
      const marker = b[o + 1]
      const len = dv.getUint16(o + 2)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
        return { h: dv.getUint16(o + 5), w: dv.getUint16(o + 7) }
      o += 2 + len
    }
    return null
  }
  if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57) {
    const fmt = String.fromCharCode(b[12], b[13], b[14], b[15])
    if (fmt === 'VP8X')
      return {
        w: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)),
        h: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)),
      }
    if (fmt === 'VP8 ')
      return { w: dv.getUint16(26, true) & 0x3fff, h: dv.getUint16(28, true) & 0x3fff }
    if (fmt === 'VP8L') {
      const v = dv.getUint32(21, true)
      return { w: (v & 0x3fff) + 1, h: ((v >> 14) & 0x3fff) + 1 }
    }
  }
  return null
}

/** Photos that can be made smaller to fit a channel's limit (not GIFs: they would stop moving). */
export const shrinks = (mime: string) =>
  mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp'

/** A photo at most 640 px on its long side, for small previews; null if it cannot be read. */
export const thumb = async (f: Blob) =>
  new Bun.Image(await f.bytes())
    .resize(640, 640, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 75 })
    .blob()
    .catch(() => null)

/**
 * A photo over `max` bytes as a smaller JPEG (as Bluesky's own app does for its 1 MB limit):
 * at most 2048 px on its long side, then smaller or lower quality until it fits.
 */
export async function fit(m: MediaFile, max: number | undefined): Promise<MediaFile> {
  if (!max || m.size <= max || m.kind !== 'image' || !shrinks(m.mime)) return m
  const src = await m.file.bytes()
  for (const [side, quality] of [
    [2048, 85],
    [2048, 70],
    [1600, 70],
    [1200, 70],
    [1024, 60],
  ]) {
    const img = new Bun.Image(src)
      .resize(side, side, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality })
    const out = await img.blob().catch(() => null)
    if (!out) break // not an image it can read
    if (out.size <= max)
      return {
        ...m,
        mime: 'image/jpeg',
        size: out.size,
        file: out,
        width: img.width,
        height: img.height,
      }
  }
  throw new UserError(
    `${m.name} is larger than ${+(max / 1_000_000).toFixed(1)} MB and could not be made smaller.`,
  )
}
