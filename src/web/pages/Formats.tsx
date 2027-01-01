import * as React from 'react'

import { Icon } from '../ui'

const CTRL = /Mac/.test(navigator.userAgent) ? '⌘' : 'Ctrl+'
const MARKS = { bold: '**', italic: '_' }

/** Puts marks around the words picked in a text, or takes them off again. */
function mark(box: HTMLTextAreaElement, how: keyof typeof MARKS | 'link' | 'quote' | 'button') {
  let { selectionStart: from, selectionEnd: to } = box
  const { value } = box
  // Marks count only right beside the words, and on one line.
  while (from < to && /\s/.test(value[from])) from++
  while (from < to && /\s/.test(value[to - 1])) to--
  const words = value.slice(from, to)
  // As if typed, so the browser's own undo takes it back.
  const put = (start: number, end: number, text: string, picked: [number, number]) => {
    box.focus()
    box.setSelectionRange(start, end)
    document.execCommand('insertText', false, text)
    box.setSelectionRange(start + picked[0], start + picked[1])
  }
  if (how === 'quote') {
    // Whole lines.
    const start = from && value.lastIndexOf('\n', from - 1) + 1
    const end = (value + '\n').indexOf('\n', Math.max(from, to))
    const lines = value.slice(start, end)
    const text = /^(> .*(\n|$))+$/.test(lines)
      ? lines.replace(/^> /gm, '')
      : lines.replace(/^/gm, '> ')
    return put(start, end, text, [text.length, text.length])
  }
  if (how === 'button') {
    // A line of its own, the last one.
    const line = `${/(^|\n)$/.test(value) ? '' : '\n'}[[Read more]](`
    const at = [line.length, line.length + 8] as [number, number]
    return put(value.length, value.length, `${line}https://)`, at)
  }
  if (how === 'link') {
    const link = /^https?:\/\/\S+$/.test(words) ? words : 'https://'
    const said = link === words ? '' : words
    // What is still missing is picked, to type it.
    const at = said ? said.length + 3 : 1
    return put(from, to, `[${said}](${link})`, said ? [at, at + link.length] : [at, at])
  }
  const m = MARKS[how]
  if (value.slice(from - m.length, from) === m && value.slice(to, to + m.length) === m)
    return put(from - m.length, to + m.length, words, [0, words.length])
  const marked = words.replace(/\S(?:.*\S)?/g, `${m}$&${m}`) || m + m
  const inside = /\n/.test(words) ? [0, marked.length] : [m.length, marked.length - m.length]
  put(from, to, marked, inside as [number, number])
}

/** Bold, italic, a link in words, a quote and a button, for where a post shows them. `into`: the text typed in. */
export function Formats({
  into,
  buttons,
}: {
  into: () => HTMLTextAreaElement | null
  /** One of the channels shows them. */
  buttons: boolean
}) {
  const press = (how: Parameters<typeof mark>[1]) => {
    const box = into()
    if (box) mark(box, how)
  }
  const keys = React.useEffectEvent((e: KeyboardEvent) => {
    const how = { b: 'bold', i: 'italic', k: 'link' }[e.key.toLowerCase()]
    if (!how || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.target !== into()) return
    e.preventDefault()
    press(how as Parameters<typeof mark>[1])
  })
  React.useEffect(() => {
    addEventListener('keydown', keys)
    return () => removeEventListener('keydown', keys)
  }, [])
  return (
    <span className="ed-formats" role="group" aria-label="Formatting">
      {(
        ['bold', 'italic', 'link', 'quote', ...(buttons ? (['button'] as const) : [])] as const
      ).map((how) => (
        <button
          key={how}
          type="button"
          className="ghost icon"
          aria-label={
            { bold: 'Bold', italic: 'Italic', link: 'Link', quote: 'Quote', button: 'Button' }[how]
          }
          title={
            {
              bold: `Bold (${CTRL}B)`,
              italic: `Italic (${CTRL}I)`,
              link: `Link (${CTRL}K)`,
              quote: 'Quote',
              button: 'A button with a link, under the post',
            }[how]
          }
          // The words stay picked.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => press(how)}
        >
          {how === 'bold' ? <b>B</b> : how === 'italic' ? <i>I</i> : <Icon n={how} />}
        </button>
      ))}
    </span>
  )
}
