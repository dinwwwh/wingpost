// A song from Instagram's library on a video, for accounts connected through Facebook.
import { describe, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagram,
  connectInstagramFb,
  connectZernio,
  FILM,
  mcpClient,
  signIn,
  upload,
  uploadMp4,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()
/** A film with sound. FILM has none. */
const SOUND = Bun.file(new URL('minute-film.mp4', import.meta.url))

let c: Client
const ready = async () => {
  if (c) return c
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectInstagramFb(c)
  await c.ok('settings.finishSetup')
  // Instagram fetches the files itself.
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  return c
}
const send = async (post: object) => {
  const c = await ready()
  const p = await c.ok('posts.save', { action: 'now', ...post })
  return waitForPost(c, p.id, 'published')
}
const PAPER = { id: '1700001', title: 'Morning Paper', artist: 'The Inks' }

describe('music on a reel', () => {
  test('a song is found by its title, and goes out with the video on Instagram only', async () => {
    const c = await ready()
    const find = (words: string) => c.ok('posts.music', { channel: 'instagram-fb', words })
    expect(await find('')).toHaveLength(2)
    expect(await find(' morning ')).toEqual([{ ...PAPER, seconds: 183 }])

    const clip = await upload(c, SOUND, 'sound.mp4')
    const post = { text: 'With a song', media: [{ id: clip.id }], music: PAPER }
    const out = await send({ ...post, channels: ['instagram-fb', 'x'] })
    expect(out.targets.map((t: any) => t.error)).toEqual([null, null])
    const asked = () => JSON.parse(up.state.igFbContainers.at(-1).audio_configuration)
    expect(asked()).toEqual({ audio_id: PAPER.id, audio_volume: 100, video_volume: 100 })

    await send({ ...post, channels: ['instagram-fb'], music: { ...PAPER, only: true } })
    expect(asked()).toEqual({ audio_id: PAPER.id, audio_volume: 100, video_volume: 1 })
    // Beside a video without sound, Instagram takes a song only with its volume at 0.
    const still = await upload(c, FILM, 'still.mp4')
    await send({ ...post, media: [{ id: still.id }], channels: ['instagram-fb'] })
    expect(asked()).toEqual({ audio_id: PAPER.id, audio_volume: 100, video_volume: 0 })
    await send({ ...post, channels: ['instagram-fb'], music: null })
    expect(up.state.igFbContainers.at(-1).audio_configuration).toBeUndefined()
  })

  test('through Zernio it goes out too, but not with an older Instagram app', async () => {
    const c = await ready()
    up.state.zAccounts.push({ ...up.state.zAccounts[0], id: 'zig', platform: 'instagram' })
    await connectZernio(c, 'zernio-instagram')
    await connectInstagram(c)
    const list = await c.ok('posts.music', { channel: 'zernio-instagram', words: '' })
    expect(list[0]).toEqual({ ...PAPER, seconds: 183 })
    const clip = await uploadMp4(c)
    await send({
      channels: ['zernio-instagram', 'instagram'],
      text: 'Through Zernio',
      media: [{ id: clip.id }],
      music: { ...PAPER, only: true },
    })
    expect(up.state.zPosts.at(-1).platforms[0].platformOptions).toEqual({
      audioConfiguration: { audioId: PAPER.id, videoVolume: 0 },
    })
    for (const [media, videoVolume] of [
      [await upload(c, SOUND, 'sound.mp4'), 100],
      [clip, 0],
    ]) {
      await send({
        channels: ['zernio-instagram'],
        text: 'Both sounds',
        media: [{ id: media.id }],
        music: PAPER,
      })
      expect(up.state.zPosts.at(-1).platforms[0].platformOptions).toEqual({
        audioConfiguration: { audioId: PAPER.id, videoVolume },
      })
    }
    expect(up.state.igContainers[up.state.igPosts[0].container].audio_configuration).toBeUndefined()
    const no = await c.call('posts.music', { channel: 'instagram', words: '' })
    expect(JSON.stringify(no)).toContain('takes no music')
    await c.ok('channels.remove', { id: 'zernio-instagram' })
    await c.ok('channels.remove', { id: 'instagram' })
  })

  test('it needs one video', async () => {
    const c = await ready()
    const png = await uploadPng(c, 'still.png')
    const clip = await uploadMp4(c)
    const problems = async (post: object) =>
      (
        await c.ok('posts.check', {
          channels: ['instagram-fb'],
          text: 'Hi',
          music: PAPER,
          action: 'now',
          ...post,
        })
      ).problems
    const needs = 'Music needs one video and no other file, and is not for a story.'
    expect(await problems({ media: [{ id: png.id }] })).toEqual([needs])
    expect(await problems({ media: [{ id: clip.id }, { id: png.id }] })).toEqual([needs])
    expect(await problems({ media: [{ id: clip.id }], story: true })).toEqual([needs])
    expect(await problems({ media: [{ id: clip.id }], trial: true })).toEqual([])
    // Nothing to do with a post that does not go to Instagram.
    expect(await problems({ channels: ['x'], media: [{ id: png.id }] })).toEqual([])
  })

  test('a song can be heard first, in pieces as Safari asks, and only signed in', async () => {
    const c = await ready()
    const hear = (id: string, headers: Record<string, string> = {}) =>
      fetch(`${s.base}api/song?channel=instagram-fb&id=${id}`, { headers })
    const cookie = { cookie: c.cookie }
    up.clear()
    // It did not come: the next click asks for it again.
    up.fail['files.example/song.wav'] = { status: 503, body: {} }
    expect((await hear(PAPER.id, cookie)).status).toBe(400)
    const whole = await hear(PAPER.id, cookie)
    expect([whole.status, whole.headers.get('content-type')]).toEqual([200, 'audio/wav'])
    expect((await whole.arrayBuffer()).byteLength).toBe(up.state.song.length)
    const first = await hear(PAPER.id, { ...cookie, range: 'bytes=0-1' })
    expect([first.status, first.headers.get('content-range')]).toEqual([
      206,
      `bytes 0-1/${up.state.song.length}`,
    ])
    expect(await first.text()).toBe('RI')
    const rest = await hear(PAPER.id, { ...cookie, range: 'bytes=44-' })
    expect((await rest.arrayBuffer()).byteLength).toBe(up.state.song.length - 44)
    expect(up.find((x) => x.path === '/song.wav')).toHaveLength(2)
    expect((await hear(PAPER.id)).status).toBe(401)
    const none = await hear('1700002', cookie)
    expect([none.status, (await none.json()).error]).toEqual([
      400,
      'This song can only be heard in the app.',
    ])
  })

  test('when Instagram asks to wait, it is not asked again at once', async () => {
    const c = await ready()
    const find = () => c.call('posts.music', { channel: 'instagram-fb', words: '' })
    up.fail['audio'] = { status: 429, body: {} }
    expect((await find()).error).not.toBeNull()
    up.clear()
    expect((await find()).error.message).toBe('Instagram asked to wait. Try again in some minutes.')
    expect(up.find(() => true)).toEqual([])
    // Test asks again at once.
    await c.ok('channels.test', { id: 'instagram-fb' })
    expect((await find()).data).toHaveLength(2)
  })

  test('an AI agent finds a song and puts it on a post, and an edit keeps it', async () => {
    const c = await ready()
    const clip = await uploadMp4(c)
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const list: any[] = await tool('list_channels', {})
    const [channel] = list.filter((x) => x.options?.includes('instagram_music')).map((x) => x.id)
    expect(channel).toBe('instagram-fb')
    const [song] = await tool('find_music', { channel, words: 'ferry' })
    expect(song).toEqual({ id: '1700002', title: 'Slow Ferry', artist: 'Harbour', seconds: 65 })
    const draft = await tool('create_draft', {
      channels: [channel],
      text: 'A try',
      media_ids: [clip.id],
      instagram_music: song,
    })
    const kept = { id: '1700002', title: 'Slow Ferry', artist: 'Harbour', only: false }
    expect(draft.instagram_music).toEqual(kept)
    const edited = await tool('update_post', { id: draft.id, text: 'Another try' })
    expect(edited.instagram_music).toEqual(kept)
    const off = await tool('update_post', { id: draft.id, instagram_music: null })
    expect(off.instagram_music).toBeUndefined()
  })

  test('in the composer you listen to a song, pick it, and see it on the reel', async () => {
    await ready()
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Notebook')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('Sailing home')
    await dialog.getByRole('button', { name: 'More options' }).click()
    const offer = dialog.getByRole('button', { name: 'Music on Instagram', exact: true })
    expect(await offer.count()).toBe(0)
    await dialog
      .locator('input[type=file]')
      .first()
      .setInputFiles({ name: 'sea.mp4', mimeType: 'video/mp4', buffer: Buffer.from(FILM) })
    await offer.click()
    const songs = dialog.getByRole('list', { name: 'Trending songs' })
    await see(songs.getByText('Morning Paper · The Inks'))
    await songs.getByText('Slow Ferry').scrollIntoViewIfNeeded()
    await shot(page, '06n-music')
    await songs.getByRole('button', { name: 'Listen to Morning Paper' }).click()
    // It stops by itself at its end.
    await see(songs.getByRole('button', { name: 'Stop Morning Paper' }))
    await see(songs.getByRole('button', { name: 'Listen to Morning Paper' }))

    await dialog.getByLabel('Find a song').fill('nothing like it')
    await see(dialog.getByText('No song found.'))
    await dialog.getByLabel('Find a song').fill('ferry')
    const found = dialog.getByRole('list', { name: 'Songs found' })
    await found.getByRole('button', { name: 'Slow Ferry · Harbour' }).click()
    await see(dialog.locator('.pvi-song'), 'Slow Ferry · Harbour')
    await dialog.getByRole('switch', { name: 'Leave out the sound' }).click()
    await shot(page, '06n-music-picked')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    await see(page.locator('.toast'), 'Draft saved')

    await page.goto(s.base + 'queue?filter=draft')
    await page.locator('.qrow', { hasText: 'Sailing home' }).click()
    await see(dialog.locator('.song'), 'Slow Ferry · Harbour')
    expect(
      await dialog
        .getByRole('switch', { name: 'Leave out the sound' })
        .getAttribute('aria-checked'),
    ).toBe('true')
    await dialog.getByRole('button', { name: 'Change' }).click()
    await see(dialog.getByRole('list', { name: 'Trending songs' }))
    await dialog.getByRole('switch', { name: 'Music on Instagram' }).click()
    await see(offer)
    await page.close()
    expect(errors).toEqual([])
  })
})
