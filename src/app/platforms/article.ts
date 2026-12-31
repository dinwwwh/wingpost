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

/**
 * A link as typed, and what it must not be looked for in: code and links that are written as such.
 * And marks that are not meant as such: a row of tildes ("~~~ Sale ~~~") starts code, and 2*3*4
 * would lean.
 */
const TYPED = new RegExp(
  '```[^]*?(?:```|$)|(`+)[^\\n]*?\\1|\\]\\(\\S{0,2000}?\\)|\\\\[^]|~{3,}|(?<=[\\p{L}\\p{N}])\\*(?=[\\p{L}\\p{N}])|' +
    LINK_RE.source,
  LINK_RE.flags,
)
const plainly = (words: string) => words.replace(/[\\`*_[\]~<>&]/g, '\\$&')

/** A new line of the HTML, while a "\n" is one of the words. And where a paragraph starts and ends. */
const [NL, P, P_] = ['\uFDD0', '\uFDD1', '\uFDD2']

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
  const typed = text
    .replace(/[\uFDD0-\uFDD2]/g, '')
    // Quotes and lists within each other a thousand times take the reader seconds.
    .replace(/^((?:[ \t]*(?:>|[-*+]|\d+[.)])(?=[ \t>])){8})[ \t>*+\-\d.)]*/gm, '$1 ')
    // As some apps write a list.
    .replace(/^( *)• +/gm, '$1- ')
    .replace(TYPED, (m) => {
      if (/^[~*]/.test(m)) return plainly(m)
      if (!/^https?:/i.test(m)) return m
      // **https://…** ends before its stars.
      const [, link, marks] = /^(.*?)([*_~]*)$/s.exec(m)!
      return `[${plainly(link)}](<${link}>)${marks}`
    })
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
        ? `<img src="${escape(src)}" alt="${alt.replace(/<[^>]*>/g, '').replaceAll('\n', ' ')}"/>`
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
    .replaceAll(NL, '\n')
    .trim()
}
