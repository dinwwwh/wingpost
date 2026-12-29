// AI apps write Markdown (**bold**, # headings), which no platform reads: it would go out as typed.

/** Bold around words, not the stars of "f**k" or "2**3". */
const BOLD = /(?<![\p{L}\p{N}*])\*\*(?=[^\s*])([^*\n]*[^\s*])\*\*(?![\p{L}\p{N}*])/gu
/** A # and a space; a hashtag has none. */
const HEADING = /^#{1,6} +(?=\S)/gm
const LINK = /\[([^[\]\n]+)\]\((https?:\/\/[^\s()]+)\)/g

export const hasMarkdown = (text: string) => [BOLD, HEADING, LINK].some((x) => text.search(x) >= 0)

/** The same words without the marks, a link's address after its words. */
export const withoutMarkdown = (text: string) =>
  text
    .replace(BOLD, '$1')
    .replace(HEADING, '')
    .replace(LINK, (_, words: string, to: string) => (to.endsWith(words) ? to : `${words} ${to}`))
    // Only beside those: alone, a star may well be meant.
    .replace(/(?<![\p{L}\p{N}*])\*(?=[^\s*])([^*\n]*[^\s*])\*(?![\p{L}\p{N}*])/gu, '$1')
    .replace(/^( *)\* +(?=\S)/gm, '$1- ')
