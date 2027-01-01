import { FILES, isLink, LINK, named, TEXT } from './sheet'

/** A cell of a table in a document. `link`: where its words lead, when they are nothing but a link. */
export type Cell = { words: string; link?: string; wide: number; high: number }

/** What a document's cell says, from its parts: words, and links behind some of them. */
export function cellIn(parts: { words: string; link?: string }[]): Pick<Cell, 'words' | 'link'> {
  const tidy = (s: string) =>
    s
      .replace(/\u00A0/g, ' ')
      .replace(/ +\n/g, '\n')
      .trim()
  const [one, ...more] = parts.filter((p) => p.words.trim())
  if (one?.link && !more.length) return { words: tidy(one.words), link: one.link }
  return { words: tidy(parts.map((p) => (p.link ? linked(p.words, p.link) : p.words)).join('')) }
}
const linked = (words: string, link: string) =>
  isLink(words.trim()) ? words : `[${words}](${link.replaceAll(')', '%29')})`

/**
 * The rows of a table in a document, below its `title`, as those of a spreadsheet: a cell as wide or
 * high as some others leaves those empty, and in a column for files or links its link is what counts.
 * In the text of a post, the words stay a link.
 */
export function tableRows(title: string, rows: Cell[][]): string[][] {
  const all = rows.map((): (Cell | null)[] => [])
  rows.forEach((cells, y) => {
    let x = 0
    for (const c of cells) {
      while (all[y][x] !== undefined) x++
      for (const r of all.slice(y, y + Math.max(1, c.high)))
        for (let i = 0; i < Math.min(c.wide || 1, 100); i++)
          r[x + i] = r === all[y] && !i ? c : null
    }
  })
  const forLinks = new Set<number>()
  const forText = new Set<number>()
  const said = all.map((r) =>
    Array.from(r, (c, i) => {
      if (c?.link && forLinks.has(i)) return c.link
      if (c?.link && forText.has(i)) return linked(c.words, c.link)
      const name = named(c?.words ?? '')
      if (FILES.test(name) || LINK.test(name)) forLinks.add(i)
      if (TEXT.test(name)) forText.add(i)
      return c?.words ?? ''
    }),
  )
  return title && title.length < 100 ? [[title], ...said] : said
}
