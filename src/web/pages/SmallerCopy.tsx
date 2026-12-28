import * as React from 'react'

import { useApp } from '../ctx'
import { names } from '../lib'
import { act, useOneAtATime } from '../ui'
import type { M } from '../unsent'
import type { Uploaded } from '../uploads'
import { Cut, sendCopy } from './Cut'

/**
 * For a video or GIF that some `channels` refuse as it is: makes a copy for them. The rest keep the
 * file itself. Of one that is too long, the person picks the part.
 */
export function SmallerCopy({
  m,
  channels,
  still,
  most,
  seconds,
  length,
  parts,
  story,
  sel,
  setMedia,
}: {
  m: M
  channels: string[]
  /** Those that take it as it is, a GIF, but show it still. */
  still: string[]
  /** The most bytes it may have. */
  most: number
  /** What it has to be cut to. */
  seconds: number | null
  /** How many seconds it has. */
  length: number
  /** How many short enough ones it makes, where they can go out one after another. */
  parts: number
  story: boolean
  sel: string[]
  setMedia: React.Dispatch<React.SetStateAction<M[]>>
}) {
  const { state } = useApp()
  const named = (ids: string[]) => names(state.channels.filter((c) => ids.includes(c.id)))
  const on = named(channels)
  const [busy, run] = useOneAtATime()
  const [percent, setPercent] = React.useState(0)
  const [cutting, setCutting] = React.useState(false)
  // Closed, or not needed any more: it stops.
  const stop = React.useRef(new AbortController())
  React.useEffect(() => () => stop.current.abort(), [])
  // Another channel may be picked while it is made.
  const picked = React.useRef(sel)
  React.useEffect(() => {
    picked.current = sel
  })

  const put = (...made: Uploaded[]) => {
    const others = state.channels.map((c) => c.id).filter((c) => !channels.includes(c))
    setMedia((all) =>
      all.flatMap((x) => {
        if (x.id !== m.id) return [x]
        const copies = made.map((c) => {
          const { id, name, kind, path, width, height, cover } = c
          return { ...x, id, name, kind, path, width, height, cover }
        })
        const { skip = [] } = x
        if (story || !picked.current.some((c) => others.includes(c) && !skip.includes(c)))
          return copies
        return [
          { ...x, skip: [...new Set([...skip, ...channels])] },
          ...copies.map((copy) => ({ ...copy, skip: [...new Set([...skip, ...others])] })),
        ]
      }),
    )
  }

  async function press() {
    const { signal } = (stop.current = new AbortController())
    const make = async () => {
      if (!parts) return [await sendCopy(m, { most }, `for ${on}`, signal, setPercent)]
      const made: Uploaded[] = []
      // As long as each other, so the last one is not a moment too short to be taken.
      const each = length / parts
      while (made.length < parts) {
        const [n, from] = [made.length + 1, made.length * each]
        const all = (percent: number) =>
          setPercent(Math.floor((made.length * 100 + percent) / parts))
        made.push(await sendCopy(m, { most, from, to: n * each }, `part ${n}`, signal, all))
      }
      return made
    }
    await act(
      make().catch((e) => {
        if (!signal.aborted) throw e
      }),
      (made) => {
        if (made && !signal.aborted) put(...made)
      },
    )
  }

  return (
    <div>
      {still.length > 0 && (
        <p className="muted small">
          {named(still)} {still.length === 1 ? 'shows' : 'show'} {m.name} as a still picture.
        </p>
      )}
      <div className="fail-acts">
        {(!seconds || parts > 0) && (
          <button
            type="button"
            className="btn sm"
            aria-disabled={busy}
            onClick={() => void run(press)}
          >
            {busy
              ? `Making the ${parts ? 'parts' : 'copy'}: ${percent}%`
              : parts
                ? `Split ${m.name} into ${parts} parts`
                : m.kind === 'image'
                  ? `Make a video of ${m.name} for ${on}`
                  : `Make a copy of ${m.name} that fits ${on}`}
          </button>
        )}
        {seconds && (
          <button
            type="button"
            className="btn sm"
            aria-disabled={busy}
            onClick={() => !busy && setCutting(true)}
          >
            Cut {m.name} for {on}
          </button>
        )}
      </div>
      {cutting && (
        <Cut
          m={m}
          most={most}
          limit={{ seconds: seconds!, on }}
          onDone={put}
          onClose={() => setCutting(false)}
        />
      )}
    </div>
  )
}
