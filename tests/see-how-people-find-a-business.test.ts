// Google tells how people found a business, and what they did then: Analytics shows it.
import { beforeAll, expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, client, connectZernio, mcpClient, serverDb, signIn, until } from './harness'

openBrowser()
let c: Client
const report = () => c.ok('analytics.report', { days: 7 })

beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  up.state.zAccounts.push({
    ...up.state.zAccounts[0],
    id: 'zg1',
    platform: 'googlebusiness',
    username: null,
    displayName: 'The Corner Bakery',
  })
  up.state.searches = [
    ['bakery near me', 420],
    ['the corner bakery', 0],
    ['rye bread', 1310],
    ['cake for a birthday', 64],
  ]
  // Twice as many calls in the last 30 days as in the 30 before.
  up.state.business = (from, to) => {
    const days = (Date.parse(to) - Date.parse(from)) / 86400_000 + 1
    return Array.from({ length: days }, (_, i) => ({
      date: new Date(Date.parse(from) + i * 86400_000).toISOString().slice(0, 10),
      metrics: {
        BUSINESS_IMPRESSIONS_MOBILE_MAPS: 30,
        BUSINESS_IMPRESSIONS_DESKTOP_SEARCH: 10,
        CALL_CLICKS: i < days / 2 ? 1 : 2,
        BUSINESS_DIRECTION_REQUESTS: i < days / 2 ? 4 : 3,
        WEBSITE_CLICKS: 5,
      },
    }))
  }
  await connectZernio(c, 'zernio-google')
  await c.ok('settings.finishSetup')
})

test('soon after connecting, the numbers of the last 30 days are there', async () => {
  await until(async () => (await report()).found.length === 1)
  const [it] = (await report()).found
  expect(it.name).toBe('The Corner Bakery')
  expect(it.counts).toEqual({
    seen: [1200, 1200],
    directions: [90, 120],
    calls: [60, 30],
    website: [150, 150],
    bookings: [0, 0],
    orders: [0, 0],
    menu: [0, 0],
  })
  expect(it.searches).toEqual([
    { words: 'rye bread', count: 1310, under: false },
    { words: 'bakery near me', count: 420, under: false },
    { words: 'cake for a birthday', count: 64, under: false },
    { words: 'the corner bakery', count: 15, under: true },
  ])
})

test('Analytics shows them, also to a client behind a link and to an AI app', async () => {
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'write', 'Desk')
  await page.goto(s.base + 'analytics')
  const box = page.locator('section', { hasText: 'The Corner Bakery on Google' })
  await see(box, 'Calls60+100%')
  await see(box, 'Directions90−25%')
  await see(box, 'the corner bakeryunder 15')
  expect(await box.innerText()).not.toContain('Bookings')
  await box.scrollIntoViewIfNeeded()
  await shot(page, 'found-on-google')
  await page.setViewportSize({ width: 390, height: 844 })
  await shot(page, 'found-on-google-phone')

  await page.getByRole('button', { name: 'Share', exact: true }).click()
  await page.getByRole('button', { name: 'Make a link' }).click()
  const link = await page.getByLabel('Link to share').inputValue()
  const shared = await client(s.base).ok('analytics.shared', { key: link.split('/p/')[1], days: 7 })
  expect(shared.found[0].searches[0].words).toBe('rye bread')
  await page.close()

  const { token } = await c.ok('tokens.create', { name: 'Agent', scope: 'read' })
  const r = await mcpClient(s.base, token)('tools/call', { name: 'get_analytics', arguments: {} })
  expect(r.body.result.content[0].text).toContain('rye bread')
  expect(errors).toEqual([])
})

test('a day later they are asked again, and stay when Google does not answer', async () => {
  const db = serverDb(s)
  const next = "FROM jobs WHERE kind = 'followers' AND status = 'pending'"
  await until(async () => db.query(`SELECT 1 ${next}`).get())
  up.fail['api.zernio.com/v2/metrics/insights'] = { status: 500, body: '{}', times: 9 }
  db.run("UPDATE settings SET value = json_set(value, '$.next', 0) WHERE key LIKE 'found:%'")
  up.clear()
  db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'followers' AND status = 'pending'")
  await until(async () => up.find((x) => x.path === '/v2/metrics/insights').length > 0)
  await until(async () => db.query(`SELECT 1 ${next} AND run_at > 0`).get())
  expect((await report()).found).toHaveLength(1)
})
