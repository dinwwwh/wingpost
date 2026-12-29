// AI apps write Markdown (**bold**, # headings), which no platform reads: it would go out as typed.

/** Marks around words, not the stars of "f**k", "2**3" or a link's address. */
const around = (mark: string) =>
  new RegExp(
    String.raw`(?<![\p{L}\p{N}*]|https?://\S*)${mark}(?=[^\s*])([^*\n]*[^\s*])${mark}(?![\p{L}\p{N}*])`,
    'gu',
  )
const BOLD = around(String.raw`\*\*`)
const ITALIC = around(String.raw`\*`)
/** A # and a space; a hashtag has none. */
const HEADING = /^(?:#{1,6} +)+(?=\S)/gm
const LINK = /\[([^[\]\n]+)\]\((https?:\/\/[^\s()]+)\)/g
const address = (link: string) => link.replace(/^(https?:\/\/)?(www\.)?|\/$/g, '')

export const hasMarkdown = (text: string) => [BOLD, HEADING, LINK].some((x) => text.search(x) >= 0)

/** The same words without the marks, a link's address after its words. */
export const withoutMarkdown = (text: string) =>
  text
    .replace(BOLD, '$1')
    .replace(HEADING, '')
    // Words that are the address itself say it once.
    .replace(LINK, (_, words: string, to: string) =>
      address(words) === address(to) ? to : `${words} ${to}`,
    )
    // Only beside those: alone, a star or a dash may well be meant.
    .replace(ITALIC, '$1')
    .replace(/^( *)\* +(?=\S)/gm, '$1- ')
