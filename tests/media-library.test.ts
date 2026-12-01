import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

import {
  client,
  connectAll,
  phonePhoto,
  photo,
  type Server,
  signIn,
  startServer,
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
    const fd = new FormData()
    fd.append('file', new File([photo(1500, 1000)], 'wide.png', { type: 'image/png' }))
    const [m] = await (await c.fetch('api/media', { method: 'POST', body: fd })).json()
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
    const gif = new FormData()
    gif.append(
      'file',
      new File([new TextEncoder().encode('GIF89a\x01\0\x01\0\0\0\0;')], 'move.gif'),
    )
    const [g] = await (await c.fetch('api/media', { method: 'POST', body: gif })).json()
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
    // Bun reads a part's type from its file name, so an HTML name never passes as an image.
    const b = '----wpboundary'
    const body = `--${b}\r\nContent-Disposition: form-data; name="file"; filename="evil.html"\r\nContent-Type: image/png\r\n\r\n<script></script>\r\n--${b}--\r\n`
    expect(
      (
        await c.fetch('api/media', {
          method: 'POST',
          body,
          headers: { 'content-type': `multipart/form-data; boundary=${b}` },
        })
      ).status,
    ).toBe(400)
    // An iPhone photo (HEIC) starts like an MP4, but is no video: it is refused, with what is taken.
    const heic = new FormData()
    const head = new TextEncoder().encode('\0\0\0\x18ftypheic\0\0\0\0mif1heic')
    heic.append('file', new File([head], 'IMG_0001.HEIC'))
    const refused = await c.fetch('api/media', { method: 'POST', body: heic })
    expect(refused.status).toBe(400)
    expect((await refused.json()).error).toBe(
      'IMG_0001.HEIC: only JPEG, PNG, GIF, WebP, MP4, MOV and WebM files are supported.',
    )
    // A cut-off image is still taken, just without its size.
    const fd = new FormData()
    fd.append(
      'file',
      new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0])], 'cut.png'),
    )
    const [cut] = await (await c.fetch('api/media', { method: 'POST', body: fd })).json()
    expect(cut).toMatchObject({ name: 'cut.png', width: null })
    // A phone photo taken upright is stored on its side with an EXIF note to turn it: its size is
    // the turned one, so Bluesky frames it upright.
    const upright = new FormData()
    upright.append('file', new File([await phonePhoto()], 'IMG_0002.jpg'))
    const [tall] = await (await c.fetch('api/media', { method: 'POST', body: upright })).json()
    expect(tall).toMatchObject({ width: 200, height: 300 })
    // Missing files and paths outside the media folder are 404, never a server error.
    expect((await c.fetch('media/2020-01/nothing.png')).status).toBe(404)
    expect((await c.fetch('media/..%2Fsecret.key')).status).toBe(404)
    expect((await client(s.base).fetch(m.path)).status).toBe(401)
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
