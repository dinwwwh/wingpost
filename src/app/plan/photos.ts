import { oneLine } from '../../core/words'
import { MAX_ALT } from '../platforms/count'
import { IN_SHEET } from './columns'

/** Pictures that lie in a sheet or document, each by the mark that stands for it in its cell. */
export type Photos = Record<string, Blob>

/** What Word, Excel or Google says by itself of a picture: its name, or a guess of a machine. */
const NO_ALT =
  /^(?:picture|image|photo|grafik|bild|imagen?|immagine|imagem|afbeelding|hình ảnh) ?\d*$|^\S+\.\w{3,4}$|automatically generated|AI-generated/i

/** What a document says of a picture for those who cannot see it. */
export function altIn(said?: string | null) {
  const alt = oneLine((said ?? '').replace(/[[\]]/g, ' '))
  return NO_ALT.test(alt) ? '' : Array.from(alt).slice(0, MAX_ALT).join('')
}

/** The same mark with those words, if its picture comes along. */
export function withAlt(mark: string, said?: string | null) {
  const alt = altIn(said)
  return alt && mark !== IN_SHEET ? `${mark.slice(0, -1)}: ${alt}]` : mark
}

/** Keeps a picture in `photos`, and gives what its cell says for it: the same at each reading. */
export function photoIn(photos: Photos, bytes: Uint8Array<ArrayBuffer> | undefined, name: string) {
  const [, type] = /\b(png|jpe?g|gif|webp)$/i.exec(name) ?? []
  if (!bytes || !type) return IN_SHEET
  let n = 5381
  for (const b of bytes) n = ((n * 33) ^ b) >>> 0
  const mark = n.toString(36) + bytes.length.toString(36)
  photos[mark] ??= new Blob([bytes], { type: `image/${type.toLowerCase().replace('jpg', 'jpeg')}` })
  return `[photo ${mark}]`
}
