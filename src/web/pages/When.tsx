import * as React from 'react'

import {
  dayInText,
  names,
  nextRepeat,
  type Repeat,
  REPEATS,
  repeatText,
  timeHere,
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
  channels: { id: string; name: string; look: string }[]
  tz: string
  children: React.ReactNode
}) {
  const { story, repeat, repeatUntil } = o
  const others = o.repeatTexts ?? []
  const varied = others.some((t) => t.trim() && t.trim() !== text.trim())
  const here = when && timeHere(when, tz)
  const again = repeat && usual ? nextRepeat(usual, repeat, tz, usual, repeatUntil) : null
  const echo = channels.filter(
    (c) => (c.look === 'x' || c.look === 'facebook') && !(varied && ov[c.id] === undefined),
  )
  return (
    <div className="cm-sec">
      <div className="cm-label">
        <span>When</span>
        <span className="muted small">
          <Icon n="clock" /> {tzLabel(tz)}
          {here && ` (${here} here)`}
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
