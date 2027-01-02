import { parse, unparse } from 'papaparse'

import { asCsv } from '../app/numbers'
import { isNetwork, tabOn } from '../app/plan/channels'
import { FILE, FILES, filledDown, isLink, LINK, named, NEVER, OUT } from '../app/plan/columns'
import {
  addPart,
  type Cell,
  cellIn,
  type Part,
  placed,
  struckClasses,
  tableRows,
} from '../app/plan/table'
import { zoned } from '../app/time'
import type { WaitingThere } from '../app/waiting-there'
import type { Channel, Post } from './lib'
import { COMMENTS } from './paste'

/** Words struck through. Where the program says it by a class, `withAddresses` gives those the style too. */
const STRUCK = 's, del, strike, [style*="line-through"]'

/** What a cell of a table says, each paragraph on a line of its own. */
function cellOf(el: HTMLTableCellElement): Cell {
  const own = el.cloneNode(true) as Element
  for (const x of own.querySelectorAll('br, p, div, li, h1, h2, h3, h4, h5, h6')) x.after('\n')
  const parts: Part[] = []
  const nodes = document.createTreeWalker(own, NodeFilter.SHOW_TEXT)
  while (nodes.nextNode()) {
    const within = nodes.currentNode.parentElement!
    const to = within.closest('a')?.href
    addPart(parts, {
      words: nodes.currentNode.nodeValue!,
      link: to && isLink(to) ? to : undefined,
      struck: !!within.closest(STRUCK),
    })
  }
  return { ...cellIn(parts), wide: el.colSpan, high: el.rowSpan }
}

/**
 * The rows of the tables in a document, each table with the title above it. In the plain text that
 * Google Docs and Word copy, nothing says where a cell with some paragraphs ends.
 */
function tablesIn(page: Document) {
  const all = [...page.querySelectorAll('table')].filter((t) => !t.parentElement!.closest('table'))
  return all.flatMap((t) => {
    const before = t.previousElementSibling ?? t.parentElement!.previousElementSibling
    const title = before?.matches(':is(table, :has(table))')
      ? ''
      : (before?.textContent.trim() ?? '')
    return tableRows(
      title,
      [...t.rows].map((r) => [...r.cells].map(cellOf)),
    )
  })
}

/**
 * Copied cells, `raw`, where one of a picture or a link column that shows other words, such as a
 * file's name, has the address behind them, and one over some rows counts for each: only the `html`
 * that comes along has that.
 */
export function withAddresses(raw: string, html: string) {
  const page = new DOMParser().parseFromString(html, 'text/html')
  for (const x of page.querySelectorAll(COMMENTS)) x.remove()
  const table = page.querySelector('table')
  const rows = parse<string[]>(raw.trimEnd(), { delimiter: '\t' }).data
  const cells = placed(
    [...(table?.rows ?? [])].map((r) =>
      [...r.cells].map((el) => ({ el, wide: el.colSpan, high: el.rowSpan })),
    ),
  )
  for (const name of struckClasses(html))
    for (const el of page.getElementsByClassName(name)) el.setAttribute('style', 'line-through')
  const isSheet = /google-sheets-html-origin|office:excel/.test(html)
  if (!isSheet && cells[0]?.length > 1 && cells.length !== rows.length)
    return unparse(tablesIn(page), { delimiter: '\t' })
  let found = false
  const names = rows[0]?.map(named) ?? []
  const isOfLinks = (x: number) => FILES.test(names[x] ?? '') || LINK.test(names[x] ?? '')
  for (const [y, row] of rows.entries())
    for (const [x, words] of row.entries()) {
      const cell = cells[y]?.[x]?.el
      if (cell && (cell.matches(STRUCK) || cell.querySelector(STRUCK))) {
        const left = cellOf(cell)
        row[x] = (isOfLinks(x) && left.link) || left.words
        found = true
        continue
      }
      const links = [...(cell?.querySelectorAll('a') ?? [])]
      const same = cell?.textContent.replace(/\s/g, '') === words.replace(/\s/g, '')
      if (!same || !links.length || !links.every((a) => isLink(a.href))) continue
      if (!isOfLinks(x) && !FILE.test(words.trim())) continue
      // Nothing beside the links but what keeps them apart.
      if (/[^\s,;|]/.test(links.reduce((t, a) => t.replace(a.textContent, ''), words))) continue
      row[x] = links.map((a) => a.href).join(' ')
      found = true
    }
  const high = (x: number, y: number) => cells[y]?.[x]?.high ?? 1
  const all = cells.length === rows.length ? filledDown(rows, high) : rows
  if (!found && !rows.some((r, y) => r.some((c, x) => c !== all[y][x]))) return raw
  return unparse(all, { delimiter: '\t' })
}

type PostizPost = {
  id: string
  content: string
  publishDate: string
  state: string
  integration: { providerIdentifier: string }
  attachments?: { path: string; alt?: string }[]
  tags?: { tag: { name: string } }[]
}

/** The text of a post in Postiz, which keeps each line as a paragraph. A link shows as its address. */
function plainText(html: string) {
  const lines = html
    .replace(/<a\b[^>]*?href="([^"]*)"[^>]*>.*?<\/a>/gis, '$1')
    .replace(/<\/p>\s*<\/li>/gi, '</li>')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<br[^>]*>|<\/(p|li|h\d)>/gi, '\n')
  return new DOMParser().parseFromString(lines, 'text/html').body.textContent.trim()
}

/** What Postiz's API lists: the posts still to go out, and drafts. Null for another file. */
export function fromPostiz(json: string): WaitingThere[] | null {
  let posts: PostizPost[] | undefined
  try {
    posts = JSON.parse(json).posts
  } catch {}
  if (!Array.isArray(posts)) return null
  // It lists one that repeats again for each time.
  const seen = new Set<string>()
  return posts
    .filter((p) => !seen.has(p.id) && seen.add(p.id) && /^(QUEUE|DRAFT)$/.test(p.state))
    .map((p) => ({
      text: plainText(p.content),
      at: new Date(p.publishDate),
      on: p.integration.providerIdentifier.replace('-standalone', ''),
      files: (p.attachments ?? []).map((f) => ({
        url: f.path.replaceAll(' ', '%20'),
        alt: f.alt ?? null,
      })),
      labels: (p.tags ?? []).map((t) => t.tag.name),
      firstComment: null,
      thread: [],
    }))
}

type Trello = {
  lists: { id: string; name: string; closed: boolean }[]
  /** Of a dropdown, what can be picked. */
  customFields?: { options?: { id: string; value: { text?: string } }[] }[]
  cards: {
    name: string
    desc: string
    due: string | null
    dueComplete?: boolean
    closed: boolean
    isTemplate?: boolean
    idList: string
    labels: { name: string }[]
    customFieldItems?: { idValue?: string | null }[]
    attachments?: { url: string }[]
  }[]
}

/** The cards of a board in Trello, as it exports them, less those done or put away. Null for another file. */
export function fromTrello(json: string): WaitingThere[] | null {
  let board: Trello | undefined
  try {
    board = JSON.parse(json)
  } catch {}
  if (!Array.isArray(board?.cards) || !Array.isArray(board.lists)) return null
  const choices = new Map(
    board.customFields?.flatMap((f) => f.options ?? []).map((o) => [o.id, o.value.text ?? '']),
  )
  const open = board.lists.filter((l) => !l.closed && !OUT.test(l.name) && !NEVER.test(l.name))
  return board.cards
    .filter((c) => !c.closed && !c.dueComplete && !c.isTemplate)
    .filter((c) => open.some((l) => l.id === c.idList))
    .map((c) => {
      const labels = c.labels.map((l) => l.name).filter(Boolean)
      // Where it goes: by its labels, what is picked in a dropdown, or the list it is in.
      const places = [
        ...labels,
        ...(c.customFieldItems ?? []).map((f) => choices.get(f.idValue ?? '') ?? ''),
      ].filter(isNetwork)
      const list = tabOn(open.find((l) => l.id === c.idList)!.name)
      // A link pasted there is "[https://a.example](https://a.example "smartCard-inline")".
      const words = c.desc
        .replace(/ "smartCard-\w+"\)/g, ')')
        .replace(/\[(https?:\/\/[^\]\s]+)\]\(\1\)/g, '$1')
        .replace(/\\([^\w\s])/g, '$1')
      return {
        text: words.trim() || c.name,
        at: c.due ? new Date(c.due) : null,
        on: [...new Set([...places, ...(list ? [list] : [])])].join(', '),
        files: (c.attachments ?? [])
          .filter((a) => FILE.test(a.url))
          .map(({ url }) => ({ url, alt: null })),
        labels: labels.filter((l) => !isNetwork(l)),
        firstComment: null,
        thread: [],
      }
    })
}

/** Posts as rows of a spreadsheet, one row for those that differ only in their channel. */
function asRows(posts: WaitingThere[], tz: string) {
  const rows = new Map<string, Record<string, string>>()
  for (const { text, at, on, files, labels, firstComment, thread } of posts) {
    const { date, time } = at ? zoned(at, tz) : { date: '', time: '' }
    const media = (of: string, all: typeof files) => ({
      [`${of}Image`]: all.map((f) => f.url).join(', '),
      [`${of}Alt`]: all.some((f) => f.alt) ? all.map((f) => f.alt ?? '').join('||') : '',
    })
    const row: Record<string, string> = {
      'Text': text,
      'Date': `${date} ${time}`.trim(),
      'Channel': '',
      ...media('', files),
      'Label': labels.join(', '),
      'First comment': firstComment ?? '',
    }
    for (const [i, t] of thread.entries())
      Object.assign(row, { [`Thread ${i + 2}`]: t.text, ...media(`Thread ${i + 2} `, t.files) })
    const key = JSON.stringify(row)
    const same = rows.get(key)
    if (same) same.Channel += `, ${on}`
    else rows.set(key, { ...row, Channel: on })
  }
  const all = [...rows.values()]
  // Columns that no post fills are left out.
  const columns = [...new Set(all.flatMap((r) => Object.keys(r)))].filter(
    (k) => k === 'Text' || all.some((r) => r[k]),
  )
  return all.map((r) => Object.fromEntries(columns.map((k) => [k, r[k] ?? ''])))
}

/** Posts from another scheduler as cells, to paste. */
export const waitingCells = (posts: WaitingThere[], tz: string) =>
  unparse(asRows(posts, tz), { delimiter: '\t' })

/** Posts of yours as rows: a channel with words or files of its own has a row for itself. */
export function planRows(
  posts: Post[],
  chans: Pick<Channel, 'id' | 'name' | 'account'>[],
  tz: string,
) {
  const called = (id: string) => {
    const c = chans.find((x) => x.id === id)
    const alone = chans.filter((x) => x.name === c?.name).length < 2
    return (alone ? c?.name : c?.account?.handle) ?? c?.name ?? ''
  }
  return asRows(
    posts.flatMap((p) =>
      (p.channels.length ? p.channels : ['']).map((id) => {
        const on = (part: number) =>
          p.media
            .filter((m) => (m.part ?? 0) === part && !m.skip?.includes(id))
            .map((m) => ({ url: m.name, alt: m.alt }))
        return {
          text: p.overrides[id] || p.text,
          at: p.scheduledAt,
          on: called(id),
          files: on(0),
          labels: p.labels,
          firstComment: p.firstComment,
          thread: p.thread.map((text, i) => ({ text, files: on(i + 1) })),
        }
      }),
    ),
    tz,
  )
}

/** Saves rows as a CSV file, one that Excel opens with its accents right. */
export function saveSheet(name: string, rows: Record<string, unknown>[]) {
  const heads = Object.keys(rows[0] ?? {})
  saveCsv(
    name,
    asCsv(
      heads,
      rows.map((r) => heads.map((h) => r[h])),
    ),
  )
}
export const saveCsv = (name: string, csv: string) =>
  saveFile(name, new Blob([`\uFEFF${csv}`], { type: 'text/csv' }))

/** Puts a file made here in the downloads of this device. */
export function saveFile(name: string, file: Blob) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(file)
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
}
