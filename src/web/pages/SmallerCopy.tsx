import * as React from 'react'

import { useApp } from '../ctx'
import { names } from '../lib'
import { act, useOneAtATime } from '../ui'
import type { M } from '../unsent'
import { Cut, sendCopy } from './Cut'
import type { Uploaded } from './Media'

/**
 * For a video that some `channels` refuse as it is: makes a copy for them. The rest keep the video
 * itself. Of one that is too long, the person picks the part.
 */
export function SmallerCopy({
  m,
  channels,
  most,
  seconds,
  story,
  sel,
  setMedia,
}: {
  m: M
  channels: string[]
  /** The most bytes it may have. */
  most: number
  /** What it has to be cut to. */
  seconds: number | null
  story: boolean
  sel: string[]
  setMedia: React.Dispatch<React.SetStateAction<M[]>>
}) {
  const { state } = useApp()
  const on = names(state.channels.filter((c) => channels.includes(c.id)))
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

  const put = ({ id, name, path, width, height, cover }: Uploaded) => {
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
  }

  async function press() {
    const { signal } = (stop.current = new AbortController())
    const made = sendCopy(m, { most }, `for ${on}`, signal, setPercent).catch((e) => {
      if (!signal.aborted) throw e
    })
    await act(made, (made) => {
      if (made && !signal.aborted) put(made)
    })
  }

  return (
    <div>
      <button
        type="button"
        className="btn sm"
        aria-disabled={busy}
        onClick={() => (seconds ? setCutting(true) : void run(press))}
      >
        {seconds
          ? `Cut ${m.name} for ${on}`
          : busy
            ? `Making the copy: ${percent}%`
            : `Make a copy of ${m.name} that fits ${on}`}
      </button>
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
