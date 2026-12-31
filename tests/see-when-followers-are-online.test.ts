// A new account has too few posts to say when they do best. Instagram tells when its followers are
// online, so Wingpost says that until the posts can tell.
import { beforeAll, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagram,
  connectInstagramFb,
  connectZernio,
  mcpClient,
  serverDb,
  signIn,
  until,
  waitForPost,
} from './harness'

openBrowser()
let c: Client
const TOLD = ['instagram', 'instagram-fb', 'zernio-instagram']

beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectInstagram(c)
  await connectInstagramFb(c)
  up.state.zAccounts.push({ ...up.state.zAccounts[0], id: 'zig', platform: 'instagram' })
  await connectZernio(c, 'zernio-instagram')
  await c.ok('settings.saveGeneral', { timezone: 'Asia/Ho_Chi_Minh' })
  await c.ok('settings.finishSetup')
})

const asked = () =>
  up.find((x) => /online_followers/.test(x.query.metric ?? x.query.metrics ?? '')).length
/** The daily look at followers, now. */
const look = async () => {
  const db = serverDb(s)
  const next = "FROM jobs WHERE kind = 'followers' AND status = 'pending'"
  await until(async () => db.query(`SELECT 1 ${next}`).get())
  db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'followers' AND status = 'pending'")
  await until(async () => db.query(`SELECT 1 ${next} AND run_at > 0`).get())
}

test('nothing is said of an account with too few followers, nor asked again the next day', async () => {
  await look()
  expect(asked()).toBe(3)
  expect(await c.ok('analytics.bestHours')).toEqual({})
  await look()
  expect(asked()).toBe(3)
})

test('where you pick a time, you see when most followers are online', async () => {
  // In the evening in Hanoi, with a smaller peak at noon.
  up.state.online = (h) => (h >= 12 && h < 15 ? 900 : h === 5 ? 1000 : 100)
  serverDb(s).run("DELETE FROM settings WHERE key LIKE 'online:%'")
  await look()
  expect(await c.ok('analytics.bestHours')).toEqual(
    Object.fromEntries(TOLD.map((id) => [id, { hours: '19:00–22:00', online: true }])),
  )

  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'full', 'Desk')
  await page.goto(new URL('queue', s.base).href)
  await page.getByRole('button', { name: 'Posting times' }).click()
  const slots = page.getByRole('region', { name: 'Posting times' }).locator('.qs-row')
  await see(slots, 'online from 7:00 PM to 10:00 PM')
  expect(await slots.filter({ hasText: 'online from 7:00 PM to 10:00 PM' }).count()).toBe(3)
  // A new posting time starts there.
  const mine = slots.filter({ hasText: 'online from' }).first()
  await mine.getByRole('button', { name: 'Add time' }).click()
  expect(await mine.getByLabel('New time for').inputValue()).toBe('19:00')
  await mine.getByRole('button', { name: 'Add', exact: true }).click()
  await mine.getByRole('button', { name: 'Add time' }).click()
  expect(await mine.getByLabel('New time for').inputValue()).toBe('09:00')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'New post' }).first().click()
  const when = page.locator('.when')
  await see(when, 'Most followers are online on ')
  await see(when, ' from 7:00 PM to 10:00 PM.')
  await when.scrollIntoViewIfNeeded()
  await shot(page, 'followers-online')

  // Next to when your posts do best, once there are some.
  const post = await c.ok('posts.save', { channels: ['bluesky'], text: 'Hello', action: 'now' })
  await waitForPost(c, post.id, 'published')
  await page.goto(new URL('analytics', s.base).href)
  const best = page.locator('.an-sec', { hasText: 'When your posts do best' })
  await see(best, 'Zernio from 7:00 PM to 10:00 PM.')
  await best.scrollIntoViewIfNeeded()
  await shot(page, 'followers-online-analytics')
  await page.close()
})

test('it is said on your clock, also one half an hour off, and an AI app reads it', async () => {
  await c.ok('settings.saveGeneral', { timezone: 'Asia/Kolkata' })
  const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'read' })
  const r = await mcpClient(s.base, token)('tools/call', { name: 'get_analytics', arguments: {} })
  const { byChannel } = JSON.parse(r.body.result.content[0].text)
  const said = Object.fromEntries(byChannel.map((x: any) => [x.id, x.followersOnline]))
  expect(said).toMatchObject({ instagram: '17:30–20:30', x: null })
})

test('when Instagram did not answer, it is asked again the next day', async () => {
  const db = serverDb(s)
  const at = async () => (await c.ok('analytics.bestHours')).instagram?.hours
  db.run("DELETE FROM settings WHERE key = 'online:instagram'")
  up.fail['graph.instagram.com/v26.0/88/insights'] = { status: 500, body: {}, times: 1 }
  await look()
  expect(await at()).toBeUndefined()
  await look()
  expect(await at()).toBeUndefined()
  /** As if days had passed since. */
  const wait = (days: number) => {
    for (const k of ['$.at', '$.next'])
      db.run(
        `UPDATE settings SET value = json_set(value, '${k}', json_extract(value, '${k}') - ${days * 86400_000}) WHERE key = 'online:instagram'`,
      )
  }
  wait(1)
  await look()
  expect(await at()).toBe('17:30–20:30')
  // What it said last holds while it does not answer, but not for ever.
  wait(8)
  up.fail['graph.instagram.com/v26.0/88/insights'] = { status: 500, body: {}, times: 1 }
  await look()
  expect(await at()).toBe('17:30–20:30')
  wait(23)
  expect(await at()).toBeUndefined()
})

test('it goes with the account', async () => {
  await c.ok('channels.remove', { id: 'instagram' })
  const before = asked()
  up.state.online = (h) => (h < 3 ? 900 : 100)
  await connectInstagram(c)
  // Asked at once for the new one: midnight in London is morning in India.
  await until(async () => asked() > before)
  await until(async () => (await c.ok('analytics.bestHours')).instagram?.hours === '05:30–08:30')
})
