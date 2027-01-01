// Clicks on links to your own website, counted by Wingpost for each channel and post.
import { expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  client,
  connectAll,
  connectTelegram,
  mcpClient,
  serverDb,
  signIn,
  until,
  waitForPost,
} from './harness'

openBrowser()

const HOME = 'https://wingpost.example.com/'
const PHONE = { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' }
const press = (link: string, headers: Record<string, string> = PHONE) =>
  fetch(link.replace(HOME, s.base), { redirect: 'manual', headers })
const counted = (text: string): string[] =>
  text.match(/https:\/\/wingpost\.example\.com\/go\/\w{8}/g) ?? []
const onX = () =>
  up.find((r) => r.path === '/2/tweets' && r.method === 'POST').map((r) => r.body.text as string)

test('the clicks on links to your website are counted for each channel and post', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectTelegram(c)
  await c.ok('settings.finishSetup')
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'full', 'Desk')
  await page.goto(s.base + 'settings/general')
  const count = page.getByRole('switch', { name: 'Count clicks on those links' })
  // Only once there is a website.
  await see(page.getByLabel('Your website', { exact: true }))
  expect(await count.count()).toBe(0)
  await page.getByLabel('Your website', { exact: true }).fill('files.example.com')
  await page.keyboard.press('Enter')
  await count.click()
  // Nobody else can open localhost.
  await see(page.getByText('it needs an address they can open').first())
  await until(async () => !(await count.isChecked()))
  await c.ok('settings.savePublicUrl', { url: HOME })
  await count.click()
  await see(page.getByText('Clicks are counted from your next post on').first())
  await see(page.getByText('wingpost.example.com/go/a1b2c3d4'))
  await shot(page, 'count-clicks')

  const text = 'Read https://files.example.com/article and https://other.example/a'
  const draft = await c.ok('posts.save', { channels: ['x'], text, action: 'draft' })
  await page.goto(`${s.base}?post=${draft.id}`)
  // The preview has the page's card, as it will look.
  await see(page.locator('.cm'), 'Wingpost & you')
  up.clear()
  // X took it, but its answer was lost: it is found there by its words, and goes out once.
  up.fail['api.x.com/2/tweets'] = { status: 502, body: {}, method: 'POST', times: 1, done: true }
  const { id } = await c.ok('posts.save', {
    channels: ['x', 'bluesky', 'telegram'],
    text,
    thread: ['More: https://files.example.com/article#more'],
    action: 'now',
  })
  await until(async () => up.fail['api.x.com/2/tweets'].times === 0)
  serverDb(s).run('UPDATE jobs SET run_at = ? WHERE dedupe_key = ?', [Date.now(), `post:${id}`])
  serverDb(s).run('UPDATE post_targets SET retry_at = NULL')
  await waitForPost(c, id, 'published')
  const [first, second, ...more] = onX()
  expect(more).toEqual([])
  expect(first).toMatch(
    /^Read https:\/\/wingpost\.example\.com\/go\/\w{8} and https:\/\/other\.example\/a$/,
  )
  const [x] = counted(first) as [string]
  expect(counted(second)).not.toEqual([x])

  // It leads to the page, also those who do not count: a search engine, what makes a card, yourself.
  const from = 'https://files.example.com/article?utm_source=x&utm_medium=social'
  const bot = await press(x, { 'user-agent': 'Googlebot/2.1' })
  expect([bot.status, bot.headers.get('location')]).toEqual([302, from])
  for (const agent of [
    'Mastodon/4.2.1 (http.rb/5.1.1; +https://mastodon.example/)',
    'Mozilla/5.0 (compatible; Bluesky Cardyb/1.1; +mailto:support@bsky.app)',
  ])
    await press(x, { 'user-agent': agent })
  await press(x, { ...PHONE, cookie: c.cookie })
  const clicks = async (more = {}) => (await c.ok('analytics.report', { days: 7, ...more })).clicks
  expect(await clicks()).toBeNull()

  // The card on Bluesky has the page's own title and picture, and a press on it counts too.
  const said = up.find((r) => r.path.endsWith('createRecord')).map((r) => r.body.record)
  const { uri: b, title } = said[0].embed.external
  expect(counted(b)).toEqual([b])
  expect(title).toContain('Wingpost & you')
  const told = up.find((r) => r.path.endsWith('/sendMessage')).map((r) => JSON.stringify(r.body))
  const [t] = counted(told[0]) as [string]
  expect((await press(t)).headers.get('location')).toContain('utm_source=telegram')
  await press(x)
  await press(x)
  await press(b)
  await press(counted(second)[0])
  expect((await press(`${HOME}go/nothing1`)).status).toBe(404)

  // Another post, with fewer clicks.
  up.clear()
  const another = {
    channels: ['telegram'],
    text: 'New: https://files.example.com/bánh-mì',
    action: 'now',
  }
  const { id: other } = await c.ok('posts.save', another)
  await waitForPost(c, other, 'published')
  const [o] = counted(JSON.stringify(up.find((r) => r.path.endsWith('/sendMessage')))) as [string]
  expect((await press(o)).headers.get('location')).toBe(
    'https://files.example.com/b%C3%A1nh-m%C3%AC?utm_source=telegram&utm_medium=social',
  )
  expect(await clicks()).toEqual({
    clicks: 6,
    channels: [
      { id: 'x', clicks: 3 },
      { id: 'telegram', clicks: 2 },
      { id: 'bluesky', clicks: 1 },
    ],
    top: [
      { post: id, clicks: 5, name: expect.stringContaining('Read https') },
      { post: other, clicks: 1, name: expect.stringContaining('New') },
    ],
  })
  expect((await clicks({ channels: ['telegram'] })).clicks).toBe(2)
  // Whoever has a link to the numbers sees them for each channel, and no words of the posts.
  const { link } = await c.ok('analytics.share', { id: 'all', on: true })
  const shared = await client(s.base).ok('analytics.shared', { key: link.split('/p/')[1], days: 7 })
  expect(shared.clicks).toMatchObject({ clicks: 6, top: [] })
  const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'read' })
  const ask = mcpClient(s.base, token)
  const answer = await ask('tools/call', { name: 'get_analytics', arguments: { post_id: id } })
  expect(JSON.stringify(answer.body)).toContain('linkClicks')

  await page.goto(s.base + 'analytics')
  const section = page.locator('.an-sec', { hasText: 'Clicks on your links' })
  await see(section, '6 clicks to your website')
  await section.scrollIntoViewIfNeeded()
  await shot(page, 'clicks-in-analytics')
  await section.getByRole('button', { name: 'Read https' }).click()
  const did = page.getByRole('group', { name: 'How it did' })
  await see(did, '3\u00a0link\u00a0clicks')
  // Telegram tells no numbers of its own.
  await see(did.locator('li', { hasText: 'Telegram' }), '1\u00a0link\u00a0click')
  await shot(page, 'clicks-of-a-post')

  // An article is read for years: its links do not depend on this server.
  await c.ok('channels.add', { platform: 'wordpress' })
  const keys = { site: 'blog.example', username: 'ana', appPassword: 'abcdEFGHijklMNOPqrstUVWX' }
  await c.ok('channels.saveKeys', { id: 'wordpress', keys })
  await c.ok('channels.test', { id: 'wordpress' })
  up.clear()
  const article = await c.ok('posts.save', { channels: ['wordpress'], text, action: 'now' })
  await waitForPost(c, article.id, 'published')
  const written = JSON.stringify(up.find((r) => r.host === 'blog.example' && r.method === 'POST'))
  expect(written).toContain('https://files.example.com/article?utm_source=wordpress')
  expect(written).not.toContain('/go/')

  // Turned off, new posts have the plain link, and those that are out still lead there.
  await c.ok('settings.saveGeneral', { countClicks: false })
  up.clear()
  const plain = await c.ok('posts.save', { channels: ['x'], text: `${text}?new`, action: 'now' })
  await waitForPost(c, plain.id, 'published')
  expect(onX()[0]).toContain('https://files.example.com/article?utm_source=x')
  expect((await press(x)).headers.get('location')).toBe(from)
  // Also once the post is deleted here.
  expect((await c.ok('audit.list', { action: 'settings.general' }))[0].summary).toBe(
    'Turned off counting clicks on links to your website',
  )
  await page.close()
})
