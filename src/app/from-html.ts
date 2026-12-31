// The Markdown of an article that comes as HTML, such as in a blog's feed.
import { gfm } from '@joplin/turndown-plugin-gfm'
import Turndown from 'turndown'

const LISTS = new Set(['UL', 'OL'])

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
      const lines = words.trim().replace(/\n{2,}/g, '\n')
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
    replacement: (_, el) => `\n\n\`\`\`\n${el.textContent.trimEnd()}\n\`\`\`\n\n`,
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

/** `page`: where the article is, for the links and pictures that name no website. */
export function fromHtml(html: string, page: string): string {
  const whole = html.replace(
    /(<(?:a|img)\b[^<>]*?\s(?:href|src)=)(["'])(?!https?:|mailto:|tel:|data:)([^"'<>]+)\2/gi,
    (m, start: string, quote: string, to: string) =>
      URL.canParse(to, page) ? `${start}${quote}${new URL(to, page).href}${quote}` : m,
  )
  return (
    reader
      .turndown(whole)
      .replace(/ {2}\n/g, '\n')
      // A line of a table is one line.
      .replace(/^\|.*<br>.*$/gm, (row) => row.replace(/ *<br> */g, ' '))
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  )
}
