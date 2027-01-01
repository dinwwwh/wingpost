// The Markdown of an article that comes as HTML, such as in a blog's feed.
import { gfm } from '@joplin/turndown-plugin-gfm'
import Turndown from 'turndown'

import { decode } from './platforms/types'

const LISTS = new Set(['UL', 'OL'])

/** Runs `f` on all but the blocks of code. */
function aroundCode(text: string, f: (words: string) => string) {
  let at = 0
  let out = ''
  for (const m of text.matchAll(/^ *(`{3,}).*\n[^]*?^ *\1$/gm)) {
    out += f(text.slice(at, m.index)) + m[0]
    at = m.index + m[0].length
  }
  return out + f(text.slice(at))
}

/** What no cell of a table can hold in Markdown. */
const LARGE = /^(TABLE|UL|OL|PRE|BLOCKQUOTE|HR|H[1-6])$/
/** How many cells are in it, or NaN with something large in one. */
const cellsIn = (el: Element): number =>
  Array.from(el.children).reduce(
    (n, c) => (LARGE.test(c.nodeName) ? NaN : n + +/^T[DH]$/.test(c.nodeName) + cellsIn(c)),
    0,
  )
const known = new WeakMap<Element, boolean>()
/** In a table that only lays out a page, or that Markdown cannot show as one. */
function loose(el: HTMLElement) {
  const table = el.closest('table')
  if (!table) return true
  if (!known.has(table)) known.set(table, !(cellsIn(table) > 1))
  return known.get(table)!
}

const reader = new Turndown({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
  hr: '---',
})
  .use(gfm)
  .remove(['script', 'style', 'title', 'noscript'])
  // As a person types a list: without the lines and spaces that it needs nowhere.
  .addRule('item', {
    filter: 'li',
    replacement(words, li) {
      const list = li.parentNode as HTMLElement
      const n = Array.from(list.children).indexOf(li)
      const mark = list.nodeName === 'OL' ? `${+(list.getAttribute('start') ?? 1) + n}. ` : '- '
      const lines = aroundCode(words.trim(), (x) => x.replace(/\n{2,}/g, '\n'))
      return `${mark}${lines.replaceAll('\n', `\n${' '.repeat(mark.length)}`)}\n`
    },
  })
  .addRule('list', {
    filter: (el) => LISTS.has(el.nodeName),
    replacement: (items, el) =>
      el.parentNode?.nodeName === 'LI' ? `\n${items.trimEnd()}\n` : `\n\n${items.trim()}\n\n`,
  })
  // Code with its colours has no <code> in it.
  .addRule('code', {
    filter: (el) => el.nodeName === 'PRE' && el.firstElementChild?.nodeName !== 'CODE',
    replacement(_, el) {
      const code = el.textContent.trimEnd()
      const fence = '`'.repeat(Math.max(2, ...(code.match(/`+/g) ?? []).map((x) => x.length)) + 1)
      return `\n\n${fence}\n${code}\n${fence}\n\n`
    },
  })
  // Its cells one after the other. Of code with a column of line numbers, only the code.
  .addRule('loose', {
    filter: (el) => /^(TABLE|TR|T[DH])$/i.test(el.nodeName) && loose(el),
    replacement: (words) =>
      /^\s*(`{3,})\n[\d\s]+\1\s*$/.test(words) ? '' : `\n\n${words.trim()}\n\n`,
  })
  // An address that leads to itself needs no marks.
  .addRule('bare', {
    filter: (el) => el.nodeName === 'A' && el.textContent === el.getAttribute('href'),
    replacement: (_, el) => el.textContent,
  })
  // A link with no words, such as the button of a network, leads nobody anywhere.
  .addRule('wordless', {
    filter: (el) =>
      el.nodeName === 'A' && !el.textContent.trim() && !el.querySelector('img, iframe'),
    replacement: () => '',
  })
  // A player is the link of its video, alone on its line.
  .addRule('player', {
    filter: 'iframe',
    replacement(_, el) {
      const src = el.getAttribute('src') ?? ''
      const [, tube] = /youtube(?:-nocookie)?\.com\/embed\/([\w-]{11})/.exec(src) ?? []
      const [, vimeo] = /player\.vimeo\.com\/video\/(\d+)/.exec(src) ?? []
      const url = tube
        ? `https://www.youtube.com/watch?v=${tube}`
        : vimeo && `https://vimeo.com/${vimeo}`
      return url ? `\n\n${url}\n\n` : ''
    },
  })

/**
 * `page`: where the article is, for the links and pictures that name no website. `spaces`: two at the
 * end of a line keep the next one apart, as most readers of Markdown want.
 */
export function fromHtml(html: string, page: string, spaces = false): string {
  const full = (name: string) => ({
    element(el: HTMLRewriterTypes.Element) {
      const to = el.getAttribute(name)
      if (to && !URL.canParse(to) && URL.canParse(to, page))
        el.setAttribute(name, new URL(to, page).href)
    },
  })
  const whole = new HTMLRewriter()
    .on('a[href]', full('href'))
    .on('img[src]', full('src'))
    // One a pixel wide only counts who reads it.
    .on('img', {
      element(el) {
        if (
          [el.getAttribute('width'), el.getAttribute('height')].some((x) => /^[01]$/.test(x ?? ''))
        )
          el.remove()
      },
    })
    // Substack has a post from X only in an attribute: its link, alone on its line.
    .on('div.twitter-embed[data-attrs]', {
      element(el) {
        const [, to] =
          /"url":"(https:[^"\\\s<>]+)"/.exec(decode(el.getAttribute('data-attrs')!)) ?? []
        if (to) el.replace(`<p>${Bun.escapeHTML(to)}</p>`, { html: true })
      },
    })
    .on('pre br', { element: (el) => void el.replace('\n') })
    .transform(html)
  const text = aroundCode(reader.turndown(whole), (words) =>
    words
      .replace(/ {2}\n/g, spaces ? '$&' : '\n')
      // A line of a table is one line.
      .replace(/^\|.*<br>.*$/gm, (row) => row.replace(/ *<br> */g, ' '))
      .replace(/\n{3,}/g, '\n\n'),
  ).trim()
  // A line with nothing under it, as where the footer of Medium stood.
  const lines = text.split('\n')
  while (/^(---)?$/.test(lines.at(-1) ?? 'none')) lines.pop()
  return lines.join('\n')
}
