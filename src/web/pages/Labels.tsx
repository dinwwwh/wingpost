import * as React from 'react'

import { labelsIn, MAX_LABELS, sameLabel } from '../../app/labels'
import { byName } from '../../core/words'
import { useApp } from '../ctx'
import { api, type MediaItem, plural, type Post } from '../lib'
import { act, Icon } from '../ui'

/** Labels as typed, with a button for each one used before. */
export function LabelFields({
  value,
  readOnly,
  onChange,
  known,
  onLeave,
  about = 'Only for you: to find posts by, to give them posting times of their own, and to see in Analytics which do best.',
}: {
  value: string
  readOnly?: boolean
  onChange: (typed: string) => void
  /** Those used before. Left out: of posts. */
  known?: string[]
  about?: string
  onLeave?: () => void
}) {
  const { state } = useApp()
  const box = React.useRef<HTMLInputElement>(null)
  const has = labelsIn(value)
  const more = readOnly
    ? []
    : (known ?? state.labels).filter((l) => !has.some((x) => sameLabel(x, l)))
  return (
    <>
      <input
        ref={box}
        className="input"
        type="text"
        aria-label="Labels"
        placeholder={known ? 'Summer, Team' : 'Tips, Launch'}
        maxLength={500}
        value={value}
        readOnly={readOnly}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onLeave}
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
      <p className="muted small">{about}</p>
    </>
  )
}

/** The labels of a post that is out: they can still change, as nothing of them is sent. */
export function SentLabels({ post }: { post: Post }) {
  const saved = post.labels.join(', ')
  const [open, setOpen] = React.useState(!!saved)
  // Null: as saved.
  const [typed, setTyped] = React.useState<string | null>(null)
  const now = labelsIn(typed ?? saved)
  const [busy, setBusy] = React.useState(false)
  if (!open && !saved)
    return (
      <div>
        <button type="button" className="btn sm" onClick={() => setOpen(true)}>
          <Icon n="plus" /> Labels
        </button>
      </div>
    )
  const save = async () => {
    setBusy(true)
    const put = async () => {
      const { full } = await api.posts.label({
        ids: [post.id],
        add: now,
        remove: post.labels.filter((l) => !now.some((x) => sameLabel(x, l))),
      })
      if (full) throw new Error(`A post takes at most ${MAX_LABELS} labels.`)
    }
    const ok = await act(put(), 'Labels saved')
    // Typed on meanwhile: that stays.
    if (ok) setTyped((t) => (t === typed ? null : t))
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
      <LabelFields value={typed ?? saved} onChange={setTyped} />
    </div>
  )
}

/** Puts a label on posts or files, or takes it off once all of them have it. */
export function LabelThese({
  items,
  what,
  put,
}: {
  items: { id: string; labels: string[] }[]
  what: 'post' | 'file'
  put: (change: {
    ids: string[]
    add?: string[]
    remove?: string[]
  }) => Promise<{ done: number; full: number }>
}) {
  const [typed, setTyped] = React.useState('')
  const labels = labelsIn(typed)
  const off =
    labels.length > 0 &&
    items.every((x) => labels.every((l) => x.labels.some((y) => sameLabel(y, l))))
  const these = items.length === 1 ? `this ${what}` : `these ${items.length}`
  return (
    <form
      className="qmore qretry"
      onSubmit={(e) => {
        e.preventDefault()
        if (!labels.length) return
        void act(
          put({ ids: items.map((x) => x.id), [off ? 'remove' : 'add']: labels }),
          ({ done, full }) =>
            [
              `${off ? 'Took it off' : 'Labelled'} ${plural(done, what)}.`,
              full && `${plural(full, what)} already had ${MAX_LABELS} labels.`,
            ]
              .filter(Boolean)
              .join(' '),
        )
      }}
    >
      <input
        className="input qby"
        value={typed}
        onChange={(e) => setTyped(e.target.value)}
        maxLength={500}
        placeholder={`Label, such as ${what === 'post' ? 'Tips' : 'Summer'}`}
        aria-label={`Label for the ${what}s ${what === 'post' ? 'found' : 'selected'}`}
      />
      <button type="submit" className="btn sm">
        {off ? `Take it off ${these}` : `Label ${these}`}
      </button>
    </form>
  )
}

/** Every label of the files, by name. */
export const fileLabels = (files: MediaItem[]) =>
  labelsIn(files.flatMap((m) => m.labels).join()).toSorted(byName)

/** Shows the files with one label only. Not there until a file has one. */
export function PickLabel({
  files,
  value,
  onChange,
}: {
  files: MediaItem[]
  value: string
  onChange: (label: string) => void
}) {
  const all = fileLabels(files)
  if (!all.length) return null
  return (
    <select
      className="input by-label"
      aria-label="Only files with the label"
      value={all.includes(value) ? value : ''}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="">All labels</option>
      {all.map((l) => (
        <option key={l} value={l}>
          {l} ({files.filter((m) => m.labels.includes(l)).length})
        </option>
      ))}
    </select>
  )
}

/** The labels of a file: saved when you leave them, as its alt text is. */
export function LabelsOf({ m, known }: { m: MediaItem; known: string[] }) {
  const [typed, setTyped] = React.useState(m.labels.join(', '))
  const now = React.useRef(typed)
  const saved = React.useRef(m.labels)
  const save = async () => {
    const add = labelsIn(now.current)
    const had = saved.current
    const remove = had.filter((l) => !add.some((x) => sameLabel(x, l)))
    if (!remove.length && add.length === had.length) return
    saved.current = add
    const put = async () => {
      const { full } = await api.media.label({ ids: [m.id], add, remove })
      if (full) throw new Error(`A file takes at most ${MAX_LABELS} labels.`)
    }
    if (!(await act(put(), 'Labels saved'))) saved.current = had
  }
  React.useEffect(() => () => void save(), [])
  return (
    <form
      className="field"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <span className="flabel">Labels</span>
      <LabelFields
        value={typed}
        known={known}
        about="Only for you, to find files by."
        onLeave={() => void save()}
        onChange={(v) => {
          now.current = v
          setTyped(v)
        }}
      />
    </form>
  )
}
