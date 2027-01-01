import { httpUrl } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublic, Unchanged, type Version } from '../../core/public-fetch'
import { oneLine } from '../../core/words'
import { cut } from '../platforms/count'
import { attr, money, pageText } from '../platforms/link-card'
import { decode, type OnAccount } from '../platforms/types'

/** What a blog, a podcast, a shop or any other place has: an article, or a post made on a channel. */
export type Article = { id: string; title: string; link: string; at: number } & Pick<
  OnAccount,
  'warning' | 'sensitive' | 'poll' | 'marked' | 'quoted' | 'names'
> & {
    /** How it starts, in plain words, and its categories as hashtags. */
    summary?: string
    tags?: string
    /** What a product costs. */
    price?: string
    /** Its number on Etsy. A newer product has a higher one. */
    number?: number
    /** Of an event: when and where it is, and when its post goes out. */
    when?: string
    place?: string
    goes?: Date
    /** All of it, as HTML, where its feed has that. */
    html?: string
    /** What the person must look at before a copy goes out. */
    note?: string
    /** The picture of a podcast's episode, or of a product. */
    picture?: string
    /** The first picture in its words, for when its page shows none to a server (Etsy). */
    image?: string
    /** The later posts of its thread. */
    thread?: string[]
    /** Its post, or each post of its thread, when they have photos or a video. */
    filesOf?: OnAccount[]
  }
/** The feeds a web page names: that of a category or a shop comes after those of the whole site. */
function namedFeeds(page: string, url: string) {
  const named = (page.match(/<link\b[^<>]*>/gi) ?? [])
    .filter((tag) => /^application\/(rss|atom)\+xml/i.test(attr(tag, 'type') ?? ''))
    .map((tag) => decode(attr(tag, 'href') ?? ''))
    .flatMap((at) => (at && URL.canParse(at, url) ? new URL(at, url).href : []))
  const own = named.find((at) => at.startsWith(`${url.replace(/\/?(?:\?.*)?$/, '')}/`))
  return { first: named.at(0), own: own === named.at(0) ? undefined : own }
}

/** What an article on WordPress names as its own feed: its comments. */
const isComments = (feed: string) => /<link>[^<]*#comment-/.test(feed)
/** With no comments yet, only this tells: a feed of articles names its language. */
const isNothing = (feed: string) => !/<(?:item|entry|language)[\s>]/.test(feed)

const PRODUCTS = '/products.json'
/** All that a shop sells, as Google's Merchant Center wants it. */
const MERCHANT = '/.well-known/merchant-center/rss.xml'
const isShop = (url: string) => url.includes(PRODUCTS) || url.endsWith(MERCHANT)
/** Where a site has its feed when its page does not say so. */
function guessed(page: string, url: string) {
  const { hostname, pathname } = new URL(url)
  const path = pathname.replace(/\/$/, '')
  if (hostname === 'medium.com') return `/feed${path}`
  // A project on GitHub: its releases.
  if (hostname === 'github.com') return `${path.split('/', 3).join('/')}/releases.atom`
  if (/(^|\.)etsy\.com$/.test(hostname)) return `${path}/rss`
  // A shop made with Shopify has a list of its products, and of each collection. Its page names only
  // the feed of its blog, if any.
  if (!path.startsWith('/blogs/') && /\/\/cdn\.shopify\.com\/|\/cdn\/shop\//.test(page))
    return `${/^\/collections\/[^/]+/.exec(path)?.[0] ?? ''}${PRODUCTS}?limit=${PER_PAGE}`
  if (page.includes('//themes.fourthwall.dev/')) return MERCHANT
  return `${path}/feed`
}

/** Reads a feed, or the feed that a web page names. */
export async function read(inst: Instance, address: string, since?: Version) {
  let url = address
  // Medium's pages turn a server away, but not its feeds: so one refused is looked at further too.
  let refused: Error | undefined
  let { text, version } = await get(inst, url, since).catch((e: Error) => {
    if (e instanceof Unchanged) throw e
    refused = e
    return none
  })
  if (!isFeed(text)) {
    const { first, own } = namedFeeds(text, url)
    const guess = guessed(text, url)
    const shop = isShop(guess) && guess
    const page = url
    for (const at of [own, shop, first, guess]) {
      if (!at || !URL.canParse(at, page)) continue
      url = new URL(at, page).href
      const got = await get(inst, url).catch((e: Error) => {
        if (at === first) refused = e
        return none
      })
      if (!isFeed(got.text) || isComments(got.text)) continue
      if (at === own && isNothing(got.text)) continue
      ;({ text, version } = got)
      break
    }
    if (!isFeed(text))
      throw refused ?? new Error('No feed found there. Enter the address of its RSS or Atom feed.')
  }
  try {
    return { url, version, ...(isShopify(text) ? productsIn(text, url) : parse(text, url)) }
  } catch {
    throw new Error('Its feed cannot be read: it is not valid RSS or Atom.')
  }
}

const MAX_BYTES = 5_000_000
/** For the products of a shop: read up to a part, they would be no list. */
const MAX_PRODUCTS = 20_000_000
const none: { text: string; version?: Version } = { text: '' }
async function get(inst: Instance, url: string, since?: Version) {
  const max = isShop(url) ? MAX_PRODUCTS : MAX_BYTES
  const file = await fetchPublic(inst, url, max, true, { withinMs: 30_000, since })
  const text = await pageText(file)
  const { version } = file
  if (isShopify(text)) return withMore(inst, url, text, version)
  if (file.size < max) return { text, version }
  // Thousands of podcast episodes: the newest come first, so it is read up to the last whole one.
  const [whole, last] = /^[^]*<\/(item|entry)>/.exec(text) ?? [text]
  return { text: whole + (last === 'entry' ? '</feed>' : '</channel></rss>'), version }
}

const isFeed = (text: string) =>
  /<(?:rss|feed|rdf:RDF)[\s>]/.test(text.slice(0, 5000)) || isShopify(text)
const isShopify = (text: string) => /^\s*\{\s*"products"\s*:/.test(text)

const PER_PAGE = 250
/** So many products are read: a shop does not say in which order they come. */
const MAX_PAGES = 4
/** The next pages of a shop's products are read along. */
async function withMore(inst: Instance, url: string, text: string, version: Version) {
  const list = (t: string): Product[] => {
    try {
      return JSON.parse(t).products
    } catch {
      throw new Error('The products of this shop cannot be read.')
    }
  }
  const all = list(text)
  for (let page = 2; page <= MAX_PAGES && all.length === (page - 1) * PER_PAGE; page++) {
    const next = await fetchPublic(inst, `${url}&page=${page}`, MAX_PRODUCTS, true)
    all.push(...list(await next.text()))
  }
  // The version is that of the first page.
  return all.length < PER_PAGE ? { text, version } : { text: JSON.stringify({ products: all }) }
}

/** The products of a shop made with Shopify, the newest first. */
function productsIn(text: string, url: string) {
  const { origin, hostname } = new URL(url)
  const { products } = JSON.parse(text) as { products: Product[] }
  const articles = products.map((p): Article => {
    const it = { description: p.body_html ?? '', category: p.product_type ?? '' }
    return {
      id: String(p.id),
      title: cut(oneLine(p.title), 300),
      summary: summary(it, p.title, new Set()),
      tags: hashtags(it),
      link: `${origin}/products/${p.handle}`,
      at: Date.parse(p.published_at ?? '') || 0,
      picture: p.images?.[0]?.src,
    }
  })
  return {
    title: hostname.replace(/^www\./, ''),
    site: origin,
    articles: articles.toSorted((a, b) => b.at - a.at),
  }
}
type Product = {
  id: number
  title: string
  handle: string
  body_html?: string | null
  product_type?: string
  published_at?: string | null
  images?: { src: string }[]
}

type El = Bun.XML.Value | Bun.XML.Value[] | undefined
const many = (v: El) => (v === undefined ? [] : Array.isArray(v) ? v : [v])
const child = (v: El, name: string): El => {
  const [el] = many(v)
  return typeof el === 'object' ? el[name] : undefined
}
/** An element's own words. */
const own = (v: El): string => {
  const [el] = many(v)
  const text = typeof el === 'object' ? el['#text'] : el
  return typeof text === 'string' ? text.trim() : ''
}
/** A title in plain words: feeds hold HTML in it. */
const plain = (v: El) =>
  oneLine(decode(own(v).replace(/<\/?(?:a|b|br|code|em|i|span|strong|sub|sup)\b[^<>]*>/gi, '')))

const words = (html: string) =>
  oneLine(
    decode(
      html.replace(/<\/?(?:p|br|div|li|h\d)\b[^<>]*>/gi, ' ').replace(/<\/?[a-z][^<>]*>/gi, ''),
    ),
  )

/**
 * What an article says, without the line that a blog puts under each, in any language: "The post X
 * appeared first on Y", "Read more". It is short and begins with a link to the article itself.
 * `whole`: a "Read more" under an article is the way to the rest of it, so it stays.
 */
function said(it: El, name: string, whole = false) {
  const html = own(child(it, name)).trimEnd()
  const at = html.lastIndexOf('<p')
  const last = html.slice(at)
  const to = /^<p\b[^<>]*>[^<>]{0,60}<a\b([^<>]*)>/i.exec(last)?.[0]
  // Without what counts the clicks; "?p=12" is an article.
  const bare = (link: string) => link.replace(/(?:\?(?!p=)|#).*$/s, '')
  const link = bare(linkOf(it))
  const isLine =
    at > 0 &&
    !!to &&
    (!whole || last.match(/<a\b/gi)!.length > 1) &&
    last.length < 2000 &&
    words(last.replace(/<a\b[^]*?<\/a>/gi, '')).length < 150 &&
    link.startsWith('http') &&
    bare(decode(attr(to.slice(to.indexOf('<a')), 'href') ?? '')) === link
  return isLine ? html.slice(0, at) : html
}

/** The words of an article with no title: a short note, as Mastodon's and micro.blog's feeds have. */
const note = (it: El) =>
  ['description', 'summary', 'content'].map((n) => words(said(it, n))).find(Boolean) ?? ''

/** The words of the article itself, where a feed says nothing else of it, as Medium's, or of a video on YouTube. */
const inside = (it: El) =>
  words(
    said(it, 'content:encoded')
      // The start is enough.
      .slice(0, 20_000)
      .replace(/<(figure|h\d|iframe|script|style|table)\b(?:[^]*?<\/\1>|[^]*$)/gi, ' '),
  ) || words(own(child(child(it, 'media:group'), 'media:description')))

const sentences = (text: string) => text.split(/(?<=[.!?…])\s+/)

/** The link to the rest at the end, which a post has of its own. */
const MORE =
  /(?<=[.!?…\])])\s*(?:read (?:more|on|the (?:full|rest)\b.{0,80})|(?:continue|keep) reading(?: (?:here|more|on medium|the (?:full|rest|main|whole|article|story|post)\b.{0,80})| ?["“‘«].{0,200}| .{0,200}[→»›])?|weiterlesen|mehr lesen|lire la suite|en savoir plus|leer más|seguir leyendo|ler mais|leggi tutto|continua a leggere|lees (?:meer|verder)|czytaj (?:więcej|dalej)|baca selengkapnya|đọc (?:thêm|tiếp)|xem thêm|devamını oku)\s*[»›→>.…]*$/i

/**
 * The start of an article, up to a whole word, without its title, the line WordPress puts under it,
 * and what its site says in each.
 */
function summary(it: El, title: string, same: Set<string>) {
  const start = (note(it) || inside(it))
    .replace(/\s*The (?:post|article) .{1,300} (?:appeared first on|first appeared on) .*$/, '')
    .replace(MORE, '')
  const own = sentences(start).filter((s) => !same.has(s.replaceAll(title, '')))
  // Products of a shop may all have the same words, and no others.
  let all = own.length ? own.join(' ') : start
  const rest = all.slice(title.length)
  // "New York" may also begin "New York City opened a park."
  const sure = /^[:.!?]/.test(rest) || /[.!?]$/.test(title) || title.split(' ').length > 3
  if (
    sure &&
    all.toLowerCase().startsWith(title.toLowerCase()) &&
    /^[:.!?]? [\p{Lu}\p{N}]/u.test(rest)
  )
    all = rest.replace(/^[:.!?]? /, '')
  const short = cut(all, 200)
  // A blog may have shortened it itself: "[…]".
  const end = short === all ? /\s*(?:\[(?:…|\.\.\.)\]|…|\.\.\.)$/ : /\s+\S*$/
  if (short === all && !end.test(all)) return all
  const some = short.replace(end, '')
  return some && `${some}…`
}

/** How a blog ends what it shortened. */
const SHORTENED =
  /\[(?:…|\.{3}|&hellip;|&#8230;)\]|(?:…|\.{3}|&hellip;|&#8230;)\s*(?:<[^<>]*>\s*)*$/

/** The whole article, where its feed has it: what is only a description must be long to be that. */
function html(it: El) {
  const all = said(it, 'content:encoded', true) || said(it, 'content', true)
  const some = all || said(it, 'description', true) || said(it, 'summary', true)
  return /<\w/.test(some) && (all || (some.length > 1500 && !SHORTENED.test(some)))
    ? some
    : undefined
}

function imageIn(it: El) {
  const html = own(child(it, 'content:encoded')) || own(child(it, 'description'))
  // One a pixel wide only counts who reads it.
  const img = html.match(/<img\b[^<>]*>/gi)?.find((x) => !/\s(?:width|height)=["']?[01]\b/i.test(x))
  const src = attr(img ?? '', 'src')
  return src && httpUrl(decode(src)) ? decode(src) : undefined
}

/** The first five categories of an article as hashtags: "Sour dough" is #SourDough. */
function hashtags(it: El) {
  const names = [...many(child(it, 'category')), ...many(child(it, 'dc:subject'))].map(
    (c) => own(child(c, '@label')) || own(child(c, '@term')) || own(c),
  )
  const tags = names
    .filter((n) => n && n !== 'Uncategorized')
    .map((n) => decode(n).match(/[\p{L}\p{M}\p{N}]+/gu) ?? [])
    .map((ws) =>
      ws.length > 1 ? ws.map((w) => w[0].toUpperCase() + w.slice(1)).join('') : (ws[0] ?? ''),
    )
    .filter((t) => /\p{L}/u.test(t))
  return [...new Map(tags.map((t) => [t.toLowerCase(), `#${t}`])).values()].slice(0, 5).join(' ')
}

/** A feed with what only HTML has, as browsers and readers take it: a "&bull;" or an "&" alone. */
const mended = (text: string) =>
  text.replace(/<!\[CDATA\[[^]*?\]\]>|&(#?\w+;)?/g, (all, name) => {
    if (all[0] === '<' || /^(?:#|(?:amp|lt|gt|quot|apos);)/.test(name)) return all
    return name ? decode(all).replace(/^&/, '&amp;') : '&amp;'
  })

/** XHTML in an Atom feed is read as the HTML it is. */
function xhtmlAsText(feed: string) {
  let out = ''
  let at = 0
  for (const m of feed.matchAll(/<(content|summary)\b[^<>]*\stype=["']xhtml["'][^<>]*(?<!\/)>/g)) {
    if (m.index < at) continue
    const from = m.index + m[0].length
    const end = feed.indexOf(`</${m[1]}>`, from)
    if (end < 0) break
    const html = feed.slice(from, end).replaceAll(']]>', ']]]]><![CDATA[>')
    out += `${feed.slice(at, from)}<![CDATA[${html}]]>`
    at = end
  }
  return out + feed.slice(at)
}

/** The page of a feed or an article. RSS has the link as words; Atom has several, with their use. */
function linkOf(v: El) {
  const page = many(child(v, 'link')).find((l) => ['', 'alternate'].includes(own(child(l, '@rel'))))
  return own(page) || own(child(page, '@href'))
}

/** Without what says that a reader came from the feed: those of a post do not. */
const noSource = (link: string) =>
  link.replace(/(?<=[?&])(?:utm_\w+=|source=rss)[^&#]*&?/g, '').replace(/[?&](?=#|$)/, '')

/** Whether the lower price of a product counts today: it can be for some days only ("from/to"). */
function onSale(it: El) {
  const [from, to] = own(child(it, 'sale_price_effective_date')).split('/').map(Date.parse)
  return !(from > Date.now() || to < Date.now())
}

/** An RSS or Atom feed's name, and its articles with the newest first. */
function parse(text: string, url: string) {
  const said = xhtmlAsText(text.trim())
    // A list of products for Google names everything in its own way.
    .replace(/<(\/?)g:(?=\w)/g, '<$1')
  let doc: Record<string, Bun.XML.Value>
  try {
    doc = Bun.XML.parse(said)
  } catch {
    doc = Bun.XML.parse(mended(said))
  }
  const [root] = Object.values(doc)
  const top = child(root, 'channel') ?? root
  const all = [child(top, 'item'), child(root, 'item'), child(root, 'entry')].flatMap(many)
  // There each size and colour of a product is one: the first is enough.
  const group = (it: El) => own(child(it, 'item_group_id'))
  const had = new Set<string>()
  const items = all.filter((it) => {
    const of = group(it)
    return !of || (!had.has(of) && had.add(of))
  })
  const site = linkOf(top)
  const art = (v: El) => own(child(child(v, 'itunes:image'), '@href'))
  // What most of them say: "Become a member today".
  const often = new Map<string, number>()
  for (const s of items.flatMap((it) => {
    const title = plain(child(it, 'title'))
    return [...new Set(title ? sentences(note(it)).map((x) => x.replaceAll(title, '')) : [])]
  }))
    often.set(s, (often.get(s) ?? 0) + 1)
  const same = new Set([...often].flatMap(([s, n]) => (n > 2 && n * 2 > items.length ? [s] : [])))
  const articles = items.map((it): Article => {
    const id = (group(it) && `product ${group(it)}`) || own(child(it, 'guid') ?? child(it, 'id'))
    const enclosed = child(it, 'enclosure')
    const file = own(child(enclosed, '@type'))
    const episode = /^(audio|video)\//.test(file)
    const link =
      linkOf(it).replace(/\?ref=rss$/, '') ||
      (/^https?:/.test(id) ? id : '') ||
      // Many podcasts have no page for each episode: the show's own.
      (episode ? site : '')
    const at = ['pubDate', 'published', 'updated', 'dc:date'].map((n) => own(child(it, n)))
    // Etsy puts the price before the words, and the shop behind the title.
    const etsy = own(child(it, 'description')).match(/<p class="price">([^<>]{1,30})<\/p>/)?.[1]
    const cost = etsy ?? ((onSale(it) && own(child(it, 'sale_price'))) || own(child(it, 'price')))
    const [, amount = '', currency = ''] = cost.match(/^([\d.,]+) ([A-Z]{3})$/) ?? []
    const named = plain(child(it, 'title'))
    const title = etsy ? named.replace(/ by \w+$/, '') : named
    const about = title && summary(it, title, same)
    const number = Number(/^https:\/\/www\.etsy\.com\/listing\/(\d+)/.exec(link)?.[1])
    return {
      // By its link as the feed has it, or all would be new.
      id: id || link,
      number: number || undefined,
      title: cut(title || note(it), 300),
      // The words of one with no title are its title.
      summary: etsy ? about.replace(etsy, '').trim() : about,
      price: amount ? money(amount, currency, own(child(top, 'language')) || undefined) : undefined,
      tags: hashtags(it),
      html: html(it),
      link: link && URL.canParse(link, url) ? noSource(new URL(link, url).href) : '',
      at: Date.parse(at.find(Boolean) ?? '') || 0,
      picture: (episode && (art(it) || art(top))) || undefined,
      image:
        own(child(it, 'image_link')) ||
        (file.startsWith('image/') && own(child(enclosed, '@url'))) ||
        imageIn(it),
    }
  })
  return {
    title: cut(plain(child(top, 'title')), 80) || new URL(url).host,
    site: URL.canParse(site, url) ? new URL(site, url).href : url,
    articles: articles.filter((a) => a.title || a.link).toSorted((a, b) => b.at - a.at),
  }
}
