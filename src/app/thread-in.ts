/**
 * How a post of a thread begins: "1/", "2/7", "**3/7**", "(4/7)" or "🧵 1/", which stay in it, and
 * "Tweet 5:", which does not.
 */
const NUMBER = /^[^\p{L}\p{N}\n]{0,8}(\d{1,2})\/(\d{1,2})?(?![\d/])/u
const NAMED =
  /^[^\p{L}\p{N}\n]{0,8}(?:tweet|post|skeet|part) ?#?(\d{1,2})(?: ?(?:\/|of) ?(\d{1,2}))?(?: ?\([^()\n]{1,30}\))?(?: ?[*_]{0,3}[:.)–—-][*_]{0,3}|[*_\])]{0,3}$)\s*/iu
/** "Here’s a thread on rye:" */
const SAID = /^(?:sure|here|absolutely|certainly|of course|great)\b[^\n]*[:!.]$/i

/** The posts of a thread written in one text, each with its number. Null where it is none. */
export function threadIn(text: string): string[] | null {
  const posts: string[] = []
  const totals = new Set<string | undefined>()
  let opening = ''
  for (const line of text.trim().split('\n')) {
    const named = NAMED.exec(line.trimEnd())
    const [, number, total] = named ?? NUMBER.exec(line) ?? []
    if (Number(number) === posts.length + 1) {
      posts.push(named ? line.slice(named[0].length) : line)
      totals.add(total)
    } else if (posts.length) posts[posts.length - 1] += `\n${line}`
    else opening += `${line}\n`
  }
  // "1/2 cup of milk" and "2/3 cup of flour" count to no end of theirs.
  if (posts.length < 2 || [...totals].some((n) => n && Number(n) !== posts.length)) return null
  const first = opening.trim()
  const all = [...(first && !SAID.test(first) ? [first] : []), ...posts]
    // A line between the posts goes too.
    .map((p) => p.replace(/\n[ \t]*[-*_]{3,}\s*$/, '').trim())
  return all.every(Boolean) ? all : null
}
