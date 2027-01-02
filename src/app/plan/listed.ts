// Posts that an assistant wrote below each other, with only a day, a number or a name over each.
import { addDays } from '../time'
import { areOn } from './channels'
import { named, WHERE } from './columns'
import { weekIn, weekOver } from './days'
import { givenOut } from './given'
import { dayOfWeek, isDayName } from './times'
import { whenIn } from './when'
import { bare, CAPTION, isDrawing, RULE, withoutOffer, withoutWhy } from './written'

/** "**Tweet 5:** …", "### Option B (short)" or "Slide 2 – Hook": what stands in front, and its number. */
export const numbered = (what: string) =>
  new RegExp(
    String.raw`^[^\p{L}\p{N}\n]{0,8}(?:${what}) ?#?(\d{1,2}|[a-h](?![\p{L}\p{N}]))(?: ?(?:\/|of) ?(\d{1,2}))?(?: ?\([^()\n]{1,30}\))?(?:[*_]{0,3} ?[*_]{0,3}[:.)–—-][*_]{0,3}|[*_\])]{0,3}$)\s*`,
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
/** "Jan 11: Rye is back" or "11/01/2027 09:00 - Rye is back". */
const DATE =
  /^[^\p{L}\p{N}\n]{0,8}([\p{L}\p{N}][^\n]{2,30}?)[*_]{0,3}(?::(?!\d)|\s[-–—](?=\s))[*_]{0,3}\s+(?!\d)/u
/** "**Week 2: Engagement**": over some posts, and in none. */
export const WEEK =
  /^[^\p{L}\p{N}\n]{0,8}(?:week|tuần|semana|woche|semaine|settimana) ?#?\d{1,2}(?!\d)[^\n]{0,60}$/iu
/** "Here are 5 tweets about rye:", and not "5 tips for your bread:". */
const OF_POSTS =
  /(?<!\p{L})(?:posts?|tweets?|captions?|content|bài (?:đăng|viết)|đăng bài|nội dung|beiträge|publicaciones|publications|postagens|publicações|legendas?|légendes|berichten)(?!\p{L})[^\n]*[:：]\W*$/iu

/** "Theme: Motivation" and "Best for: X" say something about a post. */
const THEME =
  /^[^\p{L}\n]{0,8}(?:best for|theme|topic|(?:content )?pillar|goal|objective|format|type|tone)[*_ ]{0,3}:/iu

/** "5 tips for your posts:" */
const TIPS =
  /(?<!\p{L})(?:tips|steps|ways|reasons|rules|mistakes|mẹo|bước|cách|lý do|consejos|pasos|tipps|schritte|conseils|étapes|dicas|passos|consigli|stappen)(?!\p{L})/iu
const isOfThem = (intro: string) => {
  const at = OF_POSTS.exec(intro)?.index
  return at !== undefined && !intro.includes('\n') && at < (TIPS.exec(intro)?.index ?? Infinity)
}
/** Signs that posts have, and the steps of a recipe have not. */
const LIVELY = /[#!?"“]|\p{Extended_Pictographic}/u

/** What stands behind the front of a line, without the end of "**" that began there. */
export const behind = (line: string, front: string) => {
  const own = line.slice(front.length)
  return front.split('**').length % 2 ? own : own.replace('**', '')
}

export type Listed = { front: string; mark: string; title: string; words: string }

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
        front,
        mark: at,
        title: behind(line, front).trim(),
        words: '',
      })
    else if (all.length) all.at(-1)!.words += `${line}\n`
    else before += `${line}\n`
  }
  return { all, before: before.trim() }
}

/** "**Post 1: The return**", "Post 1 – What we bake" above the words, "Post 1: Behind the Scenes", or with an empty line below; not "Post 1: Rye is back". */
const isName = (title: string, { front, words }: Listed) =>
  /\*\*|#|[–—-]\s*$/.test(front) ||
  /^\s*\n/.test(words) ||
  !/\s\S+\s/.test(title) ||
  !/(?<!\S)\p{Ll}\S{3}/u.test(title)

/** Without hashtags and links: whether that leaves any words. */
const hasWords = (text: string) => /\p{L}/u.test(text.replace(/https?:\S+|#\S+/g, ''))

/**
 * What each of them says. "Option 1: Playful" has the words below it; "Option 1: Rye is back!" is
 * the first of them, with its hashtags below. `sure`: a title goes only where it clearly is one.
 */
export function wordsOf(all: Listed[], sure = false) {
  const own = all.map(({ title, words }) => ({
    title,
    words: bare(
      words
        .split('\n')
        .filter((l) => !THEME.test(l))
        .join('\n')
        .trim()
        .replace(/\n[ \t]*[-*_]{3,}$/, '')
        .trim(),
    ),
  }))
  const isTitle = own.every(
    ({ title, words }, i) =>
      !title ||
      (!/[.!?…#]|(?:\S+\s+){5}/.test(title) && hasWords(words) && (!sure || isName(title, all[i]))),
  )
  return own.map(({ title, words }) =>
    isTitle ? words : bare([title, words].filter(Boolean).join('\n')),
  )
}

/** "Share the story of our oven (LinkedIn)". */
const ON = /\s*[([]([^()[\]\n]{1,40})[)\]][*_\s]*$/
const placeOf = (words: string) => {
  const on = ON.exec(words)?.[1] ?? ''
  return areOn(on) ? on : ''
}
/** "Instagram – Rye is back", or "Instagram" above the words. */
const IN_FRONT = /^([^–—:|\n-]{1,40}?)[*_]{0,3}\s*(?:[–—:|]|-(?=\s)|$)[*_]{0,3}\s*/

/** "Platform: LinkedIn" as a line of its own. */
function onLine(line: string) {
  const [, name = '', on = ''] =
    /^[^\p{L}\n]{0,8}([\p{L} ]{2,30})[*_]{0,3}:[*_\s]*([^\n]{1,80}?)[*_\s]*$/u.exec(line) ?? []
  return WHERE.test(named(name)) && areOn(on) ? on : ''
}

/** Without "Caption:" in front, and what picture to take. */
const onlyWords = (words: string) =>
  bare(
    withoutWhy(words)
      .split('\n')
      .filter((l) => !isDrawing(l) && !onLine(l) && !WEEK.test(l) && !weekOver(l))
      .map((l) => l.replace(CAPTION, ''))
      .join('\n')
      .trim(),
  )

/**
 * Such posts as the rows of a plan, those of a week from the day after `today` on. Without it, those of
 * a week are left out. `isPlan`: it was brought in as one. Null for a text that is one, also one with a list in it.
 */
export function listedPosts(raw: string, today?: string, isPlan = false): string[][] | null {
  const text = withoutOffer(raw).trim()
  const inOrder = (is: RegExp) => (line: string, n: number) => {
    const found = is.exec(line)
    return found && countOf(found[1]) === n ? [...found] : null
  }
  const onDay = (line: string) => {
    const found = DAY.exec(line)
    return found && isDayName(found[1]) && dayOfWeek(found[1]) !== undefined ? [...found] : null
  }
  const onDate = (line: string) => {
    const found = DATE.exec(line)
    return found && whenIn(found[1])?.d ? [...found] : null
  }
  const onNumber = inOrder(DAYS)
  for (const [mark, isSure] of [
    // In a new post it may be what is on then.
    ...(isPlan ? ([[onDate, true]] as const) : []),
    [inOrder(POST), true],
    [onNumber, false],
    [onDay, false],
    [inOrder(NUMBER), false],
  ] as const) {
    const { all, before } = listed(text, mark)
    if (all.length < 2 || (mark === onDay && !today)) continue
    const intro = before
      .split('\n')
      .filter((l) => l.trim() && !WEEK.test(l) && !weekOver(l) && !RULE.test(l))
      .join('\n')
    const apart = all.every(({ words }, i) =>
      i < all.length - 1 ? /^\n$/.test(words) : !words.trim(),
    )
    // A list with nothing before or after it, each of it apart, and no step of a recipe.
    const isAlone =
      mark !== onDay &&
      !intro &&
      apart &&
      all.length > 2 &&
      all.every((x) => x.title.length > 30) &&
      all.some((x) => LIVELY.test(x.title))
    // The days alone are also over what is on them, such as classes and opening hours.
    const isWeek =
      mark === onDay &&
      !intro &&
      all.every((x) =>
        /\*\*|#/.test(x.front) ? x.words.trim() : !x.title && x.words.trim().length > 30,
      )
    // Also behind them. In a new post that may be what is on this week.
    const isPlanned =
      isPlan &&
      (mark === onDay || mark === onNumber) &&
      !intro &&
      all.every((x) => `${x.title}${x.words}`.trim().length > 20)
    if (!isSure && !isAlone && !isWeek && !isPlanned && !isOfThem(intro)) continue
    const places = all.map((x) => {
      const [front, on = ''] = IN_FRONT.exec(x.title) ?? []
      if (!areOn(on))
        return placeOf(x.title) || x.words.split('\n').map(onLine).find(Boolean) || placeOf(x.words)
      x.title = x.title.slice(front!.length)
      return on
    })
    const posts = wordsOf(all, true)
      .map(onlyWords)
      .map((p) => (placeOf(p) ? p.replace(ON, '') : p))
    if (!posts.every(hasWords)) continue
    const pictures = all.map(({ words }) =>
      words
        .split('\n')
        .flatMap((l) => (isDrawing(l) ? l.slice(l.indexOf(':') + 1).replace(/^[*_\s]+/, '') : []))
        .join('\n'),
    )
    const withMore = (rows: string[][]) =>
      [
        { name: 'Image idea', cells: pictures },
        { name: 'Channel', cells: places },
      ]
        .filter((x) => x.cells.some(Boolean))
        .reduce((all, x) => all.map((r, i) => [...r, i ? x.cells[i - 1] : x.name]), rows)
    if (mark === onDate)
      return withMore([['Date', 'Caption'], ...posts.map((p, i) => [all[i].mark, p])])
    if (mark !== onDay) return withMore([['Caption'], ...posts.map((p) => [p])])
    // The next Monday, the Tuesday after it, and so on.
    let day = today!
    const rows = posts.map((p, i) => {
      const above = (i ? all[i - 1].words : before).split('\n')
      const from = above.map((l) => weekIn(weekOver(l) ?? '')?.from).findLast(Boolean)
      if (from) day = addDays(from, -1)
      do day = addDays(day, 1)
      while (new Date(day).getUTCDay() !== dayOfWeek(all[i].mark))
      return [day, p]
    })
    return withMore([['Date', 'Caption'], ...rows])
  }
  return givenOut(text)
}
