import type { PostEvent } from '../../app/platforms/types'
import { Seg } from '../ui'

/** The event or offer a post on Google is about: its title and days, and the code of an offer. */
export function EventFields({
  event,
  readOnly,
  onChange,
}: {
  event: PostEvent
  readOnly: boolean
  onChange: (event: PostEvent) => void
}) {
  const field = (
    key: Exclude<keyof PostEvent, 'offer'>,
    label: string,
    type = 'text',
    maxLength?: number,
  ) => (
    <label className="field">
      <span className="flabel">{label}</span>
      <input
        className="input"
        type={type}
        value={event[key]}
        maxLength={maxLength}
        min={key === 'to' ? event.from : undefined}
        readOnly={readOnly}
        onChange={(e) => onChange({ ...event, [key]: e.target.value })}
      />
    </label>
  )
  return (
    <div className="poll-fields">
      {!readOnly && (
        <Seg
          label="Event or offer"
          value={event.offer ? 'offer' : 'event'}
          options={[
            ['event', 'Event'],
            ['offer', 'Offer'],
          ]}
          onChange={(it) => onChange({ ...event, offer: it === 'offer' })}
        />
      )}
      {field('title', 'Title', 'text', 58)}
      <div className="event-days">
        {field('from', 'First day', 'date')}
        {field('start', 'From (optional)', 'time')}
        {field('to', 'Last day', 'date')}
        {field('end', 'Until (optional)', 'time')}
      </div>
      {event.offer && (
        <>
          {field('code', 'Code (optional)', 'text', 100)}
          {field('terms', 'Terms (optional)', 'text', 2000)}
        </>
      )}
      <p className="muted small">
        {event.offer
          ? 'Its button “View offer” leads to the first link in the text.'
          : 'Google shows the title and days above the text, until it is over.'}
      </p>
    </div>
  )
}
