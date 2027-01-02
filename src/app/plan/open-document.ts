import { decodeXML } from 'entities'
import { strFromU8, unzipSync } from 'fflate'
import { unparse } from 'papaparse'

import { isLink, isStruck } from './columns'
import { MAX_PART, type Tab } from './excel'
import { photoIn, type Photos, withAlt } from './photos'
import {
  addPart,
  allStruck,
  type Cell,
  cellIn,
  type Line,
  type Part,
  tableRows,
  tabsOf,
} from './table'

/** What is no word of it: comments, notes, what was deleted, and what is said of a picture. */
const NOT_SAID =
  /^(?:office:(?:annotation|forms)|svg:(?:desc|title)|table:shapes|text:(?:note|tracked-changes))$/
/** As often as a row or a cell with words in it is the same once more. Empty ones are thousands. */
const TIMES = 100
const MOST_CELLS = 1_000_000

const attr = (tag: string, name: string) =>
  decodeXML(tag.split(` ${name}="`, 2)[1]?.split('"', 1)[0] ?? '')

/** How often, or over how many: 1 where the file does not say, or says nonsense. */
const count = (tag: string, name: string) => Math.max(1, Math.trunc(Number(attr(tag, name))) || 1)

/** "2031-05-04 09:30" or "TRUE", as in an Excel file: how the cell shows it is a matter of its owner's settings. */
function valueIn(tag: string) {
  const [, h, m] = /^PT(\d+)H(\d+)M/.exec(attr(tag, 'office:time-value')) ?? []
  if (h) return `${`${+h % 24}`.padStart(2, '0')}:${m.padStart(2, '0')}`
  // Google Sheets writes its tick boxes as formulas.
  const ticked = attr(tag, 'office:boolean-value') || attr(tag, 'table:formula')
  const [yes] = /^true$|^false$|TRUE(?=\(\)$)|FALSE(?=\(\)$)/.exec(ticked) ?? []
  if (yes) return yes.toUpperCase()
  const [date, time = ''] = attr(tag, 'office:date-value').split('T')
  const at = time.slice(0, 5)
  return date && date < '1905' ? at : !at || at === '00:00' ? date : `${date} ${at}`
}

/** A table, or a cell of it, while it is read. A table in a cell is a part of its words. */
type Open = { name: string; isHidden: boolean; title: string; rows: Cell[][] }

/**
 * A file of LibreOffice, or of another that saves as OpenDocument: a spreadsheet (.ods), or a text
 * (.odt), whose lines are in `all`.
 */
export function openDocument(bytes: Uint8Array) {
  const files = unzipSync(bytes, {
    filter: (f) => /^(?:content\.xml|Pictures\/.+)$/.test(f.name) && f.originalSize < MAX_PART,
  })
  const xml = strFromU8(files['content.xml'])
  const isSheet = xml.includes('<office:spreadsheet')
  const photos: Photos = {}
  const tables: Open[] = []
  const lines: Line[] = []
  // With what its tables say, should it be no plan.
  const all: Line[] = []
  // The styles that hide a sheet, and whether others strike words through.
  const hides = new Set<string>()
  const strikes = new Map<string, boolean>()
  let style = ''
  let table: Open | undefined
  let depth = 0
  let lists = 0
  let rowTag = ''
  let row: Cell[] = []
  let cellTag = ''
  // What is said in a cell, or in a line outside of them.
  let parts: Part[] | undefined
  let skip = ''
  const spans: { struck?: boolean; link?: string }[] = []
  const isOver = () => depth > 0 && strikes.get(attr(cellTag, 'table:style-name'))
  const say = (words: string) =>
    parts &&
    addPart(parts, {
      words,
      link: spans.at(-1)?.link,
      struck: spans.at(-1)?.struck ?? isOver(),
    })

  const endCell = () => {
    const [, url] =
      /(?:HYPERLINK|IMAGE)\("(https?:[^"]+)"/.exec(attr(cellTag, 'table:formula')) ?? []
    const said = cellIn(parts ?? [])
    if (!isSheet && said.words) all.push({ ...said, isItem: false })
    const value = valueIn(cellTag)
    const words = value && isOver() ? allStruck(value) : value || said.words
    const cell: Cell = {
      words,
      link: isStruck(words) ? undefined : (url ?? said.link),
      wide: count(cellTag, 'table:number-columns-spanned'),
      high: count(cellTag, 'table:number-rows-spanned'),
    }
    const times = count(cellTag, 'table:number-columns-repeated')
    if (words || cell.link) row.push(...Array.from({ length: Math.min(times, TIMES) }, () => cell))
    // None at the end of a row counts, and one is as wide as all of them.
    else row.push({ ...cell, wide: cell.wide * times })
    parts = undefined
  }
  let cells = 0
  const endRow = () => {
    while (row.length && !row.at(-1)!.words && !row.at(-1)!.link && row.at(-1)!.high < 2) row.pop()
    const times = count(rowTag, 'table:number-rows-repeated')
    const same = row
    // A small file can say that it is a huge one.
    cells += same.length * Math.min(times, TIMES)
    if (cells > MOST_CELLS) throw new Error('This file is too large.')
    for (let i = Math.min(times, TIMES); i; i--) table?.rows.push(same)
    row = []
  }

  for (const [tag, end, name, alone, words] of xml.matchAll(
    /<(\/?)([\w:-]+)[^<>]*?(\/?)>|([^<>]+)/g,
  )) {
    if (skip) {
      // The title of a picture is its alt text, or else what describes it. Both stand behind it.
      const last = parts?.at(-1)
      if (words && last && skip.startsWith('svg:'))
        last.words = last.words.replace(/\[photo \w+\](?=\s*$)/, (m) =>
          withAlt(m, decodeXML(words)),
        )
      if (end && name === skip) skip = ''
    } else if (words) {
      say(decodeXML(words))
    } else if (NOT_SAID.test(name) || tag.includes(':showing-place-holder="true"')) {
      if (!alone) skip = name
    } else if (name === 'style:style') {
      style = attr(tag, 'style:name')
    } else if (name === 'style:table-properties') {
      if (attr(tag, 'table:display') === 'false') hides.add(style)
    } else if (name === 'style:text-properties') {
      const lines = [...tag.matchAll(/:text-line-through-(?:style|type)="(\w+)/g)]
      if (lines.length)
        strikes.set(
          style,
          lines.every(([, how]) => how !== 'none'),
        )
    } else if (name === 'table:table') {
      depth += end ? -1 : 1
      if (end && !depth && table) tables.push(table)
      if (!end && depth === 1)
        table = {
          name: attr(tag, 'table:name'),
          isHidden: hides.has(attr(tag, 'table:style-name')),
          title: lines.findLast((l) => l.words)?.words ?? '',
          rows: [],
        }
    } else if (name === 'table:table-row' && depth === 1) {
      if (!end) rowTag = tag
      if (end || alone) endRow()
    } else if (name === 'table:table-cell' && depth === 1) {
      if (!end) [cellTag, parts] = [tag, []]
      if (end || alone) endCell()
    } else if (name === 'text:p' || name === 'text:h') {
      if (depth) {
        if (end || alone) say('\n')
      } else {
        if (!end) parts = []
        if ((end || alone) && parts) {
          const line = { ...cellIn(parts), isItem: lists > 0 }
          lines.push(line)
          all.push(line)
          parts = undefined
        }
      }
    } else if (name === 'text:list') {
      lists += end ? -1 : alone ? 0 : 1
    } else if (name === 'text:span' || name === 'text:a') {
      if (end) spans.pop()
      else if (!alone) {
        const to = attr(tag, 'xlink:href')
        spans.push({
          struck: strikes.get(attr(tag, 'text:style-name')) ?? spans.at(-1)?.struck,
          link: name === 'text:a' && isLink(to) ? to : spans.at(-1)?.link,
        })
      }
    } else if (!end && name === 'text:line-break') {
      say('\n')
    } else if (!end && (name === 'text:s' || name === 'text:tab')) {
      say(' '.repeat(Math.min(count(tag, 'text:c'), TIMES)))
    } else if (!end && name === 'draw:image') {
      const file = attr(tag, 'xlink:href')
      say(` ${photoIn(photos, files[file], file)} `)
    }
  }
  const tabs: Tab[] = isSheet
    ? tables
        .filter((t) => !t.isHidden)
        .map(({ name, rows }) => {
          const csv = unparse(tableRows('', rows))
          const own = Object.entries(photos).filter(([mark]) => csv.includes(mark))
          return { name, csv, photos: Object.fromEntries(own) }
        })
    : tabsOf(tables, lines.map((l) => l.words).join('\n'), photos)
  return { tabs, all, photos }
}
