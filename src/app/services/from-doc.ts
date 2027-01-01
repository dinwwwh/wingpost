// The words and photos of a Google Doc that anyone with its link can open.
import { unparse } from 'papaparse'

import type { Actor } from '../../core/auth/provider'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublic } from '../../core/public-fetch'
import { fromHtml } from '../from-html'
import { cut, MAX_ALT } from '../platforms/count'
import { decode } from '../platforms/types'
import { isLink } from '../sheet'
import { googleDoc } from '../sheet-link'
import { type Cell, cellIn, tableRows } from '../table'
import { nameIn, upload } from './media'

const MAX = 50_000_000
const NOT_SHARED =
  'Google does not give this document. In Google Docs, press Share, pick “Anyone with the link”, and try again.'
/** More than any post takes. */
const MOST_PHOTOS = 20

/** In `text`, "[photo 2]" stands where the second of `media` was. `left`: photos that could not come along. */
export async function fromDoc(inst: Instance, actor: Actor, link: string) {
  const at = googleDoc(link)
  if (!at) throw new UserError('This is not the link of a Google Doc.')
  const doc = await fetchPublic(inst, at, MAX).catch(() => null)
  // Of one that is not shared, Google shows the page to sign in, or none.
  if (!doc?.type.startsWith('text/x-markdown')) throw new UserError(NOT_SHARED)
  const pictures = new Map<string, Blob>()
  const words = (await doc.text())
    .replace(/\r\n/g, '\n')
    .replace(
      /^\[(image\d+)\]: <data:(image\/[^;>\n]+);base64,([^>\n]*)>$/gm,
      (_, id, type, data) => {
        pictures.set(id, new Blob([Buffer.from(data, 'base64')], { type }))
        return ''
      },
    )
    // To a place in the document itself.
    .replace(/(?<!!)\[((?:\\.|[^[\]\\\n])*)\]\(#[^)\s]*\)/g, '$1')
  // Three times what an article may have.
  if (words.length > 210_000) throw new UserError('This document is too long for a post.')
  const media: Awaited<ReturnType<typeof upload>>[] = []
  let left = 0
  const numbers = new Map<string, number>()
  for (const [, alt, id] of words.matchAll(PICTURE)) {
    const picture = pictures.get(id)
    if (!picture || numbers.has(id)) continue
    try {
      if (media.length >= MOST_PHOTOS) throw new UserError('Too many')
      const name = `Photo ${numbers.size + 1}`
      const about = Array.from(alt.replace(/\\(.)/g, '$1')).slice(0, MAX_ALT).join('')
      media.push(await upload(inst, actor, new Response(picture), name, about))
      numbers.set(id, media.length)
    } catch (e) {
      if (!(e instanceof UserError)) throw e
      left++
      numbers.set(id, 0)
    }
  }
  // One alone on its line has a place there. The others only come along.
  const marked = words.replace(PICTURE, (all, _, id: string, from: number) => {
    const n = numbers.get(id)
    const alone =
      /(^|\n) *$/.test(words.slice(Math.max(0, from - 20), from)) &&
      /^ *(\n|$)/.test(words.slice(from + all.length, from + all.length + 20))
    return n && alone ? `\n\n\uFDD5${n}\uFDD5\n\n` : ''
  })
  const text = fromHtml(Bun.markdown.html(marked), 'about:blank')
    .replace(/\s*\uFDD5(\d+)\uFDD5\s*/g, '\n\n[photo $1]\n\n')
    .trim()
  if (!text && !media.length) throw new UserError('This document is empty.')
  return { text, media, left }
}
const PICTURE = /!\[((?:\\.|[^[\]\\\n])*)\]\[(image\d+)\]/g

/** The tables of a Google Doc. Those with the same heads, as one for each week, are one. */
export async function tablesOfDoc(inst: Instance, link: string) {
  const doc = await fetchPublic(inst, googleDoc(link, 'html')!, MAX).catch(() => null)
  if (!doc?.type.startsWith('text/html') || !doc.disposition) throw new UserError(NOT_SHARED)
  const tables = tablesIn((await doc.text()).replace(/"data:image\/[^"]*"/g, '""'))
  if (!tables.length)
    throw new UserError(
      'There is no table in this document. A plan needs one, with a row for each post.',
    )
  const tabs = new Map<string, { name: string; rows: string[][] }>()
  for (const { title, rows } of tables) {
    const heads = JSON.stringify(rows[0].map((c) => c.words))
    const own = tabs.get(heads) ?? { name: cut(title, 100) || `Table ${tabs.size + 1}`, rows: [] }
    own.rows.push(...tableRows(title, rows))
    tabs.set(heads, own)
  }
  return {
    name: nameIn(doc.disposition).replace(/\.html$/i, ''),
    tabs: Array.from(tabs.values(), ({ name, rows }) => ({ name, csv: unparse(rows) })),
  }
}

/** The tables in the HTML that Google makes of a document, each with the words right above it. */
function tablesIn(html: string) {
  const tables: { title: string; rows: Cell[][] }[] = []
  let above = ''
  let words = ''
  let deep = 0
  let cell: { words: string; link?: string }[] | undefined
  const say = (more: string, link?: string) => {
    const last = cell?.at(-1)
    if (last && last.link === link) last.words += more
    else if (cell) cell.push({ words: more, link })
    else words += more
  }
  let link: string | undefined
  new HTMLRewriter()
    .on('table', {
      element(el) {
        if (!deep++) tables.push({ title: above, rows: [] })
        el.onEndTag(() => {
          if (!--deep) above = words = ''
        })
      },
    })
    .on('tr', {
      element() {
        if (deep === 1) tables.at(-1)!.rows.push([])
      },
    })
    .on('td, th', {
      element(el) {
        if (deep !== 1) return
        const parts: NonNullable<typeof cell> = (cell = [])
        const own: Cell = {
          words: '',
          wide: Number(el.getAttribute('colspan')),
          high: Number(el.getAttribute('rowspan')),
        }
        tables.at(-1)!.rows.at(-1)?.push(own)
        el.onEndTag(() => {
          Object.assign(own, cellIn(parts.map((p) => ({ ...p, words: decode(p.words) }))))
          cell = undefined
        })
      },
    })
    .on('a', {
      element(el) {
        const to = decode(el.getAttribute('href') ?? '')
        // Google leads through a page of its own.
        const real = to.startsWith('https://www.google.com/url?')
          ? new URL(to).searchParams.get('q')
          : to
        link = real && isLink(real) ? real : undefined
        el.onEndTag(() => {
          link = undefined
        })
      },
    })
    .on('p, li, h1, h2, h3, h4, h5, h6', {
      element(el) {
        el.onEndTag(() => {
          say('\n')
          if (deep) return
          above = decode(words).replace(/\s+/g, ' ').trim() || above
          words = ''
        })
      },
      text: (t) => say(t.text, link),
    })
    .on('br', { element: () => say('\n') })
    // It is in the document alone, so the row says that one is missing.
    .on('img', { element: () => say(cell ? '[photo]' : '') })
    .transform(html)
  return tables.filter((t) => t.rows[0]?.length)
}
