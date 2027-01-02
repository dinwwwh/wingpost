// The words and photos of a Google Doc that anyone with its link can open.
import type { Actor } from '../../core/auth/provider'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublic } from '../../core/public-fetch'
import { fromHtml } from '../from-html'
import { IN_SHEET, isLink } from '../plan/columns'
import { googleDoc } from '../plan/links'
import { altIn, photoIn, type Photos, withAlt } from '../plan/photos'
import {
  addPart,
  type Cell,
  cellIn,
  type Part,
  struckClasses,
  type Table,
  tabsOf,
} from '../plan/table'
import { decode } from '../platforms/types'
import { nameIn, upload } from './media'

const MAX = 50_000_000
const NOT_SHARED =
  'Google does not give this document. In Google Docs, press Share, pick “Anyone with the link”, and try again.'
/** A file that Google makes of a document or sheet, or null where it gives none. */
export const fromGoogle = (inst: Instance, url: string) =>
  fetchPublic(inst, url, MAX).catch((e) => {
    if (!/too large/.test(errMsg(e))) return null
    throw new UserError(
      'With its pictures it is over 50 MB, too large for Wingpost to read. Make a copy with fewer pictures, and use its link.',
    )
  })

/** More than any post takes. */
const MOST_PHOTOS = 20

/** In `text`, "[photo 2]" stands where the second of `media` was. `left`: photos that could not come along. */
export async function fromDoc(inst: Instance, actor: Actor, link: string) {
  const at = googleDoc(link)
  if (!at) throw new UserError('This is not the link of a Google Doc.')
  const doc = await fromGoogle(inst, at)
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
    // The mark of a comment, "[a]", and links to a place in the document itself.
    .replace(/\[(?:\\.|[^[\]\\\n])*\]\(#cmnt[^)\s]*\)/g, '')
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
      const about = altIn(alt.replace(/\\(.)/g, '$1'))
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

/** The tables of a Google Doc. */
export async function tablesOfDoc(inst: Instance, link: string) {
  const doc = await fromGoogle(inst, googleDoc(link, 'html')!)
  if (!doc?.type.startsWith('text/html') || !doc.disposition) throw new UserError(NOT_SHARED)
  const photos: Photos = {}
  const { tables, words } = partsOf(
    (await doc.text()).replace(
      /"data:image\/([^";]*);base64,([^"]*)"/g,
      (_, type: string, data: string) => `"${photoIn(photos, Buffer.from(data, 'base64'), type)}"`,
    ),
  )
  const tabs = tabsOf(tables, words, photos)
  if (!tabs.length)
    throw new UserError(
      'There is no plan in this document. It needs a table with a row for each post, or posts below each other, each with “Date:” and “Caption:” in front.',
    )
  return { name: nameIn(doc.disposition).replace(/\.html$/i, ''), tabs }
}

/** The tables in the HTML that Google makes of a document, each with the words right above it, and all words outside them. */
function partsOf(html: string) {
  const tables: Table[] = []
  let above = ''
  let words = ''
  let deep = 0
  let cell: Part[] | undefined
  const outside: Part[] = []
  const say = (more: string, link?: string) => {
    if (cell) addPart(cell, { words: more, link, struck })
    else {
      words += more
      addPart(outside, { words: more, link, struck })
    }
  }
  // "c5", for words struck through.
  const lines = struckClasses(html)
  let struck = false
  let link: string | undefined
  let isMark = false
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
        const parts: Part[] = (cell = [])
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
        // The mark of a comment, "[a]", is not in the document.
        isMark = to.startsWith('#cmnt')
        el.onEndTag(() => {
          link = undefined
          isMark = false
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
      text(t) {
        if (!isMark) say(t.text, link)
      },
    })
    .on('span', {
      element(el) {
        struck = lines.some((name) => ` ${el.getAttribute('class')} `.includes(` ${name} `))
        el.onEndTag(() => {
          struck = false
        })
      },
    })
    .on('br', { element: () => say('\n') })
    .on('img', {
      element(el) {
        const src = el.getAttribute('src') ?? ''
        addPart(cell ?? outside, {
          words: ` ${src.startsWith('[photo') ? Bun.escapeHTML(withAlt(src, decode(el.getAttribute('alt') ?? ''))) : IN_SHEET} `,
        })
      },
    })
    .transform(html)
  const all = outside.map((p) => ({ ...p, words: decode(p.words) }))
  return { tables: tables.filter((t) => t.rows[0]?.length), words: cellIn(all).words }
}
