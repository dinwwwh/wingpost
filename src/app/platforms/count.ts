// Character counts the way each platform counts them. Shared by the server and the composer.
import TLDS from 'tlds'

import { remarked, styled, withoutMarkdown } from '../markdown'
import { withoutPlaces } from '../photo-places'
import type { Button } from './types'

const seg = new Intl.Segmenter()
export const graphemes = (s: string) => {
  // Latin letters, Vietnamese too, are one character each. Splitting is slow, and typing counts
  // every part for every channel.
  if (/^[\n\x20-\x7e\u00a1-\u02ff\u1e00-\u1eff]*$/.test(s)) return s.length
  let n = 0
  for (const _ of seg.segment(s)) n++
  return n
}
/** Counted as the platforms count alt text and answers: each letter and mark, not what shows as one. */
export const letters = (s: string) => Array.from(s).length
/** The first `n` characters as people see them: an emoji is never cut in half. */
export function cut(s: string, n: number) {
  let out = ''
  for (const { segment } of seg.segment(s)) {
    if (n-- <= 0) break
    out += segment
  }
  return out
}

/** Lines for the note of a post, as long as one may be: that counts the parts of an emoji too. */
export function noteOf(lines: (string | null | undefined | false)[]) {
  let out = ''
  let n = 0
  for (const { segment } of seg.segment(lines.filter(Boolean).join('\n'))) {
    n += letters(segment)
    if (n > 1000) break
    out += segment
  }
  return out
}

/** What a platform shows as the title of a post: its first line, up to 100 UTF-16 units. */
export const titleOf = (text: string) =>
  text
    .trim()
    .split('\n')[0]
    .trim()
    .slice(0, 100)
    .replace(/[\uD800-\uDBFF]$/, '')

// twitter-text v3: these ranges weigh 1, everything else 2 (so CJK, Vietnamese letters like ế or ộ,
// and most symbols count double). Each emoji counts 2 whatever its length; each link counts 23.
const LIGHT: [number, number][] = [
  [0, 4351],
  [8192, 8205],
  [8208, 8223],
  [8242, 8247],
]
/** Signs that turn text around and do not show: pasted from a chat, or from Bluesky, they stand around a link or a name. */
export const TURNS = '\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069'
// Every domain ending (the IANA list): X and bsky.app link a name typed without https:// when it
// ends in one, like cbc.ca or abc.net.au. X counts a link to .рф or .中国 as 23 too.
const TLD = TLDS.join('|')
// A link's trailing punctuation ("see https://x.com.") is text, so it counts too, as do quotes
// around it; a closing bracket ends the link only when it opens inside it (Foo_(bar)). A name
// without https:// is no link right after @, $, # or a slash (so an email address is text, as on X).
// Chinese, Japanese or Korean text, or full-width punctuation, ends a link too: written right
// after one with no space ("https://a.com/newsをご覧ください"), it is the sentence, not the address. So
// does a sign that does not show, as pasted text has: a space, a soft hyphen, or one that turns text.
const CJK = `\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\u3000-\\u303f\\uff00-\\uffef\\u00ad\\u200b\\u2060${TURNS}`
const END = `(?:[^\\s.,;:!?()<>\\[\\]'"“”‘’«»…${CJK}]|\\)(?<=/\\S*\\([^\\s()]*\\)))`
// Not one right before @ either (hello.world@example.com is an email address), nor part of a
// longer name (hello.com in hello.com.au@example.com).
const bareHost = (ch: string) =>
  `(?<![${ch}_@＠$#＃/.-])(?:[${ch}](?:[${ch}-]*[${ch}])?\\.)+(?:${TLD})(?![${ch}_@＠]|\\.[${ch}])`
const bare = (ch: string) => `${bareHost(ch)}(?:/(?:[^\\s${CJK}]*${END})?)?`
// X links a name with accented letters too (café.fr); bsky.app only plain ones. Not other
// scripts or digits: Japanese right before example.com is text, and so is ١.fr.
const LINK = new RegExp(
  `(?:https?://[^\\s${CJK}]*${END})|(?:${bare('\\p{Script=Latin}0-9')})`,
  'giu',
)
// How X reads a link (twitter-text): the domain ending must be real, and the path stops at a
// character a link can't hold, so 東京 or （無料） right after it is text. A path ends on a letter,
// digit or one of = _ # / + -, and takes brackets only in pairs. Without https://, a query
// (?q=1) needs a path before it.
const X_CH = `[\\p{Script=Latin}\\p{Script=Cyrillic}\\u0300-\\u036f0-9!*';:=+,.$/%#\\[\\]\\-–_~&|@]`
const X_END = `[\\p{Script=Latin}\\p{Script=Cyrillic}\\u0300-\\u036f0-9=_#/+\\-]`
const X_PARENS = `\\((?:${X_CH}|\\(${X_CH}*\\))*\\)`
const X_PATH = `/(?:(?:${X_CH}|${X_PARENS})*(?:${X_END}|${X_PARENS}))?`
const X_QUERY = `(?:\\?[a-z0-9!?*'@();:&=+$/%#\\[\\]\\-_.,~|]*[a-z0-9\\-_&=#/])?`
const X_HOST = `(?:[\\p{L}\\p{N}](?:[\\p{L}\\p{N}-]*[\\p{L}\\p{N}])?\\.)+(?:${TLD})(?![a-z0-9@+-])`
const X_LINK = new RegExp(
  `https?://${X_HOST}(?::\\d+)?(?:${X_PATH})?${X_QUERY}|${bareHost('\\p{Script=Latin}0-9')}(?![a-z0-9@+-])(?:${X_PATH}${X_QUERY})?`,
  'giu',
)
/** A link typed without https:// ("wingpost.app/docs"), which bsky.app links too. */
export const BARE_LINK = new RegExp(bare('a-z0-9'), 'giu')
/** A stock in a post ("$AAPL") as X reads it: a word of its own, one to six letters ("$BRK.A" too). */
export const X_CASHTAG = /(?<!\S)\$[a-z]{1,6}(?:[._][a-z]{1,2})?(?![^\s\p{P}\p{S}])/giu
/** The same as bsky.app reads it. */
export const CASHTAG = /(?<![^\s(])\$[a-z][a-z0-9]{0,4}(?![^\s.,;:!?)"'’])/giu
/** What a #tag on Bluesky runs over: up to a space, also one that does not show (pasted text has some). */
export const BSKY_TAG = `[^\\s\\u00AD\\u2060\\u200A-\\u200D\\u20E2${TURNS}]`
// An emoji shown as one (so © and ® are letters unless followed by the emoji sign U+FE0F).
const EMOJI =
  /\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|\p{Regional_Indicator}|\u20E3/u

function weigh(text: string): number {
  let n = 0
  for (const { segment } of seg.segment(text)) {
    if (EMOJI.test(segment)) {
      n += 2
      continue
    }
    for (const ch of segment) {
      const c = ch.codePointAt(0)!
      n += LIGHT.some(([a, b]) => c >= a && c <= b) ? 1 : 2
    }
  }
  return n
}

function countX(text: string): number {
  let n = 0,
    last = 0
  for (const m of text.matchAll(X_LINK)) {
    n += weigh(text.slice(last, m.index)) + 23
    last = m.index + m[0].length
  }
  return n + weigh(text.slice(last))
}

/** How many hashtags a text has. */
export const tagCount = (text: string) => text.match(/#[\p{L}\p{M}\p{N}_]+/gu)?.length ?? 0

/** Each hashtag in a text, as typed: not a number alone (#1), nor a link's #part. */
export const tagsIn = (text: string) =>
  text
    .replace(/https?:\/\/\S+/gi, ' ')
    .match(/(?<![\p{L}\p{M}\p{N}_/&?=.#-])#[\p{M}\p{N}_]*\p{L}[\p{L}\p{M}\p{N}_]*/gu) ?? []

/** Whether X makes a link of something in the text (it charges more for the post then). */
export const linksOnX = (text: string) => text.search(X_LINK) >= 0

/** An account on X that gets the same words as another one there: X's rules forbid that. */
export const sameOnX = <T extends { id: string; look: string }>(
  channels: T[],
  text: string,
  overrides: Record<string, string>,
) => {
  const said = (c: T) => (overrides[c.id] ?? text).trim()
  const onX = channels.filter((c) => c.look === 'x')
  return onX.find((c, i) => onX.slice(0, i).some((b) => said(b) === said(c)))
}

/**
 * Different links in a text, as Threads counts them: with or without https:// (so www.a.com and
 * https://www.a.com are one link).
 */
export const linkCount = (text: string) =>
  new Set(text.match(LINK)?.map((l) => l.replace(/^https?:\/\//i, ''))).size

/** Links in post text (a phone may type "Https://"), without trailing punctuation or quotes (brackets only when opened inside). A quote inside stays in it (wiki/Hitchhiker's_Guide). */
export const LINK_RE = new RegExp(`https?://[^\\s<>${CJK}]*${END}`, 'giu')

/** The first link in the text, as a full address; with `bare`, also one typed without https://. */
export function firstLink(text: string, bare = false): string | undefined {
  const m = text.match(bare ? LINK : LINK_RE)?.[0]
  return m && !/^https?:\/\//i.test(m) ? `https://${m}` : m
}

/** A link to a post on Bluesky: its author (a handle or DID) and its key. */
export const BSKY_POST = /^https?:\/\/bsky\.app\/profile\/([^/?#]+)\/post\/(\w+)/i

/** A link to a post on Threads. */
export const THREADS_POST =
  /^https?:\/\/(?:www\.)?threads\.(?:com|net)\/(?:@[\w.]+\/post|t)\/[\w-]+/i

/**
 * The id of the post a link leads to on the Mastodon server `host`: one of its own, or one from
 * another server as it shows it (https://mine.social/@ana@other.social/123).
 */
export function mastodonPost(link: string | undefined, host: string): string | undefined {
  const u = URL.parse(link ?? '')
  return u?.host === host ? /^\/@[^/]+\/(\d+)\/?$/.exec(u.pathname)?.[1] : undefined
}

/** The id of the note a link leads to on the Misskey server `host`. */
export function misskeyNote(link: string | undefined, host: string): string | undefined {
  const u = URL.parse(link ?? '')
  return u?.host === host ? /^\/notes\/(\w+)$/.exec(u.pathname)?.[1] : undefined
}

/** How bsky.app shows a link: no scheme, and a path over 15 characters cut to 13 and "...". */
export function shortLink(url: string): string {
  try {
    const u = new URL(url)
    // What only visitor counters read stays out of sight.
    const asked = u.search
      .slice(1)
      .split('&')
      .filter((q) => q && !q.startsWith('utm_'))
    const search = asked.length ? `?${asked.join('&')}` : ''
    const path = (u.pathname === '/' ? '' : u.pathname) + search + u.hash
    return u.host + (path.length > 15 ? path.slice(0, 13) + '...' : path)
  } catch {
    return url
  }
}

/** Bluesky posts links shortened, and counts the text as posted. */
const asBluesky = (text: string) => text.replace(LINK_RE, shortLink)
const countBluesky = (text: string) => graphemes(asBluesky(text))

const utf8 = new TextEncoder()
/** Bytes of the text as posted (Bluesky also takes at most 3000, which many emoji reach first). */
export const bytesFor = (id: string, text: string) =>
  utf8.encode(id === 'bluesky' ? asBluesky(text) : text).length

/**
 * A reply as sent to the people it must name (Mastodon only tells people about a reply that mentions
 * them): each one in `mention` ("@ann @bo@other.example") the text does not name yet goes first, in
 * that order. Any case counts ("@Ann@other.example," and "(@ann" name @ann; "@annie" does not), and
 * someone on your own server (`home`) is named by "@lou" and "@lou@home" alike.
 */
export function withMention(
  mention: string | null | undefined,
  text: string,
  home?: string | null,
): string {
  if (!mention) return text
  const words = new Set(
    text
      .toLowerCase()
      .split(/\s+/)
      .map((w) => w.replace(/^[^\w@]+/, '').replace(/\W+$/, '')),
  )
  const named = (n: string) => {
    const m = n.toLowerCase()
    return (
      words.has(m) ||
      (!!home && !m.slice(1).includes('@') && words.has(`${m}@${home.toLowerCase()}`))
    )
  }
  const missing = mention.split(' ').filter((n) => !named(n))
  return missing.length ? `${missing.join(' ')} ${text}` : text
}

/** Mastodon counts each link as 23 characters, and @name@server as @name (names may hold . and -). */
const countMastodon = (text: string) =>
  graphemes(
    text
      .replace(LINK_RE, 'x'.repeat(23))
      .replace(/(^|[^\w@])(@\w+(?:[.-]+\w+)*)@[\w.-]+\.[a-z]{2,}/gi, '$1$2'),
  )

/** Threads counts characters, but each emoji as its UTF-8 bytes (usually 4). */
function countThreads(text: string): number {
  let n = 0
  for (const { segment } of seg.segment(text))
    n += EMOJI.test(segment) ? utf8.encode(segment).length : 1
  return n
}

/** How a link is written in a post: X, Mastodon and Threads drop the scheme and cut it, Bluesky shortens it, the rest show it as typed. */
export function shownLink(id: string, u: string) {
  if (id === 'bluesky') return shortLink(u)
  const max = ({ x: 25, mastodon: 30, threads: 30 } as Record<string, number>)[id]
  if (!max) return u
  const bare = u.replace(/^https?:\/\/(www\.)?/i, '')
  return bare.length > max ? bare.slice(0, max) + '…' : bare
}

/** UTF-16 code units, as JavaScript counts. */
const codeUnits = (text: string) => text.length

/**
 * Discord reads Markdown, so what is not meant as such goes escaped to show as written: "¯\\_(ツ)_/¯"
 * keeps its arm and 2*3*4 stays upright. Links stay as they are.
 */
export const discordText = (text: string) => remarked(text, escaped)
/** What else Misskey reads is left to it: $[tada yay] and :blobcat: are typed on purpose. */
export const misskeyText = (text: string) => remarked(text, undefined, ['<i>', '</i>'])
function escaped(text: string) {
  const esc = (s: string) =>
    s
      .replace(/[\\*_~|`]/g, '\\$&')
      .replace(/^([^\S\n]*)([#>-])/gm, '$1\\$2')
      .replace(/^([^\S\n]*\d+)\.(?=\s)/gm, '$1\\.')
  let out = ''
  let at = 0
  for (const m of text.matchAll(LINK_RE)) {
    out += esc(text.slice(at, m.index)) + m[0]
    at = m.index + m[0].length
  }
  return out + esc(text.slice(at))
}

/** Pixelfed takes what follows a "<" for a tag, and drops it: "I <3 this" would end at "I". */
export const pixelfedText = (text: string) => text.replace(/<(?=\S)/g, '< ')

/** YouTube takes no "<" and ">": it gets signs that look like them. */
export const youtubeText = (text: string) => text.replaceAll('<', '‹').replaceAll('>', '›')
/** A video's title is the first line, and the rest its description. A longer line stays there whole. */
export const youtubeWords = (text: string) => titled(youtubeText(text))
/** The same on PeerTube, which takes no title or description of one or two characters. */
export function peertubeWords(text: string) {
  const { title, description } = titled(text, 120)
  return { title: title.padEnd(3, '.'), description: description && description.padEnd(3, '.') }
}
/**
 * A post as an article: its first line is the title, but the words stay whole where that line is too
 * long for one or has a link. Hashtags alone on the last line are its tags.
 */
export function articleWords(text: string) {
  // Photos placed above the title come right under it.
  const all = text.trim().replace(/^((?:\[photo \d+\]\s*\n\s*)+)(.+)/i, '$2\n\n$1')
  const last = all.match(/(?<!\s)(?=[^\S\n]*\n)\s+((?:#[\p{L}\p{M}\p{N}_]+[^\S\n]*)+)$/u)
  const { title, description } = titled(last ? all.slice(0, last.index) : all, 120)
  const plain = withoutMarkdown(title).replace(/^#+ /, '')
  const words = plain.replace(LINK_RE, '').replace(/[\s:]+$/, '')
  return {
    title: words || plain,
    body: words === plain ? description : all.slice(0, last?.index),
    /** The words with the line of the title. */
    whole: all.slice(0, last?.index),
    tags: last
      ? last[1]
          .trim()
          .split(/\s+/)
          .map((t) => t.slice(1))
      : [],
  }
}
/**
 * A post on a personal blog, where short ones have no title. The first line is one when more follows
 * it, and it does not look like a sentence of its own.
 */
export function blogWords(text: string) {
  const words = articleWords(text)
  const line = words.whole.split('\n')[0].trim()
  const isTitle =
    withoutPlaces(words.body) && !words.title.endsWith('…') && !/[.,;:…]$|https?:/i.test(line)
  return isTitle ? words : { ...words, title: '', body: words.whole }
}
/** What an article says where a channel looks like `look`. */
export const wordsOn = (look: string | undefined, text: string) =>
  look === 'micropub' ? blogWords(text) : articleWords(text)
const TAG = /(?<![\p{L}\p{N}_&/#])#([\p{L}\p{M}\p{N}_]+)/gu
const TAGS_ALONE = /(?:^|(?<!\s)(?=[^\S\n]*\n))\s*(?:#[\p{L}\p{M}\p{N}_]+[^\S\n]*)+$/u
/** A post on Tumblr: every hashtag is a tag of it, and those alone on the last line are not said too. */
export function tumblrWords(text: string) {
  const all = text.trim()
  const tags = Array.from(all.replace(LINK_RE, ' ').matchAll(TAG), ([, t]) => cut(t, 140))
  return { words: all.replace(TAGS_ALONE, '').trim(), tags: [...new Set(tags)].slice(0, 30) }
}
function titled(text: string, max = 100) {
  const all = text.trim()
  const line = all.split('\n')[0].trim()
  if (line.length <= max) return { title: line, description: all.slice(line.length).trim() }
  // No letter or emoji cut in two.
  let start = ''
  for (const { segment } of seg.segment(line)) {
    if (start.length + segment.length >= max) break
    start += segment
  }
  return { title: `${start.replace(/\s+\S*$/, '') || start}…`, description: all }
}

/** Where a post leads to its first link by a button or a click on it: one at the end is not said too. */
export function linkApart(text: string, button?: Button | null) {
  // The one that calls leads nowhere else.
  const link = button === 'call' ? undefined : firstLink(text)
  const all = text.trim()
  return { words: link && all.endsWith(link) ? all.slice(0, -link.length).trim() : all, link }
}

/** A pin's title and description, in the same way. */
export function pinWords(text: string) {
  const { words, link } = linkApart(text)
  return { ...titled(words), link }
}

/**
 * The first line of photos on TikTok is their title, where more follows and TikTok would leave
 * nothing out of it: it takes hashtags and links off.
 */
export function tiktokWords(text: string) {
  const all = text.trim()
  const line = all.split('\n')[0].trim()
  const rest = all.slice(line.length).trim()
  return rest && line.length <= 90 && !/#|https?:/i.test(line)
    ? { title: line, description: rest }
    : { title: '', description: all }
}

/**
 * How each platform counts characters, by id; the rest count graphemes. The server and the
 * composer (in the browser) both count here, the text as it is saved (NFC).
 */
const COUNT: Record<string, (text: string) => number> = {
  'x': countX,
  'bluesky': countBluesky,
  'mastodon': countMastodon,
  'threads': countThreads,
  // The marks of bold words and links are not sent, nor where a link leads.
  'telegram': (text) => styled(text).text.length,
  'slack': (text) => styled(text).text.length,
  'matrix': (text) => styled(text).text.length,
  'tumblr': (text) => styled(text).text.length,
  'wordpress': (text) => styled(text).text.length,
  'ghost': (text) => styled(text).text.length,
  'blogger': (text) => styled(text).text.length,
  'devto': (text) => styled(text).text.length,
  'micropub': (text) => styled(text).text.length,
  'x-article': (text) => styled(text).text.length,
  'nostr-article': (text) => styled(text).text.length,
  'bluesky-article': (text) => styled(text).text.length,
  'listmonk': (text) => styled(text).text.length,
  'buttondown': (text) => styled(text).text.length,
  'youtube': codeUnits,
  'peertube': codeUnits,
  'tiktok': codeUnits,
  'google': codeUnits,
  'substack': codeUnits,
  'line': codeUnits,
  'zalo': codeUnits,
  'viber': codeUnits,
  // As sent: with its marks, and the rest escaped.
  'discord': (text) => discordText(text).length,
  'misskey': (text) => Array.from(misskeyText(text)).length,
  'pixelfed': (text) => Array.from(pixelfedText(text)).length,
}
export const countFor = (id: string, text: string) =>
  (COUNT[id] ?? graphemes)(text.normalize('NFC'))

/** How much of a post's limit a content warning takes: its words, and what sets the text apart from them. */
export const warningLength = (id: string, words: string) =>
  countFor(id, words) +
  ({ telegram: '\n\n', threads: '\n\n', discord: '\n\n||||' }[id]?.length ?? 0)

/** A channel without threads gets the post and every thread post joined into one. */
const joinThread = (main: string, thread: string[]) =>
  [main, ...thread].filter((s) => s.trim()).join('\n\n')

/** Posts a thread may add after the first. */
export const MAX_THREAD = 25
/** Characters of alt text a file may have (Mastodon's limit; others cut it to theirs). */
/** What an article may say about itself: what Ghost takes. */
export const MAX_SUMMARY = 300
export const MAX_ALT = 1500
/** The largest file the media library takes: a tar file, as a backup is, holds none over 8.5 GB. */
export const MAX_UPLOAD = 8_000_000_000
/** As many files as a post takes where it takes the most. */
export const MAX_FILES = 20
/** Larger files are sent in pieces of this size: Cloudflare, for one, refuses more than 100 MB at once. */
export const PIECE = 50_000_000

/**
 * A thread without its empty posts (no words, no files), and the files in the order of the posts
 * they go with (`part`: 0 is the first post). One on a post that is not there goes with the first.
 */
export function tidyThread<T extends { part?: number }>(thread: string[], files: T[]) {
  const kept = [...thread.keys()].filter(
    (i) => thread[i].trim() || files.some((m) => m.part === i + 1),
  )
  return {
    thread: kept.map((i) => thread[i]),
    files: files
      .map((m) => ({ ...m, part: kept.indexOf((m.part ?? 0) - 1) + 1 }))
      .toSorted((a, b) => a.part - b.part),
  }
}

/** A thread that was changed in one place and its files in another: each file keeps its post, with the words of that in `other`. */
export const threadWith = (thread: string[], other: string[], files: { part?: number }[]) =>
  Array.from(
    { length: Math.max(thread.length, ...files.map((f) => f.part ?? 0)) },
    (_, i) => thread[i] ?? (files.some((f) => f.part === i + 1) ? other[i] : '') ?? '',
  )

/**
 * The thread and the files that one channel gets: without the files that leave it out (`skip`), and
 * only the first post where the thread does (`noThread`).
 */
export function onChannel<T extends { part?: number; skip?: string[] }>(
  id: string,
  post: { thread?: string[]; noThread?: string[] },
  files: T[],
) {
  const alone = !!post.noThread?.includes(id)
  const inOrder = files.toSorted((a, b) => (a.part ?? 0) - (b.part ?? 0))
  return tidyThread(
    alone ? [] : (post.thread ?? []),
    // The number that the words place a photo by is the same on every channel.
    inOrder
      .map((m, i) => ({ ...m, n: i + 1 }))
      .filter((m) => !m.skip?.includes(id) && !(alone && m.part)),
  )
}

/** Each post of a thread has its own files here; elsewhere all of them go with the first. */
export const filesPerPart = (threads: string | false) =>
  threads === 'replies' || threads === 'messages'

/**
 * What one channel is sent, part by part: the post and its thread posts, or all of it joined in
 * one. A thread post with files only is no comment.
 */
export const textFor = (threads: string | false, main: string, thread: string[]) =>
  threads
    ? [main, ...(filesPerPart(threads) ? thread : thread.filter((s) => s.trim()))]
    : [joinThread(main, thread)]

/** A line of hashtags only. */
const TAGS_ONLY = /^\s*(#\S+\s*)+$/
/**
 * A poll's question and what else one channel is sent with it, for platforms that show the question
 * on its own: the last line of the post, hashtags aside.
 */
export function askFor(threads: string | false, main: string, thread: string[]) {
  const lines = main.split('\n')
  const words = lines.findLastIndex((l) => l.trim() && !TAGS_ONLY.test(l))
  const at = words < 0 ? lines.findLastIndex((l) => l.trim()) : words
  const rest = lines.filter((_, i) => i !== at).join('\n')
  return {
    question: withoutMarkdown(lines[at]?.trim() ?? ''),
    rest: textFor(threads, rest.replace(/\n{3,}/g, '\n\n').trim(), thread)[0],
  }
}

const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' })
/** Ways to cut a text, the nicest first: at paragraphs, lines, sentences, words, characters. */
const CUTS: ((s: string) => string[])[] = [
  (s) => s.split(/(?=\S)(?<=\n\s*\n)/),
  (s) => s.split(/(?<=\n)/),
  (s) => {
    const out: string[] = []
    for (const { segment } of sentences.segment(s))
      // A ? or . inside a link ends no sentence.
      if (!out.length || /[\s。！？]$/.test(out.at(-1)!)) out.push(segment)
      else out[out.length - 1] += segment
    return out
  },
  (s) => s.split(/(?<=\s)(?=\S)/),
  (s) => [...seg.segment(s)].map((x) => x.segment),
]
/** Cuts a long text into the posts of a thread, each as full as `fits` allows. */
export function toThread(text: string, fits: (part: string) => boolean): string[] {
  const parts = ['']
  const put = (piece: string, how: number) => {
    const now = parts.at(-1)!
    if (fits((now + piece).trim())) parts[parts.length - 1] += piece
    else if (fits(piece.trim()) || how === CUTS.length) parts.push(piece)
    else for (const p of CUTS[how](piece)) put(p, how + 1)
  }
  put(text, 0)
  return parts.map((p) => p.trim()).filter(Boolean)
}

/** What a plain message on Telegram holds: more goes as a rich one, which older apps do not show. */
export const PLAIN = 4096

/**
 * A long text on Threads, whose posts hold 500 characters: the post has the paragraphs that fit, and
 * the rest opens with a press.
 */
export function longWords(text: string) {
  const fits = (part: string) => countThreads(part) <= 500
  if (fits(text)) return { words: text, rest: '' }
  let start = ''
  for (const p of CUTS[0](text)) {
    if (!fits((start + p).trim())) break
    start += p
  }
  const words = start.trim() || toThread(text, fits)[0]
  return { words, rest: text.trim().slice(words.length).trim() }
}

/**
 * A website as typed, or as copied from its dashboard: a blog may be in a folder of it. Always with
 * https, without which WordPress takes no app password.
 */
export function siteOf(typed: string): URL | null {
  const u = URL.parse(`https://${typed.trim().replace(/^https?:\/\//i, '')}`)
  if (!u?.hostname.includes('.')) return null
  return new URL(`${u.pathname.replace(/\/+(wp-(admin|login)\b.*|ghost(\/.*)?)?$/, '')}/`, u)
}
