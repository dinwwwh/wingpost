// What a blog wrote before, to share again: what its feed has, and the pages its sitemap names.
import { like } from 'drizzle-orm'
import { z } from 'zod'

import { errMsg, httpUrl, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublic } from '../../core/public-fetch'
import { loadCard } from '../platforms/link-card'
import { decode, uploadEach } from '../platforms/types'
import { posts } from '../schema'
import { all, type Feed, isBlog, pictures, postOf, titleOf } from './feeds'
import { type Article, read } from './read-feed'

/** So many are shown, and so many become posts at a time. */
const MOST = 10_000
export const AT_ONCE = 50
/** Parts of a sitemap that are read: each has up to 50,000 pages. */
const PARTS = 10
/** These have no sitemap of one person's pages. */
const NO_SITEMAP = /(^|\.)(youtube|github|medium|etsy)\.com$/

const feedOf = (inst: Instance, id: string) =>
  all(inst).find((f) => f.id === id && !f.from && !f.calendar)

/** The articles of a blog, the newest first, and which of them a post links to already. */
export async function list(inst: Instance, id: string) {
  const f = feedOf(inst, id)
  if (!f) throw new UserError('This is no longer in the list.', 'NOT_FOUND')
  const { articles, site } = await read(inst, f.url).catch((e) => {
    throw new UserError(errMsg(e))
  })
  // Of podcasts, all episodes may have the link of the show: once is enough.
  const known = new Set<string>()
  const inFeed = articles.filter(({ link }) => {
    const isNew = !!link && !known.has(plainLink(link))
    known.add(plainLink(link))
    return isNew
  })
  // Where its articles stand, such as /blog/: other pages are none. With a folder for nearly each
  // of them, there may be more such folders.
  const places = new Set(inFeed.map((a) => placeOf(a.link)))
  const isArticle = (link: string) => places.size * 3 > inFeed.length || places.has(placeOf(link))
  const pages = linksGoTo(inst, f).length
    ? (await pagesOf(inst, site)).filter((l) => isArticle(l) && !known.has(plainLink(l)))
    : []
  const shared = sharedOn(inst, new URL(site).hostname)
  return [
    ...inFeed.map(({ title, link, at }) => ({ title, link, at })),
    ...pages.map((link) => ({ title: titleIn(link), link, at: 0 })),
  ]
    .slice(0, MOST)
    .map((a) => ({ ...a, shared: shared.has(plainLink(a.link)) }))
}

/** A link only goes to these channels: a blog of yours copies whole articles, which a sitemap does not have. */
const linksGoTo = (inst: Instance, f: Feed) =>
  f.channels.filter((id) => !(f.whole && isBlog(inst, id)))

export const makeInput = z.object({
  id: z.string(),
  links: z
    .array(z.string().max(2000).refine(httpUrl, 'Enter a web address.'))
    .min(1, 'Pick at least one article.')
    .max(AT_ONCE, `Pick ${AT_ONCE} at most at a time.`),
  become: z.enum(['draft', 'queue']),
})
type Make = z.infer<typeof makeInput> & {
  /** Those its feed has are done. */
  rest?: true
}

/** Makes posts of them, one after another: each page is read for its title. */
export function make(inst: Instance, input: Make) {
  if (!feedOf(inst, input.id)) throw new UserError('This is no longer in the list.', 'NOT_FOUND')
  inst.jobs.enqueue('feeds.older', input)
  return { ok: true }
}

/** First all those its feed has, then one page at each run, so a restart goes on where it was. */
export async function makeNext(inst: Instance, { id, links, become, rest }: Make) {
  const f = feedOf(inst, id)
  if (!f) return
  const now = rest ? [await pageAt(inst, f, links[0])] : await fromFeed(inst, f, links)
  const pics = await pictures(inst, f, now)
  const done = new Set(now.map((a) => a.link))
  const left = links.filter((l) => !done.has(l))
  const to = rest ? linksGoTo(inst, f) : f.channels
  if (!to.length) return
  inst.db.transaction(() => {
    for (const a of now) postOf(inst, { ...f, channels: to }, a, become, pics.get(a))
    if (left.length) inst.jobs.enqueue('feeds.older', { id, links: left, become, rest: true })
  })
}

async function fromFeed(inst: Instance, f: Feed, links: string[]) {
  const got = await read(inst, f.url).catch(() => null)
  return got?.articles.filter((a) => links.includes(a.link)) ?? []
}

/** An article as its page says. One that cannot be read is a draft that says so. */
async function pageAt(inst: Instance, f: Feed, link: string): Promise<Article> {
  const a = { id: link, link, at: 0 }
  try {
    const get = (url: string, max: number, cut?: boolean) => fetchPublic(inst, url, max, cut)
    const said = (await loadCard(get, link))?.card
    if (!said?.title) return { ...a, title: titleIn(link) }
    return { ...a, title: withoutSite(said.title, titleOf(inst, f)), summary: said.description }
  } catch (e) {
    return { ...a, title: titleIn(link), note: `The article could not be read: ${errMsg(e)}` }
  }
}

/** "Sour dough | Ana's notes" is "Sour dough". */
const withoutSite = (title: string, site: string) => {
  const end = title.slice(-site.length - 3)
  return title.length > end.length && /^ [-|–—·•:] /.test(end) && end.slice(3) === site
    ? title.slice(0, -end.length)
    : title
}

/** The links in all posts to a site, without what makes no other page of them. */
function sharedOn(inst: Instance, host: string) {
  const rows = inst.db
    .select({ text: posts.text })
    .from(posts)
    .where(like(posts.text, `%${host.replace(/^www\./, '')}%`))
    .all()
  return new Set(
    rows.flatMap((p) => p.text.match(/https?:\/\/[^\s<>"')\]]+/gi) ?? []).map(plainLink),
  )
}
const plainLink = (link: string) => link.replace(/^https?:\/\/(?:www\.)?/i, '').replace(/\/$/, '')

/** Where a page stands: "blog" for /blog/sour-dough, "0000" for one in the folder of its year. */
function placeOf(link: string) {
  const [first, more] = new URL(link).pathname.split('/').filter(Boolean)
  return more ? first.replace(/\d/g, '0') : ''
}

/** What an address says of its article: "/2024/sour-dough.html" is "Sour dough". */
function titleIn(link: string) {
  const { pathname } = new URL(link)
  const last = pathname.split('/').filter(Boolean).at(-1) ?? ''
  const words = safe(last)
    .replace(/\.\w{2,5}$/, '')
    .replace(/[-_+\s]+/g, ' ')
    .trim()
  return /\p{L}/u.test(words) ? words[0].toUpperCase() + words.slice(1) : link
}
function safe(part: string) {
  try {
    return decodeURIComponent(part)
  } catch {
    return part
  }
}

/** Parts of a sitemap, and folders of a blog, that have no articles. */
const OTHER_PART =
  /[-_/](?:pages?|categor(?:y|ies)|tags?|authors?|users?|taxonomies|attachments?|images?|videos?|products?|collections?)(?:$|[-_.\d])/i
const OTHER_PAGE = /\/(?:page|categor(?:y|ies)|tags?|authors?)(?:\/|$)|\/\d{1,3}\/?$/i

/** The pages of a blog that its sitemap names. None: it has none, or it cannot be read. */
async function pagesOf(inst: Instance, site: string) {
  const { origin, hostname, pathname } = new URL(site)
  if (NO_SITEMAP.test(hostname)) return []
  const get = (url: string) =>
    fetchPublic(inst, url, 5_000_000, true)
      .then((r) => r.text())
      .catch(() => '')
  const named = (await get(`${origin}/robots.txt`)).matchAll(/^\s*sitemap:\s*(\S+)/gim)
  const tops = [...named].map((m) => m[1]).slice(0, PARTS)
  const home = `${origin}${pathname.replace(/\/$/, '')}/`
  const pages = async (sitemaps: string[]) => {
    const found: string[] = []
    // A sitemap may be a list of sitemaps, and those (of Jetpack) lists again.
    for (let deep = 0; deep < 3 && sitemaps.length; deep++) {
      const texts = await uploadEach(sitemaps.slice(0, PARTS), get)
      const isList = (t: string) => t.includes('<sitemapindex')
      found.push(...texts.filter((t) => !isList(t)).flatMap(locations))
      const parts = texts.filter(isList).flatMap(locations)
      const ofPosts = parts.filter((p) => !OTHER_PART.test(new URL(p).pathname))
      sitemaps = ofPosts.length ? ofPosts : parts
    }
    return found
      .filter((l) => `${plainLink(l)}/`.startsWith(plainLink(home)) && l !== home)
      .filter((l) => !OTHER_PAGE.test(new URL(l).pathname))
  }
  const found = await pages(tops.length ? tops : [`${origin}/sitemap.xml`])
  // A blog in a folder of a website may have a sitemap of its own there.
  const own = found.length || pathname === '/' ? found : await pages([`${home}sitemap.xml`])
  return [...new Set(own)]
}

/** The addresses in a sitemap, those changed last first. */
const locations = (xml: string) =>
  xml
    .split('<loc>')
    .slice(1)
    .map((s) => ({
      link: decode(/^\s*(?:<!\[CDATA\[)?\s*([^<\s\]]+)/.exec(s)?.[1] ?? ''),
      at: Date.parse(/<lastmod>\s*([^<\s]+)/.exec(s)?.[1] ?? '') || 0,
    }))
    .filter((x) => httpUrl(x.link))
    .toSorted((a, b) => b.at - a.at)
    .map((x) => x.link)
