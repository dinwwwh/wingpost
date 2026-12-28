import { timingSafeEqual } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { inflateSync } from 'node:zlib'

import {
  and,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNull,
  ne,
  not,
  or,
  type SQL,
  sql,
} from 'drizzle-orm'

import { BRAND } from '../../brand'
import type { Actor } from '../../core/auth/provider'
import { newId, newToken } from '../../core/auth/tokens'
import { errMsg, UserError } from '../../core/errors'
import { listFiles } from '../../core/files'
import type { Instance } from '../../core/instance'
import { headerText, openPublic } from '../../core/public-fetch'
import { freeOn } from '../../core/running'
import type { Media, MediaFile } from '../platforms'
import { MAX_ALT, MAX_UPLOAD, PIECE } from '../platforms/count'
import { media, postMedia, posts, postTargets } from '../schema'
import { asSrt, cutSrt, languageName } from '../subtitles'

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

/** A post that went out this long ago hardly needs its files here. */
const OLD = 90 * 86400_000
/** A post still needs the file: it did not go out yet, or not long ago. */
const needed = (inst: Instance) => sql<number>`EXISTS (
  SELECT 1 FROM post_media pm JOIN posts p ON p.id = pm.post_id
  WHERE pm.media_id = media.id
  AND (p.status <> 'published' OR p.published_at IS NULL OR p.published_at > ${+inst.now() - OLD}))`

export function list(inst: Instance) {
  // Their words are read only where they are needed.
  const { subtitles: _, ...columns } = getTableColumns(media)
  const used = sql<number>`(SELECT COUNT(*) FROM ${postMedia} WHERE ${postMedia.mediaId} = ${media.id})`
  return inst.db
    .select({ m: columns, used, needed: needed(inst) })
    .from(media)
    .orderBy(desc(media.createdAt), desc(media.id))
    .all()
    .map((r) => dto({ ...r.m, used: r.used, needed: r.needed }))
}

function dto(m: Omit<MediaRow, 'subtitles'> & { used?: number; needed?: number }) {
  return {
    id: m.id,
    name: m.name,
    kind: m.kind,
    mime: m.mime,
    size: m.size,
    width: m.width,
    height: m.height,
    seconds: m.seconds,
    cover: m.cover,
    coverPhoto: m.coverPhoto,
    /** The language of its subtitles, when it has them. */
    subtitlesIn: m.subtitlesIn,
    ai: m.ai,
    seeThrough: m.seeThrough,
    alt: m.alt,
    createdAt: m.createdAt,
    used: m.used ?? 0,
    /** Only on posts that went out over three months ago. */
    old: !!m.used && m.needed === 0,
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
/** A link for the JPEG copy is signed for that copy only: never the original, with where it was taken. */
const sign = (inst: Instance, key: string, exp: number, jpeg: boolean) =>
  signature(inst, `${key}|${exp}${jpeg ? '|jpeg' : ''}`)
/** Only this server can make it, so what a link says cannot be changed. */
export const signature = (inst: Instance, words: string) =>
  new Bun.CryptoHasher('sha256', linkKey(inst)).update(words).digest('hex')
/** Compared so that the time it takes tells nothing. */
export function isSignature(inst: Instance, words: string, given: string) {
  const [a, b] = [given, signature(inst, words)].map((x) => Buffer.from(x))
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * A link that downloads a file without signing in, for a day. For platforms that fetch media from
 * a URL instead of taking an upload (Threads).
 */
export const publicLink = (inst: Instance, key: string, jpeg = false) =>
  inst.url(publicPath(inst, key, jpeg))
export function publicPath(inst: Instance, key: string, jpeg = false): string {
  const exp = inst.now().getTime() + 24 * 3600_000
  return `media/${key}?exp=${exp}&sig=${sign(inst, key, exp, jpeg)}${jpeg ? '&jpeg' : ''}`
}

/** Whether a link from publicLink() is genuine and not out of date. */
export function linkValid(inst: Instance, key: string, q: URLSearchParams): boolean {
  const exp = Number(q.get('exp'))
  if (!exp || exp < inst.now().getTime()) return false
  return isSignature(inst, `${key}|${exp}${q.has('jpeg') ? '|jpeg' : ''}`, q.get('sig') ?? '')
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
  if (ascii(0, '%PDF')) return 'application/pdf'
  // Matroska (.mkv, as OBS records) starts the same way; only its WebM kind is taken. Its kind
  // (DocType) sits in the header, within the first 64 bytes.
  if (at(0, 0x1a, 0x45, 0xdf, 0xa3))
    return new TextDecoder().decode(b.subarray(0, 64)).includes('webm') ? 'video/webm' : null
  if (ascii(4, 'ftyp')) {
    // The same box starts iPhone (HEIC) and AVIF photos and M4A audio, which are not video.
    const brand = String.fromCharCode(...b.slice(8, 12))
    // An AVIF may name the brand it shares with HEIC (mif1) first, and itself in the list after.
    const end = Math.min(b.length, new DataView(b.buffer, b.byteOffset).getUint32(0))
    for (let o = 16; o + 4 <= end; o += 4)
      if (['avif', 'avis'].includes(String.fromCharCode(...b.slice(o, o + 4)))) return null
    if (HEIC.has(brand)) return 'image/heic'
    if (NOT_VIDEO.has(brand)) return null
    return brand === 'qt  ' ? 'video/quicktime' : 'video/mp4'
  }
  // Older QuickTime files (older cameras) have no ftyp box: they start with another one.
  if (['moov', 'mdat', 'wide', 'free', 'skip'].some((x) => ascii(4, x))) return 'video/quicktime'
  return null
}
// prettier-ignore
const HEIC = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'])
// Photos and audio in the same box: AVIF, Canon raw (CR3), JPEG 2000, M4A and other audio.
const NOT_VIDEO = new Set([
  'avif',
  'avis',
  'crx ',
  'jp2 ',
  'jpx ',
  'M4A ',
  'M4B ',
  'M4P ',
  'M4R ',
  'f4a ',
  'f4b ',
])

/** Nothing is published once the disk is full: a large file has to leave some of it free. */
export function roomFor(inst: Instance, size: number) {
  const free = freeOn(inst.dataDir)
  if (free === null || size <= PIECE || free - size > 500_000_000) return
  const mb = (n: number) => Math.round(n / 1e6)
  throw new UserError(
    `The server has no room for this file: it is ${mb(size)} MB, and the disk has ${mb(free)} MB left, of which ${BRAND.name} keeps 500 MB free.`,
  )
}

/**
 * Keeps bytes `from` on of a large file sent in pieces, until `upload` takes the whole. A piece sent
 * again (its answer got lost) lands on itself.
 */
export async function addPiece(inst: Instance, whole: string, from: number, req: Request) {
  const path = partOf(inst, whole)
  if (from && !(existsSync(path) && statSync(path).size >= from))
    throw new UserError('Part of this file is missing. Upload it again.')
  if (from > MAX_UPLOAD) throw new UserError('This file is larger than 8 GB.')
  if (req.body)
    await pipeline(req.body, createWriteStream(path, { flags: from ? 'r+' : 'w', start: from }))
}
/** The id a file's pieces are sent under. */
export const PIECES_ID = /^[\w-]{16,64}$/
/** Where a file is while it comes in: left out of backups, and swept up when it never gets whole. */
const partOf = (inst: Instance, id: string) => inst.files.path(`${id}.part`)

/** A file sent in pieces that is not for the library: a backup to restore. */
export function sentPieces(inst: Instance, id: string) {
  const path = partOf(inst, id)
  if (!existsSync(path)) throw new UserError('The file is not here any more. Pick it again.')
  return path
}

/** A file someone gave the link of. Google Drive's, Dropbox's, Giphy's, Nextcloud's and Immich's share links open a page: ask for its file. */
export async function openLink(inst: Instance, url: string) {
  const u = new URL(url)
  const drive =
    u.hostname === 'drive.google.com' &&
    (/^\/file\/d\/([^/]+)/.exec(u.pathname)?.[1] ?? u.searchParams.get('id'))
  if (drive)
    url = `https://drive.usercontent.google.com/download?export=download&confirm=t&id=${drive}`
  if (/(^|\.)dropbox\.com$/.test(u.hostname)) {
    u.searchParams.delete('dl')
    u.searchParams.set('raw', '1')
    url = u.href
  }
  // A page there, or a picture dragged from one: a WebP, which no channel takes.
  const giphy =
    /(^|\.)giphy\.com$/.test(u.hostname) &&
    /^\/(?:(?:gifs|stickers)\/(?:.*-)?|media\/(?:v1\.[^/]+\/)?)?(\w+)(?:\/[^/]*|\.\w+)?$/.exec(
      u.pathname,
    )
  if (giphy) url = `https://i.giphy.com/${giphy[1]}.gif`
  // Nextcloud and Immich are on anyone's server: the path tells.
  const [, folder, kind, key, photo] =
    /^(.*)\/(s|share)\/([\w-]+)(?:\/photos\/([\da-f-]{36}))?\/?$/.exec(u.pathname) ?? []
  const who = `${kind === 's' ? 'slug' : 'key'}=${key}`
  const original = (id: string) => `${u.origin}/api/assets/${id}/original?${who}`
  if (photo) url = original(photo)
  const isPage = (res: Response) => /^text\/html/i.test(res.headers.get('content-type') ?? '')
  let res = await openPublic(inst, url, MAX_UPLOAD)
  if (isPage(res) && key) {
    const immich: { assets?: { id: string }[] } | null = await openPublic(
      inst,
      `${u.origin}/api/shared-links/me?${who}`,
      10_000_000,
    )
      .then((r) => r.json())
      .catch(() => null)
    const files = immich?.assets
    if (files && files.length !== 1)
      throw new Error('It holds several files. Open the one you want there, and use its address.')
    const file = files
      ? original(files[0].id)
      : kind === 's' && `${u.origin}${folder}/s/${key}/download`
    if (file) {
      await res.body?.cancel()
      url = file
      res = await openPublic(inst, url, MAX_UPLOAD)
    }
  }
  // Of an iPhone photo (HEIC), Immich has a JPEG too: as large, or its large preview.
  if (
    url.includes('/api/assets/') &&
    /^image\/hei[cf]/i.test(res.headers.get('content-type') ?? '')
  ) {
    await res.body?.cancel()
    res = await openPublic(inst, url.replace('/original?', '/thumbnail?size=fullsize&'), MAX_UPLOAD)
  }
  if (isPage(res))
    throw new Error('It opens a page, not a file. Is it shared with anyone who has the link?')
  return res
}

/** "My%20photo.jpg" as people write it. */
function plain(name: string) {
  try {
    return decodeURIComponent(name)
  } catch {
    return name
  }
}

/** The name a server gives the file it sends. */
function nameIn(disposition: string) {
  const said: Record<string, string> = {}
  for (const [, key, quoted, bare] of disposition.matchAll(
    /(?:^|;)\s*([\w*]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/g,
  ))
    said[key.toLowerCase()] ??= quoted?.replace(/\\(.)/g, '$1') ?? bare.trim()
  const full = /^UTF-8'[^']*'(.+)/i.exec(said['filename*'] ?? '')?.[1]
  return full ? plain(full) : headerText(said.filename ?? '')
}

/** Adds the file a link leads to. */
export async function fromLink(inst: Instance, actor: Actor, url: string) {
  try {
    const res = await openLink(inst, url)
    const said = nameIn(res.headers.get('content-disposition') ?? '')
    const { hostname, pathname } = new URL(url)
    const last = plain(pathname.split('/').at(-1)!)
    return await upload(inst, actor, res, said || last || hostname)
  } catch (e) {
    throw new UserError(`Could not add ${url}. ${errMsg(e)}`)
  }
}

/**
 * Adds a file to the library for `actor` and logs it. The bytes go straight to disk as they
 * arrive, so a large video never sits in memory; the type comes from the bytes, never the name.
 */
export async function upload(
  inst: Instance,
  /** Null when Wingpost adds it by itself. */
  actor: Actor | null,
  /** The file, or the id its pieces were sent under. */
  data: Response | string,
  fileName: string,
  alt = '',
  // Why the file may no longer be added once it is in: an agent's tool blocked meanwhile, say.
  stopped = (): string | undefined =>
    !actor || inst.auth.active(actor)
      ? undefined
      : 'This sign-in was ended, so the file was not added.',
  /** The file this one was made from: a crop, or a copy of a video from second `start` on. */
  of?: string | null,
  start = 0,
) {
  if (!fileName.trim()) throw new UserError('Give the file a name.')
  // A Mac may keep a letter and its accents apart in a file's name: as one, it can be found.
  fileName = fileName.normalize('NFC')
  // Only spaces is no alt text; counted by characters, as everywhere else.
  alt = alt.trim().normalize('NFC')
  if (Array.from(alt).length > MAX_ALT)
    throw new UserError(`Alt text takes at most ${MAX_ALT} characters.`)
  const id = newId()
  const part = partOf(inst, typeof data === 'string' ? data : id)
  // Where it goes, until it is in the library: refused, no file stays behind.
  let dest = ''
  try {
    if (typeof data !== 'string') await Bun.write(part, data)
    else if (!existsSync(part)) throw new UserError('This file is missing. Upload it again.')
    const { size } = statSync(part)
    if (size > MAX_UPLOAD) throw new UserError(`${fileName} is larger than 8 GB.`)
    if (!size) throw new UserError(`${fileName} is empty.`)
    const head = await Bun.file(part).slice(0, 64).bytes()
    const mime = sniff(head)
    // The browser makes a JPEG of it (web/heic.ts), so a link or an agent cannot bring one.
    if (mime === 'image/heic')
      throw new UserError(
        `${fileName} is an iPhone photo (HEIC). Save it as JPEG first, or add it from your device in Wingpost, which makes it a JPEG.`,
      )
    // Its pages are drawn by the browser (web/pdf.ts), so a link or an agent cannot bring one.
    if (mime === 'application/pdf')
      throw new UserError(
        `${fileName} is a PDF. Add it from your device in Wingpost: each page becomes a photo.`,
      )
    // sniff() only knows the types in EXT.
    if (!mime)
      throw new UserError(
        `${fileName}: only JPEG, PNG, GIF, WebP, MP4, MOV and WebM files are supported.`,
      )
    // A WebP that moves: it cannot be made smaller or turned into a JPEG, and few channels show it.
    if (
      mime === 'image/webp' &&
      String.fromCharCode(...head.slice(12, 16)) === 'VP8X' &&
      head[20] & 2
    )
      throw new UserError(`${fileName} is an animated WebP. Save it as a GIF or MP4 first.`)
    const kind = mime.startsWith('image/') ? 'image' : 'video'
    // Never cut an emoji in half.
    const name = fileName.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '')
    const key = `${inst.now().toISOString().slice(0, 7)}/${id}.${EXT[mime]}`
    dest = inst.files.path(key)
    mkdirSync(dirname(dest), { recursive: true })
    // On the disk before the library lists it: a power cut soon after would leave an empty file.
    const file = await open(part, 'r+')
    await file.sync().finally(() => file.close())
    renameSync(part, dest)
    // As the photo shows: a phone photo turned by its EXIF orientation reports its turned size.
    // Only the header is read: one past the limit still says its size, not that it is damaged.
    const dims =
      kind === 'image'
        ? await new Bun.Image(dest, { maxPixels: Number.MAX_SAFE_INTEGER })
            .metadata()
            .catch(() => null)
        : null
    const damaged = () =>
      new UserError(`${fileName} cannot be read as a photo. It may be damaged: save it again.`)
    if (kind === 'image' && !dims) throw damaged()
    if (dims && dims.width * dims.height > MAX_PIXELS)
      throw new UserError(
        `${fileName} is ${dims.width} × ${dims.height} pixels; the most is ${MAX_PIXELS / 1_000_000} megapixels. Save a smaller copy first.`,
      )
    const video = kind === 'video' ? await videoInfo(dest).catch(() => null) : null
    // A download that stopped, or a recording cut off: refused now, not hours later by the channels.
    if (mime !== 'video/webm' && video?.cut)
      throw new UserError(
        `${fileName} cannot be read as a video. It may be cut short: save it again.`,
      )
    // Tracks, none with a picture: a voice memo or podcast clip saved as .mp4 or .m4a.
    if (video?.tracks && !video.width)
      throw new UserError(`${fileName} has sound only, no picture. Pick a video or a photo.`)
    const clear = mime === 'image/png' || mime === 'image/webp'
    // A PNG or WebP cut off half way (a download that stopped) still has its size in its header:
    // making its small copy now reads all of it, and is the copy the library shows first anyway. (A
    // cut JPEG still shows, grey where it stops.)
    if (clear && !(await thumb(inst, key))) throw damaged()
    const see = clear && (await oneAtATime(() => seeThrough(dest)).catch(() => false))
    // A copy keeps what was added to the original, and what that says of itself.
    const from = of ? get(inst, of) : null
    const end = start + (video?.seconds ?? 0)
    const cover =
      from?.cover != null && from.cover >= start && from.cover <= end ? from.cover : null
    const still = inst.files.file(`${from?.fileKey}.thumb.webp`)
    if ((cover != null || from?.coverPhoto) && (await still.exists()))
      await inst.files.put(`${key}.thumb.webp`, still)
    const subtitles = from?.subtitles && cutSrt(from.subtitles, start, end)
    // Signed out (or its token revoked) while the file came in: nothing changes after that.
    const why = stopped()
    if (why) throw new UserError(why, 'FORBIDDEN')
    inst.db
      .insert(media)
      .values({
        id,
        name,
        kind,
        mime,
        size,
        width: dims?.width ?? video?.width ?? null,
        height: dims?.height ?? video?.height ?? null,
        seconds: video?.seconds ?? null,
        seeThrough: see,
        hevc: !!video?.hevc,
        cover: cover && cover - start,
        coverPhoto: from?.coverPhoto,
        subtitles: subtitles || null,
        subtitlesIn: subtitles ? from.subtitlesIn : null,
        ai: (await saysAi(dest)) || !!from?.ai,
        alt,
        fileKey: key,
        createdAt: inst.now(),
      })
      .run()
    dest = ''
    inst.audit.add(actor, 'media.upload', `Uploaded ${name}`, id)
    return dto({ ...get(inst, id), used: 0 })
  } finally {
    rmSync(part, { force: true })
    if (dest) for (const f of [dest, `${dest}.thumb.webp`]) rmSync(f, { force: true })
  }
}

const finished = new WeakMap<Instance, Map<string, ReturnType<typeof upload>>>()
/** Adds a file sent in pieces. Asked again (the answer got lost), it says the same and adds nothing. */
export function finish(
  inst: Instance,
  actor: Actor,
  whole: string,
  ...more: [name: string, alt?: string, stopped?: undefined, of?: string | null, start?: number]
) {
  const all = finished.get(inst) ?? new Map()
  finished.set(inst, all)
  const had = all.get(whole)
  if (had) return had
  const now = upload(inst, actor, whole, ...more)
  all.set(whole, now)
  const forget = () => all.delete(whole)
  // The page asks again for a minute at most.
  now.then(() => setTimeout(forget, 600_000).unref(), forget)
  return now
}

type Add = (file: Response) => Promise<unknown>
const links = new WeakMap<Instance, Map<string, Add>>()
/** An address that takes one file, for an hour: an assistant cannot put a video in its words. */
export function linkFor(inst: Instance, add: Add) {
  const all = links.get(inst) ?? new Map<string, Add>()
  links.set(inst, all)
  const key = newToken()
  all.set(key, add)
  setTimeout(() => all.delete(key), 3600_000).unref()
  return inst.url(`api/upload/${key}`)
}
/** Adds the file sent to such an address. One that is refused can be sent again. */
export async function sentTo(inst: Instance, key: string, file: Response) {
  const all = links.get(inst)
  const add = all?.get(key)
  if (!all || !add)
    throw new UserError('This upload link was used, or is over an hour old. Ask for a new one.')
  all.delete(key)
  try {
    return await add(file)
  } catch (e) {
    all.set(key, add)
    throw e
  }
}

/**
 * True when the file itself says it was made with AI, as ChatGPT, Gemini, Firefly and others write
 * into theirs (IPTC's "digital source type", in its XMP or its Content Credentials). One only
 * touched up with AI says so with another word. It sits near the start or the end of the file.
 */
async function saysAi(path: string) {
  const f = Bun.file(path)
  for (const part of [f.slice(0, 4_000_000), f.slice(Math.max(4_000_000, f.size - 1_000_000))])
    if (Buffer.from(await part.arrayBuffer()).includes('/trainedAlgorithmicMedia')) return true
  return false
}

/**
 * Removes files a crash left in media/ before their upload was added to the library (or after its
 * removal): no one can see them, and every backup would carry them. An hour old at least, so never
 * one still coming in.
 */
export function dropOrphans(inst: Instance) {
  const keys = new Set(
    inst.db
      .select({ k: media.fileKey })
      .from(media)
      .all()
      .map((r) => r.k),
  )
  for (const f of listFiles(inst.files.root)) {
    if (f.endsWith('.part') || keys.has(f.replace(/\.thumb\.webp$/, ''))) continue
    const p = join(inst.files.root, f)
    if (Date.now() - statSync(p).mtimeMs > 3600_000) rmSync(p, { force: true })
  }
}

/**
 * Files uploaded before videos were measured and photos checked for see-through parts: measured
 * once, at the first start after the upgrade, so their posts get the same checks as new ones.
 */
export async function measureOld(inst: Instance) {
  // Bumped when a new measure is added (video sizes: 2, HEVC: 3).
  if (inst.settings.get('mediaMeasured', 0) >= 3) return
  const rows = inst.db
    .select()
    .from(media)
    .where(
      or(
        eq(media.kind, 'video'),
        and(inArray(media.mime, ['image/png', 'image/webp']), eq(media.seeThrough, false)),
      ),
    )
    .all()
  for (const m of rows) {
    const path = inst.files.path(m.fileKey)
    const set =
      m.kind === 'video'
        ? await videoInfo(path)
            .then(({ seconds, width, height, hevc }) => ({ seconds, width, height, hevc }))
            .catch(() => ({ seconds: null }))
        : { seeThrough: await oneAtATime(() => seeThrough(path)).catch(() => false) }
    inst.db.update(media).set(set).where(eq(media.id, m.id)).run()
  }
  inst.settings.set('mediaMeasured', 3)
}

/**
 * A video's length in seconds (to the millisecond) and its size as shown, from the header of an MP4
 * or MOV (the `mvhd` and track `tkhd` boxes inside `moov`), which may sit at either end of the file.
 * Each is null when it cannot be found (WebM). `cut`: the header or the end of the video is missing.
 * `hevc`: the picture is in HEVC.
 * Reads only box headers, never the video itself.
 */
async function videoInfo(path: string) {
  const info = {
    seconds: null as number | null,
    width: null as number | null,
    height: null as number | null,
    tracks: 0,
    cut: false,
    hevc: false,
  }
  const f = Bun.file(path)
  const read = async (at: number, n: number) => {
    const b = await f.slice(at, at + n).bytes()
    return { b, v: new DataView(b.buffer, b.byteOffset, b.byteLength) }
  }
  // The boxes between `from` and `to`: each one's type, and where its insides start and end.
  async function* boxes(from: number, to: number) {
    for (let at = from, n = 0; at + 8 <= to && n < 1000; n++) {
      const { b, v } = await read(at, 16)
      let size = v.getUint32(0)
      let head = 8
      if (size === 1 && b.length === 16) [size, head] = [Number(v.getBigUint64(8)), 16]
      else if (size === 0) size = to - at
      if (size < head) return
      yield { type: String.fromCharCode(...b.subarray(4, 8)), in: [at + head, at + size] }
      at += size
    }
  }
  const find = async (type: string, from: number, to: number) => {
    for await (const x of boxes(from, to)) if (x.type === type) return x.in
    return null
  }
  let moov: number[] | null = null
  for await (const x of boxes(0, f.size)) {
    if (x.type === 'moov') moov ??= x.in
    // Only these two: some cameras add bytes of their own after the last box.
    if ((x.type === 'moov' || x.type === 'mdat') && x.in[1] > f.size) info.cut = true
  }
  if (!moov) info.cut = true
  if (!moov || info.cut) return info
  const mvhd = await find('mvhd', moov[0], moov[1])
  if (mvhd) {
    const { b, v } = await read(mvhd[0], 32)
    const [scale, length] =
      b[0] === 1
        ? [v.getUint32(20), Number(v.getBigUint64(24))]
        : [v.getUint32(12), v.getUint32(16)]
    // 0 or all ones: not known (a fragmented MP4, as screen recorders and browsers write).
    const unknown = !length || length === 0xffffffff || length >= 2 ** 64 - 1
    if (scale && !unknown) info.seconds = Math.round((length / scale) * 1000) / 1000
  }
  // The first track with a size is the picture (sound tracks have none). A phone video filmed
  // upright is stored sideways and turned by the track's matrix: its size is the turned one.
  for (let at = moov[0], n = 0; n < 20; n++) {
    const trak = await find('trak', at, moov[1])
    if (!trak) break
    info.tracks++
    const tkhd = await find('tkhd', trak[0], trak[1])
    if (tkhd) {
      const { b, v } = await read(tkhd[0], 96)
      const m = b[0] === 1 ? 52 : 40 // the matrix; width and height follow it
      if (b.length >= m + 44) {
        const [w, h] = [v.getUint32(m + 36) / 65536, v.getUint32(m + 40) / 65536].map(Math.round)
        if (w && h) {
          const turned = v.getInt32(m) === 0 // a = cos(angle): 0 when turned a quarter
          ;[info.width, info.height] = turned ? [h, w] : [w, h]
          let box: number[] | null = trak
          for (const x of ['mdia', 'minf', 'stbl', 'stsd']) box &&= await find(x, box[0], box[1])
          // How it is written comes first in the last one. The last two are Dolby Vision's.
          const first = box && (await read(box[0] + 12, 4)).b
          if (first) info.hevc = /^(hvc1|hev1|dvh1|dvhe)$/.test(String.fromCharCode(...first))
          break
        }
      }
    }
    at = trak[1]
  }
  return info
}

/**
 * Whether a photo has see-through parts, from a small copy: Bun.Image writes PNGs as 8-bit RGBA,
 * so its alpha bytes can be read after undoing each row's filter.
 */
async function seeThrough(path: string): Promise<boolean> {
  const png = await new Bun.Image(path, LIMIT).resize(64, 64, { fit: 'inside' }).png().bytes()
  const v = new DataView(png.buffer, png.byteOffset, png.byteLength)
  if (png[24] !== 8 || png[25] !== 6 || png[28] !== 0) return false
  const w = v.getUint32(16)
  const h = v.getUint32(20)
  const data: Uint8Array[] = []
  for (let at = 8; at + 8 <= png.length; at += 12 + v.getUint32(at))
    if (String.fromCharCode(...png.subarray(at + 4, at + 8)) === 'IDAT')
      data.push(png.subarray(at + 8, at + 8 + v.getUint32(at)))
  const raw = inflateSync(Buffer.concat(data))
  const n = w * 4
  let prev = new Uint8Array(n)
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (n + 1)]
    const line = raw.subarray(y * (n + 1) + 1, (y + 1) * (n + 1))
    const row = new Uint8Array(n)
    for (let x = 0; x < n; x++) {
      const a = x >= 4 ? row[x - 4] : 0
      const b = prev[x]
      const c = x >= 4 ? prev[x - 4] : 0
      const p = a + b - c
      const paeth =
        Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c)
          ? a
          : Math.abs(p - b) <= Math.abs(p - c)
            ? b
            : c
      const add = [0, a, b, (a + b) >> 1, paeth][filter] ?? 0
      row[x] = (line[x] + add) & 255
    }
    for (let x = 3; x < n; x += 4) if (row[x] < 255) return true
    prev = row
  }
  return false
}

// A failed post can be retried: it must go out as it was planned too.
const DUE = ['scheduled', 'publishing', 'failed'] as const

/**
 * Changes a file's alt text for `actor` and logs it. Only drafts follow the change: a post that is
 * due or already sent keeps the alt text it was scheduled or sent with.
 */
export function setAlt(inst: Instance, actor: Actor, id: string, typed: string) {
  // Only spaces is no alt text.
  const alt = typed.trim().normalize('NFC')
  const m = inst.db.transaction((tx) => {
    const old = tx.select({ alt: media.alt }).from(media).where(eq(media.id, id)).get()
    if (!old) throw new UserError('File not found', 'NOT_FOUND')
    if (old.alt === alt) return null
    const kept = tx.select({ id: posts.id }).from(posts).where(ne(posts.status, 'draft'))
    tx.update(postMedia)
      .set({ alt: old.alt })
      .where(and(eq(postMedia.mediaId, id), isNull(postMedia.alt), inArray(postMedia.postId, kept)))
      .run()
    return tx.update(media).set({ alt }).where(eq(media.id, id)).returning().get()
  })
  if (!m) return dto(get(inst, id))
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
    .where(and(eq(postMedia.mediaId, id), inArray(posts.status, DUE)))
    .get()!.n
  // Part of it went out with the file: it can't be taken off there (it is live), only deleted.
  const live = inst.db
    .select({ id: postTargets.postId })
    .from(postMedia)
    .innerJoin(posts, eq(posts.id, postMedia.postId))
    .innerJoin(postTargets, eq(postTargets.postId, posts.id))
    .where(
      and(
        eq(postMedia.mediaId, id),
        inArray(posts.status, DUE),
        sql`json_array_length(${postTargets.remoteParts}) > 0`,
      ),
    )
    .get()
  if (live)
    throw new UserError(
      `${m.name} is live already, on a post that did not finish going out. To delete it, delete that post first.`,
      'CONFLICT',
    )
  if (due)
    throw new UserError(
      `${due === 1 ? 'A scheduled or failed post uses' : `${due} scheduled or failed posts use`} ${m.name}. Take it off ${due === 1 ? 'that post' : 'them'} first.`,
      'CONFLICT',
    )
  inst.db.transaction((tx) => {
    noteWhatWas(tx, eq(media.id, id))
    tx.delete(media).where(eq(media.id, id)).run()
  })
  dropFiles(inst, m)
  inst.audit.add(actor, 'media.delete', `Deleted the file ${m.name}`, id)
  return { ok: true }
}

/** Posts that are out keep what their files were, which Analytics compares. */
function noteWhatWas(tx: Pick<Instance['db'], 'run'>, which: SQL | undefined) {
  tx.run(sql`UPDATE posts SET files_were = coalesce(files_were, (
      SELECT iif(max(media.kind = 'video'), 'video', iif(count(*) > 1, 'photos', 'photo'))
      FROM post_media pm JOIN media ON media.id = pm.media_id WHERE pm.post_id = posts.id))
    WHERE status = 'published' AND id IN (
      SELECT pm.post_id FROM post_media pm JOIN media ON media.id = pm.media_id WHERE ${which})`)
}

/** Deletes those of these files that no post needs (one put in a post meanwhile stays), and logs it. */
export function removeUnneeded(inst: Instance, actor: Actor, ids: string[]) {
  const which = and(inArray(media.id, ids), not(needed(inst)))
  const gone = inst.db.transaction((tx) => {
    noteWhatWas(tx, which)
    return tx.delete(media).where(which).returning().all()
  })
  for (const m of gone) dropFiles(inst, m)
  if (gone.length)
    inst.audit.add(
      actor,
      'media.delete',
      gone.length === 1
        ? `Deleted the file ${gone[0].name}`
        : `Deleted ${gone.length} files no post needed`,
    )
  return { deleted: gone.length }
}

function dropFiles(inst: Instance, m: MediaRow) {
  inst.files.remove(m.fileKey)
  inst.files.remove(`${m.fileKey}.thumb.webp`)
}

/**
 * The most pixels a photo may have (a 50-megapixel phone photo fits). Opening one takes about
 * 4 bytes a pixel, so a small file that says it is 16000 × 16000 would take a gigabyte.
 */
const MAX_PIXELS = 60_000_000
const LIMIT = { maxPixels: MAX_PIXELS }

/** The most pixels `takes` allows for this file, when it has a limit. */
export const maxPixels = (m: { kind: string; mime: string }, takes: Media) =>
  m.kind === 'video'
    ? takes.maxVideoPixels
    : (m.mime === 'image/gif' && takes.maxGifPixels) || takes.maxPixels

/** Larger than `takes` allows, by its longest side or its pixels. */
export const tooLarge = (
  m: { kind: string; mime: string; width?: number | null; height?: number | null },
  takes: Media,
) => {
  const most = maxPixels(m, takes)
  return (
    (!!takes.maxSide && Math.max(m.width ?? 0, m.height ?? 0) > takes.maxSide) ||
    (!!most && (m.width ?? 0) * (m.height ?? 0) > most)
  )
}

/** Photos that can be made smaller to fit a channel's limit (not GIFs: they would stop moving). */
export const shrinks = (mime: string) =>
  mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp'

/**
 * Runs image work one at a time: a 24-megapixel photo takes about 150 MB while it is open, so ten
 * at once (a carousel, a page of new previews) could run a small server out of memory.
 */
let imageTurn: Promise<unknown> = Promise.resolve()
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const run = imageTurn.then(work)
  imageTurn = run.catch(() => {})
  return run
}

/**
 * How long a smaller copy may be: `size`, or more for a long screenshot, which keeps as many pixels
 * as a square photo would, so its words can still be read.
 */
function longSide(size: number, m: { width?: number | null; height?: number | null }) {
  const [w, h] = [m.width || 1, m.height || 1]
  const long = Math.max(w / h, h / w)
  return Math.floor(long > 3 ? size * Math.sqrt(long) : size)
}

/**
 * A copy of a photo at most 640 px on its long side (a long screenshot up to 1568, the most Claude
 * looks at), for library tiles, the composer and AI agents, so a phone does not fetch an 8 MB photo. Made on first ask and kept next to the photo; null if unreadable.
 */
export async function thumb(inst: Instance, key: string) {
  const small = inst.files.file(`${key}.thumb.webp`)
  if (await small.exists()) return small
  return oneAtATime(async () => {
    // Asked twice at once (the library and the composer): the second finds the first one's copy.
    if (await small.exists()) return small
    const path = inst.files.path(key)
    const size = await new Bun.Image(path, LIMIT).metadata().catch(() => null)
    const side = Math.min(longSide(640, size ?? {}), 1568)
    const out = await new Bun.Image(path, LIMIT)
      .resize(side, side, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 75 })
      .blob()
      .catch(() => null)
    // Not kept (say the disk is full) is fine: it is made again next time.
    if (out) await inst.files.put(`${key}.thumb.webp`, out).catch(() => {})
    // The photo was deleted while this was made: no copy of it stays behind.
    if (!(await inst.files.file(key).exists())) inst.files.remove(`${key}.thumb.webp`)
    return out
  })
}

/** The long side of a cover: what a reel fills a phone with. */
const COVER = 1920

/**
 * Keeps a still of a video, from `at` seconds in, as its small copy and its cover (the browser takes
 * it, as nothing here reads video): one early in the video at upload, or the moment a person picks.
 * With no moment, `picture` is a photo of their own.
 */
export async function setStill(
  inst: Instance,
  actor: Actor,
  id: string,
  picture: Blob,
  at: number | null,
) {
  const m = get(inst, id)
  if (m.kind !== 'video') throw new UserError('Only a video has a cover.')
  if (at !== null && !(at >= 0 && at <= (m.seconds ?? at)))
    throw new UserError('Pick a moment in the video.')
  const name = `${m.fileKey}.thumb.webp`
  const had = await inst.files.file(name).exists()
  const out = await oneAtATime(async () =>
    new Bun.Image(await picture.bytes(), LIMIT)
      .resize(COVER, COVER, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 75 })
      .blob()
      .catch(() => null),
  )
  if (!out) throw new UserError('This picture cannot be read.')
  await inst.files.put(name, out)
  // The video was deleted meanwhile: no copy of it stays behind.
  if (!byKey(inst, m.fileKey)) return inst.files.remove(name)
  const coverPhoto = at === null ? inst.now() : null
  inst.db.update(media).set({ cover: at, coverPhoto }).where(eq(media.id, id)).run()
  if (had) inst.audit.add(actor, 'media.cover', `Changed the cover of ${m.name}`, id)
}

/**
 * Gives a video subtitles from an SRT or WebVTT file, says what language those it has are in (no
 * `text`), or takes them off (null).
 */
export function setSubtitles(
  inst: Instance,
  actor: Actor,
  id: string,
  to: { lang: string; text?: string } | null,
) {
  const m = get(inst, id)
  if (m.kind !== 'video') throw new UserError('Only a video has subtitles.')
  const srt = to && (to.text === undefined ? m.subtitles : asSrt(to.text))
  if (to && !srt) throw new UserError('This video has no subtitles yet.')
  const now = inst.db
    .update(media)
    .set({ subtitles: srt, subtitlesIn: to && to.lang })
    .where(eq(media.id, id))
    .returning()
    .get()
  if (!to && !m.subtitles) return dto(now)
  inst.audit.add(
    actor,
    'media.subtitles',
    to
      ? `${m.subtitles ? 'Changed the subtitles of' : 'Added subtitles to'} ${m.name} (${languageName(to.lang)})`
      : `Removed the subtitles of ${m.name}`,
    id,
  )
  return dto(now)
}

/** A video's still, when it has one. */
export async function still(inst: Instance, key: string) {
  const f = inst.files.file(`${key}.thumb.webp`)
  return (await f.exists()) ? f : null
}

/** A video's still as platforms take it: a JPEG at most `side` px long. */
export async function stillAsJpeg(inst: Instance, key: string, side = 1080) {
  const f = await still(inst, key)
  if (!f) return null
  return new Bun.Image(await f.bytes())
    .resize(side, side, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 80 })
    .blob()
    .catch(() => null)
}

/**
 * A JPEG copy of a photo, at most 1440 px wide, as Threads and Instagram take it. Made each time it
 * is asked for; null if unreadable.
 */
export const asJpeg = (inst: Instance, key: string) =>
  oneAtATime(() =>
    new Bun.Image(inst.files.path(key), LIMIT)
      .resize(1440, 4096, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 90 })
      .blob()
      .catch(() => null),
  )

/**
 * What a platform downloads. `jpeg`: a JPEG copy of a photo, or of a video's cover; null if it cannot
 * be made. A GIF comes whole, so it keeps moving.
 */
export async function downloadOf(
  inst: Instance,
  { fileKey, kind, mime }: MediaRow,
  jpeg: boolean,
): Promise<{ file: Blob | null; type: string }> {
  if (!jpeg || (kind === 'image' && !shrinks(mime)))
    return { file: inst.files.file(fileKey), type: mime }
  const file = await (kind === 'video' ? stillAsJpeg(inst, fileKey, 1920) : asJpeg(inst, fileKey))
  return { file, type: 'image/jpeg' }
}

/** A PNG or WebP with an EXIF chunk of its own (where it was taken, the camera). */
function hasExifChunk(b: Uint8Array, mime: string): boolean {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength)
  const type = (i: number) => String.fromCharCode(...b.subarray(i, i + 4))
  if (mime === 'image/png')
    for (let i = 8; i + 8 <= b.length; i += 12 + v.getUint32(i)) {
      if (type(i + 4) === 'eXIf') return true
      if (type(i + 4) === 'IEND') break
    }
  if (mime === 'image/webp')
    for (
      let i = 12;
      i + 8 <= b.length;
      i += 8 + v.getUint32(i + 4, true) + (v.getUint32(i + 4, true) & 1)
    )
      if (type(i) === 'EXIF') return true
  return false
}

/**
 * A photo as `takes` can take it, as Bluesky's own app does: one over maxImageBytes, one of a type
 * the channel does not show (a WebP on LinkedIn), or a JPEG, PNG or WebP whose EXIF (such as where
 * it was taken) would be shown as is, goes as a new JPEG without EXIF, at most 2048 px on its long side
 * (more for a long screenshot), then smaller or lower quality until it fits.
 */
export async function fit(m: MediaFile, takes: Media): Promise<MediaFile> {
  const max = takes.maxImageBytes
  const over = !!max && m.size > max
  const type = !!takes.imageTypes && !takes.imageTypes.includes(m.mime)
  const must = over || type || tooLarge(m, takes)
  if (m.kind !== 'image' || !shrinks(m.mime) || !(must || takes.keepsExif)) return m
  // One photo at a time from here: a carousel to four channels is forty of them. Opened by its
  // path: bytes read here would stay in memory until the next garbage collection.
  const path = (m.file as Bun.BunFile).name!
  return oneAtATime(async () => {
    if (!must && m.mime !== 'image/jpeg') {
      if (!hasExifChunk(await m.file.bytes(), m.mime)) return m
      // Only its EXIF must go: a PNG or WebP stays one, so see-through parts do not turn black.
      const img = new Bun.Image(path, LIMIT)
      const out = await (m.mime === 'image/png' ? img.png() : img.webp()).blob().catch(() => null)
      if (out && (!max || out.size <= max)) return { ...m, size: out.size, file: out }
    }
    // The side of a square with the most pixels it takes, a little less as sides are rounded.
    const most = Math.sqrt(maxPixels(m, takes) ?? Infinity) * 0.99
    for (const [size, quality] of [
      [2048, 85],
      [2048, 70],
      [1600, 70],
      [1200, 70],
      [1024, 60],
    ]) {
      const side = Math.min(longSide(Math.min(size, most), m), takes.maxSide ?? Infinity)
      const img = new Bun.Image(path, LIMIT)
        .resize(side, side, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality })
      const out = await img.blob().catch(() => null)
      if (!out) break // not an image it can read
      if (!max || out.size <= max)
        return {
          ...m,
          mime: 'image/jpeg',
          size: out.size,
          file: out,
          width: img.width,
          height: img.height,
        }
    }
    if (!over) return m // not a JPEG it can read: it goes as it is
    throw new UserError(
      `${m.name} is larger than ${+(max / 1_000_000).toFixed(1)} MB and could not be made smaller.`,
    )
  })
}
