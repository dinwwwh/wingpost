// "[photo 2]" on a line of its own: where an article shows the second photo of its post.
const LINE = String.raw`^\[photo (\d{1,3})\][^\S\n]*$`
/** Code, where it is only words. */
const FENCE = /```[^]*?(?:```|(?![^]))/g

/** The photos that the words place, by their number in the post. */
export const placesIn = (text: string) =>
  new Set(Array.from(text.replace(FENCE, '').matchAll(new RegExp(LINE, 'gim')), (m) => +m[1]))

/** The words for where photos stand apart from them. */
export function withoutPlaces(text: string) {
  const words = text.replace(new RegExp(`${LINE}\\n?(?:[^\\S\\n]*\\n)?`, 'gim'), '')
  return words === text ? text : words.trim()
}

/** The words with what `to` gives at each place. */
export const atPlaces = (text: string, to: (n: number) => string) =>
  text.replace(new RegExp(LINE, 'gim'), (_, n: string) => to(+n))

/** The words once photos have other numbers: `to` gives the new one, or nothing for a photo taken out. */
export function movePlaces(text: string, to: (n: number) => number | undefined) {
  const moved = atPlaces(text, (n) => `[photo ${to(n) ?? 0}]`)
  return moved === text ? text : moved.replace(/\n*^\[photo 0\]$(?![^])|^\[photo 0\]$\n*/gm, '')
}

/** The files of a post: photos that its words place, and the others, whose first goes on top. */
export function placed<T extends { kind: string; n?: number }>(text: string, media: T[]) {
  const places = placesIn(text)
  const isPlaced = (m: T) => m.kind === 'image' && places.has(m.n ?? 0)
  return { between: media.filter(isPlaced), others: media.filter((m) => !isPlaced(m)) }
}
