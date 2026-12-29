// Words marked as in Markdown (**bold**, _italic_, [words](link), # heading) show so where the
// platform has formatting. Everywhere else they go out without the marks.

/** Where words can be bold, italic or a link. */
export const FORMATS = ['telegram', 'discord']

export type Style = { is: 'bold' | 'italic' | 'link'; at: number; length: number; to?: string }

/** Stand for the marks while the text is read: characters that no text has. */
const [B, B_, I, I_, L, L_] = '\uFDD0\uFDD1\uFDD2\uFDD3\uFDD4\uFDD5'
const MARK = /[\uFDD0-\uFDD5]/g

/** Marks around words, not the stars of "f**k", "2**3" or a link's address. */
const around = (mark: string) =>
  new RegExp(
    String.raw`(?<![\p{L}\p{N}*]|https?://\S*)${mark}(?=[^\s*])([^*\n]*[^\s*])${mark}(?![\p{L}\p{N}*])`,
    'gu',
  )
const BOLD = around(String.raw`\*\*`)
const STARS = around(String.raw`\*`)
/** With a space, a bracket or the like on both sides: not in a name (@_anna_) or a face (-_-). */
const ITALIC =
  /(?<=^|[\s("'“‘«[*\uFDD0-\uFDD5])_(?=[^\s_])([^_\n]*[^\s_])_(?=$|[\s.,!?;:…)"'”’»\]*\uFDD0-\uFDD5])/gmu
/** A # and a space; a hashtag has none. */
const HEADING = /^(?:#{1,6} +)+(?=\S)(.*)$/gm
const LINK = /\[([^[\]\n]+)\]\((https?:\/\/[^\s()]+)\)/g
/** A link in two brackets: a button where a message can have one, else a link. */
const TWO = /\[(\[[^[\]\n]+\])\](?=\(https?:\/\/[^\s()]+\))/g
const BUTTON = /^\[\[([^[\]\n]{1,80})\]\]\((https?:\/\/[^\s()]{1,500})\)[^\S\n]*(?:\n|$)/gm
/** A link or button from the composer's buttons, its address or its words still missing. */
const NOWHERE = /\[([^[\]\n]*)\]+\(https?:\/\/\)/
const WORDLESS = /\[\]+\((https?:\/\/[^\s()]+)\)/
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
  [BOLD, ITALIC, HEADING, LINK, TWO].some((x) => text.search(x) >= 0)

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
    // Discord shows five rows.
    if (buttons.length === 5) return line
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
