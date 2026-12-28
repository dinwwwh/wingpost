// One post whose photos and videos are not the same on every channel.
import { beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectDiscord,
  connectInstagram,
  mcpClient,
  mp4,
  photo as image,
  PNG,
  sendStill,
  signIn,
  upload,
  uploadMp4,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
})
/** A photo known by its alt text. */
const photo = async (alt: string) => (await uploadPng(c, `${alt}.png`, alt)).id
const records = () =>
  up
    .find((x) => x.method === 'POST' && x.path.endsWith('createRecord'))
    .map(({ body: { record } }) => [record.text, record.embed?.images?.map((i: any) => i.alt)])
/** The alt text of the photos on each post on X. */
const tweets = () => {
  const sent = up.find((x) => x.method === 'POST' && x.host.includes('x.com'))
  const alts = new Map(
    sent
      .filter((x) => x.path.endsWith('/media/metadata'))
      .map((x) => [x.body.id, x.body.metadata.alt_text.text as string]),
  )
  return sent
    .filter((x) => x.path.endsWith('/2/tweets'))
    .map((x) => [x.body.text, x.body.media?.media_ids.map((id: string) => alts.get(id))])
}

describe('other photos on one channel', () => {
  test('each channel gets its own', async () => {
    const [both, wide, tall] = await Promise.all(['both', 'wide', 'tall'].map(photo))
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Look',
      thread: ['', 'More'],
      media: [
        { id: both },
        { id: wide, skip: ['bluesky'] },
        // A thread post with only this photo is no post where it is left out.
        { id: tall, part: 1, skip: ['x'] },
      ],
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    expect(tweets()).toEqual([
      ['Look', ['both', 'wide']],
      ['More', undefined],
    ])
    expect(records()).toEqual([
      ['Look', ['both']],
      ['', ['tall']],
      ['More', undefined],
    ])
  })

  test('is checked for what each channel gets', async () => {
    const [one, clip] = [await photo('one'), (await uploadMp4(c)).id]
    const problems = async (media: object[], more: object = {}) =>
      (
        await c.ok('posts.check', {
          channels: ['x', 'bluesky'],
          text: 'Look',
          action: 'now',
          media,
          ...more,
        })
      ).problems
    expect(await problems([{ id: one }, { id: clip }])).toEqual([
      'Bluesky takes one video on its own, with no images.',
    ])
    expect(await problems([{ id: one }, { id: clip, skip: ['bluesky'] }])).toEqual([])
    expect(await problems([{ id: one, skip: ['bluesky'] }], { text: '' })).toEqual([
      'The Bluesky version is empty.',
    ])
  })

  test('a failed post keeps them when it is tried again', async () => {
    const [one, two] = await Promise.all(['one', 'two'].map(photo))
    up.clear()
    up.fail['createRecord'] = { status: 400, body: { message: 'No' }, times: 1 }
    const p = await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Again',
      media: [
        { id: one, skip: ['bluesky'] },
        { id: two, skip: ['x'] },
      ],
      action: 'now',
    })
    await waitForPost(c, p.id, 'failed')
    await c.ok('posts.retry', { id: p.id })
    await waitForPost(c, p.id, 'published')
    expect(tweets()).toEqual([['Again', ['one']]])
    expect(records().at(-1)).toEqual(['Again', ['two']])
  })

  test('an agent can leave a photo out on one channel, and see that it is', async () => {
    const { token } = await c.ok('tokens.create', { name: 'Agent', scope: 'write' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const [one, two] = await Promise.all(['one', 'two'].map(photo))
    const made = await tool('create_draft', {
      channels: ['x', 'bluesky'],
      text: 'By an agent',
      media_ids: [one, two],
      skip_media: { bluesky: [two] },
    })
    expect(made.skip_media).toEqual({ bluesky: [two] })
    // Kept by a change of something else.
    const changed = await tool('update_post', { id: made.id, text: 'Changed' })
    expect(changed.skip_media).toEqual({ bluesky: [two] })
    expect((await tool('update_post', { id: made.id, skip_media: {} })).skip_media).toBe(undefined)
  })
})

describe('in the composer', () => {
  test('what a channel has no room for is left out there in one press', async () => {
    const page = track(await browser.newPage())
    await login(page, 'full', 'Laptop')
    await page.getByRole('button', { name: 'New post' }).first().click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Facebook', exact: true }).click()
    await dialog.getByLabel('Post text').fill('A photo and a film')
    const button = dialog.getByRole('button', {
      name: 'Leave out the files Bluesky has no room for',
    })
    const png = { name: 'cake.png', mimeType: 'image/png', buffer: Buffer.from(PNG) }
    await dialog.locator('input[type=file][multiple]').setInputFiles(png)
    await see(dialog.getByLabel('Alt text for cake.png'))
    expect(await button.count()).toBe(0)
    const film = { name: 'film.mp4', mimeType: 'video/mp4', buffer: Buffer.from(mp4(3)) }
    await dialog.locator('input[type=file][accept*=video]').first().setInputFiles(film)
    await see(dialog, 'Bluesky takes one video on its own, with no images.')
    await button.scrollIntoViewIfNeeded()
    await shot(page, 'no-room')
    await button.click()
    await see(dialog.locator('.mitem', { hasText: 'cake.png' }), 'Only on X')
    await gone(button)
    await gone(dialog.locator('.err'))
    await page.close()
  })

  test('a photo is left out, put back and added on the tab of one channel', async () => {
    const page = track(await browser.newPage())
    await login(page, 'full', 'Desk')
    await page.goto(s.base)
    await page.getByRole('button', { name: 'New post' }).first().click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Facebook', exact: true }).click()
    await dialog.getByLabel('Post text').fill('From the page')
    const add = async (name: string) => {
      await dialog
        .locator('input[type=file][multiple]')
        .setInputFiles({ name: `${name}.png`, mimeType: 'image/png', buffer: Buffer.from(PNG) })
      await dialog.getByLabel(`Alt text for ${name}.png`).fill(name)
    }
    await add('both')
    await dialog.locator('.ctab', { hasText: 'Bluesky' }).click()
    await add('sky')
    await see(dialog.locator('.mitem', { hasText: 'sky.png' }), 'Only on Bluesky')
    await dialog.getByRole('button', { name: 'Leave both.png out on Bluesky' }).click()
    await see(dialog.locator('.mitem', { hasText: 'both.png' }), 'Only on X')
    await shot(page, 'other-photos-tab')
    expect(await dialog.locator('.pvm img').count()).toBe(1)
    await dialog.getByRole('button', { name: 'Put both.png on Bluesky' }).click()
    await dialog.getByRole('button', { name: 'Leave both.png out on Bluesky' }).click()
    await dialog.locator('.ctab', { hasText: 'All channels' }).click()
    await shot(page, 'other-photos-all')
    // Left out by the one channel that gets it: gone.
    await dialog.locator('.ctab', { hasText: 'Bluesky' }).click()
    await add('gone')
    await dialog.getByRole('button', { name: 'Leave gone.png out on Bluesky' }).click()
    await see(dialog.getByLabel('Alt text for sky.png'))
    expect(await dialog.locator('.mitem', { hasText: 'gone.png' }).count()).toBe(0)

    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    await see(page.locator('.toast'), 'Draft saved')
    const { id } = (await c.ok('posts.list', { status: ['draft'] })).find(
      (p: any) => p.text === 'From the page',
    )
    up.clear()
    await page.goto(`${s.base}?post=${id}`)
    await dialog.getByRole('button', { name: 'Publish now' }).click()
    await waitForPost(c, id, 'published')
    expect(tweets()).toEqual([['From the page', ['both']]])
    expect(records()).toEqual([['From the page', ['sky']]])
    expect(errors).toEqual([])
    await page.close()
  })

  test('a photo cropped on the tab of one channel stays whole on the others', async () => {
    const { id } = await upload(c, image(40, 20, false, true), 'view.png', 'A view')
    const p = await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Crop me',
      media: [{ id }],
      action: 'draft',
    })
    const page = track(await browser.newPage())
    await login(page, 'full', 'Tablet')
    await page.goto(`${s.base}?post=${p.id}`)
    const dialog = page.locator('.cm')
    await dialog.locator('.ctab', { hasText: 'Bluesky' }).click()
    await dialog.getByRole('button', { name: 'Crop view.png' }).click()
    await page
      .getByRole('dialog', { name: 'Crop photo' })
      .getByRole('button', { name: 'Crop', exact: true })
      .click()
    await see(page.getByText('Photo cropped'))
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await see(page.locator('.toast'), 'Draft saved')
    const { media } = await c.ok('posts.get', { id: p.id })
    expect(media).toHaveLength(2)
    expect(media.find((m: any) => m.id === id).skip).toEqual(['bluesky'])
    const cropped = media.find((m: any) => m.id !== id)
    expect(cropped.skip).toContain('x')
    expect(cropped.skip).not.toContain('bluesky')
    await page.close()
  })

  test('a see-through logo gets a white background for Instagram in one press', async () => {
    await connectInstagram(c)
    const { id } = await upload(c, image(40, 40, true), 'logo.png', 'Our logo')
    const p = await c.ok('posts.save', {
      channels: ['instagram'],
      text: 'New logo',
      media: [{ id }],
      action: 'draft',
    })
    const page = track(await browser.newPage())
    await login(page, 'full', 'Studio')
    await page.goto(`${s.base}?post=${p.id}`)
    const dialog = page.locator('.cm')
    await see(dialog, 'logo.png has see-through parts, which would show black on Instagram.')
    const button = dialog.getByRole('button', { name: 'Give logo.png a white background' })
    await button.scrollIntoViewIfNeeded()
    await shot(page, 'see-through')
    await button.click()
    await gone(button)
    expect(await dialog.getByLabel('Alt text for logo on white.png').inputValue()).toBe('Our logo')
    await shot(page, 'on-white')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await see(page.locator('.toast'), 'Draft saved')
    const { media } = await c.ok('posts.get', { id: p.id })
    expect(media).toMatchObject([{ name: 'logo on white.png', width: 40 }])
    // The logo itself stays in the library as it was.
    const { items } = await c.ok('media.list')
    const clear = (name: string) => items.find((m: any) => m.name === name).seeThrough
    expect([clear('logo.png'), clear('logo on white.png')]).toEqual([true, false])
    await page.close()
  })

  test('a video too large for Discord gets a copy that fits in one press', async () => {
    await connectDiscord(c)
    // Two seconds of film, made large by 26 MB that no player reads.
    const film = await Bun.file(join(import.meta.dir, 'film.mp4')).bytes()
    const rest = new Uint8Array(26_000_000)
    new DataView(rest.buffer).setUint32(0, rest.length)
    rest.set(new TextEncoder().encode('free'), 4)
    const { id } = await upload(c, new Blob([film, rest]), 'launch.mov', 'Our launch')
    await sendStill(c, id, image(64, 36), null)
    await c.ok('media.setSubtitles', {
      id,
      to: { lang: 'en', text: '1\n00:00:00,000 --> 00:00:01,000\nHello\n' },
    })
    const p = await c.ok('posts.save', {
      channels: ['bluesky', 'discord'],
      text: 'We are live',
      media: [{ id }],
      action: 'draft',
    })
    const page = track(await browser.newPage())
    await login(page, 'full', 'Studio')
    await page.goto(`${s.base}?post=${p.id}`)
    const dialog = page.locator('.cm')
    await see(dialog.getByRole('alert'), /^launch.mov is larger than 20 MB, the Discord limit.$/)
    const button = dialog.getByRole('button', {
      name: 'Make a copy of launch.mov that fits Discord',
    })
    await button.scrollIntoViewIfNeeded()
    await shot(page, 'too-large')
    await button.click()
    await gone(dialog.getByText('the Discord limit'))
    await shot(page, 'smaller-copy')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await see(page.locator('.toast'), 'Draft saved')
    const { media } = await c.ok('posts.get', { id: p.id })
    expect(media).toMatchObject([
      { id, name: 'launch.mov', skip: ['discord'] },
      { name: 'launch for Discord.mp4', alt: 'Our launch', width: 320, height: 180 },
    ])
    const [, copy] = media
    expect(copy.skip).toContain('bluesky')
    expect(copy.skip).not.toContain('discord')
    // It has the cover and subtitles of the video.
    expect(copy.subtitlesIn).toBe('en')
    expect(copy.coverPhoto).toBeTruthy()
    const { items } = await c.ok('media.list')
    const { size, seconds } = items.find((m: any) => m.id === copy.id)
    expect(size).toBeLessThan(2_000_000)
    expect(seconds).toBeCloseTo(2, 0)
    await page.close()
  })

  test('a GIF goes to Bluesky as a video, and stays a GIF on X', async () => {
    const wave = Bun.file(join(import.meta.dir, 'wave.gif'))
    const { id } = await upload(c, wave, 'wave.gif', 'Hello')
    const p = await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Hello there',
      media: [{ id }],
      action: 'draft',
    })
    const page = track(await browser.newPage())
    await login(page, 'full', 'Studio')
    await page.goto(`${s.base}?post=${p.id}`)
    const dialog = page.locator('.cm')
    await see(dialog, 'wave.gif: Bluesky takes only JPEG, PNG or WebP images.')
    await dialog.getByRole('button', { name: 'Make a video of wave.gif for Bluesky' }).click()
    await gone(dialog.getByText('Bluesky takes only'))
    await shot(page, 'gif-as-video')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await see(page.locator('.toast'), 'Draft saved')
    const { media } = await c.ok('posts.get', { id: p.id })
    expect(media).toMatchObject([
      { id, kind: 'image', skip: ['bluesky'] },
      { kind: 'video', name: 'wave for Bluesky.mp4', alt: 'Hello', width: 122, height: 82 },
    ])
    expect(media[1].skip).not.toContain('bluesky')
    // Played three times: Instagram takes no video shorter than three seconds.
    const { items } = await c.ok('media.list')
    expect(items.find((m: any) => m.id === media[1].id).seconds).toBeCloseTo(3, 1)
    await page.close()
  })

  test('a GIF that would stand still on Facebook can go there as a video', async () => {
    const { id } = await upload(c, Bun.file(join(import.meta.dir, 'wave.gif')), 'party.gif')
    const p = await c.ok('posts.save', {
      channels: ['x', 'facebook'],
      text: 'Party',
      media: [{ id }],
      action: 'draft',
    })
    const page = track(await browser.newPage())
    // As in Safari before 27.3, which cannot take a GIF apart by itself.
    await page.addInitScript(() => delete (window as any).ImageDecoder)
    await login(page, 'full', 'Studio')
    await page.goto(`${s.base}?post=${p.id}`)
    const dialog = page.locator('.cm')
    const note = dialog.getByText('Facebook shows party.gif as a still picture.')
    await see(note)
    // Nothing stops the post.
    expect(await dialog.getByRole('alert').count()).toBe(0)
    await shot(page, 'still-gif')
    await dialog.getByRole('button', { name: 'Make a video of party.gif for Facebook' }).click()
    await gone(note)
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await see(page.locator('.toast'), 'Draft saved')
    const { media } = await c.ok('posts.get', { id: p.id })
    expect(media).toMatchObject([{ id, skip: ['facebook'] }, { name: 'party for Facebook.mp4' }])
    await page.close()
  })

  test('a browser that cannot read a video says where a copy of it can be made', async () => {
    const { id } = await upload(
      c,
      mp4(5, { width: 1920, height: 1080, format: 'hvc1' }),
      'IMG_1.MOV',
    )
    const p = await c.ok('posts.save', {
      channels: ['x'],
      text: 'From my iPhone',
      media: [{ id }],
      action: 'draft',
    })
    const page = track(await browser.newPage())
    await login(page, 'full', 'Studio')
    await page.goto(`${s.base}?post=${p.id}`)
    const dialog = page.locator('.cm')
    await dialog.getByRole('button', { name: 'Make a copy of IMG_1.MOV that fits X' }).click()
    await see(page.locator('.toast'), 'This browser cannot read IMG_1.MOV.')
    await page.close()
  })
})
