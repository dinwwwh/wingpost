import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { useApp } from '../ctx'
import {
  api,
  ask,
  bytes,
  IMAGE_TYPES,
  isPhone,
  MAX_ALT,
  MAX_UPLOAD,
  type MediaItem,
  orpc,
  plural,
  shortDate,
  showDetail,
  url,
  VIDEO_TYPES,
} from '../lib'
import { act, ConfirmButton, Icon, Seg, toastError } from '../ui'

/**
 * An iPhone photo (HEIC) as a JPEG, where the browser can read it (Safari): the server cannot.
 * Elsewhere it goes as it is, and the server says what to do.
 */
async function heicAsJpeg(f: File): Promise<File> {
  if (!/^image\/hei[cf]$/.test(f.type) && !/\.hei[cf]$/i.test(f.name)) return f
  try {
    const img = await createImageBitmap(f)
    const c = document.createElement('canvas')
    c.width = img.width
    c.height = img.height
    c.getContext('2d')!.drawImage(img, 0, 0)
    img.close()
    const jpeg = await new Promise<Blob | null>((ok) => c.toBlob(ok, 'image/jpeg', 0.9))
    return jpeg ? new File([jpeg], f.name.replace(/\.hei[cf]$/i, '') + '.jpg') : f
  } catch {
    return f
  }
}

/**
 * Uploads files one at a time, each as the body (oRPC is JSON only), and returns the ones that
 * made it: a file that fails says why and the rest still go up. Plain JSON, so only the fields
 * used here (dates would arrive as strings).
 */
export async function uploadFiles(
  files: FileList | File[],
): Promise<Pick<MediaItem, 'id' | 'name' | 'kind' | 'alt' | 'path'>[]> {
  const out = []
  for (const file of files) {
    try {
      const f = await heicAsJpeg(file)
      // The server stops larger ones before reading them, with no word on why.
      if (f.size > MAX_UPLOAD) throw new Error(`${f.name} is larger than 512 MB.`)
      const r = await ask(url(`api/media?name=${encodeURIComponent(f.name)}`), {
        method: 'POST',
        body: f,
      })
      if (!r.ok)
        throw new Error((await r.json().catch(() => null))?.error ?? `Upload failed (${r.status})`)
      out.push(await r.json())
    } catch (e) {
      toastError(e)
    }
  }
  return out
}

export function Thumb({
  m,
  size = 28,
}: {
  m: { kind: string; path?: string; name: string }
  size?: number
}) {
  if (m.kind === 'image' && m.path)
    // A small copy (the server sends a GIF whole, so it keeps moving).
    return <img className="thumb" src={url(`${m.path}?thumb`)} alt="" loading="lazy" />
  return <Icon n={m.kind === 'video' ? 'video' : 'image'} size={size} />
}

type Filter = 'all' | 'image' | 'video' | 'unused'
const FILTERS: [Filter, string][] = [
  ['all', 'All'],
  ['image', 'Images'],
  ['video', 'Videos'],
  ['unused', 'Unused'],
]
const matches = (k: Filter) => (m: MediaItem) =>
  k === 'all' || (k === 'unused' ? !m.used : m.kind === k)

export function Media() {
  const { canDraft } = useApp()
  const q = useQuery(orpc.media.list.queryOptions())
  const items = q.data?.items ?? []
  const [f, setF] = React.useState<Filter>('all')
  const [sel, setSel] = React.useState<string | null>(null)
  const [uploads, setUploads] = React.useState(0)
  const uploading = uploads > 0
  const input = React.useRef<HTMLInputElement>(null)
  const shown = items.filter(matches(f))
  const cur = items.find((m) => m.id === sel) ?? null
  const uploadBtn = React.useRef<HTMLButtonElement>(null)
  // The details close with the file: the keyboard goes on to the next file, not the top of the page.
  const deleted = (id: string) => {
    const i = shown.findIndex((m) => m.id === id)
    const next = shown[i + 1] ?? shown[i - 1]
    const tile = next && document.querySelector<HTMLElement>(`.mtile[data-id="${next.id}"]`)
    ;(tile ?? uploadBtn.current)?.focus()
    setSel(null)
  }

  // Files dropped while others go up go up too, as in the composer: none is left out.
  async function onFiles(list: FileList | null) {
    if (!list?.length) return
    const files = [...list]
    if (input.current) input.current.value = ''
    setUploads((n) => n + 1)
    await act(uploadFiles(files), (r) => {
      if (!r.length) return
      setSel(r[0].id)
      return r.length === 1 ? `Uploaded ${r[0].name}` : `Uploaded ${r.length} files`
    })
    setUploads((n) => n - 1)
  }
  return (
    <div
      className="med"
      onDragOver={(e) => {
        if (canDraft) e.preventDefault()
      }}
      onDrop={(e) => {
        if (!canDraft) return
        e.preventDefault()
        void onFiles(e.dataTransfer.files)
      }}
    >
      <div className="med-main">
        <div className="med-tool">
          <Seg
            value={f}
            options={FILTERS.map(([k, l]) => [
              k,
              <>
                {l} {q.data && <span className="count">{items.filter(matches(k)).length}</span>}
              </>,
            ])}
            onChange={setF}
            label="Filter media"
          />
          <span className="grow"></span>
          {q.data && <span className="muted small">{bytes(q.data.bytes)} used</span>}
          {canDraft && (
            <>
              <input
                ref={input}
                type="file"
                accept={`${IMAGE_TYPES},${VIDEO_TYPES}`}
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
              </button>
            </>
          )}
        </div>
        <div className="med-grid">
          {shown.map((m) => (
            <button
              key={m.id}
              type="button"
              className={m.id === sel ? 'mtile mtile-on' : 'mtile'}
              data-id={m.id}
              aria-pressed={m.id === sel}
              onClick={() => setSel(m.id)}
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
        {!q.data && (
          <div className="empty" role="status">
            {q.isError ? 'Could not load the files. Try again in a moment.' : 'Loading files…'}
          </div>
        )}
        {q.data && !shown.length && (
          <div className="empty">
            {items.length
              ? 'Nothing here.'
              : canDraft
                ? `No files yet. Upload an image or a video${isPhone() ? '' : ', or drop files here'}.`
                : 'No files yet.'}
          </div>
        )}
      </div>
      {cur && <Side key={cur.id} m={cur} onDeleted={() => deleted(cur.id)} />}
    </div>
  )
}

function Side({ m, onDeleted }: { m: MediaItem; onDeleted: () => void }) {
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
    if (await act(api.media.remove({ id: m.id }), `Deleted ${m.name}`)) onDeleted()
  }
  const side = React.useRef<HTMLElement>(null)
  React.useEffect(() => showDetail(side.current), [])
  return (
    <aside className="med-side" aria-label="File details" ref={side}>
      <div className="med-prev">
        {m.kind === 'video' ? (
          <video src={url(m.path)} controls preload="metadata" />
        ) : (
          <Thumb m={m} />
        )}
      </div>
      <h3 className="med-name">{m.name}</h3>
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
