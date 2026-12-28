import * as React from 'react'

import { useApp } from '../ctx'
import { names } from '../lib'
import { act, useOneAtATime } from '../ui'
import type { M } from '../unsent'
import { smallerCopy } from '../video'
import { firstCover, sendWhole } from './Media'

/** Makes a copy of a video for the `channels` that refuse it as it is. The rest keep the video itself. */
export function SmallerCopy({
  m,
  channels,
  most,
  story,
  sel,
  setMedia,
}: {
  m: M
  channels: string[]
  /** The most bytes it may have. */
  most: number
  story: boolean
  sel: string[]
  setMedia: React.Dispatch<React.SetStateAction<M[]>>
}) {
  const { state } = useApp()
  const on = names(state.channels.filter((c) => channels.includes(c.id)))
  const [busy, run] = useOneAtATime()
  const [percent, setPercent] = React.useState(0)
  // Closed, or not needed any more: it stops.
  const stop = React.useRef(new AbortController())
  React.useEffect(() => () => stop.current.abort(), [])
  // Another channel may be picked while it is made.
  const picked = React.useRef(sel)
  React.useEffect(() => {
    picked.current = sel
  })

  async function make(signal: AbortSignal) {
    // Making it takes far longer than sending it.
    const upTo = (part: number) => setPercent(Math.floor(part * 100))
    upTo(0)
    const film = await smallerCopy(m, most, signal, (part) => upTo(part * 0.9))
    const file = new File([film], `${m.name.replace(/\.\w{1,5}$/, '')} for ${on}.mp4`)
    const more = { of: m.id, alt: m.alt }
    const made = await sendWhole(file, signal, (part) => upTo(0.9 + part / 10), more)
    // It has the cover of the video, unless this browser is the first that can read it.
    if (!m.coverPhoto) made.cover ??= await firstCover(URL.createObjectURL(film), made.id)
    return made
  }

  async function press() {
    const { signal } = (stop.current = new AbortController())
    const made = make(signal).catch((e) => {
      if (!signal.aborted) throw e
    })
    await act(made, (made) => {
      if (!made || signal.aborted) return
      const { id, name, path, width, height, cover } = made
      const others = state.channels.map((c) => c.id).filter((c) => !channels.includes(c))
      setMedia((all) =>
        all.flatMap((x) => {
          if (x.id !== m.id) return [x]
          const copy = { ...x, id, name, path, width, height, cover }
          const { skip = [] } = x
          if (story || !picked.current.some((c) => others.includes(c) && !skip.includes(c)))
            return [copy]
          return [
            { ...x, skip: [...new Set([...skip, ...channels])] },
            { ...copy, skip: [...new Set([...skip, ...others])] },
          ]
        }),
      )
    })
  }

  return (
    <div>
      <button type="button" className="btn sm" aria-disabled={busy} onClick={() => void run(press)}>
        {busy ? `Making the copy: ${percent}%` : `Make a copy of ${m.name} that fits ${on}`}
      </button>
    </div>
  )
}
