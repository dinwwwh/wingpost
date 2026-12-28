// The server is up and its internet is away: a router restarts, or a provider has an outage.
import { expect, test } from 'bun:test'

import { browser, gone, openBrowser, see, track } from './browser'
import { connectAll, signIn, startServer, waitForPost } from './harness'
import { startUpstream } from './upstream'

openBrowser()

test('without internet, the Inbox and Analytics say so once, not once for each channel', async () => {
  const up = startUpstream()
  const s = await startServer({ upstream: up.url })
  try {
    const c = await signIn(s)
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const all = ['x', 'facebook', 'bluesky']
    const p = await c.ok('posts.save', { channels: all, text: 'Before the storm', action: 'now' })
    await waitForPost(c, p.id, 'published')
    await up.stop()
    const page = track(await browser.newPage())
    await page.goto(s.base)
    await page.locator('#code-in').fill(await s.code('full', 'Laptop'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await gone(page.locator('#code-in'))
    await page.goto(s.base + 'inbox')
    await page.getByRole('button', { name: 'Check for replies' }).click()
    await see(page.locator('.toast'), 'X, Facebook, and Bluesky could not be checked.')
    const why = 'The server could not reach them. Check its internet connection.'
    await see(
      page.locator('.qpaused'),
      `Replies on X, Facebook, and Bluesky could not be checked: ${why}`,
    )
    expect(await page.locator('.qpaused').count()).toBe(1)
    await page.goto(s.base + 'analytics')
    await see(
      page.locator('.qpaused'),
      `Numbers from X, Facebook, and Bluesky could not be fetched: ${why}`,
    )
    expect(await page.locator('.qpaused').count()).toBe(1)
    await page.close()
  } finally {
    await s.stop()
    void up.stop()
  }
})
