// The words and photos of a Google Doc that anyone with its link can open.
import type { Actor } from '../../core/auth/provider'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublic } from '../../core/public-fetch'
import { fromHtml } from '../from-html'
import { MAX_ALT } from '../platforms/count'
import { googleDoc } from '../sheet-link'
import { upload } from './media'

const MAX = 50_000_000
/** More than any post takes. */
const MOST_PHOTOS = 20

/** In `text`, "[photo 2]" stands where the second of `media` was. `left`: photos that could not come along. */
export async function fromDoc(inst: Instance, actor: Actor, link: string) {
  const at = googleDoc(link)
  if (!at) throw new UserError('This is not the link of a Google Doc.')
  const doc = await fetchPublic(inst, at, MAX).catch(() => null)
  // Of one that is not shared, Google shows the page to sign in, or none.
  if (!doc?.type.startsWith('text/x-markdown'))
    throw new UserError(
      'Google does not give this document. In Google Docs, press Share, pick “Anyone with the link”, and try again.',
    )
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
