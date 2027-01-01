import { parse, unparse } from 'papaparse'

import type { Tab } from '../app/excel'
import { plainName } from '../app/from-channel'
import { labelsIn } from '../app/labels'
import { addDays, fromZoned, isDate, zoned, zoneName } from '../app/time'
import type { WaitingThere } from '../app/waiting-there'
import type { Channel, Post } from './lib'

type SheetPost = {
  text: string
  scheduledAt: Date | null
  /** What its cell in a Channel column says, or null without such a column. */
  where: string | null
  /** Links of its pictures and videos, and the post of its thread each is on. */
  files: { url: string; alt: string | null; part: number }[]
  /** The later posts of its thread. */
  thread: string[]
  firstComment: string | null
  labels: string[]
  /** Its Status says it is published, or never will be. */
  over: boolean
}

const TEXT =
  /^((post|social) )?(post|text|content|caption|message|copy|tweet|body)s?( text| content| draft| copy)?( ?(\/|&|and) ?(text|caption|copy|hash ?tags))?$/i
const WHERE =
  /^(channel|platform|(social |selected )?(network|account|profile)|social( media)?|post(ing)? to|where)s?$/i
// As the files that Agorapulse, Airtable, Buffer, GoHighLevel, Hootsuite, HubSpot, Metricool and Publer take
// or make name them.
const FILES =
  /^(image|photo|picture|gif|video|media|file|attachment)s?\b(?!.*(thumb|cover|preview))/i
const FILE = /\.(jpe?g|png|gif|webp|mp4|mov|webm)$/i
const ALT = /^alt\b/i
const LINK = /^((post )?link|url|website)s?$/i
/** What people write in a cell that stays empty. */
const NOTHING = /^(?:n\/?a|none|null|false|0|[-–—]+)$/i
const COMMENT = /^(first|follow up) comment/i
const HASHTAGS = /^hash ?tags?$/i
const PLACE = /^time ?zone$/i
const LABELS = /^(post )?(label|tag|categor(y|ie))s?$/i
const STATUS = /^((post|publishing) )?(status|state|stage)$/i
const OVER = /^\P{L}*(already )?(posted|published|sent|live|cancell?ed|rejected)\b/iu
/** A box that is ticked, by the sheet or by hand. */
const TICK = /^(true|yes|x|[✓✔✅☑]\uFE0F?)$/iu
/** A column of them: "Posted". */
const TICKED = /^(already )?(posted|published|sent)\??$/i
/** "Thread 2" is the second post of a thread; "Thread 2 image" and "Thread 2 alt text" belong to it. */
const THREAD = /^thread (\d+)\b ?(.*)$/i
/** The line under the heads of a table in Markdown: "| --- | :---: |". */
const UNDER_HEADS = /^[^\S\n]*\|?(?:[^\S\n]*:?-+:?[^\S\n]*\|)+(?:[^\S\n]*:?-+:?)?[^\S\n]*$/m
/** A column's name in plain words: "imageUrls", "image_url" and "Image URL(s)" are alike. */
const named = (name: string) =>
  name
    .replace(/\s*\(.*\)$/, '')
    .replace(/([a-z])(?=[A-Z])/g, '$1 ')
    .replaceAll('_', ' ')
    .trim()
export const isLink = (c: string) => /^https?:\/\/\S+$/i.test(c) && URL.canParse(c)
/** 2027-01-05, 5/1/2027, 5.1.27, or 1/5 with no year. */
const DATE =
  /^(?:(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})|(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d\d)|(\d{1,2})\/(\d{1,2}))(?![-/.\d])/
const TIME = /^(\d{1,2})(?::(\d{2}))?(?::\d{2}(?:\.\d+)?)?\s*([ap])?\.?(?:m\.?)?$/i
/** What a program writes behind a time, as in 2027-01-05T09:00:00Z: "UTC", "GMT+2" or "-05:00". */
const ZONE = /\s*\(?(Z|UTC|GMT|(?=[+-]))([+-]\d\d?)?(?::?(\d\d))?\)?$/i
/** What people write behind a time: "10:00 AM EST". Most say so in summer too, so it is the place. */
const PLACES: Record<string, string> = {
  E: 'America/New_York',
  C: 'America/Chicago',
  M: 'America/Denver',
  P: 'America/Los_Angeles',
  CET: 'Europe/Paris',
  CEST: 'Europe/Paris',
  BST: 'Europe/London',
  IST: 'Asia/Kolkata',
  AEST: 'Australia/Sydney',
  AEDT: 'Australia/Sydney',
}
const placeOf = (word: string) =>
  PLACES[word.toUpperCase().replace(/^([ECMP])[SD]?T$/, '$1')] ?? zoneName(word)
const AREA = /\s*\(?(?<![A-Z])([ECMP][SD]?T|CES?T|BST|IST|AE[SD]T)\)?$/i
/** Without such a time, "9:00-10:00" is from one to the other. */
const BY_PROGRAM = /^\d{4}-\d\d-\d\d(?:T| \d\d:\d\d:\d\d)/

const MONTHS =
  'january february march april may june july august september october november december'.split(' ')
/** "Mon, Jan 5, 2027", "5 January" or "5-Jan-27", at the start of a cell. */
const WORDS =
  /^(?:[a-z]{3,9},?\s+)?(?:(\d{1,2})[-\s]+([a-z]{3,9})|([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?)\b(?:[-,\s]+(\d{4})|-(\d\d))?(?![-/.:\d])/i

/**
 * A cell that is a date, a time or both, and nothing else. `zone`: minutes ahead of UTC, or `area`: where
 * that time is, if it says so.
 */
function whenIn(cell: string) {
  // Of the days Notion writes as "January 5, 2027 → January 7, 2027", the first.
  const first = cell.replace(/→.*/, '').trim()
  const c = first.replace(WORDS, (all, d1, m1, m2, d2, year, yy) => {
    const name = (m1 ?? m2).toLowerCase().replace(/^sept$/, 'sep')
    const month = MONTHS.findIndex((m) => m.startsWith(name)) + 1
    // 0000: no year given.
    return month ? `${year ?? (yy ? `20${yy}` : '0000')}-${month}-${d1 ?? d2}` : all
  })
  const d = DATE.exec(c)
  let rest = c.slice(d?.[0].length ?? 0).replace(/^[T,\s]+/, '')
  const area = AREA.exec(rest)?.[1]
  if (area) rest = rest.replace(AREA, '')
  const z = ZONE.exec(rest)
  const has = z && (z[1] || BY_PROGRAM.test(c))
  if (has) rest = rest.slice(0, z.index)
  const zone = has ? +(z[2] ?? 0) * 60 + +`${z[2]?.[0] ?? '+'}${z[3] ?? 0}` : undefined
  const t = TIME.exec(rest)
  // A lone number is not a time ("9"); "9 AM" and "9:00" are.
  if (rest ? !t || !(t[2] || t[3]) : !d) return null
  if (!d) return { t, zone, area }
  const [, year, month, day, a = d[7], b = d[8], y = '0000'] = d
  return {
    t,
    zone,
    area,
    d: { year: +(year ?? (y.length === 2 ? `20${y}` : y)), month, day, a, b },
  }
}

/** Whether 01/02/2027 is a day first: as the other dates here show, else as this browser writes them. */
function dayFirst(cells: string[]) {
  // With dots it always is.
  if (cells.some((c) => /^\s*\d+\.\d+\.\d/.test(c))) return true
  const dates = cells.map((c) => whenIn(c)?.d).filter((d) => d?.a)
  if (dates.some((d) => +d!.a > 12)) return true
  if (dates.some((d) => +d!.b > 12)) return false
  const order = new Intl.DateTimeFormat().formatToParts(new Date()).map((p) => p.type)
  return order.indexOf('day') < order.indexOf('month')
}

/** Other names of a network, as `plain` writes them. */
const SHORT: Record<string, string> = {
  'twitter': 'x',
  'tw': 'x',
  'ig': 'instagram',
  'fb': 'facebook',
  'yt': 'youtube',
  'tt': 'tiktok',
  'li': 'linkedin',
  'in': 'linkedin',
  'substack notes': 'substack',
}
const NETWORK =
  /^(x|facebook|instagram|threads|linkedin|youtube|peertube|bluesky|mastodon|misskey|pixelfed|tumblr|telegram|discord|slack|matrix|line|zalo|viber|wordpress|ghost|blogger|micropub|dev\.?to|nostr|listmonk|buttondown|tiktok|pinterest|substack|reddit|snapchat|google ?business)$/
export const plain = (name?: string | null) => plainName((name ?? '').trim().replace(/^@/, ''))
/** What a cell names: "X, LinkedIn", "Twitter/X". */
export const wordsIn = (cell: string) => cell.split(/[,;/&+|()\n]/).map((w) => w.trim())
export const network = (word: string) => SHORT[plain(word)] ?? plain(word)
export const isNetwork = (word: string) => NETWORK.test(network(word))

/** With a column of words for each network ("Date, Facebook, Instagram"): a row for each of those words. */
function byNetwork(rows: string[][]) {
  const columns = (r: string[]) =>
    r.flatMap((c, i) => (c.trim() && wordsIn(c).every((w) => !w || isNetwork(w)) ? [i] : []))
  const top = rows.slice(0, 10).findIndex((r) => columns(r).length > 1)
  if (top < 0) return rows
  const own = columns(rows[top])
  const under = rows.slice(top + 1)
  // Ticks, or names again: this was no row of heads for words.
  if (
    under.some((r) =>
      own.some((i) => /^(true|false|yes|no)$/i.test(r[i]) || columns([r[i] ?? ''])[0] === 0),
    )
  )
    return rows
  const rest = (r: string[]) => r.filter((_, i) => !own.includes(i))
  return [
    [...rest(rows[top]), 'Text', 'Channel'],
    ...under.flatMap((r) => {
      const said = own.filter((i) => r[i]?.trim())
      return [...new Set(said.map((i) => r[i].trim()))].map((words) => {
        const on = said.filter((i) => r[i].trim() === words).map((i) => rows[top][i])
        return [...rest(r), words, on.join()]
      })
    }),
  ]
}

/** Weeks or days beside each other, each with the same heads, as if they were below each other. */
function stacked(rows: string[][]) {
  const heads = rows[0].map((c) => c.trim())
  while (heads.at(-1) === '') heads.pop()
  const text = heads.findIndex((c) => TEXT.test(named(c)))
  const wide = heads.indexOf(heads[text], text + 1) - text
  if (wide < 2) return rows
  // What stands before them, such as the channel, is for each.
  const first = heads.findLastIndex((c, i) => i >= wide && c !== heads[i - wide]) + 1 - wide
  const from = Math.max(0, first)
  if (from > text) return rows
  const starts = heads.flatMap((_, i) => (i < from || (i - from) % wide ? [] : [i]))
  return starts.flatMap((i, n) =>
    rows.slice(n ? 1 : 0).map((r) => [...r.slice(0, from), ...r.slice(i, i + wide)]),
  )
}

const WEEKDAY = /^(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?$/i
const WEEK = /^((week|wk) ?\d+)?$/i
/** A row that only says which day the ones below it are on. */
const isDay = (r: string[]) =>
  r.some((c) => whenIn(c)?.d) &&
  r.every((c) => !c.trim() || WEEKDAY.test(c.trim()) || (whenIn(c)?.d && !whenIn(c)?.t))

const two = (n: string | number) => String(n).padStart(2, '0')

/**
 * Posts in rows copied from a spreadsheet, or in a CSV file: one in each row, with the date and
 * time found in it. The text is the column named so, else the one with the most words. `unused`
 * names the columns whose words go nowhere.
 */
export function readSheet(raw: string, tz: string): { posts: SheetPost[]; unused: string[] } {
  const cut = (delimiter: string) =>
    parse<string[]>(raw, { delimiter, skipEmptyLines: 'greedy' }).data.map((r) =>
      // The mark that keeps "=1" a text in a file (`saveSheet`) is no part of the words.
      // One that a second one closes is a quotation: '@bun' is.
      r.map((c) => c.replace(/^'(?=[=+\-@])(?!.+'(\W|$))/s, '')),
    )
  const textIn = (rows: string[][]) => rows[0]?.findIndex((c) => TEXT.test(named(c))) ?? -1
  // Copied cells have tabs between them. Commas only count in what is clearly a CSV: elsewhere
  // they belong to the text, and each line is a post.
  // A table as an AI writes it has its own sign for a new line.
  const isTable = UNDER_HEADS.test(raw)
  let rows = isTable
    ? cut('|')
        .filter((r) => !UNDER_HEADS.test(r.join('|')))
        .map((r) => r.map((c) => c.trim().replace(/<br ?\/?>/gi, '\n')))
    : cut(raw.includes('\t') ? '\t' : '')
  // A title may stand above the heads.
  const top = rows
    .slice(0, 10)
    .findIndex((r) => r.filter((c) => c.trim()).length > 1 && textIn([r]) >= 0)
  if (top > 0) rows = rows.slice(top)
  // Above each week some write the heads again, and "Week 2 | Sunday | Monday".
  const again = JSON.stringify(rows[0])
  if (top >= 0)
    rows = rows.filter(
      (r, i) =>
        !i ||
        (JSON.stringify(r) !== again &&
          !r.every((c) => WEEK.test(c.trim()) || WEEKDAY.test(c.trim()))),
    )
  rows = top < 0 ? byNetwork(rows) : stacked(rows)
  const clue = (c: string) => whenIn(c) && !/^\s*\d+\/\d+\s*$/.test(c) // "1/2" may count a thread
  if (!isTable && !raw.includes('\t') && textIn(rows) < 0 && !rows.some((r) => r.some(clue)))
    rows = cut('\t')

  const heads = textIn(rows)
  const where =
    rows[0]?.findIndex((c, i, r) => r[1] !== undefined && i !== heads && WHERE.test(named(c))) ?? -1
  // A label can be anything, also a date: that column says nothing else.
  const tags = rows[0]?.findIndex((c, _, r) => r[1] !== undefined && LABELS.test(named(c))) ?? -1
  const place = rows[0]?.findIndex((c) => PLACE.test(named(c))) ?? -1
  const size = (i: number) =>
    rows.reduce((n, r) => {
      const c = r[i]?.trim() ?? ''
      return n + (whenIn(c) || isLink(c) ? 0 : c.length)
    }, 0)
  const cols = [...Array(Math.max(0, ...rows.map((r) => r.length))).keys()].filter(
    (i) => i !== where && i !== tags && i !== place,
  )
  const col = heads >= 0 ? heads : cols.reduce((a, b) => (size(b) > size(a) ? b : a), cols[0] ?? 0)
  let names: string[] | null = null
  // The first row names the columns when it has a word where the next one has a time.
  if (
    heads >= 0 ||
    where >= 0 ||
    tags >= 0 ||
    place >= 0 ||
    rows[0]?.some((c, i) => i !== col && c.trim() && !whenIn(c) && whenIn(rows[1]?.[i] ?? ''))
  )
    names = rows.shift()!.map((c) => c.trim())
  const titles = names?.map(named)

  const others = rows.map((r) => r.filter((_, i) => i !== col && i !== tags))
  // "Date (MM/DD/YYYY)"
  const order = /\((m|d)\w*\s*[-/.]\s*[md]/i.exec(names?.join(' ') ?? '')?.[1]
  const day1 = order ? /d/i.test(order) : dayFirst(others.flat())
  const now = zoned(new Date(), tz).date
  // Cells that are one cell in the sheet, as a day over its posts, come filled in the first row only.
  const byDay =
    rows.some(isDay) && !rows.some((r, n) => r[col]?.trim() && others[n].some((c) => whenIn(c)?.d))
  let day: NonNullable<ReturnType<typeof whenIn>>['d']
  let on = ''
  const unused = (names ?? []).filter((name, i) => {
    const words = rows.map((r) => r[i]?.trim() ?? '').filter((c) => /\p{L}/u.test(c))
    const said = THREAD.exec(titles![i])?.[2] ?? titles![i]
    return (
      /\p{L}/u.test(said) &&
      words.length > 0 &&
      ![col, where, tags, place].includes(i) &&
      ![FILES, LINK, ALT, COMMENT, HASHTAGS, STATUS, TICKED].some((known) => known.test(said)) &&
      !words.every((c) => whenIn(c) || TICK.test(c) || WEEKDAY.test(c))
    )
  })
  const posts = rows
    .map((row, n) => {
      const r = row.map((c) => (NOTHING.test(c.trim()) ? '' : c))
      const found = others[n].map(whenIn)
      const { t, zone, area } = found.find((w) => w?.t) ?? {}
      const own = found.find((w) => w?.d)?.d
      day = own ?? day
      const d = t || byDay ? day : own
      on = isDay(r) ? '' : r[where]?.trim() || (byDay ? on : '')
      let scheduledAt: Date | null = null
      if (d) {
        const md = d.day
          ? `-${two(d.month)}-${two(d.day)}`
          : day1
            ? `-${two(d.b)}-${two(d.a)}`
            : `-${two(d.a)}-${two(d.b)}`
        // Without a year it is this year's, or next year's when that passed over a month ago.
        const year = +now.slice(0, 4)
        const date = `${d.year || (year + md < addDays(now, -31) ? year + 1 : year)}${md}`
        // A day with no time: 9 in the morning.
        const h = t ? (t[3] ? (+t[1] % 12) + (/p/i.test(t[3]) ? 12 : 0) : +t[1]) : 9
        // Of a place nobody knows, a wrong time would be worse than none.
        const its = area ?? r[place]?.trim()
        const here = zone === undefined ? (its ? placeOf(its) : tz) : 'UTC'
        const time = `${two(h)}:${t?.[2] ?? '00'}`
        const at = here ? +fromZoned(date, time, here) - (zone ?? 0) * 60_000 : NaN
        if (isDate(date) && !Number.isNaN(at)) scheduledAt = new Date(at)
      }
      let text = (r[col] ?? '').trim()
      const cells = r.map((c, i) => {
        const [, n = 1, of] = THREAD.exec(titles?.[i] ?? '') ?? []
        return { c: c.trim(), i, part: Math.max(+n, 1) - 1, name: of ?? titles?.[i] ?? '' }
      })
      const thread: string[] = []
      for (const { c, part, name } of cells) if (part && !name && c) thread[part - 1] = c
      const files: SheetPost['files'] = []
      for (const { c, i, part, name } of cells) {
        if (i === col || !(names ? FILES.test(name) || LINK.test(name) : isLink(c))) continue
        // Airtable puts each link behind the file's name: "menu.jpg (https://...)".
        const links = c.replace(/\((https?:\S+?)\)(?=\s*(?:,|$))/gi, '\n$1\n')
        for (const url of links.split(/\n|[\s,;|]+(?=https?:)/i).filter(isLink))
          if (names ? FILES.test(name) : FILE.test(new URL(url).pathname))
            files.push({ url, part, alt: null })
          else if (!text.includes(url)) text = `${text}\n\n${url}`.trim()
      }
      // Each with its sign, also where the cell says "bread, rye".
      const hashtags = (cells.find((x) => HASHTAGS.test(x.name))?.c ?? '')
        .split(/[\s,;]+/)
        .filter((t) => /[\p{L}\p{N}]/u.test(t))
        .map((t) => `#${t.replace(/^#+/, '')}`)
        .filter((t) => !text.includes(t))
      if (text && hashtags.length) text += `\n\n${hashtags.join(' ')}`
      for (const part of new Set(files.map((f) => f.part))) {
        const alts = cells.filter((x) => x.part === part && ALT.test(x.name))
        const each = alts.flatMap((x) => x.c.split('||'))
        for (const [k, f] of files.filter((f) => f.part === part).entries())
          f.alt = each[k]?.trim() || null
      }
      // A column for each network, ticked in those it goes to.
      const ticked = cells
        .filter((x) => x.i !== tags && x.i !== col && TICK.test(x.c))
        .map((x) => names?.[x.i])
      return {
        text,
        scheduledAt,
        where: where >= 0 ? on : ticked.join() || null,
        files,
        thread: Array.from(thread, (t) => t ?? ''),
        firstComment: cells.find((x) => COMMENT.test(x.name))?.c || null,
        labels: labelsIn(r[tags] ?? ''),
        over: cells.some(
          ({ name, c }) =>
            (STATUS.test(name) && OVER.test(c)) || (TICKED.test(name) && TICK.test(c)),
        ),
      }
    })
    .filter((p) => p.text || p.files.length)
  return { posts, unused }
}

/**
 * Copied cells, `raw`, where one of a picture or a link column that shows other words, such as a
 * file's name, has the address behind them: only the `html` that comes along has that.
 */
export function withAddresses(raw: string, html: string) {
  const table = new DOMParser().parseFromString(html, 'text/html').querySelector('table')
  const rows = parse<string[]>(raw.trimEnd(), { delimiter: '\t' }).data
  const cells = [...(table?.rows ?? [])].map((r) => [...r.cells])
  let found = false
  for (const [y, row] of rows.entries())
    for (const [x, words] of row.entries()) {
      const cell = cells[y]?.[x]
      const links = [...(cell?.querySelectorAll('a') ?? [])]
      const same = cell?.textContent.replace(/\s/g, '') === words.replace(/\s/g, '')
      if (!same || !links.length || !links.every((a) => isLink(a.href))) continue
      const name = named(rows[0][x] ?? '')
      if (!FILES.test(name) && !LINK.test(name) && !FILE.test(words.trim())) continue
      // Nothing beside the links but what keeps them apart.
      if (/[^\s,;|]/.test(links.reduce((t, a) => t.replace(a.textContent, ''), words))) continue
      row[x] = links.map((a) => a.href).join(' ')
      found = true
    }
  return found ? unparse(rows, { delimiter: '\t' }) : raw
}

/** A CSV file as the cells copied from a spreadsheet would paste. */
export const asCells = (csv: string) =>
  unparse(parse<string[]>(csv, { skipEmptyLines: 'greedy' }).data, { delimiter: '\t' })

/** Which tabs of a spreadsheet have posts, and the one with the most that say when or where they go. */
export function withPosts(tabs: Tab[], tz: string) {
  const read = tabs.map((tab) => ({ tab, ...readSheet(asCells(tab.csv), tz) }))
  const found = read.filter((t) => t.posts.length)
  const sure = found.map((t) => t.posts.filter((p) => p.scheduledAt || p.where).length)
  return { found: found.map((t) => t.tab), best: sure.indexOf(Math.max(...sure)) }
}

type PostizPost = {
  id: string
  content: string
  publishDate: string
  state: string
  integration: { providerIdentifier: string }
  attachments?: { path: string; alt?: string }[]
  tags?: { tag: { name: string } }[]
}

/** The text of a post in Postiz, which keeps each line as a paragraph. A link shows as its address. */
function plainText(html: string) {
  const lines = html
    .replace(/<a\b[^>]*?href="([^"]*)"[^>]*>.*?<\/a>/gis, '$1')
    .replace(/<\/p>\s*<\/li>/gi, '</li>')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<br[^>]*>|<\/(p|li|h\d)>/gi, '\n')
  return new DOMParser().parseFromString(lines, 'text/html').body.textContent.trim()
}

/** What Postiz's API lists: the posts still to go out, and drafts. Null for another file. */
export function fromPostiz(json: string): WaitingThere[] | null {
  let posts: PostizPost[] | undefined
  try {
    posts = JSON.parse(json).posts
  } catch {}
  if (!Array.isArray(posts)) return null
  // It lists one that repeats again for each time.
  const seen = new Set<string>()
  return posts
    .filter((p) => !seen.has(p.id) && seen.add(p.id) && /^(QUEUE|DRAFT)$/.test(p.state))
    .map((p) => ({
      text: plainText(p.content),
      at: new Date(p.publishDate),
      on: p.integration.providerIdentifier.replace('-standalone', ''),
      files: (p.attachments ?? []).map((f) => ({
        url: f.path.replaceAll(' ', '%20'),
        alt: f.alt ?? null,
      })),
      labels: (p.tags ?? []).map((t) => t.tag.name),
      firstComment: null,
      thread: [],
    }))
}

/** Posts as rows of a spreadsheet, one row for those that differ only in their channel. */
function asRows(posts: WaitingThere[], tz: string) {
  const rows = new Map<string, Record<string, string>>()
  for (const { text, at, on, files, labels, firstComment, thread } of posts) {
    const { date, time } = at ? zoned(at, tz) : { date: '', time: '' }
    const media = (of: string, all: typeof files) => ({
      [`${of}Image`]: all.map((f) => f.url).join(', '),
      [`${of}Alt`]: all.some((f) => f.alt) ? all.map((f) => f.alt ?? '').join('||') : '',
    })
    const row: Record<string, string> = {
      'Text': text,
      'Date': `${date} ${time}`.trim(),
      'Channel': '',
      ...media('', files),
      'Label': labels.join(', '),
      'First comment': firstComment ?? '',
    }
    for (const [i, t] of thread.entries())
      Object.assign(row, { [`Thread ${i + 2}`]: t.text, ...media(`Thread ${i + 2} `, t.files) })
    const key = JSON.stringify(row)
    const same = rows.get(key)
    if (same) same.Channel += `, ${on}`
    else rows.set(key, { ...row, Channel: on })
  }
  const all = [...rows.values()]
  // Columns that no post fills are left out.
  const columns = [...new Set(all.flatMap((r) => Object.keys(r)))].filter(
    (k) => k === 'Text' || all.some((r) => r[k]),
  )
  return all.map((r) => Object.fromEntries(columns.map((k) => [k, r[k] ?? ''])))
}

/** Posts from another scheduler as cells, to paste. */
export const waitingCells = (posts: WaitingThere[], tz: string) =>
  unparse(asRows(posts, tz), { delimiter: '\t' })

/** Posts of yours as rows: a channel with words or files of its own has a row for itself. */
export function planRows(
  posts: Post[],
  chans: Pick<Channel, 'id' | 'name' | 'account'>[],
  tz: string,
) {
  const called = (id: string) => {
    const c = chans.find((x) => x.id === id)
    const alone = chans.filter((x) => x.name === c?.name).length < 2
    return (alone ? c?.name : c?.account?.handle) ?? c?.name ?? ''
  }
  return asRows(
    posts.flatMap((p) =>
      (p.channels.length ? p.channels : ['']).map((id) => {
        const on = (part: number) =>
          p.media
            .filter((m) => (m.part ?? 0) === part && !m.skip?.includes(id))
            .map((m) => ({ url: m.name, alt: m.alt }))
        return {
          text: p.overrides[id] || p.text,
          at: p.scheduledAt,
          on: called(id),
          files: on(0),
          labels: p.labels,
          firstComment: p.firstComment,
          thread: p.thread.map((text, i) => ({ text, files: on(i + 1) })),
        }
      }),
    ),
    tz,
  )
}

/** Saves rows as a CSV file, one that Excel opens with its accents right. */
export function saveSheet(name: string, rows: Record<string, unknown>[]) {
  // A post that starts with "=" stays text in a spreadsheet. (Papa Parse's own check, `true`,
  // misses one of several lines.)
  const csv = `\uFEFF${unparse(rows, { escapeFormulae: /^[=+\-@\t\r]/ })}`
  saveFile(name, new Blob([csv], { type: 'text/csv' }))
}

/** Puts a file made here in the downloads of this device. */
export function saveFile(name: string, file: Blob) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(file)
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
}
