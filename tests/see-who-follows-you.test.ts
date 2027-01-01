// Instagram, Threads and TikTok tell who follows an account, from 100 followers on, Facebook where
// they are, and YouTube who watches: Analytics shows it.
import { beforeAll, expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagram,
  connectInstagramFb,
  connectThreads,
  connectYouTube,
  connectZernio,
  mcpClient,
  serverDb,
  signIn,
  until,
  waitForPost,
} from './harness'

openBrowser()
let c: Client
const TOLD = ['instagram', 'instagram-fb', 'threads', 'zernio-instagram', 'zernio-tiktok']
const PAGES = ['facebook', 'zernio-facebook']

beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectInstagram(c)
  await connectInstagramFb(c)
  await connectThreads(c)
  up.state.zAccounts.push({ ...up.state.zAccounts[0], id: 'zig', platform: 'instagram' })
  up.state.zAccounts.push({ ...up.state.zAccounts[0], id: 'ztt', platform: 'tiktok' })
  up.state.zAccounts.push({ ...up.state.zAccounts[0], id: 'zfb', platform: 'facebook' })
  await connectZernio(c, 'zernio-instagram')
  await connectZernio(c, 'zernio-facebook')
  await connectZernio(c, 'zernio-tiktok')
  await c.ok('settings.finishSetup')
})

/** The daily look at followers, now, as if a week had passed. */
const look = async () => {
  const db = serverDb(s)
  const next = "FROM jobs WHERE kind = 'followers' AND status = 'pending'"
  await until(async () => db.query(`SELECT 1 ${next}`).get())
  db.run("DELETE FROM settings WHERE key LIKE 'audience:%'")
  db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'followers' AND status = 'pending'")
  await until(async () => db.query(`SELECT 1 ${next} AND run_at > 0`).get())
}
const who = async () => {
  const { followers } = await c.ok('analytics.report', { days: 7 })
  return Object.fromEntries(
    followers.flatMap((x: any) => (x.audience ? [[x.id, x.audience]] : [])),
  ) as Record<string, any>
}

test('nothing is said of an account with too few followers', async () => {
  await look()
  expect(await who()).toEqual({})
})

test('the largest countries, cities, ages and genders show with their share', async () => {
  up.state.audience = {
    country: [
      ['US', 90],
      ['VN', 620],
      ['JP', 80],
      ['FR', 70],
      ['DE', 60],
      ['AU', 50],
      ['CL', 30],
    ],
    city: [
      ['Hanoi, Hanoi', 310],
      ['Da Nang, Da Nang', 100],
    ],
    age: [
      ['25-34', 500],
      ['18-24', 400],
      ['65+', 1],
      ['35-44', 99],
    ],
    gender: [
      ['F', 600],
      ['M', 350],
      ['U', 45],
      // Told nothing.
      ['', 5],
    ],
  }
  await look()
  const all = await who()
  expect(Object.keys(all).toSorted()).toEqual([...TOLD, ...PAGES].toSorted())
  for (const id of PAGES)
    expect(all[id]).toEqual({
      ...all.threads,
      age: [],
      gender: [],
    })
  for (const id of TOLD)
    expect(all[id]).toEqual({
      of: 'followers',
      country: [
        { name: 'VN', percent: 62 },
        { name: 'US', percent: 9 },
        { name: 'JP', percent: 8 },
        { name: 'FR', percent: 7 },
        { name: 'DE', percent: 6 },
      ],
      city: [
        { name: 'Hanoi, Hanoi', percent: 31 },
        { name: 'Da Nang, Da Nang', percent: 10 },
      ],
      age: [
        { name: '18-24', percent: 40 },
        { name: '25-34', percent: 50 },
        { name: '35-44', percent: 10 },
      ],
      gender: [
        { name: 'F', percent: 60 },
        { name: 'M', percent: 35 },
        { name: 'U', percent: 5 },
      ],
    })
})

test('Analytics shows it, also to a sponsor behind a link and to an AI app', async () => {
  const p = await c.ok('posts.save', { channels: ['threads'], text: 'Fresh bread', action: 'now' })
  await waitForPost(c, p.id, 'published')
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'write', 'Desk')
  await page.goto(s.base + 'analytics')
  const box = page.locator('.crowd').last()
  await box.scrollIntoViewIfNeeded()
  await see(box, 'Vietnam62%')
  await see(box, '18–2440%')
  await see(box, 'Women60%')
  await shot(page, 'who-follows-you')
  await page.setViewportSize({ width: 390, height: 844 })
  await box.scrollIntoViewIfNeeded()
  await shot(page, 'who-follows-you-phone')
  await page.close()

  const { token } = await c.ok('tokens.create', { name: 'Agent', scope: 'read' })
  const r = await mcpClient(s.base, token)('tools/call', { name: 'get_analytics', arguments: {} })
  expect(r.body.result.content[0].text).toContain('Hanoi')
  expect(errors).toEqual([])
})

test('a YouTube channel shows who watches it, once Google lets Wingpost see it', async () => {
  up.state.ytViewers = {
    country: [
      ['VN', 600],
      ['ZZ', 250],
      ['US', 150],
    ],
    people: [
      ['age18-24', 'female', 30.5],
      ['age18-24', 'male', 10],
      ['age65-', 'male', 59.5],
    ],
  }
  await connectYouTube(c)
  await look()
  expect((await who()).youtube).toBeUndefined()
  expect(up.find((x) => x.host === 'youtubeanalytics.googleapis.com')).toEqual([])

  up.state.ytScope += ' https://www.googleapis.com/auth/yt-analytics.readonly'
  await connectYouTube(c)
  await look()
  expect((await who()).youtube).toEqual({
    of: 'viewers',
    country: [
      { name: 'VN', percent: 60 },
      { name: 'US', percent: 15 },
    ],
    city: [],
    age: [
      { name: '18-24', percent: 41 },
      { name: '65+', percent: 60 },
    ],
    gender: [
      { name: 'male', percent: 70 },
      { name: 'female', percent: 31 },
    ],
  })
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'read', 'Desk 2')
  await page.goto(s.base + 'analytics')
  const box = page.locator('.crowd').filter({ hasText: 'Who watches' })
  await see(box, 'Women31%')
  await box.scrollIntoViewIfNeeded()
  await shot(page, 'who-watches-you')
  await page.close()
  expect(errors).toEqual([])
})
