/** Letters and digits drawn bold, italic or in script, made for maths: 𝗯𝗼𝗹𝗱, 𝒔𝒄𝒓𝒊𝒑𝒕. */
const DRAWN = /[\u{1D400}-\u{1D7FF}]/u
export const hasDrawn = (text: string) => DRAWN.test(text)
/** The same words in plain letters. A few of such an alphabet stand elsewhere: ℎ, ℬ, ℳ. */
export const undrawn = (text: string) =>
  text
    .replace(/[\u{1D400}-\u{1D7FF}ℂℊ-ℕℙ-ℝℤℨℬℭℯ-ℱℳℴ]/gu, (c) => c.normalize('NFKC'))
    .normalize('NFC')

/** Letters of their own, which do not come apart into a letter and an accent. */
const LETTERS: Record<string, string> = {
  đ: 'd',
  ł: 'l',
  ø: 'o',
  ı: 'i',
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
}
/**
 * As people search: any case, accents may be left out ("ca phe" finds "Cà phê", "do" "đỏ"), and the
 * quote marks and emoji of a phone are those of a computer ("don’t" and "don't"). "Fresh" finds 𝗙𝗿𝗲𝘀𝗵.
 */
export const unaccented = (s: string) =>
  (hasDrawn(s) ? undrawn(s) : s)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f\ufe0f]/g, '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[đłøıßæœ]/g, (c) => LETTERS[c])
/** A name on one line: line breaks, tabs and control characters become one space. */
export const oneLine = (name: string) => name.replace(/[\s\p{Cc}]+/gu, ' ').trim()
/**
 * Without the characters that only hide or turn text around (zero-width spaces, direction marks), as
 * a key or an address copied from a page or a chat may have. Joiners and emoji tags stay: they
 * change what shows.
 */
export const shown = (s: string) =>
  s.replace(/[\u00AD\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, '').trim()
/** A name as people see it: one way to write "é", and one space between words. */
export const clean = (name: string) => oneLine(shown(name.normalize('NFC')))
/** Each word of `q` is in `text`, in any order. */
export function hasWords(text: string, q: string) {
  const t = unaccented(text)
  return unaccented(q)
    .split(/\s+/)
    .every((w) => t.includes(w))
}

/** In the order of the alphabet, "Client 2" before "Client 10". */
export const byName = new Intl.Collator(undefined, { numeric: true }).compare

/** "X, Bluesky, and Threads". */
export const andList = (words: Iterable<string>) => new Intl.ListFormat('en').format(words)

/** A length as m:ss (130 -> "2:10"), rounded up: a limit is passed as soon as it is passed. */
export const asLength = (s: number) =>
  `${Math.floor(Math.ceil(s) / 60)}:${String(Math.ceil(s) % 60).padStart(2, '0')}`
