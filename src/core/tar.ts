// Minimal ustar archives for backups and exports: streamed out, indexed and copied back in pieces.
import { closeSync, fstatSync, openSync, readSync, writeSync } from 'node:fs'

const enc = new TextEncoder()
const dec = new TextDecoder()

function header(name: string, size: number): Uint8Array {
  const h = new Uint8Array(512)
  let n = name,
    prefix = ''
  if (enc.encode(n).length > 99) {
    const i = n.lastIndexOf('/', 154)
    prefix = n.slice(0, i)
    n = n.slice(i + 1)
  }
  const put = (s: string, off: number, len: number) => h.set(enc.encode(s).subarray(0, len), off)
  const oct = (v: number, len: number) => v.toString(8).padStart(len - 1, '0') + '\0'
  put(n, 0, 100)
  put(oct(0o644, 8), 100, 8)
  put(oct(0, 8), 108, 8)
  put(oct(0, 8), 116, 8)
  put(oct(size, 12), 124, 12)
  put(oct(Math.floor(Date.now() / 1000), 12), 136, 12)
  put('        ', 148, 8)
  h[156] = 48 // '0' regular file
  put('ustar\0', 257, 6)
  put('00', 263, 2)
  put(prefix, 345, 155)
  let sum = 0
  for (const b of h) sum += b
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8)
  return h
}

/** An entry for streaming: bytes in memory (in pieces, or one), or a file read only when its turn comes. */
export type TarSource =
  { name: string; data: Uint8Array | Uint8Array[] } | { name: string; file: string }

async function* chunks(entries: TarSource[]): AsyncGenerator<Uint8Array> {
  // A file read from disk can come at once, piece after piece: every 16 MB the event loop gets a
  // turn, so a server keeps answering and Ctrl-C is heard while a big archive is made.
  let since = 0
  const breathe = async (n: number) => {
    if ((since += n) < 16 << 20) return
    since = 0
    await new Promise((r) => setImmediate(r))
  }
  for (const e of entries) {
    let size: number
    if ('data' in e) {
      const pieces = Array.isArray(e.data) ? e.data : [e.data]
      size = pieces.reduce((n, p) => n + p.length, 0)
      yield header(e.name, size)
      yield* pieces
    } else {
      const f = Bun.file(e.file)
      // Deleted since the list was made (a file removed from Media meanwhile): left out.
      if (!(await f.exists())) continue
      size = f.size
      yield header(e.name, size)
      let n = 0
      for await (const c of f.stream()) {
        n += c.length
        yield c
        await breathe(c.length)
      }
      if (n !== size) throw new Error(`${e.name} changed while it was being saved`)
    }
    const pad = (512 - (size % 512)) % 512
    if (pad) yield new Uint8Array(pad)
  }
  yield new Uint8Array(1024)
}

/** A tar archive as a stream, a piece of a file at a time (media libraries can be large). */
export function tarStream(entries: TarSource[]): ReadableStream<Uint8Array> {
  const it = chunks(entries)
  return new ReadableStream({
    async pull(ctl) {
      const c = await it.next()
      if (c.done) ctl.close()
      else ctl.enqueue(c.value)
    },
  })
}

type TarIndexEntry = { name: string; offset: number; size: number }

/** Lists a tar file's regular files and where their bytes are, reading only the headers. */
export function indexTar(file: string): TarIndexEntry[] {
  const fd = openSync(file, 'r')
  try {
    const total = fstatSync(fd).size
    const out: TarIndexEntry[] = []
    const h = new Uint8Array(512)
    let o = 0
    // Every archive ends with blocks of zeros: one without them was cut short (between files).
    let ended = false
    while (o + 512 <= total) {
      readSync(fd, h, 0, 512, o)
      if (h.every((b) => b === 0)) {
        ended = true
        break
      }
      const str = (a: number, l: number) => dec.decode(h.subarray(a, a + l)).replace(/\0.*$/s, '')
      const name = [str(345, 155), str(0, 100)].filter(Boolean).join('/')
      const size = parseInt(str(124, 12).trim() || '0', 8)
      if (!Number.isFinite(size) || size < 0 || o + 512 + size > total)
        throw new Error('The archive is cut short or damaged')
      if (h[156] === 48 || h[156] === 0) out.push({ name, offset: o + 512, size })
      o += 512 + Math.ceil(size / 512) * 512
    }
    if (!ended) throw new Error('The archive is cut short or damaged')
    return out
  } finally {
    closeSync(fd)
  }
}

// One buffer for every copy: extractTo is synchronous, so copies never overlap.
const buf = new Uint8Array(1 << 20)

/** Copies one entry out of a tar file in 1 MB pieces. */
export function extractTo(file: string, e: TarIndexEntry, dest: string, mode?: number) {
  const src = openSync(file, 'r')
  const out = openSync(dest, 'w', mode)
  try {
    for (let done = 0; done < e.size;) {
      const n = readSync(src, buf, 0, Math.min(buf.length, e.size - done), e.offset + done)
      if (n <= 0) throw new Error('The archive is cut short')
      // A disk that fills up can take only part of a piece: the rest is tried again, which says so.
      done += writeSync(out, buf, 0, n)
    }
  } finally {
    closeSync(src)
    closeSync(out)
  }
}
