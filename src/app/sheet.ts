import { parse, unparse } from 'papaparse'

import type { Tab } from './excel'
import { plainName } from './from-channel'
import { labelsIn } from './labels'
import { leftIn } from './leftover'
import { saidPosts } from './said-posts'
import { dayAlone, isDayName, monthIn, plainDay, saidTime } from './said-time'
import { inEnglish, IS_ALL, IS_NONE, IS_OFF, IS_OUT, IS_READY, IS_YES } from './sheet-words'
import { addDays, fromZoned, isDate, zoned, zoneName } from './time'
import { fromWall } from './wall-calendar'

export type SheetPost = {
  text: string
  scheduledAt: Date | null
  /** What its cell in a Channel column says, or null without such a column. */
  where: string | null
  /** That is the names of the columns ticked for it, whatever they are: "Instagram", "Evergreen". */
  ticks?: true
  /** Links of its pictures and videos, and the post of its thread each is on. */
  files: { url: string; alt: string | null; part: number }[]
  /** The later posts of its thread. */
  thread: string[]
  firstComment: string | null
  labels: string[]
  /** Its Status says it is published, or never will be. */
  over: boolean
  /** Whether its Status says that it may go out. Null without one. */
  approved: boolean | null
  /** It is to be a story, where a story can be posted. */
  story?: true
  /** What it has for a picture or video, when that is no link: "IMG_2024.jpg". */
  noFile?: string
  /** What still stands in it that was to be replaced: "[link]", or "TBD" for its hashtags. */
  left?: string
  /** Its id, in a plan kept in Notion or Airtable. */
  row: string | null
  /** What it has for a time that nobody can tell: "TBD". */
  unread?: string
  /** Its time as the sheet has it: a day without a year stays as it is when the years go by. */
  at: string
}

export const TEXT =
  /^(card description|task content)$|^((post|social|final|ad|main|full|approved) )?(post|text|content|caption|message|copy|tweet|body)s?( text| content| draft| copy)?( ?(\/|&|and) ?(text|caption|copy|hash ?tags))?$/i
/** What a team says among itself, which must not become the words of a post. */
const AMONG_US =
  /\b(notes?|comments?|remarks?|feedback|goals?|objectives?|kpis?|audience|persona|authors?|owner|manager|person|responsible|assign\w*|designer|writer|creator|reviewer|type|format|priority|budget|brief|metadata|measurements?|references?|weekday|frequency|count|clicks?|reach|impressions?|engagements?|followers?|call to action|cta|location)\b|%/i
/** But "Caption notes" has the words. */
export const isOurs = (name: string) =>
  AMONG_US.test(name) && !/\b(caption|copy|text)\b/i.test(name)
/** What a post is about, where a plan has no words for it yet. */
const TOPIC = /\b(subject|title|topic|idea|headline|summary|theme)s?\b/i
/** One that is, where no other says so. */
const ALSO_TEXT = /^(post )?description$/i
export const isText = (name: string) => TEXT.test(name) || ALSO_TEXT.test(name)
export const WHERE =
  /^((social (media )?|selected )?(channel|platform|network|account|profile)|social( media)?|post(ing)? to|where)s?$/i
// As the files that Agorapulse, Airtable, Buffer, GoHighLevel, Hootsuite, HubSpot, Metricool and Publer take
// or make name them.
export const FILES =
  /^(link to )?(image|photo|picture|gif|video|media|file|attachment|visual|creative|asset|artwork)s?\b(?!.*(thumb|cover|preview|type|description|idea|brief|owner|status|format|length|duration|size|ratio|credit|prompt|alt|notes?|text|date))/i
export const FILE = /\.(jpe?g|png|gif|webp|mp4|mov|webm)$/i
export const ALT = /^alt\b/i
export const LINK =
  /^((post|cta|destination|landing page|article|blog|external) )?(link|url)s?$|^(website|landing page)s?$/i
/** What people write in a cell that stays empty. */
const NOTHING = new RegExp(`^(?:n/?a|none|null|false|0|[-–—]+|${IS_NONE})$`, 'i')
const COMMENT = /^(first|follow up) comment/i
const HASHTAGS = /^((post|suggested|target) )?hash ?tags?( to use)?$/i
const PLACE = /^time ?zone$/i
/** A column with the time of day alone. */
const CLOCK =
  /^((best|post(ing)?|publish(ing)?|schedul(ed?|ing)|go(ing)?[- ]live|live|local) )*(time|hour)( (of|to) (post(ing)?|publish(ing)?|day))?( ?\(.*\))?$/i
/** One that says by its name when a post goes out. */
const THE_DAY =
  /^((post(ing)?|publish(ing)?|publication|schedul(ed?|ing)|go(ing)?[- ]live|live|launch|release) )*(date|when)( of (post(ing)?|publishing|publication|release))?( ?(&|and|\/) ?time)?( ?\(.*\))?$/i
export const LABELS =
  /^((post |campaign )?(label|tag|categor(y|ie))|(content )?(pillar|theme)|campaign)s?$/i
export const STATUS = /^((post|publishing) )?(status|state|stage)$/i
/** What a Status says of one that is out. */
export const OUT = new RegExp(
  `^\\P{L}*(?:(?:already )?(?:posted|published|sent(?! (?:for|to|back))|live)|${IS_OUT})(?![\\p{L}\\d_])`,
  'iu',
)
export const NEVER = new RegExp(`^\\P{L}*(?:cancell?ed|rejected|${IS_OFF})(?![\\p{L}\\d_])`, 'iu')
/** What a Status says of one that may go out. */
const READY = /^\P{L}*(approved|ready|scheduled?|final|ok(ay)?|good to go|go)\b/iu
/** What makes that a no for now: "Ready for review", "Approved?", "OK, but change the photo". */
const DOUBT =
  /\?|\bready for (?!post|publish|schedul|launch|release|upload)|\b(review|approval|edit\w*|feedback|chang\w*|pending|wait\w*|not|but|except|unless|until|after|once|draft|design|check|tentative\w*|needs?|hold)\b|n['’]t\b/i
/** In another language with no word more: "Listo para revisar" is none. */
const READY_THERE = new RegExp(`^\\P{L}*(?:${IS_READY})[^\\p{L}?]*$`, 'iu')
const isReady = (c: string) => (READY.test(c) && !DOUBT.test(c)) || READY_THERE.test(c)
/** The column with the id of each row, when it comes from Notion or Airtable. */
export const ROW = 'Its row there'
/** Where the link of a post goes once it is out. */
export const LINK_TO_IT = /^((live|post|published) )?(link|url)$/i
/** A box that is ticked, by the sheet or by hand. */
const TICK = new RegExp(`^(?:true|yes|y|x|1|[✓✔✅☑●•]\\uFE0F?|${IS_YES})$`, 'iu')
/** A column of them: "Posted". */
export const TICKED = /^(already )?(posted|published|sent)\??$/i
/** A column that says something else of a post than its words, day or place. */
export const hasRole = (name: string) =>
  [FILES, LINK, ALT, COMMENT, HASHTAGS, STATUS, TICKED].some((x) => x.test(name))
/** A column whose cells each belong to a post. Its `name` is as `named` gives it. */
export const isOfPosts = (name: string) =>
  [TEXT, ALSO_TEXT, WHERE, THE_DAY, CLOCK, LABELS].some((x) => x.test(name)) || hasRole(name)
/** "Thread 2" is the second post of a thread; "Thread 2 image" and "Thread 2 alt text" belong to it. */
const THREAD = /^thread (\d+)\b ?(.*)$/i
/** The line under the heads of a table in Markdown: "| --- | :---: |". */
const UNDER_HEADS = /^[^\S\n]*\|?(?:[^\S\n]*:?-+:?[^\S\n]*\|)+(?:[^\S\n]*:?-+:?)?[^\S\n]*$/m
/** A column's name in plain words, in English: "imageUrls", "image_url" and "Image URL(s)" are alike. */
export const named = (name: string) => {
  // Words of a post.
  if (name.length > 200) return name
  const words = name
    .replace(/\s*\(.*\)$/, '')
    .replace(/([a-z])(?=[A-Z])/g, '$1 ')
    .replaceAll('_', ' ')
    .trim()
  return inEnglish(words) ?? words
}
/**
 * A cell may be as `high` as some rows, as a date beside all posts of a day. Such a one counts for each
 * of these `rows`. In a calendar laid out like one on a wall it is only a large cell, and stays one.
 */
export function filledDown(rows: string[][], high: (x: number, y: number) => number) {
  const heads: string[] = []
  const all = rows.map((r) => [...r])
  for (const [y, row] of rows.entries()) {
    const where = heads.findIndex((h) => WHERE.test(h))
    for (const [x, cell] of row.entries()) {
      const name = named(cell)
      if (isOfPosts(name)) heads[x] = name
      else if (cell.trim() && heads[x])
        for (let n = y + 1; n < Math.min(y + high(x, y), rows.length); n++)
          // The same words once more are a post only where the row names another channel.
          if (!isText(heads[x]) || rows[n][where]?.trim()) all[n][x] = cell
    }
  }
  return all
}
/** A cell with all its words struck through: no more for this post, or for none where it is its text. */
const STRUCK = /^~~((?:(?!~~)[^])+)~~$/
export const isStruck = (cell: string) => STRUCK.test(cell)
/** In place of a picture that a sheet or document shows, and nobody can reach by a link. */
export const IN_SHEET = '[photo]'
/** One that comes along, by its mark in `photoIn`. */
const PHOTO = /\[photo ([\da-z]+)\]/g
/** In place of its link. */
export const PHOTO_LINK = 'photo:'
/** Of a column for files: there is none, and there should be none. */
const NO_FILE =
  /^(no(t needed|ne)?|no (image|photo|picture|visual|video|media|file)s?|text( |-)?only|only text)$/i
/** "www.bakery.com/menu.jpg" as the link it is, in a column for links. */
const asLinks = (cell: string) =>
  cell.replace(
    /(^|[\s,;|(])(?=(?:www\.)?[a-z\d-]+(?:\.[a-z\d-]+)*\.[a-z]{2,}\/\S|www\.)/gi,
    '$1https://',
  )
export const isLink = (c: string) => /^https?:\/\/\S+$/i.test(c) && URL.canParse(c)
/** 2027-01-05, 5/1/2027, 5.1.27, or 1/5 with no year. */
const DATE =
  /^(?:(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})|(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d\d)|(\d{1,2})\/(\d{1,2}))(?![-/.\d])/
const TIME = /^(\d{1,2})(?::(\d{2}))?(?::\d{2}(?:\.\d+)?)?\s*([ap])?\.?(?:m\.?)?$/i
/** What a program writes behind a time, as in 2027-01-05T09:00:00Z: "UTC", "GMT+2" or "-05:00". */
const ZONE = /(?<!\s)\s*\(?(Z|UTC|GMT|(?=[+-]))([+-]\d\d?)?(?::?(\d\d))?\)?$/i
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
const AREA = /(?<!\s)\s*\(?(?<![A-Z])([ECMP][SD]?T|CES?T|BST|IST|AE[SD]T)\)?$/i
/** Without such a time, "9:00-10:00" is from one to the other. */
const BY_PROGRAM = /^\d{4}-\d\d-\d\d(?:T| \d\d:\d\d:\d\d)/

/**
 * A cell that is a date, a time or both, and nothing else. `zone`: minutes ahead of UTC, or `area`: where
 * that time is, if it says so. `clock`: in a column for times.
 */
export function whenIn(cell: string, clock = false) {
  // Of the days Notion writes as "January 5, 2027 → January 7, 2027", the first.
  const first = cell.replace(/→.*/, '').trim()
  const c = plainDay(first)
  const d = DATE.exec(c)
  const rest = c.slice(d?.[0].length ?? 0).replace(/^[T,\s]+/, '')
  if (!rest && !d) return null
  const own = timeIn(rest, BY_PROGRAM.test(c))
  const said = rest && !own && (d || clock) ? saidTime(rest, clock) : null
  const time = said ? timeIn(said, false) : own
  if (rest && !time) return null
  if (!d) return time?.t ? time : null
  const [, year, month, day, a = d[7], b = d[8], y = '0000'] = d
  return {
    ...time,
    d: { year: +(year ?? (y.length === 2 ? `20${y}` : y)), month, day, a, b },
  }
}
type When = {
  t?: RegExpExecArray
  zone?: number
  area?: string
  d?: { year: number; month: string; day: string; a: string; b: string }
}

function timeIn(words: string, byProgram: boolean): When | null {
  let rest = words
  const area = AREA.exec(rest)?.[1]
  if (area) rest = rest.replace(AREA, '')
  const z = ZONE.exec(rest)
  const has = z && (z[1] || byProgram)
  if (has) rest = rest.slice(0, z.index)
  const zone = has ? +(z[2] ?? 0) * 60 + +`${z[2]?.[0] ?? '+'}${z[3] ?? 0}` : undefined
  // A day with its zone alone.
  if (!rest) return { zone, area }
  const t = TIME.exec(rest)
  // An id such as "65a".
  if (!t || +t[1] > 24) return null
  // A lone number is not a time ("9"); "9 AM" and "9:00" are.
  return t[2] || t[3] ? { t, zone, area } : null
}

/** Whether a cell says that its post is out, or never will be. */
export const isOver = (name: string, c: string) =>
  (STATUS.test(name) && (OUT.test(c) || NEVER.test(c))) || (TICKED.test(name) && TICK.test(c))

/** Whether this browser writes the day of a date first. */
export function usualDayFirst() {
  const order = new Intl.DateTimeFormat().formatToParts(new Date()).map((p) => p.type)
  return order.indexOf('day') < order.indexOf('month')
}

/** Whether 01/02/2027 is a day first: as the other dates here show, else as `usual`. */
function dayFirst(cells: string[], usual: boolean) {
  // With dots it always is.
  if (cells.some((c) => /^\s*\d+\.\d+\.\d/.test(c))) return true
  const dates = cells.map((c) => whenIn(c)?.d).filter((d) => d?.a)
  if (dates.some((d) => +d!.a > 12)) return true
  if (dates.some((d) => +d!.b > 12)) return false
  return usual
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
  'insta': 'instagram',
  'tweet': 'x',
  'you tube': 'youtube',
  'youtube video': 'youtube',
  'tik tok': 'tiktok',
  'face book': 'facebook',
  'linked in': 'linkedin',
  'linked-in': 'linkedin',
  'pin': 'pinterest',
  'bsky': 'bluesky',
  'blue sky': 'bluesky',
  'tg': 'telegram',
  'gmb': 'google business',
  'gbp': 'google business',
  'google my business': 'google business',
  'google business profile': 'google business',
  'fanpage': 'facebook',
  'fanpage facebook': 'facebook',
  'trang facebook': 'facebook',
  'página de facebook': 'facebook',
  'page facebook': 'facebook',
  'pagina facebook': 'facebook',
  'facebook-seite': 'facebook',
}
const NETWORK =
  /^(x|facebook|instagram|threads|linkedin|youtube|peertube|bluesky|mastodon|misskey|pixelfed|tumblr|telegram|discord|slack|matrix|line|zalo|viber|wordpress|ghost|blogger|micropub|dev\.?to|nostr|listmonk|buttondown|tiktok|pinterest|substack|reddit|snapchat|google ?business)$/
/** What goes there, or which part of it: "Instagram Reel", "LinkedIn company page", "Facebook (personal)". */
const KIND =
  /(^| )((company|business|fan|brand) )?(company|only|page|profile|account|channel|feed|posts?|reels?|stor(y|ies)|shorts?|carousels?|personal|social|caption|copy|text)$/
/** Every channel there is, or those picked. */
const ALL = new RegExp(
  `^(?:all|both|any|everywhere|social( media)?|socials|(all|every|any) (the )?(social )?(platform|channel|network|account|social|media)s?|${IS_ALL})$`,
  'i',
)
const STORY = /(^| )stor(y|ies)$/i
const FORMAT = /^((post|content|media|visual|creative) )?(format|type)s?$/i
/** Without the signs people put before a name: "📸 Instagram". */
const noSigns = (words: string) => words.replace(/\p{Extended_Pictographic}|\uFE0F/gu, '')
const plain = (name?: string | null) =>
  plainName(
    noSigns(name ?? '')
      .trim()
      .replace(/^@/, ''),
  )
/** What a cell names: "X, LinkedIn", "Twitter/X", "IG FB", "Facebook và Instagram". */
const wordsIn = (cell: string) =>
  noSigns(cell)
    .split(/[,;/&+|()\n•·→]| (?:and|và|und|et|y|e|en|dan|ve|и|[-–—]) /i)
    .map((w) => w.trim())
    .flatMap((w) => (!isNetwork(w) && w.split(' ').every(isNetwork) ? w.split(' ') : [w]))
/** "Instagram Story, Facebook Story", or "Story" */
const isStory = (cell: string) => {
  const words = wordsIn(cell).filter(Boolean)
  return words.length > 0 && words.every((w) => STORY.test(plain(w)))
}
function network(word: string) {
  const name = plain(word)
  const bare = name.replace(KIND, '')
  return SHORT[name] ?? SHORT[bare] ?? (NETWORK.test(bare) ? bare : name)
}
export const isNetwork = (word: string) => NETWORK.test(network(word))

/** The network that a tab is for, as its name says: "Instagram", "Facebook posts". */
export function tabOn(name: string) {
  const on = name.trim().replace(/ (posts?|content|calendar|plan|schedule)$/i, '')
  return on && wordsIn(on).every((w) => !w || isNetwork(w)) ? on : null
}

/**
 * The channels a cell names, by platform, account or group ("X, LinkedIn"), and networks not here.
 * `lost`: it names a place that is none of these ("Our blog").
 */
export function namedIn(
  cell: string,
  chans: {
    id: string
    name: string
    look: string
    account: { name?: string | null; handle?: string | null } | null
  }[],
  groups: { name: string; channels: string[] }[],
  ticks = false,
) {
  const platform = (c: (typeof chans)[number]) => [c.name, c.look.replace('-fb', '')]
  // A group may be called "Friends and family".
  const whole = new Set(
    [
      ...groups.map((g) => g.name),
      ...chans.flatMap((c) => [...platform(c), c.account?.name, c.account?.handle]),
    ].map(plain),
  )
  const isWhole = (w: string) => whole.has(plain(w))
  // "Facebook: Our bakery" is that one alone, of more than one there.
  const exactly = (w: string) =>
    chans.filter((c) =>
      [c.account?.name, c.account?.handle].map(plain).some((name) => {
        const said = plain(w).replace(name.endsWith(')') ? '' : /\)$/, '')
        const on = name && said.endsWith(name) ? said.slice(0, -name.length) : ''
        return platform(c)
          .map(plain)
          .includes(network(on.replace(/[\s:@(–—-]+$/, '')))
      }),
    )
  const exact = new Set<string>()
  const words = (isWhole(cell) ? [cell] : cell.split(/[,;\n]/)).flatMap((w) => {
    if (isWhole(w)) return [w]
    const one = exactly(w)
    for (const c of one) exact.add(c.id)
    return one.length ? [] : wordsIn(w)
  })
  const said = words.map(network)
  const has = (...names: (string | null | undefined)[]) =>
    names.some((n) => !!n && said.includes(plain(n)))
  const ids = groups.filter((g) => has(g.name)).flatMap((g) => g.channels)
  const channels = chans
    .filter(
      (c) =>
        ids.includes(c.id) ||
        exact.has(c.id) ||
        has(...platform(c), c.account?.name, c.account?.handle),
    )
    .map((c) => c.id)
  const here = chans.flatMap(platform).map(plain)
  const missing = words.filter((w, i) => isNetwork(w) && !here.includes(said[i]))
  const lost =
    !ticks && !!cell.trim() && !ALL.test(plain(cell)) && !channels.length && !missing.length
  // Beside one that is here, also a name nobody knows: "Facebok, X".
  const isKnown = (w: string) =>
    isNetwork(w) || isWhole(w) || ALL.test(plain(w)) || KIND.test(plain(w))
  if (!lost && !ticks)
    missing.push(...words.filter((w) => w && !ALL.test(plain(cell)) && !isKnown(w)))
  return { channels, missing, lost }
}

/** Whether the post of a row is a story on these channels: a "Story" for others is a tale to tell. */
export const asStory = (
  row: { story?: true },
  chans: { id: string; story: unknown }[],
  on: string[],
) => !!row.story && on.length > 0 && on.every((id) => chans.find((c) => c.id === id)?.story)

/** With a column of words for each network ("Date, Facebook, Instagram"): a row for each of those words. */
function byNetwork(rows: string[][]) {
  const columns = (r: string[]) =>
    r.flatMap((c, i) => (c.trim() && wordsIn(c).every((w) => !w || isNetwork(w)) ? [i] : []))
  // One alone is enough when it says what it holds: "Instagram caption".
  const top = rows.slice(0, 10).findIndex((r) => {
    const [first, more] = columns(r)
    const words = first !== undefined && / (caption|copy|text)$/i.test(r[first].trim())
    return more !== undefined || (words && !r.some((c) => TEXT.test(named(c))))
  })
  if (top < 0) return rows
  const own = columns(rows[top])
  const under = rows.slice(top + 1)
  // Mostly ticks, or names again: this was no row of heads for words.
  const said = under.flatMap((r) => own.flatMap((i) => (r[i]?.trim() ? [r[i].trim()] : [])))
  const ticks = said.filter((c) => [TICK, NOTHING, /^no$/i].some((x) => x.test(c)) || isNetwork(c))
  if (ticks.length * 2 > said.length) return rows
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

/**
 * A plan for a month has only the number of the day in each row: the month is the name of its tab, in
 * the title above, or in a column of its own.
 */
function inMonth(rows: string[][], said: string[]) {
  // "February 2027" alone in a row, above its days.
  const titleIn = (r: string[]) => {
    const [cell, ...more] = r.flatMap((c) => c.trim() || [])
    return !more.length && cell && !/\S\s+\S+\s+\S/.test(cell) && !whenIn(cell) && monthIn(cell)
      ? cell
      : null
  }
  const heads = rows[0]?.map(named) ?? []
  const own = heads.findIndex((c) => /^month$/i.test(c))
  const months = said.map(monthIn)
  const at = heads.findIndex((c, i) => {
    const cells = rows.slice(1).flatMap((r) => (titleIn(r) ? [] : r[i]?.trim() || []))
    // "31?" is of another month in a wall calendar.
    const days = cells.filter((x) => dayAlone(x.replace('?', '')) || whenIn(x)?.d)
    return (
      (THE_DAY.test(c) || /^day$/i.test(c)) &&
      // A note may stand below them.
      days.length * 5 > cells.length * 4 &&
      cells.some(dayAlone)
    )
  })
  if (at < 0) return rows
  let month = months.find(Boolean)
  return rows.flatMap((r, n) => {
    const cell = n && (titleIn(r) ?? (own >= 0 && r[own]?.trim()))
    if (cell) month = monthIn(/^\d+$/.test(cell) ? `${cell}月` : cell)
    const day = n ? dayAlone(r[at] ?? '') : 0
    const date = `${month}-${day}`
    return month && day && isDate(date.replace(/^0000/, '2028').replace(/-(?=\d(?!\d))/g, '-0'))
      ? [r.with(at, date)]
      : n && titleIn(r)
        ? []
        : [r]
  })
}

/** With the names below each other, and a column for each post: the same as a row for each post. Else null. */
function turned(rows: string[][]) {
  const isName = (c = '') => isOfPosts(named(c))
  const side = [0, 1, 2].find((x) => {
    const names = rows.filter((r) => isName(r[x]))
    return (
      new Set(names.map((r) => named(r[x]))).size > 2 &&
      names.some((r) => isText(named(r[x]))) &&
      names.every((r) => r.filter(isName).length === 1)
    )
  })
  if (side === undefined) return null
  const label = (r: string[]) => r[side]?.trim() ?? ''
  const first = rows.findIndex((r) => isName(r[side]))
  // The next posts may stand below the first ones, with the names again.
  const starts = rows.flatMap((r, i) => (label(r) === label(rows[first]) ? [i] : []))
  const posts = starts.flatMap((from, n) => {
    const own = rows.slice(from, starts[n + 1]).filter(label)
    const above = rows[from - 1]
    // Their days may stand above, without a name.
    if (!own.some((r) => DAY.test(named(label(r)))) && above?.some((c) => whenIn(c)?.d))
      own.unshift(above.with(side, 'Date'))
    const width = Math.max(...own.map((r) => r.length))
    return Array.from({ length: width - side - 1 }, (_, i) =>
      Object.fromEntries(own.map((r) => [label(r), r[side + 1 + i] ?? ''])),
    )
  })
  const heads = [...new Set(posts.flatMap(Object.keys))]
  return [heads, ...posts.map((p) => heads.map((h) => p[h] ?? ''))]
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

const WEEK = /^((week|wk) ?\d+)?$/i
/** A row that only says which day the ones below it are on. */
const isDay = (r: string[]) =>
  r.some((c) => whenIn(c)?.d) &&
  r.every((c) => !c.trim() || isDayName(c.trim()) || (whenIn(c)?.d && !whenIn(c)?.t))

/** Heads that say when, and where or some more, as in a plan of ideas with no words yet. */
function isPlan(r: string[]) {
  const names = r.map(named)
  const isKnown = (c: string) => TOPIC.test(c) || isOurs(c) || hasRole(c)
  return (
    names.some((c) => DAY.test(c)) &&
    (names.some((c) => WHERE.test(c)) || names.filter(isKnown).length > 1) &&
    !r.some((c) => whenIn(c))
  )
}
/** Heads over the days of a month, "Date" above 1, 2, 3 and so on. */
const isMonth = ([heads, ...rows]: string[][]) =>
  heads.some(
    (c, i) => THE_DAY.test(named(c)) && rows.length > 2 && rows.every((r) => dayAlone(r[i] ?? '')),
  )
/** A column with the day a post goes out on, and one with another day. */
const DAY = /\b(date|day|publish|schedul|when)/i
const OTHER_DAY = /\b(due|deadline|created|edited|shoot|review)\b/i
/** When someone worked on a row, as Asana, ClickUp, Trello, Notion and Airtable tell: never its day. */
const WORKED_ON =
  /^(date (created|updated|done|closed)|(created|completed|modified|updated|edited)\b|last (activity|edited|modified|updated))/i

const two = (n: string | number) => String(n).padStart(2, '0')

/**
 * Posts in rows copied from a spreadsheet, or in a CSV file: one in each row, with the date and
 * time found in it. The text is the column named so, else the one with the most words. `unused`
 * names the columns whose words go nowhere. `usual`: whether 01/02/2027 is a day first, where nothing
 * else tells. `tab`: what the tab they are in is called.
 */
export function readSheet(
  raw: string,
  tz: string,
  usual = usualDayFirst(),
  tab = '',
): { posts: SheetPost[]; unused: string[] } {
  const cut = (delimiter: string) =>
    parse<string[]>(raw, { delimiter, skipEmptyLines: 'greedy' }).data.map((r) =>
      // The mark that keeps "=1" a text in a file (`saveSheet`) is no part of the words.
      // One that a second one closes is a quotation: '@bun' is.
      r.map((c) => c.normalize('NFC').replace(/^'(?=[=+\-@])(?!.+'(\W|$))/s, '')),
    )
  const textIn = (rows: string[][]) => {
    const names = rows[0]?.map(named) ?? []
    // Beside "Caption", "Content" says what it is about, and "Post" may only count them.
    const by = [/\b(caption|copy)/i, /text|message|tweet|body/i, TEXT, ALSO_TEXT]
    const all = by.flatMap((is, n) =>
      names.flatMap((c, i) => ((n === 3 || TEXT.test(c)) && is.test(c) ? [i] : [])),
    )
    return all.find((i) => rows.some((r, n) => n && r[i]?.trim())) ?? all[0] ?? -1
  }
  // Copied cells have tabs between them. Commas only count in what is clearly a CSV: elsewhere
  // they belong to the text, and each line is a post.
  // A table as an AI writes it has its own sign for a new line.
  const isTable = UNDER_HEADS.test(raw)
  let rows = isTable
    ? cut('|')
        .filter((r) => !UNDER_HEADS.test(r.join('|')))
        .map((r) => r.map((c) => c.trim().replace(/<br ?\/?>/gi, '\n')))
    : (!raw.includes('\t') && saidPosts(raw)) || cut(raw.includes('\t') ? '\t' : '')
  const wall = fromWall(rows)
  rows = wall?.rows ?? turned(rows) ?? rows
  // A title may stand above the heads.
  const top = rows
    .slice(0, 10)
    .findIndex(
      (r, i) =>
        r.filter((c) => c.trim()).length > 1 &&
        (textIn([r]) >= 0 || isPlan(r) || isMonth(rows.slice(i, i + 5))),
    )
  const above = [(top > 0 && rows[top - 1]) || [], wall?.above ?? rows.slice(0, Math.max(top, 0))]
  if (top > 0) rows = rows.slice(top)
  // Above each week some write the heads again, and "Week 2 | Sunday | Monday".
  const again = (r: string[]) => {
    const said = r.flatMap((c, i) => (c.trim() ? [c.trim() === rows[0][i]?.trim()] : []))
    const same = said.filter(Boolean).length
    return same * 2 > said.length && (same > 1 || rows[0].length === 1)
  }
  if (top >= 0)
    rows = rows.filter(
      (r, i) => !i || (!again(r) && !r.every((c) => WEEK.test(c.trim()) || isDayName(c.trim()))),
    )
  const hasWords = top >= 0 && (textIn(rows) >= 0 || rows[0].some((c) => WHERE.test(named(c))))
  rows = hasWords ? stacked(rows) : byNetwork(rows)
  rows = inMonth(rows, [tab, ...above.map((x) => x.flat().join(' '))])
  const clue = (c: string) => whenIn(c) && !/^\s*\d+\/\d+\s*$/.test(c) // "1/2" may count a thread
  if (!isTable && !raw.includes('\t') && textIn(rows) < 0 && !rows.some((r) => r.some(clue)))
    rows = cut('\t')

  // "Tags" are often hashtags: they say so themselves.
  rows[0]?.forEach((c, i) => {
    const said = rows
      .slice(1)
      .flatMap((r) => r[i]?.trim() || [])
      .filter((x) => !NOTHING.test(x) && !leftIn([x]))
    if (/^(post )?tags?$/i.test(named(c)) && said.length && said.every((x) => x.startsWith('#')))
      rows[0][i] = 'Hashtags'
  })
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
    top >= 0 ||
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

  // Beside the day it is due, work on it starts on the other.
  const hasDue = titles?.some((t) => /^due\b/i.test(t))
  const isWork = (i: number) => {
    const t = titles?.[i] ?? ''
    return WORKED_ON.test(t) || (!!hasDue && /^start (date|time)/i.test(t))
  }
  const clocks = (titles ?? []).flatMap((t, i) => (CLOCK.test(t) ? [i] : []))
  // "Time of day" says it less exactly than "Time" beside it.
  clocks.sort((a, b) => +/of day/i.test(titles![a]) - +/of day/i.test(titles![b]))
  const isClock = (i: number) => clocks.includes(i)
  const days = (titles ?? []).flatMap((name, i) =>
    DAY.test(name) &&
    !OTHER_DAY.test(name) &&
    !isWork(i) &&
    !hasRole(name) &&
    (rows.every((r) => !r[i]?.trim()) || rows.some((r) => whenIn(r[i] ?? '')))
      ? [i]
      : [],
  )
  const dated = (titles ?? []).flatMap((t, i) =>
    days.includes(i) ||
    (THE_DAY.test(t) && !isWork(i)) ||
    // Also "Due date", where no other has the day.
    (!days.length && !isWork(i) && !hasRole(t) && rows.some((r) => whenIn(r[i] ?? '')?.d))
      ? [i]
      : [],
  )
  const others = rows.map((r) =>
    r.map((c, i) =>
      i === col ||
      tags.includes(i) ||
      isWork(i) ||
      (days.length && OTHER_DAY.test(titles![i] ?? ''))
        ? ''
        : c,
    ),
  )
  // "Date (MM/DD/YYYY)"
  const order = /\((m|d)\w*\s*[-/.]\s*[md]/i.exec(names?.join(' ') ?? '')?.[1]
  // Only in English does the month come first.
  const abroad = !!names?.some(inEnglish)
  const day1 = order ? /d/i.test(order) : dayFirst(others.flat(), usual || abroad)
  const now = zoned(new Date(), tz).date
  // Cells that are one cell in the sheet, as a day over its posts, come filled in the first row only.
  const byDay =
    rows.some(isDay) && !rows.some((r, n) => r[col]?.trim() && others[n].some((c) => whenIn(c)?.d))
  let day: When['d']
  let dayCell = ''
  let noDay = false
  let on = ''
  const unused = (names ?? []).filter((name, i) => {
    const words = rows.map((r) => r[i]?.trim() ?? '').filter((c) => /\p{L}/u.test(c))
    const said = THREAD.exec(titles![i])?.[2] ?? titles![i]
    return (
      /\p{L}/u.test(said) &&
      words.length > 0 &&
      name !== ROW &&
      ![col, where, place, ...tags].includes(i) &&
      !hasRole(said) &&
      !((isClock(i) || days.includes(i)) && rows.some((r) => whenIn(r[i] ?? '', isClock(i)))) &&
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
      const r = row.map((c) => (NOTHING.test(c.trim()) || STRUCK.test(c.trim()) ? '' : c))
      const found = others[n].map((c, i) => whenIn(c, isClock(i)))
      const timed = (w: When | null) => !!w?.t
      const { t, zone, area } = clocks.map((i) => found[i]).find(timed) ?? found.find(timed) ?? {}
      const own = found.findIndex((w) => w?.d)
      // "TBD" for a time, or for its day.
      const isLost = (i: number) => !!r[i]?.trim() && !found[i] && !isDayName(r[i].trim())
      const badDay = own < 0 ? dated.find(isLost) : undefined
      if (own >= 0 || badDay !== undefined) {
        // The rows below a day that nobody can tell have none either.
        noDay = own < 0
        day = found[own]?.d
        dayCell = r[noDay ? badDay! : own].trim()
      }
      const inherits = !!t || byDay
      const badTime = clocks.slice(0, 1).find(isLost)
      const lost =
        badTime === undefined
          ? noDay && (inherits || badDay !== undefined)
            ? dayCell
            : undefined
          : r[badTime].trim()
      const d = inherits || own >= 0 ? day : undefined
      on = isDay(r) ? '' : r[where]?.trim() || (byDay ? on : '')
      let scheduledAt: Date | null = null
      let said = ''
      let unread = lost
      if (d && lost === undefined) {
        const md = d.day
          ? `-${two(d.month)}-${two(d.day)}`
          : day1
            ? `-${two(d.b)}-${two(d.a)}`
            : `-${two(d.a)}-${two(d.b)}`
        // Without a year it is this year's, or next year's when that passed over a month ago.
        const year = +now.slice(0, 4)
        // (In January, "12/28" is last week.)
        const near = [year - 1, year].find((y) => y + md >= addDays(now, -31)) ?? year + 1
        const date = `${d.year || near}${md}`
        // A day with no time: 9 in the morning.
        // "14:00 PM" is 14:00.
        const h = t ? (t[3] && +t[1] <= 12 ? (+t[1] % 12) + (/p/i.test(t[3]) ? 12 : 0) : +t[1]) : 9
        // Of a place nobody knows, a wrong time would be worse than none.
        const its = area ?? r[place]?.trim()
        const here = zone === undefined ? (its ? placeOf(its) : tz) : 'UTC'
        const time = `${two(h)}:${t?.[2] ?? '00'}`
        const at = here ? +fromZoned(date, time, here) - (zone ?? 0) * 60_000 : NaN
        if (isDate(date) && !Number.isNaN(at)) {
          scheduledAt = new Date(at)
          said = `${d.year || ''}${md} ${time} ${here} ${zone ?? ''}`
        } else unread = isDate(date) ? its : dayCell
      }
      const inText = Array.from((r[col] ?? '').matchAll(PHOTO), ([, mark]) => mark)
      let text = (gone?.[1] ?? r[col] ?? '').replace(PHOTO, '').replaceAll(IN_SHEET, '').trim()
      const cells = r.map((c, i) => {
        const [, n = 1, of] = THREAD.exec(titles?.[i] ?? '') ?? []
        return { c: c.trim(), i, part: Math.max(+n, 1) - 1, name: of ?? titles?.[i] ?? '' }
      })
      const thread: string[] = []
      for (const { c, part, name } of cells) if (part && !name && c) thread[part - 1] = c
      const files: SheetPost['files'] = inText.map((mark) => ({
        url: PHOTO_LINK + mark,
        part: 0,
        alt: null,
      }))
      for (const { c, i, part, name } of cells) {
        if (i === col || !(names ? FILES.test(name) || LINK.test(name) : isLink(c))) continue
        if (names && FILES.test(name))
          for (const [, mark] of c.matchAll(PHOTO))
            files.push({ url: PHOTO_LINK + mark, part, alt: null })
        // Airtable puts each link behind the file's name: "menu.jpg (https://...)".
        const links = (names ? asLinks(c) : c).replace(
          /\((https?:\S+?)\)(?=\s*(?:,|$))/gi,
          '\n$1\n',
        )
        for (const url of links.split(/\n|[\s,;|]+(?=https?:)/i).filter(isLink))
          if (names ? FILES.test(name) : FILE.test(new URL(url).pathname))
            files.push({ url, part, alt: null })
          else if (!text.includes(url)) text = `${text}\n\n${url}`.trim()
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
      // Each with its sign, also where the cell says "rye bread, oats": then #ryebread is one.
      const tagCell = cells.find((x) => HASHTAGS.test(x.name))?.c ?? ''
      const firstComment = cells.find((x) => COMMENT.test(x.name))?.c || null
      const left = leftIn([
        text,
        ...thread,
        firstComment,
        tagCell,
        ...cells.filter((x) => x.i !== col && LINK.test(x.name)).map((x) => x.c),
      ])
      const hashtags = (leftIn([tagCell]) ? '' : tagCell)
        .split(!tagCell.includes('#') && /[,;\n]/.test(tagCell) ? /[,;\n]+/ : /[\s,;]+/)
        .map((t) => t.replace(/\s/g, ''))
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
        .filter((x) => !tags.includes(x.i) && x.i !== col && TICK.test(x.c))
        .map((x) => names?.[x.i])
      return {
        text,
        scheduledAt,
        ...(unread && { unread }),
        ...(noFile && { noFile }),
        ...(left && { left }),
        where: where >= 0 ? on : ticked.join() || onTab,
        ...(where < 0 && ticked.length > 0 && { ticks: true as const }),
        files,
        thread: Array.from(thread, (t) => t ?? ''),
        firstComment,
        // ClickUp writes "[Spring, Food]".
        labels: labelsIn(tags.map((i) => r[i]?.replace(/^\[(.*)\]$/s, '$1')).join()),
        over: !!gone || cells.some(({ name, c }) => isOver(name, c)),
        ...((isStory(on) || cells.some((x) => FORMAT.test(x.name) && isStory(x.c))) && {
          story: true as const,
        }),
        // A row may end before that column.
        approved: states.length ? states.every((i) => isReady(r[i]?.trim() ?? '')) : null,
        row: r[page] || null,
        at: said,
      }
    })
    // A day alone, with no column named as the text, is a row that nobody filled in yet.
    .filter((p) => (p.text && (heads >= 0 || !whenIn(p.text)?.d)) || p.files.length)
  return { posts, unused }
}

/** A CSV file as the cells copied from a spreadsheet would paste. */
export const asCells = (csv: string) =>
  unparse(parse<string[]>(csv, { skipEmptyLines: 'greedy' }).data, { delimiter: '\t' })

/** The month a tab is named after, counted from the year 0. 0 for none. */
function monthOfTab(tab: string) {
  const [year, month] = monthIn(tab)?.split('-') ?? []
  return month ? +year * 12 + +month : 0
}
/** The tab with this name. Of a plan with one for each month, those of the months after it too. */
export function followedTabs(tabs: Tab[], name: string) {
  const from = monthOfTab(name)
  return tabs.filter((t) => t.name === name || (from && monthOfTab(t.name) > from))
}
/** Whether a tab is of a month before `today`, in this year where it names none. */
export function isPast(tab: string, today: string) {
  const month = monthOfTab(tab)
  const now = monthOfTab(today.slice(0, 7))
  return month > 0 && month < (month > 12 ? now : ((now - 1) % 12) + 1)
}

/** Which tabs of a spreadsheet have posts, and the one of this month, or with the most that say when or where they go. */
export function withPosts(tabs: Tab[], tz: string, usual?: boolean) {
  const read = tabs.map((tab) => ({ tab, ...readSheet(asCells(tab.csv), tz, usual, tab.name) }))
  const found = read.filter((t) => t.posts.length)
  const sure = found.map((t) => t.posts.filter((p) => p.scheduledAt || p.where).length)
  const [year, month] = zoned(new Date(), tz).date.split('-')
  const now = found.findIndex(
    (t, i) =>
      sure[i] && [`${year}-${+month}`, `0000-${+month}`].includes(monthIn(t.tab.name) ?? ''),
  )
  const most = sure.indexOf(Math.max(...sure))
  return { found: found.map((t) => t.tab), best: now < 0 ? most : now }
}
