import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { api, orpc, plural } from '../lib'
import { act, ConfirmButton, useOneAtATime } from '../ui'

/** Public holidays, or any other calendar, on the days of the Calendar. */
export function OtherCalendars() {
  const q = useQuery(orpc.otherCalendars.list.queryOptions())
  const [url, setUrl] = React.useState('')
  const [adding, one] = useOneAtATime()
  return (
    <section className="card">
      <div className="card-h">
        <h3>Holidays and events in your Calendar</h3>
        <p>
          See what else is on that day while you plan: public holidays, the events of your shop, or
          your own calendar. Only you and your AI apps see it, never those you share a plan with.
        </p>
      </div>
      <div className="card-b">
        {q.data?.map((c) => (
          <div key={c.id}>
            <div className="sec">
              <span className="sec-name">{c.name}</span>
              <span className="muted small">
                {c.host} · {plural(c.events, 'event')}
              </span>
              <span className="grow" />
              <ConfirmButton
                className="ghost sm"
                again="Click again to remove"
                label={`Remove ${c.name}`}
                onConfirm={() =>
                  void act(api.otherCalendars.remove({ id: c.id }), 'Calendar removed')
                }
              >
                Remove
              </ConfirmButton>
            </div>
            {c.error && (
              <div className="err small">It shows what it had before. Last time: {c.error}</div>
            )}
          </div>
        ))}
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault()
            void one(async () => {
              const ok = await act(api.otherCalendars.add({ url }), (r) => `${r.name} added`)
              if (ok) setUrl((now) => (now === url ? '' : now))
            })
          }}
        >
          <input
            className="input"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            aria-label="Address of a calendar"
            aria-describedby="calendar-why"
            placeholder="https://…/calendar.ics"
            value={url}
            maxLength={2000}
            onChange={(e) => setUrl(e.target.value)}
          />
          <button type="submit" className="btn sm" disabled={adding || !url.trim()}>
            Add calendar
          </button>
        </form>
        <p className="fhelp" id="calendar-why">
          For public holidays, copy the address for your country from{' '}
          <a href="https://www.officeholidays.com/subscribe" target="_blank" rel="noreferrer">
            officeholidays.com
          </a>
          . Google Calendar gives one under Settings › Integrate calendar, Apple Calendar under
          Public Calendar. It is read again every 6 hours, and not shown again here.
        </p>
      </div>
    </section>
  )
}
