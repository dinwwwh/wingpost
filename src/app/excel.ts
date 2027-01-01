import { decodeXML } from 'entities'
import { strFromU8, unzipSync } from 'fflate'
import { unparse } from 'papaparse'
import read, { type CellValue } from 'read-excel-file/universal-single-thread'

import { FILES, LINK, named } from './sheet'

/** One sheet of a spreadsheet, or all there is. */
export type Tab = { name: string; csv: string }

/** What a cell shows. Excel keeps a time as one on the last day of 1899, and has no time zones. */
function shown(c: CellValue | null) {
  if (!(c instanceof Date)) return typeof c === 'boolean' ? (c ? 'TRUE' : 'FALSE') : `${c ?? ''}`
  // Kept as part of a day, so 8:00 can come a moment early.
  const [date, time] = new Date(Math.round(+c / 60_000) * 60_000).toISOString().split(/T|:00\./)
  return c.getUTCFullYear() < 1905 ? time : time === '00:00' ? date : `${date} ${time}`
}

/** Far more than any plan: one that says it is larger is made to fill the memory. */
const MAX_PART = 100_000_000

const attr = (tag: string, name: string) =>
  decodeXML(new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? '')

/** The links behind the words of cells, for each sheet by its name: "C2" to an address. */
function linksIn(bytes: Uint8Array) {
  const parts = unzipSync(bytes, {
    filter: (f) =>
      /^xl\/(workbook\.xml|worksheets\/|_rels\/)/.test(f.name) && f.originalSize < MAX_PART,
  })
  const read = (name: string) => (parts[name] ? strFromU8(parts[name]) : '')
  const rels = (name: string) =>
    new Map(
      (read(name).match(/<Relationship\s[^>]*>/g) ?? []).map((r) => [
        attr(r, 'Id'),
        attr(r, 'Target'),
      ]),
    )
  const files = rels('xl/_rels/workbook.xml.rels')
  return new Map(
    (read('xl/workbook.xml').match(/<sheet\s[^>]*>/g) ?? []).map((sheet) => {
      const file = files.get(attr(sheet, 'r:id'))?.split('/').at(-1) ?? ''
      const xml = read(`xl/worksheets/${file}`)
      const to = rels(`xl/worksheets/_rels/${file}.rels`)
      const links = new Map<string, string>()
      for (const [link] of xml.matchAll(/<hyperlink\s[^>]*>/g))
        links.set(attr(link, 'ref').split(':')[0], to.get(attr(link, 'r:id')) ?? '')
      // =HYPERLINK("https://…", "Photo") and =IMAGE("https://…")
      for (const [, cell, url] of xml.matchAll(
        /<c r="([A-Z]+\d+)"[^>]*><f[^>]*>[^<"]*\b(?:HYPERLINK|IMAGE)\((?:"|&quot;)(https?:[^"<]+?)(?:"|&quot;)/g,
      ))
        links.set(cell, decodeXML(url))
      return [attr(sheet, 'name'), links] as const
    }),
  )
}

/** "C" for the third column. */
const letters = (i: number): string =>
  (i < 26 ? '' : letters(Math.floor(i / 26) - 1)) + String.fromCharCode(65 + (i % 26))

/** The sheets of an Excel file (.xlsx). In the columns for files and links, words with a link behind them are that link. */
export async function tabsIn(file: Blob): Promise<Tab[]> {
  const sheets = await read(file)
  const links = linksIn(new Uint8Array(await file.arrayBuffer()))
  return sheets.map((s) => {
    const behind = links.get(s.sheet)
    const forLinks = new Set<number>()
    const rows = s.data.map((r, n) =>
      r.map((c, i) => {
        const words = shown(c)
        const link = behind?.get(`${letters(i)}${n + 1}`)
        if (link && forLinks.has(i) && /^https?:/i.test(link) && !/https?:/i.test(words))
          return link
        if (FILES.test(named(words)) || LINK.test(named(words))) forLinks.add(i)
        return words
      }),
    )
    return { name: s.sheet, csv: unparse(rows) }
  })
}
