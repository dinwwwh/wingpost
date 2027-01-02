type Json = Record<string, unknown>

const isObject = (x: unknown): x is Json => !!x && typeof x === 'object' && !Array.isArray(x)

/** What may be JSON in `raw`: also between the lines ``` of an assistant, or an object on each line. */
function parsed(raw: string) {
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
    : typeof x === 'number'
      ? `${x}`
      : Array.isArray(x)
        ? x
            .map((v) => (deep ? words(v, deep - 1) : ''))
            .filter(Boolean)
            .join(', ')
        : deep && isObject(x)
          ? words(x.url ?? x.text ?? x.content ?? x.name ?? x.id, deep - 1)
          : ''

/** The cells of one post: its thread, and its words for each network, have columns of their own. */
function cellsOf(post: Json) {
  const cells: [name: string, words: string][] = []
  for (const [key, x] of Object.entries(post)) {
    const name = key.replace(/(?<=[a-z])(?=[A-Z])/g, ' ').replaceAll('_', ' ')
    if (/^(thread|parts|tweets)( posts)?$/i.test(name) && Array.isArray(x)) {
      const at = Object.keys(post).find((k) => /^(text|content|caption|post|body)$/i.test(k))
      const said = at && words(post[at])
      const parts = x.map((v) => words(v))
      if (said === undefined) cells.push(['Text', parts.shift() ?? ''])
      else if (parts[0]?.trim() === said.trim()) parts.shift()
      cells.push(...parts.map((c, i): [string, string] => [`Thread ${i + 2}`, c]))
    } else if (isObject(x) && !('url' in x) && Object.values(x).every((v) => typeof v === 'string'))
      cells.push(...Object.entries(x).map(([on, v]): [string, string] => [`${on} text`, words(v)]))
    else {
      cells.push([name, words(x)])
      const alts = [x]
        .flat()
        .map((f) => (isObject(f) ? words(f.alt ?? f.alt_text ?? f.altText) : ''))
      if (alts.some(Boolean)) cells.push(['Alt text', alts.join(' || ')])
    }
  }
  return cells
}

/** The rows of a plan in JSON, as an assistant or a program gives it: a list of posts, or an object with one. */
export function rowsOfJson(raw: string): string[][] | null {
  const all = parsed(raw)
  const isList = (x: unknown): x is Json[] => Array.isArray(x) && x.length > 0 && x.every(isObject)
  const list = [all, ...(isObject(all) ? Object.values(all) : [])].find(isList)
  if (!list) return null
  const posts = list.map(cellsOf)
  const heads = Array.from(new Set(posts.flatMap((p) => p.map(([name]) => name))))
  return [heads, ...posts.map((p) => heads.map((h) => p.find(([name]) => name === h)?.[1] ?? ''))]
}
