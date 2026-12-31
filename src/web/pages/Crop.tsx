import { DialogTitle } from '@ui-sdk/react/dialog'
import * as React from 'react'

import { fileOf } from '../canvas'
import { type MediaItem, url } from '../lib'
import { act, Icon, Modal, Seg } from '../ui'
import { sendWhole, type Uploaded } from '../uploads'

const SHAPES: [number, string][] = [
  [3 / 4, 'Tall 3:4'],
  [1, 'Square'],
  [16 / 9, 'Wide 16:9'],
  [9 / 16, 'Story 9:16'],
]
/** An iPhone draws no picture of more pixels. */
export const MOST = 16_000_000

type Photo = Pick<MediaItem, 'id' | 'name' | 'alt'> & { path?: string }

/**
 * A part of a photo as a new file in the library, with white `behind` its see-through parts. A part
 * larger than the photo has it at the edges too.
 */
async function sendPart(
  m: Photo,
  img: HTMLImageElement,
  [x, y, w, h]: number[],
  made: string,
  signal: AbortSignal,
  behind?: 'white',
) {
  const small = Math.min(1, Math.sqrt(MOST / (w * h)))
  const c = document.createElement('canvas')
  c.width = Math.round(w * small)
  c.height = Math.round(h * small)
  const on = c.getContext('2d')!
  if (behind) {
    on.fillStyle = behind
    on.fillRect(0, 0, c.width, c.height)
  }
  on.drawImage(img, -x * small, -y * small, img.naturalWidth * small, img.naturalHeight * small)
  return sendCanvas(m, c, made, signal)
}

/** What was made of a photo, as a new file in the library. */
export async function sendCanvas(
  m: Photo,
  c: HTMLCanvasElement,
  made: string,
  signal: AbortSignal,
) {
  // A JPEG has no see-through parts: only a photo that was one becomes one.
  const ext = m.path!.endsWith('.jpg') ? 'jpg' : 'png'
  const pic = await fileOf(c, ext === 'jpg' ? 'image/jpeg' : 'image/png', 0.92)
  if (!pic) throw new Error('This photo cannot be changed here. Try on another device.')
  const name = `${m.name.replace(/\.\w{1,5}$/, '')} ${made}.${ext}`
  return sendWhole(new File([pic], name), signal, () => {}, { of: m.id, alt: m.alt })
}

export async function pictureOf(m: { path?: string }) {
  const img = new Image()
  img.src = url(m.path!)
  await img.decode()
  return img
}

/** The whole photo on a white background. */
export async function onWhite(m: Photo) {
  const img = await pictureOf(m)
  const all = [0, 0, img.naturalWidth, img.naturalHeight]
  return sendPart(m, img, all, 'on white', new AbortController().signal, 'white')
}

/** A GIF would stop moving. */
export const canCrop = (m: { kind: string; path?: string }) =>
  m.kind === 'image' && !!m.path && !m.path.endsWith('.gif')

/** Cuts a photo to a shape, as a new file in the library: the photo itself stays as it is. */
export function Crop({
  m,
  story,
  onDone,
  onClose,
}: {
  m: Photo
  story?: boolean
  onDone: (made: Uploaded) => void
  onClose: () => void
}) {
  const img = React.useRef<HTMLImageElement>(null)
  const [size, setSize] = React.useState({ w: 1, h: 1 })
  const [picked, setShape] = React.useState<number | null>(null)
  // What is left out: 0 is all of it after the part kept, 100 all before.
  const [at, setAt] = React.useState(50)
  // Nothing is cut off: the photo gets white edges instead.
  const [rest, setRest] = React.useState<'cut' | 'edges'>('cut')
  const edges = rest === 'edges'
  const place = edges ? 50 : at
  const [busy, setBusy] = React.useState(false)
  const { w, h } = size
  const shape = picked ?? (story ? 9 / 16 : w / h < 3 / 4 ? 3 / 4 : w / h > 16 / 9 ? 16 / 9 : 1)
  const [cw, ch] = w / h > shape === edges ? [w, w / shape] : [h * shape, h]
  const spare = Math.max(Math.abs(w - cw), Math.abs(h - ch))
  // Where the finger or mouse that drags the photo was last.
  const held = React.useRef(0)
  // Closed while it uploads: it stops, and changes nothing.
  const stop = React.useRef(new AbortController())
  React.useEffect(() => () => stop.current.abort(), [])

  async function save() {
    setBusy(true)
    const { signal } = (stop.current = new AbortController())
    const part = [((w - cw) * place) / 100, ((h - ch) * place) / 100, cw, ch]
    const [name, behind] = edges ? (['with edges', 'white'] as const) : ['cropped']
    const made = sendPart(m, img.current!, part, name, signal, behind).catch((e) => {
      if (!signal.aborted) throw e
    })
    const ok = await act(made, (made) => {
      if (!made || signal.aborted) return
      onDone(made)
      return edges ? 'White edges added' : 'Photo cropped'
    })
    setBusy(false)
    if (ok && !signal.aborted) onClose()
  }

  return (
    <Modal onClose={onClose} className="cm-dialog gd">
      <div className="gd-head">
        <div className="grow">
          <DialogTitle>Crop photo</DialogTitle>
        </div>
        <button type="button" className="ghost icon" aria-label="Close" onClick={onClose}>
          <Icon n="x" />
        </button>
      </div>
      <div className="gd-body">
        <Seg value={shape} options={SHAPES} onChange={setShape} label="Shape" />
        <Seg
          value={rest}
          options={[
            ['cut', 'Cut the rest off'],
            ['edges', 'Keep it all, with white edges'],
          ]}
          onChange={setRest}
          label="The rest of the photo"
        />
        <div className={edges ? 'crop crop-all' : 'crop'}>
          <img
            ref={img}
            src={url(m.path!)}
            alt={m.alt || m.name}
            style={
              { '--shape': shape, 'objectPosition': `${place}% ${place}%` } as React.CSSProperties
            }
            draggable={false}
            onLoad={(e) =>
              setSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })
            }
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId)
              held.current = w > cw ? e.clientX : e.clientY
            }}
            onPointerMove={(e) => {
              if (!e.buttons || edges || spare < 1) return
              const now = w > cw ? e.clientX : e.clientY
              const by = ((held.current - now) * cw) / e.currentTarget.clientWidth
              held.current = now
              setAt((x) => Math.min(100, Math.max(0, x + (100 * by) / spare)))
            }}
          />
        </div>
        {!edges && (
          <label className="field cover">
            <span className="flabel">Part to keep</span>
            <input
              type="range"
              min={0}
              value={at}
              disabled={spare < 1}
              onChange={(e) => setAt(Number(e.target.value))}
            />
            <span className="fhelp">Or drag the photo. The whole photo stays in your library.</span>
          </label>
        )}
        <div className="fail-acts">
          <button
            type="button"
            className="btn primary"
            disabled={busy || spare < 1}
            onClick={() => void save()}
          >
            {busy ? 'Saving…' : edges ? 'Add white edges' : 'Crop'}
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </Modal>
  )
}
