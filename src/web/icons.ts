// Draws the app icon (orange square with a paper plane) and encodes PNGs with Bun's zlib.
// No image libraries needed.

const ACCENT = [0xc2, 0x41, 0x0c]
const PAPER = [0xff, 0xff, 0xff]

// Paper-plane outline in a 24x24 box (the Wingpost mark).
const PLANE: [number, number][] = [
  [22, 2],
  [15, 22],
  [11, 13],
  [2, 9],
]

function inside(px: number, py: number, poly: [number, number][]) {
  let c = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i],
      [xj, yj] = poly[j]
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) c = !c
  }
  return c
}

/** RGBA pixels for a size×size icon. `pad` shrinks the mark for maskable icons. */
export function drawIcon(size: number, opts: { pad?: number; radius?: number } = {}): Uint8Array {
  const px = new Uint8Array(size * size * 4)
  const pad = opts.pad ?? 0.22
  const r = (opts.radius ?? 0) * size
  const S = 4 // supersampling
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let bg = 0,
        fg = 0
      for (let sy = 0; sy < S; sy++)
        for (let sx = 0; sx < S; sx++) {
          const fx = x + (sx + 0.5) / S,
            fy = y + (sy + 0.5) / S
          const dx = Math.max(r - fx, fx - (size - r), 0),
            dy = Math.max(r - fy, fy - (size - r), 0)
          if (r && dx * dx + dy * dy > r * r) continue
          bg++
          const u = ((fx / size - pad) / (1 - 2 * pad)) * 24,
            v = ((fy / size - pad) / (1 - 2 * pad)) * 24
          if (inside(u, v, PLANE)) fg++
        }
      const a = bg / (S * S),
        f = bg ? fg / bg : 0
      const i = (y * size + x) * 4
      for (let k = 0; k < 3; k++) px[i + k] = Math.round(ACCENT[k] * (1 - f) + PAPER[k] * f)
      px[i + 3] = Math.round(a * 255)
    }
  return px
}

const CRC = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
function crc32(b: Uint8Array) {
  let c = 0xffffffff
  for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Uint8Array) {
  const out = new Uint8Array(12 + data.length)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, data.length)
  out.set(new TextEncoder().encode(type), 4)
  out.set(data, 8)
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
  return out
}

export function encodePng(size: number, rgba: Uint8Array): Uint8Array<ArrayBuffer> {
  const raw = new Uint8Array(size * (size * 4 + 1))
  for (let y = 0; y < size; y++)
    raw.set(rgba.subarray(y * size * 4, (y + 1) * size * 4), y * (size * 4 + 1) + 1)
  const ihdr = new Uint8Array(13)
  const dv = new DataView(ihdr.buffer)
  dv.setUint32(0, size)
  dv.setUint32(4, size)
  ihdr[8] = 8
  ihdr[9] = 6
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', Bun.deflateSync(raw) as Uint8Array),
    chunk('IEND', new Uint8Array()),
  ]
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

export const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="112" fill="#C2410C"/><g transform="translate(112 112) scale(12)"><path d="m22 2-7 20-4-9-9-4 20-7z" fill="#fff"/></g></svg>`

/** Icon files served at the base path. */
export function iconFiles(): Map<string, Blob> {
  const m = new Map<string, Blob>()
  m.set('icon.svg', new Blob([ICON_SVG], { type: 'image/svg+xml' }))
  m.set(
    'icon-512.png',
    new Blob([encodePng(512, drawIcon(512, { pad: 0.24 }))], { type: 'image/png' }),
  )
  m.set(
    'icon-192.png',
    new Blob([encodePng(192, drawIcon(192, { pad: 0.24 }))], { type: 'image/png' }),
  )
  m.set(
    'apple-touch-icon.png',
    new Blob([encodePng(180, drawIcon(180, { pad: 0.22 }))], { type: 'image/png' }),
  )
  m.set(
    'favicon.png',
    new Blob([encodePng(64, drawIcon(64, { pad: 0.18, radius: 0.22 }))], { type: 'image/png' }),
  )
  return m
}
