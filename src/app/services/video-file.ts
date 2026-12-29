import { open } from 'node:fs/promises'

/** An MP4 or MOV: boxes with boxes in them, each a size, a type and its insides. */
function openBoxes(path: string) {
  const f = Bun.file(path)
  const read = async (at: number, n: number) => {
    const b = await f.slice(at, at + n).bytes()
    return { b, v: new DataView(b.buffer, b.byteOffset, b.byteLength) }
  }
  // The boxes between `from` and `to`: each one's type, and where its insides start and end.
  async function* boxes(from: number, to: number) {
    for (let at = from, n = 0; at + 8 <= to && n < 1000; n++) {
      const { b, v } = await read(at, 16)
      let size = v.getUint32(0)
      let head = 8
      if (size === 1 && b.length === 16) [size, head] = [Number(v.getBigUint64(8)), 16]
      else if (size === 0) size = to - at
      if (size < head) return
      yield { type: String.fromCharCode(...b.subarray(4, 8)), in: [at + head, at + size] }
      at += size
    }
  }
  const find = async (type: string, from: number, to: number) => {
    for await (const x of boxes(from, to)) if (x.type === type) return x.in
    return null
  }
  return { size: f.size, read, boxes, find }
}

/**
 * A video's length in seconds (to the millisecond) and its size as shown, from the header of an MP4
 * or MOV (the `mvhd` and track `tkhd` boxes inside `moov`), which may sit at either end of the file.
 * Each is null when it cannot be found (WebM). `cut`: the header or the end of the video is missing.
 * `hevc`: the picture is in HEVC.
 * Reads only box headers, never the video itself.
 */
export async function videoInfo(path: string) {
  const info = {
    seconds: null as number | null,
    width: null as number | null,
    height: null as number | null,
    tracks: 0,
    cut: false,
    hevc: false,
  }
  const { size: end, read, boxes, find } = openBoxes(path)
  let moov: number[] | null = null
  for await (const x of boxes(0, end)) {
    if (x.type === 'moov') moov ??= x.in
    // Only these two: some cameras add bytes of their own after the last box.
    if ((x.type === 'moov' || x.type === 'mdat') && x.in[1] > end) info.cut = true
  }
  if (!moov) info.cut = true
  if (!moov || info.cut) return info
  const mvhd = await find('mvhd', moov[0], moov[1])
  if (mvhd) {
    const { b, v } = await read(mvhd[0], 32)
    const [scale, length] =
      b[0] === 1
        ? [v.getUint32(20), Number(v.getBigUint64(24))]
        : [v.getUint32(12), v.getUint32(16)]
    // 0 or all ones: not known (a fragmented MP4, as screen recorders and browsers write).
    const unknown = !length || length === 0xffffffff || length >= 2 ** 64 - 1
    if (scale && !unknown) info.seconds = Math.round((length / scale) * 1000) / 1000
  }
  // The first track with a size is the picture (sound tracks have none). A phone video filmed
  // upright is stored sideways and turned by the track's matrix: its size is the turned one.
  for (let at = moov[0], n = 0; n < 20; n++) {
    const trak = await find('trak', at, moov[1])
    if (!trak) break
    info.tracks++
    const tkhd = await find('tkhd', trak[0], trak[1])
    if (tkhd) {
      const { b, v } = await read(tkhd[0], 96)
      const m = b[0] === 1 ? 52 : 40 // the matrix; width and height follow it
      if (b.length >= m + 44) {
        const [w, h] = [v.getUint32(m + 36) / 65536, v.getUint32(m + 40) / 65536].map(Math.round)
        if (w && h) {
          const turned = v.getInt32(m) === 0 // a = cos(angle): 0 when turned a quarter
          ;[info.width, info.height] = turned ? [h, w] : [w, h]
          let box: number[] | null = trak
          for (const x of ['mdia', 'minf', 'stbl', 'stsd']) box &&= await find(x, box[0], box[1])
          // How it is written comes first in the last one. The last two are Dolby Vision's.
          const first = box && (await read(box[0] + 12, 4)).b
          if (first) info.hevc = /^(hvc1|hev1|dvh1|dvhe)$/.test(String.fromCharCode(...first))
          break
        }
      }
    }
    at = trak[1]
  }
  return info
}

/** Where something was filmed, as phones write it: "+51.5005-000.1246+017/". */
const PLACE = /[+-]\d{1,6}(?:\.\d+)?[+-]\d{1,7}(?:\.\d+)?(?:[+-]\d+(?:\.\d+)?)?(?:CRS\w+)?\//g

/**
 * Takes out where a video was filmed: not every channel does, and anyone could read it there. It
 * is written over in place, so the video itself stays as it is.
 */
export async function forgetPlace(path: string) {
  const { size, read, boxes } = openBoxes(path)
  const notes: number[][] = []
  const look = async (from: number, to: number) => {
    for await (const x of boxes(from, to)) {
      if (x.type === 'moov' || x.type === 'trak') await look(x.in[0], x.in[1])
      else if (x.type === 'udta' || x.type === 'meta') notes.push(x.in)
    }
  }
  await look(0, size)
  for (const [from, to] of notes) {
    if (to - from > 10_000_000) continue
    const was = Buffer.from((await read(from, to - from)).b)
    const now = Buffer.from(
      was.toString('latin1').replace(PLACE, (place) => ' '.repeat(place.length)),
      'latin1',
    )
    // Older Android phones: a box of its own, in numbers.
    const at = now.indexOf('loci') - 4
    const end = at < 0 ? 0 : at + now.readUInt32BE(at)
    if (end > at + 8 && end <= now.length) now.fill(0, at + 8, end).write('free', at + 4)
    if (now.equals(was)) continue
    const file = await open(path, 'r+')
    await file.write(now, 0, now.length, from).finally(() => file.close())
  }
}
