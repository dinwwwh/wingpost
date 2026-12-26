import * as React from 'react'

import { labelsIn, sameLabel } from '../../app/labels'
import { useApp } from '../ctx'
import { api, type Post } from '../lib'
import { act, Icon } from '../ui'

/** Labels as typed, with a button for each one used before. */
export function LabelFields({
  value,
  readOnly,
  onChange,
}: {
  value: string
  readOnly?: boolean
  onChange: (typed: string) => void
}) {
  const { state } = useApp()
  const box = React.useRef<HTMLInputElement>(null)
  const has = labelsIn(value)
  const more = readOnly ? [] : state.labels.filter((l) => !has.some((x) => sameLabel(x, l)))
  return (
    <>
      <input
        ref={box}
        className="input"
        type="text"
        aria-label="Labels"
        placeholder="Tips, Launch"
        maxLength={500}
        value={value}
        readOnly={readOnly}
        onChange={(e) => onChange(e.target.value)}
      />
      {more.length > 0 && (
        <div className="lb-more">
          {more.map((l) => (
            <button
              key={l}
              type="button"
              className="btn sm"
              onClick={() => {
                onChange([...has, l].join(', '))
                // The button goes away: carry on in the field.
                box.current?.focus()
              }}
            >
              <Icon n="plus" /> {l}
            </button>
          ))}
        </div>
      )}
      <p className="muted small">
        Only for you, to find posts by and to see in Analytics which do best.
      </p>
    </>
  )
}

/** The labels of a post that is out: they can still change, as nothing of them is sent. */
export function SentLabels({ post }: { post: Post }) {
  const saved = post.labels.join(', ')
  const [typed, setTyped] = React.useState<string | null>(saved || null)
  const now = labelsIn(typed ?? '')
  const [busy, setBusy] = React.useState(false)
  if (typed === null)
    return (
      <div className="cm-sec">
        <button type="button" className="btn sm" onClick={() => setTyped('')}>
          <Icon n="plus" /> Labels
        </button>
      </div>
    )
  const save = async () => {
    setBusy(true)
    await act(
      api.posts.label({
        ids: [post.id],
        add: now,
        remove: post.labels.filter((l) => !now.some((x) => sameLabel(x, l))),
      }),
      'Labels saved',
    )
    setBusy(false)
  }
  return (
    <div className="cm-sec">
      <div className="cm-label">
        <span>Labels</span>
        {now.join(', ') !== saved && (
          <button type="button" className="btn sm" disabled={busy} onClick={() => void save()}>
            Save labels
          </button>
        )}
      </div>
      <LabelFields value={typed} onChange={setTyped} />
    </div>
  )
}
