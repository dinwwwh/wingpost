import { strFromU8, unzipSync } from 'fflate'

import { isLink } from '../app/plan/columns'
import { MAX_PART } from '../app/plan/excel'
import { photoIn, type Photos } from '../app/plan/photos'
import { addPart, type Cell, cellIn, type Part, type Table, tabsOf } from '../app/plan/table'

/** In a Word file, what is not to be read: moved away, a hint to fill in, or the same once more for old versions. */
const HIDDEN = 'del, moveFrom, Fallback, sdt:has(> sdtPr > showingPlcHdr)'

/** The tables of a Word file, each with the title above it. */
export async function tablesOfWord(file: Blob) {
  const parts = unzipSync(new Uint8Array(await file.arrayBuffer()), {
    filter: (f) =>
      /^word\/(document\.xml|_rels\/document\.xml\.rels|media\/.+)$/.test(f.name) &&
      f.originalSize < MAX_PART,
  })
  const xml = (name: string) =>
    new DOMParser().parseFromString(strFromU8(parts[name]), 'application/xml')
  const page = xml('word/document.xml')
  const links = new Map(
    [...xml('word/_rels/document.xml.rels').querySelectorAll('Relationship')].map((r) => [
      r.getAttribute('Id'),
      r.getAttribute('Target')!,
    ]),
  )
  const photos: Photos = {}
  const pictureOf = (blip: Element) => {
    const name = `word/${links.get(blip.getAttribute('r:embed'))}`
    return ` ${photoIn(photos, parts[name], name)} `
  }
  /** What a cell or a paragraph says, each paragraph on a line of its own. */
  const said = (el: Element) => {
    const found: Part[] = []
    for (const x of el.querySelectorAll('p, t, tab, br, blip')) {
      if (x.closest(HIDDEN)) continue
      const to = links.get(x.closest('hyperlink')?.getAttribute('r:id') ?? '')
      const link = to && isLink(to) ? to : undefined
      const words =
        x.localName === 't'
          ? x.textContent
          : x.localName === 'blip'
            ? pictureOf(x)
            : x.localName === 'tab'
              ? ' '
              : '\n'
      const strike = x.parentElement!.querySelector(':scope > rPr > :is(strike, dstrike)')
      addPart(found, {
        words,
        link,
        struck: !!strike && !/^(0|false)$/.test(strike.getAttribute('w:val') ?? ''),
      })
    }
    return cellIn(found)
  }
  const tables: Table[] = []
  for (const table of page.querySelectorAll('tbl')) {
    if (table.parentElement!.closest('tbl')) continue
    let above = table.previousElementSibling
    while (above?.localName === 'p' && !said(above).words) above = above.previousElementSibling
    const own = (name: string, within: Element) =>
      [...within.querySelectorAll(name)].filter((x) => x.closest('tbl') === table)
    // By column, the last cell that may go on in the rows below.
    const open: Cell[] = []
    const rows = own('tr', table).map((row) => {
      let x = 0
      return own('tc', row).flatMap((el): Cell[] => {
        const wide = Number(
          el.querySelector(':scope > tcPr > gridSpan')?.getAttribute('w:val') ?? 1,
        )
        const joined = el.querySelector(':scope > tcPr > vMerge')
        const from = x
        x += wide
        if (joined && joined.getAttribute('w:val') !== 'restart' && open[from]) {
          open[from].high++
          return []
        }
        return [(open[from] = { ...said(el), wide, high: 1 })]
      })
    })
    tables.push({ title: above?.localName === 'p' ? said(above).words : '', rows })
  }
  const words = [...page.querySelectorAll('body > p, body > sdt p')].map((p) => said(p).words)
  return tabsOf(tables, words.join('\n'), photos)
}
