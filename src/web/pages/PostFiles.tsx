import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { MAX_ALT, orpc } from '../lib'
import { isLink } from '../sheet'
import { Icon } from '../ui'
import type { M } from '../unsent'
import { canCrop, Crop } from './Crop'
import { FindFiles, Thumb, withWords } from './Media'

/** The photos and videos of one post in the composer: their order, crop and alt text. */
export function PostFiles({
  files,
  setFiles,
  story,
  readOnly,
}: {
  files: M[]
  setFiles: (change: (files: M[]) => M[]) => void
  story: boolean
  readOnly: boolean
}) {
  const [cropping, setCropping] = React.useState<M | null>(null)
  return (
    <>
      {files.length > 0 && (
        <div className="media">
          {files.map((m, i) => (
            <div key={m.id} className="mitem">
              <div className="mthumb">
                <Thumb m={m} size={16} />
                <span className="mname">{m.name}</span>
                {!readOnly && files.length > 1 && (
                  <button
                    type="button"
                    className="mx mx-back"
                    title="Move earlier"
                    aria-label={`Move ${m.name} earlier`}
                    // Not left out once it is first: focus would drop to the top of the page.
                    aria-disabled={i === 0}
                    onClick={() =>
                      i && setFiles((all) => all.with(i, all[i - 1]).with(i - 1, all[i]))
                    }
                  >
                    <Icon n="back" />
                  </button>
                )}
                {!readOnly && canCrop(m) && (
                  <button
                    type="button"
                    className="mx mx-crop"
                    title="Crop"
                    aria-label={`Crop ${m.name}`}
                    onClick={() => setCropping(m)}
                  >
                    <Icon n="crop" />
                  </button>
                )}
                {!readOnly && (
                  <button
                    type="button"
                    className="mx"
                    aria-label={`Remove ${m.name}`}
                    onClick={() => setFiles((all) => all.filter((x) => x.id !== m.id))}
                  >
                    <Icon n="x" />
                  </button>
                )}
              </div>
              {/* No platform takes one with a story. */}
              {!story && (
                <label className={m.alt?.trim() ? 'malt' : 'malt malt-miss'}>
                  <span className="sr">Alt text for {m.name}</span>
                  <input
                    id={`alt-${m.id}`}
                    className="input"
                    type="text"
                    value={m.alt ?? ''}
                    maxLength={MAX_ALT}
                    readOnly={readOnly}
                    onChange={(e) => {
                      const alt = e.target.value
                      setFiles((all) => all.map((x) => (x.id === m.id ? { ...x, alt } : x)))
                    }}
                    placeholder="Alt text"
                  />
                </label>
              )}
            </div>
          ))}
        </div>
      )}
      {cropping && (
        <Crop
          m={cropping}
          story={story}
          onDone={(made) => setFiles((all) => all.map((x) => (x.id === cropping.id ? made : x)))}
          onClose={() => setCropping(null)}
        />
      )}
    </>
  )
}

/** Files shown at once: thousands would make a phone wait. */
const MOST = 60

/** Files to pick from Media, `but` the ones the post has, or to add by a link. */
export function Library({
  but,
  onPick,
  onLink,
  busy,
}: {
  but: M[]
  onPick: (m: M) => void
  onLink: (link: string) => Promise<boolean>
  busy: boolean
}) {
  const [words, setWords] = React.useState('')
  const { data } = useQuery(orpc.media.list.queryOptions())
  const found = withWords(data?.items ?? [], words).filter((l) => !but.some((m) => m.id === l.id))
  return (
    <div className="lib" role="group" aria-label="Media library">
      <FindFiles value={words} onChange={setWords} busy={busy} onLink={onLink} />
      {found.slice(0, MOST).map((l) => (
        <button
          key={l.id}
          type="button"
          className="lib-item"
          title={l.name}
          onClick={() => onPick(l)}
        >
          <span className="lib-th">
            <Thumb m={l} size={20} />
          </span>
          <span>{l.name}</span>
        </button>
      ))}
      {data && !isLink(words.trim()) && (!found.length || found.length > MOST) && (
        <span className="muted small lib-note">
          {!data.items.length
            ? 'The library is empty.'
            : found.length
              ? `The newest ${MOST} of ${found.length} files. Find older ones by name or alt text.`
              : words.trim()
                ? 'No other file has these words.'
                : 'Every file is in this post.'}
        </span>
      )}
    </div>
  )
}
