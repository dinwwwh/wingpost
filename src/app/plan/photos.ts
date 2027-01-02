import { IN_SHEET } from './columns'

/** Pictures that lie in a sheet or document, each by the mark that stands for it in its cell. */
export type Photos = Record<string, Blob>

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
