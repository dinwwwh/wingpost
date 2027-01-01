// "[photo 2]" on a line of its own: where an article shows the second photo of its post.
export const PLACE = String.raw`^\[photo (\d{1,3})\][^\S\n]*$`
/** Code, where it is only words. What starts with four signs also ends with four. */
export const CODE = ['````', '```'].map((x) => `${x}[^]*?(?:${x}|(?![^]))`).join('|')
const PLACES = new RegExp(`${CODE}|${PLACE}`, 'gim')
const PLACES_AND_GAPS = new RegExp(`${CODE}|${PLACE}\\n?(?:[^\\S\\n]*\\n)?`, 'gim')
/** Stands for the place of a photo that is gone. */
const GONE = '\uFDD7'

/** The photos that the words place, by their number in the post. */
export const placesIn = (text: string) =>
  new Set(Array.from(text.matchAll(PLACES), (m) => +m[1]).filter((n) => !Number.isNaN(n)))

/** The words for where photos stand apart from them. */
export function withoutPlaces(text: string) {
  const words = text.replace(PLACES_AND_GAPS, (m, n?: string) => (n ? '' : m))
  return words === text ? text : words.trim()
}

/** The words with what `to` gives at each place. */
export const atPlaces = (text: string, to: (n: number) => string) =>
  text.replace(PLACES, (m, n?: string) => (n ? to(+n) : m))

/** The words once photos have other numbers: `to` gives the new one, or nothing for a photo taken out. */
export function movePlaces(text: string, to: (n: number) => number | undefined) {
  const moved = atPlaces(text, (n) => {
    const now = to(n)
    return now ? `[photo ${now}]` : GONE
  })
  return moved.replace(new RegExp(`\\n*^${GONE}$(?![^])|^${GONE}$\\n*`, 'gm'), '')
}

/** The files of a post: photos that its words place, and the others, whose first goes on top. */
export function placed<T extends { kind: string; n?: number }>(text: string, media: T[]) {
  const places = placesIn(text)
  const isPlaced = (m: T) => m.kind === 'image' && places.has(m.n ?? 0)
  return { between: media.filter(isPlaced), others: media.filter((m) => !isPlaced(m)) }
}
