import { parse, unparse } from 'papaparse'

import { labelsIn } from '../labels'
import { leftIn } from '../leftover'
import { threadIn } from '../pasted'
import { MAX_THREAD, noteOf } from '../platforms/count'
import { zoned } from '../time'
import { FORMAT, isNetwork, isStory, tabOn, takesThreads, wordsIn } from './channels'
import {
  ALT,
  asLinks,
  COMMENT,
  FILE,
  FILES,
  HASHTAGS,
  hasRole,
  IDEA,
  IN_SHEET,
  isLink,
  isOfPosts,
  isOurs,
  isOver,
  isReady,
  LABELS,
  LINK,
  named,
  NO_FILE,
  NOTES,
  PHOTO,
  PHOTO_LINK,
  PLACE,
  ROW,
  saidIn,
  STATUS,
  STRUCK,
  THREAD,
  TICK,
  UNDER_HEADS,
  WHERE,
} from './columns'
import { onNextDays, whensOf } from './days'
import { rowsOfJson } from './json'
import { isWritten, picturesFor, placeIn, wordsFor } from './layouts'
import { listedPosts } from './listed'
import { rowsIn, textIn } from './rows'
import { isDayName, monthIn } from './times'
import { usualDayFirst, whenIn } from './when'
import { saidPosts } from './written'

export type SheetPost = {
  text: string
  scheduledAt: Date | null
  /** What its cell in a Channel column says, or null without such a column. */
  where: string | null
  /** That is the names of the columns ticked for it, whatever they are: "Instagram", "Evergreen". */
  ticks?: true
  /** Links of its pictures and videos, and the post of its thread each is on. */
  /** `on`: the networks it is for, where those have one of their own ("IG image"). */
  files: { url: string; alt: string | null; part: number; on?: string }[]
  /** The later posts of its thread. */
  thread: string[]
  firstComment: string | null
  labels: string[]
  /** Its Status says it is published, or never will be. */
  over: boolean
  /** Whether its Status says that it may go out. Null without one. */
  approved: boolean | null
  /** Its words for some networks ("Facebook copy"), where they are others. */
  own?: { on: string; text: string }[]
  /** It is to be a story, where a story can be posted. */
  story?: true
  /** What it has for a picture or video, when that is no link: "IMG_2024.jpg". */
  noFile?: string
  /** What its picture or video is to show: "Visual idea: a loaf on a board". */
  idea?: string
  /** What the team says of it. */
  note?: string
  /** What still stands in it that was to be replaced: "[link]", or "TBD" for its hashtags. */
  left?: string
  /** Its id, in a plan kept in Notion or Airtable. */
  row: string | null
  /** What it has for a time that nobody can tell: "TBD". */
  unread?: string
  /** Its time as the sheet has it: a day without a year stays as it is when the years go by. */
  at: string
}

/** What each column of these `rows` is for. Their names come off. */
function columnsOf(rows: string[][], hasNames: boolean) {
  const heads = textIn(rows)
  // A label can be anything, also a date: that column says nothing else.
  const tags = (rows[0]?.length > 1 ? rows[0] : []).flatMap((c, i) =>
    i !== heads && LABELS.test(named(c)) ? [i] : [],
  )
  const place = rows[0]?.findIndex((c) => PLACE.test(named(c))) ?? -1
  const filled = (i: number) => rows.slice(1).flatMap((r) => r[i]?.trim() || [])
  const areNetworks = (i: number) =>
    filled(i)
      .flatMap((c) => wordsIn(c).filter(Boolean))
      .every(isNetwork)
  const head =
    rows[0]?.findIndex((c, i, r) => r[1] !== undefined && i !== heads && WHERE.test(named(c))) ?? -1
  // A head may be as wide as two columns, with the names of the weeks in the first.
  const isWide = head >= 0 && !rows[0][head + 1]?.trim() && filled(head + 1).length > 0
  const byName = isWide && areNetworks(head + 1) ? head + 1 : head
  // Else one that says only networks, whatever it is called. An "x" alone may be a tick.
  const where =
    byName < 0 && heads >= 0
      ? rows[0].findIndex((name, i) => {
          const free =
            i !== heads && !tags.includes(i) && !hasRole(named(name)) && !THREAD.test(named(name))
          return free && areNetworks(i) && filled(i).some((c) => !TICK.test(c))
        })
      : byName
  const size = (i: number) =>
    rows.reduce((n, r) => {
      const c = r[i]?.trim() ?? ''
      return n + (whenIn(c) || isLink(c) || isDayName(c) ? 0 : c.length)
    }, 0)
  const cols = [...Array(Math.max(0, ...rows.map((r) => r.length))).keys()].filter(
    (i) => i !== where && !tags.includes(i) && i !== place,
  )
  const longest = (of: number[]) => of.reduce((a, b) => (size(b) > size(a) ? b : a), of[0] ?? -1)
  let col = heads >= 0 ? heads : longest(cols)
  let names: string[] | null = null
  // The first row names the columns when it has a word where the next one has a time.
  if (
    hasNames ||
    heads >= 0 ||
    where >= 0 ||
    tags.length > 0 ||
    place >= 0 ||
    rows[0]?.some((c, i) => i !== col && c.trim() && !whenIn(c) && whenIn(rows[1]?.[i] ?? ''))
  )
    names = rows.shift()!.map((c) => c.trim())
  const titles = names?.map(named)
  // Hashtags or a first comment may be longer than the words.
  if (names && heads < 0) {
    const free = cols.filter((i) => names[i] !== ROW && !hasRole(titles![i] ?? ''))
    // In Asana's file, the notes of a task are its description.
    const isAsana = titles!.includes('Task ID')
    const isWords = (t = '') => !isOurs(t) || (isAsana && t === 'Notes')
    const words = free.filter((i) => isWords(titles![i]) && size(i))
    col = longest(words.length ? words : free)
  }
  // Beside "Copy", a column such as "Facebook copy" or "X" has other words for that one.
  const own = (titles ?? []).flatMap((name, i) =>
    heads >= 0 &&
    ![col, where, place, ...tags].includes(i) &&
    !hasRole(name) &&
    !IDEA.test(name) &&
    wordsFor(names![i]).length > 0 &&
    isWritten(rows.map((r) => r[i]))
      ? [i]
      : [],
  )
  const pictures = (names ?? []).map((name) => picturesFor(name).join())
  return { names, titles, col, isNamed: heads >= 0, where, tags, place, own, pictures }
}
export type Columns = ReturnType<typeof columnsOf>

/** Each with its sign, also where the cell says "rye bread, oats": then #ryebread is one. */
const hashtagsIn = (cell: string) =>
  (leftIn([cell]) ? '' : cell)
    .split(!cell.includes('#') && /[,;\n]/.test(cell) ? /[,;\n]+/ : /[\s,;]+/)
    .map((t) => t.replace(/\s/g, ''))
    .filter((t) => /[\p{L}\p{N}]/u.test(t))
    .map((t) => `#${t.replace(/^#+/, '')}`)

/**
 * Posts in rows copied from a spreadsheet, or in a CSV file: one in each row, with the date and
 * time found in it. The text is the column named so, else the one with the most words. `unused`
 * names the columns whose words go nowhere. `usual`: whether 01/02/2027 is a day first, where nothing
 * else tells. `tab`: what the tab they are in is called. `once`: not read again each day, so that
 * "Monday" may be the next one.
 */
export function readSheet(
  raw: string,
  tz: string,
  usual = usualDayFirst(),
  tab = '',
  once = false,
): { posts: SheetPost[]; unused: string[] } {
  const { rows: read, hasNames, soon } = rowsIn(raw, tab, once && !monthIn(tab) ? tz : undefined)
  const cols = columnsOf(read, hasNames)
  const rows = soon ? onNextDays(read, cols, tz) : read
  const { names, titles, col, isNamed, where, tags, place, own, pictures } = cols
  const { whens, isUsed } = whensOf(rows, cols, tz, usual)
  const unused = (names ?? []).filter((name, i) => {
    const words = rows.map((r) => r[i]?.trim() ?? '').filter((c) => /\p{L}/u.test(c))
    const said = THREAD.exec(titles![i])?.[2] ?? titles![i]
    return (
      /\p{L}/u.test(said) &&
      words.length > 0 &&
      name !== ROW &&
      // "Week of Jan 11" says no more than the days do.
      !/^week\b/i.test(said) &&
      ![col, where, place, ...tags, ...own].includes(i) &&
      !hasRole(said) &&
      !IDEA.test(said) &&
      !NOTES.test(said) &&
      !pictures[i] &&
      !isUsed(i) &&
      !words.every(
        (c) => whenIn(c) || TICK.test(c) || isDayName(c) || (/^month$/i.test(said) && monthIn(c)),
      )
    )
  })
  const states = (titles ?? []).flatMap((name, i) => (STATUS.test(name) ? [i] : []))
  const page = names?.indexOf(ROW) ?? -1
  const onTab = tabOn(tab)
  const posts = rows
    .map((row, n) => {
      const gone = STRUCK.exec(row[col]?.trim() ?? '')
      const r = saidIn(row)
      const { scheduledAt, at, unread, on } = whens[n]
      const inText = Array.from((r[col] ?? '').matchAll(PHOTO))
      let text = (gone?.[1] ?? r[col] ?? '').replace(PHOTO, '').replaceAll(IN_SHEET, '').trim()
      const cells = r.map((c, i) => {
        const [, n = 1, of] = THREAD.exec(titles?.[i] ?? '') ?? []
        const on = pictures[i] || undefined
        const name = on ? 'Image' : (of ?? titles?.[i] ?? '')
        return { c: c.trim(), i, part: Math.max(+n, 1) - 1, name, on }
      })
      const versions = own.flatMap((i) => {
        const text = r[i]?.trim()
        return text ? [{ on: placeIn(names![i]), text }] : []
      })
      // Without words for all, it goes where it has some.
      const only = !text && versions.length > 0
      if (only) text = versions[0].text
      const more: string[] = []
      const thread: string[] = []
      for (const { c, part, name } of cells) if (part && !name && c) thread[part - 1] = c
      const files: SheetPost['files'] = inText.map(([, mark, alt]) => ({
        url: PHOTO_LINK + mark,
        part: 0,
        alt: alt ?? null,
      }))
      for (const { c, i, part, name, on } of cells) {
        if (i === col || !(names ? FILES.test(name) || LINK.test(name) : isLink(c))) continue
        if (names && FILES.test(name))
          for (const [, mark, alt] of c.matchAll(PHOTO))
            files.push({ url: PHOTO_LINK + mark, part, alt: alt ?? null, on })
        // Airtable puts each link behind the file's name: "menu.jpg (https://...)".
        const own = c.replace(PHOTO, '')
        const links = (names ? asLinks(own) : own).replace(
          /\((https?:\S+?)\)(?=\s*(?:,|$))/gi,
          '\n$1\n',
        )
        for (const url of links.split(/\n|[\s,;|]+(?=https?:)/i).filter(isLink))
          if (names ? FILES.test(name) : FILE.test(new URL(url).pathname))
            files.push({ url, part, alt: null, on })
          else more.push(url)
      }
      // Also where there is another that comes along.
      const isMissing = cells.some(
        (x) => (x.i === col || FILES.test(x.name)) && x.c.includes(IN_SHEET),
      )
      const noFile = isMissing
        ? IN_SHEET
        : files.length
          ? undefined
          : cells.find((x) => x.i !== col && FILES.test(x.name) && x.c && !NO_FILE.test(x.c))?.c
      const idea = files.length
        ? ''
        : cells
            .flatMap((x) =>
              x.i !== col && IDEA.test(x.name) && x.c ? `${names![x.i]}: ${x.c}` : [],
            )
            .join('\n')
      const note = cells.find((x) => x.i !== col && NOTES.test(x.name) && x.c)?.c
      const tagCell = cells.find((x) => HASHTAGS.test(x.name))?.c ?? ''
      const firstComment = cells.find((x) => COMMENT.test(x.name))?.c || null
      const left = leftIn([
        text,
        ...versions.map((v) => v.text),
        ...thread,
        firstComment,
        tagCell,
        ...cells.filter((x) => x.i !== col && LINK.test(x.name)).map((x) => x.c),
      ])
      // The links and hashtags of the row go with all its words.
      const whole = (words: string) => {
        const links = [...new Set(more)].filter((url) => !words.includes(url))
        const hashtags = hashtagsIn(tagCell).filter((t) => !words.includes(t))
        const all = [words, ...links].filter(Boolean)
        return [...all, ...(all.length && hashtags.length ? [hashtags.join(' ')] : [])].join('\n\n')
      }
      // A column for each network, ticked in those it goes to.
      const ticked = cells
        .filter((x) => !tags.includes(x.i) && x.i !== col && TICK.test(x.c))
        .map((x) => names?.[x.i])
      const placed = where >= 0 ? on : ticked.join() || onTab
      // "1/ Our oven is old", "2/ It came from Lyon", all in one cell.
      const isOne = !thread.length && !versions.length && takesThreads(placed ?? '')
      const inOne = isOne ? threadIn(text) : null
      if (inOne && inOne.length <= MAX_THREAD + 1) {
        text = inOne[0]
        thread.push(...inOne.slice(1))
      }
      text = whole(text)
      for (const part of new Set(files.map((f) => f.part))) {
        const alts = cells.filter((x) => x.part === part && ALT.test(x.name))
        const each = alts.flatMap((x) => x.c.split('||'))
        for (const [k, f] of files.filter((f) => f.part === part).entries())
          f.alt = each[k]?.trim() || f.alt
      }
      return {
        text,
        scheduledAt,
        ...(unread && { unread }),
        ...(noFile && { noFile }),
        ...(idea && { idea }),
        ...(note && { note }),
        ...(left && { left }),
        where: placed || (only ? versions.map((v) => v.on).join() : placed),
        ...(versions.length > 0 && {
          own: versions.map((v) => ({ on: v.on, text: whole(v.text) })),
        }),
        ...(where < 0 && ticked.length > 0 && { ticks: true as const }),
        files,
        thread: Array.from(thread, (t) => t ?? ''),
        firstComment,
        // ClickUp writes "[Spring, Food]", and Planner "Spring;Food".
        labels: labelsIn(
          tags.map((i) => r[i]?.replace(/^\[(.*)\]$/s, '$1').replace(/;/g, ',')).join(),
        ),
        over: !!gone || cells.some(({ name, c }) => isOver(name, c)),
        ...((isStory(on) || cells.some((x) => FORMAT.test(x.name) && isStory(x.c))) && {
          story: true as const,
        }),
        // A row may end before that column.
        approved: states.length ? states.every((i) => isReady(r[i]?.trim() ?? '')) : null,
        row: r[page] || null,
        at,
      }
    })
    // A day alone, with no column named as the text, is a row that nobody filled in yet.
    .filter((p) => (p.text && (isNamed || !whenIn(p.text)?.d)) || p.files.length)
  return { posts, unused }
}

/** For the note of its post: the picture or video that somebody has to make or find, and what the team says. */
export function noteFor({ noFile, idea, note }: Pick<SheetPost, 'noFile' | 'idea' | 'note'>) {
  const file =
    noFile === IN_SHEET
      ? 'Its picture is only in the sheet. Add it here, or put a link to it in the sheet.'
      : noFile && `Photo or video to add: ${noFile}`
  return noteOf([file, idea, note])
}

/** A CSV file as the cells copied from a spreadsheet would paste. */
export const asCells = (csv: string) =>
  unparse(parse<string[]>(csv, { skipEmptyLines: 'greedy' }).data, { delimiter: '\t' })

const asPlan = (rows: string[][]) => {
  // In one column alone, a comma would begin the next.
  const cells = rows[0].length === 1 ? rows.map(([c], i) => [c, i ? '' : 'Date']) : rows
  return unparse(cells, { delimiter: '\t' })
}

/**
 * The posts in these `words` as the cells of a plan, where it is clear that they are some, or the parts
 * of one with their names: as ChatGPT writes them, or in a table.
 */
export function cellsIn(words: string, tz: string) {
  const isJson = !!rowsOfJson(words)
  if (!isJson && !words.includes('\n')) return null
  const [names] = isJson || UNDER_HEADS.test(words) ? rowsIn(words, '').rows : []
  const isTable = (isJson || names?.map(named).filter(isOfPosts).length > 1) && textIn([names]) >= 0
  if (isTable) return words
  const rows = saidPosts(words, true) ?? listedPosts(words, zoned(new Date(), tz).date)
  return rows && asPlan(rows)
}

/** The same for a list of posts that someone puts in the window for plans. */
export function cellsOfList(words: string, tz: string) {
  const isTable = words.includes('\t') || UNDER_HEADS.test(words)
  if (isTable || rowsOfJson(words) || saidPosts(words)) return null
  const rows = listedPosts(words, zoned(new Date(), tz).date, true)
  return rows && asPlan(rows)
}
