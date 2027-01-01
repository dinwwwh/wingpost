import { DialogTitle } from '@ui-sdk/react/dialog'
import * as React from 'react'

import { BACKGROUNDS } from '../../app/backgrounds'
import { withoutMarkdown } from '../../app/markdown'
import { cut } from '../../app/platforms/count'
import { fileOf } from '../canvas'
import { useApp } from '../ctx'
import { BASE, MAX_ALT } from '../lib'
import { saveFile } from '../sheet'
import { act, Icon, Modal, Pages, Seg, toastError } from '../ui'
import { sendWhole, type Uploaded } from '../uploads'

// The tallest that Meta's own guide allows. (It takes a photo of 3:4 too, but does not say so.)
const SHAPES: [number, string][] = [
  [4 / 5, 'Tall 4:5'],
  [1, 'Square'],
  [9 / 16, 'Story 9:16'],
]
const PAPER = '#f6f1e7'
const LOOKS = [{ name: 'Paper', css: PAPER }, ...Object.values(BACKGROUNDS)]
/** A colour of their own, once picked: each picture starts with it. */
const OWN = `${BASE}picture-colour`
function ownColour() {
  try {
    return localStorage.getItem(OWN)
  } catch {
    return null
  }
}

/** Dark letters on a light colour, white ones on all others. */
function inkOn(colours: string[]) {
  if (colours.length > 1) return '#ffffff'
  const [r, g, b] = [1, 3, 5].map((i) => (parseInt(colours[0].slice(i, i + 2), 16) / 255) ** 2.2)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.3 ? '#1c1917' : '#ffffff'
}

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
function begin(c: HTMLCanvasElement, look: string, shape: number) {
  const on = c.getContext('2d')!
  c.width = WIDE
  c.height = Math.round(WIDE / shape)
  const colours = look.match(/#\w{6}/g)!
  const back = on.createLinearGradient(0, 0, c.width, c.height)
  for (const [i, x] of colours.entries()) back.addColorStop(i / Math.max(1, colours.length - 1), x)
  on.fillStyle = back
  on.fillRect(0, 0, c.width, c.height)
  on.fillStyle = inkOn(colours)
  // On a story, Instagram has its own buttons at the top and the bottom.
  return { on, room: shape < 0.6 ? 270 : PAD }
}
const letters = (size: number) => `600 ${size}px "Inter Variable", system-ui, sans-serif`

/**
 * Draws one of the texts as large as fits. The pictures after the first all have letters of one size.
 * False when one of them has no room even in the smallest letters.
 */
function drawText(
  c: HTMLCanvasElement,
  texts: string[],
  page: number,
  look: string,
  shape: number,
): boolean {
  const { on, room } = begin(c, look, shape)
  const high = c.height - 2 * room
  const wide = WIDE - 2 * PAD
  const wrap = (text: string, size: number) => {
    on.font = letters(size)
    return linesOf(on, text, wide)
  }
  const sizes = texts.map((text) => {
    // Far too long: not worth measuring.
    if (text.length > 3000) return 0
    for (let size = 110; size >= SMALLEST; size -= 4) {
      const lines = wrap(text, size)
      if (lines.length * size * 1.3 <= high && lines.every((l) => on.measureText(l).width <= wide))
        return size
    }
    return 0
  })
  if (sizes.includes(0)) return false
  const alike = page ? texts.slice(1) : texts.slice(0, 1)
  const size = page ? Math.min(...sizes.slice(1)) : sizes[0]
  // A few words stand in the middle; more read better from one side, its script's own.
  const middle = alike.every((text) => wrap(text, size).length < 6)
  const text = texts[page]
  const lines = wrap(text, size)
  const step = size * 1.3
  const rtl = /^[^\p{L}]*[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(text)
  on.direction = rtl ? 'rtl' : 'ltr'
  on.textAlign = middle ? 'center' : 'start'
  on.textBaseline = 'middle'
  const x = middle ? WIDE / 2 : rtl ? WIDE - PAD : PAD
  const top = (c.height - lines.length * step) / 2
  for (const [i, line] of lines.entries()) on.fillText(line, x, top + (i + 0.5) * step)
  return true
}

/** A dialog that draws pictures: their shape, their background, and what `children` ask for. */
function Drawing({
  title,
  shapes = SHAPES,
  start = 4 / 5,
  draw,
  pages,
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
  draw: (c: HTMLCanvasElement, look: string, shape: number, page: number) => boolean
  /** All that each picture says, also its alt text: drawn again when they change. */
  pages: string[]
  /** Else each is named after its first words. */
  name?: string
  button: string
  ready: boolean
  /** The pictures are in the library. */
  onDone: (made: Uploaded[]) => void
  onClose: () => void
  children: (fits: boolean) => React.ReactNode
  /** The picture can also be kept on this device. */
  save?: boolean
}) {
  const { canDraft } = useApp()
  const canvas = React.useRef<HTMLCanvasElement>(null)
  const [own, setOwn] = React.useState(ownColour)
  const [look, setLook] = React.useState(own ?? PAPER)
  const [shape, setShape] = React.useState(start)
  const [fits, setFits] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const [turned, turnTo] = React.useState(0)
  // Some of the words may be gone again.
  const page = Math.min(turned, pages.length - 1)
  const words = pages.join('\n\n')
  // Closed while it uploads: it stops, and changes nothing.
  const stop = React.useRef(new AbortController())
  React.useEffect(() => () => stop.current.abort(), [])
  const latest = React.useEffectEvent(draw)
  React.useEffect(() => {
    let old = false
    const paint = () => !old && canvas.current && setFits(latest(canvas.current, look, shape, page))
    paint()
    // Again with its letters, once the browser has them.
    void document.fonts.load('600 40px "Inter Variable"', words).then(paint, () => {})
    return () => {
      old = true
    }
    // The same words can be on one picture or on several.
  }, [words, pages.length, look, shape, page])

  const file = async (page: number) => {
    const c = document.createElement('canvas')
    draw(c, look, shape, page)
    // Instagram takes only a JPEG.
    const pic = await fileOf(c, 'image/jpeg', 0.95)
    if (!pic) throw new Error('This picture cannot be made here. Try on another device.')
    const called = (name ?? pages[page]).replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()
    return new File([pic], `${cut(called, 40).trim() || 'Text'}.jpg`)
  }
  async function add() {
    setBusy(true)
    const { signal } = (stop.current = new AbortController())
    const send = async () => {
      const made: Uploaded[] = []
      for (const [i, words] of pages.entries())
        made.push(await sendWhole(await file(i), signal, () => {}, { alt: cut(words, MAX_ALT) }))
      return made
    }
    const made = send().catch((e) => {
      if (!signal.aborted) throw e
    })
    const ok = await act(made, (made) => {
      if (!made || signal.aborted) return
      onDone(made)
      return made.length > 1 ? `${made.length} pictures added` : 'Picture added'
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
        <Pages page={page} of={pages.length} onTurn={turnTo} />
        <div className="swatches" role="group" aria-label="Background">
          {LOOKS.map(({ name, css }) => (
            <button
              key={name}
              type="button"
              title={name}
              aria-label={name}
              aria-pressed={look === css}
              style={{ background: css }}
              onClick={() => setLook(css)}
            />
          ))}
          <label className={look === own ? 'sw-own sw-on' : 'sw-own'}>
            <input
              type="color"
              value={own ?? '#c2410c'}
              onClick={() => own && setLook(own)}
              onChange={({ target: { value } }) => {
                try {
                  localStorage.setItem(OWN, value)
                } catch {}
                setOwn(value)
                setLook(value)
              }}
            />
            Your own
          </label>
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
                void file(page)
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

/** Nobody can press a link in a picture, and hashtags at the end work only beside it. */
const wordsOf = (text: string) =>
  withoutMarkdown(text)
    .replace(/https?:\S+/g, '')
    .replace(/(?:\s*#[\p{L}\p{M}\p{N}_]+)+\s*$/u, '')
    .trim()

/** Makes a picture of a post's words, or one of each paragraph to swipe through. */
export function TextPicture({
  texts,
  most,
  story,
  film,
  onDone,
  onClose,
}: {
  /** The posts of a thread, or the one there is. */
  texts: string[]
  /** So many pictures have room. */
  most: number
  story: boolean
  /** A video is made of them next. */
  film?: boolean
  onDone: (made: Uploaded[]) => void
  onClose: () => void
}) {
  const [words, setWords] = React.useState(() => texts.map(wordsOf).filter(Boolean).join('\n\n'))
  const paragraphs = words
    .split(/\n\s*\n/)
    .map((x) => x.trim())
    .filter(Boolean)
  const can = !story && most > 1 && paragraphs.length > 1
  const [each, setEach] = React.useState(texts.length > 1)
  const pages = can && each ? paragraphs : [words]
  const over = pages.length > most
  return (
    <Drawing
      title="Picture of the text"
      // Instagram takes the tallest one only as a story.
      shapes={SHAPES.filter(([x]) => story || film || x > 0.6)}
      start={story || film ? 9 / 16 : undefined}
      draw={(c, look, shape, page) => drawText(c, pages, page, look, shape)}
      pages={pages}
      button={
        film
          ? 'Go on to the video'
          : pages.length > 1
            ? `Add ${pages.length} pictures`
            : 'Add the picture'
      }
      ready={!!words.trim() && !over}
      onDone={onDone}
      onClose={onClose}
    >
      {(fits) => (
        <>
          {can && (
            <Seg
              value={each ? 'each' : 'one'}
              options={[
                ['one', 'One picture'],
                ['each', 'One for each paragraph'],
              ]}
              onChange={(x) => setEach(x === 'each')}
              label="Pictures"
            />
          )}
          <label className="field">
            <span className="flabel">
              {pages.length > 1 ? 'Text on the pictures' : 'Text on the picture'}
            </span>
            <textarea className="input" value={words} onChange={(e) => setWords(e.target.value)} />
            {(over || !fits) && (
              <span className="err small">
                {over
                  ? `At most ${most} pictures fit in the post. Leave some paragraphs out, or join two.`
                  : pages.length > 1
                    ? 'A paragraph is too long for a picture. Put an empty line in it to make two.'
                    : 'Too long for a picture. Leave some of it out.'}
              </span>
            )}
          </label>
        </>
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
function drawNumbers(c: HTMLCanvasElement, x: Numbers, look: string, shape: number) {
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
    if (look === PAPER) on.fillStyle = '#c2410c'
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
  onDone: (made: Uploaded[]) => void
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
      pages={[`${said}: ${rows.map((r) => `${r.label} ${r.value}`).join(', ')}`]}
      name={title}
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
