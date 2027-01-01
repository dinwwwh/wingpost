import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { BRAND } from '../../brand'
import { useApp } from '../ctx'
import { api, asCalendar, orpc, shortDate } from '../lib'
import { act, ConfirmButton, CopyButton, useOneAtATime } from '../ui'

/** A link that shows the posts in Apple Calendar, Google Calendar or Outlook. */
export function CalendarLink() {
  const { tz } = useApp()
  const q = useQuery(orpc.calendarLink.get.queryOptions())
  const [link, setLink] = React.useState('')
  const [making, one] = useOneAtATime()
  const since = q.data?.since
  const make = () => one(() => act(api.calendarLink.make(), (r) => setLink(r.link)))
  return (
    <section className="card">
      <div className="card-h">
        <h3>Posts in your own calendar</h3>
        <p>
          A link that shows your posts in Apple Calendar, Google Calendar or Outlook. They stay up
          to date there: most apps look every hour or so, Google about once a day.
        </p>
      </div>
      <div className="card-b">
        {link && since ? (
          <>
            <div className="cb-row">
              <code>{link}</code>
              <CopyButton text={link} />
            </div>
            <p className="fhelp">
              Copy it now, it is not shown again. Anyone who has it can read your posts.{' '}
              <a href={asCalendar(link).device}>Open it in this device's calendar</a>,{' '}
              <a href={asCalendar(link).google} target="_blank" rel="noreferrer">
                add it to Google Calendar
              </a>
              , or paste it where your calendar app asks for a URL. {BRAND.name} must be within its
              reach: Google and Outlook need a public address.
            </p>
          </>
        ) : since ? (
          <div className="sec">
            <span className="sec-st">On</span>
            <span className="muted small">Since {shortDate(since, tz)}</span>
            <span className="grow" />
            <ConfirmButton
              className="ghost sm"
              again="Click again to turn off"
              onConfirm={() => void act(api.calendarLink.off(), 'The link no longer works')}
            >
              Turn off
            </ConfirmButton>
            <ConfirmButton
              className="ghost sm"
              again="Click again: the old link stops working"
              onConfirm={() => void make()}
            >
              Make a new link
            </ConfirmButton>
          </div>
        ) : (
          q.data && (
            <div>
              <button
                type="button"
                className="btn sm"
                disabled={making}
                onClick={() => void make()}
              >
                Make a link
              </button>
            </div>
          )
        )}
      </div>
    </section>
  )
}
