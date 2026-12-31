import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { tooMany } from '../ctx'
import {
  dayInText,
  hoursText,
  names,
  nextRepeat,
  orpc,
  placeOf,
  type Repeat,
  REPEATS,
  repeatText,
  timeHere,
  timeThere,
  tzLabel,
  whenInText,
} from '../lib'
import { Icon } from '../ui'
import type { Options } from '../unsent'

/** When a post goes out, and how often. `children`: what the queue offers. */
export function When({
  date,
  setDate,
  time,
  setTime,
  when,
  usual,
  o,
  set,
  text,
  ov,
  channels,
  tz,
  children,
}: {
  date: string
  setDate: (date: string) => void
  time: string
  setTime: (time: string) => void
  /** Undefined while a field is empty. */
  when?: Date
  /** The time its repeats are counted from. */
  usual?: Date
  o: Options
  set: (change: Partial<Options>) => void
  text: string
  /** The channels' own versions of the text. */
  ov: Record<string, string>
  channels: { id: string; name: string; look: string; timezone: string | null }[]
  tz: string
  children: React.ReactNode
}) {
  const { story, repeat, repeatUntil } = o
  const others = o.repeatTexts ?? []
  const varied = others.some((t) => t.trim() && t.trim() !== text.trim())
  const here = when && timeHere(when, tz)
  // The clocks of readers elsewhere.
  const away = [...new Set(channels.flatMap((c) => c.timezone ?? []))].filter((z) => z !== tz)
  const [one, ...more] = new Set(channels.map((c) => c.timezone))
  const again =
    repeat && usual
      ? nextRepeat(usual, repeat, (!more.length && one) || tz, usual, repeatUntil, tz)
      : null
  const echo = channels.filter(
    (c) => (c.look === 'x' || c.look === 'facebook') && !(varied && ov[c.id] === undefined),
  )
  const { data: hours = {} } = useQuery(orpc.analytics.bestHours.queryOptions())
  const { data: thatDay = [] } = useQuery({
    ...orpc.otherCalendars.days.queryOptions({ input: { from: date, to: date } }),
    enabled: !!date,
  })
  // Over a dozen channels have no hours in common.
  const told = story || tooMany(channels) ? [] : channels
  const at = (online: boolean) =>
    [
      ...Map.groupBy(
        told.filter((c) => hours[c.id]?.online === online),
        (c) => hours[c.id].hours,
      ),
    ]
      .map(([at, on]) => `${names(on)} ${hoursText(at)}`)
      .join('; on ')
  const [best, online] = [at(false), at(true)]
  return (
    <div className="cm-sec">
      <div className="cm-label">
        <span>When</span>
        <span className="muted small">
          <Icon n="clock" /> {tzLabel(tz)}
          {here && ` (${here} here)`}
          {when && away.map((z) => ` (${timeThere(when, z, tz)} in ${placeOf(z)})`).join('')}
        </span>
      </div>
      <div className="when">
        <div className="fields">
          <label className="field">
            <span className="flabel">Date</span>
            <input
              className="input"
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
            />
          </label>
          <label className="field">
            <span className="flabel">Time</span>
            <input
              className="input"
              type="time"
              value={time}
              onChange={(e) => setTime(e.target.value)}
            />
          </label>
          <label className="field">
            <span className="flabel">Repeat</span>
            <select
              className="input"
              value={repeat ?? ''}
              onChange={(e) => set({ repeat: (e.target.value || null) as Repeat | null })}
            >
              <option value="">Never</option>
              {REPEATS.map((r) => (
                <option key={r} value={r}>
                  {repeatText(r)}
                </option>
              ))}
            </select>
          </label>
          {repeat && (
            <label className="field">
              <span className="flabel">Last day (optional)</span>
              <input
                className="input"
                type="date"
                min={date}
                value={repeatUntil ?? ''}
                onChange={(e) => set({ repeatUntil: e.target.value || null })}
              />
            </label>
          )}
        </div>
        {thatDay.length > 0 && (
          <p className="muted small">That day: {thatDay.map((x) => x.title).join(' · ')}.</p>
        )}
        {best && <p className="muted small">Posts did best on {best}.</p>}
        {online && <p className="muted small">Most followers are online on {online}.</p>}
        {repeat && (
          <p className="muted small">
            {again
              ? `Goes out again ${whenInText(again, tz)}, and so on, `
              : repeat === 'queue'
                ? 'Once it is out, it goes back into the queue, for the next free posting time a week later or more, '
                : usual && 'Goes out once: the next time is after its last day. '}
            {(again || repeat === 'queue') &&
              (repeatUntil
                ? `until ${dayInText(repeatUntil, tz)}. `
                : 'until you delete it or set Repeat to Never. ')}
            {echo.length > 0 && `${names(echo)} may refuse the same words twice.`}
          </p>
        )}
        {repeat && !story && (
          <>
            {others.map((t, i) => (
              <label key={i} className="field">
                <span className="flabel">Other words {i + 1}</span>
                <textarea
                  className="input own-note"
                  rows={3}
                  value={t}
                  onChange={(e) => set({ repeatTexts: others.with(i, e.currentTarget.value) })}
                />
              </label>
            ))}
            <div className="cm-row">
              <button
                type="button"
                className="btn sm"
                onClick={() => set({ repeatTexts: [...others, text] })}
              >
                <Icon n="plus" /> Other words for next time
              </button>
              {others.length > 0 && (
                <span className="muted small">
                  Each time takes the next, then the text above again.
                  {channels.some((c) => ov[c.id]) && ' A channel’s own version stays the same.'}
                </span>
              )}
            </div>
          </>
        )}
        {children}
      </div>
    </div>
  )
}
