// A day's photos and videos, planned in one go: a draft for each, then words, then the queue.
import { expect, test } from 'bun:test'

import { browser, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import { connectAll, connectYouTube, FILM, signIn } from './harness'

openBrowser()

test('photos and videos become a draft each, ready for their words', async () => {
  const c = await signIn(s, 'full', 'API')
  await c.ok('settings.finishSetup')
  await connectAll(c)
  await connectYouTube(c)
  up.clear()
  const page = track(await browser.newPage({ viewport: { width: 390, height: 844 } }))
  await login(page, 'write', 'Phone')
  const photo = async (name: string, colour: string) => ({
    name,
    mimeType: 'image/png',
    buffer: Buffer.from(
      await page.evaluate((colour) => {
        const c = Object.assign(document.createElement('canvas'), { width: 400, height: 300 })
        const at = c.getContext('2d')!
        at.fillStyle = colour
        at.fillRect(0, 0, 400, 300)
        return c.toDataURL().split(',')[1]
      }, colour),
      'base64',
    ),
  })
  const files = [
    await photo('sea.png', '#1d6fa5'),
    await photo('hill.png', '#3b7d3b'),
    { name: 'walk.mp4', mimeType: 'video/mp4', buffer: Buffer.from(FILM) },
  ]
  await page.goto(s.base + 'queue?filter=draft')
  const add = page.getByRole('button', { name: 'Add photos, a draft for each' })
  const choose = async (files: any[]) => {
    const chooser = page.waitForEvent('filechooser')
    await add.click()
    await (await chooser).setFiles(files)
  }
  await choose(files)
  await see(page.locator('.toast'), 'Added 3 drafts')
  const rows = page.locator('.qrow')
  await see(rows.nth(2))
  expect(await rows.count()).toBe(3)
  expect(await page.locator('.qr-th img').count()).toBe(3)
  await shot(page, 'batch-phone')
  await page.setViewportSize({ width: 1280, height: 800 })
  await shot(page, 'batch')

  // In the order they were picked, on every channel that takes them.
  const drafts = (await c.ok<any[]>('posts.list', { status: ['draft'] })).toSorted((a, b) =>
    a.id.localeCompare(b.id),
  )
  expect(drafts.map((p) => p.media.map((m: any) => m.name))).toEqual([
    ['sea.png'],
    ['hill.png'],
    ['walk.mp4'],
  ])
  expect(drafts[0].channels.toSorted()).toEqual(['bluesky', 'facebook', 'x'])
  expect(drafts[2].channels.toSorted()).toEqual(['bluesky', 'facebook', 'x', 'youtube'])
  expect((await c.ok<any[]>('audit.list', { limit: 1 }))[0]).toMatchObject({
    summary: 'Added 3 drafts from photos and videos',
    actor: 'Phone (Write)',
  })

  // Stopped half-way, no draft is made: what was in already stays in Media.
  await gone(page.locator('.toast'))
  await page.route('**/api/media?*', async (r) => {
    if (r.request().url().includes('second')) return
    await r.continue()
  })
  await choose([await photo('first.png', '#a33'), await photo('second.png', '#33a')])
  await see(page.getByRole('button', { name: /^Uploading… [1-9]/ }))
  await page.getByRole('button', { name: 'Cancel' }).click()
  await see(add)
  expect((await c.ok<any[]>('posts.list', { status: ['draft'] })).length).toBe(3)
  await page.close()
})
