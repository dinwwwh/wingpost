import * as React from 'react'

import { api, newKey, PHOTO_TYPES, plural, VIDEO_TYPES } from '../lib'
import { act, Icon } from '../ui'
import { useUploads } from './Media'

/** Adds photos and videos, each as a draft of its own: a batch made in one go, to write words for. */
export function Photos({ channels }: { channels: string[] }) {
  const { percent, upload, cancel } = useUploads()
  const input = React.useRef<HTMLInputElement>(null)
  const button = React.useRef<HTMLButtonElement>(null)
  const stopped = React.useRef(false)
  const busy = percent !== null
  async function add(files: File[]) {
    stopped.current = false
    let ids: string[] = []
    await upload(files, (r) => void (ids = r.map((m) => m.id)))
    // Files that were in already stay in Media.
    if (!ids.length || stopped.current) return
    const posts = ids.map((id) => ({ text: '', scheduledAt: null, channels, media: [{ id }] }))
    await act(
      api.posts.saveDrafts({ posts, of: 'files', key: newKey() }),
      `Added ${plural(ids.length, 'draft')}. Open each to write its words.`,
    )
  }
  return (
    <>
      <input
        ref={input}
        type="file"
        accept={`${PHOTO_TYPES},${VIDEO_TYPES}`}
        multiple
        hidden
        onChange={(e) => {
          void add([...(e.target.files ?? [])])
          e.target.value = ''
        }}
      />
      <button
        ref={button}
        type="button"
        className="btn sm"
        aria-disabled={busy}
        onClick={() => !busy && input.current?.click()}
      >
        <Icon n="image" /> {busy ? `Uploading… ${percent}%` : 'Add photos, a draft for each'}
      </button>
      {busy && (
        <button
          type="button"
          className="ghost"
          onClick={() => {
            stopped.current = true
            cancel()
            button.current?.focus()
          }}
        >
          Cancel
        </button>
      )}
    </>
  )
}
