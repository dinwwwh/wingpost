// Phones write where they were into each photo and video, and may hide a video with sound behind a
// photo. Not every channel takes it out, and anyone could read it there, or from a preview you share.

import { open, truncate } from 'node:fs/promises'

import { openBoxes } from './video-file'

/**
 * Takes out of a file where it was made, and out of a photo the video behind it. The rest is written
 * over in place: the picture, and what else the file says of itself, stay as they are.
 */
export async function forgetPlace(path: string, mime: string) {
  if (mime === 'video/mp4' || mime === 'video/quicktime') await ofVideo(path)
  else if (mime !== 'image/gif' && mime !== 'video/webm') await ofPhoto(path, mime)
}

async function write(path: string, bytes: Buffer, at = 0) {
  const file = await open(path, 'r+')
  await file.write(bytes, 0, bytes.length, at).finally(() => file.close())
}

/** The bytes one value of each kind in EXIF takes. */
const TAKES = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8]

async function ofPhoto(path: string, mime: string) {
  const f = Bun.file(path)
  // A JPEG has it at the front, a PNG or WebP at either end.
  const now = Buffer.from(await (mime === 'image/jpeg' ? f.slice(0, 1_000_000) : f).arrayBuffer())
  const text = now.toString('latin1')
  let changed = false
  // Each part of a PNG ends with a sum of what is in it.
  const sum = (part: number) => {
    const end = part + 4 + now.readUInt32BE(part - 4)
    now.writeUInt32BE(Bun.hash.crc32(now.subarray(part, end)), end)
  }
  // EXIF: a small TIFF file inside, its numbers the one way round ("II") or the other ("MM").
  // One with thousands of long lists is made to keep the server busy.
  let work = 0
  const isTooMuch = (bytes: number) => (work += bytes) > 50_000_000
  const ofExif = (start: number) => {
    const small = text[start] === 'I'
    const short = (at: number) => (small ? now.readUInt16LE(at) : now.readUInt16BE(at))
    const long = (at: number) => (small ? now.readUInt32LE(at) : now.readUInt32BE(at))
    // A list: how many, then twelve bytes each.
    const list = (at: number) =>
      isTooMuch(short(at) * 12) ? [] : Array.from({ length: short(at) }, (_, i) => at + 2 + i * 12)
    for (const x of list(start + long(start + 4))) {
      if (short(x) !== 0x8825) continue
      const gps = start + long(x + 8)
      const all = list(gps)
      for (const v of all) {
        const size = (TAKES[short(v + 2)] ?? 0) * long(v + 4)
        const from = start + long(v + 8)
        const to = Math.min(from + size, now.length)
        if (size > 4 && from < to && !isTooMuch(to - from)) now.fill(0, from, to)
      }
      now.fill(0, gps, gps + 2 + all.length * 12)
      changed = true
    }
  }
  for (const m of text.matchAll(/exif[^]{0,12}?(?=II\*\0|MM\0\*)/gi)) {
    try {
      ofExif(m.index + m[0].length)
      if (mime === 'image/png') sum(m.index)
    } catch {
      // One that makes no sense: the next may be that of the photo.
    }
  }
  // XMP, as Lightroom and Photoshop write it: in words.
  for (const m of text.matchAll(/(GPS(?:Latitude|Longitude|Position)\w*(?:="|>))([^"<]+)/g)) {
    now.fill(' ', m.index + m[1].length, m.index + m[0].length)
    if (mime === 'image/png') sum(text.lastIndexOf('iTXt', m.index))
    changed = true
  }
  if (changed) await write(path, now)
  // Android may keep the seconds around a photo behind it, as a video with sound ("motion photo").
  // Samsung says so only at the end.
  if (
    mime === 'image/jpeg' &&
    (/MotionPhoto|MicroVideo/.test(text) || (await f.slice(-4).text()) === 'SEFT')
  ) {
    const all = Buffer.from(await f.arrayBuffer()).toString('latin1')
    const video = all.search(/[^]{4}ftyp(?:mp4|iso|qt|avc|hvc|MSN)/)
    if (video > 0) await truncate(path, video)
  }
}

/** Where something was filmed, as phones write it: "+51.5005-000.1246+017/". */
const PLACE = /[+-]\d{1,6}(?:\.\d+)?[+-]\d{1,7}(?:\.\d+)?(?:[+-]\d+(?:\.\d+)?)?(?:CRS\w+)?\//g

/** A GoPro, a drone and Android each write the way they went as a track beside the picture. */
const ROUTES = ['gpmd', 'djmd', 'dbgi', 'camm']

async function ofVideo(path: string) {
  const { size, read, boxes, find } = openBoxes(path)
  const notes: number[][] = []
  // A box that says it goes on after the one around it would be looked at again and again.
  const look = async (from: number, to: number) => {
    for await (const x of boxes(from, to)) {
      if (x.type === 'trak') {
        let box: number[] | null = x.in
        for (const t of ['mdia', 'minf', 'stbl', 'stsd']) box &&= await find(t, box[0], box[1])
        // After its version and count, each way the track is written is a box too.
        if (box)
          for await (const kind of boxes(box[0] + 8, box[1]))
            if (ROUTES.includes(kind.type)) await write(path, Buffer.from('free'), x.at + 4)
      }
      if (x.type === 'moov' || x.type === 'trak') await look(x.in[0], Math.min(x.in[1], to))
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
    await write(path, now, from)
  }
}
