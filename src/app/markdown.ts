// Words marked as in Markdown (**bold**, _italic_, [words](link), # heading) show so where the
// platform has formatting. Everywhere else they go out without the marks. Lines that start with "> "
// are a quote there and `words` are code; both stay as typed everywhere else.

/** Where words can be bold, italic or a link. */
export const FORMATS = [
  'telegram',
  'discord',
  'slack',
  'tumblr',
  'wordpress',
  'ghost',
  'blogger',
  'micropub',
  'devto',
  'listmonk',
  'buttondown',
  'matrix',
  'misskey',
  'x-article',
  'nostr-article',
  'bluesky-article',
]

export type Style = {
  is: 'bold' | 'italic' | 'link' | 'quote' | 'code' | 'pre'
  at: number
  length: number
  to?: string
}

/** Stand for the marks while the text is read: characters that no text has. */
const [B, B_, I, I_, L, L_, Q, Q_] = '\uFDD0\uFDD1\uFDD2\uFDD3\uFDD4\uFDD5\uFDD6\uFDD7'
/** Stands for a piece of code, in which nothing is a mark. */
const C = '\uFDD8'
const MARK = /[\uFDD0-\uFDD8]/g
/** Lines between ```, or words between `. Not the `90s and `80s, nor in a link's address. */
const CODE =
  /^```(?:[\w+-]*\n)?((?:(?!```)[^])+?)\n?```$|(?<![\w`]|https?:\/\/\S{0,300})`((?=\S)[^`\n]*[^\s`])`(?![\w`])/m
const CODES = new RegExp(CODE, 'gm')

/** Where a star may stand for a letter ("f**k") or a sum (2**3). Others may put no space around words. */
export const LETTER = String.raw`\p{sc=Latin}\p{sc=Cyrillic}\p{sc=Greek}\p{N}*`
const ASIAN = String.raw`\p{sc=Han}\p{sc=Hira}\p{sc=Kana}\p{sc=Hang}\p{sc=Thai}\u3001-\u303F\uFF01-\uFF1F`
/** Marks around words, not the stars of a link's address. */
const around = (mark: string, end = LETTER) =>
  new RegExp(
    String.raw`(?<![${LETTER}]|https?://\S{0,300})${mark}(?=[^\s*])([^*\n]*[^\s*])${mark}(?![${end}])`,
    'gu',
  )
const BOTH = around(String.raw`\*{3}`)
/** Also the start of a word: **N**ever. */
const BOLD = around(String.raw`\*{2}`, '*')
const STARS = around(String.raw`\*`)
/** With a space, a bracket or the like on both sides: not in a name (@_anna_), face (-_-) or link. */
const ITALIC = new RegExp(
  String.raw`(?<=^|[\s("'“‘«[*\uFDD0-\uFDD7${ASIAN}])(?<!https?://\S{0,300})_(?=[^\s_])([^_\n]*[^\s_])_(?=$|[\s.,!?;:…)"'”’»\]*\uFDD0-\uFDD7${ASIAN}])`,
  'gmu',
)
/** A # and a space; a hashtag has none. */
const HEADING = /^(\uFDD6?)(?:#{1,6} +)+(?=\S)([^\n\uFDD7]*)/gm
/** Lines that each start with ">" and a space. ">be me" and an arrow of dashes are none. */
const QUOTE = /^> +\S.*(?:\n>(?: .*)?(?=\n|$))*/gm
/** An address, also one with brackets in it, as Wikipedia has: .../Rye_(grain). */
const TO = String.raw`https?:\/\/(?:[^\s()]|\([^\s()]*\))+`
/** Also a picture, ![words](link): only articles show it as one. */
const LINK = new RegExp(String.raw`(?:(?<![^\s(])!)?\[([^[\]\n]+)\]\((${TO})\)`, 'g')
/** A link in two brackets: a button where a message can have one, else a link. */
const TWO = new RegExp(String.raw`\[(\[[^[\]\n]+\])\](?=\(${TO}\))`, 'g')
const BUTTON = new RegExp(String.raw`^\[\[([^[\]\n]{1,80})\]\]\((${TO})\)[^\S\n]*(?:\n|$)`, 'gm')
/** A link or button from the composer's buttons, its address or its words still missing. */
const NOWHERE = /\[([^[\]\n]*)\]+\(https?:\/\/\)/
const WORDLESS = new RegExp(String.raw`\[\]+\((${TO})\)`)
/** What is still to write of a link in the text, said for people. */
export function unfinishedLink(text: string) {
  const [link, words] = text.match(NOWHERE) ?? []
  if (link)
    return `${words ? `The link “${words}”` : 'A link'} has no address yet. Write it after https://, or take the link out.`
  const to = text.match(WORDLESS)?.[1]
  return to && `The link to ${address(to)} has no words yet. Write them in the [ ], or take it out.`
}
const address = (link: string) => link.replace(/^(https?:\/\/)?(www\.)?|\/$/g, '')

export const hasMarkdown = (text: string) =>
  [BOTH, BOLD, ITALIC, HEADING, LINK, TWO].some((x) => text.search(x) >= 0)

export const hasQuote = (text: string) => text.search(QUOTE) >= 0

/** The text with its marks replaced by the characters above, and where its links lead. */
function read(typed: string, quote = (lines: string) => lines) {
  const links: string[] = []
  const codes = typed.match(CODES) ?? []
  const text = typed.replace(CODES, C).replace(QUOTE, quote)
  if (!hasMarkdown(text)) return { text, links, codes }
  const read = text
    .replace(TWO, '$1')
    // Words that are the address itself are a link already.
    .replace(LINK, (_, words: string, to: string) => {
      if (address(words) === address(to)) return to
      links.push(to)
      return L + words + L_
    })
    .replace(BOTH, `${B}${I}$1${I_}${B_}`)
    .replace(BOLD, `${B}$1${B_}`)
    .replace(
      HEADING,
      (_, q: string, words: string) => q + B + words.replace(/[\uFDD0\uFDD1]/g, '') + B_,
    )
    .replace(ITALIC, `${I}$1${I_}`)
    // Only beside those: alone, a star or a dash may well be meant.
    .replace(STARS, `${I}$1${I_}`)
    .replace(/^( *)\* +(?=\S)/gm, '$1- ')
  return { text: read, links, codes }
}

/** Those of them without buttons: one stays a link in the text. */
export const NO_BUTTONS = [
  'slack',
  'matrix',
  'misskey',
  'tumblr',
  'micropub',
  'x-article',
  'nostr-article',
]

export type Button = { words: string; to: string }
/**
 * The buttons of a message on Telegram or Discord, each written on a line of its own as
 * [[words]](link), and the text without them. Not those of a message that has nothing else, nor
 * where it `can` have none: they stay in the text, as links.
 */
export function buttonsOf(text: string, can = true, alone = true) {
  const buttons: Button[] = []
  if (!can) return { text, buttons }
  const rest = text.replace(BUTTON, (line, words: string, to: string) => {
    // Discord shows five rows, and takes addresses of 512 characters.
    if (buttons.length === 5 || to.length > 500) return line
    buttons.push({ words: withoutMarkdown(words), to })
    return ''
  })
  return alone && !rest.trim() ? { text, buttons: [] } : { text: rest.trimEnd(), buttons }
}

/** The same words without the marks, a link's address after its words. */
export function withoutMarkdown(text: string) {
  const { text: marked, links, codes } = read(text)
  return marked.replace(MARK, (c) =>
    c === L_ ? ` ${links.shift()}` : c === C ? codes.shift()! : '',
  )
}

const STYLES: Record<string, Style['is']> = {
  [B]: 'bold',
  [I]: 'italic',
  [L]: 'link',
  [Q]: 'quote',
}
const ENDS: Record<string, Style['is']> = {
  [B_]: 'bold',
  [I_]: 'italic',
  [L_]: 'link',
  [Q_]: 'quote',
}

/** The words as they show, and which of them are bold, italic, a link, a quote or code. */
export function styled(text: string): { text: string; styles: Style[] } {
  const { text: marked, links, codes } = read(text, (q) => Q + q.replace(/^> */gm, '') + Q_)
  const styles: Style[] = []
  const open: Style[] = []
  let out = ''
  for (const c of marked) {
    if (c === C) {
      const [, lines, words] = codes.shift()!.match(CODE)!
      const length = (lines ?? words).length
      styles.push({ is: lines ? 'pre' : 'code', at: out.length, length })
      out += lines ?? words
    } else if (STYLES[c]) {
      const style: Style = {
        is: STYLES[c],
        at: out.length,
        length: 0,
        ...(c === L && { to: links[styles.filter((x) => x.is === 'link').length] }),
      }
      styles.push(style)
      open.push(style)
    } else if (ENDS[c]) {
      const is = ENDS[c]
      const style = open.splice(
        open.findLastIndex((x) => x.is === is),
        1,
      )[0]
      style.length = out.length - style.at
    } else out += c
  }
  // Marks that cross may leave one with nothing in it.
  return { text: out, styles: styles.filter((x) => x.length) }
}

/**
 * In the marks of Discord, and of Misskey, whose words in `italic` stand between others. `escape`
 * keeps every other mark as it was typed.
 */
export function remarked(
  text: string,
  escape = (text: string) => text,
  italic: [string, string] = ['*', '*'],
) {
  const { text: marked, links, codes } = read(text, (q) => q.replace(/^> */gm, Q))
  const as: Record<string, () => string> = {
    [Q]: () => '> ',
    [C]: () => codes.shift()!,
    [L]: () => '[',
    [L_]: () => `](${links.shift()})`,
    [I]: () => italic[0],
    [I_]: () => italic[1],
  }
  return escape(marked).replace(MARK, (c) => as[c]?.() ?? '**')
}

/** As HTML of the plainest kind, for a chat message. `more`: what else becomes HTML in the words. */
export function chatHtml(text: string, more = (html: string) => html) {
  const { text: marked, links, codes } = read(text, (q) => Q + q.replace(/^> */gm, '') + Q_)
  const as: Record<string, () => string> = {
    [B]: () => '<strong>',
    [B_]: () => '</strong>',
    [I]: () => '<em>',
    [I_]: () => '</em>',
    [L]: () => `<a href="${Bun.escapeHTML(links.shift()!)}">`,
    [L_]: () => '</a>',
    [Q]: () => '<blockquote>',
    [Q_]: () => '</blockquote>',
    [C]: () => {
      const [, lines, words] = codes.shift()!.match(CODE)!
      const code = `<code>${Bun.escapeHTML(lines ?? words)}</code>`
      return lines ? `<pre>${code}</pre>` : code
    },
  }
  return (
    more(Bun.escapeHTML(marked))
      .replaceAll('\n', '<br>')
      .replace(MARK, (c) => as[c]())
      // A quote and lines of code are blocks of their own, without line breaks around them.
      .replace(/(?:<br>)?(<(pre|blockquote)>.*?<\/\2>)(?:<br>)?/gs, '$1')
  )
}

/** Words of a text, one after the other, on one line each. */
export type Look = {
  at: number
  end: number
  bold?: boolean
  italic?: boolean
  code?: boolean
  to?: string
}

/** A list may be written with stars, which show as dashes. */
const shown = (text: string) => styled(text).text.replace(/^( *)\* +/gm, '$1- ')

/**
 * The text with marks around the words that look so, but for one that would not be read as a mark.
 * `keep`: each link stays, with its address after its words if need be, and words that are the
 * start of an address become all of it.
 */
export function marked(text: string, looks: Look[], keep = false) {
  let out = text
  // A link's address comes once, after all its words: what only some of them look like is left out.
  const whole: Look[] = []
  for (const x of looks) {
    const last = whole.at(-1)
    if (x.to && last?.to === x.to && !/\S|\n/.test(text.slice(last.end, x.at)))
      Object.assign(last, {
        end: x.end,
        bold: last.bold && x.bold,
        italic: last.italic && x.italic,
      })
    else whole.push({ ...x })
  }
  for (const { at, end, bold, italic, code, to } of whole.toReversed()) {
    const typed = text.slice(at, end)
    if (code) {
      const as = `${out.slice(0, at)}\`${typed}\`${out.slice(end)}`
      if (as.matchAll(CODES).some((x) => x.index === at && x[2] === typed)) out = as
      continue
    }
    if (!bold && !italic && !to) continue
    // A mark counts on its own line only, so only that one is read again.
    const line = [out.lastIndexOf('\n', at) + 1, (out + '\n').indexOf('\n', end)]
    const reads = (words: string) => shown(out.slice(line[0], at) + words + out.slice(end, line[1]))
    const words = keep && to && address(to) === address(typed) ? to : typed
    const link = to && !/^https?:/.test(words) ? `[${words}](${to})` : words
    const slanted = italic ? `_${link}_` : link
    const best =
      [bold ? `**${slanted}**` : slanted, link].find((x) => reads(x) === reads(words)) ?? words
    out =
      out.slice(0, at) +
      best +
      (keep && to && !best.includes(to) ? ` (${to})` : '') +
      out.slice(end)
  }
  return out
}
