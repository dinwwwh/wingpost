// The first minutes: pages show only what is of use so far.
import { expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, track } from './browser'
import { connectMastodon, connectTelegram, signIn } from './harness'

openBrowser()

test('pages with nothing to show say so in one line, and more comes with each account', async () => {
  const c = await signIn(s, 'full', 'API')
  await c.ok('settings.finishSetup')
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'full', 'Laptop')
  const main = page.locator('main')
  const picker = page.getByLabel('Show posts for')
  const groups = page.getByRole('heading', { name: 'Groups' })
  const check = page.getByRole('button', { name: 'Check for replies' })

  await page.goto(s.base + 'queue')
  await see(main, 'Nothing here yet.')
  expect(await picker.count()).toBe(0)
  await page.goto(s.base + 'inbox')
  await see(main, 'No channel gets replies yet.')
  expect(await check.count()).toBe(0)
  await page.goto(s.base + 'analytics')
  await see(main, 'No published posts in this range yet.')
  expect(await page.getByRole('heading', { name: 'When your posts do best' }).count()).toBe(0)
  await page.goto(s.base + 'settings/channels')
  await see(main, 'Add your first account')
  expect(await groups.count()).toBe(0)

  await connectMastodon(c)
  await page.goto(s.base + 'inbox')
  await see(check)
  await page.goto(s.base + 'settings/channels')
  await see(main, '1 of 1 on and connected.')
  expect(await groups.count()).toBe(0)

  await connectTelegram(c)
  await page.goto(s.base + 'settings/channels')
  await see(groups)
  await page.goto(s.base + 'queue')
  await see(picker)
  await page.close()
})
