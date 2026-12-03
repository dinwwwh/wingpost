import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'

import { indexTar } from '../src/core/tar'
import {
  client,
  connectAll,
  connectThreads,
  memoryRise,
  mp4,
  phonePhoto,
  photo,
  sendFile,
  type Server,
  serverDb,
  signIn,
  startServer,
  tmp,
  until,
  upload,
  uploadPng,
  waitForPost,
} from './harness'
import { startUpstream } from './upstream'

let s: Server
let c: Awaited<ReturnType<typeof signIn>>
const up = startUpstream()

beforeAll(async () => {
  s = await startServer({ upstream: up.url })
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
})
afterAll(async () => {
  await s.stop()
  void up.stop()
})

describe('media library', () => {
  test('tiles show a small copy of a photo, and the file itself stays whole', async () => {
    const m = await upload(c, photo(1500, 1000), 'wide.png')
    const small = await c.fetch(`${m.path}?thumb`)
    expect(small.headers.get('content-type')).toBe('image/webp')
    expect(small.headers.get('content-security-policy')).toContain('sandbox')
    const bytes = await small.bytes()
    expect(bytes.length).toBeLessThan(m.size / 4)
    expect(await new Bun.Image(bytes).metadata()).toMatchObject({ width: 640, height: 427 })
    expect((await (await c.fetch(m.path)).bytes()).length).toBe(m.size)
    // Made once and kept: the next ask gets the same copy, and the copy has no link of its own.
    expect(await (await c.fetch(`${m.path}?thumb`)).bytes()).toEqual(bytes)
    expect((await c.fetch(`${m.path}.thumb.webp`)).status).toBe(404)
    // A GIF comes whole, so it keeps moving.
    const g = await upload(c, 'GIF89a\x01\0\x01\0\0\0\0;', 'move.gif')
    const whole = await c.fetch(`${g.path}?thumb`)
    expect(whole.headers.get('content-type')).toBe('image/gif')
    expect((await whole.bytes()).length).toBe(g.size)
    await c.ok('media.remove', { id: g.id })
    // A copy is only for someone signed in.
    expect((await fetch(`${s.base}${m.path}?thumb`)).status).toBe(401)
    await c.ok('media.remove', { id: m.id })
    expect(readdirSync(join(s.dataDir, m.path, '..'))).not.toContainEqual(
      expect.stringContaining(m.id),
    )
  })

  test('uploaded files are shown safely, and only to signed-in devices', async () => {
    const m = await uploadPng(c, 'photo.png')
    expect(m.path).toEndWith('.png')
    const got = await c.fetch(m.path)
    expect(got.status).toBe(200)
    expect(got.headers.get('content-type')).toBe('image/png')
    expect(got.headers.get('content-security-policy')).toContain('sandbox')
    expect(got.headers.get('x-content-type-options')).toBe('nosniff')
    // Safari plays video only from a server that sends part of a file when asked.
    const part = await c.fetch(m.path, { headers: { range: 'bytes=0-7' } })
    expect(part.status).toBe(206)
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    )
    // The type comes from the bytes: a page sent as an image, with an image's name and type, is refused.
    const evil = await c.fetch('api/media?name=evil.png', {
      method: 'POST',
      body: '<script></script>',
      headers: { 'content-type': 'image/png' },
    })
    expect(evil.status).toBe(400)
    // An iPhone photo (HEIC) starts like an MP4, but is no video: it is refused, saying what to do.
    const refused = await sendFile(c, '\0\0\0\x18ftypheic\0\0\0\0mif1heic', 'IMG_0001.HEIC')
    expect(refused.status).toBe(400)
    expect((await refused.json()).error).toBe(
      'IMG_0001.HEIC is an iPhone photo (HEIC). Save it as JPEG first, or upload it from Safari, which turns it into a JPEG.',
    )
    // An empty file (a cloud placeholder not downloaded yet) says so.
    expect((await (await sendFile(c, '', 'placeholder.jpg')).json()).error).toBe(
      'placeholder.jpg is empty.',
    )
    // A damaged photo (only its first bytes, or cut off half way, as a download that stopped) is
    // refused now, not when a post with it is due.
    const whole = photo(600, 400)
    const webp = await new Bun.Image(whole).webp().bytes()
    for (const [bytes, name] of [
      [new Uint8Array([0xff, 0xd8, 0xff]), 'cut.jpg'],
      [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]), 'cut.png'],
      ['GIF89a', 'cut.gif'],
      [whole.subarray(0, whole.length / 2), 'half.png'],
      [new Uint8Array(webp.subarray(0, webp.length / 2)), 'half.webp'],
    ] as const)
      expect((await (await sendFile(c, bytes, name)).json()).error).toBe(
        `${name} cannot be read as a photo. It may be damaged: save it again.`,
      )
    // Any other file is refused with what is taken.
    const audio = await sendFile(c, '\0\0\0\x18ftypM4A \0\0\0\0', 'song.m4a')
    expect((await audio.json()).error).toBe(
      'song.m4a: only JPEG, PNG, GIF, WebP, MP4, MOV and WebM files are supported.',
    )
    // A Canon raw photo starts like an MP4 too, and is no video either.
    const raw = await sendFile(c, '\0\0\0\x18ftypcrx \0\0\0\x01crx isom', 'IMG_0001.CR3')
    expect((await raw.json()).error).toBe(
      'IMG_0001.CR3: only JPEG, PNG, GIF, WebP, MP4, MOV and WebM files are supported.',
    )
    // An MKV (as OBS records) starts like a WebM, and only says it is Matroska a few bytes in.
    const ebml = (kind: string) =>
      new Uint8Array([
        0x1a,
        0x45,
        0xdf,
        0xa3,
        0x8f,
        0x42,
        0x86,
        0x81,
        0x01,
        0x42,
        0x82,
        0x80 | kind.length,
        ...new TextEncoder().encode(kind),
      ])
    const mkv = await sendFile(c, ebml('matroska'), 'Recording.mkv')
    expect((await mkv.json()).error).toBe(
      'Recording.mkv: only JPEG, PNG, GIF, WebP, MP4, MOV and WebM files are supported.',
    )
    expect((await (await sendFile(c, ebml('webm'), 'clip.webm')).json()).mime).toBe('video/webm')
    // A phone photo taken upright is stored on its side with an EXIF note to turn it: its size is
    // the turned one, so Bluesky frames it upright.
    const tall = await upload(c, await phonePhoto(), 'IMG_0002.jpg')
    expect(tall).toMatchObject({ width: 200, height: 300 })
    // A small file that says it is 16000 x 16000 pixels would take a gigabyte to open.
    const ihdr = Buffer.alloc(17)
    ihdr.write('IHDR')
    ihdr.writeUInt32BE(16000, 4)
    ihdr.writeUInt32BE(16000, 8)
    ihdr.set([8, 2], 12)
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(ihdr))
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]
    const huge = await sendFile(c, Buffer.concat([Buffer.from(sig), ihdr, crc]), 'huge.png')
    expect((await huge.json()).error).toBe(
      'huge.png is 16000 × 16000 pixels; the most is 60 megapixels. Save a smaller copy first.',
    )
    // An animated WebP cannot be made smaller or sent as a JPEG.
    const vp8x = Buffer.alloc(30)
    vp8x.write('RIFF')
    vp8x.write('WEBPVP8X', 8)
    vp8x.writeUInt32LE(10, 16)
    vp8x[20] = 0x02 // animated
    expect((await (await sendFile(c, vp8x, 'moving.webp')).json()).error).toBe(
      'moving.webp is an animated WebP. Save it as a GIF or MP4 first.',
    )
    // A video whose header does not give its length (a fragmented MP4, as screen recorders
    // write) has no length, rather than 0 seconds.
    expect((await upload(c, mp4(0), 'recording.mp4')).seconds).toBeNull()
    // Sound only (a voice memo saved as .m4a): no picture to post.
    expect(
      (await (await sendFile(c, mp4(30, { width: 0, height: 0 }), 'Voice 001.m4a')).json()).error,
    ).toBe('Voice 001.m4a has sound only, no picture. Pick a video or a photo.')
    // A photo with see-through parts is marked, one without is not.
    expect((await upload(c, photo(40, 40, true), 'logo.png')).seeThrough).toBe(true)
    expect((await upload(c, photo(40, 40), 'flat.png')).seeThrough).toBe(false)
    // Missing files and paths outside the media folder are 404, never a server error.
    expect((await c.fetch('media/2020-01/nothing.png')).status).toBe(404)
    expect((await c.fetch('media/..%2Fsecret.key')).status).toBe(404)
    expect((await client(s.base).fetch(m.path)).status).toBe(401)
  })

  test('after an upgrade, older files are measured even when one video cannot be read', async () => {
    const s2 = await startServer()
    try {
      const c2 = await signIn(s2)
      // A video whose header is cut short, then a logo with see-through parts.
      const head = (type: string, size: number) => {
        const b = Buffer.alloc(8)
        b.writeUInt32BE(size)
        b.write(type, 4, 'latin1')
        return b
      }
      const ftyp = Buffer.concat([head('ftyp', 16), Buffer.from('isom\0\0\0\0')])
      const cut = Buffer.concat([ftyp, head('moov', 116), head('mvhd', 108), Buffer.alloc(4)])
      await upload(c2, cut, 'cut.mp4')
      const logo = await upload(c2, photo(40, 40, true), 'logo.png')
      await s2.stop()
      // As uploaded before see-through parts were looked for.
      const db = serverDb(s2)
      db.query('UPDATE media SET see_through = 0').run()
      db.query("DELETE FROM settings WHERE key = 'mediaMeasured'").run()
      db.close()
      const s3 = await startServer({ dataDir: s2.dataDir })
      try {
        const c3 = await signIn(s3)
        const { items } = await c3.ok('media.list')
        expect(items.find((m: any) => m.id === logo.id).seeThrough).toBe(true)
      } finally {
        await s3.stop()
      }
    } finally {
      await s2.stop()
    }
  }, 30_000)

  test('a large video uploads without the server holding it in memory', async () => {
    // 200 MB, sent from a file.
    const file = join(tmp('video'), 'long.mp4')
    const head = new TextEncoder().encode('\0\0\0\x18ftypisom')
    await Bun.write(file, new Blob([head, new Uint8Array(200 * 1024 * 1024 - head.length)]))
    const rise = memoryRise(s)
    const r = await c.fetch('api/media?name=long.mp4', { method: 'POST', body: Bun.file(file) })
    expect(await r.json()).toMatchObject({ kind: 'video', size: 200 * 1024 * 1024 })
    // Before, the whole upload was read into memory: about 1.8 times its size.
    expect(rise()).toBeLessThan(100)
    rmSync(file)
  })

  test('a page of new big photos makes its small copies without running the server out of memory', async () => {
    // Twelve megapixels each, as PNG (which is opened whole): about 50 MB while one is open.
    const big = await new Bun.Image(photo(8, 6)).resize(4000, 3000).png().blob()
    const files = await Promise.all(
      Array.from({ length: 8 }, (_, i) => upload(c, big, `big-${i}.png`)),
    )
    const rise = memoryRise(s)
    const tiles = await Promise.all(files.map((m) => c.fetch(`${m.path}?thumb`)))
    expect(tiles.map((r) => r.headers.get('content-type'))).toEqual(Array(8).fill('image/webp'))
    // Made one at a time; before, all eight were open at once.
    expect(rise()).toBeLessThan(120)
    for (const m of files) await c.ok('media.remove', { id: m.id })
  })

  test('alt text can be edited, and a deleted file is gone for good', async () => {
    const m = await uploadPng(c, 'alt.png')
    expect(await c.ok('media.setAlt', { id: m.id, alt: 'A red dot' })).toMatchObject({
      alt: 'A red dot',
    })
    const reader = await signIn(s, 'read')
    expect((await reader.call('media.setAlt', { id: m.id, alt: 'x' })).status).toBe(403)
    const drafter = await signIn(s, 'draft')
    expect((await drafter.call('media.remove', { id: m.id })).status).toBe(403)

    await c.ok('media.remove', { id: m.id })
    expect((await c.fetch(m.path)).status).toBe(404)
    expect((await c.ok('media.list')).items.map((x: any) => x.id)).not.toContain(m.id)
    expect((await c.call('media.setAlt', { id: m.id, alt: 'x' })).status).toBe(404)
    expect((await c.ok<any[]>('audit.list', { q: 'alt.png' })).map((e) => e.summary)).toEqual([
      'Deleted the file alt.png',
      'Changed the alt text of alt.png',
      'Uploaded alt.png',
    ])
  })

  test('a photo deleted while its small copy is being made leaves nothing behind', async () => {
    const m = await upload(c, await new Bun.Image(photo(4000, 3000)).png().blob(), 'big.png')
    // The library asks for the tile just as the person deletes the file.
    const tile = c.fetch(m.path + '?thumb')
    await Bun.sleep(30)
    await c.ok('media.remove', { id: m.id })
    await tile
    const key = m.path.split('/').pop()
    expect(
      readdirSync(join(s.dataDir, 'media'), { recursive: true }).filter((f) =>
        String(f).includes(key),
      ),
    ).toEqual([])
  })

  test('deleting a file a post uses takes it off that post too', async () => {
    const m = await uploadPng(c, 'cover.png')
    const keep = await uploadPng(c, 'keep.png')
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'With a cover',
      media: [{ id: m.id }, { id: keep.id }],
      action: 'draft',
    })
    expect((await c.ok('media.list')).items.find((x: any) => x.id === m.id).used).toBe(1)
    await c.ok('media.remove', { id: m.id })
    const after = await c.ok('posts.get', { id: p.id })
    expect(after.media.map((x: any) => x.name)).toEqual(['keep.png'])
    expect(after.text).toBe('With a cover')
    // A scheduled post keeps its file: it goes out as it was planned.
    const soon = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Tomorrow',
      media: [{ id: keep.id }],
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 86400_000),
    })
    expect(await c.err('media.remove', { id: keep.id })).toBe(
      '409 A scheduled or failed post uses keep.png. Take it off that post first.',
    )
    await c.ok('posts.remove', { id: soon.id })
    // So does a failed one, which can still be retried.
    up.fail['com.atproto.repo.createRecord'] = { status: 400, body: { message: 'Nope' } }
    const failed = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Fails',
      media: [{ id: keep.id }],
      action: 'now',
    })
    await waitForPost(c, failed.id, 'failed')
    expect(await c.err('media.remove', { id: keep.id })).toBe(
      '409 A scheduled or failed post uses keep.png. Take it off that post first.',
    )
    await c.ok('posts.remove', { id: failed.id })
    await c.ok('media.remove', { id: keep.id })
  })
})

describe('a link a platform downloads a photo from', () => {
  test('the link Threads gets opens only the JPEG copy, never the original with where it was taken', async () => {
    await connectThreads(c)
    // A phone photo: its EXIF says how to turn it (and, from a real phone, where it was taken).
    const m = await upload(c, await phonePhoto(), 'IMG_0003.jpg')
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    try {
      up.clear()
      const p = await c.ok('posts.save', {
        channels: ['threads'],
        text: 'A photo',
        media: [{ id: m.id }],
        action: 'now',
      })
      await waitForPost(c, p.id, 'published')
      const made = up.find((x) => x.path === '/v1.0/77/threads').map((x) => x.body)
      const link = new URL(made.find((x) => x.image_url).image_url)
      expect(link.searchParams.has('jpeg')).toBe(true)
      const anyone = (q: string) => fetch(new URL(link.pathname.slice(1) + q, s.base))
      const copy = await anyone(link.search)
      expect(copy.status).toBe(200)
      expect(Buffer.from(await copy.arrayBuffer()).includes('Exif')).toBe(false)
      // The same link without "&jpeg", as anyone who sees it can try.
      expect((await anyone(link.search.replace('&jpeg', ''))).status).toBe(401)
      // A copy that cannot be made (the file was damaged on disk) never falls back to the original.
      writeFileSync(join(s.dataDir, m.path), Buffer.alloc(4096, 7))
      expect((await anyone(link.search)).status).toBe(404)
    } finally {
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
  })
})

test('a file a crash left half added, never in Media, is cleared at the next start and not backed up', async () => {
  const a = await startServer()
  const c1 = await signIn(a, 'full', 'Owner')
  const kept = await uploadPng(c1, 'kept.png')
  await a.stop()
  // The crash came after the photo was saved, before it was added to the library.
  const dir = join(a.dataDir, 'media', '2026-01')
  mkdirSync(dir, { recursive: true })
  const hours = (n: number) => new Date(Date.now() - n * 3600_000)
  for (const f of ['lost.png', 'lost.png.thumb.webp', 'new.png']) writeFileSync(join(dir, f), 'x')
  for (const f of ['lost.png', 'lost.png.thumb.webp']) utimesSync(join(dir, f), hours(2), hours(2))
  const b = await startServer({ dataDir: a.dataDir })
  try {
    const file = join(b.dataDir, 'b.tar')
    await until(async () => !existsSync(join(dir, 'lost.png')))
    expect((await b.cli('backup', file)).code).toBe(0)
    const names = indexTar(file).map((e) => e.name)
    // One just written may still be on its way in: it stays.
    expect(names.filter((n) => n.startsWith('media/2026-01/'))).toEqual(['media/2026-01/new.png'])
    // Files in Media stay.
    expect(names).toContain(kept.path)
  } finally {
    await b.stop()
  }
})

describe('odd files and files in use', () => {
  test('an older MOV from a camera is taken as a video, and an AVIF is not called an iPhone photo', async () => {
    const box = (type: string, size: number) => {
      const b = new Uint8Array(size)
      new DataView(b.buffer).setUint32(0, size)
      b.set(new TextEncoder().encode(type), 4)
      return b
    }
    // Older QuickTime: wide, mdat, moov, with no ftyp box first.
    const mov = new Uint8Array([...box('wide', 8), ...box('mdat', 72), ...box('moov', 24)])
    const r = await sendFile(c, mov, 'Camera clip.MOV')
    expect(r.status).toBe(200)
    expect((await r.json()).mime).toBe('video/quicktime')
    // An AVIF may name the brand it shares with HEIC first.
    const avif = await sendFile(c, '\0\0\0\x1cftypmif1\0\0\0\0mif1avifmiaf', 'photo.avif')
    expect((await avif.json()).error).toBe(
      'photo.avif: only JPEG, PNG, GIF, WebP, MP4, MOV and WebM files are supported.',
    )
  })

  test('a photo live on part of a thread that did not finish says to delete the post to delete it', async () => {
    const m = await upload(c, photo(40, 40), 'live.png')
    // Part one goes out on Bluesky with the photo; part two is refused.
    up.fail['com.atproto.repo.createRecord'] = {
      status: 400,
      body: { message: 'Nope' },
      after: 1,
      times: 20,
    }
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Part one',
      thread: ['Part two'],
      media: [{ id: m.id }],
      action: 'now',
    })
    await waitForPost(c, p.id, 'failed')
    delete up.fail['com.atproto.repo.createRecord']
    expect(await c.err('media.remove', { id: m.id })).toBe(
      '409 live.png is live already, on a post that did not finish going out. To delete it, delete that post first.',
    )
  })
})
