// Cutting a video to the part that goes out, in the composer and in Media.
import { beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { browser, gone, login, openBrowser, s, see, shot, track } from './browser'
import { type Client, connectAll, signIn, upload } from './harness'

openBrowser()

let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
})
const film = (name: string) => Bun.file(join(import.meta.dir, name))
const inLibrary = async (id: string) =>
  (await c.ok('media.list')).items.find((m: any) => m.id === id)
async function draft(channels: string[], id: string, more = {}) {
  const p = await c.ok('posts.save', {
    channels,
    text: 'Our launch, the short version',
    media: [{ id }],
    action: 'draft',
    ...more,
  })
  const page = track(await browser.newPage())
  await login(page, 'full', 'Studio')
  await page.goto(`${s.base}?post=${p.id}`)
  return { p, page, dialog: page.locator('.cm').first() }
}

describe('in the composer', () => {
  test('a video too long for Bluesky is cut for Bluesky alone', async () => {
    const { id } = await upload(c, film('long-film.mp4'), 'talk.mp4', 'Our talk')
    const { p, page, dialog } = await draft(['x', 'bluesky'], id)
    await see(dialog, 'talk.mp4 is 10:30 long; Bluesky takes videos up to 10:00.')
    await dialog.getByRole('button', { name: 'Cut talk.mp4 for Bluesky' }).click()
    const cut = page.getByRole('dialog', { name: 'Cut video' })
    // As much as Bluesky takes is picked already.
    await see(cut, 'Keeps 10:00 of 10:30. Bluesky takes up to 10:00.')
    const button = cut.getByRole('button', { name: 'Cut', exact: true })
    // The moment the video is at becomes the start or the end; one that passes the other moves it.
    const at = (seconds: number) =>
      cut.locator('video').evaluate((v: HTMLVideoElement, to) => void (v.currentTime = to), seconds)
    await at(3)
    await cut.getByRole('button', { name: 'End here' }).click()
    await see(cut, 'Keeps 0:03 of 10:30.')
    await at(5)
    await cut.getByRole('button', { name: 'Start here' }).click()
    await see(cut, 'Keeps 10:00 of 10:30.')
    expect(await cut.getByLabel(/^End/).getAttribute('aria-valuetext')).toBe('10:05')
    await cut.getByLabel(/^End/).fill('620')
    expect(await button.isDisabled()).toBe(true)
    await cut.getByLabel(/^Start/).fill('60')
    await see(cut, 'Keeps 9:20 of 10:30.')
    await shot(page, 'cut-video')
    await button.click()
    await see(page.getByText('Video cut'))
    await gone(cut)
    await gone(dialog.getByText('Bluesky takes videos up to'))
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await see(page.locator('.toast'), 'Draft saved')
    const { media } = await c.ok('posts.get', { id: p.id })
    expect(media).toMatchObject([
      { id, skip: ['bluesky'] },
      { name: 'talk cut.mp4', alt: 'Our talk' },
    ])
    expect(media[1].skip).not.toContain('bluesky')
    // It shows a picture every two seconds.
    expect(Math.abs((await inLibrary(media[1].id)).seconds - 560)).toBeLessThan(3)
    await page.close()
  })

  test('a cut as long as a story may be is not too long', async () => {
    const { id } = await upload(c, film('minute-film.mp4'), 'tour.mp4')
    const { p, page, dialog } = await draft(['facebook'], id, { story: true })
    await dialog.getByRole('button', { name: 'Cut tour.mp4 for Facebook' }).click()
    const cut = page.getByRole('dialog', { name: 'Cut video' })
    await cut.getByLabel(/^End/).fill('1')
    await cut.getByLabel(/^Start/).fill('3.3')
    await see(cut, 'Keeps 1:00 of 1:04.')
    await cut.getByRole('button', { name: 'Cut', exact: true }).click()
    // Says why, should it fail.
    expect(await page.locator('.toast').first().innerText()).toBe('Video cut')
    await gone(cut)
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await see(page.locator('.toast'), 'Draft saved')
    const { media } = await c.ok('posts.get', { id: p.id })
    expect(media[0].name).toBe('tour cut.mp4')
    const { seconds } = await inLibrary(media[0].id)
    expect(seconds).toBeGreaterThan(59)
    expect(seconds).toBeLessThanOrEqual(60)
    await page.close()
  })

  test('a video too long for a story is split into parts that go out one after another', async () => {
    const { id } = await upload(c, film('minute-film.mp4'), 'walk.mp4')
    const { p, page, dialog } = await draft(['facebook'], id, { story: true })
    await see(dialog, 'walk.mp4 is 1:04 long; Facebook takes videos up to 1:00.')
    const split = dialog.getByRole('button', { name: 'Split walk.mp4 into 2 parts' })
    await split.scrollIntoViewIfNeeded()
    await shot(page, 'split-video')
    await split.click()
    await gone(dialog.getByText('Facebook takes videos up to'))
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await see(page.locator('.toast'), 'Draft saved')
    const { media } = await c.ok('posts.get', { id: p.id })
    expect(media.map((m: any) => m.name)).toEqual(['walk part 1.mp4', 'walk part 2.mp4'])
    for (const m of media) expect((await inLibrary(m.id)).seconds).toBeCloseTo(32, 0)
    await page.close()
  })

  test('both ends are cut off, and the subtitles still match', async () => {
    const { id } = await upload(c, film('film.mp4'), 'launch.mp4')
    const text = `1
00:00:00,000 --> 00:00:00,400
Before

2
00:00:00,600 --> 00:00:01,900
Hello
there
`
    await c.ok('media.setSubtitles', { id, to: { lang: 'en', text } })
    const { p, page, dialog } = await draft(['x', 'bluesky'], id)
    await dialog.getByRole('button', { name: 'Cut launch.mp4' }).click()
    const cut = page.getByRole('dialog', { name: 'Cut video' })
    await cut.getByLabel(/^End/).fill('1.5')
    await cut.getByLabel(/^Start/).fill('0.5')
    await see(cut, 'Keeps 0:01 of 0:02.')
    await cut.getByRole('button', { name: 'Cut', exact: true }).click()
    await gone(cut)
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await see(page.locator('.toast'), 'Draft saved')
    const { media } = await c.ok('posts.get', { id: p.id })
    expect(media).toMatchObject([{ name: 'launch cut.mp4', subtitlesIn: 'en' }])
    expect((await inLibrary(media[0].id)).seconds).toBeCloseTo(1, 1)
    const words = await (await c.fetch(`${media[0].path}?subtitles`)).text()
    expect(words).toMatch(/00:00:00\.100 --> 00:00:01\.\d+\nHello\nthere/)
    expect(words).not.toContain('Before')
    await page.close()
  })
})

test('a video in Media is cut, and the whole one stays', async () => {
  const { id } = await upload(c, film('film.mp4'), 'party.mp4')
  const page = track(await browser.newPage())
  await login(page, 'full', 'Studio')
  await page.goto(`${s.base}media`)
  await page
    .getByRole('button', { name: /party\.mp4/ })
    .first()
    .click()
  const { promise: loaded, resolve: loads } = Promise.withResolvers<void>()
  const { path } = await inLibrary(id)
  await page.route(`${s.base}${path}*`, (route) => loaded.then(() => route.continue()))
  await page.getByRole('button', { name: 'Cut', exact: true }).click()
  const cut = page.getByRole('dialog', { name: 'Cut video' })
  // A slow connection: its length is not known at once.
  await expect(cut.getByLabel(/^End/).isDisabled()).resolves.toBe(true)
  loads()
  await cut.getByLabel(/^End/).fill('1')
  await cut.getByRole('button', { name: 'Cut', exact: true }).click()
  await gone(cut)
  await see(page.getByLabel('File details'), 'party cut.mp4')
  const names = (await c.ok('media.list')).items.map((m: any) => m.name)
  expect(names.slice(0, 2)).toEqual(['party cut.mp4', 'party.mp4'])
  expect((await inLibrary(id)).seconds).toBeCloseTo(2, 1)
  await page.close()
})

test('a recording that does not say how long it is gets a cover, and is cut', async () => {
  await upload(c, film('recorded.webm'), 'demo.webm')
  const page = track(await browser.newPage())
  await login(page, 'full', 'Studio')
  await page.goto(`${s.base}media`)
  await page
    .getByRole('button', { name: /demo\.webm/ })
    .first()
    .click()
  await see(page.getByRole('slider', { name: 'Cover' }))
  await page.getByRole('button', { name: 'Cut', exact: true }).click()
  const cut = page.getByRole('dialog', { name: 'Cut video' })
  await see(cut, 'Keeps 0:03 of 0:03.')
  await cut.getByLabel(/^End/).fill('2')
  await cut.getByRole('button', { name: 'Cut', exact: true }).click()
  await gone(cut)
  const copy = (await c.ok('media.list')).items.find((m: any) => m.name === 'demo cut.mp4')
  expect(copy.seconds).toBeCloseTo(2, 1)
  await page.close()
})
