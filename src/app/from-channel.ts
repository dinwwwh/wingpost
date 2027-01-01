import { FORMATS, withoutMarkdown } from './markdown'
import { withoutPlaces } from './photo-places'
import { companyIn, isNumber } from './platforms/companies'
import { LINK_RE } from './platforms/count'
import { pageOn } from './quotes'

/** Someone you name in posts: written `@name`, and the name they have on each platform. */
export type Person = { name: string; on: Record<string, string> }
/** Where an @name in the words of a post leads to the person. */
export const NAMED_ON: Record<string, string> = {
  x: 'X',
  instagram: 'Instagram',
  threads: 'Threads',
  bluesky: 'Bluesky',
  mastodon: 'Mastodon',
  misskey: 'Misskey',
  nostr: 'Nostr',
  tumblr: 'Tumblr',
  matrix: 'Matrix',
  pixelfed: 'Pixelfed',
  youtube: 'YouTube',
  telegram: 'Telegram',
  tiktok: 'TikTok',
  linkedin: 'LinkedIn',
}
/** Where nobody can press a link in the words of a post. */
export const NO_LINKS = ['instagram', 'tiktok']
/**
 * Where links lead straight to the page: what is read for years, counts its own clicks, goes on from
 * there, or (Pinterest) does not like a link that leads to another.
 */
const KEPT = [
  'pinterest',
  'wordpress',
  'ghost',
  'blogger',
  'micropub',
  'devto',
  'x-article',
  'nostr-article',
  'bluesky-article',
  'listmonk',
  'buttondown',
  'webhook',
  'reminder',
]
const NAME = String.raw`[\p{L}\p{M}\p{N}_]`
/** An @name of letters and digits: not part of an address, nor of a longer name such as @bun.sh. */
const AT = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_@/.])@(${NAME}+)(?!${NAME}|@|[.:-]${NAME})`, 'gu')
/** A whole name on Matrix: "@bob:mx.example", its server with or without a port. */
export const MATRIX_NAME = String.raw`@[\w.=/+-]+:\w(?:[\w.-]*\w)?(?::\d+)?`
export const isName = (name: string) => new RegExp(`^${NAME}{1,50}$`, 'u').test(name)
/** Its letters in one spelling: any case, and an accent apart from its letter or not. */
export const plainName = (name: string) => name.normalize('NFC').toLowerCase()
export const sameName = (a: string, b: string) => plainName(a) === plainName(b)

/** The people of yours these words name; those of `before` as they were then. */
export function namedIn(texts: string[], people: Person[], before: Person[] = []) {
  const names = texts.flatMap((t) => [...t.replace(LINK_RE, ' ').matchAll(AT)].map((m) => m[1]))
  const others = people.filter((p) => !before.some((b) => sameName(b.name, p.name)))
  return [...before, ...others.filter((p) => names.some((n) => sameName(n, p.name)))]
}

/** The @names in a text changed, those in a link left alone. */
function changeNames(text: string, as: (name: string) => string | undefined) {
  const change = (words: string) => words.replace(AT, (at, name: string) => as(name) ?? at)
  let done = ''
  let end = 0
  for (const link of text.matchAll(LINK_RE)) {
    done += change(text.slice(end, link.index)) + link[0]
    end = link.index + link[0].length
  }
  return done + change(text.slice(end))
}

const HANDLE =
  /(?<![\p{L}\p{M}\p{N}_@/.])@([\p{L}\p{N}_](?:[\p{L}\p{M}\p{N}_.@-]*[\p{L}\p{N}_])?)/gu
/** Where a name is the same person: a Threads account has its Instagram name. */
const SAME: Record<string, string> = {
  threads: 'instagram',
  pixelfed: 'mastodon',
  misskey: 'mastodon',
}

/**
 * The words of a post made on the platform `from`, for posts on the platforms `to`, where the same
 * @name may be someone else: one of your people goes by your name for them, another loses the @.
 * `whole`: the names that are written shorter than they are, as Mastodon does.
 */
export function forOthers(
  text: string,
  from: string,
  to: string[],
  people: Person[],
  whole: Record<string, string> = {},
) {
  const same = to.every((id) => (SAME[id] ?? id) === (SAME[from] ?? from))
  return text.replace(HANDLE, (_, name: string) => {
    const all = Object.hasOwn(whole, name) ? whole[name] : name
    const who = people.find((p) => p.on[from] && sameName(p.on[from], all))
    return who ? `@${who.name}` : same ? `@${all}` : name.replace(/\.bsky\.social$/, '')
  })
}

/** What is the same in every channel until it goes out: your websites, and people you name. */
export type Own = {
  sites: string[]
  people: Person[]
  /** Links to your websites go by this address, which counts who presses them. */
  linksVia?: string | null
}

/** The companies among them that LinkedIn can tag: by number alone, or by `any` address. */
export const companiesIn = (people: Person[], by?: 'number' | 'any' | null) =>
  people.flatMap((p) => {
    const c = by && companyIn(p.on.linkedin)
    return c && (by === 'any' || isNumber(c.page)) ? c : []
  })

/** For a post that is out: whom it named then. Its links are kept as you typed them. */
export const whenSent = (t: { people: Person[] | null }): Own => ({
  sites: [],
  people: t.people ?? [],
})

/**
 * The words as one platform gets them: your people by the name they have there (without the @ where
 * they have none), links that say where they are, and no marks such as **bold** where it cannot show
 * them. `[photo 2]` stays for an article. A flow of your own gets those as typed. `codeOf`: names a link that is counted.
 */
export function fromChannel(
  text: string,
  look: string,
  { sites, people, linksVia }: Own,
  codeOf = (_link: string) => 'a1b2c3d4',
) {
  const platform = look.replace(/-article$/, '')
  // Elsewhere the photos stand apart from the words.
  if (pageOn(look) !== 'article') text = withoutPlaces(text)
  if (people.length)
    text = changeNames(text, (name) => {
      const who = people.find((p) => sameName(p.name, name))
      if (!who) return
      if (platform === 'linkedin') return companyIn(who.on.linkedin)?.name ?? who.name
      return who.on[platform] ? `@${who.on[platform]}` : who.name
    })
  // Instagram may drop the line break after a space.
  if (platform === 'instagram') text = text.replace(/(?<![\t\p{Zs}])[\t\p{Zs}]+$/gmu, '')
  const count = linksVia && !KEPT.includes(look) && ((link: string) => linksVia + codeOf(link))
  const words = NO_LINKS.includes(platform)
    ? text
    : withSource(text, platform, sites, count || undefined)
  return FORMATS.includes(look) || platform === 'webhook' ? words : withoutMarkdown(words)
}

/**
 * Links to your own `sites` say which channel they are on, or the links page, as visitor counters
 * read it: "?utm_source=x&utm_medium=social". One that has a source already stays as it is. `as`:
 * what is written in its place.
 */
export function withSource(
  text: string,
  source: string,
  sites: string[],
  as = (link: string) => link,
) {
  if (!sites.length) return text
  return text.replace(LINK_RE, (link) => {
    const u = URL.parse(link)
    if (!u || !sites.some((s) => u.hostname === s || u.hostname.endsWith(`.${s}`))) return link
    if (u.searchParams.has('utm_source')) return as(link)
    const at = link.search(/#|$/)
    const page = link.slice(0, at)
    const join = page.includes('?') ? '&' : /:\/\/[^/]*$/.test(page) ? '/?' : '?'
    return as(`${page}${join}utm_source=${source}&utm_medium=social${link.slice(at)}`)
  })
}
