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
 * quote marks and emoji of a phone are those of a computer ("don’t" and "don't").
 */
const plain = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f\ufe0f]/g, '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[đłøıßæœ]/g, (c) => LETTERS[c])
/** Each word of `q` is in `text`, in any order. */
export function hasWords(text: string, q: string) {
  const t = plain(text)
  return plain(q)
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
