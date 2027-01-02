// Posts that an assistant wrote below each other, with only a day, a number or a name over each.
import { addDays } from '../time'
import { dayOfWeek, isDayName } from './times'
import { bare, CAPTION, isDrawing, RULE, withoutOffer } from './written'

/** "**Tweet 5:** …", "### Option B (short)" or "Slide 2 – Hook": what stands in front, and its number. */
export const numbered = (what: string) =>
  new RegExp(
    String.raw`^[^\p{L}\p{N}\n]{0,8}(?:${what}) ?#?(\d{1,2}|[a-h](?![\p{L}\p{N}]))(?: ?(?:\/|of) ?(\d{1,2}))?(?: ?\([^()\n]{1,30}\))?(?: ?[*_]{0,3}[:.)–—-][*_]{0,3}|[*_\])]{0,3}$)\s*`,
    'iu',
  )
/** The place in the alphabet of a letter, or the number itself. */
export const countOf = (mark = '') =>
  /^[a-h]$/i.test(mark) ? mark.toLowerCase().charCodeAt(0) - 96 : Number(mark)

const POST = numbered(
  'post|tweet|caption|bài(?: đăng| viết)?|beitrag|publicaci[oó]n|publication|publicação|bericht',
)
const DAYS = numbered('day|ngày|día|dia|tag|jour|giorno|dag')
/** "1. ", "2) " or "3️⃣ ". */
const NUMBER = /^[*_#\s]{0,6}(\d{1,2})(?:[.)]|\uFE0F?\u20E3)[*_]{0,3}\s+/u
/** "Monday – Fresh start", "**Tue:** Rye is back" or "### Thứ 2". */
const DAY =
  /^[^\p{L}\p{N}\n]{0,8}((?:thứ |chủ )?[\p{L}\d-]{2,13}\.?)(?: ?[*_]{0,3}(?:[:–—|]|-(?=\s))[*_]{0,3}|[*_]{0,3}$)\s*/iu
/** "**Week 2: Engagement**": over some posts, and in none. */
export const WEEK =
  /^[^\p{L}\p{N}\n]{0,8}(?:week|tuần|semana|woche|semaine|settimana) ?#?\d{1,2}(?!\d)[^\n]{0,60}$/iu
/** "Here are 5 tweets about rye:", and not "5 tips for your bread:". */
const OF_POSTS =
  /(?<!\p{L})(?:posts?|tweets?|captions?|content|bài (?:đăng|viết)|đăng bài|nội dung|beiträge|publicaciones|publications|postagens|publicações|legendas?|légendes|berichten)(?!\p{L})[^\n]*[:：]\W*$/iu

/** "Theme: Motivation" says what a post is about. */
const THEME =
  /^[^\p{L}\n]{0,8}(?:theme|topic|(?:content )?pillar|goal|objective|format|type|tone)[*_ ]{0,3}:/iu

export type Listed = { mark: string; title: string; words: string }

/**
 * The texts below or behind the lines that `mark` finds (what is in front, and which one it is), and
 * what stands before the first.
 */
export function listed(text: string, mark: (line: string, n: number) => string[] | null) {
  const all: Listed[] = []
  let before = ''
  for (const line of text.split('\n')) {
    const [front, at] = mark(line.trimEnd(), all.length + 1) ?? []
    if (front !== undefined)
      all.push({
        mark: at,
        title: line.slice(front.length).replaceAll('**', '').trim(),
        words: '',
      })
    else if (all.length) all.at(-1)!.words += `${line}\n`
    else before += `${line}\n`
  }
  return { all, before: before.trim() }
}

/** Without hashtags and links: whether that leaves any words. */
const hasWords = (text: string) => /\p{L}/u.test(text.replace(/https?:\S+|#\S+/g, ''))

/**
 * What each of them says. "Option 1: Playful" has the words below it; "Option 1: Rye is back!" is
 * the first of them, with its hashtags below.
 */
export function wordsOf(all: Listed[]) {
  const own = all.map(({ title, words }) => ({
    title,
    words: bare(words.trim().replace(/\n[ \t]*[-*_]{3,}$/, '')),
  }))
  const isTitle = own.every(
    ({ title, words }) => !title || (!/[.!?…#]|(?:\S+\s+){5}/.test(title) && hasWords(words)),
  )
  return own.map(({ title, words }) =>
    isTitle ? words : bare([title, words].filter(Boolean).join('\n')),
  )
}

/** Without "Caption:" in front, and what picture to take. */
const onlyWords = (words: string) =>
  bare(
    words
      .split('\n')
      .filter((l) => !isDrawing(l) && !WEEK.test(l) && !THEME.test(l))
      .map((l) => l.replace(CAPTION, ''))
      .join('\n')
      .trim(),
  )

/**
 * Such posts as the rows of a plan, those of a week from the day after `today` on. Without it, those of
 * a week are left out. Null for a text that is one, also one with a list in it.
 */
export function listedPosts(raw: string, today?: string): string[][] | null {
  const text = withoutOffer(raw).trim()
  const inOrder = (is: RegExp) => (line: string, n: number) => {
    const found = is.exec(line)
    return found && countOf(found[1]) === n ? [...found] : null
  }
  const onDay = (line: string) => {
    const found = DAY.exec(line)
    return found && isDayName(found[1]) && dayOfWeek(found[1]) !== undefined ? [...found] : null
  }
  for (const [mark, isSure] of [
    [inOrder(POST), true],
    [inOrder(DAYS), false],
    [onDay, false],
    [inOrder(NUMBER), false],
  ] as const) {
    const { all, before } = listed(text, mark)
    if (all.length < 2 || (mark === onDay && !today)) continue
    const intro = before
      .split('\n')
      .filter((l) => l.trim() && !WEEK.test(l) && !RULE.test(l))
      .join('\n')
    const apart = all.every(({ words }, i) =>
      i < all.length - 1 ? /^\n$/.test(words) : !words.trim(),
    )
    // A list with nothing before or after it, each of it apart, and no step of a recipe.
    const isAlone =
      mark !== onDay && !intro && apart && all.length > 2 && all.every((x) => x.title.length > 30)
    // The days alone are also over what is on them, such as classes and opening hours.
    const isWeek =
      mark === onDay && !intro && all.every((x) => !x.title && x.words.trim().length > 30)
    if (!isSure && !isAlone && !isWeek && !(OF_POSTS.test(intro) && !intro.includes('\n'))) continue
    const posts = wordsOf(all).map(onlyWords)
    if (!posts.every(hasWords)) continue
    if (mark !== onDay) return [['Caption'], ...posts.map((p) => [p])]
    // The next Monday, the Tuesday after it, and so on.
    let day = today!
    const rows = posts.map((p, i) => {
      do day = addDays(day, 1)
      while (new Date(day).getUTCDay() !== dayOfWeek(all[i].mark))
      return [day, p]
    })
    return [['Date', 'Caption'], ...rows]
  }
  return null
}
