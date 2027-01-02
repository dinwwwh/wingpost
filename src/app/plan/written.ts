import { OFFERS } from '../leftover'
import { areOn, isNetwork, network, wordsIn } from './channels'
import { ALT, FILE, IDEA, isOfPosts, isOurs, isText, named, WHERE } from './columns'
import { weekOver } from './days'
import { isDayName } from './times'
import { whenIn } from './when'

/** "**Caption:** Rye is back", "- Platform: X", "📅 Date: May 5" or "Hook (0–3 sec): …". */
const LINE =
  /^[^\p{L}\n]{0,12}(\p{L}[\p{L} /&()-]{0,30}?)(?: \([^()\n]{0,12}\d[^()\n]{0,8} ?(?:s|sec\p{L}*|min\p{L}*|char\p{L}*|words)\))?[*_ ]{0,4}[:：](?!\/\/)[*_]{0,3}[^\S\n]*(.*)$/u
/** "- **9:00 AM – X:** Rye is back" or "X (9:00 AM): Rye is back". */
const TIMED =
  /^[^\p{L}\p{N}\n]{0,8}(?:\d{1,2}[.)][\s*_]{1,5})?([\p{L}\p{N}][^*\n]{3,60}?)[*_]{0,3}:(?!\d)[*_]{0,3}[^\S\n]+(\S.*)$/u
/** What stands over a post: "### Post 2", "**Monday, May 5**", "Day 3 – Instagram". */
const OVER =
  /^(?:#{1,6} |\*\*[^*]+\*\*$|[^\p{L}\d]{0,6}(?:post|day|week|ngày|bài|tuần|día|publicación|jour|tag|beitrag|dia|giorno|dag) ?#?\d)/iu
/** "1. **Instagram Reel**" or "2️⃣ Meet Jo". */
const COUNTED = /^[^\p{L}\d\n]{0,6}(\d{1,2})(?:[.)]|\uFE0F?\u20E3)\s*\S/u
/** Parts that say how to make the post. */
const ASIDE =
  /^(cta|call to action|hook|objective|goal|topic|(visual|image|video|photo) (idea|concept|suggestion|description|prompt)|visual)s?$/i
const NUMBER =
  /^(?:post|day|week|ngày|bài|tuần|día|publicación|jour|tag|beitrag|dia|giorno|dag)? ?#?\d{1,3}$/i
/** "Here’s a version for each platform:" */
const FOR_EACH =
  /^[^\n]*(?<!\p{L})(?:each|every|platform|tailored|versions?|captions?|cada|jede[sn]?|chaque|từng|mỗi|ogni|elk|phiên bản|versión|versione)(?!\p{L})[^\n]*[:：]\W*$/iu
/** "Tips: …", or "These all end with a question." */
const ABOUT =
  /^\W*(?:(?:quick |pro |posting |extra )?(?:tips?|notes?)\b|let me know|would you|do you want|want me|if you|feel free|these |all of these|i (?:can|kept|made|used|wrote)|you can )/i
/** "Instagram Caption", "LinkedIn post". */
const OF_NETWORK =
  /^(?:instagram|ig|facebook|fb|linkedin|threads|tiktok|pinterest|bluesky|mastodon|telegram|youtube|x) (\p{L}+)$/iu
/** What an assistant says of a post right below it. */
const WHY = /\n[*_]{0,3}(?:why (?:this|it) works|rationale|reasoning)[*_]{0,3}:[^\n]*$/i
export const withoutWhy = (words: string) => words.trimEnd().replace(WHY, '')
/** What the first line of one text says. */
const TITLE = /^(hook|headline|(video |youtube )?title)$/i
export const RULE = /^\s*(?:[-*_=—]\s?){3,}$/

/** The name of a network, a day or a part of a post: not that of a version. */
export const isPart = (name: string) =>
  isDayName(name) ||
  isOfPosts(named(name)) ||
  ASIDE.test(name) ||
  isOurs(named(name)) ||
  !!onIn(name)

/** "Caption: …" and "Hashtags: …", where the rest of the text has no such names. */
export const CAPTION =
  /^[^\p{L}\p{N}\n]{0,8}(?:(?:instagram|linkedin|post|suggested) )?(?:caption|chú thích|hashtags?)[*_ ]{0,3}:[*_]{0,3}[ \t]*/iu
const DRAW =
  /^[^\p{L}\p{N}]{0,8}(?:visuals?|images?|designs?|photos?|pictures?|graphics?|background|illustration|icons?)(?: [a-z]+)?[*_]{0,3}:/iu
/** "Visual: …", which says what to draw. */
export const isDrawing = (line: string) => DRAW.test(line)

/** "Alt text: …" and "Image idea: …" below a text are no words of it. "Photo: Anna" may say who took it. */
const isBeside = ({ name, words }: { name: string; words: string }) =>
  [ALT, IDEA, /^(image|visual|creative|graphic)s?$/i].some((x) => x.test(named(name))) &&
  (!/https?:/.test(words) || FILE.test(words.trim()))

/** What the line over a post is made of: "Tuesday", "Facebook", "May 5". */
const piecesOf = (over: string) =>
  over
    .replace(/[*_#]|\p{Extended_Pictographic}|\uFE0F|\u20E3/gu, '')
    .replace(/^\s*\d+[.)]\s/, '')
    .split(
      /\s[-–—|@·•]\s|\sat\s|\s(?:à|às|a las|um|alle|ore|om|kl\.?|lúc|pukul)\s(?=\d)|[()【】()|]|:(?!\d)|,\s*(?=\p{L}+$)|(?<=\p{L}|thứ \d),\s*(?=\d{1,2}(?:[:.]\d\d)? ?(?:h|[ap]\.?m|uhr|uur|giờ|時|时|點|点|(?![\p{L}\d:.])))/iu,
    )
    .map((w) => w.replace(/^[\s,;]+/, '').trim())
    // "Facebook – 92 characters"
    .filter(
      (w) =>
        w &&
        !/^~?\d+ (?:characters|chars|words|zeichen|wörter|caract[eè]res|palabras|mots|ký tự)$/i.test(
          w,
        ),
    )
    // "Tue 9:00"
    .flatMap((w) => {
      const at = w.indexOf(' ')
      const [day, time] = [w.slice(0, at), w.slice(at + 1)]
      return at > 0 && isDayName(day) && timeIn(time) ? [day, time] : [w]
    })
/** Words beside the name of a network: "Caption for Instagram", "Option 2 (Facebook)", "Cho Facebook". */
const BESIDE =
  /(?<!\p{L})(?:the|your|for|cho|para|für|pour|per|voor|options?|versions?|versión|versione|captions?|cop(?:y|ies)|texts?|texto|texte|titles?|posts?|phiên bản|bản|bài(?: viết| đăng)?|\d+)(?!\p{L})/giu
/** The networks that a name or a title is about, and nothing else. */
function onIn(title: string) {
  const [first = '', ...others] = piecesOf(title)
  const bare = (piece: string) => piece.replace(BESIDE, ' ').replace(/\s+/g, ' ').trim()
  // "Option 2 (Facebook)", or "Facebook (longer)".
  const name = isNetwork(first) ? first : bare(first) || (others.length ? bare(others[0]) : '')
  const words = wordsIn(name).filter(Boolean)
  return words.length && words.every(isNetwork) ? name : ''
}
/** "### Facebook", "**Facebook (longer)**" or "For Facebook:". */
const isTitle = (line: string) =>
  /^#{1,6} |^\W*\*\*[^*]+\*\*\W*$|^[^:：]*[:：]\W*$/.test(line.trim())
/** A day, a time or both. Also "9h" and "18 Uhr", which alone in a cell may be how long something takes. */
const timeIn = (w: string) =>
  whenIn(
    w,
    /^\d{1,2}(?:[:.][0-5]\d)? ?(?:h|uhr|uur|giờ|時|时|點|点)(?: ?[0-5]\d)?(?: (?:sáng|trưa|chiều|tối|morgens|abends|du matin|du soir))?$/i.test(
      w,
    ),
  )
/** Whether a line says only when or where a post goes, or which one it is. */
function isOver(line: string) {
  if (line.length > 100 || /https?:/.test(line)) return false
  const pieces = piecesOf(line)
  const isPlace = (w: string) => isDayName(w) || !!timeIn(w) || areOn(w) || NUMBER.test(w)
  return pieces.length > 0 && (pieces.every(isPlace) || (isTitle(line) && !!onIn(line)))
}

/**
 * Posts as an assistant or a colleague writes them one below the other, each part with its name in
 * front ("Date: …", "Caption: …"), or each text below or behind the name of its network or day, or with
 * its number, as the rows of a sheet. Null for any other words. `sure`: also for the days of a week, or
 * a list with numbers, which may be one post.
 */
export function saidPosts(raw: string, sure = false): string[][] | null {
  // "Caption" and "caption" are one.
  const spellings = new Map<string, string>()
  const spelled = (name: string) => {
    const low = name.toLowerCase()
    if (!spellings.has(low)) spellings.set(low, name)
    return spellings.get(low)!
  }
  const lines = raw.split(/\r?\n/).flatMap((line) => {
    // "* **9:00 AM – X:** Rye is back." is a post below its time and place.
    const [, over = '', words = ''] = (line.length < 5000 && TIMED.exec(line)) || []
    const { Date, Day, Time, Channel } = over && isOver(over) ? placeIn(over) : {}
    return (Date || Day || Time) && Channel ? [over, words] : [line]
  })
  let parts = lines.map((line) => {
    const [, name = '', words = ''] = (line.length < 5000 && LINE.exec(line)) || []
    return { line, name: spelled(name.trim()), words }
  })
  // "Instagram Caption: …" alone is the caption. Several are a text for each network.
  const ofNetwork = parts.filter((p) => isText(named(OF_NETWORK.exec(p.name)?.[1] ?? '')))
  if (ofNetwork.length === 1) {
    const [own] = ofNetwork
    const [network] = own.name.split(' ')
    own.name = spelled(OF_NETWORK.exec(own.name)![1])
    if (!parts.some((p) => WHERE.test(named(p.name))))
      parts.splice(parts.indexOf(own), 0, { ...own, name: spelled('Channel'), words: network })
  }
  const isKnown = (name: string) => !!name && isOfPosts(named(name))
  const known = parts.flatMap((p) => (isKnown(p.name) ? [p.name] : []))
  const count = known.filter((name) => isText(named(name))).length
  const asides = parts.filter((p) => ASIDE.test(p.name) || TITLE.test(p.name)).length
  // In a new post, one is enough: "Caption: …" and "Hashtags: …", or "Image idea: …".
  const most = sure ? 1 : 2
  const hasNames = count > 1 || (count > 0 && new Set(known).size + (sure ? asides : 0) > most)
  // A CSV file whose cells say "Caption: …" too.
  const top = parts[0].line.split(/[,;]/)
  if (top.length > 1 && top.every((name) => isKnown(name.trim()))) return null
  if (!hasNames) {
    // "Platform: Instagram" over a text that has no name.
    const over = (p: (typeof parts)[number]) => isKnown(p.name) && isOver(p.words)
    if (!count && parts.filter(over).length > 1)
      parts = parts.map((p) => (over(p) ? { line: p.words, name: '', words: '' } : p))
    // A cell of some lines, in quotation marks, is one text: "Open:\nMonday\n8–5\nTuesday\n8–5".
    // "Tweet: …" and "LinkedIn post: …" are a text for each.
    if ((count && !known.every(onIn)) || /^"[^"\n]*$/m.test(raw)) return null
    // "IG: Rye is back", where each day begins so. "Facebook: bakery" at the end of a text is a part of it.
    const isSaid = (p: (typeof parts)[number]) => !!p.name && !!onIn(p.name) && !!p.words.trim()
    const filled = parts.filter((p) => p.line.trim())
    const firsts = filled.filter((p, i) => !isOver(p.line) && i && isOver(filled[i - 1].line))
    if (firsts.length ? firsts.every(isSaid) : filled[0] && isSaid(filled[0]))
      parts = parts.flatMap((p) =>
        isSaid(p) ? [onIn(p.name), p.words].map((line) => ({ line, name: '', words: '' })) : [p],
      )
    if (parts.filter((p) => isOver(p.line)).length < 2) return sure ? null : numbered(raw)
  }
  // "Hotline: …" belongs to the text, also where it is in each. "**Mood:** …" does not, where
  // "**Caption:** …" looks the same.
  const isBold = (line: string) => /^\W*\*\*/.test(line)
  const allBold = parts.every((p) => !isKnown(p.name) || isBold(p.line))
  // "Facebook: …" beside each "Caption: …" is its version there. The same in all is where to find you.
  const versions = new Map(
    [...Map.groupBy(parts, (p) => (onIn(p.name) ? p.name : ''))].filter(
      ([name, all]) =>
        name &&
        all.length > 1 &&
        new Set(all.map((p) => p.words.trim())).size === all.length &&
        all.every((p) => !/^\W*$|^@|^https?:|^www\.|\.com\b/i.test(p.words.trim())),
    ),
  )
  // "Mood: …" between "Monday | Instagram" and "Caption: …" is not in the text, whatever it says.
  const between = new Set<(typeof parts)[number]>()
  for (const [i, { line }] of parts.entries()) {
    if (!hasNames || !isOver(line)) continue
    const below = parts.slice(i + 1, i + 12).filter((p) => p.line.trim())
    const at = below.findIndex((p) => !p.name || isKnown(p.name))
    if (at > 0 && below[at].name) for (const p of below.slice(0, at)) between.add(p)
  }
  const isOne = (p: (typeof parts)[number]) => {
    const { name, line } = p
    return (
      hasNames &&
      (isKnown(name) ||
        versions.has(name) ||
        between.has(p) ||
        (!!name &&
          (ASIDE.test(name) ||
            TITLE.test(name) ||
            isOurs(named(name)) ||
            (allBold && isBold(line)))))
    )
  }
  // "1. **Instagram Reel** – “Behind the scenes”" above the first part of each: not a list in a text.
  const first = parts.find((p) => isOne(p))?.name
  const titles: string[] = []
  let above = ''
  for (const { line, name } of hasNames ? parts : []) {
    if (name === first) titles.push(above)
    if (line.trim()) above = line
  }
  const isCounted = titles.every((line, n) => Number(COUNTED.exec(line)?.[1]) === n + 1)
  const counted = new Set(isCounted ? titles : [])
  // What may stand over a post does so only right above its first part. Else it belongs to the text.
  const mayBeOver = (line: string) =>
    isOver(line) || OVER.test(line.trim()) || !!weekOver(line) || counted.has(line)
  const isAbove: boolean[] = []
  const lastPart = parts.findLastIndex((p) => (hasNames ? isOne(p) : isOver(p.line)))
  for (let i = parts.length - 1, next = false; i >= 0; i--) {
    const { line } = parts[i]
    isAbove[i] = next
    if (hasNames ? isOne(parts[i]) : isOver(line)) next = true
    else if (line.trim() && !RULE.test(line) && !mayBeOver(line)) next = false
  }

  const posts: Record<string, string>[] = []
  let over: Record<string, string> | undefined
  let last = ''
  let week: string | undefined
  // "## Instagram" above "Post 1" and "Post 2" is over both.
  let section: string | undefined
  // A picture's words may go on below its name.
  let beside = ''
  for (const [i, { line, name, words }] of parts.entries()) {
    const part = isOne(parts[i])
    const post = posts.at(-1)
    if (beside && post && last && /^\s*[^\s#]/.test(line) && !name && !isOver(line)) {
      post[beside] += `\n${line}`
      continue
    }
    beside = ''
    if (!hasNames && isBeside({ name, words }) && (last || over)) {
      if (last) post![(beside = name)] = words
      else over![name] = words
      continue
    }
    if (isAbove[i] && weekOver(line)) {
      week = weekOver(line)
      // What was said of the last post is not so of the next one.
      over = {}
      last = ''
      continue
    }
    // "Caption:", and "Monday" below it.
    const isBelow = hasNames && !!last && isText(named(last)) && !posts.at(-1)![last].trim()
    if (!part && (hasNames ? !isBelow && isAbove[i] && mayBeOver(line) : isOver(line))) {
      // "Monday, May 5", and "Instagram" below it. The next one, "Facebook", is on that day too.
      const { Date, Day, Time } = posts.at(-1) ?? {}
      const own = placeIn(line)
      if (own.Channel) section = undefined
      else if (over?.Channel && Object.keys(over).length === 1) section = over.Channel
      over = {
        ...(section && { Channel: section }),
        ...(over ??
          (!own.Date && !own.Day && own.Channel
            ? { ...(Date && { Date }), ...(Day && { Day }), ...(Time && { Time }) }
            : {})),
        ...own,
      }
      last = ''
    } else if (RULE.test(line)) {
      // What an assistant adds after the last one is about the posts.
      const next = parts.slice(i + 1).find((p) => p.line.trim())?.line ?? ''
      if (isAbove[i] || (i > lastPart && (!next || ABOUT.test(next)))) last = ''
      else if (last) posts.at(-1)![last] += `\n${line}`
    } else if (part) {
      const post = posts.at(-1)
      if (!post || over) posts.push({ ...(week && { Week: week }), ...over })
      else if (name in post) {
        // Another platform on the day above both.
        const names = Object.keys(post)
        posts.push(Object.fromEntries(names.slice(0, names.indexOf(name)).map((n) => [n, post[n]])))
      }
      over = undefined
      posts.at(-1)![(last = name)] = words
    } else if (last) posts.at(-1)![last] += `\n${line}`
    else if (over && !hasNames && line.trim()) {
      posts.push({ ...(week && { Week: week }), ...over, [(last = 'Caption')]: line })
      over = undefined
    }
  }
  const end = posts.at(-1)
  if (end?.[last]) end[last] = withoutOffer(end[last])
  const all = posts.filter((p) =>
    Object.entries(p).some(([name, words]) => isText(named(name)) && words.trim()),
  )
  if (!hasNames && all.length < 2) return null
  // "Caption:" in one and "Text:" in another are the same.
  const texts = all.map((p) => Object.keys(p).filter((name) => isText(named(name))))
  const main = texts.find((names) => names.length === 1)?.[0]
  for (const [i, names] of texts.entries())
    if (main && names.length === 1 && names[0] !== main) {
      all[i][main] = all[i][names[0]]
      delete all[i][names[0]]
    }
  // "Hook: …", "Body: …" and "CTA: …" are one text. Beside a caption, they say what is in it.
  // A "Title: …" and "Description: …" too: the first line of a post is what a video is called.
  if (sure && all.length === 1 && main && /^body|description$/i.test(main)) {
    const [p] = all
    const of = (is: RegExp) =>
      Object.keys(p).flatMap((name) => (is.test(name) ? [bare(p[name])] : []))
    const words = [...of(TITLE), bare(p[main]), ...of(/^(cta|call to action)$/i)]
    p[main] = words.join('\n\n')
  }
  // "**Tweets**", and some with numbers below it.
  if (!hasNames)
    for (const p of all.toReversed()) {
      const each = /(posts|tweets|captions)$/i.test(p.Channel ?? '') && numbered(p.Caption)
      if (each)
        all.splice(all.indexOf(p), 1, ...each.slice(1).map(([Caption]) => ({ ...p, Caption })))
    }
  const heads = [...new Set(all.flatMap(Object.keys))]
  if (sure && !hasNames) {
    // "What is new", and then a title for each network, is one post about them.
    const first = parts.findIndex((p) => isOver(p.line))
    const intro = parts
      .slice(0, first)
      .map((p) => p.line)
      .join('\n')
      .trim()
    if (!heads.includes('Channel') || (intro && !FOR_EACH.test(intro))) return null
  }
  // "Hashtags: …" below the text of a network, and "*Why it works: …*".
  const own = (words: string) =>
    hasNames
      ? words
      : withoutWhy(words)
          .split('\n')
          .map((l) => l.replace(CAPTION, ''))
          .join('\n')
  return [heads, ...all.map((p) => heads.map((h) => bare(own(p[h] ?? ''))))]
}

/** "1. Rye is back", "2. Oats too": the numbers are not in the posts. "1/" is, as in a thread. */
function numbered(raw: string) {
  const posts: string[] = []
  for (const line of raw.trim().split(/\r?\n/)) {
    const [, number, words] =
      /^[*_#\s]{0,6}(?:(?:tweet|post|caption) ?#?)?(\d{1,3})(?:[.)]|:)[*_]{0,3}\s+(.*)$/i.exec(
        line,
      ) ?? []
    if (+number === posts.length + 1) posts.push(words)
    else if (!posts.length) return null
    else posts[posts.length - 1] += `\n${line}`
  }
  posts.push(withoutOffer(posts.pop() ?? ''))
  return posts.length > 1 ? [['Caption'], ...posts.map((words) => [bare(words)])] : null
}

/** Without what an assistant says at its end: "Would you like me to turn these into a calendar?". */
export function withoutOffer(words: string) {
  const end = words.trimEnd().lastIndexOf('\n\n') + 1
  const [at] = OFFERS.flatMap((x) => x.exec(words.slice(end))?.index ?? []).toSorted(
    (a, b) => a - b,
  )
  return (at !== undefined && words.slice(0, end + at).trim()) || words
}

/** The day, the time and the network that the line over a post names. */
function placeIn(over: string): Record<string, string> {
  const pieces = piecesOf(over)
  const day = pieces.find((w) => whenIn(w)?.d)
  const weekday = !day && pieces.find(isDayName)
  const time = pieces.find((w) => timeIn(w) && !timeIn(w)?.d)
  // "X (Twitter)" is one.
  const all = Map.groupBy(pieces.filter(areOn).flatMap(wordsIn).filter(Boolean), network).values()
  const on = [...all].map(([name]) => name).join(', ') || onIn(over)
  return {
    ...(day && { Date: day }),
    ...(weekday && { Day: weekday }),
    ...(time && { Time: time }),
    ...(on && { Channel: on }),
  }
}

/** Without the quotation marks that an assistant puts around a whole text, or what is left of bold. */
export function bare(words: string) {
  const quote = words.trim().replace(/^\*\*$/, '')
  const all = quote.split('\n').every((l) => /^(>|$)/.test(l)) ? quote.replace(/^> ?/gm, '') : quote
  const [, inside] = /^[*_]{0,3}[“"„«]([^“”"„«»]+)[”"»“][*_]{0,3}$/.exec(all) ?? []
  return inside?.trim() ?? all
}
