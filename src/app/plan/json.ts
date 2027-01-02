import { isNetwork } from './channels'
import { FILES } from './columns'
import { isDayName } from './times'
import { whenIn } from './when'

type Json = Record<string, unknown>

const isObject = (x: unknown): x is Json => !!x && typeof x === 'object' && !Array.isArray(x)

/** What may be JSON in `raw`: also between the lines ``` of an assistant, or an object on each line. */
function parsed(text: string) {
  const raw = text.replace(/\r\n?/g, '\n')
  const from = /```\w*\n/.exec(raw)
  const to = raw.lastIndexOf('\n```')
  const words = (from && to > from.index ? raw.slice(from.index + from[0].length, to) : raw).trim()
  if (!/^[[{]/.test(words)) return null
  for (const text of [words, `[${words.replace(/\}\s*\n\s*\{/g, '},{')}]`])
    try {
      return JSON.parse(text) as unknown
    } catch {}
  return null
}

/** Only so deep, as `raw` may be anything. */
const words = (x: unknown, deep = 3): string =>
  typeof x === 'string'
    ? x
    : typeof x === 'number' || typeof x === 'boolean'
      ? `${x}`
      : Array.isArray(x)
        ? x
            .map((v) => (deep ? words(v, deep - 1) : ''))
            .filter(Boolean)
            .join(', ')
        : deep && isObject(x)
          ? words(x.url ?? x.src ?? x.text ?? x.content ?? x.name ?? x.id, deep - 1)
          : ''

const TEXT = /^(text|content|caption|copy|post|body|message|tweet|thread|tweets|parts)$/i
const isList = (x: unknown): x is Json[] => Array.isArray(x) && x.length > 0 && x.every(isObject)
const textOf = (post: Json) => Object.keys(post).find((k) => TEXT.test(k))
/** What the name of a list says of its posts: {"facebook": […]}, {"Monday": […]} or {"2031-05-05": […]}. */
const saidBy = (name: string): Json =>
  isNetwork(name) ? { channel: name } : isDayName(name) || whenIn(name)?.d ? { date: name } : {}
/** A text for each network: {"x": "Short", "facebook": "Long"}. */
const isVersions = (x: Json) =>
  Object.entries(x).length > 0 &&
  Object.entries(x).every(([k, v]) => isNetwork(k) && typeof v === 'string')
const placeOf = (post: Json) =>
  words(post.platform ?? post.channel ?? post.network ?? post.platforms ?? post.channels)

/**
 * The posts of a list, also of lists in it: of each day, week or network. `above`: what is said of all in
 * one, such as its date.
 */
function postsIn(x: unknown, above: Json = {}, deep = 4): Json[] {
  if (!deep) return []
  if (isList(x))
    return x.flatMap((p) => {
      const inner = textOf(p) ? [] : postsIn(p, above, deep - 1)
      return inner.length ? inner : [{ ...above, ...p }]
    })
  if (!isObject(x)) return []
  if (isVersions(x)) return [{ ...above, versions: x }]
  // Beside a list, a message is about the plan: "Here are your posts".
  const text = textOf(x)
  if (text && text !== 'message' && typeof x[text] === 'string') return [{ ...above, ...x }]
  const lists = Object.entries(x).filter(
    // Not a "schedule" with the date of them all.
    ([, v]) =>
      (isObject(v) && postsIn(v, {}, deep - 1)[0]) ||
      (isList(v) && v.some((p) => textOf(p) || postsIn(p, {}, deep - 1)[0])),
  )
  const said = Object.fromEntries(
    Object.entries(x).filter(([k]) => k !== text && !lists.some(([name]) => k === name)),
  )
  return lists.flatMap(([k, v]) => postsIn(v, { ...above, ...said, ...saidBy(k) }, deep - 1))
}

/** The cells of one post: its thread, and its words for each network, have columns of their own. */
function cellsOf(post: Json) {
  const cells: [name: string, words: string][] = []
  const alts: string[] = []
  for (const [key, x] of Object.entries(post)) {
    const name = key.replace(/(?<=[a-z])(?=[A-Z])/g, ' ').replaceAll('_', ' ')
    if (/^(thread|parts|tweets)( posts)?$/i.test(name) && Array.isArray(x)) {
      const at = Object.keys(post).find((k) => /^(text|content|caption|post|body)$/i.test(k))
      const said = at && words(post[at])
      const parts = x.map((v) => words(v))
      if (said === undefined) cells.push(['Text', parts.shift() ?? ''])
      else if (parts[0]?.trim() === said.trim()) parts.shift()
      cells.push(...parts.map((c, i): [string, string] => [`Thread ${i + 2}`, c]))
    } else if (isList(x) && x.every((v) => textOf(v) && placeOf(v)))
      cells.push(...x.map((v): [string, string] => [`${placeOf(v)} text`, words(v[textOf(v)!])]))
    else if (
      isObject(x) &&
      !FILES.test(name) &&
      Object.values(x).every((v) => typeof v === 'string')
    )
      // Its words for each network, or its "schedule" with a date and a time.
      cells.push(
        ...Object.entries(x).map(([on, v]): [string, string] => [
          isNetwork(on) ? `${on} text` : on,
          words(v),
        ]),
      )
    else {
      cells.push([name, words(x)])
      if (FILES.test(name) && x)
        for (const f of [x].flat())
          alts.push(isObject(f) ? words(f.alt ?? f.alt_text ?? f.altText) : '')
    }
  }
  if (alts.some(Boolean)) cells.push(['Alt text', alts.join(' || ')])
  return cells
}

/** The rows of a plan in JSON, as an assistant or a program gives it: a list of posts, or an object with one. */
export function rowsOfJson(raw: string): string[][] | null {
  const all = parsed(raw)
  const list = postsIn(all)
  if (!list.length) return null
  const posts = list.map(cellsOf)
  const heads = Array.from(new Set(posts.flatMap((p) => p.map(([name]) => name))))
  return [heads, ...posts.map((p) => heads.map((h) => p.find(([name]) => name === h)?.[1] ?? ''))]
}
