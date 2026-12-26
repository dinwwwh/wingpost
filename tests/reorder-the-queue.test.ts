// Which queued post goes out first can be changed in the Queue.
import { expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, track } from './browser'
import { connectAll, cutOff, signIn, until } from './harness'

openBrowser()

test('a post in the queue is moved up, trading times with the one before it', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  await c.ok('settings.saveGeneral', { timezone: 'UTC' })
  const day = (n: number) => {
    const d = new Date()
    d.setUTCDate(d.getUTCDate() + n)
    d.setUTCHours(9, 0, 0, 0)
    return d
  }
  const add = (text: string, scheduledAt: Date) =>
    c.ok('posts.save', { channels: ['x'], text, scheduledAt, action: 'schedule' })
  await add('First', day(2))
  const second = await add('Second', new Date(+day(2) + 3600_000))
  const third = await add('Third', day(3))
  const order = async () =>
    (await c.ok('posts.list', { status: ['scheduled'] })).map((p: any) => [p.text, +p.scheduledAt])
  const times = [+day(2), +day(2) + 3600_000, +day(3)]

  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'write', 'Desk')
  await page.goto(`${s.base}queue`)
  const up = (text: string) => page.getByRole('button', { name: `Move up: ${text}` })
  // The first has none before it.
  await see(up('Second'), '')
  expect(await up('First').getAttribute('aria-disabled')).toBe('true')
  await shot(page, 'queue-order')
  // From another day, twice in a row with the keyboard. Pressed again before the list is fresh, it
  // does not trade back.
  let slow = true
  await page.route('**/api/rpc/posts/list*', async (r) => {
    if (slow) await Bun.sleep(400)
    await r.continue()
  })
  await up('Third').press('Enter')
  await see(page.locator('.toast').first(), 'Moved up: it goes out')
  await page.keyboard.press('Enter')
  slow = false
  await see(page.locator('.toast').first(), 'Moved up: it goes out')
  expect(await order()).toEqual([
    ['First', times[0]],
    ['Third', times[1]],
    ['Second', times[2]],
  ])
  // The list is fresh, and the focus went along.
  const rows = () => page.locator('.qrow').allInnerTexts()
  await until(async () => (await rows())[1]?.includes('Third'))
  await until(() => page.evaluate(() => document.activeElement?.ariaLabel === 'Move up: Third'))
  await page.keyboard.press('Enter')
  await until(async () => (await up('Third').getAttribute('aria-disabled')) === 'true')
  expect(await order()).toEqual([
    ['Third', times[0]],
    ['First', times[1]],
    ['Second', times[2]],
  ])
  // It is in the activity, as any move is.
  expect(JSON.stringify(await c.ok('audit.list', {}))).toContain('“Third”')

  // Among posts found by their words the one before may be out of sight.
  await page.getByLabel(/Find posts/).fill('ir')
  await until(async () => (await page.locator('.qrow').count()) === 2)
  expect(await page.getByRole('button', { name: /^Move up/ }).count()).toBe(0)

  // Only what still waits: not a draft, or one that went out meanwhile.
  await c.ok('posts.save', { id: second.id, channels: ['x'], text: 'Second', action: 'draft' })
  expect(await c.err('posts.swap', { id: second.id, with: third.id })).toBe(
    '409 Only scheduled posts can trade times.',
  )
  await page.setViewportSize({ width: 360, height: 740 })
  await page.goto(`${s.base}queue`)
  await see(up('First'), '')
  expect(await cutOff(page, 360)).toEqual([])
  await shot(page, 'queue-order-phone')
  expect(errors).toEqual([])
  await page.close()
})
