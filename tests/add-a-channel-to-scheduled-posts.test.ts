// A channel connected later: the posts already scheduled can go there too.
import { expect, test } from 'bun:test'

import { browser, gone, login, openBrowser, s, see, shot, track } from './browser'
import { connectAll, signIn, until, uploadPng, waitForPost } from './harness'

openBrowser()

test('a new channel is added to the scheduled posts with one button, and one that does not fit stays', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  const at = new Date(Date.now() + 86400_000)
  const add = async (post: object) =>
    (
      await c.ok('posts.save', {
        channels: ['facebook'],
        scheduledAt: at,
        action: 'schedule',
        ...post,
      })
    ).id as string
  const file = await uploadPng(c, 'shoes.png')
  const fits = await add({
    text: 'New shoes',
    overrides: { facebook: 'New shoes, dear friends' },
    media: [{ id: file.id, alt: 'Red shoes' }],
  })
  const long = await add({ text: 'Long words '.repeat(40) })
  const draft = await add({ text: 'Only a draft', action: 'draft' })
  const there = await add({ text: 'There already', channels: ['facebook', 'bluesky'] })
  // Bluesky was there by then: left out on purpose.
  const later = await add({ text: 'Only for Facebook' })

  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'write', 'Desk')
  await page.goto(`${s.base}settings/channels`)
  await page
    .getByRole('button', { name: /Bluesky/ })
    .first()
    .click()
  const box = page.locator('.cd-inbox', { hasText: 'scheduled posts' })
  await see(box, '2 scheduled posts do not go to Bluesky yet')
  await shot(page, 'add-to-scheduled')
  await box.getByRole('button', { name: 'Add to these posts' }).click()
  await box.getByRole('button', { name: 'Click again to add 2 posts' }).click({ delay: 500 })
  await see(
    page.locator('.toast').first(),
    /Added Bluesky to 1 post. 1 post left as before. .*Bluesky/,
  )
  await gone(page.locator('.cd-inbox', { hasText: 'scheduled post' }))

  const post = (id: string) => c.ok('posts.get', { id })
  const p = await post(fits)
  expect(p.channels.toSorted()).toEqual(['bluesky', 'facebook'])
  expect(p).toMatchObject({ status: 'scheduled', scheduledAt: at, text: 'New shoes' })
  expect(p.overrides).toEqual({ facebook: 'New shoes, dear friends' })
  expect(p.media[0].alt).toBe('Red shoes')
  expect((await post(long)).channels).toEqual(['facebook'])
  expect((await post(draft)).channels).toEqual(['facebook'])
  expect((await post(there)).channels).toHaveLength(2)
  expect((await post(later)).channels).toEqual(['facebook'])
  expect(JSON.stringify(await c.ok('audit.list', {}))).toContain(
    'Added Bluesky to a scheduled post',
  )

  // It goes out on both.
  await c.ok('posts.move', { id: fits, at: new Date(Date.now() + 1000) })
  await waitForPost(c, fits, 'published')
  await until(async () => (await post(fits)).targets.every((t: any) => t.status === 'published'))
  await page.context().close()
})
