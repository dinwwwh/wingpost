import { decodeXML } from 'entities'
import { strFromU8 } from 'fflate'
import { unparse } from 'papaparse'
import read, { type CellValue } from 'read-excel-file/universal-single-thread'

import { UserError } from '../../core/errors'
import { FILES, filledDown, isStruck, LINK, named } from './columns'
import { photoIn, type Photos, withAlt } from './photos'
import { allStruck, cellIn, type Part } from './table'
import { DAMAGED, TOO_LARGE, unpack } from './unpack'

/** One sheet of a spreadsheet, or all there is. */
export type Tab = { name: string; csv: string; photos?: Photos }

/** What a cell shows. Excel keeps a time as one on the last day of 1899, and has no time zones. */
function shown(c: CellValue | null) {
  if (!(c instanceof Date)) return typeof c === 'boolean' ? (c ? 'TRUE' : 'FALSE') : `${c ?? ''}`
  // Kept as part of a day, so 8:00 can come a moment early.
  const [date, time] = new Date(Math.round(+c / 60_000) * 60_000).toISOString().split(/T|:00\./)
  return c.getUTCFullYear() < 1905 ? time : time === '00:00' ? date : `${date} ${time}`
}

const STRUCK = /<d?strike(?: val="(?:1|true)")?\/>/

/** Far more than any plan has: these already take 200 MB of memory. */
export const MOST_CELLS = 300_000
/** As Excel has them: XFD1048576 is the last cell. */
const [MOST_ROWS, MOST_COLUMNS] = [1_048_576, 16_384]

/** Where rows and cells begin, and those of them that are written as they should be. */
const BEGINS = /<(?:\w+:)?(?:c|row)(?=[\s/>])/g
const PLACED = /<(?:\w+:)?(c|row)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/g

/**
 * How many cells a sheet has. One far off makes all those before it, and a small file can say that
 * it has one. A row or cell without an address comes after the last.
 */
function sizeOf(sheet: string) {
  let [row, column, wide, high, seen] = [0, 0, 0, 0, 0]
  for (const [, what, attrs, alone] of sheet.matchAll(PLACED)) {
    seen++
    const at = /\sr\s*=\s*["']([^"']*)/.exec(attrs)?.[1]
    const [, letters = '', digits = ''] = /^([A-Z]{0,3})([1-9]\d{0,6})$/.exec(at ?? '') ?? []
    if (what === 'row') [row, column] = [at === undefined ? row + 1 : +digits, 0]
    else if (at === undefined) column++
    else {
      row = +digits
      column = 0
      for (const c of letters) column = column * 26 + c.charCodeAt(0) - 64
    }
    if (!row || row > MOST_ROWS || column > MOST_COLUMNS) throw new UserError(DAMAGED)
    // One that is only coloured holds nothing.
    if (what === 'c' && !alone) [wide, high] = [Math.max(wide, column), Math.max(high, row)]
  }
  if (seen < (sheet.match(BEGINS)?.length ?? 0)) throw new UserError(DAMAGED)
  return wide * high
}

const attr = (tag: string, name: string) =>
  decodeXML(new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? '')

/** For each sheet by its name: the links behind the words of cells ("C2" to an address), and how many rows a cell covers. In `shows`, the files of the pictures that lie on a cell. In `struck`, what is left of those with words struck through. */
function cellsIn(bytes: Uint8Array) {
  const parts = unpack(bytes, (name) => /\.(?:xml|rels)$/i.test(name))
  // Any of them may be a sheet: where it lies is up to what made the file.
  let cells = 0
  for (const part of Object.values(parts)) cells += sizeOf(strFromU8(part))
  if (cells > MOST_CELLS) throw new UserError(TOO_LARGE)
  const read = (name: string) => (parts[name] ? strFromU8(parts[name]) : '')
  const rels = (name: string) =>
    new Map(
      (read(name).match(/<Relationship\s[^<>]*>/g) ?? []).map((r) => [
        attr(r, 'Id'),
        attr(r, 'Target'),
      ]),
    )
  const files = rels('xl/_rels/workbook.xml.rels')
  const styles = read('xl/styles.xml')
  const inside = (name: string) =>
    new RegExp(`<${name}[ >].*?</${name}>`, 's').exec(styles)?.[0] ?? ''
  const fonts = inside('fonts').match(/<font\/>|<font[ >](?:(?!<font[ >]).)*?<\/font>/gs) ?? []
  const looks = (inside('cellXfs').match(/<xf[ >][^<>]*>/g) ?? []).map((xf) =>
    STRUCK.test(fonts[+attr(xf, 'fontId')] ?? ''),
  )
  // Of the texts that have some words struck through, the others.
  const texts = new Map<string, Part[]>()
  const partsOf = (text: string): Part[] =>
    (text.match(/<r>(?:(?!<r>).)*?<\/r>/gs) ?? []).map((run) => ({
      words: decodeXML(/<t[^<>]*>([^<]*)</.exec(run)?.[1] ?? ''),
      struck: STRUCK.test(run),
    }))
  for (const [i, text] of (
    read('xl/sharedStrings.xml').match(/<si>(?:(?!<si>).)*?<\/si>/gs) ?? []
  ).entries())
    if (STRUCK.test(text)) texts.set(`${i}`, partsOf(text))
  return new Map(
    (read('xl/workbook.xml').match(/<sheet\s[^<>]*>/g) ?? []).map((sheet) => {
      const file = files.get(attr(sheet, 'r:id'))?.split('/').at(-1) ?? ''
      const xml = read(`xl/worksheets/${file}`)
      const to = rels(`xl/worksheets/_rels/${file}.rels`)
      const links = new Map<string, string>()
      for (const [link] of xml.matchAll(/<hyperlink\s[^<>]*>/g))
        links.set(attr(link, 'ref').split(':')[0], to.get(attr(link, 'r:id')) ?? '')
      // =HYPERLINK("https://…", "Photo") and =IMAGE("https://…")
      for (const [, cell, url] of xml.matchAll(
        /<c r="([A-Z]+\d+)"[^<>]*><f[^<>]*>[^<"]*\b(?:HYPERLINK|IMAGE)\((?:"|&quot;)(https?:[^"<]+?)(?:"|&quot;)/g,
      ))
        links.set(cell, decodeXML(url))
      const high = new Map<string, number>()
      for (const [, cell, from, to] of xml.matchAll(/<mergeCell ref="([A-Z]+(\d+)):[A-Z]+(\d+)"/g))
        high.set(cell, +to - +from + 1)
      const struck = new Map<string, (words: string) => string>()
      for (const [, tag, v = '', text] of xml.matchAll(
        /(<c\s[^<>]*>)(?:<f[^<>]*(?:\/>|>[^<]*<\/f>))?(?:<v>([^<]*)<|<is>((?:(?!<is>).)*?)<\/is>)/gs,
      )) {
        const own = text && STRUCK.test(text) ? partsOf(text) : undefined
        const parts = attr(tag, 't') === 's' ? texts.get(v) : own
        if (parts) struck.set(attr(tag, 'r'), () => cellIn(parts).words)
        else if (looks[+attr(tag, 's')]) struck.set(attr(tag, 'r'), allStruck)
      }
      const shows = new Map<string, { name: string; alt: string }[]>()
      for (const target of [...to.values()].filter((t) => /drawings\/[^/]+\.xml$/.test(t))) {
        const drawing = target.split('/').at(-1)
        const pictures = rels(`xl/drawings/_rels/${drawing}.rels`)
        for (const [anchor] of read(`xl/drawings/${drawing}`).matchAll(
          /<(?:\w+:)?from>(?:(?!<(?:\w+:)?from>).)*?<\/(?:\w+:)?\w+Anchor>/gs,
        )) {
          const [, x, y] = /col>(\d+)<(?:(?!col>\d).)*?row>(\d+)</s.exec(anchor) ?? []
          const picture = pictures.get(/ r:embed="([^"]*)"/.exec(anchor)?.[1] ?? '')
          const cell = place(+x, +y)
          if (picture)
            shows.set(cell, [
              ...(shows.get(cell) ?? []),
              {
                name: `xl/media/${picture.split('/').at(-1)}`,
                alt: attr(/<(?:\w+:)?cNvPr\s[^<>]*>/.exec(anchor)?.[0] ?? '', 'descr'),
              },
            ])
        }
      }
      const isHidden = /hidden/i.test(attr(sheet, 'state'))
      return [attr(sheet, 'name'), { links, high, shows, struck, isHidden }] as const
    }),
  )
}

/** "C" for the third column. */
const letters = (i: number): string =>
  (i < 26 ? '' : letters(Math.floor(i / 26) - 1)) + String.fromCharCode(65 + (i % 26))
const place = (x: number, y: number) => `${letters(x)}${y + 1}`

/** The sheets of an Excel file (.xlsx), less those its owner has hidden. In the columns for files and links, words with a link behind them are that link. */
export async function tabsIn(file: Blob): Promise<Tab[]> {
  const all = await file.arrayBuffer()
  const bytes = new Uint8Array(all)
  const cells = cellsIn(bytes)
  const sheets = await read(all)
  const visible = sheets.filter((s) => !cells.get(s.sheet)?.isHidden)
  return visible.map((s) => {
    const { links, high, shows, struck } = cells.get(s.sheet) ?? {}
    const photos: Photos = {}
    const onIt = (files: { name: string; alt: string }[]) => {
      const parts = unpack(bytes, (of) => files.some((x) => x.name === of))
      return files
        .map(({ name, alt }) => withAlt(photoIn(photos, parts[name], name), alt))
        .join(' ')
    }
    const forLinks = new Set<number>()
    const forFiles = new Set<number>()
    const rows = s.data.map((r, n) =>
      r.map((c, i) => {
        const all = shown(c)
        const words = struck?.get(place(i, n))?.(all) ?? all
        const link = links?.get(place(i, n))
        const isLeft = !isStruck(words) && !/https?:/i.test(words)
        if (link && forLinks.has(i) && /^https?:/i.test(link) && isLeft) return link
        if (FILES.test(named(words))) forFiles.add(i)
        if (FILES.test(named(words)) || LINK.test(named(words))) forLinks.add(i)
        const files = forFiles.has(i) ? shows?.get(place(i, n)) : undefined
        return files && !/https?:/i.test(words) ? onIt(files) : words
      }),
    )
    return {
      name: s.sheet,
      csv: unparse(filledDown(rows, (x, y) => high?.get(place(x, y)) ?? 1)),
      photos,
    }
  })
}
