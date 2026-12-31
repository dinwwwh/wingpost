import { LETTER } from '../markdown'
import { LINK_RE } from './count'

/** As text in HTML. A [ would start a shortcode on WordPress, such as [gallery]. */
export const escape = (text: string) => Bun.escapeHTML(text).replaceAll('[', '&#91;')

/** How a place writes the parts of an article. The words that come in are HTML already. */
export type Style = {
  paragraph(words: string): string
  heading(words: string, level: number): string
  quote(paragraphs: string): string
  code(words: string, language?: string): string
  list(items: string, ordered: boolean, start: number): string
  item(words: string): string
  table(rows: string): string
  rule: string
  image(img: string): string
  button(words: string, to: string): string
  /** A link that stands alone: the place shows the video, song or post it leads to. */
  embed(url: string): string
}

/** Where a link leads to something that can be shown in its place. */
const EMBEDS =
  /^https:\/\/(?:(?:www|m)\.)?(?:youtube\.com\/(?:watch|shorts|live|playlist)|youtu\.be\/|vimeo\.com\/|soundcloud\.com\/|tiktok\.com\/@|bsky\.app\/profile\/\S+\/post\/|open\.spotify\.com\/)\S+$/

/** What the Markdown reader would get wrong, and where to leave it alone: code and links' addresses. */
const TYPED = new RegExp(
  [
    '```[^]*?(?:```|$)|(`+)[^\\n]*?\\1|\\]\\(\\S{0,2000}?\\)|\\\\[^]',
    // Words between stars, also where no space is around them, as in Chinese.
    `(?<![${LETTER}])(\\*{1,3})(?=[^\\s*|])([^*\\n|]*[^\\s*|])\\2(?!\\*)`,
    // Stars that stand for letters (f**k) or a sum (2*3*4), and a row of tildes, which starts code.
    `(?<=[${LETTER}])(?<!\\*)\\*+(?!\\*)(?=[${LETTER}])|~{3,}`,
    // A link as typed.
    LINK_RE.source,
  ].join('|'),
  LINK_RE.flags,
)
const plainly = (words: string) => words.replace(/[\\`*_[\]~<>&]/g, '\\$&')
function marked(text: string): string {
  return text.replace(TYPED, (m, _, stars?: string, words?: string) => {
    if (stars) {
      const inside = marked(words!)
      // Other marks in them may end elsewhere: the reader sorts them out.
      if (/[[\]_~`]/.test(words!)) return stars + inside + stars
      return `${stars.length > 1 ? S : ''}${stars.length !== 2 ? E : ''}${inside}${stars.length !== 2 ? E_ : ''}${stars.length > 1 ? S_ : ''}`
    }
    if (/^[~*]/.test(m)) return plainly(m)
    if (!/^https?:/i.test(m)) return m
    // **https://…** ends before its stars.
    const [, link, marks] = /^(.*?)([*_~]*)$/s.exec(m)!
    return `[${plainly(link)}](<${link}>)${marks}`
  })
}

/** A new line of the HTML, while a "\n" is one of the words. And where a paragraph starts and ends. */
const [NL, P, P_] = ['\uFDD0', '\uFDD1', '\uFDD2']
/** Where words that are bold or italic start and end. */
const [S, S_, E, E_] = ['\uFDD3', '\uFDD4', '\uFDD5', '\uFDD6']
const TAGS: Record<string, string> = {
  [S]: '<strong>',
  [S_]: '</strong>',
  [E]: '<em>',
  [E_]: '</em>',
}

/** The words of a post, which can be Markdown, as an article. */
export function article(text: string, style: Style): string {
  const inline = (words: string) => words.trim().replace(/\n/g, '<br>')
  const block = (html: string) => html.replaceAll('\n', NL) + NL
  const tag = (name: string) => (words: string) => `<${name}>${words}</${name}>`
  const paragraph = (words: string) => {
    if (/^<img [^>]*>$/.test(words)) return style.image(words)
    const [, to, said] = /^<a href="([^"]*)">((?:(?!<a ).)*)<\/a>$/.exec(words) ?? []
    const url = to === said && links.get(to)
    if (url && EMBEDS.test(url)) return style.embed(url)
    const button = said?.match(/^&#91;(.+)\]$/)?.[1]
    return button ? style.button(button, to) : style.paragraph(words)
  }
  const links = new Map<string, string>() // by how they stand in HTML
  const cell =
    (name: string) =>
    (words: string, { align }: { align?: string } = {}) =>
      `<${name}${align ? ` style="text-align:${align}"` : ''}>${inline(words)}</${name}>`
  const typed = marked(
    text
      .replace(/[\uFDD0-\uFDD6]/g, '')
      // Quotes and lists within each other a thousand times take the reader seconds.
      .replace(/^((?:[ \t]*(?:>|[-*+]|\d+[.)])(?=[ \t>])){8})[ \t>*+\-\d.)]*/gm, '$1 ')
      // As some apps write a list.
      .replace(/^( *)• +/gm, '$1- '),
  )
  const parts = {
    text: escape,
    strong: tag('strong'),
    emphasis: tag('em'),
    strikethrough: tag('s'),
    codespan: tag('code'),
    link(words: string, { href }: { href: string }) {
      if (!/^(https?:|mailto:|tel:)/i.test(href)) return words
      const to = escape(href)
      links.set(to, href)
      return `<a href="${to}">${words}</a>`
    },
    image: (alt: string, { src }: { src: string }) =>
      /^https?:/i.test(src)
        ? `<img src="${escape(src)}" alt="${alt.replace(/<[^>]*>|[\uFDD3-\uFDD6]/g, '').replaceAll('\n', ' ')}"/>`
        : alt,
    paragraph: (words: string) => P + inline(words) + P_ + NL,
    // The title of the page is the only one of the first level.
    heading: (words: string, { level }: { level: number }) =>
      block(style.heading(inline(words), Math.max(level, 2))),
    blockquote: (words: string) => block(style.quote(words.trim())),
    code: (words: string, about?: { language?: string }) =>
      block(style.code(words.trimEnd(), about?.language)),
    list: (items: string, { ordered, start = 1 }: { ordered: boolean; start?: number }) =>
      NL + block(style.list(items.trim(), ordered, start)),
    // Its paragraphs become lines, as only words and lists go in an item.
    listItem(words: string, { checked }: { checked?: boolean }) {
      const box = checked === undefined ? '' : checked ? '☑ ' : '☐ '
      const all = words
        .replace(/\uFDD2\uFDD0*\uFDD1/g, '<br><br>')
        .replace(/\uFDD1|\uFDD2\uFDD0*/g, '')
      return block(style.item(box + inline(all)))
    },
    hr: () => block(style.rule),
    table: (rows: string) => block(style.table(rows)),
    thead: tag('thead'),
    tbody: tag('tbody'),
    tr: tag('tr'),
    th: cell('th'),
    td: cell('td'),
  }
  return Bun.markdown
    .render(typed, parts, {
      hardSoftBreaks: true,
      noHtmlBlocks: true,
      noHtmlSpans: true,
      noIndentedCodeBlocks: true,
    })
    .replace(/\uFDD1([^\uFDD2]*)\uFDD2/g, (_, words: string) => paragraph(words))
    .replace(/[\uFDD3-\uFDD6]/g, (x) => TAGS[x])
    .replaceAll(NL, '\n')
    .trim()
}
