// Your name and logo, not Wingpost's, on the pages behind the links you send.
import { expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track } from './browser'
import { client, connectTelegram, photo, signIn, until } from './harness'

openBrowser()

test('the pages others open have your name and logo at the top', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
  await connectTelegram(c)
  const { link } = await c.ok('analytics.share', { id: 'all', on: true })
  const { id } = await c.ok('posts.save', { channels: ['telegram'], text: 'Rye', action: 'draft' })
  const post = (await c.ok('posts.share', { id, on: true })).link
  const guest = track(await browser.newPage())
  const top = guest.locator('.e-lhead')
  await guest.goto(link)
  await see(guest.getByRole('heading', { level: 1 }), 'How posts did')
  await see(top, 'Wingpost')

  const page = track(await browser.newPage())
  await login(page, 'full', 'Desk')
  await page.goto(`${s.base}settings`)
  const card = page.locator('.card', { hasText: 'What others see' })
  await see(card.locator('.brand'), 'Wingpost')
  await c.ok('settings.saveGeneral', { workspaceName: 'Studio Nord' })
  await guest.reload()
  await see(top, 'Studio Nord')
  expect(await top.textContent()).not.toContain('Wingpost')
  await until(async () => (await guest.title()) === 'How posts did · Studio Nord')

  // A square logo is beside the name.
  const choose = (buffer: Buffer, mimeType: string) =>
    card.locator('input[type=file]').setInputFiles({ name: 'logo', mimeType, buffer })
  await choose(photo(300, 300, false, true), 'image/png')
  await see(card.getByRole('button', { name: 'Change the logo' }), 'Change')
  await guest.goto(post)
  await see(top, 'Studio Nord')
  const logo = top.locator('img')
  const width = () => logo.evaluate((x: HTMLImageElement) => x.decode().then(() => x.naturalWidth))
  expect(await width()).toBe(256)
  await shot(guest, 'own-name-and-logo')
  await shot(page, 'own-name-settings')
  // A wide one has the name in it, and stands alone. A drawing works too.
  const drawing = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="100"><rect width="600" height="100" fill="#264"/><text x="20" y="72" font-size="70" fill="#fff">Studio Nord</text></svg>`
  await choose(Buffer.from(drawing), 'image/svg+xml')
  await until(async () => !(await card.locator('.brand-name').count()))
  await guest.reload()
  expect(await width()).toBe(800)
  expect(await logo.getAttribute('alt')).toBe('Studio Nord')
  expect(await top.locator('.brand-name').count()).toBe(0)
  await shot(guest, 'own-wide-logo')
  // A chat that shows the link shows it too.
  const html = await (await client(s.base).fetch(new URL(post).pathname.slice(1))).text()
  expect(html).toMatch(/og:image" content="[^"]*p\/logo\.png\?v=\d+"/)
  expect(html).toContain('og:site_name" content="Studio Nord"')

  await card.getByRole('button', { name: 'Remove' }).click()
  await gone(card.getByRole('button', { name: 'Remove' }))
  await guest.reload()
  await see(top, 'Studio Nord')
  expect(await logo.count()).toBe(0)
  expect((await client(s.base).fetch('p/logo.png')).status).toBe(404)

  // What is no picture is refused, and nothing changes.
  await choose(Buffer.from('not a picture'), 'image/png')
  await see(page.getByText('This picture cannot be read. Pick a PNG or JPEG.'))
  const log = (await c.ok<any[]>('audit.list', { action: 'settings.*' })).map((x) => x.summary)
  expect(log.filter((x: string) => x.includes('the logo on'))).toEqual([
    'Took away the logo on the pages others open',
    'Changed the logo on the pages others open',
    'Added the logo on the pages others open',
  ])
  expect(errors).toEqual([])
  await page.close()
  await guest.close()
})

test('a client who connects their account sees who asks', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.saveGeneral', { workspaceName: 'Studio Nord' })
  const { id } = await c.ok('channels.add', { platform: 'bluesky' })
  const { link } = await c.ok('channels.setLink', { id, on: true })
  const guest = track(await browser.newPage())
  await guest.goto(link)
  await see(guest.getByRole('heading', { level: 1 }), 'Connect your Bluesky account')
  await see(guest.locator('.e-lhead'), 'Studio Nord')
  await guest.close()
})
