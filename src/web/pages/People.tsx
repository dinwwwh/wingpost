import { keepPreviousData, useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { orpc } from '../lib'

/** An @name being typed: its words, and where in the text of `box` it starts and ends. */
export type Naming = { box: HTMLTextAreaElement; words: string; start: number; end: number }

/** The @name the cursor is at the end of, once it has two letters. */
export function naming(box: HTMLTextAreaElement): Naming | null {
  const end = box.selectionStart
  const words = /(?:^|[\s(])@([^\s@()]{2,}(?:@\S*)?)$/.exec(box.value.slice(0, end))?.[1]
  return words ? { box, words, start: end - words.length - 1, end } : null
}

/**
 * Who that may be on the channels this text goes to: picked, the whole @name is put in. The same
 * @name is someone else on another platform, so only while the text goes to one.
 */
export function People({
  at,
  channels,
  onDone,
}: {
  at: Naming
  channels: { id: string; look: string; people: boolean }[]
  onDone: () => void
}) {
  const [words, setWords] = React.useState('')
  // Asked for once the typing rests.
  React.useEffect(() => {
    const t = setTimeout(() => setWords(at.words), 250)
    return () => clearTimeout(t)
  }, [at.words])
  const [c] = channels
  const alone = channels.every((x) => x.look === c.look)
  const asks = c?.people && alone
  const { data } = useQuery({
    ...orpc.posts.people.queryOptions({ input: { channel: c?.id ?? '', words } }),
    enabled: !!words && asks,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  })
  if (!alone)
    // The posts after the first have no tabs.
    return at.box.id !== 'cm-text' ? null : (
      <p className="people muted small">
        An @name can be someone else on each platform: write it on the tab of a channel.
      </p>
    )
  // Not those of the tab before, on one that cannot tell.
  const found = asks ? (data ?? []) : []
  if (!found.length) return null
  return (
    <div className="people" role="group" aria-label="People to mention">
      <span className="sr" role="status">
        {found.length === 1 ? '1 person' : `${found.length} people`} found
      </span>
      {found.map(({ handle, name }) => (
        <button
          key={handle}
          type="button"
          className="btn sm"
          title={name}
          onClick={() => {
            at.box.focus()
            at.box.setSelectionRange(at.start, at.end)
            // As if typed, so the browser's own undo takes it back.
            document.execCommand('insertText', false, `@${handle} `)
            onDone()
          }}
        >
          <span className="one-line">
            @{handle} <span className="muted">{name}</span>
          </span>
        </button>
      ))}
    </div>
  )
}
