import { DialogTitle } from '@ui-sdk/react/dialog'
import * as React from 'react'

import { BACKGROUNDS } from '../../app/backgrounds'
import { withoutMarkdown } from '../../app/markdown'
import { cut } from '../../app/platforms/count'
import { fileOf } from '../canvas'
import { MAX_ALT } from '../lib'
import { act, Icon, Modal, Seg } from '../ui'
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

/** Draws the text as large as fits. False when it has no room even in the smallest letters. */
function draw(c: HTMLCanvasElement, text: string, look: Look, shape: number) {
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
  const high = c.height - 2 * (shape < 0.6 ? 270 : PAD)
  // Far too long: not worth measuring.
  if (text.length > 3000) return false
  for (let size = 110; size >= SMALLEST; size -= 4) {
    on.font = `600 ${size}px "Inter Variable", system-ui, sans-serif`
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
  const canvas = React.useRef<HTMLCanvasElement>(null)
  // Nobody can press a link in a picture, and hashtags at the end work only beside it.
  const [words, setWords] = React.useState(() =>
    withoutMarkdown(text)
      .replace(/https?:\S+/g, '')
      .replace(/(?:\s*#[\p{L}\p{M}\p{N}_]+)+\s*$/u, '')
      .trim(),
  )
  const [look, setLook] = React.useState<Look>('paper')
  const [shape, setShape] = React.useState(story ? 9 / 16 : 4 / 5)
  const [fits, setFits] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  // Closed while it uploads: it stops, and changes nothing.
  const stop = React.useRef(new AbortController())
  React.useEffect(() => () => stop.current.abort(), [])
  React.useEffect(() => {
    let old = false
    const paint = () => !old && canvas.current && setFits(draw(canvas.current, words, look, shape))
    paint()
    // Again with its letters, once the browser has them.
    void document.fonts.load('600 40px "Inter Variable"', words).then(paint, () => {})
    return () => {
      old = true
    }
  }, [words, look, shape])

  async function save() {
    setBusy(true)
    const { signal } = (stop.current = new AbortController())
    const send = async () => {
      // Instagram takes only a JPEG.
      const pic = await fileOf(canvas.current!, 'image/jpeg', 0.95)
      if (!pic) throw new Error('This picture cannot be made here. Try on another device.')
      const name = cut(words.replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim(), 40).trim() || 'Text'
      const alt = cut(words, MAX_ALT)
      return sendWhole(new File([pic], `${name}.jpg`), signal, () => {}, { alt })
    }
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

  return (
    <Modal onClose={onClose} className="cm-dialog gd">
      <div className="gd-head">
        <div className="grow">
          <DialogTitle>Picture of the text</DialogTitle>
        </div>
        <button type="button" className="ghost icon" aria-label="Close" onClick={onClose}>
          <Icon n="x" />
        </button>
      </div>
      <div className="gd-body">
        <Seg
          value={shape}
          // Instagram takes the tallest one only as a story.
          options={SHAPES.filter(([x]) => story || x > 0.6)}
          onChange={setShape}
          label="Shape"
        />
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
        <label className="field">
          <span className="flabel">Text on the picture</span>
          <textarea
            className="input own-note"
            value={words}
            onChange={(e) => setWords(e.target.value)}
          />
          {!fits && (
            <span className="err small">Too long for a picture. Leave some of it out.</span>
          )}
        </label>
        <div className="fail-acts">
          <button
            type="button"
            className="btn primary"
            disabled={busy || !fits || !words.trim()}
            onClick={() => void save()}
          >
            {busy ? 'Adding…' : 'Add the picture'}
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </Modal>
  )
}
