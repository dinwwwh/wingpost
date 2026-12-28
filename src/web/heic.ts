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
  const picture = new ImageData(photo.get_width(), photo.get_height())
  await new Promise<void>((ok, fail) =>
    photo.display(picture, (done) => (done ? ok() : fail(new Error('Damaged')))),
  )
  // An iPhone keeps the wider colours of its screen, and names them in the file (some as UTF-16).
  if (new TextDecoder('latin1').decode(file).replaceAll('\0', '').includes('Display P3'))
    fromP3(picture.data)
  return createImageBitmap(picture)
}

/** Display P3 as the sRGB of every other photo. Done here, as a canvas in Firefox knows no P3. */
function fromP3(data: Uint8ClampedArray) {
  // Both keep a brightness the same way; the colours are mixed as light.
  const light = Float32Array.from({ length: 256 }, (_, i) =>
    i > 10 ? ((i / 255 + 0.055) / 1.055) ** 2.4 : i / 255 / 12.92,
  )
  const STEPS = 4095
  const kept = Uint8ClampedArray.from({ length: STEPS + 1 }, (_, i) => {
    const x = i / STEPS
    return 255 * (x > 0.0031308 ? 1.055 * x ** (1 / 2.4) - 0.055 : 12.92 * x)
  })
  const back = (x: number) => kept[x <= 0 ? 0 : x >= 1 ? STEPS : Math.round(x * STEPS)]
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b] = [light[data[i]], light[data[i + 1]], light[data[i + 2]]]
    data[i] = back(1.2249 * r - 0.2249 * g)
    data[i + 1] = back(1.042 * g - 0.042 * r)
    data[i + 2] = back(1.0982 * b - 0.0196 * r - 0.0786 * g)
  }
}
