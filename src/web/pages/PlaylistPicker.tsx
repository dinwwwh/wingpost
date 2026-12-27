import { useQueries } from '@tanstack/react-query'

import { errMsg, orpc } from '../lib'

/** The playlist a video goes on: one of those the channels have. */
export function PlaylistPicker({
  channels,
  playlist,
  readOnly,
  onChange,
}: {
  channels: { id: string }[]
  playlist: string
  readOnly: boolean
  onChange: (name: string) => void
}) {
  const asked = useQueries({
    queries: channels.map((c) =>
      orpc.posts.playlists.queryOptions({
        input: { channel: c.id },
        enabled: !readOnly,
        staleTime: 60_000,
        retry: false,
      }),
    ),
  })
  const names = [...new Set([playlist, ...asked.flatMap((q) => q.data ?? [])])].filter(Boolean)
  const failed = asked.find((q) => q.error)
  const waits = asked.some((q) => q.isLoading)
  return (
    <>
      <select
        className="input"
        aria-label="Playlist on YouTube"
        value={playlist}
        disabled={readOnly}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">{waits ? 'Loading…' : 'Pick a playlist'}</option>
        {names.map((n) => (
          <option key={n}>{n}</option>
        ))}
      </select>
      {failed ? (
        <p className="small err">{errMsg(failed.error)}</p>
      ) : (
        !waits &&
        !names.length &&
        !readOnly && (
          <p className="muted small">Your channel has no playlists yet. Make one on YouTube.</p>
        )
      )}
    </>
  )
}
