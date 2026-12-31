import { useQueries } from '@tanstack/react-query'

import { errMsg, orpc } from '../lib'

const LISTS = {
  playlist: {
    on: 'Playlist on YouTube',
    pick: 'Pick a playlist',
    none: 'Your channel has no playlists yet. Make one on YouTube.',
  },
  board: {
    on: 'Board on Pinterest',
    pick: 'The default board',
    none: 'Your account has no boards yet. Make one on Pinterest.',
  },
}

/** A list on the platform that the post goes on: one of those the channels have. */
export function ListPicker({
  of,
  channels,
  value,
  readOnly,
  onChange,
}: {
  of: keyof typeof LISTS
  channels: { id: string }[]
  value: string
  readOnly: boolean
  onChange: (name: string) => void
}) {
  const { on, pick, none } = LISTS[of]
  const asked = useQueries({
    queries: channels.map((c) =>
      orpc.posts[`${of}s`].queryOptions({
        input: { channel: c.id },
        enabled: !readOnly,
        staleTime: 60_000,
        retry: false,
      }),
    ),
  })
  const names = [...new Set([value, ...asked.flatMap((q) => q.data ?? [])])].filter(Boolean)
  const failed = asked.find((q) => q.error)
  const waits = asked.some((q) => q.isLoading)
  return (
    <>
      <select
        className="input"
        aria-label={on}
        value={value}
        disabled={readOnly}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">{waits ? 'Loading…' : pick}</option>
        {names.map((n) => (
          <option key={n}>{n}</option>
        ))}
      </select>
      {failed ? (
        <p className="small err">{errMsg(failed.error)}</p>
      ) : (
        !waits && !names.length && !readOnly && <p className="muted small">{none}</p>
      )}
    </>
  )
}
