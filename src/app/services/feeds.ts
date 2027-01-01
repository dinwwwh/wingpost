import { z } from 'zod'

import type { Actor } from '../../core/auth/provider'
import { newId } from '../../core/auth/tokens'
import { errMsg, httpUrl, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublic, Unchanged, type Version } from '../../core/public-fetch'
import { shift } from '../../core/time'
import { andList, oneLine, shown } from '../../core/words'
import { forOthers } from '../from-channel'
import { fromHtml } from '../from-html'
import { FORMATS } from '../markdown'
import { platform } from '../platforms'
import { cut } from '../platforms/count'
import { attr, loadCard, pageText } from '../platforms/link-card'
import { reachable } from '../platforms/meta'
import { decode, type OnAccount } from '../platforms/types'
import { pageOn } from '../quotes'
import { addDays, fromZoned, isTime } from '../time'
import * as channels from './channels'
import { drafted } from './drafted'
import { upload } from './media'
import { has as hasCalendar, refresh, toCome } from './other-calendars'
import { channelsOf, copyFiles, nameFor, notHere, threadsOf } from './outside'
import { labels } from './post-rules'
import * as posts from './posts'
import { notify } from './push'
import { general } from './settings'

const MAX = 20
const DAY = 86400_000
/** An article older than this is never news: a blog that moved may give all its articles new ids. */
const NEWS_MS = 7 * DAY
/** Posts one check may write, so a feed gone wrong never fills the queue. */
const AT_ONCE = 5
/** How many of those it has already become drafts, when asked. */
const PAST = 10

export type Become = 'draft' | 'queue' | 'now'
/** A blog whose new articles become posts. `seen` has what was read already. */
export type Feed = {
  id: string
  /** Empty for a channel's own posts. */
  url: string
  /** The channel whose posts, made in its own app, become posts for others. */
  from?: string
  /** One of the other calendars, whose events become posts: so many days before, at a time. */
  calendar?: string
  before?: number
  time?: string
  /** The language that says when they are. */
  lang?: string
  /** Its account then: another one's posts are no news. */
  account?: string | null
  title: string
  channels: string[]
  become: Become
  /** What its posts say. Older ones have none. */
  text?: string
  /** The labels its posts get. Older ones have none. */
  labels?: string[]
  /** Its articles are copied whole to channels that publish articles. */
  whole?: boolean
  /** And on X, as an article instead of a post. */
  onX?: boolean
  newest: string
  error: string | null
  /** When the failures in a row began, until phones heard of them: once, after a day. */
  badSince?: number
  seen: string[]
  /** The version of its feed read last: the same one is not sent again. */
  version?: Version
  /** What it had already becomes drafts first. */
  past?: true
}
export type Article = { id: string; title: string; link: string; at: number } & Pick<
  OnAccount,
  'warning' | 'sensitive' | 'poll' | 'marked' | 'quoted' | 'names'
> & {
    /** How it starts, in plain words, and its categories as hashtags. */
    summary?: string
    tags?: string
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
/** The files an article's post gets, and what the person must add themselves. */
type Files = { media: { id: string; part?: number; skip?: string[] }[]; note?: string }

const newestOf = (all: Article[]) => cut(all[0]?.title ?? '', 80)

const PLAIN = '{title}\n\n{link}'
/** What a blog's text can have of an article, and a calendar's of an event. */
type Word = 'title' | 'link' | 'summary' | 'tags' | 'when' | 'place'
export const all = (inst: Instance) =>
  inst.settings
    .get<(Feed & { queue?: boolean })[]>('feeds', [])
    // Saved before articles could go out right away.
    .map(({ queue, ...f }): Feed => ({ ...f, become: f.become ?? (queue ? 'queue' : 'draft') }))
    .filter((f) => !f.from || channels.exists(inst, f.from))
    .filter((f) => !f.calendar || hasCalendar(inst, f.calendar))

export const list = (inst: Instance) =>
  all(inst).map(
    ({
      seen: _s,
      version: _v,
      badSince: _b,
      account: _a,
      text = PLAIN,
      labels = [],
      whole = false,
      onX = false,
      ...f
    }) => ({
      ...f,
      whole,
      onX,
      labels,
      title: titleOf(inst, f),
      text,
      channels: f.channels.filter((id) => channels.exists(inst, id)),
    }),
  )

export const titleOf = (inst: Instance, f: Pick<Feed, 'from' | 'title' | 'calendar'>) =>
  f.from ? channels.nameOf(inst, f.from) : f.title

const sourceInput = z.object({
  url: z
    .string()
    .overwrite(shown)
    .max(2000)
    .transform((u) => (/^[a-z]+:\/\//i.test(u) ? u : `https://${u}`))
    .refine((u) => URL.canParse(u), 'Enter the address of your blog.')
    .optional(),
  /** Or a channel: what you post there yourself. */
  from: z.string().optional(),
  /** Or one of the other calendars. */
  calendar: z.string().optional(),
})
const feedInput = z.object({
  channels: z.array(z.string()).min(1, 'Pick at least one channel.').max(100),
  become: z.enum(['draft', 'queue', 'now']),
  text: z
    .string()
    .trim()
    .max(2000)
    .refine((t) => /\{(title|link)\}/.test(t), 'Keep {title} or {link} in the text.'),
  /** Left out: as they were. */
  labels: labels.optional(),
  whole: z.boolean().optional(),
  onX: z.boolean().optional(),
  before: z.number().int().min(0).max(60).optional(),
  time: z.string().refine(isTime, 'Enter a time, such as 10:00.').optional(),
  lang: z
    .string()
    .regex(/^[a-z]{2,3}(-([a-z]{2}|[a-z]{4}|\d{3}))?$/i, 'Give a language such as en or en-GB.')
    .optional(),
})
export const addInput = feedInput
  .extend({ ...sourceInput.shape, past: z.boolean().optional() })
  .refine(
    (x) => [x.url, x.from, x.calendar].filter(Boolean).length === 1,
    'Enter an address, or pick a channel or a calendar.',
  )
export const changeInput = feedInput.extend({ id: z.string() })

/**
 * Follows a blog. The articles it has now are only remembered: the next one is the first post. With
 * `past`, the last ones become drafts.
 */
export async function add(inst: Instance, actor: Actor, input: z.infer<typeof addInput>) {
  const { from, calendar } = input
  const to = targets(inst, input.channels, from)
  const { url, title, articles, version, newest } = await source(inst, {
    ...input,
    url: input.url ?? '',
    past: undefined,
  }).catch((e) => {
    throw new UserError(errMsg(e))
  })
  const now = all(inst)
  if (now.some((f) => f.url === url && f.from === from && f.calendar === calendar))
    throw new UserError(`${title} is in the list already.`, 'CONFLICT')
  if (now.length >= MAX) throw new UserError(`You can follow ${MAX} at most.`)
  const f: Feed = {
    id: newId(),
    url,
    from,
    account: from && channels.row(inst, from).accountId,
    title,
    channels: to,
    become: input.become,
    text: input.text,
    labels: input.labels,
    whole: input.whole,
    onX: input.onX,
    calendar,
    before: input.before,
    time: input.time,
    lang: input.lang,
    newest: newest ?? newestOf(articles),
    version,
    error: null,
    ...(input.past ? { past: true } : {}),
    // Of a calendar, only those whose day has come are read at all.
    seen: input.past || calendar ? [] : articles.flatMap(marks),
  }
  inst.settings.set('feeds', [...now, f])
  log(inst, actor, f)
  // Not waited for: photos and videos may come along. Should it stop halfway, the next look does it.
  if (input.past)
    void check(inst, from ? 'channels' : 'blogs', f.id).catch((e) =>
      inst.log.warn('drafts of a source', errMsg(e)),
    )
  return { title }
}

/** Its channels, where its posts go and what they say: for the articles to come. */
export function change(inst: Instance, actor: Actor, input: z.infer<typeof changeInput>) {
  const now = all(inst)
  const f = now.find((x) => x.id === input.id)
  if (!f) throw new UserError('This is no longer in the list.', 'NOT_FOUND')
  Object.assign(f, { ...input, channels: targets(inst, input.channels, f.from) })
  inst.settings.set('feeds', now)
  log(inst, actor, f)
  return { ok: true }
}

/** Where the posts go, each once and never back to where they are `from`. */
function targets(inst: Instance, ids: string[], from: string | undefined) {
  const unknown = ids.find((id) => !channels.exists(inst, id))
  if (unknown) throw new UserError(`No channel called ${unknown}.`, 'NOT_FOUND')
  const to = [...new Set(ids)].filter((id) => id !== from)
  if (!to.length) throw new UserError('Pick another channel for these posts to go to.')
  return to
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
    `${f.calendar ? 'Events in' : f.from ? 'New posts you make on' : 'New articles from'} ${titleOf(inst, f)} ${GO[f.become]} for ${andList(channels.namesOf(inst, f.channels))}`,
  )

export function remove(inst: Instance, actor: Actor, id: string) {
  const f = all(inst).find((x) => x.id === id)
  if (!f) return { ok: true }
  inst.settings.set(
    'feeds',
    all(inst).filter((x) => x.id !== id),
  )
  inst.audit.add(actor, 'settings.feeds', `Stopped making posts from ${titleOf(inst, f)}`)
  return { ok: true }
}

/** Looks for what is new on every blog, or channel. One that cannot be read says so in Settings. */
export async function check(inst: Instance, on: 'blogs' | 'channels', only?: string) {
  const some = all(inst).filter((f) => !!f.from === (on === 'channels') && (!only || f.id === only))
  for (const feed of some) {
    const { id } = feed
    const got = await source(inst, feed).catch((e) => (e instanceof Unchanged ? null : errMsg(e)))
    const moved = !!feed.from && channels.find(inst, feed.from)?.accountId !== feed.account
    const pics =
      !got || typeof got === 'string' || moved
        ? null
        : await pictures(inst, feed, news(inst, feed, got.articles).now)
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
        if (!got) return inst.settings.set('feeds', now)
        f.newest = got.newest ?? newestOf(got.articles)
        f.version = got.version
        // Another account: what that one has is only remembered.
        if (moved) {
          f.account = channels.row(inst, f.from!).accountId
          f.seen = got.articles.flatMap(marks)
        } else write(inst, f, got.articles, pics)
      }
      inst.settings.set('feeds', now)
    })
  }
}

const tellBad = (inst: Instance, f: Feed) =>
  void notify(inst, {
    title: `No new ${f.calendar ? 'events' : f.from ? 'posts' : 'articles'} from ${titleOf(inst, f)} for a day`,
    body: cut(
      `${f.calendar ? 'It' : f.from ? 'They' : 'Its feed'} could not be read: ${f.error}`,
      160,
    ),
    url: inst.url('settings/planning'),
    tag: `feed-bad-${f.id}`,
  }).catch((e) => inst.log.warn('push failed', errMsg(e)))

/**
 * The articles not seen before, the newest first: those to write now, and those for a later check.
 * Of a blog's only the newest count; what you posted on a channel all goes on, in order.
 */
function news(inst: Instance, f: Feed, articles: Article[]) {
  if (f.past) return { now: articles.slice(0, PAST), later: [] }
  const seen = new Set(f.seen)
  const fresh = articles.filter((a) => {
    const isNew = !marks(a).some((m) => seen.has(m))
    for (const m of marks(a)) seen.add(m)
    return isNew
  })
  const since = +inst.now() - NEWS_MS
  // One without a date may be news.
  const all = fresh.filter((a) => !a.at || a.at > since)
  return f.from || f.calendar
    ? { now: all.slice(-AT_ONCE), later: all.slice(0, -AT_ONCE) }
    : { now: all.slice(0, AT_ONCE), later: [] }
}

/**
 * Adds each article's own picture to the library when one of the channels takes no post without
 * one (Instagram). The others show it by the link. One without a picture becomes a draft.
 */
export async function pictures(inst: Instance, f: Feed, articles: Article[]) {
  const pics = new Map<Article, Files>()
  if (f.from) {
    for (const a of articles) if (a.filesOf) pics.set(a, await copies(inst, f.from, a, a.filesOf))
    return pics
  }
  const needed = f.channels.some(
    (id) => channels.exists(inst, id) && platform(channels.row(inst, id).platform).media.needed,
  )
  const get = (url: string, max: number, cut?: boolean) => fetchPublic(inst, url, max, cut)
  for (const a of needed ? articles : [])
    try {
      const card =
        a.picture || !a.link
          ? null
          : await loadCard(get, a.link).catch((e) => {
              if (!a.image) throw e
              return null
            })
      const at = a.picture ?? a.image
      const pic = card?.pic ?? (at && (await get(at, 10_000_000)))
      if (!pic) continue
      const name = cut(a.title, 100) || f.title
      const { id } = await upload(inst, null, new Response(pic), name, a.title)
      pics.set(a, { media: [{ id }] })
    } catch (e) {
      inst.log.warn(`no picture for ${a.link}`, errMsg(e))
    }
  return pics
}

/** The files of a post made on a channel, brought into the library. */
async function copies(inst: Instance, from: string, a: Article, of: OnAccount[]): Promise<Files> {
  const there = channels.nameOf(inst, from)
  const { media, missing } = await copyFiles(inst, from, of, nameFor(a.title) || there)
  // Instagram keeps back a video with music from its library.
  const note = `Not every photo or video could be copied from ${there}. Add what is missing: ${a.link}`
  return { media, ...(missing && { note }) }
}

/** Makes posts of a feed's new articles, the oldest first, and remembers them as seen. */
function write(inst: Instance, f: Feed, articles: Article[], pics: Map<Article, Files> | null) {
  const { now, later } = news(inst, f, articles)
  for (const a of now.toReversed()) {
    // One from before a restore may have gone out since the backup was made: you decide.
    const old = !!a.at && a.at <= inst.settings.get('restoredAt', 0)
    const p = postOf(inst, f, a, f.past || old ? 'draft' : f.become, pics?.get(a))
    if (p?.status === 'draft' && !f.past) drafted(inst, titleOf(inst, f), 'post', [p.id])
  }
  // All that the feed has now, and what it had last: an article may drop out and come back.
  const seen = new Set(articles.filter((a) => !later.includes(a)).flatMap(marks))
  f.seen = [...seen, ...f.seen.filter((m) => !seen.has(m)).slice(0, 500)]
  delete f.past
}

/** Makes the post of an article, unless it is on all its channels already. */
export function postOf(inst: Instance, f: Feed, a: Article, become: Become, files?: Files) {
  const note = [a.note, files?.note].filter(Boolean).join('\n') || undefined
  // Your own website: the post that made this article may have gone to them too.
  const went = a.link ? channelsOf(inst, a.link) : []
  const ids = f.channels.filter((id) => channels.exists(inst, id) && !went.includes(id))
  if (went.length && !ids.length) return
  const to = ids.map((id) => lookOf(inst, id))
  const said = (words: string) =>
    f.from ? forOthers(words, lookOf(inst, f.from), to, general(inst).people, a.names) : words
  const text = f.from
    ? said(looking(a, to))
    : (f.text ?? PLAIN)
        .replace(/\{(title|link|summary|tags|when|place)\}/g, (_, k: Word) => a[k] ?? '')
        .replace(/\n{3,}/g, '\n\n') // an article may have no summary or categories
        .trim()
  // Not every channel can show a warning or a poll, or cover a photo: you decide.
  const ask = note || a.warning || a.sensitive || a.poll
  const whole = (f.whole || f.onX) && a.link && a.html ? wholeOf(a) : ''
  const onX =
    whole && f.onX ? ids.filter((id) => platform(channels.row(inst, id).platform).asArticle) : []
  const copies = [...onX, ...(whole && f.whole ? ids.filter((id) => isBlog(inst, id)) : [])]
  const post = {
    channels: ids,
    ...(copies.length && copies.length === ids.length
      ? { text: whole }
      : { text, overrides: Object.fromEntries(copies.map((id) => [id, whole])) }),
    original: copies.length ? a.link : undefined,
    // Only one that the blog wrote: not how the article starts.
    summary:
      copies.length && a.summary && !a.summary.endsWith('…') && !whole.includes(a.summary)
        ? a.summary
        : undefined,
    asArticle: onX.length > 0,
    // dev.to and Blogger show photos from here, where they may not reach them: the words have their own.
    media: files?.media.map((m) => ({
      ...m,
      skip: reachable(inst.baseUrl) ? [] : copies.filter((id) => shows(inst, id)),
    })),
    note,
    warning: a.warning,
    sensitive: a.sensitive,
    thread: a.thread?.map(said),
    poll: a.poll,
    labels: f.labels,
    at: a.goes,
  }
  // Of an article, the link must stay in the first post.
  return posts.saveFrom(inst, titleOf(inst, f), ask ? 'draft' : become, post, !!f.from)
}

/** Whether a channel publishes articles: a blog or a newsletter. */
export const isBlog = (inst: Instance, id: string) => pageOn(lookOf(inst, id)) === 'article'

/** The whole article as a post: its title, its words and its categories. Empty: too long for one. */
function wholeOf(a: Article) {
  let words = ''
  try {
    words = fromHtml(a.html!, a.link)
  } catch {} // Too broken to read: its title and link go out.
  const text = [a.title, words, a.tags].filter(Boolean).join('\n\n')
  return words && text.length <= 70_000 ? text : ''
}

const shows = (inst: Instance, id: string) =>
  platform(channels.row(inst, id).platform).media.byUrl === 'lasting'

const lookOf = (inst: Instance, id: string) => {
  const on = channels.find(inst, id)?.platform
  return on ? (platform(on).look ?? on) : ''
}

/** The words with their marks. Those of quotes and code would stay as typed on other channels. */
const looking = (a: Article, to: string[]) =>
  (to.every((x) => FORMATS.includes(x)) && a.quoted) ||
  (to.some((x) => FORMATS.includes(x)) && a.marked) ||
  a.title

/** Two marks of an article: its id (the title may be changed), and its words (the id may be). */
const marks = (a: Article) =>
  // Of a weekly event, only the id tells one time from the next.
  (a.when ? [a.id] : [a.id || a.link || a.title, `${a.title}\n${a.link}`]).map((s) =>
    Bun.hash(s).toString(36),
  )

/** What a blog, or a channel you post on yourself, has now. */
const source = (
  inst: Instance,
  f: Pick<Feed, 'url' | 'from' | 'version' | 'past' | 'calendar' | 'before' | 'time' | 'lang'> & {
    seen?: string[]
  },
): Promise<{
  url: string
  title: string
  articles: Article[]
  version?: Version
  newest?: string
}> =>
  f.calendar
    ? events(inst, f)
    : f.from
      ? made(inst, f.from)
      : read(inst, f.url, f.past ? undefined : f.version)

const HOUR = 3600_000
/** The events of a calendar whose posts are due before the next look. */
async function events(
  inst: Instance,
  f: Pick<Feed, 'calendar' | 'before' | 'time' | 'lang'> & { seen?: string[] },
) {
  const due = () => {
    const got = toCome(inst, f.calendar!)
    if (!got) throw new Error('This calendar is no longer in the list.')
    const zone = general(inst).timezone
    const now = +inst.now()
    const goesOut = (e: (typeof got.events)[number]) => {
      const at = fromZoned(addDays(e.date, -(f.before ?? 0)), f.time ?? '10:00', zone)
      // On the day itself it may begin sooner.
      const last = shift(e.begins, -HOUR)
      return e.whole || at < last ? at : last
    }
    const articles = got.events.flatMap((e): Article[] => {
      const goes = goesOut(e)
      // Late after a pause, but never once it began.
      const isDue = +goes < now + HOUR / 2 && +goes > now - 12 * HOUR
      if (!e.id || !isDue || (!e.whole && +e.begins < now)) return []
      const when = new Intl.DateTimeFormat(f.lang, {
        ...(e.whole ? { dateStyle: 'full' } : { dateStyle: 'full', timeStyle: 'short' }),
        timeZone: zone,
      }).format(e.begins)
      return [
        {
          id: e.id,
          title: e.title,
          link: e.link ?? '',
          summary: e.about,
          place: e.place,
          when,
          goes: +goes > now ? goes : undefined,
          at: 0,
        },
      ]
    })
    const next = got.events.find((e) => +goesOut(e) > now)
    return { url: '', title: got.name, articles, version: undefined, newest: next?.title ?? '' }
  }
  const now = due()
  const seen = new Set(f.seen)
  if (f.seen && now.articles.every((a) => marks(a).some((m) => seen.has(m)))) return now
  // It may have been called off, or moved, since it was read.
  await refresh(inst, f.calendar)
  return due()
}

/** The posts on a channel that did not go out from here. */
async function made(inst: Instance, from: string) {
  const p = platform(channels.row(inst, from).platform)
  const title = channels.nameOf(inst, from)
  const get = p.newPosts ?? (p.filesOn && p.posts)
  if (!get) throw new Error(`${p.name} does not let Wingpost copy your posts from there.`)
  const why = channels.cannot(inst, from, 'analytics')
  if (why) throw new Error(why)
  const ctx = channels.ctxFor(inst, from)
  const all = await channels.told(ctx, get.call(p, ctx, undefined))
  // What only your followers may see goes nowhere else.
  const open = notHere(inst, from, threadsOf(all), true).filter((x) => !x.closed)
  const words = ({ text, link }: OnAccount) =>
    link && !text.includes(link) ? `${text}\n\n${link}`.trim() : text
  const articles = open.map((x): Article => {
    const parts = [x, ...x.later.filter((p) => !p.closed)]
    const untold = parts.find((p) => p.untold)?.untold
    return {
      id: x.id,
      title: words(x),
      marked: x.marked,
      quoted: x.quoted,
      names: Object.assign({}, ...parts.map((p) => p.names)),
      thread: parts.slice(1).map(words),
      link: x.url ?? '',
      at: +x.at,
      filesOf: parts.some((p) => p.files) ? parts : undefined,
      warning: parts.find((p) => p.warning)?.warning,
      sensitive: parts.find((p) => p.sensitive)?.sensitive,
      poll: x.poll,
      note: untold && `${untold} is not in this copy. See ${x.url}`,
    }
  })
  return { url: '', title, articles, version: undefined }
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
    const shop = guess.includes(PRODUCTS) && guess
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
  const max = url.includes(PRODUCTS) ? MAX_PRODUCTS : MAX_BYTES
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
      summary: summary(it),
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

/** The words of an article with no title: a short note, as Mastodon's and micro.blog's feeds have. */
const note = (it: El) =>
  ['description', 'summary', 'content']
    .map((n) => own(child(it, n)).replace(/<\/?(?:p|br|div|li)\b[^<>]*>/gi, ' '))
    .map((html) => oneLine(decode(html.replace(/<\/?[a-z][^<>]*>/gi, ''))))
    .find(Boolean) ?? ''

/** The start of an article, up to a whole word, without the line WordPress puts under it. */
function summary(it: El) {
  const all = note(it).replace(
    /\s*The post .{1,300} (?:appeared first on|first appeared on) .*$/,
    '',
  )
  const start = cut(all, 200)
  // A blog may have shortened it itself: "[…]".
  const end = start === all ? /\s*(?:\[(?:…|\.\.\.)\]|…|\.\.\.)$/ : /\s+\S*$/
  if (start === all && !end.test(all)) return all
  const words = start.replace(end, '')
  return words && `${words}…`
}

/** How a blog ends what it shortened. */
const SHORTENED =
  /\[(?:…|\.{3}|&hellip;|&#8230;)\]|(?:…|\.{3}|&hellip;|&#8230;)\s*(?:<[^<>]*>\s*)*$/

/** The whole article, where its feed has it: what is only a description must be long to be that. */
function html(it: El) {
  const all = own(child(it, 'content:encoded')) || own(child(it, 'content'))
  const said = all || own(child(it, 'description')) || own(child(it, 'summary'))
  return /<\w/.test(said) && (all || (said.length > 1500 && !SHORTENED.test(said)))
    ? said
    : undefined
}

function imageIn(it: El) {
  const said = own(child(it, 'content:encoded')) || own(child(it, 'description'))
  const src = attr(/<img\b[^<>]*>/i.exec(said)?.[0] ?? '', 'src')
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

/** An RSS or Atom feed's name, and its articles with the newest first. */
function parse(text: string, url: string) {
  const said = xhtmlAsText(text.trim())
  let doc: Record<string, Bun.XML.Value>
  try {
    doc = Bun.XML.parse(said)
  } catch {
    doc = Bun.XML.parse(mended(said))
  }
  const [root] = Object.values(doc)
  const top = child(root, 'channel') ?? root
  const items = [child(top, 'item'), child(root, 'item'), child(root, 'entry')].flatMap(many)
  const site = linkOf(top)
  const art = (v: El) => own(child(child(v, 'itunes:image'), '@href'))
  const articles = items.map((it): Article => {
    const id = own(child(it, 'guid') ?? child(it, 'id'))
    const file = own(child(child(it, 'enclosure'), '@type'))
    const episode = /^(audio|video)\//.test(file)
    const link =
      linkOf(it) ||
      (/^https?:/.test(id) ? id : '') ||
      // Many podcasts have no page for each episode: the show's own.
      (episode ? site : '')
    const at = ['pubDate', 'published', 'updated', 'dc:date'].map((n) => own(child(it, n)))
    const title = plain(child(it, 'title'))
    return {
      id,
      title: cut(title || note(it), 300),
      // The words of one with no title are its title.
      summary: title && summary(it),
      tags: hashtags(it),
      html: html(it),
      link: link && URL.canParse(link, url) ? new URL(link, url).href : '',
      at: Date.parse(at.find(Boolean) ?? '') || 0,
      picture: (episode && (art(it) || art(top))) || undefined,
      image: imageIn(it),
    }
  })
  return {
    title: cut(plain(child(top, 'title')), 80) || new URL(url).host,
    site: URL.canParse(site, url) ? new URL(site, url).href : url,
    articles: articles.filter((a) => a.title || a.link).toSorted((a, b) => b.at - a.at),
  }
}
