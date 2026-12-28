import { useQuery } from '@tanstack/react-query'
import * as React from 'react'
import { flushSync } from 'react-dom'

import { BRAND } from '../../brand'
import { hasWords } from '../../core/words'
import { useApp } from '../ctx'
import { isHeic, readHeic } from '../heic'
import {
  api,
  bytes,
  downStatus,
  IMAGE_TYPES,
  isPhone,
  MAX_ALT,
  MAX_UPLOAD,
  type MediaItem,
  newKey,
  orpc,
  PDF_TYPE,
  PHOTO_TYPES,
  PIECE,
  plural,
  refresh,
  sendFile,
  shortDate,
  showDetail,
  thumbOf,
  unreachable,
  url,
  VIDEO_TYPES,
  whole,
} from '../lib'
import { isPdf, pagesOf } from '../pdf'
import { isLink } from '../sheet'
import {
  act,
  BackToList,
  ConfirmButton,
  Find,
  Icon,
  Seg,
  toast,
  toastError,
  useFocusNew,
  useInPlaceOfList,
  useKept,
} from '../ui'
import { canMakeVideos, isMkv, isSound, mkvAsMp4, movingAsVideo, soundAsVideo } from '../video'
import { canCrop, Crop } from './Crop'
import { canCut, Cut } from './Cut'
import { Subtitles, SubtitleTrack } from './Subtitles'

/** A photo, or what a video shows now, as a JPEG at most `most` px long. */
function jpegOf(from: CanvasImageSource, w: number, h: number, most = Infinity) {
  const small = Math.min(1, most / Math.max(w, h))
  const c = document.createElement('canvas')
  c.width = Math.round(w * small)
  c.height = Math.round(h * small)
  const draw = c.getContext('2d')!
  // A JPEG has no see-through parts: they would turn black.
  draw.fillStyle = '#fff'
  draw.fillRect(0, 0, c.width, c.height)
  draw.drawImage(from, 0, 0, c.width, c.height)
  return new Promise<Blob | null>((ok) => c.toBlob(ok, 'image/jpeg', 0.9))
}

/** Whether a WebP has more than one picture: it says so near its start. */
async function moves(f: File) {
  if (f.type !== 'image/webp') return false
  const head = new Uint8Array(await f.slice(0, 21).arrayBuffer())
  return String.fromCharCode(...head.slice(12, 16)) === 'VP8X' && !!(head[20] & 2)
}

/**
 * A file no channel takes as one they do: an iPhone photo (HEIC) or an AVIF saved from a web page as
 * a JPEG, a WebP that moves, an MKV or a sound as an MP4. A photo that cannot be read goes as it is, and the
 * server says what to do.
 */
async function readable(f: File, signal: AbortSignal, done: (part: number) => void): Promise<File> {
  const named = (made: Blob, type: string) => new File([made], f.name.replace(/\.\w+$/, '') + type)
  if (isMkv(f)) return named(await mkvAsMp4(f, signal), '.mp4')
  if (isSound(f) && canMakeVideos()) return named(await soundAsVideo(f, signal, done), '.mp4')
  if ('ImageDecoder' in window && canMakeVideos() && (await moves(f)))
    return named(await movingAsVideo(f, signal, done), '.mp4')
  const other = f.type.startsWith('image/') && !IMAGE_TYPES.split(',').includes(f.type)
  if (!other && !isHeic(f)) return f
  try {
    const img = await createImageBitmap(f).catch((e) => {
      if (isHeic(f)) return readHeic(f)
      throw e
    })
    const jpeg = await jpegOf(img, img.width, img.height)
    img.close()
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
async function showMoment(v: HTMLVideoElement, at: number) {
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

const frameOf = (v: HTMLVideoElement) => jpegOf(v, v.videoWidth, v.videoHeight, 1080)

/** Saves the cover of a video: what it shows `at` a moment, or a photo. */
async function sendCover(id: string, picture: Blob, at?: number) {
  const r = await fetch(url(`api/media/${id}/still${at === undefined ? '' : `?at=${at}`}`), {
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

type Cover = Pick<MediaItem, 'cover' | 'coverPhoto'>

/**
 * Picks the moment a video's cover shows: `video` moves with it, and it is saved once the person
 * stops there. Or a photo of their own.
 */
export function PickCover({
  m,
  video,
  onSaved,
}: {
  m: { id: string } & Partial<Cover>
  video: React.RefObject<HTMLVideoElement | null>
  onSaved: (now: Cover) => void
}) {
  const [at, setAt] = React.useState(m.cover ?? 0)
  const [length, setLength] = React.useState(0)
  const photo = React.useRef<HTMLInputElement>(null)
  React.useEffect(() => {
    const v = video.current
    if (!v) return
    const read = () => setLength((known) => lengthOf(v) || known)
    read()
    v.addEventListener('durationchange', read)
    return () => v.removeEventListener('durationchange', read)
  }, [])
  // The newest moment asked for: an older one still on its way is not saved.
  const newest = React.useRef(at)
  const pick = async (to: number) => {
    setAt(to)
    newest.current = to
    const v = video.current!
    try {
      await showMoment(v, to)
      await new Promise((ok) => setTimeout(ok, 400))
      if (newest.current !== to) return
      const still = await frameOf(v)
      if (!still) return
      await sendCover(m.id, still, to)
      onSaved({ cover: to, coverPhoto: null })
      toast('Cover saved')
    } catch (e) {
      if (newest.current === to) toastError(e ?? new Error('This moment cannot be shown.'))
    }
  }
  const ownPhoto = async (f: File) => {
    newest.current = -1
    try {
      const img = await createImageBitmap(f).catch(() => null)
      const jpeg = img && (await jpegOf(img, img.width, img.height, 1920))
      if (!jpeg) throw new Error('This photo cannot be read. Pick a JPEG or PNG.')
      await sendCover(m.id, jpeg)
      setAt(0)
      onSaved({ cover: null, coverPhoto: new Date() })
      // Back from the moment it stood at to its cover.
      video.current?.load()
      toast('Cover saved')
    } catch (e) {
      toastError(e)
    }
  }
  if (!length) return null
  return (
    <div className="cover">
      <label className="field">
        <span className="flabel">Cover</span>
        <input
          type="range"
          min={0}
          max={Math.floor(length * 10) / 10}
          step={0.1}
          value={at}
          aria-valuetext={m.coverPhoto ? 'Your own photo' : `${at} seconds in`}
          onChange={(e) => void pick(Number(e.target.value))}
        />
        <span className="fhelp">
          What X, Instagram, Facebook, LinkedIn, YouTube, Mastodon and Telegram show before the
          video plays. Other platforms pick their own.
        </span>
      </label>
      <input
        ref={photo}
        type="file"
        accept={PHOTO_TYPES}
        hidden
        onChange={(e) => {
          const [f] = e.target.files ?? []
          if (f) void ownPhoto(f)
          e.target.value = ''
        }}
      />
      <button type="button" className="btn sm" onClick={() => photo.current?.click()}>
        <Icon n="image" /> {m.coverPhoto ? 'Use another photo' : 'Use a photo'}
      </button>
    </div>
  )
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
  const to = `api/media?${new URLSearchParams({ name: f.name, ...more })}`
  if (f.size <= PIECE) return send(url(to), f, signal, sent)
  const whole = await sendPieces(f, signal, sent)
  return surely(url(`${to}&whole=${whole}`), new Blob(), signal, () => {})
}

/** Sends a file in pieces, and returns the id the server has it under for an hour. */
export async function sendPieces(f: File, signal: AbortSignal, sent: (part: number) => void) {
  const whole = newKey()
  const to = `api/media?${new URLSearchParams({ name: f.name, whole, size: `${f.size}` })}`
  for (let from = 0; from < f.size; from += PIECE) {
    const piece = f.slice(from, from + PIECE)
    const up = (p: number) => sent((from + p * piece.size) / f.size)
    await surely(url(`${to}&from=${from}`), piece, signal, up)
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

/** The files, with each PDF as photos of its pages. One that cannot be read says why. */
async function asPhotos(files: File[], signal: AbortSignal) {
  const all: ToSend[] = []
  for (const f of files) {
    try {
      all.push(...(isPdf(f) ? await pagesOf(f, signal) : [{ file: f }]))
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

/** Adds the file a link leads to, or the photos in a PDF. */
export async function addLink(link: string): Promise<Uploaded[]> {
  try {
    const got: Uploaded = await whole((wait) => api.media.fromLink({ url: link, wait }))
    if (got.kind === 'video') got.cover = await firstCover(url(got.path), got.id)
    return [got]
  } catch (e) {
    // One that has to be converted here first.
    const { data } = e as { data?: { convert?: { name: string; type: string } } }
    if (!data?.convert) throw e
    const { name, type } = data.convert
    const res = await fetch(url(`api/link?url=${encodeURIComponent(link)}`))
    if (!res.ok) throw e
    const file = new File([await res.blob()], name, { type })
    const { signal } = new AbortController()
    return uploadFiles(await asPhotos([file], signal), signal, () => {})
  }
}

/**
 * Files on their way up from a page: `percent` of all of them (null when there are none), and
 * `cancel` for the ones not up yet. A file added while others go up goes up too. `fetching`: the
 * server gets one by its link.
 */
export function useUploads() {
  const [percent, setPercent] = React.useState<number | null>(null)
  // How many: two pictures dropped one after the other come at once.
  const [fetching, setFetching] = React.useState(0)
  const going = React.useRef({ batches: 0, sent: 0, all: 0, stop: new AbortController() })
  const fromLink = async (link: string, done: (r: Uploaded[]) => string | void) => {
    setFetching((n) => n + 1)
    // One that fails says why, and its link stays.
    let some = false
    const ok = await act(addLink(link), (r) => {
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

export function Thumb({
  m,
  size = 28,
}: {
  m: { kind: string; path?: string; name: string } & Partial<Cover>
  size?: number
}) {
  const src = url(thumbOf(m))
  // A video from an AI agent has no still, until it gets a cover.
  const [none, setNone] = React.useState('')
  const icon = <Icon n={m.kind === 'video' ? 'video' : 'image'} size={size} />
  if (!m.path || none === src) return icon
  return (
    <>
      {/* A small copy (the server sends a GIF whole, so it keeps moving). */}
      <img className="thumb" src={src} alt="" loading="lazy" onError={() => setNone(src)} />
      {m.kind === 'video' && <span className="thumb-video">{icon}</span>}
    </>
  )
}

type Filter = 'all' | 'image' | 'video' | 'unused' | 'old'
const FILTERS: [Filter, string][] = [
  ['all', 'All'],
  ['image', 'Images'],
  ['video', 'Videos'],
  ['unused', 'Unused'],
  ['old', 'Old'],
]
const matches = (k: Filter) => (m: MediaItem) =>
  k === 'all' || (k === 'unused' ? !m.used : k === 'old' ? m.old : m.kind === k)

/** Files with all these words in their name or alt text. */
export const withWords = (items: MediaItem[], q: string) =>
  q.trim() ? items.filter((m) => hasWords(`${m.name} ${m.alt}`, q.trim())) : items

/** The box that finds files. A link pasted there adds its file, where `onLink` is given. */
export function FindFiles({
  value,
  onChange,
  onLink,
  busy,
}: {
  value: string
  onChange: React.Dispatch<React.SetStateAction<string>>
  /** True once it is in. */
  onLink?: (link: string) => Promise<boolean>
  busy: boolean
}) {
  return (
    <>
      <Find
        value={value}
        onChange={onChange}
        what="files"
        hint={onLink ? 'Find files, or paste a link' : 'Find files by name or alt text'}
        max={4000}
      />
      {onLink && isLink(value.trim()) && (
        <button
          type="button"
          className="btn sm by-link"
          aria-disabled={busy}
          // The next link may stand there by the time this one is in.
          onClick={() =>
            busy ||
            void onLink(value.trim()).then((ok) => ok && onChange((v) => (v === value ? '' : v)))
          }
        >
          <Icon n="plus" /> {busy ? 'Adding the file…' : 'Add the file at this link'}
        </button>
      )}
    </>
  )
}

/** Files shown at first, and added by each Show more: thousands at once make a phone wait. */
const PAGE = 100

export function Media() {
  const { canDraft, canWrite } = useApp()
  const q = useQuery(orpc.media.list.queryOptions())
  const [words, setWords] = useKept('words', '')
  const all = q.data?.items ?? []
  const items = withWords(all, words)
  const [f, setF] = useKept<Filter>('filter', 'all')
  const [limit, setLimit] = useKept('limit', PAGE)
  const [sel, setSel] = React.useState<string | null>(null)
  const selNow = React.useRef(sel)
  React.useEffect(() => void (selNow.current = sel), [sel])
  const { percent, upload, cancel, fetching, fromLink } = useUploads()
  const uploading = percent !== null
  const input = React.useRef<HTMLInputElement>(null)
  const shown = items.filter(matches(f))
  const cur = all.find((m) => m.id === sel) ?? null
  const page = React.useRef<HTMLDivElement>(null)
  const close = () => setSel(null)
  useInPlaceOfList(page, !!cur, close)
  const uploadBtn = React.useRef<HTMLButtonElement>(null)
  const focusNew = useFocusNew('.mtile', false)
  // The details close with the file: the keyboard goes on to the next file, not the top of the page.
  const deleted = (id: string) => {
    // Another one opened meanwhile stays open.
    if (selNow.current !== id) return
    const tile = document.querySelector(`.mtile[data-id="${id}"]`)
    const next = tile?.nextElementSibling ?? tile?.previousElementSibling ?? uploadBtn.current
    // On a phone the files show again first.
    flushSync(close)
    ;(next as HTMLElement | null)?.focus()
  }

  const deleteAll = () =>
    act(api.media.removeUnneeded({ ids: shown.map((m) => m.id) }), ({ deleted }) => {
      // The button goes with the files.
      uploadBtn.current?.focus()
      return `Deleted ${plural(deleted, 'file')}`
    })

  async function onFiles(list: ArrayLike<File> | null) {
    if (!list?.length) return
    const files = Array.from(list)
    if (input.current) input.current.value = ''
    await upload(files, (r) => {
      if (!r.length) return
      // Another one opened while it went up stays open.
      if (r.length === 1 || !isPhone()) setSel((now) => (now === sel ? r[0].id : now))
      return r.length === 1 ? `Uploaded ${r[0].name}` : `Uploaded ${r.length} files`
    })
  }
  const onLink = (link: string) =>
    fromLink(link, (r) => {
      setSel((now) => (now === sel ? r[0].id : now))
      return r.length === 1 ? `Added ${r[0].name}` : `Added ${r.length} files`
    })
  return (
    <div
      className="med"
      ref={page}
      onDragOver={(e) => {
        if (canDraft) e.preventDefault()
      }}
      onDrop={(e) => {
        if (!canDraft) return
        e.preventDefault()
        const { files, link } = droppedIn(e.dataTransfer)
        if (files.length) void onFiles(files)
        else if (link) void onLink(link)
      }}
    >
      <div className="med-main">
        <div className="med-tool">
          <Seg
            value={f}
            options={FILTERS.filter(([k]) => k !== 'old' || f === k || all.some((m) => m.old)).map(
              ([k, l]) => [
                k,
                <>
                  {l} {q.data && <span className="count">{items.filter(matches(k)).length}</span>}
                </>,
              ],
            )}
            onChange={setF}
            label="Filter media"
          />
          <span className="grow"></span>
          {q.data && (
            <span className="muted small">
              {/* Worth knowing only once a few long videos could fill it. */}
              {q.data.free !== null && q.data.free < 5e9 && `${bytes(q.data.free)} free, `}
              {bytes(q.data.bytes)} used
            </span>
          )}
          {canDraft && (
            <>
              <input
                ref={input}
                type="file"
                accept={`${PHOTO_TYPES},${VIDEO_TYPES},${PDF_TYPE}`}
                multiple
                hidden
                onChange={(e) => onFiles(e.target.files)}
              />
              {/* Not disabled while uploading: that would drop the keyboard focus to the top. */}
              <button
                ref={uploadBtn}
                type="button"
                className="btn primary sm"
                aria-disabled={uploading}
                onClick={() => !uploading && input.current?.click()}
              >
                <Icon n="upload" /> {uploading ? 'Uploading…' : 'Upload'}
                {uploading && <span>{percent}%</span>}
              </button>
              {uploading && (
                <button
                  type="button"
                  className="ghost"
                  onClick={() => {
                    cancel()
                    uploadBtn.current?.focus()
                  }}
                >
                  Cancel
                </button>
              )}
            </>
          )}
        </div>
        <FindFiles
          value={words}
          onChange={setWords}
          busy={fetching}
          onLink={canDraft ? onLink : undefined}
        />
        {(f === 'unused' || f === 'old') && canWrite && shown.length > 1 && (
          <div className="row">
            <span className="muted small grow">
              {f === 'old'
                ? 'Only on posts that went out over 3 months ago. Those stay up, but here they lose these files.'
                : 'No post uses these files.'}
            </span>
            <ConfirmButton
              className="btn sm"
              again={`Click again to delete ${shown.length} files`}
              onConfirm={() => void deleteAll()}
            >
              Delete all {shown.length} ({bytes(shown.reduce((n, m) => n + m.size, 0))})
            </ConfirmButton>
          </div>
        )}
        <div className="med-grid">
          {shown.slice(0, limit).map((m) => (
            <button
              key={m.id}
              type="button"
              className={m.id === sel ? 'mtile mtile-on' : 'mtile'}
              data-id={m.id}
              aria-pressed={m.id === sel}
              onClick={() => {
                // Open already, but maybe out of view under the files.
                if (m.id === sel) showDetail(document.querySelector('.med-side'))
                setSel(m.id)
              }}
            >
              <span className="mtile-th">
                <Thumb m={m} />
                {/* The stored file's extension, which comes from its real type. */}
                <span className="mtile-kind">{m.path.split('.').pop()!.toUpperCase()}</span>
              </span>
              <span className="mtile-name">{m.name}</span>
              <span className="mtile-meta">
                <span>{bytes(m.size)}</span>
                <span>{m.used ? `In ${plural(m.used, 'post')}` : 'Not used'}</span>
                {!m.alt && <span className="mtile-warn">No alt text</span>}
              </span>
            </button>
          ))}
        </div>
        {shown.length > limit && (
          <div className="qmore">
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                focusNew()
                setLimit(limit + PAGE)
              }}
            >
              Show more
            </button>
            <span className="muted small">
              {limit} of {shown.length}
            </span>
          </div>
        )}
        {!q.data && (
          <div className="empty" role="status">
            {q.isError ? 'Could not load the files. Try again in a moment.' : 'Loading files…'}
          </div>
        )}
        {q.data && !shown.length && !(canDraft && isLink(words.trim())) && (
          <div className="empty">
            {all.length
              ? words.trim()
                ? 'No file here has these words.'
                : 'Nothing here.'
              : canDraft
                ? `No files yet. Upload an image or a video${isPhone() ? '' : ', or drop files here'}.`
                : 'No files yet.'}
          </div>
        )}
      </div>
      {cur && (
        <Side
          key={cur.id}
          m={cur}
          onClose={close}
          onDeleted={() => deleted(cur.id)}
          onPick={setSel}
        />
      )}
    </div>
  )
}

function Side({
  m,
  onClose,
  onDeleted,
  onPick,
}: {
  m: MediaItem
  onClose: () => void
  onDeleted: () => void
  onPick: (id: string) => void
}) {
  const { canDraft, canWrite, compose, tz } = useApp()
  const [alt, setAlt] = React.useState(m.alt)
  // With the alt text as typed, even before its save comes back.
  const use = () => compose({ media: [{ ...m, alt }] })
  const saved = React.useRef<string | null>(m.alt)
  const typed = React.useRef(alt)
  const saveAlt = async () => {
    const v = typed.current
    if (v === saved.current) return
    saved.current = v
    if (!(await act(api.media.setAlt({ id: m.id, alt: v }), 'Alt text saved'))) saved.current = null
  }
  // Leaving the file (Back, another page or file) saves what was typed, as clicking away does.
  React.useEffect(() => () => void saveAlt(), [])
  const del = async () => {
    await act(api.media.remove({ id: m.id }), () => {
      onDeleted()
      return `Deleted ${m.name}`
    })
  }
  const [cropping, setCropping] = React.useState(false)
  const made = (m: Uploaded) => onPick(m.id)
  const side = React.useRef<HTMLElement>(null)
  const video = React.useRef<HTMLVideoElement>(null)
  React.useEffect(() => {
    // Beside the files, which make room for it: the one picked stays in view.
    document.querySelector(`.mtile[data-id="${m.id}"]`)?.scrollIntoView({ block: 'nearest' })
    showDetail(side.current)
  }, [])
  return (
    <aside className="med-side" aria-label="File details" ref={side} tabIndex={-1}>
      <BackToList what="All files" onClick={onClose} />
      {cropping &&
        (canCut(m) ? (
          <Cut m={{ ...m, alt }} onDone={made} onClose={() => setCropping(false)} />
        ) : (
          <Crop m={{ ...m, alt }} onDone={made} onClose={() => setCropping(false)} />
        ))}
      <div className="med-prev">
        {m.kind === 'video' ? (
          <video
            key={m.id}
            ref={video}
            src={url(m.path)}
            poster={url(thumbOf(m))}
            controls
            playsInline
            preload="metadata"
          >
            <SubtitleTrack src={url(m.path)} lang={m.subtitlesIn} />
          </video>
        ) : (
          <Thumb key={m.id} m={m} />
        )}
      </div>
      <h3 className="med-name">{m.name}</h3>
      {m.kind === 'video' && canDraft && (
        <>
          <PickCover m={m} video={video} onSaved={() => void refresh()} />
          <Subtitles m={m} />
        </>
      )}
      <dl className="kv">
        <dt>Type</dt>
        <dd>
          {m.kind === 'video' ? 'Video' : 'Image'} · {m.mime}
        </dd>
        <dt>Size</dt>
        <dd>{bytes(m.size)}</dd>
        {m.width && (
          <>
            <dt>Format</dt>
            <dd>
              {m.width} × {m.height}
            </dd>
          </>
        )}
        {!!m.seconds && (
          <>
            <dt>Length</dt>
            <dd>
              {/* Rounded up, as the length limits count it. */}
              {Math.floor(Math.ceil(m.seconds) / 60)}:
              {String(Math.ceil(m.seconds) % 60).padStart(2, '0')}
            </dd>
          </>
        )}
        {m.ai && (
          <>
            <dt>Made with</dt>
            <dd>AI, the file says</dd>
          </>
        )}
        <dt>Added</dt>
        <dd>{shortDate(m.createdAt, tz)}</dd>
        <dt>Used in</dt>
        <dd>{m.used ? plural(m.used, 'post') : 'No posts'}</dd>
        <dt>File</dt>
        <dd className="mono small">{m.path}</dd>
      </dl>
      <label className="field">
        <span className="flabel">Alt text</span>
        <textarea
          className="input med-alt"
          value={alt}
          maxLength={MAX_ALT}
          disabled={!canDraft}
          onChange={(e) => {
            typed.current = e.target.value
            setAlt(e.target.value)
          }}
          onBlur={saveAlt}
          placeholder="Describe what is in the file for people using screen readers"
        />
        <span className="fhelp">
          Used every time you attach this file. You can still change it per post.
        </span>
      </label>
      <div className="med-acts">
        {canDraft && (
          <button type="button" className="btn primary sm" onClick={use}>
            Use in new post
          </button>
        )}
        {canDraft && (canCrop(m) || canCut(m)) && (
          <button type="button" className="btn sm" onClick={() => setCropping(true)}>
            {canCut(m) ? 'Cut' : 'Crop'}
          </button>
        )}
        {canWrite && (
          <ConfirmButton className="btn sm" onConfirm={() => void del()}>
            Delete
          </ConfirmButton>
        )}
      </div>
      {canWrite && m.used > 0 && (
        <p className="muted small">
          Deleting it takes it off drafts, and off sent posts here (it stays where it went out).
          While a scheduled or failed post uses it, it cannot be deleted: take it off that post
          first.
        </p>
      )}
    </aside>
  )
}
