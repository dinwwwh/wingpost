import { decode } from './types'

export type LinkCard = {
  url: string
  host: string
  title: string
  description: string
  image: string | null
}

type Get = (
  url: string,
  maxBytes: number,
) => Promise<{ bytes: Uint8Array<ArrayBuffer>; type: string | null }>

/**
 * Reads the page a link points to, and its picture when it has one that is an image. Null when the
 * page says nothing about itself. A picture that cannot be read is left out, never the card.
 */
export async function loadCard(get: Get, url: string) {
  const card = readCard(new TextDecoder().decode((await get(url, 1_000_000)).bytes), url)
  if (!card) return null
  const pic = card.image ? await get(card.image, 1_000_000).catch(() => null) : null
  return {
    card,
    pic: pic?.type?.startsWith('image/') ? { bytes: pic.bytes, type: pic.type } : null,
  }
}

/** What a page says about itself for a link card: og: tags, else the <title>. Null when it says nothing. */
function readCard(page: string, url: string): LinkCard | null {
  const meta = (name: string) => {
    for (const tag of page.match(/<meta\b[^>]*>/gi) ?? []) {
      // A value ends at its own quote: "Don't miss" keeps its apostrophe.
      const attr = (a: string) => {
        const m = tag.match(new RegExp(`\\b${a}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'))
        return m ? (m[1] ?? m[2]) : undefined
      }
      const key = (attr('property') ?? attr('name'))?.toLowerCase()
      if (key === name) return decode(attr('content') ?? '').trim()
    }
    return ''
  }
  const title =
    meta('og:title') || decode(page.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? '').trim()
  const description = meta('og:description') || meta('description')
  if (!title && !description) return null
  let image: string | null = null
  try {
    const img = meta('og:image')
    if (img) image = new URL(img, url).toString()
  } catch {}
  return {
    url,
    host: new URL(url).host.replace(/^www\./, ''),
    title: title.slice(0, 300),
    description: description.slice(0, 1000),
    image: image && /^https?:/.test(image) ? image : null,
  }
}
