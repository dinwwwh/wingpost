import { BARE_LINK, LINK_RE } from './count'

/** Languages with letters of their own: all their letters, and one that only they have. */
const LETTERS: [string, RegExp, RegExp?][] = [
  ['ja', /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}ー]/gu, /[\p{sc=Hiragana}\p{sc=Katakana}]/u],
  ['zh', /\p{sc=Han}/gu],
  ['ko', /\p{sc=Hangul}/gu],
  ['th', /\p{sc=Thai}/gu],
  ['el', /\p{sc=Greek}/gu],
  ['he', /\p{sc=Hebrew}/gu],
]
/** Letters that only Vietnamese has, and all that it has besides a to z. */
const VI = /[ơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủũứừửữựỳỵỷỹ]/iu
const VI_MARKS = /[àáâãèéêìíòóôõùúýăđơưĩũạ-ỹ]/iu

/**
 * The language of a post, where its letters alone tell (ISO 639-1). Mastodon takes a post that
 * names none for one in the account's usual language, and Bluesky guesses, badly for a short one:
 * people who chose which languages they see would miss it.
 */
export function languageOf(text: string): string | undefined {
  const words = text
    .normalize('NFC')
    .replace(LINK_RE, ' ')
    .replace(BARE_LINK, ' ')
    .replace(/[@#]\S+/g, ' ')
  const all = words.match(/\p{L}/gu)?.length ?? 0
  for (const [lang, theirs, only] of LETTERS)
    if ((words.match(theirs)?.length ?? 0) > all / 2 && (!only || only.test(words))) return lang
  // A name or two (Đà Nẵng) in an English post is not Vietnamese.
  const list = words.match(/\p{L}+/gu) ?? []
  if (VI.test(words) && list.filter((w) => VI_MARKS.test(w)).length >= list.length * 0.4)
    return 'vi'
  return undefined
}
