// Which queued post goes out first can be changed in the Queue.
import { expect, test } from 'bun:test'

import { devices } from 'playwright'

import { browser, errors, gone, login, nextLook, openBrowser, s, see, shot, track } from './browser'
import { connectAll, cutOff, mcpClient, signIn, until } from './harness'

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
  await gone(page.locator('.waiting'))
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
  await page.getByLabel(/Find posts/).fill('')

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

test('a new post is put first, and those that wait each move one posting time on', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  for (const p of await c.ok('posts.list', {})) await c.ok('posts.remove', { id: p.id })
  for (const id of ['x', 'bluesky'])
    await c.ok('channels.setPostingTimes', { id, times: ['09:00'] })
  const queue = (text: string, more: object = {}) =>
    c.ok('posts.save', { channels: ['x'], text, action: 'queue', ...more })
  const one = await queue('One')
  await queue('Two')
  // Neither one with a time of its own nor another channel's moves.
  const noon = new Date(+one.scheduledAt + 3 * 3600_000)
  await c.ok('posts.save', { channels: ['x'], text: 'Noon', action: 'schedule', scheduledAt: noon })
  await queue('Elsewhere', { channels: ['bluesky'] })
  // Nor one that repeats, or a draft with a time.
  const after = (days: number) => new Date(+one.scheduledAt + days * 86400_000)
  const weekly = { text: 'Weekly', repeat: 'week', scheduledAt: after(3) }
  await c.ok('posts.save', { channels: ['x'], action: 'schedule', ...weekly })
  const idea = { channels: ['x'], text: 'Idea', action: 'draft', scheduledAt: after(1) }
  const { id: draft } = await c.ok('posts.save', idea)
  const plan = async () =>
    Object.fromEntries(
      (await c.ok('posts.list', { status: ['scheduled'] })).map((p: any) => [
        p.text,
        (+p.scheduledAt - +one.scheduledAt) / 3600_000,
      ]),
    )
  expect(await plan()).toEqual({ One: 0, Elsewhere: 0, Noon: 3, Two: 24, Weekly: 72 })

  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'write', 'Desk')
  await page.goto(`${s.base}queue`)
  await page.getByRole('button', { name: 'New post', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Facebook', exact: true }).click()
  await dialog.getByRole('button', { name: 'Bluesky', exact: true }).click()
  await dialog.getByLabel('Post text').fill('News')
  const first = dialog.getByRole('button', { name: /^Put it first: .*9:00 AM/ })
  await see(first, '')
  await shot(page, 'put-it-first')
  await first.click()
  await gone(dialog)
  expect(await plan()).toEqual({
    News: 0,
    Elsewhere: 0,
    Noon: 3,
    One: 24,
    Two: 48,
    Weekly: 72,
  })
  expect((await c.ok('audit.list', {})).map((x: any) => x.summary)).toContain(
    'Moved 2 posts after it in the queue to the next posting time',
  )

  // One that waits can go first too, and so can an assistant's.
  await page.locator('.qrow', { hasText: 'Two' }).click()
  await first.click()
  await gone(dialog)
  expect(await plan()).toEqual({
    Two: 0,
    Elsewhere: 0,
    Noon: 3,
    News: 24,
    One: 48,
    Weekly: 72,
  })
  const { token } = await c.ok('tokens.create', { name: 'Planner', scope: 'write' })
  const args = { channels: ['x'], text: 'Urgent', put_first: true }
  const schedule = (more: object = {}) =>
    mcpClient(s.base, token)('tools/call', {
      name: 'schedule_post',
      arguments: { ...args, ...more },
    })
  expect((await schedule({ at: '2030-01-01T09:00' })).body.result.content[0].text).toContain(
    'To put the post first, leave out at.',
  )
  await schedule()
  expect(await plan()).toMatchObject({ Urgent: 0, Two: 24, News: 48, Weekly: 72, One: 96 })
  expect((await c.ok('posts.get', { id: draft })).scheduledAt).toEqual(after(1))

  // The first of the queue has nothing to go before.
  await page.goto(`${s.base}queue`)
  await page.locator('.qrow', { hasText: 'Urgent' }).click()
  await see(dialog.getByText('Add to queue takes the next free posting time'), '')
  expect(await first.count()).toBe(0)
  expect(errors).toEqual([])
  await page.close()
})

test('after a post is moved up, the Queue stays where you scroll to', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  const at = (n: number) => new Date(Date.now() + n * 86_400_000)
  const add = (text: string, n: number) =>
    c.ok('posts.save', { channels: ['x'], text, scheduledAt: at(n), action: 'schedule' })
  for (let i = 1; i <= 15; i++) await add(`Tip ${i}`, i + 5)
  const page = track(await browser.newPage(devices['iPhone 13']))
  await page.clock.install()
  await login(page, 'write', 'Phone')
  await page.goto(`${s.base}queue`)
  // Safari gives a tapped button no focus.
  await page.evaluate(() => addEventListener('mousedown', (e) => e.preventDefault()))
  // They come a little later and move the list: a tap meanwhile would meet another row.
  await see(page.getByText('Open times'))
  await page.getByRole('button', { name: 'Move up: Tip 14' }).tap()
  await see(page.locator('.toast').first(), 'Moved up: it goes out')
  await until(async () => {
    const all = await page.locator('.qrow').allInnerTexts()
    const place = (t: string) => all.findIndex((r) => r.split('\n').includes(t))
    return place('Tip 14') < place('Tip 13')
  })
  await page.evaluate(() => ((document.activeElement as HTMLElement).blur(), scrollTo(0, 0)))
  await add('Tip from an agent', 2)
  await nextLook(page.locator('.qrow'), 'Tip from an agent')
  expect(await page.evaluate(() => scrollY)).toBe(0)
  await page.close()
})
