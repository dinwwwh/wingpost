import { z } from 'zod'

import type { Actor } from '../../core/auth/provider'
import { newId } from '../../core/auth/tokens'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublic } from '../../core/public-fetch'
import { platform } from '../platforms'
import { cut } from '../platforms/count'
import { attr, loadCard, pageText } from '../platforms/link-card'
import { decode } from '../platforms/types'
import * as channels from './channels'
import { drafted } from './drafted'
import { upload } from './media'
import * as posts from './posts'
import { notify } from './push'
import { oneLine } from './settings'

const MAX = 20
const DAY = 86400_000
/** An article older than this is never news: a blog that moved may give all its articles new ids. */
const NEWS_MS = 7 * DAY
/** Posts one check may write, so a feed gone wrong never fills the queue. */
const AT_ONCE = 5

type Become = 'draft' | 'queue' | 'now'
/** A blog whose new articles become posts. `seen` has what was read already. */
type Feed = {
  id: string
  url: string
  title: string
  channels: string[]
  become: Become
  /** What its posts say. Older ones have none. */
  text?: string
  newest: string
  error: string | null
  /** When the failures in a row began, until phones heard of them: once, after a day. */
  badSince?: number
  seen: string[]
}
type Article = { id: string; title: string; link: string; at: number }

const PLAIN = '{title}\n\n{link}'
const all = (inst: Instance) =>
  inst.settings
    .get<(Feed & { queue?: boolean })[]>('feeds', [])
    // Saved before articles could go out right away.
    .map(({ queue, ...f }): Feed => ({ ...f, become: f.become ?? (queue ? 'queue' : 'draft') }))

export const list = (inst: Instance) =>
  all(inst).map(({ seen: _s, badSince: _b, text = PLAIN, ...f }) => ({
    ...f,
    text,
    channels: f.channels.filter((id) => channels.exists(inst, id)),
  }))

export const addInput = z.object({
  url: z
    .string()
    .trim()
    .max(2000)
    .transform((u) => (/^[a-z]+:\/\//i.test(u) ? u : `https://${u}`))
    .refine((u) => URL.canParse(u), 'Enter the address of your blog.'),
  channels: z.array(z.string()).min(1, 'Pick at least one channel.').max(100),
  become: z.enum(['draft', 'queue', 'now']),
  text: z
    .string()
    .trim()
    .max(2000)
    .refine((t) => /\{(title|link)\}/.test(t), 'Keep {title} or {link} in the text.'),
})
export const changeInput = addInput.omit({ url: true }).extend({ id: z.string() })

/** Follows a blog. The articles it has now are only remembered: the next one is the first post. */
export async function add(inst: Instance, actor: Actor, input: z.infer<typeof addInput>) {
  known(inst, input.channels)
  const { url, title, articles } = await read(inst, input.url).catch((e) => {
    throw new UserError(errMsg(e))
  })
  const now = all(inst)
  if (now.some((f) => f.url === url))
    throw new UserError(`${title} is in the list already.`, 'CONFLICT')
  if (now.length >= MAX) throw new UserError(`You can follow ${MAX} blogs at most.`)
  const f: Feed = {
    id: newId(),
    url,
    title,
    channels: [...new Set(input.channels)],
    become: input.become,
    text: input.text,
    newest: articles[0]?.title ?? '',
    error: null,
    seen: articles.flatMap(marks),
  }
  inst.settings.set('feeds', [...now, f])
  log(inst, actor, f)
  return { title }
}

/** Its channels, where its posts go and what they say: for the articles to come. */
export function change(inst: Instance, actor: Actor, input: z.infer<typeof changeInput>) {
  known(inst, input.channels)
  const now = all(inst)
  const f = now.find((x) => x.id === input.id)
  if (!f) throw new UserError('This blog is no longer in the list.', 'NOT_FOUND')
  Object.assign(f, { ...input, channels: [...new Set(input.channels)] })
  inst.settings.set('feeds', now)
  log(inst, actor, f)
  return { ok: true }
}

function known(inst: Instance, ids: string[]) {
  const unknown = ids.find((id) => !channels.exists(inst, id))
  if (unknown) throw new UserError(`No channel called ${unknown}.`, 'NOT_FOUND')
}

const GO: Record<Become, string> = {
  draft: 'become drafts',
  queue: 'go to the queue',
  now: 'go out right away',
}
const log = (inst: Instance, actor: Actor, f: Feed) =>
  inst.audit.add(
    actor,
    'settings.feeds',
    `New articles from ${f.title} ${GO[f.become]} for ${channels.namesOf(inst, f.channels).join(', ')}`,
  )

export function remove(inst: Instance, actor: Actor, id: string) {
  const f = all(inst).find((x) => x.id === id)
  if (!f) return { ok: true }
  inst.settings.set(
    'feeds',
    all(inst).filter((x) => x.id !== id),
  )
  inst.audit.add(actor, 'settings.feeds', `Stopped making posts from ${f.title}`)
  return { ok: true }
}

/** Looks for new articles in every feed. One that cannot be read says so in Settings. */
export async function check(inst: Instance) {
  for (const feed of all(inst)) {
    const { id, url } = feed
    const got = await read(inst, url).catch((e) => errMsg(e))
    const pics =
      typeof got === 'string' ? null : await pictures(inst, feed, news(inst, feed, got.articles))
    inst.db.transaction(() => {
      // As it is now: it may have been removed while its feed was read.
      const now = all(inst)
      const f = now.find((x) => x.id === id)
      if (!f) return
      if (typeof got === 'string') {
        if (!f.error) f.badSince = +inst.now()
        f.error = got
        if (f.badSince && +inst.now() - f.badSince >= DAY) {
          delete f.badSince
          tellBad(inst, f)
        }
      } else {
        f.error = null
        delete f.badSince
        f.newest = got.articles[0]?.title ?? ''
        write(inst, f, got.articles, pics)
      }
      inst.settings.set('feeds', now)
    })
  }
}

const tellBad = (inst: Instance, f: Feed) =>
  void notify(inst, {
    title: `No new articles from ${f.title} for a day`,
    body: cut(`Its feed could not be read: ${f.error}`, 160),
    url: inst.url('settings/general'),
    tag: `feed-bad-${f.id}`,
  }).catch((e) => inst.log.warn('push failed', errMsg(e)))

/** The articles not seen before, the newest first. */
function news(inst: Instance, f: Feed, articles: Article[]) {
  const seen = new Set(f.seen)
  const fresh = articles.filter((a) => {
    const isNew = !marks(a).some((m) => seen.has(m))
    for (const m of marks(a)) seen.add(m)
    return isNew
  })
  const since = +inst.now() - NEWS_MS
  // One without a date may be news.
  return fresh.filter((a) => !a.at || a.at > since).slice(0, AT_ONCE)
}

/**
 * Adds each article's own picture to the library when one of the channels takes no post without
 * one (Instagram). The others show it by the link. One without a picture becomes a draft.
 */
async function pictures(inst: Instance, f: Feed, articles: Article[]) {
  const pics = new Map<Article, string>()
  const needed = f.channels.some(
    (id) => channels.exists(inst, id) && platform(channels.row(inst, id).platform).media.needed,
  )
  const get = (url: string, max: number, cut?: boolean) => fetchPublic(inst, url, max, cut)
  for (const a of needed ? articles : [])
    try {
      const pic = a.link ? (await loadCard(get, a.link))?.pic : null
      if (!pic) continue
      const name = cut(a.title, 100) || f.title
      pics.set(a, (await upload(inst, null, new Response(pic), name, a.title)).id)
    } catch (e) {
      inst.log.warn(`no picture for ${a.link}`, errMsg(e))
    }
  return pics
}

/** Makes posts of a feed's new articles, the oldest first, and remembers them as seen. */
function write(inst: Instance, f: Feed, articles: Article[], pics: Map<Article, string> | null) {
  for (const a of news(inst, f, articles).toReversed()) {
    const pic = pics?.get(a)
    // One from before a restore may have gone out since the backup was made: you decide.
    const old = !!a.at && a.at <= inst.settings.get('restoredAt', 0)
    const p = posts.saveFrom(inst, f.title, old ? 'draft' : f.become, {
      channels: f.channels.filter((id) => channels.exists(inst, id)),
      text: (f.text ?? PLAIN).replace(/\{(title|link)\}/g, (_, k: 'title' | 'link') => a[k]).trim(),
      media: pic ? [{ id: pic }] : undefined,
    })
    if (p.status === 'draft') drafted(inst, f.title, 'post', p.id)
  }
  // All that the feed has now, and what it had last: an article may drop out and come back.
  const now = new Set(articles.flatMap(marks))
  f.seen = [...now, ...f.seen.filter((m) => !now.has(m)).slice(0, 500)]
}

/** Two marks of an article: its id (the title may be changed), and its words (the id may be). */
const marks = (a: Article) =>
  [a.id || a.link || a.title, `${a.title}\n${a.link}`].map((s) => Bun.hash(s).toString(36))

/** Reads a feed, or the feed that a web page names. */
async function read(inst: Instance, address: string) {
  let url = address
  // Medium's pages turn a server away, but not its feeds: so one refused is looked at further too.
  let refused: Error | undefined
  let text = await get(inst, url).catch((e: Error) => {
    refused = e
    return ''
  })
  if (!isFeed(text)) {
    const link = text
      .match(/<link\b[^<>]*>/gi)
      ?.find((tag) => /^application\/(rss|atom)\+xml/i.test(attr(tag, 'type') ?? ''))
    const named = link && attr(link, 'href')
    // They have it there, also when the page does not say so: WordPress, Medium, a GitHub project
    // (its releases).
    const { hostname, pathname } = new URL(url)
    const path = pathname.replace(/\/$/, '')
    const guess =
      hostname === 'medium.com'
        ? `/feed${path}`
        : hostname === 'github.com'
          ? `${path.split('/', 3).join('/')}/releases.atom`
          : `${path}/feed`
    const at = named ? decode(named) : guess
    if (URL.canParse(at, url)) url = new URL(at, url).href
    text = await get(inst, url).catch((e) => {
      if (named) throw e
      return ''
    })
    if (!isFeed(text))
      throw refused ?? new Error('No feed found there. Enter the address of its RSS or Atom feed.')
  }
  try {
    return { url, ...parse(text, url) }
  } catch {
    throw new Error('Its feed cannot be read: it is not valid RSS or Atom.')
  }
}

const get = async (inst: Instance, url: string) =>
  pageText(await fetchPublic(inst, url, 10_000_000))

const isFeed = (text: string) => /<(?:rss|feed|rdf:RDF)[\s>]/.test(text.slice(0, 5000))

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

/** The words of an article with no title: a short note, as Mastodon's and micro.blog's feeds have. */
const note = (it: El) =>
  ['description', 'summary', 'content']
    .map((n) => own(child(it, n)).replace(/<\/?(?:p|br|div|li)\b[^<>]*>/gi, ' '))
    .map((html) => oneLine(decode(html.replace(/<\/?[a-z][^<>]*>/gi, ''))))
    .find(Boolean) ?? ''

/** An RSS or Atom feed's name, and its articles with the newest first. */
function parse(text: string, url: string) {
  const doc = Bun.XML.parse(text.trim())
  const [root] = Object.values(doc)
  const top = child(root, 'channel') ?? root
  const items = [child(top, 'item'), child(root, 'item'), child(root, 'entry')].flatMap(many)
  const articles = items.map((it): Article => {
    // RSS has the link as words; Atom has several, with their use.
    const links = many(child(it, 'link'))
    const page = links.find((l) => ['', 'alternate'].includes(own(child(l, '@rel'))))
    const id = own(child(it, 'guid') ?? child(it, 'id'))
    const link = own(page) || own(child(page, '@href')) || (/^https?:/.test(id) ? id : '')
    const at = ['pubDate', 'published', 'updated', 'dc:date'].map((n) => own(child(it, n)))
    return {
      id,
      title: cut(plain(child(it, 'title')) || note(it), 300),
      link: link && URL.canParse(link, url) ? new URL(link, url).href : '',
      at: Date.parse(at.find(Boolean) ?? '') || 0,
    }
  })
  return {
    title: cut(plain(child(top, 'title')), 80) || new URL(url).host,
    articles: articles.filter((a) => a.title || a.link).toSorted((a, b) => b.at - a.at),
  }
}
