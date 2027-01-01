/** What Windows writes a plain text file in, by the language it is set to. Elsewhere windows-1252. */
const OLD: [RegExp, string][] = [
  [/^(bs|cs|hr|hu|pl|ro|sk|sl|sq)\b/, 'windows-1250'],
  [/^(be|bg|kk|mk|ru|sr|uk)\b/, 'windows-1251'],
  [/^el\b/, 'windows-1253'],
  [/^(az|tr)\b/, 'windows-1254'],
  [/^(ar|fa|ur)\b/, 'windows-1256'],
  [/^(et|lt|lv)\b/, 'windows-1257'],
  [/^vi\b/, 'windows-1258'],
  [/^ja\b/, 'shift_jis'],
  [/^ko\b/, 'euc-kr'],
  [/^zh-(hant|tw|hk)\b/, 'big5'],
  [/^zh\b/, 'gb18030'],
]

/** What is no text, such as an Excel file from before 2007. */
export const isNoText = (words: string) => /[\uFFFD\0]/.test(words)

/**
 * The words in a text file. Windows also keeps them as UTF-16 ("Unicode"), and says so at the
 * start. Excel's plain "CSV" and many subtitles are in an older set of letters, which the language
 * of the person's computer tells.
 */
export async function wordsOf(file: Blob, language = '') {
  const bytes = await file.arrayBuffer()
  const [a, b] = new Uint8Array(bytes)
  const as = a === 0xff && b === 0xfe ? 'utf-16le' : a === 0xfe && b === 0xff ? 'utf-16be' : 'utf-8'
  const words = new TextDecoder(as).decode(bytes)
  const count = (x: RegExp) => words.match(x)?.length ?? 0
  const unread = count(/\uFFFD/g)
  // One bad letter among good ones is only that.
  if (as !== 'utf-8' || !unread || count(/[^\p{ASCII}\uFFFD]/gu) > unread) return words
  const old = OLD.find(([is]) => is.test(language.toLowerCase()))?.[1] ?? 'windows-1252'
  return new TextDecoder(old).decode(bytes)
}
