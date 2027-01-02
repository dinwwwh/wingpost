// A plan kept in Notion: the rows of a database as the cells of a spreadsheet, with what is in each page.
import { unparse } from 'papaparse'

import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import {
  ALT,
  FILE,
  FILES,
  isOver,
  LABELS,
  LINK_TO_IT,
  named,
  OUT,
  ROW,
  STATUS,
  TEXT,
  TICKED,
  WHERE,
} from '../plan/columns'
import type { Tab } from '../plan/excel'
import { ApiError, fewAtATime, jsonOrThrow } from '../platforms/types'

const API = 'https://api.notion.com/v1'
const MINUTE = 60_000
/** More than anyone plans. */
const MOST_ROWS = 5000
const MOST_PAGES = 500

type Words = { plain_text: string; annotations?: { strikethrough?: boolean } }[]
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
  relation?: { id: string }[]
  formula?: { type: string; string?: string | null; number?: number | null; boolean?: boolean }
}
type Row = { id: string; last_edited_time: string; properties: Record<string, Value> }

/** The names of rows in other databases, such as one with your channels. */
const names = new Map<string, { at: number; name: string }>()

const titleOf = (row: Pick<Row, 'properties'>) =>
  plain(Object.values(row.properties).find((v) => v.type === 'title')?.title)

/** Words struck through are taken out. */
const isKept = (w: Words[number]) => !w.annotations?.strikethrough
const plain = (words?: Words) =>
  (words ?? [])
    .filter(isKept)
    .map((w) => w.plain_text)
    .join('')

/** What a property says, or null for those that say nothing about a post, such as who made the row. */
function said(v: Value): string | null {
  if (v.type === 'rich_text') return plain(v.rich_text)
  if (v.type === 'select' || v.type === 'status') return v[v.type]?.name ?? ''
  if (v.type === 'multi_select') return (v.multi_select ?? []).map((x) => x.name).join(', ')
  if (v.type === 'checkbox') return v.checkbox ? 'Yes' : ''
  if (v.type === 'url') return v.url ?? ''
  if (v.type === 'number') return `${v.number ?? ''}`
  if (v.type === 'relation')
    return (v.relation ?? []).flatMap(({ id }) => names.get(id)?.name || []).join(', ')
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

type Rich = {
  plain_text: string
  href?: string | null
  annotations?: { bold?: boolean; italic?: boolean; code?: boolean; strikethrough?: boolean }
}
type File = { file?: { url: string }; external?: { url: string }; caption?: Rich[] }
type Block = { id: string; type: string; has_children?: boolean } & Record<string, any>

/** Words with their marks, as a post has them. */
const marked = (words: Rich[] = []) =>
  words
    .filter(isKept)
    .map(({ plain_text: text, href, annotations: a }) => {
      const mark = a?.code ? '`' : `${a?.bold ? '**' : ''}${a?.italic ? '_' : ''}`
      const link = href && /^https?:/.test(href) && !text.includes('://') ? href : ''
      if (!mark && !link) return text
      // On each line, and not around the spaces at its ends.
      return text.replace(/\S(?:.*\S)?/g, (x) => {
        const said = `${mark}${x}${mark === '**_' ? '_**' : mark}`
        return link ? `[${said}](${link})` : said
      })
    })
    .join('')

const START: Record<string, string> = {
  heading_1: '# ',
  heading_2: '## ',
  heading_3: '### ',
  heading_4: '#### ',
  bulleted_list_item: '- ',
  to_do: '- ',
  quote: '> ',
}
const isItem = (type?: string) => /_item$|^(to_do|quote)$/.test(type ?? '')

/** What a page says, as the posts of a thread: a divider begins the next. */
export function postsIn(blocks: Block[]) {
  const posts = [{ text: '', files: [] as { url: string; alt: string }[] }]
  const isEmpty = (b?: Block) => b?.type === 'paragraph' && !b.paragraph.rich_text?.length
  // Who leaves lines empty has a new line where they have none. Else each is a paragraph.
  const spaced = blocks.some(
    (b, i) => isEmpty(b) && i > 0 && blocks.slice(i).some((x) => !isEmpty(x)),
  )
  let before: string | undefined
  let n = 0
  for (const b of blocks) {
    const post = posts.at(-1)!
    const { type } = b
    const its = b[type] ?? {}
    n = type === 'numbered_list_item' ? n + 1 : 0
    if (type === 'divider') {
      if (post.text.trim() || post.files.length) posts.push({ text: '', files: [] })
      before = undefined
      continue
    }
    // A video may also be one on YouTube.
    const isPage = type === 'video' && its.external && !FILE.test(its.external.url.split('?')[0])
    if (type === 'image' || (type === 'video' && !isPage)) {
      const { file, external, caption }: File = its
      const url = file?.url ?? external?.url
      if (url) post.files.push({ url, alt: plain(caption) })
      continue
    }
    const said = marked(its.rich_text)
    const words =
      type === 'code'
        ? `\`\`\`\n${plain(its.rich_text)}\n\`\`\``
        : isPage || type === 'bookmark' || type === 'link_preview'
          ? (its.external?.url ?? its.url ?? '')
          : type === 'quote'
            ? said.replace(/^/gm, '> ')
            : said && `${n ? `${n}. ` : (START[type] ?? '')}${said}`
    if (!words && !(spaced && isEmpty(b))) continue
    const close = spaced || (isItem(type) && type === before)
    post.text += (post.text && (close ? '\n' : '\n\n')) + words
    before = type
  }
  return posts
    .map((p) => ({ ...p, text: p.text.replace(/\n{3,}/g, '\n\n').trim() }))
    .filter((p) => p.text || p.files.length)
}

/** What each page said, for a while: asking again for each of them every few minutes takes long. */
const read = new Map<string, { edited: string; at: number; blocks: Block[] }>()

function asker(inst: Instance, key: string) {
  const ask = async (
    path: string,
    body?: object,
    method = body ? 'POST' : 'GET',
    tries = 4,
  ): Promise<any> => {
    const res = await inst.fetch(`${API}/${path}`, {
      method,
      headers: {
        'authorization': `Bearer ${key}`,
        'notion-version': '2026-03-11',
        'content-type': 'application/json',
      },
      body: body && JSON.stringify(body),
    })
    if (res.status === 429 && tries > 1) {
      await Bun.sleep(Math.min(+(res.headers.get('retry-after') ?? 1) || 1, 60) * 1000)
      return ask(path, body, method, tries - 1)
    }
    if (res.status === 401)
      throw new UserError(
        'Notion does not know this key. Copy it again, or make a new one there.',
        'FORBIDDEN',
      )
    // Not there, or not for this key; or the id of a page, where a database was asked for.
    if (path.startsWith('databases/') && (res.status === 404 || res.status === 400)) return null
    return jsonOrThrow(res, 'Notion')
  }
  return ask
}

/** The name and the rows of a database, asked with a key of the person's own. */
export async function fromNotion(inst: Instance, id: string, key: string) {
  const ask = asker(inst, key)
  /** What is on a page, with what stands within each part of it. */
  const blocksOf = async (of: string, deep = 0): Promise<Block[]> => {
    const blocks: Block[] = []
    for (let after = ''; ;) {
      const page = await ask(`blocks/${of}/children?page_size=100${after}`)
      for (const b of page.results as Block[]) {
        blocks.push(b)
        if (b.has_children && deep < 4 && !b.type.startsWith('child_'))
          blocks.push(...(await blocksOf(b.id, deep + 1)))
      }
      if (!page.has_more) return blocks
      after = `&start_cursor=${page.next_cursor}`
    }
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

  /** Learns the names behind a relation that says where a row goes, or its labels. */
  const learn = async (rows: Row[]) => {
    const old = Date.now() - 24 * 60 * MINUTE
    const news = new Map<string, string>()
    for (const r of rows)
      for (const [name, { relation = [] }] of Object.entries(r.properties))
        if (WHERE.test(named(name)) || LABELS.test(named(name)))
          for (const { id } of relation)
            if ((names.get(id)?.at ?? 0) < old && !WHERE.test(named(news.get(id) ?? '')))
              news.set(id, name)
    await fewAtATime(
      [...news].slice(0, 200),
      async ([id, column]) => {
        const row = await ask(`pages/${id}`).catch((e) => {
          if (!(e instanceof ApiError) || e.status !== 404) throw e
          // Without its labels it may go out, but not elsewhere than it says.
          if (LABELS.test(named(column))) return null
          throw new UserError(
            `Notion does not show your key what “${column}” leads to. In Notion, open that database, press ••• › Connections, and add the one you made.`,
          )
        })
        if (row) names.set(id, { at: Date.now(), name: titleOf(row) })
      },
      3,
    )
  }

  const inPage = async (row: Row) => {
    const had = read.get(row.id)
    if (had?.edited === row.last_edited_time && Date.now() - had.at < 30 * MINUTE) return had.blocks
    const blocks = await blocksOf(row.id)
    if (read.size > MOST_ROWS) read.clear()
    read.set(row.id, { edited: row.last_edited_time, at: Date.now(), blocks })
    return blocks
  }

  const cellsOf = async (row: Row) => {
    const title = titleOf(row)
    const others = saidIn(row)
    const written = others.find(
      (x) => x.type === 'rich_text' && TEXT.test(named(x.name)) && x.words,
    )
    const posts = isOut(row) ? [] : postsIn(await inPage(row))
    const first = posts[0]
    const cells: [string, string][] = [
      ['Caption', written?.words || first?.text || title],
      ['Date', dayOf(row)],
    ]
    const ownAlt = others.some((x) => ALT.test(named(x.name)))
    // The words of a page beside a caption are notes, but its pictures are meant.
    for (const [i, p] of (written ? posts.slice(0, 1) : posts).entries()) {
      const at = i ? `Thread ${i + 1} ` : ''
      if (i) cells.push([at.trim(), p.text])
      cells.push([`${at}media in it`, p.files.map((f) => f.url).join('\n')])
      if (!ownAlt) cells.push([`${at}alt text in it`, p.files.map((f) => f.alt).join('||')])
    }
    for (const { name, type, words } of others) {
      if (TEXT.test(named(name))) continue
      if (type !== 'files') cells.push([name, words])
      else if (!/thumb|cover|preview/i.test(name))
        cells.push([FILES.test(named(name)) ? name : `Media (${name})`, words])
    }
    cells.push([ROW, row.id])
    return new Map(cells)
  }

  try {
    let found = [await database(id)]
    if (!found[0]) {
      const on = await blocksOf(id).catch(() => [])
      const ids = on.filter((b) => b.type === 'child_database').map((b) => b.id)
      found = await fewAtATime(ids, database, 3)
    }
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
      await learn(rows)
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

/** Says on a row that its post is out, where it has a status or a box for that, and a place for the link. */
export async function markOut(inst: Instance, key: string, row: string, link: string | null) {
  const ask = asker(inst, key)
  const { parent, properties }: { parent: any; properties: Row['properties'] } = await ask(
    `pages/${row}`,
  )
  const { properties: all } = await ask(`data_sources/${parent.data_source_id}`)
  const set: Record<string, object> = {}
  for (const [name, v] of Object.entries(properties)) {
    const { type } = v
    if (type === 'status' || (type === 'select' && STATUS.test(named(name)))) {
      const options: { name: string }[] = all[name]?.[type]?.options ?? []
      const out = options.find((o) => OUT.test(o.name))
      if (out) set[name] = { [type]: { name: out.name } }
    } else if (type === 'checkbox' && TICKED.test(named(name))) set[name] = { checkbox: true }
    else if (type === 'url' && !v.url && link && LINK_TO_IT.test(named(name)))
      set[name] = { url: link }
  }
  if (Object.keys(set).length) await ask(`pages/${row}`, { properties: set }, 'PATCH')
}
