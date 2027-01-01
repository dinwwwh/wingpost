// A plan kept in Notion: the rows of a database as the cells of a spreadsheet, with what is in each page.
import { unparse } from 'papaparse'

import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import type { Tab } from '../excel'
import { fewAtATime, jsonOrThrow } from '../platforms/types'
import { FILES, isOver, named, TEXT } from '../sheet'

const API = 'https://api.notion.com/v1'
const MINUTE = 60_000
/** More than anyone plans. */
const MOST_ROWS = 5000
const MOST_PAGES = 500

type Words = { plain_text: string }[]
type Named = { name: string } | null
type Value = {
  type: string
  title?: Words
  rich_text?: Words
  date?: { start: string } | null
  select?: Named
  status?: Named
  multi_select?: { name: string }[]
  files?: { file?: { url: string }; external?: { url: string } }[]
  checkbox?: boolean
  url?: string | null
  number?: number | null
  formula?: { type: string; string?: string | null; number?: number | null; boolean?: boolean }
}
type Row = { id: string; last_edited_time: string; properties: Record<string, Value> }

const plain = (words?: Words) => (words ?? []).map((w) => w.plain_text).join('')

/** What a property says, or null for those that say nothing about a post, such as who made the row. */
function said(v: Value): string | null {
  if (v.type === 'rich_text') return plain(v.rich_text)
  if (v.type === 'select' || v.type === 'status') return v[v.type]?.name ?? ''
  if (v.type === 'multi_select') return (v.multi_select ?? []).map((x) => x.name).join(', ')
  if (v.type === 'checkbox') return v.checkbox ? 'Yes' : ''
  if (v.type === 'url') return v.url ?? ''
  if (v.type === 'number') return `${v.number ?? ''}`
  if (v.type === 'files')
    return (v.files ?? []).flatMap((f) => f.file?.url ?? f.external?.url ?? []).join('\n')
  const f = v.type === 'formula' ? v.formula : undefined
  return f && f.type !== 'date' ? `${f.string ?? f.number ?? (f.boolean ? 'Yes' : '')}` : null
}

/** Of several dates, the one a post goes out on: not the one its photos are due. */
const DAYS = [
  /publish|post|schedul|live/i,
  /^(date|day|when|time)/i,
  /^(?!.*(due|deadline|shoot))/i,
]
function dayOf(row: Row) {
  const dates = Object.entries(row.properties).filter(([, v]) => v.type === 'date')
  const rank = ([name]: [string, Value]) => DAYS.findIndex((x) => x.test(name)) + 1 || 9
  return dates.toSorted((a, b) => rank(a) - rank(b))[0]?.[1].date?.start ?? ''
}

const saidIn = (row: Row) =>
  Object.entries(row.properties).flatMap(([name, v]) => {
    const words = said(v)
    return words === null
      ? []
      : [{ name: v.type === 'status' ? 'Status' : name, type: v.type, words }]
  })

/** Out, or never to be, or long past: what is in its page is needed no more. */
const isOut = (row: Row) =>
  saidIn(row).some((x) => isOver(named(x.name), x.words)) ||
  Date.parse(dayOf(row)) < Date.now() - 30 * 24 * 60 * MINUTE

/** What a page says, as the posts of a thread: a divider begins the next. */
export function postsIn(markdown: string) {
  const posts = [{ text: '', files: [] as string[] }]
  // Who leaves lines empty has a new line where they have none. Else each is a paragraph.
  const spaced = markdown.includes('<empty-block')
  let code = false
  let before = ''
  for (const raw of markdown.split('\n')) {
    const post = posts.at(-1)!
    const line = raw.replace(/^\t+/, '')
    if (!code && line === '---') {
      if (post.text.trim() || post.files.length) posts.push({ text: '', files: [] })
      before = ''
      continue
    }
    const fence = line.startsWith('```')
    const words =
      code || fence
        ? line
        : line
            .replace(/(?<!\\)!\[(?:\\.|[^\]\\])*\]\((https?:[^\s)]+)\)/g, (_, url: string) => {
              post.files.push(url)
              return ''
            })
            .replace(/<video\b[^<>]*?\bsrc="([^"]+)"[^<>]*>.*?<\/video>/g, (_, url: string) => {
              post.files.push(url.replaceAll('&amp;', '&'))
              return ''
            })
            // Things beside the words.
            .replace(/<(file|pdf|audio|page|database)\b[^<>]*>.*?<\/\1>/g, '')
            .replace(/<br ?\/?>/g, '\n')
            .replace(/<mention-date\b[^<>]*?\bstart="([^"]+)"[^<>]*>/g, '$1')
            .replace(/(?<!\\)<[^<>]*>/g, '')
            .replace(/(?<!\\)\{(?:color|toggle)="[^{}]*\}$/, '')
            .trimEnd()
            .replace(/^- \[[ x]\] /, '- ')
            .replace(/(?<!\\)~~/g, '')
            .replace(/\\([\\*~`$[\]<>{}|^])/g, '$1')
            // A link that says only where it leads.
            .replace(/\[(https?:\/\/[^\s\]]+)\]\(\1\)/g, '$1')
    const empty = line.startsWith('<empty-block')
    if (!words.trim() && !code && !empty) continue
    const isItem = (x: string) => /^([-*>]|\d+\.) /.test(x)
    const close = spaced || code || (isItem(words) && isItem(before))
    post.text += (post.text && (close ? '\n' : '\n\n')) + words
    if (fence) code = !code
    before = words
  }
  return posts
    .map((p) => ({ ...p, text: p.text.replace(/\n{3,}/g, '\n\n').trim() }))
    .filter((p) => p.text || p.files.length)
}

/** What each page said, for a while: asking again for each of them every few minutes takes long. */
const read = new Map<string, { edited: string; at: number; markdown: string }>()

/** The name and the rows of a database, asked with a key of the person's own. */
export async function fromNotion(inst: Instance, id: string, key: string) {
  const ask = async (path: string, body?: object, tries = 4): Promise<any> => {
    const res = await inst.fetch(`${API}/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        'authorization': `Bearer ${key}`,
        'notion-version': '2026-03-11',
        'content-type': 'application/json',
      },
      body: body && JSON.stringify(body),
    })
    if (res.status === 429 && tries > 1) {
      await Bun.sleep(Math.min(+(res.headers.get('retry-after') ?? 1) || 1, 60) * 1000)
      return ask(path, body, tries - 1)
    }
    if (res.status === 401)
      throw new UserError(
        'Notion does not know this key. Copy it again, or make a new one there.',
        'FORBIDDEN',
      )
    // Not there, or not for this key; or the id of a page, where a database was asked for.
    if (/^(databases|blocks)/.test(path) && (res.status === 404 || res.status === 400)) return null
    return jsonOrThrow(res, 'Notion')
  }

  /** The databases on a page, when the link is one of that. */
  const onPage = async () => {
    const blocks: { id: string; type: string }[] =
      (await ask(`blocks/${id}/children?page_size=100`))?.results ?? []
    return blocks.filter((b) => b.type === 'child_database').map((b) => b.id)
  }

  const database = (of: string) => ask(`databases/${of}`)
  const rowsOf = async (source: string) => {
    const rows: Row[] = []
    for (let after: string | undefined; rows.length < MOST_ROWS;) {
      const page = await ask(`data_sources/${source}/query`, {
        page_size: 100,
        ...(after && { start_cursor: after }),
      })
      rows.push(...page.results.filter((r: { object: string }) => r.object === 'page'))
      if (!page.has_more) break
      after = page.next_cursor
    }
    return rows
  }

  const inPage = async (row: Row) => {
    const had = read.get(row.id)
    if (had?.edited === row.last_edited_time && Date.now() - had.at < 30 * MINUTE)
      return had.markdown
    const markdown: string = (await ask(`pages/${row.id}/markdown`)).markdown
    if (read.size > MOST_ROWS) read.clear()
    read.set(row.id, { edited: row.last_edited_time, at: Date.now(), markdown })
    return markdown
  }

  const cellsOf = async (row: Row) => {
    const title = plain(Object.values(row.properties).find((v) => v.type === 'title')?.title)
    const others = saidIn(row)
    const written = others.find(
      (x) => x.type === 'rich_text' && TEXT.test(named(x.name)) && x.words,
    )
    const [first, ...thread] = isOut(row) ? [] : postsIn(await inPage(row))
    const cells: [string, string][] = [
      ['Caption', written?.words || first?.text || title],
      ['Date', dayOf(row)],
      ['Media in it', first?.files.join('\n') ?? ''],
    ]
    // The words of a page beside a caption are notes, but its pictures are meant.
    if (!written)
      for (const [i, p] of thread.entries())
        cells.push([`Thread ${i + 2}`, p.text], [`Thread ${i + 2} image`, p.files.join('\n')])
    for (const { name, type, words } of others) {
      if (TEXT.test(named(name))) continue
      if (type !== 'files') cells.push([name, words])
      else if (!/thumb|cover|preview/i.test(name))
        cells.push([FILES.test(named(name)) ? name : `Media: ${name}`, words])
    }
    return new Map(cells)
  }

  try {
    let found = [await database(id)]
    if (!found[0]) found = await fewAtATime(await onPage(), database, 3)
    const sources = found.flatMap((d): { id: string; name: string }[] => d?.data_sources ?? [])
    if (!sources.length)
      throw new UserError(
        'Notion shows no database there to this key. In Notion, open the page with your plan, press ••• › Connections, and add the one you made.',
      )
    const tabs: Tab[] = []
    for (const source of sources) {
      const rows = await rowsOf(source.id)
      if (rows.filter((r) => !isOut(r)).length > MOST_PAGES)
        throw new UserError(
          `“${source.name}” has more than ${MOST_PAGES} rows that are not out yet. Give those that are a status such as Published.`,
        )
      const all = await fewAtATime(rows, cellsOf, 3)
      const heads = [...new Set(all.flatMap((r) => [...r.keys()]))]
      const lines = all.map((r) => heads.map((h) => r.get(h) ?? ''))
      tabs.push({ name: source.name, csv: unparse([heads, ...lines]) })
    }
    return { name: plain(found.find((d) => d)?.title) || sources[0].name, tabs }
  } catch (e) {
    throw e instanceof UserError ? e : new UserError(errMsg(e), 'BAD_REQUEST', undefined, e)
  }
}
