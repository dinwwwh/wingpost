import { OFFERS } from './leftover'
import { isDayName } from './said-time'
import { isNetwork, isOfPosts, isOurs, isText, named, whenIn } from './sheet'

/** "**Caption:** Rye is back", "- Platform: X" or "📅 Date: May 5". */
const LINE =
  /^[^\p{L}\n]{0,12}(\p{L}[\p{L} /&()-]{0,30}?)[*_ ]{0,4}[:：](?!\/\/)[*_]{0,3}[^\S\n]*(.*)$/u
/** What stands over a post: "### Post 2", "**Monday, May 5**", "Day 3 – Instagram". */
const OVER =
  /^(?:#{1,6} |\*\*[^*]+\*\*$|[^\p{L}\d]{0,6}(?:post|day|week|ngày|bài|tuần|día|publicación|jour|tag|beitrag|dia|giorno|dag) ?#?\d)/iu
/** Parts that say how to make the post. */
const ASIDE =
  /^(cta|call to action|hook|objective|goal|topic|(visual|image|video|photo) (idea|concept|suggestion|description|prompt)|visual)s?$/i
const NUMBER =
  /^(?:post|day|week|ngày|bài|tuần|día|publicación|jour|tag|beitrag|dia|giorno|dag)? ?#?\d{1,3}$/i
const RULE = /^\s*(?:[-*_=—]\s?){3,}$/

/** What the line over a post is made of: "Tuesday", "Facebook", "May 5". */
const piecesOf = (over: string) =>
  over
    .replace(/[*_#]|\p{Extended_Pictographic}|\uFE0F|\u20E3/gu, '')
    .replace(/^\s*\d+[.)]\s/, '')
    .split(/\s[-–—|@]\s|\sat\s|[()]|:(?!\d)|,\s*(?=\p{L}+$)/u)
    .map((w) => w.trim())
    .filter(Boolean)
const onIn = (piece: string) => (isNetwork(piece) ? piece : '')
/** Whether a line says only when or where a post goes, or which one it is. */
function isOver(line: string) {
  if (line.length > 100 || /https?:/.test(line)) return false
  const pieces = piecesOf(line)
  const isPlace = (w: string) => isDayName(w) || !!whenIn(w) || !!onIn(w) || NUMBER.test(w)
  return pieces.length > 0 && pieces.every(isPlace)
}

/**
 * Posts as an assistant or a colleague writes them one below the other, each part with its name in
 * front ("Date: …", "Caption: …"), or each text below or behind the name of its network or day, or with
 * its number, as the rows of a sheet. Null for any other words.
 */
export function saidPosts(raw: string): string[][] | null {
  let parts = raw.split(/\r?\n/).map((line) => {
    const [, name = '', words = ''] = (line.length < 5000 && LINE.exec(line)) || []
    return { line, name: name.trim(), words }
  })
  const isKnown = (name: string) => !!name && isOfPosts(named(name))
  const known = parts.flatMap((p) => (isKnown(p.name) ? [p.name] : []))
  const count = known.filter((name) => isText(named(name))).length
  const hasNames = count > 1 || (count > 0 && new Set(known).size > 2)
  if (!hasNames) {
    // A cell of some lines, in quotation marks, is one text: "Open:\nMonday\n8–5\nTuesday\n8–5".
    if (count || /^"/m.test(raw)) return null
    // "IG: Rye is back", where each day begins so. "Facebook: bakery" at the end of a text is a part of it.
    const isSaid = (p: (typeof parts)[number]) =>
      !!p.name && piecesOf(p.name).every(isNetwork) && !!p.words.trim()
    const filled = parts.filter((p) => p.line.trim())
    const firsts = filled.filter((p, i) => !isOver(p.line) && i && isOver(filled[i - 1].line))
    if (firsts.length ? firsts.every(isSaid) : filled[0] && isSaid(filled[0]))
      parts = parts.flatMap((p) =>
        isSaid(p) ? [p.name, p.words].map((line) => ({ line, name: '', words: '' })) : [p],
      )
    if (parts.filter((p) => isOver(p.line)).length < 2) return numbered(raw)
  }
  // "Hotline: …" belongs to the text, also where it is in each.
  const isPart = (name: string, line: string) =>
    hasNames &&
    (isKnown(name) ||
      (!!name && (ASIDE.test(name) || isOurs(named(name)) || /^\W*\*\*/.test(line))))

  const posts: Record<string, string>[] = []
  let over: Record<string, string> | undefined
  let last = ''
  let before = ''
  for (const { line, name, words } of parts) {
    const part = isPart(name, line)
    // "Caption:", and "Monday" below it.
    const isBelow = hasNames && !!last && isText(named(last)) && !posts.at(-1)![last].trim()
    if (
      !part &&
      !isBelow &&
      (isOver(line) || (hasNames && !before.trim() && OVER.test(line.trim())))
    ) {
      // "Monday, May 5", and "Instagram" below it. The next one, "Facebook", is on that day too.
      const { Date, Time } = posts.at(-1) ?? {}
      const own = placeIn(line)
      over = {
        ...(over ??
          (!own.Date && own.Channel ? { ...(Date && { Date }), ...(Time && { Time }) } : {})),
        ...own,
      }
      last = ''
    } else if (RULE.test(line)) {
      if (hasNames) last = ''
    } else if (part) {
      const post = posts.at(-1)
      if (!post || over) posts.push(over ?? {})
      else if (name in post) {
        // Another platform on the day above both.
        const names = Object.keys(post)
        posts.push(Object.fromEntries(names.slice(0, names.indexOf(name)).map((n) => [n, post[n]])))
      }
      over = undefined
      posts.at(-1)![(last = name)] = words
    } else if (last) posts.at(-1)![last] += `\n${line}`
    else if (over && !hasNames && line.trim()) {
      posts.push({ ...over, [(last = 'Caption')]: line })
      over = undefined
    }
    before = line
  }
  const end = posts.at(-1)
  if (end?.[last]) end[last] = withoutOffer(end[last])
  const all = posts.filter((p) =>
    Object.entries(p).some(([name, words]) => isText(named(name)) && words.trim()),
  )
  if (!hasNames && all.length < 2) return null
  const heads = [...new Set(all.flatMap(Object.keys))]
  return [heads, ...all.map((p) => heads.map((h) => bare(p[h] ?? '')))]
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
function withoutOffer(words: string) {
  const at = words.trimEnd().lastIndexOf('\n\n')
  return at > 0 && OFFERS.some((x) => x.test(words.slice(at).trim())) ? words.slice(0, at) : words
}

/** The day, the time and the network that the line over a post names. */
function placeIn(over: string): Record<string, string> {
  const pieces = piecesOf(over)
  const day = pieces.find((w) => whenIn(w)?.d)
  const time = pieces.find((w) => whenIn(w) && !whenIn(w)?.d)
  const on = pieces.find((w) => onIn(w))
  return { ...(day && { Date: day }), ...(time && { Time: time }), ...(on && { Channel: on }) }
}

/** Without the quotation marks that an assistant puts around a whole text, or what is left of bold. */
function bare(words: string) {
  const quote = words.trim().replace(/^\*\*$/, '')
  const all = quote.split('\n').every((l) => /^(>|$)/.test(l)) ? quote.replace(/^> ?/gm, '') : quote
  const [, inside] = /^[“"„«]([^“”"„«»]+)[”"»“]$/.exec(all) ?? []
  return inside?.trim() ?? all
}
