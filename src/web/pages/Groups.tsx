import * as React from 'react'

import { Chips, TickChannels, useApp } from '../ctx'
import { api, type State } from '../lib'
import { act, ConfirmButton, useOneAtATime } from '../ui'
import { SignInLinks } from './SignInFor'

type Group = State['groups'][number]

/** Named sets of channels: the composer picks one in a click, Calendar and Queue show one. */
export function Groups() {
  const { state, canFull } = useApp()
  // The group being edited, or "new" for one not saved yet.
  const [open, setOpen] = React.useState<string | null>(null)
  const rows: Group[] =
    open === 'new' ? [...state.groups, { id: 'new', name: '', channels: [] }] : state.groups
  return (
    <section className="card grp-card">
      <div className="card-h">
        <div className="row">
          <h3 className="grow">Groups</h3>
          {canFull && (
            <button type="button" className="btn sm" onClick={() => setOpen('new')}>
              New group
            </button>
          )}
        </div>
        <p>
          Pick several channels at once in the composer, and look at one group at a time in
          Calendar, Queue, Inbox and Analytics.
        </p>
      </div>
      <div className="card-b">
        <div className="dtable">
          {rows.map((g) => (
            <GroupRow
              key={`${g.id}:${open === g.id}`}
              g={g}
              open={open === g.id}
              onToggle={() => setOpen(open === g.id ? null : g.id)}
              onClose={() => setOpen(null)}
            />
          ))}
        </div>
        {!rows.length && <p className="muted small">No groups yet.</p>}
      </div>
    </section>
  )
}

function GroupRow({
  g,
  open,
  onToggle,
  onClose,
}: {
  g: Group
  open: boolean
  onToggle: () => void
  onClose: () => void
}) {
  const { state, canFull } = useApp()
  const fresh = g.id === 'new'
  // The group as the form opened, so only what was changed here is sent.
  const [opened] = React.useState(g)
  const [name, setName] = React.useState(g.name)
  const [picked, setSel] = React.useState(g.channels)
  // A channel removed meanwhile drops out, so saving still works.
  const sel = picked.filter((id) => state.channels.some((c) => c.id === id))
  const [notes, setNotes] = React.useState(g.notes ?? '')
  const [saving, one] = useOneAtATime()
  async function done(e: React.FormEvent) {
    e.preventDefault()
    // Only what was changed here, so a change made elsewhere meanwhile stays.
    const had = opened.channels.filter((id) => state.channels.some((c) => c.id === id))
    const input = fresh
      ? { name, channels: sel, notes }
      : {
          id: g.id,
          name: name !== opened.name ? name : undefined,
          channels: sel.join() !== had.join() ? sel : undefined,
          notes: notes !== (opened.notes ?? '') ? notes : undefined,
        }
    await one(async () => {
      if (await act(api.groups.save(input), `Saved ${name.trim()}`)) onClose()
    })
  }
  async function del() {
    if (
      await act(
        api.groups.remove({ id: g.id }),
        'Group deleted. Channels and posts are not changed.',
      )
    )
      onClose()
  }
  return (
    <div className="drow">
      <strong className="grow">{fresh ? 'New group' : g.name}</strong>
      <span className="grp-tiles">
        <Chips ids={g.channels} />
      </span>
      {canFull && !fresh && (
        <button type="button" className="ghost" aria-expanded={open} onClick={onToggle}>
          Edit
        </button>
      )}
      {open && (
        <form className="grp-edit" onSubmit={done}>
          <label className="field">
            <span className="flabel">Name</span>
            <input
              className="input"
              value={name}
              maxLength={40}
              onChange={(e) => setName(e.target.value)}
              autoFocus
            />
          </label>
          <div className="field">
            <span className="flabel">Channels</span>
            <TickChannels sel={sel} onPick={setSel} />
          </div>
          <label className="field">
            <span className="flabel">How AI assistants write for it</span>
            <textarea
              className="input"
              rows={3}
              value={notes}
              maxLength={2000}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="For example: warm and playful, for families. Always end with the shop’s address."
            />
          </label>
          {!fresh && <SignInLinks group={g.id} />}
          <div className="row">
            {fresh ? (
              <button type="button" className="lnk danger" onClick={onClose}>
                Cancel
              </button>
            ) : (
              <ConfirmButton className="lnk danger" onConfirm={() => void del()}>
                Delete group
              </ConfirmButton>
            )}
            <span className="grow"></span>
            <button type="submit" className="btn primary sm" disabled={saving}>
              Done
            </button>
          </div>
        </form>
      )}
    </div>
  )
}
