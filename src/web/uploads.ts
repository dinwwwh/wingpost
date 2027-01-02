// How files get into the library: converted where needed, sent, and with a cover for a video.
import * as React from 'react'

import { BRAND } from '../brand'
import { fileOf } from './canvas'
import { isHeic, readHeic } from './heic'
import {
  api,
  bytes,
  downStatus,
  IMAGE_TYPES,
  MAX_FILES,
  MAX_UPLOAD,
  type MediaItem,
  newKey,
  PIECE,
  sendFile,
  unreachable,
  url,
  whole,
} from './lib'
import { isPdf, pagesOf } from './pdf'
import { act, toastError } from './ui'
import {
  canMakeVideos,
  isRecording,
  isSound,
  movingAsVideo,
  recordingAsMp4,
  soundAsVideo,
} from './video'

/** On the page behind a link to add files (AddFiles.tsx), that link stands in for a sign-in. */
const PASS = /\/u\/([\w-]+)$/.exec(location.pathname)?.[1]
/** Who sends them, as typed on that page. */
export const sender = { name: '' }
const toMedia = (path: string, q: Record<string, string>) =>
  url(
    `api/media${path}?${new URLSearchParams({ ...q, ...(PASS && { pass: PASS, by: sender.name }) })}`,
  )

/** A photo, or what a video shows now, as a JPEG at most `most` px long. */
export function jpegOf(from: CanvasImageSource, w: number, h: number, most = Infinity) {
  const small = Math.min(1, most / Math.max(w, h))
  const c = document.createElement('canvas')
  c.width = Math.round(w * small)
  c.height = Math.round(h * small)
  const draw = c.getContext('2d')!
  // A JPEG has no see-through parts: they would turn black.
  draw.fillStyle = '#fff'
  draw.fillRect(0, 0, c.width, c.height)
  draw.drawImage(from, 0, 0, c.width, c.height)
  return fileOf(c, 'image/jpeg', 0.9)
}

/** Whether a WebP has more than one picture: it says so near its start. */
async function moves(f: File) {
  if (f.type !== 'image/webp') return false
  const head = new Uint8Array(await f.slice(0, 21).arrayBuffer())
  return String.fromCharCode(...head.slice(12, 16)) === 'VP8X' && !!(head[20] & 2)
}

/** Whether a JPEG is made for print: in four inks (CMYK), which some channels refuse or show in wrong colours. */
async function forPrint(f: File) {
  if (f.type !== 'image/jpeg') return false
  // Its colour profile, of half a megabyte, can stand before the part that says so.
  const b = new DataView(await f.slice(0, 2_000_000).arrayBuffer())
  for (let i = 2; i + 9 < b.byteLength && b.getUint8(i) === 0xff; i += 2 + b.getUint16(i + 2)) {
    const part = b.getUint8(i + 1)
    if (part >= 0xc0 && part <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(part))
      return b.getUint8(i + 9) === 4
  }
  return false
}

/**
 * A drawing (SVG), such as a logo, as a PNG, which keeps its see-through parts. Drawn large: the size
 * it gives itself is often that of an icon.
 */
async function drawn(f: File) {
  const shown = async (svg: string) => {
    const img = new Image()
    // The page may show no picture from anywhere else.
    img.src = `data:image/svg+xml,${encodeURIComponent(svg)}`
    await img.decode()
    return img
  }
  const text = await f.text()
  const { width, height } = await shown(text)
  // One that says only its shape is drawn out of shape by Firefox, so its size is written in.
  const svg = new DOMParser().parseFromString(text, 'image/svg+xml')
  svg.documentElement.setAttribute('width', `${width}`)
  svg.documentElement.setAttribute('height', `${height}`)
  const img = await shown(new XMLSerializer().serializeToString(svg))
  const by = 2000 / Math.max(width, height)
  const c = document.createElement('canvas')
  c.width = Math.round(width * by)
  c.height = Math.round(height * by)
  c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height)
  return fileOf(c, 'image/png')
}

/**
 * A file no channel takes as one they do: an iPhone photo (HEIC) or an AVIF saved from a web page as
 * a JPEG, a JPEG made for print in the colours of a screen, a drawing (SVG) as a PNG, a WebP that moves, a recording (MKV, TS) or a sound as an MP4.
 * A photo that cannot be read goes as it is, and the server says what to do.
 */
export async function readable(
  f: File,
  signal: AbortSignal,
  done: (part: number) => void,
): Promise<File> {
  const named = (made: Blob, type: string) => new File([made], f.name.replace(/\.\w+$/, '') + type)
  if (isRecording(f)) return named(await recordingAsMp4(f, signal), '.mp4')
  if (isSound(f)) return named(await soundAsVideo(f, signal, done), '.mp4')
  if ('ImageDecoder' in window && canMakeVideos() && (await moves(f)))
    return named(await movingAsVideo(f, signal, done), '.mp4')
  const other = f.type.startsWith('image/') && !IMAGE_TYPES.split(',').includes(f.type)
  if (!other && !isHeic(f) && !(await forPrint(f))) return f
  try {
    if (f.type === 'image/svg+xml') return named((await drawn(f))!, '.png')
    const img = await createImageBitmap(f).catch((e) => {
      if (isHeic(f)) return readHeic(f)
      throw e
    })
    const jpeg = await jpegOf(img, img.width, img.height).finally(() => img.close())
    return jpeg ? named(jpeg, '.jpg') : f
  } catch {
    return f
  }
}

/** Waits for a video to say `event`, 5 seconds at most. */
const heard = (v: HTMLVideoElement, event: string) =>
  new Promise((ok, fail) => {
    v.addEventListener(event, ok, { once: true })
    v.addEventListener('error', fail, { once: true })
    setTimeout(fail, 5000)
  })

/** Moves a video to `at` seconds, and answers once it shows that moment. */
export async function showMoment(v: HTMLVideoElement, at: number) {
  if (v.readyState < v.HAVE_CURRENT_DATA) {
    const loaded = heard(v, 'loadeddata')
    // An iPhone loads no picture of a video before it plays (muted, so it may).
    v.muted = true
    v.play().catch(() => {})
    await loaded
  }
  v.pause()
  const seeked = heard(v, 'seeked')
  // "seeked" can come a moment before the new picture does.
  const shown = new Promise((ok) => {
    v.requestVideoFrameCallback?.(ok)
    setTimeout(ok, 1000)
  })
  v.currentTime = at
  await seeked
  await shown
}

/**
 * How many seconds a video has, asked at each `durationchange`: 0 until it is known. A
 * recording (WebM) may not say, so its end is looked for.
 */
export function lengthOf(v: HTMLVideoElement) {
  if (v.duration === Infinity) v.currentTime = 1e9
  else if (v.duration && v.currentTime >= v.duration) v.currentTime = 0
  return Number.isFinite(v.duration) ? v.duration : 0
}

export const frameOf = (v: HTMLVideoElement) => jpegOf(v, v.videoWidth, v.videoHeight, 1080)

/** Saves the cover of a video: what it shows `at` a moment, or a photo. */
export async function sendCover(id: string, picture: Blob, at?: number) {
  const r = await fetch(toMedia(`/${id}/still`, at === undefined ? {} : { at: `${at}` }), {
    method: 'POST',
    body: picture,
  })
  if (!r.ok)
    throw new Error((await r.json().catch(() => null))?.error ?? 'The cover was not saved.')
}

/**
 * Gives a video just uploaded a picture from early in it, for the library, and as its cover: nothing
 * on the server reads video. None where the browser cannot play it, or takes too long.
 */
export async function firstCover(src: string, id: string): Promise<number | null> {
  const v = document.createElement('video')
  v.muted = true
  v.playsInline = true
  v.preload = 'auto'
  v.src = src
  try {
    if (v.readyState < v.HAVE_METADATA) await heard(v, 'loadedmetadata')
    // Many videos start black.
    const at = Math.min(1, v.duration / 2 || 0)
    await showMoment(v, at)
    const still = await frameOf(v)
    if (!still) return null
    await sendCover(id, still, at)
    return at
  } catch {
    return null
  } finally {
    URL.revokeObjectURL(src)
    v.removeAttribute('src')
    v.load()
  }
}

export type Uploaded = Pick<
  MediaItem,
  'id' | 'name' | 'kind' | 'alt' | 'path' | 'width' | 'height' | 'cover'
>

/**
 * Sends one file, a large one in pieces, and returns it as the library has it. `of`: the id of the
 * file it was made from, and `start` the second of that video it starts at.
 */
export async function sendWhole(
  f: File,
  signal: AbortSignal,
  sent: (part: number) => void,
  more?: { of?: string; alt?: string; start?: string },
): Promise<Uploaded> {
  const q = { name: f.name, ...more }
  if (f.size <= PIECE) return send(toMedia('', q), f, signal, sent)
  const whole = await sendPieces(f, signal, sent)
  return surely(toMedia('', { ...q, whole }), new Blob(), signal, () => {})
}

/** Sends a file in pieces, and returns the id the server has it under for an hour. */
export async function sendPieces(f: File, signal: AbortSignal, sent: (part: number) => void) {
  const whole = newKey()
  const q = { name: f.name, whole, size: `${f.size}` }
  for (let from = 0; from < f.size; from += PIECE) {
    const piece = f.slice(from, from + PIECE)
    const up = (p: number) => sent((from + p * piece.size) / f.size)
    await surely(toMedia('', { ...q, from: `${from}` }), piece, signal, up)
  }
  return whole
}

/** A phone changing networks: only this piece goes again. */
async function surely(...what: Parameters<typeof send>) {
  const signal = what[2]
  for (let tries = 1; ; tries++) {
    signal.throwIfAborted()
    try {
      return await send(...what)
    } catch (e) {
      if (tries === 10 || signal.aborted || !unreachable(e)) throw e
      await new Promise((ok) => {
        setTimeout(ok, tries * 2000)
        signal.addEventListener('abort', ok)
      })
    }
  }
}
async function send(to: string, body: Blob, signal: AbortSignal, sent: (part: number) => void) {
  const r = await sendFile(to, body, signal, sent)
  // The proxy could not reach the server just then.
  if (downStatus(r.status)) throw new TypeError(`Failed to fetch: ${r.status}`)
  // Not the server's own answer: it takes any file this far.
  if (r.status === 413)
    throw new Error(
      `The proxy in front of ${BRAND.name} refuses ${bytes(body.size)} at once. Raise its upload limit to ${bytes(PIECE)}.`,
    )
  if (!r.ok)
    throw new Error((await r.json().catch(() => null))?.error ?? `Upload failed (${r.status})`)
  return r.json()
}

type ToSend = { file: File; alt?: string }
/** What a document said of its pictures. */
export const altOf = new WeakMap<File, string>()

/**
 * Uploads files one at a time, each as the body (oRPC is JSON only), and returns the ones that
 * made it: a file that fails says why and the rest still go up. `sent` hears the bytes as they go.
 * Plain JSON, so only the fields used here (dates would arrive as strings).
 */
async function uploadFiles(
  files: ToSend[],
  signal: AbortSignal,
  sent: (bytes: number) => void,
): Promise<Uploaded[]> {
  const out = []
  for (const { file, alt } of files) {
    let part = 0
    const upTo = (p: number) => {
      sent((p - part) * file.size)
      part = p
    }
    try {
      // Making it another kind of file is the first half of the way.
      let made = 0
      const f = await readable(file, signal, (p) => upTo((made = p / 2)))
      // The server stops larger ones before reading them, with no word on why.
      if (f.size > MAX_UPLOAD) throw new Error(`${f.name} is larger than 8 GB.`)
      if (signal.aborted) break
      const got = await sendWhole(
        f,
        signal,
        (p) => upTo(made + p * (1 - made)),
        alt ? { alt } : undefined,
      )
      // Before the file shows, so its picture is there; without one it shows an icon.
      if (got.kind === 'video') got.cover = await firstCover(URL.createObjectURL(f), got.id)
      out.push(got)
    } catch (e) {
      if (signal.aborted) break
      toastError(e)
    }
    upTo(1)
  }
  return out
}

/** A file with posts in it, or the words of one, not a photo. */
const isPlan = (f: File) => /\.(?:xlsx|ods|csv|tsv|docx|odt|txt|md)$/i.test(f.name)
/** The plan dropped here. Together with other files, nobody can tell what is to become of those. */
export const planIn = (files: File[] = []) =>
  files.length === 1 && isPlan(files[0]) ? files[0] : undefined

/** The files, with each PDF as photos of its pages. One that cannot be read says why. */
async function asPhotos(files: File[], signal: AbortSignal) {
  const all: ToSend[] = []
  for (const f of files) {
    try {
      if (isPlan(f))
        throw new Error(
          `${f.name} is no photo or video. Drop it on a new post: the posts or the words in it come there.`,
        )
      all.push(...(isPdf(f) ? await pagesOf(f, signal) : [{ file: f, alt: altOf.get(f) }]))
    } catch (e) {
      toastError(e)
    }
  }
  return all
}

/**
 * What was dropped here: files, or the link of a picture dragged from another page, as not every
 * browser hands over a file of it. A picture of this page is here already.
 */
export function droppedIn(drag: DataTransfer): { files: File[]; link?: string } {
  const files = [...drag.files]
  if (!drag.types.includes('text/uri-list')) return { files }
  const page = new DOMParser().parseFromString(drag.getData('text/html'), 'text/html')
  const link = page.querySelector('img')?.src ?? ''
  if (link && new URL(link).origin === location.origin) return { files: [] }
  return { files, link: /^https?:/.test(link) ? link : undefined }
}

/** Of a folder, for the library. */
export const MANY_FILES = 200

/** Adds the file a link leads to, or the photos in a PDF, or what a folder or an album holds. */
export async function addLink(link: string, most = MAX_FILES): Promise<Uploaded[]> {
  try {
    const got: Uploaded = await whole((wait) => api.media.fromLink({ url: link, wait }))
    if (got.kind === 'video') got.cover = await firstCover(url(got.path), got.id)
    return [got]
  } catch (e) {
    type Data = { convert?: { name: string; type: string }; several?: string[] }
    const { data } = e as { data?: Data }
    if (data?.several) return addAll(data.several, most)
    // One that has to be converted here first.
    if (!data?.convert) throw e
    const { name, type } = data.convert
    const res = await fetch(url(`api/link?url=${encodeURIComponent(link)}`))
    if (!res.ok) throw e
    return addFile(new File([await res.blob()], name, { type }))
  }
}
/** The files of a folder, some at a time. One that fails is named, and the others come. */
async function addAll(links: string[], most: number) {
  if (links.length > most)
    throw new Error(
      most === MAX_FILES
        ? `It holds ${links.length} files, too many for a post. Add its link in Media, and pick from there.`
        : `It holds ${links.length} files, and ${most} can be added at once. To get only new ones from now on, follow it: Get files from others.`,
    )
  const all: Uploaded[] = []
  let failed: Error | undefined
  for (let i = 0; i < links.length; i += 4)
    for (const got of await Promise.allSettled(links.slice(i, i + 4).map((x) => addLink(x))))
      if (got.status === 'fulfilled') all.push(...got.value)
      else failed ??= got.reason
  if (failed && !all.length) throw failed
  if (failed) toastError(failed)
  return all
}
/** Adds one file, without a way to stop it. */
export async function addFile(file: File) {
  const { signal } = new AbortController()
  return uploadFiles(await asPhotos([file], signal), signal, () => {})
}

/**
 * Files on their way up from a page: `percent` of all of them (null when there are none), and
 * `cancel` for the ones not up yet. A file added while others go up goes up too. `fetching`: the
 * server gets one by its link.
 */
export function useUploads(most = MAX_FILES) {
  const [percent, setPercent] = React.useState<number | null>(null)
  // How many: two pictures dropped one after the other come at once.
  const [fetching, setFetching] = React.useState(0)
  const going = React.useRef({ batches: 0, sent: 0, all: 0, stop: new AbortController() })
  const fromLink = async (link: string, done: (r: Uploaded[]) => string | void) => {
    setFetching((n) => n + 1)
    // One that fails says why, and its link stays.
    let some = false
    const ok = await act(addLink(link, most), (r) => {
      some = r.length > 0
      return some ? done(r) : undefined
    })
    setFetching((n) => n - 1)
    return ok && some
  }
  const upload = async (files: File[], done: (r: Uploaded[]) => string | void) => {
    // Files added after Cancel are new ones, even while the cancelled ones wind down.
    if (!going.current.batches || going.current.stop.signal.aborted)
      going.current = { batches: 0, sent: 0, all: 0, stop: new AbortController() }
    const g = going.current
    const show = () => {
      if (going.current === g) setPercent(Math.floor((g.sent / (g.all || 1)) * 100))
    }
    g.batches++
    show()
    // A phone left alone locks after a minute, which stops the upload. (Only over https.) Leaving
    // the page lets go of the lock, so coming back asks for it again.
    let awake: WakeLockSentinel | undefined
    let over = false
    const stayAwake = () => {
      if (document.hidden) return
      navigator.wakeLock
        ?.request('screen')
        .then((lock) => (over ? lock.release() : void (awake = lock)))
        .catch(() => {})
    }
    document.addEventListener('visibilitychange', stayAwake)
    stayAwake()
    const end = () => {
      if (over) return
      over = true
      document.removeEventListener('visibilitychange', stayAwake)
      void awake?.release()
      if (!--g.batches && going.current === g) setPercent(null)
    }
    const send = async () => {
      const all = await asPhotos(files, g.stop.signal)
      for (const { file } of all) g.all += file.size
      show()
      return uploadFiles(all, g.stop.signal, (n) => {
        g.sent += n
        show()
      })
    }
    await act(send(), (r) => {
      const said = done(r)
      // Over once the files are in, not once every list has loaded again.
      end()
      return said
    })
    end()
  }
  return {
    percent,
    upload,
    cancel: () => going.current.stop.abort(),
    fetching: fetching > 0,
    fromLink,
  }
}
