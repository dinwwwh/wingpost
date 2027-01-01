import { fromHtml } from '../from-html'
import { LETTER } from '../markdown'
import { CODE, PLACE, placesIn } from '../photo-places'
import { articleWords, LINK_RE, wordsOn } from './count'
import type { PublishPart } from './types'

/** The title, words and tags of a post as an article: of photos alone, what the first one shows. */
export const articleOf = ({ text, media }: Pick<PublishPart, 'text' | 'media'>) =>
  articleWords(text || media[0].alt || media[0].name.replace(/\.\w+$/, ''))

/** As text in HTML. A [ would start a shortcode on WordPress, such as [gallery]. */
export const escape = (text: string) => Bun.escapeHTML(text).replaceAll('[', '&#91;')

/** The photos that an article shows between its words, by their number in the post. */
export type Photos = Map<number, { url: string; alt: string }>
/** The number of a photo goes along in its address, so a change of the words finds it again. */
const numbered = (url: string, n: number) =>
  url.includes('?') ? `${url}&photo=${n}` : `${url}#photo${n}`
const NUMBERED = /^(.+)(?:#photo|&photo=)(\d+)$/
/** A photo in Markdown. `n`: its number, where the words place it. */
export const asImage = ({ url, alt }: { url: string; alt: string }, n?: number) =>
  `![${alt.replace(/[[\]\n]+/g, ' ')}](${n ? numbered(url, n) : url})`
/** The photos between the words of an article that is out, in HTML or Markdown. */
export function photosIn(content: string): Photos {
  const all = [
    ...Array.from(content.matchAll(/<img [^>]*>/g), ([tag]) => [
      attribute(tag, 'src'),
      attribute(tag, 'alt'),
    ]),
    ...Array.from(
      content.matchAll(/!\[((?:\\.|[^\]\\\n])*)\]\(<?((?:\\.|[^\s<>()\\])+)/g),
      ([, alt, url]) => [url, alt].map((x) => x.replace(/\\(.)/g, '$1')),
    ),
  ]
  return new Map(
    all.flatMap(([src, alt]) => {
      const [, url, n] = NUMBERED.exec(src) ?? []
      return url ? [[+n, { url, alt }] as const] : []
    }),
  )
}

const SIGNS: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
/** HTML as the words it shows. A name that is not known stays as it is. */
export const read = (html: string) =>
  html.replace(/&(?:#x([\da-f]{1,5})|#(\d{1,6})|(\w+));/gi, (all, hex, ten, name) =>
    name ? (SIGNS[name] ?? all) : String.fromCodePoint(hex ? parseInt(hex, 16) : +ten),
  )
export const attribute = (tag: string, name: string) =>
  read(new RegExp(`${name}="([^"]*)"`).exec(tag)?.[1] ?? '')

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

/** After an address: what a mouse shows of it. */
const SAID = `(?:[ \\t]+(?:"[^"\\n]*"|'[^'\\n]*'))?[ \\t]*`
/** What the Markdown reader would get wrong, and where to leave it alone: code and whole links. */
const TYPED = new RegExp(
  [
    `${CODE}|(\`+)[^\\n]*?\\1|\\\\[^]`,
    // Words in brackets, which may have a picture or brackets in them, and an address.
    `!?\\[(?:!?\\[[^[\\]\\n]*\\](?:\\([^()\\n]*\\))?|[^[\\]\\n]){0,500}\\]\\([ \\t]*(?:<[^<>\\n]*>|(?:[^\\s()]|\\([^\\s()]*\\)){0,2000})${SAID}\\)`,
    // Where [words][1] lead: "[1]: https://…" on a line of its own.
    `(?<![^\\n]) {0,3}\\[([^[\\]\\n]{1,300})\\]:[ \\t]*(\\S+${SAID})(?![^\\n])`,
    // Words between stars, also where no space is around them, as in Chinese.
    `(?<![${LETTER}])(\\*{1,3})(?=[^\\s*|])([^*\\n|]*[^\\s*|])\\4(?!\\*)`,
    // Stars that stand for letters (f**k) or a sum (2*3*4), and a row of tildes, which starts code.
    `(?<=[${LETTER}])(?<!\\*)\\*+(?!\\*)(?=[${LETTER}])|~{3,}`,
    // A link as typed, also as <https://…>.
    `<https?://[^\\s<>]+>`,
    LINK_RE.source,
  ].join('|'),
  LINK_RE.flags,
)
const plainly = (words: string) => words.replace(/[\\`*_[\]~<>&]/g, '\\$&')
function marked(text: string): string {
  let named: string[] | undefined
  return text.replace(TYPED, (m, _, name?: string, to?: string, stars?: string, ...more) => {
    if (name) {
      named ??= text.match(/(?<=\[)[^[\]\n]+(?=\])/g)!
      // A line that nothing leads to is one of the words.
      return named.indexOf(name) < named.lastIndexOf(name) ? m : `\\[${name}]: ${marked(to!)}`
    }
    if (stars) {
      const words = more[0] as string
      const inside = marked(words)
      // Other marks in them may end elsewhere: the reader sorts them out.
      if (/[[\]_~`]/.test(words)) return stars + inside + stars
      return `${stars.length > 1 ? S : ''}${stars.length !== 2 ? E : ''}${inside}${stars.length !== 2 ? E_ : ''}${stars.length > 1 ? S_ : ''}`
    }
    if (/^[~*]/.test(m)) return plainly(m)
    if (/^<h/i.test(m)) return `[${plainly(m.slice(1, -1))}](${m})`
    if (!/^https?:/i.test(m)) return m
    // **https://…** ends before its stars, while a "_" that ends nothing is part of it.
    const [, link, marks] = /^(.*?)([*_~]*)$/s.exec(m)!
    const at = more[1] as number
    const before = text
      .slice(Math.max(0, at - 1000), at)
      .split('\n')
      .pop()!
    if (!marks || !before.includes(marks)) return `[${plainly(m)}](<${m}>)`
    return `[${plainly(link)}](<${link}>)${marks}`
  })
}

/** Where a quote or an item of a list starts. */
const STARTS = '[ \\t]*(?:>|[-*+]|\\d+[.)])(?=[ \\t>])'
const LINES = new RegExp(
  `${CODE}|^((?:${STARTS}){8}[ \\t]*\\d*)(?=[>*+.)-][ \\t>])|^( *)• +|${PLACE}`,
  'gim',
)

/** A photo of the post: its number comes after. */
const PHOTO = '\uFDD7'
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

/** The words of a post, which can be Markdown, as an article. `photos`: those its words place. */
export function article(text: string, style: Style, photos?: Photos): string {
  const inline = (words: string) => words.trim().replace(/\n/g, '<br>')
  const block = (html: string) => html.replaceAll('\n', NL) + NL
  const tag = (name: string) => (words: string) => `<${name}>${words}</${name}>`
  const paragraph = (words: string) => {
    if (/^<img [^>]*>$/.test(words)) return style.image(words)
    if (words[0] === PHOTO) {
      const n = +words.slice(1)
      const photo = photos?.get(n)
      return photo
        ? style.image(`<img src="${escape(numbered(photo.url, n))}" alt="${escape(photo.alt)}"/>`)
        : ''
    }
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
      .replace(/[\uFDD0-\uFDD7]/g, '')
      .replace(LINES, (m, deep?: string, item?: string, photo?: string) =>
        photo
          ? `\n${PHOTO}${photo}\n`
          : // Quotes and lists within each other a thousand times take the reader seconds.
            deep
            ? `${deep}\\`
            : item === undefined
              ? m
              : `${item}- `,
      ),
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
  return (
    Bun.markdown
      .render(typed, parts, {
        hardSoftBreaks: true,
        noHtmlBlocks: true,
        noHtmlSpans: true,
        noIndentedCodeBlocks: true,
      })
      .replace(/\uFDD1([^\uFDD2]*)\uFDD2/g, (_, words: string) => paragraph(words))
      .replace(/[\uFDD3-\uFDD6]/g, (x) => TAGS[x])
      // In code after all.
      .replace(/\uFDD7(\d+)/g, '&#91;photo $1]')
      .replaceAll(NL, '\n')
      .trim()
  )
}

/** Plain: what comes next makes Markdown of it again, or looks for pictures in it. */
export const PLAIN: Style = {
  paragraph: (words) => `<p>${words}</p>`,
  heading: (words, level) => `<h${level}>${words}</h${level}>`,
  quote: (paragraphs) => `<blockquote>${paragraphs}</blockquote>`,
  code: (words, language) =>
    `<pre><code class="language-${escape(language ?? '')}">${words}</code></pre>`,
  list: (items, ordered, start) =>
    ordered ? `<ol start="${start}">${items}</ol>` : `<ul>${items}</ul>`,
  item: (words) => `<li>${words}</li>`,
  table: (rows) => `<table>${rows}</table>`,
  rule: '<hr>',
  image: (img) => `<p>${img}</p>`,
  button: (words, url) => `<p><a href="${url}">${words}</a></p>`,
  // Alone on its line, and as it is: apps show what it leads to.
  embed: (url) => `<p><a href="${escape(url)}">${escape(url)}</a></p>`,
}
/** The words as Markdown that any reader of it understands, for places that take no HTML. */
export const asMarkdown = (text: string, photos?: Photos) =>
  fromHtml(article(text, PLAIN, photos), 'https://example.com/', true)

/**
 * Roughly how a website shows it, for the preview. Pictures from elsewhere are named: the app loads
 * none. The page puts the address of a photo of the post in place of "#photo2".
 */
const PREVIEW: Style = {
  paragraph: (words) => `<p>${words}</p>`,
  heading: (words, level) => `<p class="pv-h${Math.min(level, 4)}">${words}</p>`,
  quote: (paragraphs) => `<blockquote>${paragraphs}</blockquote>`,
  code: (words) => `<pre>${words}</pre>`,
  list: (items, ordered, start) =>
    ordered ? `<ol start="${start}">${items}</ol>` : `<ul>${items}</ul>`,
  item: (words) => `<li>${words}</li>`,
  table: (rows) => `<div class="pv-table"><table>${rows}</table></div>`,
  rule: '<hr/>',
  image: (img) => `<p>${img}</p>`,
  button: (words, to) => `<p><a class="btn primary sm" href="${to}">${words}</a></p>`,
  embed: (url) => `<p class="pv-player">▶ <a href="${escape(url)}">${escape(url)}</a></p>`,
}
export function preview(text: string, look?: string) {
  const { body } = wordsOn(look, text)
  const photos: Photos = new Map(Array.from(placesIn(body), (n) => [n, { url: '', alt: '' }]))
  return article(body, PREVIEW, photos)
    .replace(
      /<img src="(?!#photo)[^"]*" alt="([^"]*)"\/>/g,
      (_, alt: string) => `[Picture${alt && `: ${alt}`}]`,
    )
    .replaceAll(' href="', ' target="_blank" rel="noreferrer" href="')
    .replaceAll('<a target', '<a class="link" target')
}
