import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { useApp } from '../ctx'
import { api, bytes, orpc, refresh, shortDate, url } from '../lib'
import { Icon, toast, toastError } from '../ui'

export type MediaItem = {
  id: string
  name: string
  kind: string
  mime: string
  size: number
  width: number | null
  height: number | null
  alt: string
  createdAt: Date
  used: number
  path: string
}

/** Uploads files through the multipart endpoint (oRPC is JSON only). */
// Plain JSON, so only the fields used here (dates would arrive as strings).
export async function uploadFiles(
  files: FileList | File[],
): Promise<Pick<MediaItem, 'id' | 'name' | 'kind' | 'alt' | 'path'>[]> {
  const fd = new FormData()
  for (const f of files) fd.append('file', f)
  const r = await fetch(url('api/media'), { method: 'POST', body: fd })
  if (!r.ok)
    throw new Error((await r.json().catch(() => null))?.error ?? `Upload failed (${r.status})`)
  return r.json()
}

export function Thumb({
  m,
  size = 28,
}: {
  m: { kind: string; path?: string; name: string }
  size?: number
}) {
  if (m.kind === 'image' && m.path)
    return (
      <img
        src={url(m.path)}
        alt=""
        loading="lazy"
        style={{
          width: '100%',
          height: '100%',
          objectFit: 'cover',
          position: 'absolute',
          inset: 0,
        }}
      />
    )
  return <Icon n={m.kind === 'video' ? 'video' : 'image'} size={size} />
}

export function Media() {
  const { canDraft, canWrite, compose, tz } = useApp()
  const q = useQuery(orpc.media.list.queryOptions())
  const items = (q.data?.items ?? []) as MediaItem[]
  const [f, setF] = React.useState<'all' | 'image' | 'video' | 'unused'>('all')
  const [sel, setSel] = React.useState<string | null>(null)
  const input = React.useRef<HTMLInputElement>(null)
  const shown = items.filter((m) => f === 'all' || (f === 'unused' ? !m.used : m.kind === f))
  const cur = items.find((m) => m.id === sel) ?? null
  const count = (k: typeof f) =>
    items.filter((m) => k === 'all' || (k === 'unused' ? !m.used : m.kind === k)).length

  async function onFiles(list: FileList | null) {
    if (!list?.length) return
    try {
      const r = await uploadFiles(list)
      toast(r.length === 1 ? `Uploaded ${r[0].name}` : `Uploaded ${r.length} files`)
      setSel(r[0]?.id ?? null)
      void refresh()
    } catch (e) {
      toastError(e)
    }
    if (input.current) input.current.value = ''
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
          <div className="seg" role="group" aria-label="Filter media">
            {(
              [
                ['all', 'All'],
                ['image', 'Images'],
                ['video', 'Videos'],
                ['unused', 'Unused'],
              ] as const
            ).map(([k, l]) => (
              <button
                key={k}
                type="button"
                className={f === k ? 'seg-btn seg-on' : 'seg-btn'}
                aria-pressed={f === k}
                onClick={() => setF(k)}
              >
                {l} <span className="count">{count(k)}</span>
              </button>
            ))}
          </div>
          <span className="grow"></span>
          <span className="muted small">{bytes(q.data?.bytes ?? 0)} in media/</span>
          {canDraft && (
            <>
              <input
                ref={input}
                type="file"
                accept="image/*,video/*"
                multiple
                hidden
                onChange={(e) => onFiles(e.target.files)}
              />
              <button
                type="button"
                className="btn primary sm"
                onClick={() => input.current?.click()}
              >
                <Icon n="upload" /> Upload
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
              aria-pressed={m.id === sel}
              onClick={() => setSel(m.id)}
            >
              <span className="mtile-th" style={{ position: 'relative', overflow: 'hidden' }}>
                <Thumb m={m} />
                <span className="mtile-kind">{m.name.split('.').pop()?.toUpperCase()}</span>
              </span>
              <span className="mtile-name">{m.name}</span>
              <span className="mtile-meta">
                <span>{bytes(m.size)}</span>
                <span>{m.used ? `In ${m.used} post${m.used > 1 ? 's' : ''}` : 'Not used'}</span>
                {!m.alt && <span className="mtile-warn">No alt text</span>}
              </span>
            </button>
          ))}
        </div>
        {!shown.length && (
          <div className="empty">
            {items.length
              ? 'Nothing here.'
              : canDraft
                ? 'No files yet. Upload an image or a video, or drop files here.'
                : 'No files yet.'}
          </div>
        )}
      </div>
      {cur && (
        <Side
          key={cur.id}
          m={cur}
          tz={tz}
          canDraft={canDraft}
          canWrite={canWrite}
          onUse={() =>
            compose({
              media: [{ id: cur.id, name: cur.name, kind: cur.kind, alt: cur.alt, path: cur.path }],
            })
          }
          onDeleted={() => setSel(null)}
        />
      )}
    </div>
  )
}

function Side({
  m,
  tz,
  canDraft,
  canWrite,
  onUse,
  onDeleted,
}: {
  m: MediaItem
  tz: string
  canDraft: boolean
  canWrite: boolean
  onUse: () => void
  onDeleted: () => void
}) {
  const [alt, setAlt] = React.useState(m.alt)
  const saveAlt = async () => {
    if (alt === m.alt) return
    try {
      await api.media.setAlt({ id: m.id, alt })
      toast('Alt text saved')
      void refresh()
    } catch (e) {
      toastError(e)
    }
  }
  const del = async () => {
    try {
      await api.media.remove({ id: m.id })
      toast(`Deleted ${m.name}`)
      onDeleted()
      void refresh()
    } catch (e) {
      toastError(e)
    }
  }
  return (
    <aside className="med-side" aria-label="File details">
      <div className="med-prev" style={{ position: 'relative', overflow: 'hidden' }}>
        {m.kind === 'video' ? (
          <video
            src={url(m.path)}
            controls
            preload="metadata"
            style={{ width: '100%', height: '100%' }}
          />
        ) : (
          <Thumb m={m} />
        )}
      </div>
      <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600, overflowWrap: 'anywhere' }}>
        {m.name}
      </h3>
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
        <dt>Added</dt>
        <dd>{shortDate(m.createdAt, tz)}</dd>
        <dt>Used in</dt>
        <dd>{m.used ? `${m.used} post${m.used > 1 ? 's' : ''}` : 'No posts'}</dd>
        <dt>File</dt>
        <dd className="mono small">{m.path}</dd>
      </dl>
      <label className="field">
        <span className="flabel">Alt text</span>
        <textarea
          className="input"
          style={{ height: 76, padding: '8px 11px', resize: 'vertical' }}
          value={alt}
          disabled={!canDraft}
          onChange={(e) => setAlt(e.target.value)}
          onBlur={saveAlt}
          placeholder="Describe what is in the file for people using screen readers"
        />
        <span className="fhelp">
          Used every time you attach this file. You can still change it per post.
        </span>
      </label>
      <div className="med-acts">
        {canDraft && (
          <button type="button" className="btn primary sm" onClick={onUse}>
            Use in new post
          </button>
        )}
        {canWrite && (
          <button type="button" className="btn sm" onClick={del}>
            Delete
          </button>
        )}
      </div>
      {m.used > 0 && (
        <p className="muted small">
          Deleting a file that a scheduled post uses removes it from that post too.
        </p>
      )}
    </aside>
  )
}
