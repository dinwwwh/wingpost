/** An MP4 or MOV: boxes with boxes in them, each a size, a type and its insides. */
export function openBoxes(path: string) {
  const f = Bun.file(path)
  const read = async (at: number, n: number) => {
    const b = await f.slice(at, at + n).bytes()
    return { b, v: new DataView(b.buffer, b.byteOffset, b.byteLength) }
  }
  // The boxes between `from` and `to`: each one's type, where it starts, and where its insides start
  // and end.
  async function* boxes(from: number, to: number) {
    for (let at = from, n = 0; at + 8 <= to && n < 1000; n++) {
      const { b, v } = await read(at, 16)
      let size = v.getUint32(0)
      let head = 8
      if (size === 1 && b.length === 16) [size, head] = [Number(v.getBigUint64(8)), 16]
      else if (size === 0) size = to - at
      if (size < head) return
      yield { type: String.fromCharCode(...b.subarray(4, 8)), at, in: [at + head, at + size] }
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

/** Whether an MP4 or MOV has no sound at all: none of its tracks says it is one ("soun"). */
export async function isSilent(path: string) {
  const { size, read, boxes, find } = openBoxes(path)
  const moov = await find('moov', 0, size)
  if (!moov) return false
  for await (const x of boxes(moov[0], moov[1])) {
    const mdia = x.type === 'trak' && (await find('mdia', x.in[0], x.in[1]))
    const hdlr = mdia && (await find('hdlr', mdia[0], mdia[1]))
    if (hdlr && String.fromCharCode(...(await read(hdlr[0] + 8, 4)).b) === 'soun') return false
  }
  return true
}
