import { article, type Style } from './article'
import { articleWords } from './count'

type Entity = { type: string; mutability: 'immutable' | 'mutable'; data: object }
type Range = { offset: number; length: number }
type Block = {
  type: string
  text: string
  inline_style_ranges?: (Range & { style: string })[]
  entity_ranges?: (Range & { key: number })[]
}

/** Simple HTML, which `blocksOf` reads. */
const STYLE: Style = {
  paragraph: (words) => `<p>${words}</p>`,
  heading: (words, level) => `<h${level}>${words}</h${level}>`,
  quote: (paragraphs) => `<blockquote>${paragraphs}</blockquote>`,
  code: (words, language = '') =>
    `<pre>\`\`\`${language.replace(/[^\w+#-].*/, '')}\n${words}\n\`\`\`</pre>`,
  list: (items, ordered) => (ordered ? `<ol>${items}</ol>` : `<ul>${items}</ul>`),
  item: (words) => `<li>${words}</li>`,
  table: (rows) => `<table>${rows}</table>`,
  rule: '<hr>',
  image: (img) => `<p>${img}</p>`,
  button: (words, to) => `<p><a href="${to}">${words}</a></p>`,
  embed: (url) => `<p><a href="${Bun.escapeHTML(url)}">${Bun.escapeHTML(url)}</a></p>`,
}

const SIGNS: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"' }
const read = (html: string) =>
  html.replace(
    /&(?:#x(\w+)|#(\d+)|(\w+));/g,
    (_, hex, ten, name) => SIGNS[name] ?? String.fromCodePoint(hex ? parseInt(hex, 16) : +ten),
  )
const attribute = (tag: string, name: string) =>
  read(new RegExp(`${name}="([^"]*)"`).exec(tag)?.[1] ?? '')

const TYPES: Record<string, string> = {
  p: 'unstyled',
  h2: 'header-one',
  h3: 'header-two',
  h4: 'header-two',
  h5: 'header-two',
  h6: 'header-two',
}
const STYLES: Record<string, string> = { strong: 'bold', em: 'italic', s: 'strikethrough' }

const POST = /^https:\/\/(?:www\.)?(?:x|twitter)\.com\/\w+\/status\/(\d+)(?:[?#]\S*)?$/

/** A table as Markdown, as X keeps one. */
function tableOf(html: string) {
  const rows = [...html.matchAll(/<tr>([^]*?)<\/tr>/g)].map(([, row]) =>
    [...row.matchAll(/<t[hd][^>]*>([^]*?)<\/t[hd]>/g)].map(([, cell]) =>
      read(
        cell
          .replace(/<a href="([^"]*)">([^]*?)<\/a>/g, '[$2]($1)')
          .replace(/<\/?strong>/g, '**')
          .replace(/<\/?em>/g, '_')
          .replace(/<\/?s>/g, '~~')
          .replace(/<\/?code>/g, '`')
          .replace(/<[^>]*>/g, ' '),
      ).replaceAll('|', '\\|'),
    ),
  )
  const line = (cells: string[]) => `| ${cells.join(' | ')} |`
  const [head = [], ...rest] = rows
  return [line(head), line(head.map(() => '---')), ...rest.map(line)].join('\n')
}

/** The pictures its words name by their address. `first`: it opens with one, which can be its cover. */
export function picturesIn(text: string) {
  const html = article(articleWords(text).body, STYLE)
  const pictures = [...html.matchAll(/<img [^>]*>/g)].map(([tag]) => ({
    url: attribute(tag, 'src'),
    alt: attribute(tag, 'alt'),
  }))
  return { pictures, first: /^(?:<p>|<a [^>]*>)+<img /.test(html) }
}

/**
 * The words of an article, and its photos after them, as X takes both. `sent`: the pictures in the
 * words that X has now, by their address. `cover`: the one that opens it, which stands on top.
 */
export function contentOf(
  text: string,
  {
    photos = [],
    sent = new Map(),
    cover,
  }: Partial<{ photos: string[]; cover: string }> & {
    sent?: Map<string, string>
  } = {},
) {
  const { body, tags } = articleWords(text)
  const blocks: Block[] = []
  const entities: Entity[] = []
  const entity = (x: Entity) => entities.push(x) - 1
  /** What is no text stands in a line of its own. */
  const alone = (type: string, data = {}, mutability: Entity['mutability'] = 'immutable') =>
    blocks.push({
      type: 'atomic',
      text: ' ',
      entity_ranges: [{ key: entity({ type, mutability, data }), offset: 0, length: 1 }],
    })

  const photo = (media_id: string) =>
    alone('image', { media_items: [{ media_category: 'tweet_image', media_id }] })

  let now: (Block & { links: (Range & { url: string })[] }) | undefined
  const quotes: string[] = []
  const lists: string[] = []
  const open: { tag: string; at: number; url?: string }[] = []
  const start = (type: string) => {
    end()
    now = { type, text: '', inline_style_ranges: [], links: [] }
  }
  const end = () => {
    if (!now) return
    const { type, links, inline_style_ranges: styles } = now
    const text = now.text.trimEnd()
    now = undefined
    if (!text) return
    const fit = <T extends Range>(all: T[]) =>
      all
        .map((x) => ({ ...x, length: Math.min(x.length, text.length - x.offset) }))
        .filter((x) => x.length > 0)
    const post = links.length === 1 && links[0].length >= text.length && POST.exec(links[0].url)
    if (post && type === 'unstyled') return alone('post', { post_id: post[1] })
    blocks.push({
      type,
      text,
      inline_style_ranges: fit(styles!),
      entity_ranges: fit(links).map(({ url, ...range }) => ({
        ...range,
        key: entity({ type: 'link', mutability: 'mutable', data: { url } }),
      })),
    })
  }
  const say = (words: string) => {
    if (!now) {
      if (!words.trim()) return
      // Words of an item after a list within it.
      start(lists.at(-1) ?? 'unstyled')
    }
    now!.text += now!.text ? words : words.trimStart()
  }
  const html = article(body, STYLE)
  for (const [all, raw, shut, tag] of html.matchAll(
    /<pre>([^]*?)<\/pre>|<table>[^]*?<\/table>|<(\/?)(\w+)[^>]*>|[^<]+/g,
  )) {
    if (raw !== undefined || all.startsWith('<table>')) {
      end()
      alone('markdown', { markdown: raw === undefined ? tableOf(all) : read(raw) }, 'mutable')
    } else if (!tag) say(read(all))
    else if (tag === 'hr') alone('divider')
    else if (tag === 'br') say('\n')
    else if (tag === 'code') say('`')
    else if (tag === 'img') {
      const url = attribute(all, 'src')
      const id = sent.get(url)
      if (id) {
        end()
        if (url !== cover) photo(id)
        cover = undefined
        continue
      }
      // It could not be sent to X: its words lead to it.
      const words = attribute(all, 'alt') || url
      const offset = now?.text.length ?? 0
      say(words)
      now!.links.push({ offset, length: words.length, url })
    } else if (tag === 'blockquote') {
      if (shut) quotes.pop()
      else quotes.push(tag)
    } else if (tag === 'ul' || tag === 'ol') {
      end()
      if (shut) lists.pop()
      else lists.push(tag === 'ol' ? 'ordered-list-item' : 'unordered-list-item')
    } else if (tag === 'li' || TYPES[tag]) {
      if (shut) end()
      else
        start(
          tag === 'li' ? lists.at(-1)! : tag === 'p' && quotes.length ? 'blockquote' : TYPES[tag],
        )
    } else if (!shut) {
      say('')
      open.push({
        tag,
        at: now?.text.length ?? 0,
        url: tag === 'a' ? attribute(all, 'href') : undefined,
      })
    } else {
      const from = open.pop()
      if (!from || !now) continue
      const range = { offset: from.at, length: now.text.length - from.at }
      if (from.url?.startsWith('http')) now.links.push({ ...range, url: from.url })
      else if (STYLES[tag]) now.inline_style_ranges!.push({ ...range, style: STYLES[tag] })
    }
  }
  end()
  if (tags.length) blocks.push({ type: 'unstyled', text: tags.map((t) => `#${t}`).join(' ') })
  photos.forEach(photo)
  return {
    blocks,
    entities: entities.map((value, i) => ({ key: String(i), value })),
  }
}
