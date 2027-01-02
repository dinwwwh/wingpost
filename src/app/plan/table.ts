import { unparse } from 'papaparse'

import { cut } from '../platforms/count'
import { FILES, filledDown, IN_SHEET, isLink, LINK, named, PHOTO, TEXT, THREAD } from './columns'
import type { Tab } from './excel'
import { listedPosts } from './listed'
import type { Photos } from './photos'
import { saidPosts } from './written'

/** A cell of a table in a document. `link`: where its words lead, when they are nothing but a link. */
export type Cell = { words: string; link?: string; wide: number; high: number }

/** A table in a document, and what stands right above it. */
export type Table = { title: string; rows: Cell[][] }

/** Words of a cell, with a link behind them, or struck through: those are taken out. */
export type Part = { words: string; link?: string; struck?: boolean }

/** A line of a document outside its tables. `isItem`: of a list. */
export type Line = Pick<Cell, 'words' | 'link'> & { isItem: boolean }

/** Adds `more` to the parts of a cell, as one with the last where nothing sets them apart. */
export function addPart(parts: Part[], more: Part) {
  const last = parts.at(-1)
  if (last && last.link === more.link && !last.struck === !more.struck) last.words += more.words
  else parts.push({ ...more })
}

/** The classes in an HTML page whose words are struck through. */
export const struckClasses = (html: string) =>
  Array.from(html.matchAll(/\.([\w-]+)\s*\{[^{}]*line-through/g), ([, name]) => name)

/** What struck words of a whole cell become: "~~Spring sale~~". */
export const allStruck = (words: string) => (words.trim() ? `~~${words.trim()}~~` : '')

/** What a document's cell says, from its parts. */
export function cellIn(all: Part[]): Pick<Cell, 'words' | 'link'> {
  const parts = all.filter((p) => !p.struck)
  if (!parts.some((p) => p.words.trim()))
    return { words: allStruck(all.map((p) => p.words).join('')) }
  const tidy = (s: string) =>
    s
      .replace(/\u00A0/g, ' ')
      .replace(/ +\n/g, '\n')
      .trim()
  const [one, ...more] = parts.filter((p) => p.words.trim())
  if (one?.link && !more.length) return { words: tidy(one.words), link: one.link }
  return { words: tidy(parts.map((p) => (p.link ? linked(p.words, p.link) : p.words)).join('')) }
}
const withoutPhotos = (words: string) => words.replace(PHOTO, '').replaceAll(IN_SHEET, '').trim()
/** Nothing where the link is behind a picture, or behind whole paragraphs. */
const linked = (words: string, link: string) =>
  isLink(words.trim()) || words.includes('\n') || !withoutPhotos(words)
    ? words
    : `[${words}](${link.replaceAll(')', '%29')})`

/**
 * Cells by their place: one as wide or high as some others has none in those.
 */
export function placed<T extends Pick<Cell, 'wide' | 'high'>>(rows: T[][]) {
  const all = rows.map((): (T | null)[] => [])
  rows.forEach((cells, y) => {
    let x = 0
    for (const c of cells) {
      while (all[y][x] !== undefined) x++
      for (const r of all.slice(y, y + Math.max(1, c.high)))
        for (let i = 0; i < Math.min(c.wide || 1, 100); i++)
          r[x + i] = r === all[y] && !i ? c : null
    }
  })
  return all
}

/**
 * The rows of a table in a document, below its `title`, as those of a spreadsheet. In a column for
 * files or links, the link of a cell is what counts. In the text of a post, its words stay a link.
 */
export function tableRows(title: string, rows: Cell[][]): string[][] {
  const all = placed(rows)
  const forLinks = new Set<number>()
  const forText = new Set<number>()
  const said = all.map((r) =>
    Array.from(r, (c, i) => {
      if (c?.link && forLinks.has(i)) return c.link
      if (c?.link && forText.has(i)) return linked(c.words, c.link)
      const head = named(c?.words ?? '')
      const [, , of] = THREAD.exec(head) ?? []
      const name = of === '' ? 'text' : (of ?? head)
      if (FILES.test(name) || LINK.test(name)) forLinks.add(i)
      if (TEXT.test(name)) forText.add(i)
      const words = c?.words ?? ''
      // A logo beside the name of a network is no picture of the post.
      const isOther = forText.size > 0 && !forText.has(i) && !forLinks.has(i)
      return isOther ? withoutPhotos(words) : words
    }),
  )
  const filled = filledDown(said, (x, y) => all[y][x]?.high ?? 1)
  return title && title.length < 100 ? [[title], ...filled] : filled
}

/**
 * A document as the sheets of a spreadsheet: its tables, where those with the same heads, as one for each
 * week, are one, and the posts in its `words`.
 */
export function tabsOf(tables: Table[], words: string, photos: Photos): Tab[] {
  const tabs = new Map<string, { name: string; rows: string[][] }>()
  for (const { title: above, rows } of tables) {
    if (!rows[0]?.length) continue
    const title = withoutPhotos(above)
    const heads = JSON.stringify(rows[0].map((c) => c.words))
    const own = tabs.get(heads) ?? { name: cut(title, 100) || `Table ${tabs.size + 1}`, rows: [] }
    own.rows.push(...tableRows(title, rows))
    tabs.set(heads, own)
  }
  // A plan that is followed is read each day: "Monday" would be another one each week.
  const said = saidPosts(words) ?? listedPosts(words)
  return [...tabs.values(), ...(said ? [{ name: 'Words', rows: said }] : [])].map(
    ({ name, rows }) => {
      const csv = unparse(rows)
      const own = Object.entries(photos).filter(([mark]) => csv.includes(mark))
      return { name, csv, photos: Object.fromEntries(own) }
    },
  )
}

/** The lines of a document as the text of one post, without its pictures. */
export function textOf(lines: Line[]) {
  // Paragraphs are set apart by themselves, unless who wrote them left lines empty. A list stays together.
  const apart = lines.every((l, i) => l.words || i === lines.length - 1)
  return lines
    .map(({ words, link, isItem }, i) => {
      const line = (isItem ? '• ' : '') + (link ? linked(words, link) : words)
      return line + (apart && !(isItem && lines[i + 1]?.isItem) ? '\n\n' : '\n')
    })
    .join('')
    .replace(PHOTO, '')
    .replaceAll(IN_SHEET, '')
    .replace(/ +$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
