import { leftIn } from './leftover'
import { behind, countOf, listed, numbered, WEEK, wordsOf } from './plan/listed'
import { bare, CAPTION, isDrawing, isPart, withoutOffer } from './plan/written'

/**
 * How a post of a thread begins: "1/", "2/7", "**3/7**", "(4/7)" or "🧵 1/", which stay in it, and
 * "Tweet 5:", which does not.
 */
const NUMBER = /^[^\p{L}\p{N}\n]{0,8}(\d{1,2})\/(\d{1,2})?(?![\d/])/u
const POST = numbered('tweet|post|skeet|part')
const OPTION = numbered(
  'option|version|variation|alternative|caption|draft|phương án|lựa chọn|phiên bản|opción|opção|variante|versione?',
)
const SLIDE = numbered('slide|page|card|frame|trang|folie|diapo|diapositiva')
/** "(2/7)" at the end of a post, which then has the lines above it. */
const AT_END = /\S\s+[([]?(\d{1,2})\/(\d{1,2})[)\]]?$/
/** "Here’s a thread on rye:" */
const SAID = /^(?:sure|here|absolutely|certainly|of course|great)\b[^\n]*[:!.]$/i

/** The posts of a thread written in one text, each with its number. Null where it is none. */
export function threadIn(text: string): string[] | null {
  const own = withoutOffer(text).trim()
  // Posts for some weeks.
  if (own.split('\n').some((l) => WEEK.test(l))) return null
  const posts: string[] = []
  const totals = new Set<string | undefined>()
  let opening = ''
  for (const line of own.split('\n')) {
    const mark = POST.exec(line.trimEnd())
    const [, number, total] = mark ?? NUMBER.exec(line) ?? []
    if (Number(number) === posts.length + 1) {
      posts.push(mark ? behind(line, mark[0]) : line)
      totals.add(total)
    } else if (posts.length) posts[posts.length - 1] += `\n${line}`
    else opening += `${line}\n`
  }
  // "1/2 cup of milk" and "2/3 cup of flour" count to no end of theirs.
  if (!posts.length) return endingIn(own)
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
  for (const line of text.split('\n')) {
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

/** A line between two parts. */
const DIVIDER = /\n[ \t]*[-*_]{3,}[ \t]*(?=\n|$)/

/** "Instagram caption ideas". What an assistant says, "Here are 3 options:", `leftIn` knows. */
const TO_PICK =
  /(?<!\p{L})(?:captions?|posts?|tweets?|titles?)(?!\p{L})[^\n]{0,40}(?<!\p{L})(?:ideas|options|versions|variations|alternatives)(?!\p{L})|(?<!\p{L})(?:gợi ý|ý tưởng|ideas de|idées de|idee per|ideen für)(?!\p{L})[^\n]{0,20}(?<!\p{L})(?:captions?|posts?|tweets?|bài)(?!\p{L})/iu
/** "Here are three takes:" */
const TAKES =
  /^(?:[^\n:]{1,30}[!.] )?here (?:are|is) [^\n:]{1,30}\b(?:takes|angles|approaches|directions|choices|tones|styles)\b[^\n:]{0,80}:$/i
/** "* **Casual:** Rye is back!", or "Funny:" or "**Funny**" and the words below it. */
const NAMED =
  /^[^\p{L}\p{N}\n]{0,8}(\p{L}[\p{L}\d &’'/+-]{0,30}?)(?: ?\([^()\n]{1,30}\))?(?:[*_]{0,3}:[*_]{0,3}(?:\s+|$)|\*\*$)/u

/** What an assistant asks below them: "Which one fits your brand best?" */
const WHICH =
  /\n[ \t]*\n[^\n]{0,40}\bwhich (?:one|version|option|style|tone|of these)s?\b[^\n]{0,40}\b(?:fits?|suits?|prefer|brand|like best|resonates?|you(?:['’]d| would) like)\b[^\n]{0,40}$/i

/** What an assistant wrote to pick from, "Option 1: …", "Version B: …" or "Funny: …", each without its name. */
export function optionsIn(text: string): string[] | null {
  const own = withoutOffer(text).trim().replace(WHICH, '')
  let { all } = listed(own, (line, n) => {
    const found = OPTION.exec(line)
    return found && countOf(found[1]) === n ? [...found] : null
  })
  if (!all.length) {
    let isNext = false
    const found = listed(own, (line) => {
      // Each has an empty line above it, or is in a list.
      const isFirst = isNext || /^\s*[-*•]\s/.test(line)
      isNext = !line
      const [front, name] = (isFirst && NAMED.exec(line)) || []
      return name && !/\d$/.test(name) && !isPart(name) ? [front!, name] : null
    })
    const [intro] = own.split('\n')
    if (!TO_PICK.test(intro) && !TAKES.test(intro) && !leftIn([intro])) return null
    // "- Rye so serious?": a list and nothing else.
    const lines = own
      .split('\n')
      .slice(1)
      .filter((l) => l.trim())
    const items = lines.map((l) => /^\s*[-*•]\s+(.+)$/.exec(l)?.[1] ?? '')
    if (found.all.length < 2 && items.length > 1 && items.every(Boolean)) return items.map(bare)
    if (!found.all.length || found.before !== intro.trim()) return null
    all = found.all
  }
  const last = all.at(-1)!
  const [words, ...others] = last.words.split(DIVIDER)
  last.words = withoutAbout((others.every(isAbout) ? words : last.words).trimEnd())
  const said = wordsOf(all)
  return said.length > 1 && said.every(Boolean) ? said : null
}

/** What an assistant says of a post below it: "I kept the tone warm and added hashtags." */
const ABOUT_IT =
  /^\W*(?:why (?:this|it) works\b|each (?:one |caption |post |tweet |version )?(?:is|stays) (?:under|below|within)\b|(?=[^\n]*\b(?:tone|versions?|wording|brand|captions?|hashtags?|emojis?|call to action)\b)(?:i(?:['’]ve)? (?:added|changed|kept|made|shortened|tightened|tried|used|wrote)|this (?:version|one)|let me know|would you|do you want|want me|if you|feel free|i can)\b)/i
/** Below a line it may be less clear. */
const BELOW_IT =
  /^\W*(?:(?:posting |quick |pro[- ])?tips?|(?:a few |some |quick )?notes?|i(?:['’]ve)?|let me know|would you|want)\b/i

const isAbout = (words: string) =>
  !words.trim() || ABOUT_IT.test(words.trim()) || BELOW_IT.test(words.trim())

const withoutAbout = (words: string) => {
  const said = words.split(/\n\s*\n/)
  while (said.length > 1 && ABOUT_IT.test(said.at(-1)!.trim())) said.pop()
  return said.join('\n\n')
}
/** "And here are some hashtags you can use:" */
const THEIR_TAGS =
  /^(?:and |plus,? )?(?:here are |some |suggested |a few |relevant )+hashtags?\b[^\n:]{0,40}:[ \t]*\n+/gim

const DAY = String.raw`\d{1,4}[./-]\d{1,2}(?:[./-]\d{2,4})?`
const CLOCK = String.raw`\d{1,2}[:.]\d\d(?:[:.]\d\d)?(?:\s?[ap]\.?\s?m\.?)?`
const WHEN = String.raw`(?:${DAY},? ${CLOCK}|${CLOCK},? ${DAY})`
/**
 * Who sent a message and when, as a chat adds them to what is copied: "[10:32, 1/2/2027] Anna: " and
 * "1/2/27, 10:32 AM - Anna: " in WhatsApp, "Anna, [1/2/2027 10:32 AM]" in Telegram, "Anna  [10:32 AM]" in Slack.
 */
const SENDER = new RegExp(
  String.raw`^\u200E?(?:\[${WHEN}\] [^:\n]{1,60}:(?:\s|$)|${WHEN} - [^:\n]{1,60}:(?:\s|$)|[^[\n]{1,60}(?:, \[${WHEN}|  \[${CLOCK})\]$)`,
  'i',
)
/** "hashtag#rye" */
const SAID_HASHTAG = /(?<!\p{L})hashtag\n?(?=#[\p{L}\d])/iu
/** What a chat says of a file that did not come along. */
const NO_FILE_HERE =
  /^\u200E?(?:<(?!\w+:\/\/)[^<>\n@]{1,40}>|(?:image|video|GIF|sticker|audio|document) omitted)$/gim

/** The words of copied messages, without who sent them and when. */
function saidInChat(text: string) {
  const lines = text.split('\n')
  if (!SENDER.test(lines[0].trimEnd())) return null
  return (
    lines
      // An empty line between two messages.
      .map((l, i) =>
        SENDER.test(l.trimEnd()) ? (i ? '\n' : '') + l.trimEnd().replace(SENDER, '') : l,
      )
      .join('\n')
      .replace(NO_FILE_HERE, '')
      .replace(/ ?\u200E?<This message was edited>$/gm, '')
      // Bold there is "*so*".
      .replace(/(?<![\w*])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?![\w*])/g, '**$1**')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  )
}

/** The post in a whole answer of an assistant ("Sure! Here’s a polished version:", and the post), or in copied messages. Null for other texts. */
export function postIn(text: string): string | null {
  if (!SAID_HASHTAG.test(text)) return postAmong(text)
  // LinkedIn says what each is to those who cannot see it, and that is copied too.
  const own = text.replaceAll(new RegExp(SAID_HASHTAG, 'giu'), '').trim()
  return postAmong(own) ?? own
}

function postAmong(text: string): string | null {
  const said = saidInChat(text.trim())
  if (said !== null) return said || null
  // A cell of a spreadsheet with some lines comes in quotation marks, and each of its own twice.
  const [, cell] = /^"((?:[^"]|"")+)"$/.exec(text.trim()) ?? []
  if (cell?.includes('\n')) return cell.replaceAll('""', '"').trim()
  const own = withoutOffer(text).trim()
  const end = own.indexOf('\n')
  if (end < 0 || !/[:：]\W*$/.test(own.slice(0, end)) || !leftIn([own.slice(0, end)])) return null
  const [first, ...others] = own
    .slice(end)
    .split(DIVIDER)
    .map((x) => x.trim())
    .filter(Boolean)
  if (!first || !others.every(isAbout)) return null
  const [quote, quoted] = /^[“"„«]([^“”"„«»]+)[”"»“](?:\n|$)/.exec(first) ?? []
  if (quoted) {
    // Its hashtags may stand below.
    const below = first.slice(quote!.length).split(/\n\s*\n/)
    return [quoted, ...below.filter((x) => !isAbout(x))].map((x) => x.trim()).join('\n\n')
  }
  return bare(withoutAbout(first).replace(CAPTION, '').replace(THEIR_TAGS, ''))
}

/** Whether a line ends only because its page did: within a sentence. */
const isCut = (line: string, next = '') =>
  /^.{40,110}$/.test(line) && /[\p{L}\d,;)-]$/u.test(line) && /^[("“]?\p{Ll}/u.test(next)

/** A text from a PDF or an email, whose lines end where the page did, with its sentences whole. Null for others. */
export function joinedIn(text: string): string | null {
  const lines = text.split('\n').map((l) => l.trim())
  const cut = lines.filter((l, i) => isCut(l, lines[i + 1]))
  // Of those that go on below. The last line of a paragraph is a short one.
  const long = lines.filter((l, i) => l.length >= 40 && lines[i + 1])
  if (cut.length < 3 || cut.length < long.length / 2) return null
  const least = Math.min(...cut.map((l) => l.length))
  return lines
    .map((l, i) => {
      const next = lines[i + 1]
      if (next === undefined) return l
      // "ex-" and "ample" are one word. A list, and what is below a short line, stays so.
      if (/\p{Ll}-$/u.test(l) && isCut(l, next)) return l.slice(0, -1)
      const goesOn =
        isCut(l, next) || (l.length >= least && /^(?!\d+[.)]\s)[\p{L}\d("“]/u.test(next))
      return l + (goesOn ? ' ' : '\n')
    })
    .join('')
}

/** Nobody can press a link in a picture, and hashtags at the end work only beside it. */
const BESIDE = /https?:\S+|(?:\s*#[\p{L}\p{M}\p{N}_]+)+\s*$/gu
/** What of a text goes on a picture, and what only works beside it. */
export function forPicture(text: string) {
  const beside: string[] = []
  const words = text.replace(BESIDE, (x) => {
    beside.push(x.trim())
    return ''
  })
  return { words: words.trim(), beside }
}

/** "Headline: …" in a slide is its words, and "Visual: …" what to draw. */
const LABEL =
  /^[^\p{L}\p{N}]{0,8}(?:headline|title|heading|text|body|copy|sub-?(?:text|heading|title|headline)|hook|cover|intro|outro|cta|call to action|on-screen text)[*_]{0,3}:[*_]{0,3}\s*/iu
const HEADLINE = /^[^\p{L}\p{N}]{0,8}(?:headline|title|heading|hook)[*_]{0,3}:/iu
const ROLE = /^(?:title|headline|hook|body|cover|intro|outro|cta|call to action)$/i
/** "Carousel: 5 mistakes with sourdough", which its first slide says. */
const CAROUSEL = /^[^\p{L}\p{N}\n]{0,8}(?:[\p{L}\d-]{1,12} )?carousel\b[^\n]{0,100}$/iu

/** Slides in a table ("| Slide | Headline | Visual |"), as if they were below each other. */
function outOfTable(text: string) {
  let heads: string[] | undefined
  let isOver = false
  return text.split('\n').flatMap((line) => {
    const row = line.trim()
    if (!row.startsWith('|')) {
      // What comes below it is in no slide.
      if (!heads || isOver || !row) return [line]
      isOver = true
      return [CAPTION.test(line) ? line : `Caption: ${line}`]
    }
    const cells = row.replace(/\|$/, '').split('|').slice(1)
    if (!heads) {
      if (!/^[\s*]*slides?\b/i.test(cells[0] ?? '')) return [line]
      heads = cells
      return []
    }
    const [n] = /\d+/.exec(cells[0] ?? '') ?? []
    if (!n) return []
    const words = cells.slice(1).filter((_, i) => !isDrawing(`${heads![i + 1]?.trim()}:`))
    return [`Slide ${n}:`, ...words.flatMap((w) => w.split(/<br ?\/?>/i))]
  })
}

/**
 * The slides of a carousel as an assistant writes them ("Slide 1: …", "Slide 2: …"), and what else is
 * in the text, such as its caption. Null where there are none.
 */
export function slidesIn(text: string): { slides: string[]; rest: string } | null {
  const slides: string[][] = []
  const before: string[] = []
  let rest: string[] | undefined
  for (const line of outOfTable(withoutOffer(text).trim())) {
    const mark = SLIDE.exec(line.trimEnd())
    const at = Number(mark?.[1])
    // The next carousel: they are several posts.
    if (at === 1 && slides.length) return null
    if (!rest && at === slides.length + 1) {
      slides.push([line.slice(mark![0].length)])
    } else if (slides.length && (rest || CAPTION.test(line))) (rest ??= []).push(line)
    else (slides.at(-1) ?? before).push(line)
  }
  if (slides.length < 2) return null
  const all = slides.map(([title, ...lines]) => {
    const said = [title, ...lines]
      .filter((l) => !isDrawing(l) && !/^\s*[-*_]{3,}\s*$/.test(l))
      .map((l) =>
        bare(
          l
            .replace(LABEL, '')
            .replaceAll('**', '')
            .replace(/^\s*[*_](?=\S)|(?<=\S)[*_]\s*$/g, ''),
        ).trim(),
      )
      .filter(Boolean)
    // "Slide 1 – Hook", and the words below it.
    const isRole = said.length > 1 && (ROLE.test(said[0]) || lines.some((l) => HEADLINE.test(l)))
    return (isRole && title.trim() ? said.slice(1) : said).join('\n')
  })
  if (!all.every(Boolean)) return null
  const made = all.map(forPicture)
  const first = before.join('\n').trim()
  const words = [
    ...(SAID.test(first) || CAROUSEL.test(first) ? [] : first.split('\n')),
    ...(rest ? ['', ...rest] : []),
    '',
    ...made.flatMap((x) => x.beside),
  ]
  return {
    slides: made.flatMap((x) => x.words || []),
    rest: words
      .map((l) => l.replace(CAPTION, ''))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  }
}
