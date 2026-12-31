import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { orpc, PDF_TYPE, PHOTO_TYPES, VIDEO_TYPES } from '../lib'
import { Icon, Toasts, Waiting } from '../ui'
import { sender, useUploads } from '../uploads'
import { useMyName } from './Shared'
import { Gone, Page } from './SignInFor'
import { Unreachable } from './Unlock'

/**
 * Behind a link an assistant hands you, or the one you give others: files go straight to the
 * library, with no sign-in.
 */
export function AddFiles({ pass }: { pass: string }) {
  const q = useQuery(orpc.media.pass.queryOptions({ input: { pass } }))
  const guest = pass.startsWith('files-')
  const does = guest ? 'Send' : 'Add'
  const { percent, upload } = useUploads()
  const [added, setAdded] = React.useState<string[]>([])
  const [by, setBy] = useMyName()
  const input = React.useRef<HTMLInputElement>(null)
  React.useEffect(() => {
    document.title = `${does} photos and videos · Wingpost`
  }, [does])
  const add = (files: File[]) => {
    if (guest) sender.name = by.trim()
    if (files.length && percent === null)
      void upload(files, (r) => setAdded((had) => [...had, ...r.map((f) => f.name)]))
  }
  // On a computer: dropped anywhere on the page, or pasted, as in a chat.
  React.useEffect(() => {
    const over = (e: DragEvent) => e.preventDefault()
    const got = (e: DragEvent | ClipboardEvent) => {
      e.preventDefault()
      const data = 'clipboardData' in e ? e.clipboardData : e.dataTransfer
      if (q.data) add([...(data?.files ?? [])])
    }
    addEventListener('dragover', over)
    addEventListener('drop', got)
    addEventListener('paste', got)
    return () => {
      removeEventListener('dragover', over)
      removeEventListener('drop', got)
      removeEventListener('paste', got)
    }
  })
  const gone = (q.error as { code?: string } | null)?.code === 'NOT_FOUND'
  if (q.isError && !gone) return <Unreachable retry={() => q.refetch()} />
  if (q.isLoading) return <Waiting />
  if (gone) return guest ? <Gone /> : <Gone from="your assistant" />
  const busy = percent !== null
  return (
    <Page by={q.data!.brand} title={`${does} photos and videos`}>
      {/* A browser may have translated the page: what changes gets a new element. */}
      <p key={added.length ? 'sent' : 'ask'} className="muted e-lead">
        {guest
          ? added.length
            ? 'Thank you, they have arrived. You can close this page.'
            : `${q.data!.by} asks you for photos and videos to post on social media. Only they see what you send.`
          : added.length
            ? 'Go back to your chat and say that they are added.'
            : `${q.data!.by} asked for them. They go to your library, and nothing is posted yet.`}
      </p>
      {guest && !added.length && (
        <label className="field shared-by">
          <span className="flabel">Your name (optional)</span>
          <input
            className="input"
            autoComplete="name"
            maxLength={60}
            value={by}
            onChange={(e) => setBy(e.target.value)}
          />
        </label>
      )}
      <input
        ref={input}
        type="file"
        accept={`${PHOTO_TYPES},${VIDEO_TYPES},${PDF_TYPE}`}
        multiple
        hidden
        onChange={(e) => {
          const files = [...(e.target.files ?? [])]
          e.target.value = ''
          add(files)
        }}
      />
      <button
        type="button"
        className={`btn guest-next${added.length ? '' : ' primary'}`}
        aria-disabled={busy}
        onClick={() => !busy && input.current?.click()}
      >
        <Icon n="image" />
        <span key={busy ? percent : added.length}>
          {busy
            ? `${guest ? 'Sending' : 'Adding'} ${percent}%`
            : added.length
              ? `${does} more`
              : 'Choose files'}
        </span>
      </button>
      <p className="muted small only-mouse">You can also drop or paste them here.</p>
      <ul className="guest-list" aria-label={guest ? 'Sent' : 'Added'}>
        {added.map((name, i) => (
          <li key={i}>
            <Icon n="check" /> <span className="grow">{name}</span>
          </li>
        ))}
      </ul>
      <Toasts />
    </Page>
  )
}
