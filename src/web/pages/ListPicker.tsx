import { useQueries } from '@tanstack/react-query'

import { errMsg, orpc } from '../lib'

const LISTS = {
  playlist: {
    on: 'Playlist',
    pick: 'Pick a playlist',
    none: 'Your channel has no playlists yet. Make one there first.',
  },
  board: {
    on: 'Board on Pinterest',
    pick: 'The default board',
    none: 'Your account has no boards yet. Make one on Pinterest.',
  },
  category: {
    on: 'Category on WordPress',
    pick: 'The usual category',
    none: 'Your website has no categories yet. Make one in WordPress.',
  },
  newsletter: {
    on: 'Newsletter on Ghost',
    pick: 'No email',
    none: 'Your website has no newsletters. Make one in Ghost.',
    about:
      'Everyone who gets this newsletter is emailed the article. An email cannot be taken back.',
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
  const { on, pick, none, about } = { about: '', ...LISTS[of] }
  const asked = useQueries({
    queries: channels.map((c) =>
      orpc.posts.lists.queryOptions({
        input: { channel: c.id, of },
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
      {value && about && <p className="muted small">{about}</p>}
    </>
  )
}
