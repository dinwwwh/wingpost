import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import type { Music } from '../../app/platforms/types'
import { orpc, url } from '../lib'
import { Icon, Switch, toastError, useSettled } from '../ui'

export const songOf = (m: { title: string; artist: string }) =>
  [m.title, m.artist].filter(Boolean).join(' · ')

/** The song on a post: picked by words or from what is trending, and heard before. */
export function MusicPicker({
  channel,
  music,
  readOnly,
  alone,
  onChange,
}: {
  /** The channel that is asked for songs. */
  channel: string
  music: Music | null
  readOnly: boolean
  /** It goes with photos, which have no sound of their own. */
  alone?: boolean
  onChange: (m: Music | null) => void
}) {
  const [typed, setTyped] = React.useState('')
  const words = useSettled(typed.trim())
  const list = useQuery(
    orpc.posts.music.queryOptions({
      input: { channel, words },
      enabled: !music && !readOnly,
      staleTime: 5 * 60_000,
      retry: false,
    }),
  )
  const player = React.useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = React.useState('')
  const listen = (id: string) => {
    const a = player.current!
    if (playing === id) return a.pause()
    a.src = url(`api/song?channel=${encodeURIComponent(channel)}&id=${id}`)
    setPlaying(id)
    // Another one pressed meanwhile stops this one: no fault.
    a.play().catch((e) => {
      if (e.name === 'AbortError') return
      setPlaying('')
      toastError(new Error('This song cannot be played here. Listen to it in the app.'))
    })
  }
  const listenTo = (id: string, name: string) => (
    <button
      type="button"
      className="ghost icon"
      aria-label={`${playing === id ? 'Stop' : 'Listen to'} ${name}`}
      onClick={() => listen(id)}
    >
      <Icon n={playing === id ? 'pause' : 'play'} />
    </button>
  )
  return (
    <>
      {/* oxlint-disable-next-line jsx-a11y/media-has-caption */}
      <audio ref={player} onPause={() => setPlaying('')} />
      {music ? (
        <>
          <div className="song">
            {!readOnly && listenTo(music.id, music.title)}
            <span className="grow">{songOf(music)}</span>
            {!readOnly && (
              <button type="button" className="btn sm" onClick={() => onChange(null)}>
                Change
              </button>
            )}
          </div>
          {!alone && (
            <div className="song">
              <span className="grow small">Leave out the sound of the video itself</span>
              <Switch
                on={music.only}
                label="Leave out the sound of the video itself"
                disabled={readOnly}
                onChange={(only) => onChange({ ...music, only })}
              />
            </div>
          )}
        </>
      ) : (
        !readOnly && (
          <>
            <input
              className="input"
              type="text"
              aria-label="Find a song"
              placeholder="Title or artist"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
            />
            {list.error ? (
              <p className="small err">{list.error.message}</p>
            ) : (
              <ul className="songs" aria-label={words ? 'Songs found' : 'Trending songs'}>
                {list.data?.map((s) => (
                  <li key={s.id} className="song">
                    {listenTo(s.id, s.title)}
                    <button
                      type="button"
                      className="song-pick grow"
                      onClick={() => {
                        player.current?.pause()
                        onChange({ id: s.id, title: s.title, artist: s.artist, only: false })
                      }}
                    >
                      {songOf(s)}
                    </button>
                    <span className="muted small">
                      {Math.floor(s.seconds / 60)}:{String(s.seconds % 60).padStart(2, '0')}
                    </span>
                  </li>
                ))}
                {!list.data && <li className="muted small">Looking for songs…</li>}
                {list.data?.length === 0 && <li className="muted small">No song found.</li>}
              </ul>
            )}
          </>
        )
      )}
    </>
  )
}
