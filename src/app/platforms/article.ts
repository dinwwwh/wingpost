import { styled } from '../markdown'
import { LINK_RE } from './count'

/** As text in HTML. A [ would start a shortcode on WordPress, such as [gallery]. */
export const escape = (text: string) => Bun.escapeHTML(text).replaceAll('[', '&#91;')

/** The words of one paragraph as HTML, their lines and marks kept. */
export function html(typed: string) {
  const { text, styles } = styled(typed)
  const links = text.matchAll(LINK_RE).map((m) => ({
    is: 'link' as const,
    at: m.index,
    length: m[0].length,
    to: m[0],
  }))
  const inside = (at: number) =>
    styles.some((s) => /link|code/.test(s.is) && s.at <= at && at < s.at + s.length)
  const all = [...styles, ...links.filter((l) => !inside(l.at))]
  const cuts = [0, text.length, ...all.flatMap((s) => [s.at, s.at + s.length])]
  const ends = [...new Set(cuts)].toSorted((a, b) => a - b)
  let out = ''
  for (const [i, from] of ends.slice(0, -1).entries()) {
    const on = all.filter((s) => s.at <= from && from < s.at + s.length)
    const is = (x: string) => on.some((s) => s.is === x)
    let words = escape(text.slice(from, ends[i + 1])).replace(/\n/g, '<br>')
    if (is('code')) words = `<code>${words}</code>`
    if (is('italic')) words = `<em>${words}</em>`
    if (is('bold')) words = `<strong>${words}</strong>`
    const to = on.find((s) => s.is === 'link')?.to
    out += to ? `<a href="${escape(to)}">${words}</a>` : words
  }
  return out
}

/** A part of an article. */
export type Piece =
  | { is: 'paragraph'; text: string }
  | { is: 'quote'; text: string }
  | { is: 'code'; code: string }
  | { is: 'heading'; level: number; text: string }
  | { is: 'list'; ordered: boolean; items: string[] }
  | { is: 'button'; text: string; to: string }
  /** A link that stands alone: the place shows the video, song or post it leads to. */
  | { is: 'embed'; url: string }

const list = (lines: string, ordered: boolean): Piece => ({
  is: 'list',
  ordered,
  items: lines.split('\n').map((x) => x.replace(/^(?:[-*•]|\d+[.)]) +/, '')),
})

/** The parts of a text that are more than a paragraph: how each starts, and what it is. */
const KINDS: [RegExp, (lines: string, m: RegExpExecArray) => Piece][] = [
  [/^```(?:[\w+-]*\n)?((?:(?!```)[^])+?)\n?```$/m, (_, [, code]) => ({ is: 'code', code })],
  [
    /^(#{1,6}) +(\S.*)$/m,
    // The title of the page is the only one of the first level.
    (_, [, marks, text]) => ({ is: 'heading', level: Math.max(marks.length, 2), text }),
  ],
  [/^> .*(?:\n>(?: .*)?)*$/m, (lines) => ({ is: 'quote', text: lines.replace(/^> ?/gm, '') })],
  [/^[-*•] +\S.*(?:\n[-*•] +\S.*)+$/m, (lines) => list(lines, false)],
  [/^1[.)] +\S.*(?:\n\d+[.)] +\S.*)+$/m, (lines) => list(lines, true)],
  [
    /^\[\[([^[\]\n]+)\]\]\((https?:\/\/[^\s()]+)\)$/m,
    (_, [, text, to]) => ({ is: 'button', text, to }),
  ],
  [
    /^https:\/\/(?:(?:www|m)\.)?(?:youtube\.com\/(?:watch|shorts|live|playlist)|youtu\.be\/|vimeo\.com\/|soundcloud\.com\/|tiktok\.com\/@|bsky\.app\/profile\/\S+\/post\/|open\.spotify\.com\/)\S+$/m,
    (url) => ({ is: 'embed', url }),
  ],
]

/** The words of a post as the parts of an article. */
export function pieces(text: string): Piece[] {
  const out: Piece[] = []
  const words = (part: string) =>
    out.push(
      ...part
        .split(/\n\s*\n/)
        .filter((p) => p.trim())
        .map((p) => ({ is: 'paragraph' as const, text: p.trim() })),
    )
  const all = KINDS.flatMap(([re, make]) =>
    text
      .matchAll(new RegExp(re, 'gm'))
      .map((m) => ({ m, make }))
      .toArray(),
  )
  let end = 0
  for (const { m, make } of all.toSorted((a, b) => a.m.index - b.m.index)) {
    if (m.index < end) continue // in the one before, such as a list in code
    words(text.slice(end, m.index))
    out.push(make(m[0], m))
    end = m.index + m[0].length
  }
  words(text.slice(end))
  return out
}
