import { DialogTitle } from '@ui-sdk/react/dialog'
import * as React from 'react'

import { asLength } from '../../core/words'
import { thumbOf, url } from '../lib'
import { act, Icon, Modal } from '../ui'
import type { M } from '../unsent'
import { firstCover, lengthOf, sendWhole, type Uploaded } from '../uploads'
import { canMakeVideos, copyOf, movingAsVideo } from '../video'

export const canCut = (m: { kind: string; path?: string }) =>
  m.kind === 'video' && !!m.path && canMakeVideos()

/**
 * Makes a copy of a video (or of the part of it from second `from` on), or a video of a GIF, and adds
 * it to the library.
 */
export async function sendCopy(
  m: Pick<M, 'id' | 'name' | 'kind' | 'alt' | 'path' | 'coverPhoto'>,
  part: { most?: number; from?: number; to?: number },
  /** Goes after the video's own name. */
  made: string,
  signal: AbortSignal,
  percent: (n: number) => void,
) {
  // Making it takes far longer than sending it.
  const upTo = (part: number) => percent(Math.floor(part * 100))
  upTo(0)
  const make = (part: number) => upTo(part * 0.9)
  const film = await (m.kind === 'image'
    ? fetch(url(m.path!), { signal })
        .then((r) => r.blob())
        .then((gif) => movingAsVideo(gif, signal, make))
    : copyOf(m, part, signal, make))
  const file = new File([film], `${m.name.replace(/\.\w{1,5}$/, '')} ${made}.mp4`)
  const more = { of: m.id, alt: m.alt, start: `${part.from ?? 0}` }
  const copy = await sendWhole(file, signal, (part) => upTo(0.9 + part / 10), more)
  // It has the cover of the video, unless that is not in this part or no browser could read it yet.
  if (!m.coverPhoto) copy.cover ??= await firstCover(URL.createObjectURL(film), copy.id)
  return copy
}

/** A moment as m:ss, to the nearest second. */
const at = (seconds: number) => asLength(Math.round(seconds))

/** The least that can be kept, in seconds. */
const SHORTEST = 0.5

/** Cuts a video to the part between two moments, as a new file: the video itself stays as it is. */
export function Cut({
  m,
  most,
  limit,
  onDone,
  onClose,
}: {
  m: Pick<M, 'id' | 'name' | 'kind' | 'alt' | 'cover' | 'coverPhoto'> & { path?: string }
  /** The most bytes it may have. */
  most?: number
  /** What some channels take at most. */
  limit?: { seconds: number; on: string }
  onDone: (made: Uploaded) => void
  onClose: () => void
}) {
  const video = React.useRef<HTMLVideoElement>(null)
  const [length, setLength] = React.useState(0)
  const [from, setFrom] = React.useState(0)
  const [to, setTo] = React.useState(0)
  const [percent, setPercent] = React.useState<number | null>(null)
  const kept = to - from
  // The end minus the start is rarely round.
  const tooLong = !!limit && kept > limit.seconds + 0.01
  // Closed while it is made: it stops, and changes nothing.
  const stop = React.useRef(new AbortController())
  React.useEffect(() => () => stop.current.abort(), [])
  // One that passes the other takes it along, as far as fits.
  const longest = limit?.seconds ?? Infinity
  const start = (seconds: number) => {
    const at = Math.max(0, Math.min(seconds, length - SHORTEST))
    setFrom(at)
    if (to < at + SHORTEST) setTo(Math.min(length, at + longest))
    return at
  }
  const end = (seconds: number) => {
    const at = Math.min(length, Math.max(seconds, SHORTEST))
    setTo(at)
    if (from > at - SHORTEST) setFrom(Math.max(0, at - longest))
    return at
  }
  const now = () => video.current!.currentTime
  const show = (seconds: number) => {
    video.current!.pause()
    video.current!.currentTime = seconds
  }

  async function save() {
    const { signal } = (stop.current = new AbortController())
    // Its last picture and sound end a moment later, which may be too long.
    const last = limit ? Math.min(to, from + limit.seconds - 0.1) : to
    const made = sendCopy(m, { most, from, to: last }, 'cut', signal, setPercent).catch((e) => {
      if (!signal.aborted) throw e
    })
    const ok = await act(made, (made) => {
      if (!made || signal.aborted) return
      onDone(made)
      return 'Video cut'
    })
    setPercent(null)
    if (ok && !signal.aborted) onClose()
  }

  return (
    <Modal onClose={onClose} className="cm-dialog gd">
      <div className="gd-head">
        <div className="grow">
          <DialogTitle>Cut video</DialogTitle>
        </div>
        <button type="button" className="ghost icon" aria-label="Close" onClick={onClose}>
          <Icon n="x" />
        </button>
      </div>
      <div className="gd-body">
        <video
          ref={video}
          className="cut"
          src={url(m.path!)}
          poster={url(thumbOf(m))}
          controls
          playsInline
          onDurationChange={(e) => {
            const duration = lengthOf(e.currentTarget)
            // Only once: it may turn out a moment longer, after an end is picked.
            if (!duration || length) return
            setLength(duration)
            setTo(Math.min(duration, limit?.seconds ?? duration))
          }}
        />
        <div className="fail-acts">
          <button type="button" className="btn" disabled={!length} onClick={() => start(now())}>
            Start here
          </button>
          <button type="button" className="btn" disabled={!length} onClick={() => end(now())}>
            End here
          </button>
        </div>
        <label className="field cover">
          <span className="flabel">Start: {at(from)}</span>
          <input
            type="range"
            min={0}
            max={length}
            disabled={!length}
            step={0.1}
            value={from}
            aria-valuetext={at(from)}
            onChange={(e) => show(start(Number(e.target.value)))}
          />
        </label>
        <label className="field cover">
          <span className="flabel">End: {at(to)}</span>
          <input
            type="range"
            min={0}
            max={length}
            disabled={!length}
            step={0.1}
            value={to}
            aria-valuetext={at(to)}
            onChange={(e) => show(end(Number(e.target.value)))}
          />
          <span className="fhelp">
            Keeps {at(kept)} of {at(length)}.
            {limit && ` ${limit.on} takes up to ${at(limit.seconds)}.`} The whole video stays in
            your library.
          </span>
        </label>
        <div className="fail-acts">
          <button
            type="button"
            className="btn primary"
            disabled={percent !== null || !length || tooLong || (!from && to === length)}
            onClick={() => void save()}
          >
            {percent === null ? 'Cut' : `Cutting: ${percent}%`}
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </Modal>
  )
}
