import { keepPreviousData, useQuery } from '@tanstack/react-query'
import * as React from 'react'
import { flushSync } from 'react-dom'

import { fileWords } from '../../app/labels'
import { isLink } from '../../app/plan/columns'
import { hasWords } from '../../core/words'
import { useApp } from '../ctx'
import {
  api,
  bytes,
  isPhone,
  MAX_ALT,
  type MediaItem,
  names,
  onlyHere,
  orpc,
  PDF_TYPE,
  PHOTO_TYPES,
  plural,
  postText,
  queryClient,
  refresh,
  shortDate,
  showDetail,
  thumbOf,
  url,
  VIDEO_TYPES,
} from '../lib'
import {
  act,
  BackToList,
  ConfirmButton,
  Find,
  Icon,
  Seg,
  StateMark,
  toast,
  toastError,
  useFocusNew,
  useInPlaceOfList,
  useKept,
  useOneAtATime,
  useSettled,
} from '../ui'
import {
  droppedIn,
  frameOf,
  jpegOf,
  lengthOf,
  MANY_FILES,
  sendCover,
  showMoment,
  type Uploaded,
  useUploads,
} from '../uploads'
import { canCrop, Crop } from './Crop'
import { canCut, Cut } from './Cut'
import { fileLabels, LabelsOf, LabelThese, PickLabel } from './Labels'
import { PrintCode } from './PrintCode'
import { LinkToSend, ShareBox } from './Shared'
import { Subtitles, SubtitleTrack } from './Subtitles'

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
  // Where the slider was put, until another cover is saved, here or under another channel's preview.
  const [moved, setMoved] = React.useState<{ from: Cover['cover'] | undefined; to: number }>()
  const at = moved && moved.from === m.cover ? moved.to : (m.cover ?? 0)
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
  const newest = React.useRef(-1)
  const pick = async (to: number) => {
    setMoved({ from: m.cover, to })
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
      setMoved(undefined)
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
          What X, Instagram, Facebook, LinkedIn, YouTube, PeerTube, Mastodon and Telegram show
          before the video plays. Other platforms pick their own.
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

/** As many as a post takes. */
const MOST = 100

/** Files with all these words in their name, alt text or labels, or in a post they are in. */
export function useWithWords(items: MediaItem[], typed: string) {
  const words = typed.trim()
  const q = useSettled(words)
  const asks = !!q && !isLink(q) && q.length <= 100
  const { data } = useQuery({
    ...orpc.media.inPosts.queryOptions({ input: { q } }),
    enabled: asks,
    placeholderData: keepPreviousData,
  })
  if (!words) return items
  const inPosts = new Set(asks ? data : [])
  return items.filter((m) => hasWords(fileWords(m), words) || inPosts.has(m.id))
}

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
        hint={
          onLink ? 'Find files, or paste a link' : 'Find files by name, alt text, label or post'
        }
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

/** A link with which staff or a client send the photos they have. */
function AskForFiles() {
  const its = orpc.media.link.queryOptions()
  // Asked each time one looks: it may have been stopped on another device.
  const { data } = useQuery({ ...its, staleTime: 0 })
  const [open, setOpen] = React.useState(false)
  if (!data) return null
  const label = 'Get files from others'
  return (
    <>
      <button type="button" className="btn sm" onClick={() => setOpen(true)}>
        <Icon n="globe" /> {label}
      </button>
      {open && (
        <ShareBox
          title={label}
          about="Send a link to staff or a client. They add photos and videos from their phone, without a sign-in, and see nothing of what is here. You are told when some arrive. The link works until you stop it."
          onClose={() => setOpen(false)}
        >
          <LinkToSend
            label="Make a link"
            link={data.link}
            put={async (on) => {
              queryClient.setQueryData(its.queryKey, await api.media.setLink({ on }))
            }}
          />
          {data.link && !onlyHere(data.link) && (
            <PrintCode link={data.link} name="send-us-your-photos.png" />
          )}
          <FollowFolders />
        </ShareBox>
      )}
    </>
  )
}

/** Shared folders and albums whose new files come here by themselves. */
function FollowFolders() {
  const folders = useQuery({ ...orpc.followedFolders.list.queryOptions(), staleTime: 0 }).data ?? []
  const [link, setLink] = React.useState('')
  const [busy, one] = useOneAtATime()
  return (
    <div className="follow">
      <strong>Or follow a folder</strong>
      <p className="muted small">
        What someone, or your phone, adds from now on to a shared folder or album comes here by
        itself, within about 15 minutes. It can be on iCloud, Google Drive, Google Photos, Nextcloud
        or Immich.
      </p>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault()
          void one(() =>
            act(api.followedFolders.add({ link: link.trim() }), ({ title }) => {
              // Another one may be typed by now.
              setLink((now) => (now === link ? '' : now))
              return `Following ${title}`
            }),
          )
        }}
      >
        <input
          className="input grow"
          type="url"
          aria-label="Link of the folder"
          placeholder="https://photos.icloud.com/shared/album/…"
          value={link}
          onChange={(e) => setLink(e.target.value)}
        />
        <button type="submit" className="btn sm" disabled={busy || !link.trim()}>
          Follow
        </button>
      </form>
      {folders.map((f) => (
        <div key={f.id} className="row">
          <div className="grow">
            <a href={f.link} target="_blank" rel="noreferrer">
              {f.title}
            </a>
            {f.error && <div className="err small">{f.error}</div>}
          </div>
          <ConfirmButton
            className="ghost"
            again="Click again to stop"
            onConfirm={() =>
              void act(
                api.followedFolders.remove({ id: f.id }),
                'Followed no more. Its files are kept.',
              )
            }
          >
            Stop
          </ConfirmButton>
        </div>
      ))}
    </div>
  )
}

/** Files shown at first, and added by each Show more: thousands at once make a phone wait. */
const PAGE = 100

export function Media() {
  const { canDraft, canWrite, compose } = useApp()
  const q = useQuery(orpc.media.list.queryOptions())
  const [words, setWords] = useKept('words', '')
  const all = q.data?.items ?? []
  const [kept, setLabel] = useKept('label', '')
  // One that no file has any more shows all.
  const label = all.some((m) => m.labels.includes(kept)) ? kept : ''
  const items = useWithWords(all, words).filter((m) => !label || m.labels.includes(label))
  const [f, setF] = useKept<Filter>('filter', 'all')
  const [limit, setLimit] = useKept('limit', PAGE)
  const [sel, setSel] = React.useState<string | null>(null)
  const selNow = React.useRef(sel)
  React.useEffect(() => void (selNow.current = sel), [sel])
  const { percent, upload, cancel, fetching, fromLink } = useUploads(MANY_FILES)
  const uploading = percent !== null
  const input = React.useRef<HTMLInputElement>(null)
  const shown = items.filter(matches(f))
  const byId = new Map(all.map((m) => [m.id, m]))
  // Null: a press on a file opens it.
  const [picked, setPicked] = React.useState<string[] | null>(null)
  const on = new Set(picked)
  const these = [...on].flatMap((id) => byId.get(id) ?? [])
  const unseen = these.length - shown.filter((m) => on.has(m.id)).length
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

  const deletePicked = () =>
    act(api.media.removeUnneeded({ ids: these.map((m) => m.id) }), ({ deleted }) => {
      const left = these.length - deleted
      return [
        deleted && `Deleted ${plural(deleted, 'file')}.`,
        left &&
          `${plural(left, 'file')} ${left === 1 ? 'stays' : 'stay'}: a post needs ${left === 1 ? 'it' : 'them'}.`,
      ]
        .filter(Boolean)
        .join(' ')
    })

  /** What comes in while only one label shows gets it too. */
  const withLabel = (made: { id: string }[]) => {
    if (label && made.length)
      void act(api.media.label({ ids: made.map((m) => m.id), add: [label] }))
  }

  async function onFiles(list: ArrayLike<File> | null) {
    if (!list?.length) return
    const files = Array.from(list)
    if (input.current) input.current.value = ''
    await upload(files, (r) => {
      if (!r.length) return
      withLabel(r)
      // Another one opened while it went up stays open.
      if (r.length === 1 || !isPhone()) setSel((now) => (now === sel ? r[0].id : now))
      return r.length === 1 ? `Uploaded ${r[0].name}` : `Uploaded ${r.length} files`
    })
  }
  const onLink = (link: string) =>
    fromLink(link, (r) => {
      withLabel(r)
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
          {canWrite && <AskForFiles />}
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
        {(shown.length > 0 || label) && (
          <div className="row">
            <PickLabel files={all} value={label} onChange={setLabel} />
            {canDraft && shown.length > 0 && !picked && (
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  close()
                  setPicked([])
                }}
              >
                Select
              </button>
            )}
          </div>
        )}
        {picked && (
          <div className="med-many" role="group" aria-label="Selected files">
            <span className="small" role="status">
              {these.length
                ? `${these.length} selected${unseen ? `, ${unseen} not shown here` : ''}`
                : 'Click the files you want'}
            </span>
            <button
              type="button"
              className="btn sm"
              onClick={() => setPicked(shown.map((m) => m.id))}
            >
              All {shown.length}
            </button>
            {these.length > 0 && (
              <>
                <LabelThese items={these} what="file" put={api.media.label} />
                {these.length <= MOST && (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => compose({ media: these })}
                  >
                    Use in new post
                  </button>
                )}
                {canWrite && (
                  <ConfirmButton
                    className="btn sm"
                    again={`Click again to delete ${plural(these.length, 'file')}`}
                    onConfirm={() => void deletePicked()}
                  >
                    Delete
                  </ConfirmButton>
                )}
              </>
            )}
            <button type="button" className="btn sm" onClick={() => setPicked(null)}>
              Done
            </button>
          </div>
        )}
        {!picked && (f === 'unused' || f === 'old') && canWrite && shown.length > 1 && (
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
              className={m.id === sel || on.has(m.id) ? 'mtile mtile-on' : 'mtile'}
              data-id={m.id}
              aria-pressed={picked ? on.has(m.id) : m.id === sel}
              onClick={() => {
                if (picked) {
                  setPicked(on.has(m.id) ? picked.filter((id) => id !== m.id) : [...picked, m.id])
                  return
                }
                // Open already, but maybe out of view under the files.
                if (m.id === sel) showDetail(document.querySelector('.med-side'))
                setSel(m.id)
              }}
            >
              <span className="mtile-th">
                <Thumb m={m} />
                {/* The stored file's extension, which comes from its real type. */}
                <span className="mtile-kind">{m.path.split('.').pop()!.toUpperCase()}</span>
                {on.has(m.id) && (
                  <span className="mtile-tick">
                    <Icon n="check" size={14} />
                  </span>
                )}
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
          known={fileLabels(all)}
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
  known,
}: {
  m: MediaItem
  onClose: () => void
  onDeleted: () => void
  onPick: (id: string) => void
  /** The labels that files have. */
  known: string[]
}) {
  const { canDraft, canWrite, compose, tz, state } = useApp()
  const shown = state.channels.filter((c) => c.media.byUrl === 'lasting')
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
  /** A copy keeps the labels. */
  const made = async (copy: Uploaded) => {
    if (m.labels.length) await act(api.media.label({ ids: [copy.id], add: m.labels }))
    onPick(copy.id)
  }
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
        <dd>{m.used ? <UsedIn key={m.id} m={m} /> : 'No posts'}</dd>
        <dt>File</dt>
        <dd className="mono small">{m.path}</dd>
      </dl>
      <label className="field">
        <span className="flabel">Alt text</span>
        <textarea
          className="input"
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
      {canDraft ? (
        <LabelsOf m={m} known={known} />
      ) : (
        m.labels.length > 0 && <p className="small">Labels: {m.labels.join(', ')}</p>
      )}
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
          Deleting it takes it off drafts, and off sent posts here (it stays where it went out
          {shown.length > 0 && `, but for ${names(shown)}, where it is shown from here`}
          ). While a scheduled or failed post uses it, it cannot be deleted: take it off that post
          first.
        </p>
      )}
    </aside>
  )
}

/** The posts a file is on, those still to come first: each opens. */
function UsedIn({ m }: { m: MediaItem }) {
  const { compose, tz } = useApp()
  const [all, setAll] = React.useState(false)
  const q = useQuery({
    ...orpc.posts.list.queryOptions({
      input: { file: m.id, order: 'next', ...(!all && { limit: 3 }) },
    }),
    placeholderData: keepPreviousData,
  })
  const list = q.data ?? []
  return (
    <>
      {plural(m.used, 'post')}
      <ul className="used-in">
        {list.map((p) => {
          const at = p.publishedAt ?? p.scheduledAt
          return (
            <li key={p.id}>
              <button type="button" className="link" onClick={() => compose({ id: p.id })}>
                {postText(p)}
              </button>
              {at && <span className="muted small">{shortDate(at, tz)}</span>}
              <StateMark p={p} />
            </li>
          )
        })}
      </ul>
      {!all && list.length > 0 && m.used > list.length && (
        <button type="button" className="link small" onClick={() => setAll(true)}>
          Show all
        </button>
      )}
    </>
  )
}
