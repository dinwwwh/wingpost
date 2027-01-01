// An article as Leaflet (leaflet.pub) keeps one in a Bluesky account: blocks, and what is marked in their words.
import { article, attribute, escape, type Photos, read, type Style } from './article'

type Block = { $type: string; [key: string]: unknown }
/** A picture that the account's server has. */
export type Picture = {
  image: unknown
  alt: string
  aspectRatio?: { width: number; height: number }
}
type Node = string | { tag: string; raw: string; kids: Node[] }
type Words = { text: string; features: Block[] }
type Run = Words | { picture: Picture & { n?: number }; words: Words }

const block = (name: string, more: object = {}): Block => ({
  $type: `pub.leaflet.blocks.${name}`,
  ...more,
})
/** Which photo of the post a picture is, so a change of the words finds it again. */
const NUMBER = 'app.wingpost.photo'
export const pictureBlock = ({ image, alt, aspectRatio }: Picture, n?: number) =>
  block('image', {
    image,
    ...(alt && { alt }),
    aspectRatio: aspectRatio ?? { width: 4, height: 3 },
    ...(n && { [NUMBER]: n }),
  })

/** Simple HTML, which `blocksOf` reads. */
const STYLE: Style = {
  paragraph: (words) => `<p>${words}</p>`,
  heading: (words, level) => `<h${level}>${words}</h${level}>`,
  quote: (paragraphs) => `<blockquote>${paragraphs}</blockquote>`,
  code: (words, language = '') => `<pre title="${escape(language)}">${words}</pre>`,
  list: (items, ordered, start) =>
    ordered ? `<ol start="${start}">${items}</ol>` : `<ul>${items}</ul>`,
  item: (words) => `<li>${words}</li>`,
  table: (rows) => `<table>${rows}</table>`,
  rule: '<hr>',
  image: (img) => `<p>${img}</p>`,
  button: (words, to) => `<button value="${to}">${words}</button>`,
  embed: (url) => `<embed src="${escape(url)}">`,
}
const ALONE = ['br', 'hr', 'img', 'embed']

function treeOf(html: string) {
  const top: Node[] = []
  const open = [top]
  for (const [raw, shut, tag] of html.matchAll(/<(\/?)(\w+)[^>]*>|[^<]+/g))
    if (!tag) open.at(-1)!.push(read(raw))
    else if (shut) open.pop()
    else {
      const kids: Node[] = []
      open.at(-1)!.push({ tag, raw, kids })
      if (!ALONE.includes(tag)) open.push(kids)
    }
  return top
}

const MARKS: Record<string, string> = {
  strong: 'bold',
  em: 'italic',
  s: 'strikethrough',
  code: 'code',
}
const mark = (name: string, more: object = {}): Block => ({
  $type: `pub.leaflet.richtext.facet#${name}`,
  ...more,
})

/** Words with their marks, whose places Leaflet counts in bytes. */
function wordsOf(runs: Run[]) {
  const all = runs.flatMap((r) => ('text' in r ? [{ ...r }] : []))
  while (all.length && !(all[0].text = all[0].text.trimStart())) all.shift()
  while (all.length && !(all.at(-1)!.text = all.at(-1)!.text.trimEnd())) all.pop()
  let at = 0
  const facets = all.flatMap(({ text, features }) => {
    const byteStart = at
    at += Buffer.byteLength(text)
    return features.length ? [{ index: { byteStart, byteEnd: at }, features }] : []
  })
  return { plaintext: all.map((r) => r.text).join(''), ...(facets.length && { facets }) }
}

/**
 * The words of an article as blocks. `between`: its photos that the words place, by number. `sent`:
 * the pictures in the words that the account's server has now, by their address.
 */
export function blocksOf(body: string, between: Map<number, Picture>, sent: Map<string, Picture>) {
  const HOME = 'https://leaflet.pub/'
  const places: Photos = new Map(Array.from(between.keys(), (n) => [n, { url: HOME, alt: '' }]))

  const runsOf = (nodes: Node[], features: Block[] = []): Run[] =>
    nodes.flatMap((x): Run[] => {
      if (typeof x === 'string') return [{ text: x, features }]
      if (x.tag === 'br') return [{ text: '\n', features: [] }]
      if (x.tag === 'img') {
        const url = attribute(x.raw, 'src')
        const n = url.startsWith(`${HOME}#photo`) ? Number(url.slice(HOME.length + 6)) : undefined
        const alt = attribute(x.raw, 'alt')
        const picture = n ? between.get(n) : sent.has(url) && { ...sent.get(url)!, alt }
        // Of one that could not be sent, or has no room: they lead to it.
        const words = { text: alt || url, features: [mark('link', { uri: url })] }
        return [picture ? { picture: { ...picture, n }, words } : words]
      }
      const more =
        x.tag === 'a'
          ? [mark('link', { uri: attribute(x.raw, 'href') })]
          : MARKS[x.tag]
            ? [mark(MARKS[x.tag])]
            : []
      return runsOf(x.kids, [...features, ...more])
    })
  /** Words in a block, and pictures between them in theirs. */
  const wordsIn = (nodes: Node[], name = 'text', more: object = {}) => {
    const out: Block[] = []
    let runs: Run[] = []
    const end = () => {
      const words = wordsOf(runs)
      if (words.plaintext) out.push(block(name, { ...words, ...more }))
      runs = []
    }
    for (const r of runsOf(nodes)) {
      if ('text' in r) runs.push(r)
      else {
        end()
        out.push(pictureBlock(r.picture, r.picture.n))
      }
    }
    end()
    return out
  }

  const isList = (x: Node): x is Exclude<Node, string> =>
    typeof x !== 'string' && /^[uo]l$/.test(x.tag)
  const listOf = (x: Exclude<Node, string>) => {
    const ordered = x.tag === 'ol'
    const start = Number(attribute(x.raw, 'start')) || 1
    const children: object[] = x.kids.flatMap((li) => {
      if (typeof li === 'string') return []
      const lists = li.kids.filter(isList)
      // What comes after its first words goes below it, in order: it has room for one list.
      const all: { content: Block }[] = []
      let words: Node[] = []
      for (const k of [...li.kids, undefined]) {
        if (k !== undefined && !isList(k)) {
          words.push(k)
          continue
        }
        all.push(...wordsIn(words).map((content) => ({ content })))
        words = []
        if (!k) break
        if (!all.length) all.push({ content: block('text', { plaintext: '' }) })
        all.push(...(listOf(k).children as typeof all))
      }
      const [{ content } = { content: block('text', { plaintext: '' }) }, ...own] = all
      if (!own.length) return [{ content }]
      const other = lists[0] && lists[0].tag !== x.tag && listOf(lists[0])
      return [
        {
          content,
          ...(other
            ? {
                [ordered ? 'unorderedListChildren' : 'orderedListChildren']: {
                  ...other,
                  children: own,
                },
              }
            : { children: own }),
        },
      ]
    })
    return block(ordered ? 'orderedList' : 'unorderedList', {
      ...(ordered && start !== 1 && { startIndex: start }),
      children,
    })
  }

  const tableOf = (x: Exclude<Node, string>) => {
    const rows: Exclude<Node, string>[][] = []
    const look = (nodes: Node[]) => {
      for (const k of nodes)
        if (typeof k !== 'string')
          if (k.tag === 'tr') rows.push(k.kids.filter((cell) => typeof cell !== 'string'))
          else look(k.kids)
    }
    look(x.kids)
    return block('table', {
      headerRow: rows[0]?.[0]?.tag === 'th',
      columnAlignments: (rows[0] ?? []).map(
        (cell) => /text-align:(center|right)/.exec(cell.raw)?.[1] ?? 'left',
      ),
      rows: rows.map((cells) => ({
        // A cell holds no picture.
        cells: cells.map((cell) =>
          wordsOf(runsOf(cell.kids).map((r) => ('picture' in r ? r.words : r))),
        ),
      })),
    })
  }

  const blocks = (nodes: Node[]): Block[] =>
    nodes.flatMap((x): Block[] => {
      if (typeof x === 'string') return wordsIn([x])
      const level = /^h(\d)$/.exec(x.tag)?.[1]
      // The title is the only one of the first level: what comes first below it is a "##".
      if (level) return wordsIn(x.kids, 'header', { level: Math.min(Number(level) - 1, 3) })
      switch (x.tag) {
        case 'blockquote':
          return blocks(x.kids).map((b) =>
            /\.(?:text|header)$/.test(b.$type)
              ? block('blockquote', { plaintext: b.plaintext, facets: b.facets })
              : b,
          )
        case 'pre': {
          const language = attribute(x.raw, 'title')
          const plaintext = x.kids.filter((k) => typeof k === 'string').join('')
          return [block('code', { plaintext, ...(language && { language }) })]
        }
        case 'ul':
        case 'ol':
          return [listOf(x)]
        case 'table':
          return [tableOf(x)]
        case 'hr':
          return [block('horizontalRule')]
        case 'button': {
          const { plaintext } = wordsOf(runsOf(x.kids))
          return [block('button', { text: plaintext, url: attribute(x.raw, 'value') })]
        }
        case 'embed':
          return [block('website', { src: attribute(x.raw, 'src') })]
        default:
          return wordsIn(x.kids)
      }
    })
  return blocks(treeOf(article(body, STYLE, places)))
}

/** Everything in it under a name: words, or photos. */
function every<T>(x: unknown, pick: (x: any) => T | undefined): T[] {
  if (!x || typeof x !== 'object') return []
  const one = pick(x)
  return [...(one === undefined ? [] : [one]), ...Object.values(x).flatMap((v) => every(v, pick))]
}
/** All its words, which say how long it takes to read. */
export const textIn = (blocks: unknown) =>
  every(blocks, (x) => x.plaintext || undefined).join('\n\n')
/** The photos of the post in an article that is out, by their number. */
export const photosOf = (content: unknown) =>
  new Map<number, Picture>(every(content, (x) => x[NUMBER] && ([x[NUMBER], x] as const)))
/** Every file in it, which the account's server keeps only while the article itself names it. */
export const filesIn = (blocks: unknown) => [
  ...new Map(every(blocks, (x) => (x.$type === 'blob' ? [x.ref.$link, x] : undefined))).values(),
]
/** Its first picture, for a cover. */
export const firstPicture = (blocks: unknown) =>
  every(blocks, (x) => (x.$type === 'pub.leaflet.blocks.image' ? (x as Picture) : undefined))[0]
