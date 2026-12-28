import { LINK_RE } from './platforms/count'

/** Someone you name in posts: written `@name`, and the name they have on each platform. */
export type Person = { name: string; on: Record<string, string> }
/** Where an @name in the words of a post leads to the person. */
export const NAMED_ON: Record<string, string> = {
  x: 'X',
  instagram: 'Instagram',
  threads: 'Threads',
  bluesky: 'Bluesky',
  mastodon: 'Mastodon',
  pixelfed: 'Pixelfed',
  youtube: 'YouTube',
  telegram: 'Telegram',
}
const NAME = String.raw`[\p{L}\p{M}\p{N}_]`
/** An @name of letters and digits: not part of an address, nor of a longer name such as @bun.sh. */
const AT = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_@/.])@(${NAME}+)(?!${NAME}|@|[.-]${NAME})`, 'gu')
export const isName = (name: string) => new RegExp(`^${NAME}{1,50}$`, 'u').test(name)
const plain = (name: string) => name.normalize('NFC').toLowerCase()
export const sameName = (a: string, b: string) => plain(a) === plain(b)

/** The people of yours these words name. */
export const namedIn = (texts: string[], people: Person[]) =>
  people.filter((p) => texts.some((t) => [...t.matchAll(AT)].some((m) => sameName(m[1], p.name))))

/** What is the same in every channel until it goes out: your websites, and people you name. */
export type Own = { sites: string[]; people: Person[] }

/**
 * The words as one platform gets them: your people by the name they have there (without the @ where
 * they have none), and links that say where they are.
 */
export function fromChannel(text: string, platform: string, { sites, people }: Own) {
  if (people.length)
    text = text.replace(AT, (as, name: string) => {
      const who = people.find((p) => sameName(p.name, name))
      return who ? (who.on[platform] ? `@${who.on[platform]}` : who.name) : as
    })
  return withSource(text, platform, sites)
}

/**
 * Links to your own `sites` say which channel they are on, as visitor counters read it:
 * "?utm_source=x&utm_medium=social". One that has a source already stays as it is.
 */
function withSource(text: string, platform: string, sites: string[]) {
  // Nobody can press a link in the words of an Instagram post.
  if (!sites.length || platform === 'instagram') return text
  return text.replace(LINK_RE, (link) => {
    const u = URL.parse(link)
    if (!u || u.searchParams.has('utm_source')) return link
    if (!sites.some((s) => u.hostname === s || u.hostname.endsWith(`.${s}`))) return link
    const at = link.search(/#|$/)
    const page = link.slice(0, at)
    const join = page.includes('?') ? '&' : /:\/\/[^/]*$/.test(page) ? '/?' : '?'
    return `${page}${join}utm_source=${platform}&utm_medium=social${link.slice(at)}`
  })
}
