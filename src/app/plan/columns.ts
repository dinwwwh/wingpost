// What the columns of a plan are called, and what stands in their cells.
import { inEnglish, IS_NONE, IS_OFF, IS_OUT, IS_READY, IS_YES } from './words'

export const TEXT =
  /^(card description|task content|long text)$|^((post|social|final|ad|main|primary|full|approved) )?(post|text|content|caption|message|copy|tweet|body)s?( text| content| draft| copy)?( ?(\/|&|and) ?(text|caption|copy|hash ?tags))?$/i

/** What a team says among itself, which must not become the words of a post. */
const AMONG_US =
  /\b(notes?|comments?|remarks?|feedback|goals?|objectives?|kpis?|audience|persona|authors?|owner|manager|person|responsible|assign\w*|designer|writer|creator|reviewer|type|format|priority|budget|brief|metadata|measurements?|references?|weekday|frequency|count|clicks?|reach|impressions?|engagements?|followers?|call to action|cta|location|sub ?items?|sub ?tasks?|log|last updated)\b|%/i

/** But "Caption notes" has the words. */
export const isOurs = (name: string) =>
  AMONG_US.test(name) && !/\b(caption|copy|text)\b/i.test(name)

/** What a post is about, where a plan has no words for it yet. */
export const TOPIC = /\b(subject|title|topic|idea|headline|summary|theme)s?\b/i

/** One that is, where no other says so. */
export const ALSO_TEXT = /^(post )?description$/i

export const isText = (name: string) => TEXT.test(name) || ALSO_TEXT.test(name)

export const WHERE =
  /^((social (media )?|selected )?(channel|platform|network|account|profile)|social( media)?|post(ing)? to|where)s?$/i

// As the files that Agorapulse, Airtable, Buffer, GoHighLevel, Hootsuite, HubSpot, Metricool and Publer take
// or make name them.
export const FILES =
  /^(link to )?(image|photo|picture|gif|video|media|file|attachment|visual|creative|asset|artwork)s?\b(?!.*(thumb|cover|preview|type|description|idea|brief|concept|suggestion|direction|script|owner|status|format|length|duration|size|ratio|credit|prompt|alt|notes?|text|date))/i

/** What its picture or video is to show, for whoever makes it: "Visual idea", "Image prompt", "Script". */
export const IDEA =
  /^(suggested |ai )?(image|photo|picture|gif|video|media|visual|creative|graphic|design|reel)s? (type |style )?(descriptions?|ideas?|brief|prompts?|concepts?|suggestions?|directions?|notes?|text|script)$|^(suggested|recommended|proposed) (image|photo|picture|gif|video|media|visual|graphic)s?$|^((trending |suggested )?(audio|sound)|concept|script|storyboard|shot ?list|b-?roll|voice ?over|(on[- ]?screen|overlay) text|text (overlay|on (image|screen|video)))s?$/i

/** What the team says of it, for the note of its post. "Substack Notes" is a network. */
export const NOTES = /^((internal|team|post|extra) )?(notes?|remarks?)$/i

export const FILE = /\.(jpe?g|png|gif|webp|mp4|mov|webm)$/i

export const ALT = /^alt\b/i

export const LINK =
  /^((post|cta|destination|landing page|article|blog|external) )?(link|url)s?$|^(website|landing page)s?$/i

/** What people write in a cell that stays empty. */
export const NOTHING = new RegExp(`^(?:n/?a|none|null|false|0|[-–—]+|${IS_NONE})$`, 'i')

export const COMMENT = /^(first|follow up) comment/i

export const HASHTAGS = /^((post|suggested|target) )?hash ?tags?( to use)?$/i

export const PLACE = /^time ?zone$/i

/** A column with the time of day alone. */
export const CLOCK =
  /^((best|post(ing)?|publish(ing)?|schedul(ed?|ing)|go(ing)?[- ]live|live|local) )*(time|hour)( (of|to) (post(ing)?|publish(ing)?|day))?( ?\(.*\))?$/i

/** One that says by its name when a post goes out. */
export const THE_DAY =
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

export const isReady = (c: string) => (READY.test(c) && !DOUBT.test(c)) || READY_THERE.test(c)

/** The column with the id of each row, when it comes from Notion or Airtable. */
export const ROW = 'Its row there'

/** Where the link of a post goes once it is out. */
export const LINK_TO_IT = /^((live|post|published) )?(link|url)$/i

/** A box that is ticked, by the sheet or by hand. */
export const TICK = new RegExp(`^(?:true|yes|y|x|1|[✓✔✅☑●•]\\uFE0F?|${IS_YES})$`, 'iu')

/** A column of them: "Posted". */
export const TICKED = /^(already )?(posted|published|sent)\??$/i

/** A column that says something else of a post than its words, day or place. */
export const hasRole = (name: string) =>
  [FILES, LINK, ALT, COMMENT, HASHTAGS, STATUS, TICKED].some((x) => x.test(name))

/** A column whose cells each belong to a post. Its `name` is as `named` gives it. */
export const isOfPosts = (name: string) =>
  [TEXT, ALSO_TEXT, WHERE, THE_DAY, CLOCK, LABELS, IDEA].some((x) => x.test(name)) || hasRole(name)

/** "Thread 2" is the second post of a thread; "Thread 2 image" and "Thread 2 alt text" belong to it. */
export const THREAD = /^thread (\d+)\b ?(.*)$/i

/** The line under the heads of a table in Markdown: "| --- | :---: |". */
export const UNDER_HEADS =
  /^(?:[^\S\n]*\|)?(?:[^\S\n]*:?-+:?[^\S\n]*\|)+(?:[^\S\n]*:?-+:?)?[^\S\n]*$/m

/** A column's name in plain words, in English: "imageUrls", "image_url" and "Image URL(s)" are alike. */
export const named = (name: string) => {
  // Words of a post.
  if (name.length > 200) return name
  const words = name
    .replace(/\p{Extended_Pictographic}|\uFE0F/gu, '')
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
export const STRUCK = /^~~((?:(?!~~)[^])+)~~$/

export const isStruck = (cell: string) => STRUCK.test(cell)

/** In place of a picture that a sheet or document shows, and nobody can reach by a link. */
export const IN_SHEET = '[photo]'

/** One that comes along, by its mark in `photoIn`, and what it shows: "[photo 1abc: A loaf of rye]". */
export const PHOTO = /\[photo ([\da-z-]+)(?:: ([^[\]\n]+))?\]/g

/** In place of its link. */
export const PHOTO_LINK = 'photo:'

/** Of a column for files: there is none, and there should be none. */
export const NO_FILE =
  /^(no(t needed|ne)?|no (image|photo|picture|visual|video|media|file)s?|text( |-)?only|only text)$/i

/** "www.bakery.com/menu.jpg" as the link it is, in a column for links. */
export const asLinks = (cell: string) =>
  cell.replace(
    /(^|[\s,;|(])(?=(?:www\.)?[a-z\d-]+(?:\.[a-z\d-]+)*\.[a-z]{2,}\/\S|www\.)/gi,
    '$1https://',
  )

export const isLink = (c: string) => /^https?:\/\/\S+$/i.test(c) && URL.canParse(c)

/** Whether a cell says that its post is out, or never will be. */
export const isOver = (name: string, c: string) =>
  (STATUS.test(name) && (OUT.test(c) || NEVER.test(c))) || (TICKED.test(name) && TICK.test(c))

/** The cells of a row, without what says nothing and what is struck through. */
export const saidIn = (row: string[]) =>
  row.map((c) => (NOTHING.test(c.trim()) || STRUCK.test(c.trim()) ? '' : c))
