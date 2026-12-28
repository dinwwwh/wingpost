import { dependencies } from '../../package.json'

type Pixels = { data: Uint8ClampedArray; width: number; height: number }
/** The part of libheif-js used here. */
type Photo = {
  is_primary(): boolean
  get_width(): number
  get_height(): number
  display(to: Pixels, done: (it: Pixels | null) => void): void
}
type Libheif = () => { HeifDecoder: new () => { decode(file: Uint8Array): Photo[] } }

export const isHeic = (f: File) => /^image\/hei[cf]$/.test(f.type) || /\.hei[cf]$/i.test(f.name)

/**
 * The picture in an iPhone photo (HEIC), which only Safari can read by itself. What reads it here is
 * large, so it is loaded when the first one comes.
 */
export async function readHeic(f: File) {
  const at = `assets/libheif-${dependencies['libheif-js']}/libheif-bundle.mjs`
  const lib = new URL(at, document.baseURI).href
  // As in pdf.ts: a browser may keep an import that failed.
  await fetch(lib)
  const libheif = ((await import(lib)).default as Libheif)()
  const file = new Uint8Array(await f.arrayBuffer())
  const photos = new libheif.HeifDecoder().decode(file)
  const photo = photos.find((p) => p.is_primary()) ?? photos[0]
  // An iPhone keeps the wider colours of its screen, and names them in the file (some as UTF-16).
  const wide = new TextDecoder('latin1').decode(file).replaceAll('\0', '').includes('Display P3')
  const picture = new ImageData(photo.get_width(), photo.get_height(), {
    colorSpace: wide ? 'display-p3' : 'srgb',
  })
  await new Promise<void>((ok, fail) =>
    photo.display(picture, (done) => (done ? ok() : fail(new Error('Damaged')))),
  )
  return createImageBitmap(picture)
}
