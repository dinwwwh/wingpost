// Words marked as in Markdown (**bold**, _italic_, [words](link), # heading) show so where the
// platform has formatting. Everywhere else they go out without the marks.

/** Where words can be bold, italic or a link. */
export const FORMATS = ['telegram', 'discord']

export type Style = { is: 'bold' | 'italic' | 'link'; at: number; length: number; to?: string }

/** Stand for the marks while the text is read: characters that no text has. */
const [B, B_, I, I_, L, L_] = '\uFDD0\uFDD1\uFDD2\uFDD3\uFDD4\uFDD5'
const MARK = /[\uFDD0-\uFDD5]/g

/** Where a star may stand for a letter ("f**k") or a sum (2**3). Others may put no space around words. */
const LETTER = String.raw`\p{sc=Latin}\p{sc=Cyrillic}\p{sc=Greek}\p{N}*`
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
  String.raw`(?<=^|[\s("'“‘«[*\uFDD0-\uFDD5${ASIAN}])(?<!https?://\S{0,300})_(?=[^\s_])([^_\n]*[^\s_])_(?=$|[\s.,!?;:…)"'”’»\]*\uFDD0-\uFDD5${ASIAN}])`,
  'gmu',
)
/** A # and a space; a hashtag has none. */
const HEADING = /^(?:#{1,6} +)+(?=\S)(.*)$/gm
/** An address, also one with brackets in it, as Wikipedia has: .../Rye_(grain). */
const TO = String.raw`https?:\/\/(?:[^\s()]|\([^\s()]*\))+`
const LINK = new RegExp(String.raw`\[([^[\]\n]+)\]\((${TO})\)`, 'g')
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

/** The text with its marks replaced by the characters above, and where its links lead. */
function read(text: string) {
  const links: string[] = []
  if (!hasMarkdown(text)) return { text, links }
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
    .replace(HEADING, (_, words: string) => B + words.replace(/[\uFDD0\uFDD1]/g, '') + B_)
    .replace(ITALIC, `${I}$1${I_}`)
    // Only beside those: alone, a star or a dash may well be meant.
    .replace(STARS, `${I}$1${I_}`)
    .replace(/^( *)\* +(?=\S)/gm, '$1- ')
  return { text: read, links }
}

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
  const { text: marked, links } = read(text)
  let n = 0
  return marked.replace(MARK, (c) => (c === L_ ? ` ${links[n++]}` : ''))
}

/** The words as they show, and which of them are bold, italic or a link. */
export function styled(text: string): { text: string; styles: Style[] } {
  const { text: marked, links } = read(text)
  const styles: Style[] = []
  const open: Style[] = []
  let out = ''
  for (const c of marked) {
    if (c === B || c === I || c === L) {
      const style: Style = {
        is: c === B ? 'bold' : c === I ? 'italic' : 'link',
        at: out.length,
        length: 0,
        ...(c === L && { to: links[styles.filter((x) => x.is === 'link').length] }),
      }
      styles.push(style)
      open.push(style)
    } else if (c === B_ || c === I_ || c === L_) {
      const is = c === B_ ? 'bold' : c === I_ ? 'italic' : 'link'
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

/** As Discord reads it: `escape` keeps every other mark as it was typed. */
export function forDiscord(text: string, escape: (text: string) => string) {
  const { text: marked, links } = read(text)
  let n = 0
  return escape(marked).replace(MARK, (c) =>
    c === L ? '[' : c === L_ ? `](${links[n++]})` : c === I || c === I_ ? '*' : '**',
  )
}

/** Words of a text, one after the other, on one line each. */
export type Look = { at: number; end: number; bold?: boolean; italic?: boolean; to?: string }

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
  for (const { at, end, bold, italic, to } of whole.toReversed()) {
    if (!bold && !italic && !to) continue
    // A mark counts on its own line only, so only that one is read again.
    const line = [out.lastIndexOf('\n', at) + 1, (out + '\n').indexOf('\n', end)]
    const reads = (words: string) => shown(out.slice(line[0], at) + words + out.slice(end, line[1]))
    const typed = text.slice(at, end)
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
