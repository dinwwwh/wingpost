import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { orpc, PDF_TYPE, PHOTO_TYPES, VIDEO_TYPES } from '../lib'
import { Icon, Toasts, Waiting } from '../ui'
import { useUploads } from '../uploads'
import { Gone, Page } from './SignInFor'
import { Unreachable } from './Unlock'

/** Behind a link an assistant hands you: files go straight to the library, with no sign-in. */
export function AddFiles({ pass }: { pass: string }) {
  const q = useQuery(orpc.media.pass.queryOptions({ input: { pass } }))
  const { percent, upload } = useUploads()
  const [added, setAdded] = React.useState<string[]>([])
  const input = React.useRef<HTMLInputElement>(null)
  React.useEffect(() => {
    document.title = 'Add photos and videos · Wingpost'
  }, [])
  const gone = (q.error as { code?: string } | null)?.code === 'NOT_FOUND'
  if (q.isError && !gone) return <Unreachable retry={() => q.refetch()} />
  if (q.isLoading) return <Waiting />
  if (gone) return <Gone from="your assistant" />
  const busy = percent !== null
  return (
    <Page title="Add photos and videos">
      <p className="muted e-lead">
        {added.length
          ? 'Go back to your chat and say that they are added.'
          : `${q.data!.by} asked for them. They go to your library, and nothing is posted yet.`}
      </p>
      <input
        ref={input}
        type="file"
        accept={`${PHOTO_TYPES},${VIDEO_TYPES},${PDF_TYPE}`}
        multiple
        hidden
        onChange={(e) => {
          const files = [...(e.target.files ?? [])]
          e.target.value = ''
          if (files.length)
            void upload(files, (r) => setAdded((had) => [...had, ...r.map((f) => f.name)]))
        }}
      />
      <button
        type="button"
        className={`btn guest-next${added.length ? '' : ' primary'}`}
        aria-disabled={busy}
        onClick={() => !busy && input.current?.click()}
      >
        <Icon n="image" />
        {busy ? `Adding ${percent}%` : added.length ? 'Add more' : 'Choose files'}
      </button>
      <ul className="guest-list" aria-label="Added">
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
