import { DialogTitle } from '@ui-sdk/react/dialog'
import * as React from 'react'

import { BACKGROUNDS } from '../../app/backgrounds'
import { withoutMarkdown } from '../../app/markdown'
import { cut } from '../../app/platforms/count'
import { fileOf } from '../canvas'
import { useApp } from '../ctx'
import { MAX_ALT } from '../lib'
import { saveFile } from '../sheet'
import { act, Icon, Modal, Seg, toastError } from '../ui'
import { sendWhole, type Uploaded } from '../uploads'

// The tallest that Meta's own guide allows. (It takes a photo of 3:4 too, but does not say so.)
const SHAPES: [number, string][] = [
  [4 / 5, 'Tall 4:5'],
  [1, 'Square'],
  [9 / 16, 'Story 9:16'],
]
const LOOKS = { paper: { name: 'Paper', css: '#f6f1e7' }, ...BACKGROUNDS }
type Look = keyof typeof LOOKS

const WIDE = 1080
const PAD = 100
/** Smaller letters cannot be read on a phone. */
const SMALLEST = 34
const parts = new Intl.Segmenter(undefined, { granularity: 'word' })
/** Scripts that put no space between words. */
const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u

/** A word that must stay whole. A link, or a line of Japanese, breaks between its parts. */
const whole = (word: string) => word.length < 25 && !UNSPACED.test(word)

/** The lines a text takes at this size, each at most `room` wide. */
function linesOf(on: CanvasRenderingContext2D, text: string, room: number) {
  const fits = (s: string) => on.measureText(s.trimEnd()).width <= room
  return text.split('\n').flatMap((paragraph) => {
    const lines = ['']
    for (const word of paragraph.match(/\S+\s*|\s+/g) ?? [])
      for (const bit of fits(word) || whole(word)
        ? [word]
        : [...parts.segment(word)].map((x) => x.segment)) {
        const line = lines.at(-1)!
        if (!line || fits(line + bit)) lines[lines.length - 1] = line + bit
        else lines.push(bit)
      }
    return lines.map((l) => l.trimEnd())
  })
}

/** Clears a canvas to its shape and background, and picks the ink for it. `room`: free above and below. */
function begin(c: HTMLCanvasElement, look: Look, shape: number) {
  const on = c.getContext('2d')!
  c.width = WIDE
  c.height = Math.round(WIDE / shape)
  const colours = LOOKS[look].css.match(/#\w{6}/g)!
  const back = on.createLinearGradient(0, 0, c.width, c.height)
  for (const [i, x] of colours.entries()) back.addColorStop(i / Math.max(1, colours.length - 1), x)
  on.fillStyle = back
  on.fillRect(0, 0, c.width, c.height)
  on.fillStyle = look === 'paper' ? '#1c1917' : '#ffffff'
  // On a story, Instagram has its own buttons at the top and the bottom.
  return { on, room: shape < 0.6 ? 270 : PAD }
}
const letters = (size: number) => `600 ${size}px "Inter Variable", system-ui, sans-serif`

/** Draws the text as large as fits. False when it has no room even in the smallest letters. */
function drawText(c: HTMLCanvasElement, text: string, look: Look, shape: number) {
  const { on, room } = begin(c, look, shape)
  const high = c.height - 2 * room
  // Far too long: not worth measuring.
  if (text.length > 3000) return false
  for (let size = 110; size >= SMALLEST; size -= 4) {
    on.font = letters(size)
    const lines = linesOf(on, text, WIDE - 2 * PAD)
    const step = size * 1.3
    const wide = (l: string) => on.measureText(l).width > WIDE - 2 * PAD
    if (lines.length * step > high || lines.some(wide)) continue
    // A few words stand in the middle; more read better from one side, its script's own.
    const middle = lines.length < 6
    const rtl = /^[^\p{L}]*[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(text)
    on.direction = rtl ? 'rtl' : 'ltr'
    on.textAlign = middle ? 'center' : 'start'
    on.textBaseline = 'middle'
    const x = middle ? WIDE / 2 : rtl ? WIDE - PAD : PAD
    const top = (c.height - lines.length * step) / 2
    for (const [i, line] of lines.entries()) on.fillText(line, x, top + (i + 0.5) * step)
    return true
  }
  return false
}

/** A dialog that draws a picture: its shape, its background, and what `children` ask for. */
function Drawing({
  title,
  shapes = SHAPES,
  start = 4 / 5,
  draw,
  words,
  name,
  button,
  ready,
  onDone,
  onClose,
  children,
  save,
}: {
  title: string
  shapes?: typeof SHAPES
  start?: number
  /** False when it does not fit. */
  draw: (c: HTMLCanvasElement, look: Look, shape: number) => boolean
  /** All it says, also its alt text: drawn again when they change. */
  words: string
  name: string
  button: string
  ready: boolean
  /** The picture is in the library. */
  onDone: (made: Uploaded) => void
  onClose: () => void
  children: (fits: boolean) => React.ReactNode
  /** The picture can also be kept on this device. */
  save?: boolean
}) {
  const { canDraft } = useApp()
  const canvas = React.useRef<HTMLCanvasElement>(null)
  const [look, setLook] = React.useState<Look>('paper')
  const [shape, setShape] = React.useState(start)
  const [fits, setFits] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  // Closed while it uploads: it stops, and changes nothing.
  const stop = React.useRef(new AbortController())
  React.useEffect(() => () => stop.current.abort(), [])
  const latest = React.useEffectEvent(draw)
  React.useEffect(() => {
    let old = false
    const paint = () => !old && canvas.current && setFits(latest(canvas.current, look, shape))
    paint()
    // Again with its letters, once the browser has them.
    void document.fonts.load('600 40px "Inter Variable"', words).then(paint, () => {})
    return () => {
      old = true
    }
  }, [words, look, shape])

  const file = async () => {
    // Instagram takes only a JPEG.
    const pic = await fileOf(canvas.current!, 'image/jpeg', 0.95)
    if (!pic) throw new Error('This picture cannot be made here. Try on another device.')
    return new File([pic], `${name}.jpg`)
  }
  async function add() {
    setBusy(true)
    const { signal } = (stop.current = new AbortController())
    const send = async () => sendWhole(await file(), signal, () => {}, { alt: cut(words, MAX_ALT) })
    const made = send().catch((e) => {
      if (!signal.aborted) throw e
    })
    const ok = await act(made, (made) => {
      if (!made || signal.aborted) return
      onDone(made)
      return 'Picture added'
    })
    setBusy(false)
    if (ok && !signal.aborted) onClose()
  }
  const off = busy || !fits || !ready

  return (
    <Modal onClose={onClose} className="cm-dialog gd">
      <div className="gd-head">
        <div className="grow">
          <DialogTitle>{title}</DialogTitle>
        </div>
        <button type="button" className="ghost icon" aria-label="Close" onClick={onClose}>
          <Icon n="x" />
        </button>
      </div>
      <div className="gd-body">
        <Seg value={shape} options={shapes} onChange={setShape} label="Shape" />
        <div className="crop">
          <canvas
            ref={canvas}
            role="img"
            aria-label="The picture"
            style={{ '--shape': shape } as React.CSSProperties}
          />
        </div>
        <div className="swatches" role="group" aria-label="Background">
          {(Object.keys(LOOKS) as Look[]).map((l) => (
            <button
              key={l}
              type="button"
              title={LOOKS[l].name}
              aria-label={LOOKS[l].name}
              aria-pressed={look === l}
              style={{ background: LOOKS[l].css }}
              onClick={() => setLook(l)}
            />
          ))}
        </div>
        {children(fits)}
        <div className="fail-acts">
          {canDraft && (
            <button type="button" className="btn primary" disabled={off} onClick={() => void add()}>
              {busy ? 'Adding…' : button}
            </button>
          )}
          {save && (
            <button
              type="button"
              className="btn"
              disabled={off}
              onClick={() =>
                void file()
                  .then((f) => saveFile(f.name, f))
                  .catch(toastError)
              }
            >
              Save the picture
            </button>
          )}
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </Modal>
  )
}

/** Makes a picture of a post's words, for where a post cannot go without one. */
export function TextPicture({
  text,
  story,
  onDone,
  onClose,
}: {
  text: string
  story: boolean
  onDone: (made: Uploaded) => void
  onClose: () => void
}) {
  // Nobody can press a link in a picture, and hashtags at the end work only beside it.
  const [words, setWords] = React.useState(() =>
    withoutMarkdown(text)
      .replace(/https?:\S+/g, '')
      .replace(/(?:\s*#[\p{L}\p{M}\p{N}_]+)+\s*$/u, '')
      .trim(),
  )
  return (
    <Drawing
      title="Picture of the text"
      // Instagram takes the tallest one only as a story.
      shapes={SHAPES.filter(([x]) => story || x > 0.6)}
      start={story ? 9 / 16 : undefined}
      draw={(c, look, shape) => drawText(c, words, look, shape)}
      words={words}
      name={cut(words.replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim(), 40).trim() || 'Text'}
      button="Add the picture"
      ready={!!words.trim()}
      onDone={onDone}
      onClose={onClose}
    >
      {(fits) => (
        <label className="field">
          <span className="flabel">Text on the picture</span>
          <textarea className="input" value={words} onChange={(e) => setWords(e.target.value)} />
          {!fits && (
            <span className="err small">Too long for a picture. Leave some of it out.</span>
          )}
        </label>
      )}
    </Drawing>
  )
}

type Numbers = {
  title: string
  who: string
  rows: { label: string; value: string }[]
  bars: number[]
  /** What the bars show. */
  by: string
}
/** Draws the numbers in two columns, and the days below them where there is room. */
function drawNumbers(c: HTMLCanvasElement, x: Numbers, look: Look, shape: number) {
  const { on, room } = begin(c, look, shape)
  const wide = WIDE - 2 * PAD
  const light = 0.72
  on.textBaseline = 'top'
  const line = (text: string, size: number, left: number, top: number, most: number) => {
    // As large as fits in its place.
    do on.font = letters(size)
    while (on.measureText(text).width > most && (size -= 2) > 20)
    on.fillText(text, left, top, most)
  }
  let size = 88
  let title: string[]
  do {
    on.font = letters(size)
    title = linesOf(on, x.title, wide)
  } while (
    (title.length > 2 || title.some((l) => on.measureText(l).width > wide)) &&
    (size -= 4) > 40
  )
  if (title.length > 2) return false
  let top = room
  for (const l of title) {
    on.fillText(l, PAD, top)
    top += size * 1.2
  }
  on.globalAlpha = light
  if (x.who) line(x.who, 38, PAD, top + 8, wide)
  top += x.who ? 110 : 60
  const lines = Math.ceil(x.rows.length / 2)
  const end = c.height - room
  // The days get a quarter of the height, if the numbers leave it.
  const chart = x.bars.filter(Boolean).length > 2 && end - top - lines * 170 > 170
  const foot = chart ? Math.min(end - top - lines * 170, 420) : 0
  const step = Math.min((end - top - foot) / lines, 260)
  const big = Math.min(120, step - 80)
  for (const [i, r] of x.rows.entries()) {
    const left = PAD + (i % 2) * (wide / 2 + 20)
    const y = top + Math.floor(i / 2) * step
    const most = x.rows.length === 1 ? wide : wide / 2 - 20
    on.globalAlpha = 1
    line(r.value, big, left, y, most)
    on.globalAlpha = light
    line(r.label, 36, left, y + big + 10, most)
  }
  if (chart) {
    const high = foot - 110
    const each = wide / x.bars.length
    const most = Math.max(...x.bars)
    line(x.by, 30, PAD, end - 32, wide)
    on.globalAlpha = 1
    if (look === 'paper') on.fillStyle = '#c2410c'
    for (const [i, n] of x.bars.entries()) {
      const h = Math.max(n ? 4 : 0, (n / most) * high)
      on.fillRect(PAD + i * each, end - 56 - h, Math.max(1, each - Math.min(16, each / 4)), h)
    }
  }
  on.globalAlpha = 1
  return true
}

/** Makes a picture of the numbers in Analytics, to post or to send. */
export function NumbersPicture({
  numbers,
  onDone,
  onClose,
}: {
  numbers: Numbers
  onDone: (made: Uploaded) => void
  onClose: () => void
}) {
  const [title, setTitle] = React.useState(numbers.title)
  const [who, setWho] = React.useState(numbers.who)
  const [left, setLeft] = React.useState<string[]>([])
  const rows = numbers.rows.filter((r) => !left.includes(r.label))
  const said = [title.trim(), who.trim()].filter(Boolean).join(', ')
  return (
    <Drawing
      title="Picture of these numbers"
      draw={(c, look, shape) => drawNumbers(c, { ...numbers, title, who, rows }, look, shape)}
      words={`${said}: ${rows.map((r) => `${r.label} ${r.value}`).join(', ')}`}
      name={title.replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim() || 'Numbers'}
      button="Post it"
      ready={rows.length > 0}
      save
      onDone={onDone}
      onClose={onClose}
    >
      {(fits) => (
        <>
          <label className="field">
            <span className="flabel">Title</span>
            <input
              className="input"
              value={title}
              maxLength={80}
              onChange={(e) => setTitle(e.target.value)}
            />
            {!fits && <span className="err small">Too long for a picture.</span>}
          </label>
          <label className="field">
            <span className="flabel">Whose numbers</span>
            <input
              className="input"
              value={who}
              maxLength={80}
              onChange={(e) => setWho(e.target.value)}
            />
          </label>
          <div className="an-chs" role="group" aria-label="Numbers on it">
            {numbers.rows.map(({ label }) => (
              <button
                key={label}
                type="button"
                className={left.includes(label) ? 'anch' : 'anch anch-on'}
                aria-pressed={!left.includes(label)}
                onClick={() =>
                  setLeft(left.includes(label) ? left.filter((l) => l !== label) : [...left, label])
                }
              >
                {label}
              </button>
            ))}
          </div>
        </>
      )}
    </Drawing>
  )
}
