// The first minutes: pages show only what is of use so far.
import { expect, test } from 'bun:test'

import { browser, gone, login, nextLook, openBrowser, s, see, shot, track, up } from './browser'
import { connectAll, connectMastodon, connectTelegram, signIn, waitForPost } from './harness'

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
  const hiding = page.getByRole('heading', { name: 'Hide comments for me' })

  // What to do first, in one press.
  const first = page.getByText('No account is on yet, so posts have nowhere to go.')
  await see(first)
  await shot(page, 'first-account')
  await page.getByRole('button', { name: 'Add your first account' }).click()
  await see(main, 'Pick a platform.')
  await page.goto(s.base + 'queue')
  await see(first)
  await see(main, 'Nothing here yet.')
  expect(await picker.count()).toBe(0)
  await page.goto(s.base + 'inbox')
  await see(main, 'No channel gets replies yet.')
  expect(await check.count()).toBe(0)
  await page.goto(s.base + 'analytics')
  await see(main, 'No published posts in this range.')
  expect(await page.getByRole('heading', { name: 'When your posts do best' }).count()).toBe(0)
  await page.goto(s.base + 'settings/channels')
  await see(main, 'Add your first account')
  expect(await groups.count()).toBe(0)
  expect(await hiding.count()).toBe(0)

  // Added, then left before it was connected: one press goes on with it.
  const { id } = await c.ok('channels.add', { platform: 'x' })
  await page.goto(s.base)
  await see(page.getByText('X is not set up yet, so posts have nowhere to go.'))
  await page.getByRole('button', { name: 'Set up', exact: true }).click()
  await see(page.getByRole('button', { name: 'Step-by-step guide' }))
  await c.ok('channels.remove', { id })

  await connectMastodon(c)
  await page.goto(s.base)
  await see(page.getByText('Nothing planned'))
  expect(await first.count()).toBe(0)
  await page.goto(s.base + 'inbox')
  await see(check)
  await page.goto(s.base + 'settings/channels')
  await see(main, '1 of 1 on and connected.')
  expect(await groups.count()).toBe(0)

  // Mastodon counts no impressions, so Analytics has no place for them until another channel does.
  const p = await c.ok('posts.save', {
    channels: ['mastodon'],
    text: 'My first post',
    action: 'now',
  })
  await waitForPost(c, p.id, 'published')
  const numbers = page.locator('.kpi-l')
  await page.goto(s.base + 'analytics')
  await see(main, 'Mastodon does not report impressions')
  expect(await numbers.allInnerTexts()).toEqual(['Posts', 'Engagements', 'Replies'])
  expect(
    await page.getByText('Impressions', { exact: true }).filter({ visible: true }).count(),
  ).toBe(0)

  await connectTelegram(c)
  await page.goto(s.base + 'settings/channels')
  await see(groups)
  // Neither Mastodon nor Telegram lets an app hide a comment.
  expect(await hiding.count()).toBe(0)
  await page.goto(s.base + 'queue')
  await see(picker)

  await connectAll(c)
  const q = await c.ok('posts.save', { channels: ['x'], text: 'On X too', action: 'now' })
  await waitForPost(c, q.id, 'published')
  await page.goto(s.base + 'analytics')
  await see(numbers.filter({ hasText: 'Impressions' }))
  await page.close()
})

test('the setup of an account that works is folded away, and opens when something is wrong', async () => {
  const c = await signIn(s, 'full', 'API')
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'full', 'Laptop')
  await page.goto(s.base + 'settings/channels')
  await page.locator('.prow-main', { hasText: 'Mastodon' }).click()
  const setup = page.locator('summary', { hasText: 'Setup' })
  const test = page.getByRole('button', { name: 'Test connection' })
  await see(page.locator('.cd-head'), 'Connected as Me on Mastodon (@me@social.example)')
  await see(setup)
  expect(await test.isVisible()).toBe(false)
  await shot(page, 'setup-folded')
  await setup.click()
  await see(test)
  await shot(page, 'setup-open')
  await setup.click()
  await gone(test)

  const check = 'social.example/api/v1/accounts/verify_credentials'
  up.fail[check] = { status: 401, body: { error: 'The access token was revoked' }, times: 1000 }
  await c.call('channels.test', { id: 'mastodon' })
  await nextLook(page.locator('.fail-box'), 'Mastodon needs to be reconnected')
  await see(test)
  // Mended: it stays open under the person's hands.
  delete up.fail[check]
  await test.click()
  await see(page.locator('.tnote-ok'), 'Connected as')
  expect(await test.isVisible()).toBe(true)
  await page.close()
})
