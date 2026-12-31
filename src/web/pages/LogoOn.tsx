import { DialogTitle } from '@ui-sdk/react/dialog'
import * as React from 'react'

import { useApp } from '../ctx'
import { BASE, plural } from '../lib'
import { act, Icon, Modal, Seg, toastError } from '../ui'
import type { M } from '../unsent'
import type { Uploaded } from '../uploads'
import { canCrop, MOST, pictureOf, sendCanvas } from './Crop'

const PLACES = [
  ['top left', 'Top left'],
  ['top right', 'Top right'],
  ['bottom left', 'Bottom left'],
  ['bottom right', 'Bottom right'],
] as const
type Place = (typeof PLACES)[number][0]
/** How wide and high it is beside the photo, were both square. */
const SIZES: [number, string][] = [
  [0.11, 'Small'],
  [0.17, 'Medium'],
  [0.26, 'Large'],
]

/** As it was put on last time, on this device. */
const LAST = `${BASE}logo-on`
function last(): { place: Place; size: number } {
  let kept = ''
  try {
    kept = localStorage.getItem(LAST) ?? ''
  } catch {}
  const [place, size] = kept.split(',')
  return {
    place: PLACES.find(([p]) => p === place)?.[0] ?? 'bottom right',
    size: SIZES.find(([s]) => String(s) === size)?.[0] ?? SIZES[1][0],
  }
}

/** Its name says that it has one: a copy cropped later keeps the name. */
const hasLogo = (m: M) => / with logo\b/.test(m.name)

function draw(
  c: HTMLCanvasElement,
  photo: HTMLImageElement,
  logo: HTMLImageElement,
  { place, size, most }: { place: Place; size: number; most: number },
) {
  const { naturalWidth: w, naturalHeight: h } = photo
  const small = Math.min(1, Math.sqrt(most / (w * h)))
  c.width = Math.round(w * small)
  c.height = Math.round(h * small)
  const on = c.getContext('2d')!
  on.drawImage(photo, 0, 0, c.width, c.height)
  const edge = Math.min(c.width, c.height) * 0.04
  // A wide one and a square one look as large as each other.
  const by = Math.min(
    size * Math.sqrt((c.width * c.height) / (logo.naturalWidth * logo.naturalHeight)),
    (c.width - 2 * edge) / logo.naturalWidth,
    (c.height - 2 * edge) / logo.naturalHeight,
  )
  const [lw, lh] = [logo.naturalWidth * by, logo.naturalHeight * by]
  on.drawImage(
    logo,
    place.endsWith('left') ? edge : c.width - edge - lw,
    place.startsWith('top') ? edge : c.height - edge - lh,
    lw,
    lh,
  )
}

/** Puts the workspace's logo in a corner of the photos of a post: each as a new file. */
export function LogoOn({
  files,
  onDone,
}: {
  files: M[]
  onDone: (made: Map<string, Uploaded>) => void
}) {
  const { logo } = useApp().state.by
  const [open, setOpen] = React.useState(false)
  const photos = files.filter((m) => canCrop(m) && !hasLogo(m))
  if (!logo || !photos.length) return null
  return (
    <>
      <button type="button" className="ghost logo-on" onClick={() => setOpen(true)}>
        <Icon n="image" /> Add your logo
      </button>
      {open && (
        <Pick
          photos={photos}
          logo={logo.src}
          onDone={(made) => {
            setOpen(false)
            onDone(made)
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}

function Pick({
  photos,
  logo,
  onDone,
  onClose,
}: {
  photos: M[]
  logo: string
  onDone: (made: Map<string, Uploaded>) => void
  onClose: () => void
}) {
  const [how, setHow] = React.useState(last)
  const [made, setMade] = React.useState<number | null>(null)
  const seen = React.useRef<HTMLCanvasElement>(null)
  const [pics, setPics] = React.useState<HTMLImageElement[] | null>(null)
  // Closed while they are sent: the post stays as it was.
  const stop = React.useRef(new AbortController())
  React.useEffect(() => () => stop.current.abort(), [])
  const [{ name, path }] = photos
  React.useEffect(() => {
    let gone = false
    void Promise.all([pictureOf({ path }), pictureOf({ path: logo })]).then(
      (pics) => gone || setPics(pics),
      toastError,
    )
    return () => {
      gone = true
    }
  }, [path, logo])
  React.useEffect(() => {
    if (pics) draw(seen.current!, pics[0], pics[1], { ...how, most: 1_000_000 })
  }, [pics, how])

  async function save() {
    const { signal } = (stop.current = new AbortController())
    try {
      localStorage.setItem(LAST, `${how.place},${how.size}`)
    } catch {}
    const all = async () => {
      const out = new Map<string, Uploaded>()
      for (const m of photos) {
        setMade(out.size)
        const c = document.createElement('canvas')
        draw(c, await pictureOf(m), pics![1], { ...how, most: MOST })
        out.set(m.id, await sendCanvas(m, c, 'with logo', signal))
      }
      return out
    }
    await act(
      all().catch((e) => {
        if (!signal.aborted) throw e
      }),
      (out) => {
        if (out && !signal.aborted) onDone(out)
      },
    )
    setMade(null)
  }

  return (
    <Modal onClose={onClose} className="cm-dialog gd">
      <div className="gd-head">
        <div className="grow">
          <DialogTitle>Add your logo</DialogTitle>
        </div>
        <button type="button" className="ghost icon" aria-label="Close" onClick={onClose}>
          <Icon n="x" />
        </button>
      </div>
      <div className="gd-body">
        <Seg
          value={how.place}
          options={PLACES.map(([p, l]) => [p, l])}
          onChange={(place) => setHow({ ...how, place })}
          label="Corner"
        />
        <Seg
          value={how.size}
          options={SIZES}
          onChange={(size) => setHow({ ...how, size })}
          label="Size"
        />
        <canvas
          ref={seen}
          className="logo-seen"
          role="img"
          aria-label={`${name} with your logo, ${how.place}`}
        />
        <p className="fhelp">The photos without it stay in your library.</p>
        <div className="fail-acts">
          <button
            type="button"
            className="btn primary"
            disabled={!pics || made !== null}
            onClick={() => void save()}
          >
            {made !== null
              ? `Saving ${made + 1} of ${photos.length}…`
              : photos.length > 1
                ? `Put it on ${plural(photos.length, 'photo')}`
                : 'Put it on the photo'}
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </Modal>
  )
}
