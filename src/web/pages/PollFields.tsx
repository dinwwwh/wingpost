import type { Poll } from '../../app/platforms/types'
import { Icon, Seg } from '../ui'

const DAYS: Poll['days'][] = [1, 3, 7]
export const days = (n: number) => (n === 1 ? '1 day' : `${n} days`)

/** The poll as it is sent: empty answers are left out. */
export const pollSent = (poll: Poll): Poll => ({
  options: poll.options.map((o) => o.trim()).filter(Boolean),
  days: poll.days,
})

/** The answers of a poll, and how long it runs. */
export function PollFields({
  poll,
  most,
  timed,
  readOnly,
  onChange,
}: {
  poll: Poll
  /** Answers every picked channel takes. */
  most: number
  /** A picked channel lets the post say how long it runs. */
  timed: boolean
  readOnly: boolean
  onChange: (poll: Poll) => void
}) {
  const { options } = poll
  const rows = readOnly ? options.length : Math.max(options.length, 4)
  return (
    <div className="poll-fields">
      {Array.from({ length: rows }, (_, i) => (
        <input
          key={i}
          className="input"
          type="text"
          aria-label={`Answer ${i + 1}`}
          placeholder={i < 2 ? `Answer ${i + 1}` : `Answer ${i + 1} (optional)`}
          value={options[i] ?? ''}
          maxLength={100}
          readOnly={readOnly}
          onChange={(e) =>
            onChange({
              ...poll,
              options: Array.from({ length: Math.max(options.length, i + 1) }, (_, j) =>
                j === i ? e.target.value : (options[j] ?? ''),
              ),
            })
          }
        />
      ))}
      {readOnly ? (
        timed && <span className="muted small">Runs for {days(poll.days)}</span>
      ) : (
        <div className="cm-row">
          {rows < most && (
            <button
              type="button"
              className="btn sm"
              onClick={() =>
                onChange({
                  ...poll,
                  options: Array.from({ length: rows + 1 }, (_, j) => options[j] ?? ''),
                })
              }
            >
              <Icon n="plus" /> Add an answer
            </button>
          )}
          {timed && (
            <Seg
              label="How long the poll runs"
              value={poll.days}
              options={DAYS.map((n) => [n, days(n)])}
              onChange={(d) => onChange({ ...poll, days: d })}
            />
          )}
        </div>
      )}
    </div>
  )
}
