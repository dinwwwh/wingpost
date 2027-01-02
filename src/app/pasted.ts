import { bare, withoutOffer } from './plan/written'

/**
 * How a post of a thread begins: "1/", "2/7", "**3/7**", "(4/7)" or "🧵 1/", which stay in it, and
 * "Tweet 5:", which does not.
 */
const NUMBER = /^[^\p{L}\p{N}\n]{0,8}(\d{1,2})\/(\d{1,2})?(?![\d/])/u
const named = (what: string) =>
  new RegExp(
    String.raw`^[^\p{L}\p{N}\n]{0,8}(?:${what}) ?#?(\d{1,2})(?: ?(?:\/|of) ?(\d{1,2}))?(?: ?\([^()\n]{1,30}\))?(?: ?[*_]{0,3}[:.)–—-][*_]{0,3}|[*_\])]{0,3}$)\s*`,
    'iu',
  )
const POST = named('tweet|post|skeet|part')
const SLIDE = named('slide|page|card|frame|trang|folie|diapo|diapositiva')
/** "(2/7)" at the end of a post, which then has the lines above it. */
const AT_END = /\S\s+[([]?(\d{1,2})\/(\d{1,2})[)\]]?$/
/** "Here’s a thread on rye:" */
const SAID = /^(?:sure|here|absolutely|certainly|of course|great)\b[^\n]*[:!.]$/i

/** The posts of a thread written in one text, each with its number. Null where it is none. */
export function threadIn(text: string): string[] | null {
  const posts: string[] = []
  const totals = new Set<string | undefined>()
  let opening = ''
  for (const line of withoutOffer(text).trim().split('\n')) {
    const mark = POST.exec(line.trimEnd())
    const [, number, total] = mark ?? NUMBER.exec(line) ?? []
    if (Number(number) === posts.length + 1) {
      posts.push(mark ? line.slice(mark[0].length) : line)
      totals.add(total)
    } else if (posts.length) posts[posts.length - 1] += `\n${line}`
    else opening += `${line}\n`
  }
  // "1/2 cup of milk" and "2/3 cup of flour" count to no end of theirs.
  if (!posts.length) return endingIn(text)
  if (posts.length < 2 || [...totals].some((n) => n && Number(n) !== posts.length)) return null
  const first = opening.trim()
  const all = [...(first && !SAID.test(first) ? [first] : []), ...posts]
    // A line between the posts goes too.
    .map((p) => p.replace(/\n[ \t]*[-*_]{3,}\s*$/, '').trim())
  return all.every(Boolean) ? all : null
}

function endingIn(text: string) {
  const posts = ['']
  const totals: number[] = []
  for (const line of text.trim().split('\n')) {
    posts[posts.length - 1] += `${line}\n`
    const [, number, total] = AT_END.exec(line.slice(-100).trimEnd()) ?? []
    if (Number(number) !== posts.length) continue
    totals.push(Number(total))
    posts.push('')
  }
  // Nothing comes after the last one.
  if (posts.pop() || totals.length < 2 || totals.some((n) => n !== totals.length)) return null
  return posts.map((p) => p.trim())
}

/** "Caption: …" and "Hashtags: …", below or above the slides. */
const CAPTION =
  /^[^\p{L}\p{N}\n]{0,8}(?:(?:instagram|linkedin|post|suggested) )?(?:caption|chú thích|hashtags?)[*_ ]{0,3}:[*_]{0,3}[ \t]*/iu
/** "Headline: …" in a slide is its words, and "Visual: …" what to draw. */
const LABEL =
  /^[^\p{L}\p{N}]{0,8}(?:headline|title|heading|text|body|copy|sub-?(?:text|heading|title|headline)|hook|cover|intro|outro|cta|call to action|on-screen text)[*_]{0,3}:[*_]{0,3}\s*/iu
const HEADLINE = /^[^\p{L}\p{N}]{0,8}(?:headline|title|heading|hook)[*_]{0,3}:/iu
const ROLE = /^(?:title|headline|hook|body|cover|intro|outro|cta|call to action)$/i
const DRAW =
  /^[^\p{L}\p{N}]{0,8}(?:visuals?|images?|designs?|photos?|pictures?|graphics?|background|illustration|icons?)(?: [a-z]+)?[*_]{0,3}:/iu

/**
 * The slides of a carousel as an assistant writes them ("Slide 1: …", "Slide 2: …"), and what else is
 * in the text, such as its caption. Null where there are none.
 */
export function slidesIn(text: string): { slides: string[]; rest: string } | null {
  const slides: string[][] = []
  const before: string[] = []
  let rest: string[] | undefined
  for (const line of withoutOffer(text).trim().split('\n')) {
    const mark = rest ? null : SLIDE.exec(line.trimEnd())
    if (mark && Number(mark[1]) === slides.length + 1) {
      slides.push([line.slice(mark[0].length)])
    } else if (slides.length && (rest || CAPTION.test(line))) (rest ??= []).push(line)
    else (slides.at(-1) ?? before).push(line)
  }
  if (slides.length < 2) return null
  const all = slides.map(([title, ...lines]) => {
    const said = [title, ...lines]
      .filter((l) => !DRAW.test(l) && !/^\s*[-*_]{3,}\s*$/.test(l))
      .map((l) =>
        bare(l.replace(LABEL, '').replace(/\*\*|^\s*[*_](?=\S)|(?<=\S)[*_]\s*$/g, '')).trim(),
      )
      .filter(Boolean)
    // "Slide 1 – Hook", and the words below it.
    const isRole = said.length > 1 && (ROLE.test(said[0]) || lines.some((l) => HEADLINE.test(l)))
    return (isRole && title.trim() ? said.slice(1) : said).join('\n')
  })
  if (!all.every(Boolean)) return null
  const first = before.join('\n').trim()
  const words = [...(SAID.test(first) ? [] : first.split('\n')), ...(rest ? ['', ...rest] : [])]
  return {
    slides: all,
    rest: words
      .map((l) => l.replace(CAPTION, ''))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  }
}
