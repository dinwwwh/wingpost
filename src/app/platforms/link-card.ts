import type { PublicFile } from '../../core/public-fetch'
import { known } from '../languages'
import { cut } from './count'
import { decode } from './types'

export type LinkCard = {
  url: string
  host: string
  title: string
  description: string
  image: string | null
  /** The records on Bluesky's network that an article and its blog say they are (standard.site). */
  records?: string[]
}

type Get = (url: string, maxBytes: number, cut?: boolean) => Promise<PublicFile>

/**
 * Reads the page a link points to (its first 3 MB: the head says what a card needs, and on Google
 * Play that is 1 MB long), and its picture when it has one that is an image, made smaller when over
 * 1 MB (Bluesky's limit) as bsky.app does, or a JPEG when of another type than JPEG, PNG or GIF.
 * Null when the page says nothing about itself. A picture that cannot be read is left out, never
 * the card.
 */
export async function loadCard(get: Get, url: string) {
  const card = (await askSite(get, url)) ?? (await readPage(get, url))
  if (!card) return null
  const load = async (at?: string | null) =>
    at ? await get(at, 10_000_000).catch(() => null) : null
  // YouTube names a small picture with black bars. Most videos have a large one without.
  const large = /\/\/i\.ytimg\.com\//.test(card.image ?? '')
    ? card.image!.replace(/\/hq(\w+\.)/, '/maxres$1')
    : null
  const pic = (await load(large)) ?? (await load(card.image))
  if (!pic?.type.startsWith('image/')) return { card, pic: null }
  // LinkedIn takes only JPEG, PNG and GIF: a WebP, AVIF or SVG goes as a JPEG copy.
  const fits = pic.size <= 1_000_000 && /^image\/(jpeg|png|gif)\b/.test(pic.type)
  return { card, pic: fits ? pic : await smaller(pic) }
}

/**
 * Sites that show a server a wall instead of the page (a robot check, a sign-in, and in Europe
 * YouTube's question about cookies), and where they tell about a link.
 */
const SITES: [RegExp, string][] = [
  [/^(?:(?:www|m|music)\.)?youtube\.com$|^youtu\.be$/, 'https://www.youtube.com/oembed?url='],
  [/^(?:www\.)?tiktok\.com$/, 'https://www.tiktok.com/oembed?url='],
  [/^(?:(?:www|old)\.)?reddit\.com$/, 'https://www.reddit.com/oembed?url='],
]

/** What one of `SITES` says about a video or a post there. Null for any other page. */
async function askSite(get: Get, url: string): Promise<LinkCard | null> {
  const { hostname } = new URL(url)
  const at = SITES.find(([host]) => host.test(hostname))?.[1]
  if (!at) return null
  const said: any = await get(at + encodeURIComponent(url), 100_000)
    .then((r) => r.json())
    .catch(() => null)
  if (!said?.title || typeof said.title !== 'string') return null
  return cardOf(url, said.title, said.author_name ?? '', said.thumbnail_url ?? '')
}

/** The picture a page shows of itself: of a product, an article, a photo. Of a video, none. */
export async function pagePicture(get: Get, url: string) {
  const page = await get(url, 3_000_000, true)
  const text = await pageText(page)
  const isVideo = /<meta\b[^<>]*["']video\.\w+["']/i.test(text)
  return isVideo ? null : (await readPage(get, url, page, text))?.image
}

async function readPage(get: Get, url: string, page?: PublicFile, text?: string) {
  page ??= await get(url, 3_000_000, true)
  text ??= await pageText(page)
  // A picture's link is read from the page it is on, after any redirect.
  const card = readCard(text, url, page.url)
  if (!card || card.image) return card
  // A plain WordPress names the picture of an article only here (oEmbed).
  const more = (text.match(/<link\b[^<>]*>/gi) ?? []).find(
    (tag) => attr(tag, 'type')?.toLowerCase() === 'application/json+oembed',
  )
  const at = decode(more ? (attr(more, 'href') ?? '') : '')
  if (!at || !URL.canParse(at, page.url)) return card
  const said: any = await get(new URL(at, page.url).href, 100_000)
    .then((r) => r.json())
    .catch(() => null)
  const { image } = cardOf(url, '', '', String(said?.thumbnail_url ?? ''), page.url)
  return { ...card, image }
}

/** A JPEG of the picture under 1 MB, or null if it cannot be read. */
export async function smaller(pic: Blob): Promise<Blob | null> {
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

/** What a page says in its <meta> tags, by name. */
function metaOf(page: string) {
  // A tag ends at the next "<" too: a page of unclosed tags is read in one pass, not one per tag.
  const tags = page.match(/<meta\b[^<>]*>/gi) ?? []
  return (name: string) => {
    for (const tag of tags) {
      const key = (attr(tag, 'property') ?? attr(tag, 'name'))?.toLowerCase()
      if (key === name) return decode(attr(tag, 'content') ?? '').trim()
    }
    return ''
  }
}

/** What a product costs, where its page says so, as its language writes it: "$29", "29,90 €". */
export function priceIn(page: string) {
  const meta = metaOf(page)
  const amount =
    meta('product:price:amount') ||
    meta('og:price:amount') ||
    page.match(/"price"\s*:\s*"?(\d[\d.,]*)/)?.[1]
  const currency =
    meta('product:price:currency') ||
    meta('og:price:currency') ||
    page.match(/"priceCurrency"\s*:\s*"(\w{3})"/)?.[1]
  const lang = attr(page.match(/<html\b[^<>]*>/i)?.[0] ?? '', 'lang')
  return amount && currency ? money(amount, currency, lang) : undefined
}

export function money(amount: string, currency: string, lang?: string) {
  try {
    const as = new Intl.NumberFormat(known(lang), {
      style: 'currency',
      currency,
      trailingZeroDisplay: 'stripIfInteger',
    })
    // "1.299" is over a thousand, except where money has three decimals.
    const end = amount.match(/[.,](\d+)$/)?.[1] ?? ''
    const isPart = end.length !== 3 || as.resolvedOptions().maximumFractionDigits === 3
    const whole = isPart && end ? amount.slice(0, -end.length - 1) : amount
    const n = Number(`${whole.replace(/\D/g, '')}.${isPart ? end : ''}`)
    return n > 0 ? as.format(n) : undefined
  } catch {
    return undefined // a currency there is not
  }
}

/** What a site says to a server in the place of its page: a robot check, a sign-in, "X". No card is better. */
const WALL =
  /^(?:x|facebook|instagram|captcha|(?:just a moment|attention required|access denied|access to this page has been denied|(?:40[13]|429|503)(?: (?:forbidden|unauthorized|too many requests|service (?:temporarily )?unavailable))?|forbidden|are you (?:a )?(?:robot|human)|robot check|client challenge|challenge validation|bot (?:check|verification)|ddos-guard|you are being redirected|redirecting|sorry, you have been blocked|(?:vercel )?security (?:check|checkpoint|verification)|checking your browser|verify(?:ing)? (?:that )?you are (?:a )?human|pardon our interruption|please wait|one more step|human verification|too many requests|log ?in|sign ?in|log in(?:to| to) (?:facebook|instagram)|facebook [–-] log in or sign up)[\s.!?…]*(?:[|•·–-].*)?)$/i

const titleOf = (page: string, meta = metaOf(page)) =>
  meta('og:title') || decode(page.match(/<title[^<>]*>([^<]*)<\/title>/i)?.[1] ?? '').trim()
/** What a page calls itself, or ''. */
export const titleIn = (page: string) => titleOf(page)

/** What a page says about itself for a link card: og: tags, else the <title>. Null when it says nothing. */
function readCard(page: string, url: string, base = url): LinkCard | null {
  const meta = metaOf(page)
  const title = titleOf(page, meta)
  const description = meta('og:description') || meta('description')
  if ((!title && !description) || WALL.test(title)) return null
  const records = (page.match(/<link\b[^<>]*>/gi) ?? [])
    .filter((tag) => /^site\.standard\.(document|publication)$/.test(attr(tag, 'rel') ?? ''))
    .flatMap((tag) => attr(tag, 'href')?.match(/^at:\/\/\S+$/) ?? [])
  return { ...cardOf(url, title, description, meta('og:image'), base), records }
}

/** Some pages write their signs twice over: "&amp;nbsp;". */
const clean = (words: string) =>
  /&(?:nbsp|amp|quot|apos|lt|gt|#\d+);/.test(words) ? decode(words) : words

function cardOf(url: string, title: string, about = '', img = '', base = url): LinkCard {
  const image = img && URL.canParse(img, base) ? new URL(img, base).href : null
  return {
    url,
    host: new URL(url).host.replace(/^www\./, ''),
    // Whole characters: an emoji is not cut in half.
    title: cut(clean(title), 300),
    description: cut(clean(about), 1000),
    image: image?.match(/^https?:/) ? image : null,
  }
}
