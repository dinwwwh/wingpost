import type { PublicFile } from '../../core/public-fetch'
import { cut } from './count'
import { decode } from './types'

export type LinkCard = {
  url: string
  host: string
  title: string
  description: string
  image: string | null
}

type Get = (url: string, maxBytes: number, cut?: boolean) => Promise<PublicFile>

/**
 * Reads the page a link points to (its first 1 MB: the head says what a card needs), and its
 * picture when it has one that is an image, made smaller when over 1 MB (Bluesky's limit) as
 * bsky.app does, or a JPEG when of another type than JPEG, PNG or GIF. Null when the page says nothing about itself. A picture that cannot be read is
 * left out, never the card.
 */
export async function loadCard(get: Get, url: string) {
  const page = await get(url, 1_000_000, true)
  // A picture's link is read from the page it is on, after any redirect.
  const card = readCard(await pageText(page), url, page.url)
  if (!card) return null
  const pic = card.image ? await get(card.image, 10_000_000).catch(() => null) : null
  if (!pic?.type.startsWith('image/')) return { card, pic: null }
  // LinkedIn takes only JPEG, PNG and GIF: a WebP, AVIF or SVG goes as a JPEG copy.
  const fits = pic.size <= 1_000_000 && /^image\/(jpeg|png|gif)\b/.test(pic.type)
  return { card, pic: fits ? pic : await smaller(pic) }
}

/** A JPEG of the picture under 1 MB, or null if it cannot be read. */
async function smaller(pic: Blob): Promise<Blob | null> {
  const src = await pic.bytes()
  for (const side of [1200, 800]) {
    const out = await new Bun.Image(src, { maxPixels: 60_000_000 })
      .resize(side, side, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 75 })
      .blob()
      .catch(() => null)
    if (out && out.size <= 1_000_000) return out
  }
  return null
}

/** A tag's attribute. A value ends at its own quote ("Don't miss" keeps its apostrophe), or unquoted at a space. */
export function attr(tag: string, name: string) {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i'))
  return m ? (m[1] ?? m[2] ?? m[3]) : undefined
}

/** The page as text, in the character set it says it uses (in its type, a <meta> or <?xml>), else UTF-8. */
export async function pageText(page: Blob) {
  const bytes = await page.bytes()
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4096))
  const charset =
    /charset=["']?([\w-]+)/i.exec(page.type)?.[1] ??
    /<(?:meta[^>]+charset|\?xml[^>]+encoding)=["']?([\w-]+)/i.exec(head)?.[1]
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(bytes)
  } catch {
    return new TextDecoder().decode(bytes) // a name it does not know
  }
}

/** What a page says about itself for a link card: og: tags, else the <title>. Null when it says nothing. */
function readCard(page: string, url: string, base = url): LinkCard | null {
  // A tag ends at the next "<" too: a page of unclosed tags is read in one pass, not one per tag.
  const tags = page.match(/<meta\b[^<>]*>/gi) ?? []
  const meta = (name: string) => {
    for (const tag of tags) {
      const key = (attr(tag, 'property') ?? attr(tag, 'name'))?.toLowerCase()
      if (key === name) return decode(attr(tag, 'content') ?? '').trim()
    }
    return ''
  }
  const title =
    meta('og:title') || decode(page.match(/<title[^<>]*>([^<]*)<\/title>/i)?.[1] ?? '').trim()
  const description = meta('og:description') || meta('description')
  if (!title && !description) return null
  let image: string | null = null
  try {
    const img = meta('og:image')
    if (img) image = new URL(img, base).toString()
  } catch {}
  return {
    url,
    host: new URL(url).host.replace(/^www\./, ''),
    // Whole characters: an emoji is not cut in half.
    title: cut(title, 300),
    description: cut(description, 1000),
    image: image && /^https?:/.test(image) ? image : null,
  }
}
