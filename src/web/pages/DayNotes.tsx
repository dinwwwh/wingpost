import { useQuery } from '@tanstack/react-query'
import { DialogTitle } from '@ui-sdk/react/dialog'
import * as React from 'react'

import { dateText } from '../../app/time'
import { useApp } from '../ctx'
import { api, orpc, today } from '../lib'
import { act, Icon, Modal, useOneAtATime } from '../ui'

/** Your own notes on the days of the Calendar: write one, or remove one. */
export function DayNotes({ day, onClose }: { day: string; onClose: () => void }) {
  const { tz } = useApp()
  const q = useQuery(orpc.dayNotes.list.queryOptions())
  const [title, setTitle] = React.useState('')
  const [first, setFirst] = React.useState(day)
  const [last, setLast] = React.useState('')
  const [busy, one] = useOneAtATime()
  // Those that are over are only in the Calendar.
  const next = q.data?.filter((n) => n.last >= today(tz)) ?? []
  return (
    <Modal onClose={onClose} className="cm-dialog gd">
      <div className="gd-head">
        <div className="grow">
          <DialogTitle>Notes on your Calendar</DialogTitle>
        </div>
        <button type="button" className="ghost icon" aria-label="Close" onClick={onClose}>
          <Icon n="x" />
        </button>
      </div>
      <form
        className="gd-body"
        onSubmit={(e) => {
          e.preventDefault()
          void one(async () => {
            if (await act(api.dayNotes.add({ title, first, last: last || null }), 'Note added')) {
              setTitle('')
              setLast('')
            }
          })
        }}
      >
        <p className="gd-b">
          A sale, a photo shoot, a day off: it shows on its days while you plan. Only you and your
          AI apps see it.
        </p>
        <label className="field">
          <span className="flabel">Note</span>
          <input
            className="input"
            maxLength={100}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <div className="fields">
          <label className="field">
            <span className="flabel">Day</span>
            <input
              className="input"
              type="date"
              value={first}
              onChange={(e) => setFirst(e.target.value)}
            />
          </label>
          <label className="field">
            <span className="flabel">Last day (optional)</span>
            <input
              className="input"
              type="date"
              min={first}
              value={last}
              onChange={(e) => setLast(e.target.value)}
            />
          </label>
        </div>
        <div className="fail-acts">
          <button type="submit" className="btn primary" disabled={busy || !title.trim() || !first}>
            Add note
          </button>
        </div>
        {next.length > 0 && (
          <ul className="day-notes" aria-label="Your notes">
            {next.map((n) => (
              <li key={n.id}>
                <span className="grow">{n.title}</span>
                <span className="muted small">{dateText(n.first, n.last)}</span>
                <button
                  type="button"
                  className="ghost icon"
                  aria-label={`Remove ${n.title}`}
                  onClick={() => void act(api.dayNotes.remove({ id: n.id }), 'Note removed')}
                >
                  <Icon n="x" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </form>
    </Modal>
  )
}
