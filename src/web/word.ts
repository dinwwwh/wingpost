import { strFromU8, unzipSync } from 'fflate'

import { isLink, PHOTO } from '../app/plan/columns'
import { MAX_PART } from '../app/plan/excel'
import { openDocument } from '../app/plan/open-document'
import { photoIn, type Photos, withAlt } from '../app/plan/photos'
import {
  addPart,
  type Cell,
  cellIn,
  type Line,
  type Part,
  type Table,
  tabsOf,
  textOf,
} from '../app/plan/table'
import { altOf } from './uploads'

/** In a Word file, what is not to be read: moved away, a hint to fill in, or the same once more for old versions. */
const HIDDEN = 'del, moveFrom, Fallback, sdt:has(> sdtPr > showingPlcHdr)'

/**
 * A Word file: its tables, each with the title above it, as tabs. Where those are no plan, its words
 * and pictures make one post.
 */
export async function readWord(file: Blob) {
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
    const said = blip.closest('inline, anchor')?.querySelector('docPr')
    return ` ${withAlt(photoIn(photos, parts[name], name), said?.getAttribute('descr'))} `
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
  const linesOf = (of: string): Line[] =>
    [...page.querySelectorAll(of)].flatMap((p) => {
      const line = said(p)
      if (p.closest(HIDDEN) || (!line.words && p.closest('tbl'))) return []
      const isItem = !!p.querySelector(
        ':scope > pPr > :is(numPr, pStyle[*|val^=ListBullet], pStyle[*|val^=ListNumber])',
      )
      return [{ ...line, isItem }]
    })
  const lines = linesOf('body > p, body > sdt p')
  return {
    tabs: tabsOf(tables, lines.map((l) => l.words).join('\n'), photos),
    ...postOf(linesOf('body p'), photos),
  }
}

/** A document that is no plan, as the words and pictures of one post. */
function postOf(lines: Line[], photos: Photos) {
  const alts = new Map(
    lines.flatMap((l) => Array.from(l.words.matchAll(PHOTO), ([, mark, alt]) => [mark, alt])),
  )
  return {
    text: textOf(lines),
    files: Object.entries(photos).map(([mark, b], i) => {
      const file = new File([b], `Photo ${i + 1}.${b.type.slice(6)}`, { type: b.type })
      const alt = alts.get(mark)
      if (alt) altOf.set(file, alt)
      return file
    }),
  }
}

/** The same of a file of LibreOffice (.ods, .odt). */
export async function readOpen(file: Blob) {
  const { tabs, all, photos } = openDocument(new Uint8Array(await file.arrayBuffer()))
  return { tabs, ...postOf(all, photos) }
}
