// Posts that an organisation gives its members, partners or staff to share: a page or a document with one after the other.
import { tabOn } from './channels'

/** The same hashtag or link in so many paragraphs: no single post has that. */
const LEAST = 3
/** And in so large a part of them. */
const PART = 0.6

const TAG =
  /#[\p{L}\p{M}\p{N}_]+|(?:https?:\/\/|www\.)[^\s<>()]+|(?<![\w.@/-])[a-z\d-]+\.[a-z]{2,6}\/[^\s<>()]*/giu
const tagsIn = (words: string) =>
  new Set((words.match(TAG) ?? []).map((t) => t.toLowerCase().replace(/[.,;:!?]+$/, '')))
/** "Share these posts using the hashtag #rye": how to go about it. */
const isHow = (words: string) =>
  /(?<!\p{L})hashtags?(?!\p{L})/iu.test(words) &&
  /\b(?:posts?|posting|tweets?|captions?|messages?|shar(?:e|ing)|include)\b|:$/i.test(words)
const POINT = /^[ \t]*[-*•▪●◦·–][ \t]+/

const isHeading = (words: string) =>
  !!words && words.length < 80 && !/\n|[.!?…]$/.test(words) && !tagsIn(words).size

/** "Facebook", "Sample posts for LinkedIn:" or "Suggested tweets": where those below it go. */
function networkOf(heading: string) {
  const what = heading
    .replace(/^[*_#\s]+|[*_#:\s]+$/g, '')
    .replace(/^(?:sample|suggested|example|draft) /i, '')
    .replace(/^(?:posts?|captions?|messages?) (?:for|on) /i, '')
  return /^tweets?(?! about)/i.test(what) ? 'X' : tabOn(what)
}

/** Such posts as the rows of a plan. Null for other texts. */
export function givenOut(text: string): string[][] | null {
  const parts: { words: string; on: string }[] = []
  let on = ''
  const lines = text.split('\n').map((l) => l.trim())
  const times = Map.groupBy(lines.filter(isHeading), (l) => l)
  // One right above a post, without an empty line: the name of a network, or what comes again.
  const apart = lines.map((l) =>
    isHeading(l) && (times.get(l)!.length > 1 || networkOf(l)) ? `\n${l}\n` : l,
  )
  for (const part of apart.join('\n').split(/\n[ \t]*\n|\n(?=[ \t]*[-*•▪●◦·–][ \t])/)) {
    const words = part.replace(POINT, '').trim()
    if (!words || isHow(words)) continue
    const tags = tagsIn(words)
    if (isHeading(words)) on = networkOf(words) ?? on
    // Hashtags and links that stand alone belong to the words above.
    else if (parts.length && tags.size && !/\p{L}/u.test(words.replace(TAG, '')))
      parts.at(-1)!.words += `\n\n${words}`
    else parts.push({ words, on })
  }
  const count = new Map<string, number>()
  for (const { words } of parts)
    for (const tag of tagsIn(words)) count.set(tag, (count.get(tag) ?? 0) + 1)
  const [tag, most] = [...count].toSorted(([, a], [, b]) => b - a)[0] ?? []
  const has = parts.map((p) => tagsIn(p.words).has(tag))
  // What is said before the first of them, and after the last, is not for others.
  const posts = parts.slice(has.indexOf(true), has.lastIndexOf(true) + 1)
  if (!most || most < LEAST || most < posts.length * PART) return null
  // Above the first network, such a page says how to share them.
  const first = posts.findIndex((p) => p.on)
  return first >= 0
    ? [['Channel', 'Caption'], ...posts.slice(first).map((p) => [p.on, p.words])]
    : [['Caption'], ...posts.map((p) => [p.words])]
}
