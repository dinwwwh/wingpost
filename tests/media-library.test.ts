import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'

import type { Browser, Page } from 'playwright'

import { indexTar } from '../src/core/tar'
import { launch } from './browser'
import {
  client,
  connectAll,
  connectLinkedIn,
  connectTelegram,
  connectThreads,
  connectYouTube,
  filmWithPlace,
  mcpClient,
  memoryRise,
  mp4,
  phonePhoto,
  photo,
  PNG,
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

/** What `filmWithPlace` says of where it was filmed. */
const PLACES = ['51.5005', '000.1246', 'Westminster']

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
    // A long screenshot at 640 pixels would be only 64 wide: it stays larger.
    const page = await upload(c, photo(900, 9000, false, true), 'whole page.png')
    const long = await (await c.fetch(`${page.path}?thumb`)).bytes()
    expect(await new Bun.Image(long).metadata()).toMatchObject({ width: 157, height: 1568 })
    await c.ok('media.remove', { id: page.id })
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
      'IMG_0001.HEIC is an iPhone photo (HEIC). Save it as JPEG first, or add it from your device in Wingpost, which makes it a JPEG.',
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
    // So is a video cut off: its header comes last, as a camera saves it, or first, as for the web.
    const clip = mp4(5)
    const web = await video(5, 5000).bytes()
    for (const [bytes, name] of [
      [clip.subarray(0, clip.length - 50), 'header.mp4'],
      [clip.subarray(0, 500), 'camera.mp4'],
      [web.subarray(0, 4000), 'web.mp4'],
    ] as const)
      expect((await (await sendFile(c, bytes, name)).json()).error).toBe(
        `${name} cannot be read as a video. It may be cut short: save it again.`,
      )
    // One whose parts each say that they go on to its end, twice as many looks for each of them: it is
    // told of at once all the same.
    const loop = Buffer.alloc(656)
    loop.write('\0\0\0\x10ftypisom\0\0\0\0')
    for (let at = 16; at < loop.length; at += 16) {
      loop.writeUInt32BE(16, at)
      loop.write('moov', at + 4)
      loop.writeUInt32BE(loop.length - at - 8, at + 8)
      loop.write('moov', at + 12)
    }
    expect((await sendFile(c, new Uint8Array(loop), 'loop.mp4')).status).toBeLessThan(500)
    // Any other file is refused with what is taken.
    const audio = await sendFile(c, '\0\0\0\x18ftypM4A \0\0\0\0', 'song.m4a')
    expect((await audio.json()).error).toBe(
      'song.m4a: only JPEG, PNG, GIF, WebP, MP4, MOV and WebM files are supported. Convert it first, or add it from your device in Wingpost, which converts it.',
    )
    // A Canon raw photo starts like an MP4 too, and is no video either.
    const raw = await sendFile(c, '\0\0\0\x18ftypcrx \0\0\0\x01crx isom', 'IMG_0001.CR3')
    expect((await raw.json()).error).toBe(
      'IMG_0001.CR3: only JPEG, PNG, GIF, WebP, MP4, MOV and WebM files are supported.',
    )
    // An AVI video starts like a WebP photo.
    const avi = await sendFile(c, 'RIFF\0\0\0\0AVI LIST', 'old.avi')
    expect((await avi.json()).error).toBe(
      'old.avi: only JPEG, PNG, GIF, WebP, MP4, MOV and WebM files are supported.',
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
      'Recording.mkv: only JPEG, PNG, GIF, WebP, MP4, MOV and WebM files are supported. Convert it first, or add it from your device in Wingpost, which converts it.',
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
    // Nothing of a refused file stays on the disk.
    const kept = (await c.ok('media.list')).items.map((m: any) => m.path)
    const onDisk = readdirSync(join(s.dataDir, 'media'), { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => join(f.parentPath, f.name).slice(s.dataDir.length + 1))
    expect(
      onDisk.map((f) => f.replace('.thumb.webp', '')).filter((f) => !kept.includes(f)),
    ).toEqual([])
    // A photo with see-through parts is marked, one without is not.
    expect((await upload(c, photo(40, 40, true), 'logo.png')).seeThrough).toBe(true)
    expect((await upload(c, photo(40, 40), 'flat.png')).seeThrough).toBe(false)
    // Missing files and paths outside the media folder are 404, never a server error.
    expect((await c.fetch('media/2020-01/nothing.png')).status).toBe(404)
    expect((await c.fetch('media/..%2Fsecret.key')).status).toBe(404)
    expect((await client(s.base).fetch(m.path)).status).toBe(401)
  })

  test('a phone video no longer says where it was filmed', async () => {
    const film = filmWithPlace()
    const m = await upload(c, film, 'IMG_0004.mov')
    expect(m).toMatchObject({ size: film.length, seconds: 2, width: 320, height: 180 })
    const kept = Buffer.from(await (await c.fetch(m.path)).arrayBuffer())
    for (const place of PLACES) {
      expect(film.includes(place)).toBe(true)
      expect(kept.includes(place)).toBe(false)
    }
    // The rest is as it was.
    expect(kept.length).toBe(film.length)
    expect(kept.includes('com.apple.quicktime.make Apple')).toBe(true)
    // A GoPro's track of the way it went is no track any more; the picture and the sound are.
    const tracks = (b: Buffer) => b.toString('latin1').split('trak').length - 1
    expect([tracks(film), tracks(kept)]).toEqual([3, 2])
    const video = film.lastIndexOf('trak')
    expect(kept.subarray(0, video).equals(film.subarray(0, video))).toBe(true)
  })

  test('after an upgrade, older files are measured even when one video cannot be read', async () => {
    const s2 = await startServer()
    try {
      const c2 = await signIn(s2)
      // A video whose header is cut short (once taken all the same), then a logo with see-through
      // parts.
      const cut = await upload(c2, mp4(0), 'cut.mp4')
      truncateSync(join(s2.dataDir, cut.path), 1050)
      const logo = await upload(c2, photo(40, 40, true), 'logo.png')
      const plain = await upload(c2, photo(40, 40), 'plain.png')
      const clip = await upload(c2, mp4(12.5), 'clip.mp4')
      expect(clip.seconds).toBe(12.5)
      const size = { width: 1080, height: 1920, format: 'hvc1' }
      const phone = await upload(c2, mp4(9, size), 'IMG_1.MOV')
      const film = await upload(c2, filmWithPlace(), 'IMG_2.MOV')
      const still = await upload(c2, await phonePhoto(), 'PXL_1.jpg')
      await s2.stop()
      // From before videos lost where they were filmed.
      writeFileSync(join(s2.dataDir, film.path), filmWithPlace())
      // And photos the video behind them.
      const pixel = join(s2.dataDir, still.path)
      const alone = readFileSync(pixel)
      writeFileSync(pixel, Buffer.concat([alone, mp4(2), Buffer.from('SEFT')]))
      // As uploaded before see-through parts were looked for, and videos measured.
      const db = serverDb(s2)
      db.query('UPDATE media SET see_through = 0, seconds = NULL, hevc = 0, size = size + 1').run()
      db.query("DELETE FROM settings WHERE key = 'mediaMeasured'").run()
      db.close()
      const s3 = await startServer({ dataDir: s2.dataDir })
      try {
        const c3 = await signIn(s3)
        const { items } = await c3.ok('media.list')
        const now = (m: { id: string }) => items.find((x: any) => x.id === m.id)
        expect(now(logo).seeThrough).toBe(true)
        expect(now(plain).seeThrough).toBe(false)
        expect(now(clip).seconds).toBe(12.5)
        expect(now(phone).seconds).toBe(9)
        const after = serverDb(s3)
        const hevc = after.query('SELECT name FROM media WHERE hevc').all()
        after.close()
        expect(hevc).toEqual([{ name: 'IMG_1.MOV' }])
        const kept = Buffer.from(await (await c3.fetch(film.path)).arrayBuffer())
        expect(PLACES.some((place) => kept.includes(place))).toBe(false)
        expect(readFileSync(pixel).equals(alone)).toBe(true)
        expect(now(still).size).toBe(alone.length)
        // The newest first.
        expect(items.map((m: any) => m.name)).toEqual([
          'PXL_1.jpg',
          'IMG_2.MOV',
          'IMG_1.MOV',
          'clip.mp4',
          'plain.png',
          'logo.png',
          'cut.mp4',
        ])
      } finally {
        await s3.stop()
      }
    } finally {
      await s2.stop()
    }
  })

  test('a large video uploads without the server holding it in memory', async () => {
    // 200 MB, sent from a file: at once, then in two pieces as the web app does.
    const file = join(tmp('video'), 'long.mp4')
    await Bun.write(file, mp4(5, undefined, 200 * 1024 * 1024))
    const rise = memoryRise(s)
    const send = (q = '', body?: Blob) =>
      c.fetch(`api/media?name=long.mp4${q}`, { method: 'POST', body })
    const video = { kind: 'video', size: 200 * 1024 * 1024 }
    expect(await (await send('', Bun.file(file))).json()).toMatchObject(video)
    const half = video.size / 2
    await send('&whole=two-large-pieces&from=0', Bun.file(file).slice(0, half))
    await send(`&whole=two-large-pieces&from=${half}`, Bun.file(file).slice(half))
    expect(await (await send('&whole=two-large-pieces')).json()).toMatchObject(video)
    // Before, the whole upload was read into memory: about 1.8 times its size.
    expect(rise()).toBeLessThan(100)
    rmSync(file)
  })

  test('a file sent in pieces is only added whole, and never outside the library', async () => {
    const send = (q: string, body = '') =>
      c.fetch(`api/media?name=pieces.png&${q}`, { method: 'POST', body })
    const whole = 'a-file-in-pieces'
    for (const [q, says] of [
      [`whole=${whole}`, 'This file is missing. Upload it again.'],
      [`whole=${whole}&from=10`, 'Part of this file is missing. Upload it again.'],
      ['whole=../../wingpost.sqlite&from=0', 'Bad ?whole='],
      [`whole=${whole}&from=-1`, 'Bad ?from='],
      [`whole=${whole}&from=9999999999`, 'Part of this file is missing. Upload it again.'],
    ]) {
      const r = await send(q)
      expect([r.status, (await r.json()).error]).toEqual([400, says])
    }
    // Pieces of something else: refused once whole, like any other file.
    expect((await send(`whole=${whole}&from=0`, 'plain ')).status).toBe(200)
    expect((await send(`whole=${whole}&from=6`, 'text')).status).toBe(200)
    expect((await (await send(`whole=${whole}`)).json()).error).toContain('only JPEG, PNG')
    const reader = await signIn(s, 'read', 'Looks only')
    const no = await reader.fetch(`api/media?name=a.png&whole=${whole}&from=0`, { method: 'POST' })
    expect(no.status).toBe(403)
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

  test('new alt text shows in drafts, and changes no post that is due', async () => {
    const m = await uploadPng(c, 'loaf.png')
    const other = await uploadPng(c, 'other.png')
    const save = (action: string, media: object[]) =>
      c.ok('posts.save', {
        channels: ['bluesky'],
        text: 'Bread',
        action,
        scheduledAt: new Date(Date.now() + 86400_000),
        media,
      })
    const posts = [
      await save('draft', [{ id: m.id }]),
      await save('schedule', [{ id: m.id }, { id: other.id }]),
      await save('schedule', [{ id: m.id, alt: 'My own words' }]),
    ]
    await c.ok('media.setAlt', { id: m.id, alt: 'A loaf' })
    await c.ok('media.setAlt', { id: other.id, alt: 'A roll' })
    const alts = async (p: { id: string }) =>
      (await c.ok('posts.get', { id: p.id })).media.map((x: any) => x.alt)
    expect(await Promise.all(posts.map(alts))).toEqual([
      ['A loaf'],
      ['A tiny test image', 'A tiny test image'],
      ['My own words'],
    ])
    for (const { id } of posts) await c.ok('posts.remove', { id })
    for (const { id } of [m, other]) await c.ok('media.remove', { id })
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
      // The same link without "&jpeg=4096", as anyone who sees it can try.
      expect((await anyone(link.search.replace('&jpeg=4096', ''))).status).toBe(401)
      // Nor one that ran out, or that someone made without the key only this server has.
      const db = serverDb(s)
      const { value } = db
        .query("SELECT value FROM secrets WHERE name = 'media:link-key'")
        .get() as { value: string }
      db.close()
      const signed = (exp: number, key?: string) =>
        `?exp=${exp}&sig=${new Bun.CryptoHasher('sha256', key).update(`${link.pathname.slice('/media/'.length)}|${exp}|jpeg=4096`).digest('hex')}&jpeg=4096`
      const hour = 3600_000
      expect((await anyone(signed(Date.now() + hour, JSON.parse(value)))).status).toBe(200)
      expect((await anyone(signed(Date.now() - hour, JSON.parse(value)))).status).toBe(401)
      expect((await anyone(signed(Date.now() + hour))).status).toBe(401)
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
  await c1.fetch(`${kept.path}?thumb`)
  await a.stop()
  // The crash came after the photo was saved, before it was added to the library.
  const dir = join(a.dataDir, 'media', '2026-01')
  mkdirSync(dir, { recursive: true })
  const hours = (n: number) => new Date(Date.now() - n * 3600_000)
  for (const f of ['lost.png', 'lost.png.thumb.webp', 'new.png']) writeFileSync(join(dir, f), 'x')
  for (const f of ['lost.png', 'lost.png.thumb.webp']) utimesSync(join(dir, f), hours(2), hours(2))
  // Files in Media are older still, as most are.
  for (const f of [kept.path, `${kept.path}.thumb.webp`])
    utimesSync(join(a.dataDir, f), hours(99), hours(99))
  const b = await startServer({ dataDir: a.dataDir })
  try {
    const file = join(b.dataDir, 'b.tar')
    await until(async () => !existsSync(join(dir, 'lost.png')))
    expect((await b.cli('backup', file)).code).toBe(0)
    const names = indexTar(file).map((e) => e.name)
    // One just written may still be on its way in: it stays.
    expect(names.filter((n) => n.startsWith('media/2026-01/'))).toEqual(['media/2026-01/new.png'])
    // Files in Media stay, with their small copies.
    expect(names).toContain(kept.path)
    expect(existsSync(join(b.dataDir, `${kept.path}.thumb.webp`))).toBe(true)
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
    for (const [bytes, name] of [
      ['\0\0\0\x1cftypmif1\0\0\0\0mif1avifmiaf', 'photo.avif'],
      ['<svg xmlns="http://www.w3.org/2000/svg"/>', 'logo.svg'],
    ])
      expect((await (await sendFile(c, bytes, name)).json()).error).toBe(
        `${name}: only JPEG, PNG, GIF, WebP, MP4, MOV and WebM files are supported. Convert it first, or add it from your device in Wingpost, which converts it.`,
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

/** EXIF (big-endian TIFF) that says where the photo was taken: 51° 30' 2" N. */
function gpsTiff() {
  const b = Buffer.alloc(80)
  b.write('MM', 0, 'latin1')
  b.writeUInt16BE(42, 2)
  b.writeUInt32BE(8, 4)
  // IFD0: one entry, GPSInfo, pointing at the GPS IFD at 26.
  b.writeUInt16BE(1, 8)
  b.writeUInt16BE(0x8825, 10)
  b.writeUInt16BE(4, 12)
  b.writeUInt32BE(1, 14)
  b.writeUInt32BE(26, 18)
  b.writeUInt32BE(0, 22)
  // GPS IFD: latitude ref N, latitude 51/1 30/1 2/1.
  b.writeUInt16BE(2, 26)
  b.writeUInt16BE(1, 28)
  b.writeUInt16BE(2, 30)
  b.writeUInt32BE(2, 32)
  b.write('N\0', 36, 'latin1')
  b.writeUInt16BE(2, 40)
  b.writeUInt16BE(5, 42)
  b.writeUInt32BE(3, 44)
  b.writeUInt32BE(56, 48)
  b.writeUInt32BE(0, 52)
  for (const [i, v] of [51, 30, 2].entries()) {
    b.writeUInt32BE(v, 56 + i * 8)
    b.writeUInt32BE(1, 60 + i * 8)
  }
  return b
}

/** A WebP photo with EXIF, as some phones and apps save them. */
async function webpWithExif(w: number, h: number) {
  const simple = Buffer.from(await new Bun.Image(photo(w, h)).webp().bytes())
  const vp8 = simple.subarray(12) // the 'VP8 ' chunk
  const exif = gpsTiff()
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8)
    head.write(type, 0, 'latin1')
    head.writeUInt32LE(data.length, 4)
    return Buffer.concat([head, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)])
  }
  const x = Buffer.alloc(10)
  x[0] = 0x08 // has EXIF
  x.writeUIntLE(w - 1, 4, 3)
  x.writeUIntLE(h - 1, 7, 3)
  const body = Buffer.concat([Buffer.from('WEBP'), chunk('VP8X', x), vp8, chunk('EXIF', exif)])
  const head = Buffer.alloc(8)
  head.write('RIFF', 0, 'latin1')
  head.writeUInt32LE(body.length, 4)
  return Buffer.concat([head, body])
}

/** Where a photo was taken as Lightroom and Photoshop write it: in words. */
const XMP = '<x exif:GPSLatitude="51,30.03N" exif:GPSLongitude="0,7.5W" a="b"/>'

/** A PNG photo with an eXIf chunk, and words. */
function pngWithExif(w: number, h: number) {
  const png = photo(w, h)
  const chunk = (type: string, data: Buffer) => {
    const b = Buffer.alloc(12 + data.length)
    b.writeUInt32BE(data.length)
    b.write(type, 4, 'latin1')
    data.copy(b, 8)
    b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length)
    return b
  }
  // After the signature (8) and IHDR (25).
  const words = Buffer.from(`XML:com.adobe.xmp\0\0\0\0\0${XMP}`)
  return Buffer.concat([
    png.subarray(0, 33),
    chunk('eXIf', gpsTiff()),
    chunk('iTXt', words),
    png.subarray(33),
  ])
}

describe('where a photo was taken', () => {
  test('no photo says where it was taken, in Wingpost or in a preview you share', async () => {
    const jpg = Buffer.from(await (await phonePhoto()).arrayBuffer())
    // Saved by Lightroom.
    const note = Buffer.concat([Buffer.from('\xff\xe1\0\x58Exif\0\0', 'latin1'), gpsTiff()])
    const words = Buffer.from(XMP)
    const xmp = Buffer.concat([Buffer.from([0xff, 0xe1, 0, words.length + 2]), words])
    const at = 4 + jpg.readUInt16BE(4) // after the note that turns it
    // Another before it makes no sense: its list lies past the end.
    const damaged = Buffer.from('\xff\xe1\0\x10Exif\0\0MM\0*\xff\xff\xff\xff', 'latin1')
    const jpeg = Buffer.concat([jpg.subarray(0, at), damaged, note, xmp, jpg.subarray(at)])
    for (const [bytes, name] of [
      [jpeg, 'IMG_0005.jpg'],
      [await webpWithExif(300, 200), 'IMG_0006.webp'],
      [pngWithExif(300, 200), 'IMG_0007.png'],
    ] as const) {
      const m = await upload(c, bytes, name)
      const p = await c.ok('posts.save', {
        channels: ['x'],
        text: 'Look',
        media: [{ id: m.id }],
        action: 'draft',
      })
      const { link } = await c.ok('posts.share', { id: p.id, on: true })
      const { posts } = await client(s.base).ok('posts.shared', {
        key: new URL(link).pathname.replace('/p/', ''),
      })
      for (const kept of [
        await c.fetch(m.path),
        await fetch(new URL(posts[0].post.media[0].path, s.base)),
      ]) {
        const now = Buffer.from(await kept.arrayBuffer())
        expect(now.length).toBe(bytes.length)
        // The degrees, minutes and seconds.
        expect(bytes.includes(gpsTiff().subarray(56))).toBe(true)
        expect(now.includes(gpsTiff().subarray(56))).toBe(false)
        // North or south, and that there is a place at all.
        expect(now.includes(gpsTiff().subarray(26, 56))).toBe(false)
        expect(now.includes('51,30.03N')).toBe(false)
        // It is still a photo to read, and one that a phone turned stays so.
        const size =
          m.mime === 'image/jpeg' ? { width: 200, height: 300 } : { width: 300, height: 200 }
        expect(await new Bun.Image(now).metadata()).toMatchObject(size)
        // Each part of a PNG ends with a sum of what is in it: strict readers refuse a wrong one.
        for (const part of ['eXIf', 'iTXt'].map((x) => now.indexOf(x)).filter((x) => x > 0)) {
          const end = part + 4 + now.readUInt32BE(part - 4)
          expect(now.readUInt32BE(end)).toBe(crc32(now.subarray(part, end)))
        }
      }
    }
  })

  test('the seconds of video and sound Android keeps behind a photo are gone', async () => {
    const jpg = Buffer.from(await (await phonePhoto()).arrayBuffer())
    const words = Buffer.from('<x GCamera:MotionPhoto="1"/>')
    const xmp = Buffer.concat([Buffer.from([0xff, 0xe1, 0, words.length + 2]), words])
    const at = 4 + jpg.readUInt16BE(4)
    const pixel = Buffer.concat([jpg.subarray(0, at), xmp, jpg.subarray(at)])
    for (const [photo, name] of [
      [pixel, 'PXL_1.MP.jpg'],
      // Samsung: only a list at the end says so.
      [jpg, '20261229_1.jpg'],
    ] as const) {
      const bytes = Buffer.concat([photo, mp4(2), Buffer.from('SEFT')])
      const m = await upload(c, bytes, name)
      expect(m).toMatchObject({ size: photo.length, width: 200, height: 300 })
      const kept = Buffer.from(await (await c.fetch(m.path)).arrayBuffer())
      expect(kept.equals(photo)).toBe(true)
    }
  })

  test('a WebP or PNG photo reaches Bluesky without the EXIF that says where it was taken', async () => {
    // As a JPEG does (publish-a-post): Bluesky keeps and serves the file as it is.
    for (const [bytes, name] of [
      [await webpWithExif(300, 200), 'IMG_0001.webp'],
      [pngWithExif(300, 200), 'IMG_0002.png'],
    ] as const) {
      expect(Buffer.from(bytes).includes(gpsTiff())).toBe(true)
      const m = await upload(c, bytes, name)
      up.clear()
      const p = await c.ok('posts.save', {
        channels: ['bluesky'],
        text: 'From my phone',
        media: [{ id: m.id }],
        action: 'now',
      })
      await waitForPost(c, p.id, 'published')
      const sent: Uint8Array = up.find((x) => x.path.endsWith('uploadBlob'))[0].body
      expect(Buffer.from(sent).includes(gpsTiff())).toBe(false)
      // It stays the type it was, so see-through parts do not turn black.
      expect((await new Bun.Image(sent).metadata()).format).toBe(name.split('.')[1] as 'png')
    }
  })
})

/** A video `bytes` long in all, its header first, as it is saved for the web. */
function video(seconds: number, bytes: number) {
  const box = (type: string, ...parts: Buffer[]) => {
    const body = Buffer.concat(parts)
    const head = Buffer.alloc(8)
    head.writeUInt32BE(8 + body.length)
    head.write(type, 4, 'latin1')
    return Buffer.concat([head, body])
  }
  const mvhd = Buffer.alloc(100)
  mvhd.writeUInt32BE(600, 12)
  mvhd.writeUInt32BE(Math.round(seconds * 600), 16)
  const tkhd = Buffer.alloc(84)
  tkhd.writeInt32BE(0x10000, 40)
  tkhd.writeInt32BE(0x10000, 56)
  tkhd.writeUInt32BE(1280 * 65536, 76)
  tkhd.writeUInt32BE(720 * 65536, 80)
  const head = Buffer.concat([
    box('ftyp', Buffer.from('isom\0\0\0\0')),
    box('moov', box('mvhd', mvhd), box('trak', box('tkhd', tkhd))),
  ])
  const mdat = Buffer.alloc(8)
  mdat.writeUInt32BE(bytes - head.length)
  mdat.write('mdat', 4, 'latin1')
  return new Blob([head, mdat, new Uint8Array(bytes - head.length - 8)])
}

describe('the Media page says what the limits count', () => {
  let browser: Browser
  let page: Page
  beforeAll(async () => {
    await c.ok('settings.finishSetup')
    browser = await launch()
    page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await page.goto(s.base)
    await page.getByRole('button', { name: 'Full', exact: true }).click()
    await page.locator('#code-in').fill(await s.code('full', 'Browser'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await page.locator('#code-in').waitFor({ state: 'hidden' })
  })
  afterAll(async () => {
    await browser?.close()
  })
  /** Opens a file on the Media page and returns what its details say for `what` (Size, Length). */
  async function detail(name: string, what: string) {
    await page.goto(s.base + 'media')
    await page.locator('.mtile', { hasText: name }).click()
    const side = page.getByRole('complementary', { name: 'File details' })
    await side.locator('.med-name', { hasText: name }).waitFor()
    return side
      .locator('dt', { hasText: what })
      .locator('xpath=following-sibling::dd[1]')
      .innerText()
  }
  const check = async (ch: string, id: string) =>
    (await c.ok('posts.check', { channels: [ch], text: 'Clip', media: [{ id }], action: 'draft' }))
      .problems as string[]

  test('a video Telegram refuses as larger than 50 MB shows as larger than 50 MB', async () => {
    await connectTelegram(c)
    // 52,000,000 bytes: a MB is 1,000,000 bytes, as the channel limits count it.
    const m = await upload(c, video(30, 52_000_000), 'clip.mp4')
    expect(await check('telegram', m.id)).toContain(
      'clip.mp4 is larger than 50 MB, the Telegram limit.',
    )
    expect(await detail('clip.mp4', 'Size')).toBe('52.0 MB')
    expect(await page.locator('.mtile', { hasText: 'clip.mp4' }).innerText()).toContain('52.0 MB')
  })

  test('a video too large for LinkedIn can still go to YouTube and X', async () => {
    await connectYouTube(c)
    await connectLinkedIn(c)
    const m = await upload(c, mp4(600, { width: 1920, height: 1080 }, 600_000_000), 'talk.mp4')
    expect(await check('linkedin', m.id)).toContain(
      'talk.mp4 is larger than 500 MB, the LinkedIn limit.',
    )
    for (const ch of ['youtube', 'x']) expect(await check(ch, m.id)).toEqual([])
    await c.ok('media.remove', { id: m.id })
  })

  test('a video as an iPhone films it is told of at once for X, which does not take it', async () => {
    const size = { width: 1080, height: 1920, turned: true }
    const film = await upload(c, mp4(9, { ...size, format: 'hvc1' }), 'IMG_1.MOV')
    expect(await check('x', film.id)).toEqual([
      'IMG_1.MOV is in HEVC, as iPhones and Macs film, which X does not take. Save it again as MP4 (H.264).',
    ])
    expect(await check('facebook', film.id)).toEqual([])
    const again = await upload(c, mp4(9, size), 'IMG_1.mp4')
    expect(await check('x', again.id)).toEqual([])
    for (const { id } of [film, again]) await c.ok('media.remove', { id })
  })

  test("a video's length is rounded up, as the limits count it", async () => {
    await connectLinkedIn(c)
    // 2.6 s: LinkedIn takes 3 s or more. 1200.4 s: X takes up to 20:00.
    const short = await upload(c, mp4(2.6), 'short.mp4')
    const long = await upload(c, mp4(1200.4), 'twenty.mp4')
    expect(await check('linkedin', short.id)).toContain(
      'short.mp4 is 2.6 s long; LinkedIn takes videos of 3 s or more.',
    )
    expect(await check('x', long.id)).toContain(
      'twenty.mp4 is 20:01 long; X takes videos up to 20:00.',
    )
    expect(await detail('twenty.mp4', 'Length')).toBe('20:01')
  })

  test('a Draft session, which cannot delete, is not told how deleting works', async () => {
    const m = await upload(c, photo(40, 40), 'cover.png')
    await c.ok('posts.save', {
      channels: ['x'],
      text: 'Soon',
      media: [{ id: m.id }],
      action: 'draft',
    })
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    const drafter = await ctx.newPage()
    try {
      await drafter.goto(s.base)
      await drafter.getByRole('button', { name: 'Draft', exact: true }).click()
      await drafter.locator('#code-in').fill(await s.code('draft', 'Helper'))
      await drafter.getByRole('button', { name: 'Unlock workspace' }).click()
      await drafter.locator('#code-in').waitFor({ state: 'hidden' })
      await drafter.goto(s.base + 'media')
      await drafter.locator('.mtile', { hasText: 'cover.png' }).click()
      const side = drafter.getByRole('complementary', { name: 'File details' })
      await side.locator('.med-name', { hasText: 'cover.png' }).waitFor()
      expect(await side.getByRole('button', { name: 'Delete' }).count()).toBe(0)
      expect(await side.innerText()).not.toContain('Deleting it')
    } finally {
      await ctx.close()
    }
  })
})

/** A PNG header only, saying it is w x h pixels: a few bytes on disk. */
function pngHead(w: number, h: number) {
  const ihdr = Buffer.alloc(17)
  ihdr.write('IHDR')
  ihdr.writeUInt32BE(w, 4)
  ihdr.writeUInt32BE(h, 8)
  ihdr.set([8, 2], 12)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(ihdr))
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]
  return Buffer.concat([Buffer.from(sig), ihdr, crc])
}

describe('alt text in the media library', () => {
  test('alt text of only spaces counts as no alt text, in Media and where the post goes', async () => {
    // Typed in Media: the composer already calls a blank one missing.
    const m = await uploadPng(c, 'blank-alt.png', 'A dot')
    expect((await c.ok('media.setAlt', { id: m.id, alt: '   \n ' })).alt).toBe('')
    // Sent with the upload (an agent, the API).
    const sent = await (await sendFile(c, PNG, 'blank-upload.png', '   ')).json()
    expect(sent.alt).toBe('')
    const listed = (await c.ok('media.list')).items.filter((x: any) =>
      ['blank-alt.png', 'blank-upload.png'].includes(x.name),
    )
    expect(listed.map((x: any) => x.alt)).toEqual(['', ''])
    // Bluesky shows an ALT badge for any alt text: a blank one would say nothing.
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Blank alt',
      media: [{ id: m.id }],
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    const rec = up
      .find((x) => x.path.endsWith('createRecord'))
      .map((x) => x.body.record)
      .find((r) => r.text === 'Blank alt')
    expect(rec.embed.images[0].alt).toBe('')
  })

  test('alt text an agent sends with a file has the same limit as alt text typed in Media', async () => {
    // 1,000 emoji: 1,000 characters, within the 1,500 Media takes.
    const alt = '🐶'.repeat(1000)
    const m = await uploadPng(c, 'emoji-alt.png', '')
    expect((await c.ok('media.setAlt', { id: m.id, alt })).alt).toBe(alt)
    const token = (await c.ok('tokens.create', { name: 'Uploader', scope: 'draft' })).token
    const agent = mcpClient(s.base, token)
    const r = (
      await agent('tools/call', {
        name: 'upload_media',
        arguments: { name: 'dog.png', data_base64: PNG.toString('base64'), alt },
      })
    ).body.result
    expect(r.content[0].text).not.toContain('Alt text takes at most')
    expect(r.isError).toBeFalsy()
  })
})

describe('odd photos', () => {
  test('a photo too large to open says how large it is, not that it is damaged', async () => {
    // 30000 x 10000: a stitched panorama of 300 megapixels.
    const r = await sendFile(c, pngHead(30000, 10000), 'panorama.png')
    expect(r.status).toBe(400)
    expect((await r.json()).error).toBe(
      'panorama.png is 30000 × 10000 pixels; the most is 60 megapixels. Save a smaller copy first.',
    )
  })
})
