// Links to your own website say which channel they are on, so visitor numbers can show it.
import { expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  connectAll,
  connectInstagram,
  connectThreads,
  photo,
  signIn,
  until,
  upload,
  waitForPost,
} from './harness'

openBrowser()

const FROM = (channel: string) => `utm_source=${channel}&utm_medium=social`

test('links to your website say which channel they are on, others stay as they are', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'full', 'Desk')
  await page.goto(s.base + 'settings/general')
  const site = page.getByLabel('Your website', { exact: true })
  await site.fill('shop')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await see(page.getByText('Enter your website like shop.com, not “shop”.'))
  await site.fill('https://www.shop.com/about, ana.blog')
  await page.keyboard.press('Enter')
  await see(page.getByText('Settings saved'))
  await until(async () => (await site.inputValue()) === 'shop.com, ana.blog')
  await shot(page, 'your-website')
  expect((await c.ok<any[]>('audit.list', { action: 'settings.general' }))[0].summary).toBe(
    'Changed your website to shop.com and ana.blog',
  )

  const text = [
    'New https://shop.com, and https://www.shop.com/red?size=4#photos.',
    'https://ana.blog/?utm_source=mine https://notshop.com/a',
  ].join('\n')
  await page.close()
  up.clear()
  const p = await c.ok('posts.save', {
    channels: ['x', 'facebook'],
    text,
    thread: ['More on https://en.shop.com/more'],
    action: 'now',
  })
  await waitForPost(c, p.id, 'published')
  const words = (channel: string) =>
    [
      `New https://shop.com/?${FROM(channel)}, and https://www.shop.com/red?size=4&${FROM(channel)}#photos.`,
      'https://ana.blog/?utm_source=mine https://notshop.com/a',
    ].join('\n')
  const onX = up.find((r) => r.path === '/2/tweets' && r.method === 'POST')
  expect(onX.map((r) => r.body.text)).toEqual([
    words('x'),
    `More on https://en.shop.com/more?${FROM('x')}`,
  ])
  const onFacebook = up.find((r) => r.path.endsWith('/555/feed') && r.method === 'POST')
  expect(onFacebook.map((r) => [r.body.message, r.body.link])).toEqual([
    [words('facebook'), `https://shop.com/?${FROM('facebook')}`],
  ])
  // Nobody can press a link on Instagram.
  up.clear()
  await connectInstagram(c)
  await c.ok('settings.savePublicUrl', { url: 'https://wingpost.example.com/' })
  const media = [{ id: (await upload(c, photo(400, 300), 'red.jpg', 'Red shoes')).id }]
  const shown = 'Red ones, see https://shop.com/red'
  const g = await c.ok('posts.save', { channels: ['instagram'], text: shown, media, action: 'now' })
  await waitForPost(c, g.id, 'published')
  expect(up.find((r) => r.body?.caption).map((r) => r.body.caption)).toEqual([shown])
  // Here it stays as you wrote it, and new words get it too.
  expect((await c.ok('posts.get', { id: p.id })).text).toBe(text)
  up.clear()
  await c.ok('posts.reword', { id: p.id, channels: ['facebook'], text: 'See https://shop.com/new' })
  expect(up.find((r) => r.method === 'POST' && r.body?.message).map((r) => r.body.message)).toEqual(
    [`See https://shop.com/new?${FROM('facebook')}`],
  )
})

test('the longer link counts where the platform counts it', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await connectThreads(c)
  await c.ok('settings.saveGeneral', { sites: 'shop.com' })
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'write', 'Desk')
  const text = `${'a'.repeat(470)} https://shop.com/`
  const draft = await c.ok('posts.save', { channels: ['threads'], text, action: 'draft' })
  await page.goto(`${s.base}?post=${draft.id}`)
  await see(page.locator('.cm'), 'shop.com/?utm_source=threads')
  await shot(page, 'longer-link')
  const { problems } = await c.ok('posts.check', {
    channels: ['threads'],
    text,
    // Alone, the rest of a long text would open with a press.
    thread: ['More'],
    action: 'now',
  })
  expect(problems[0]).toContain('too long')
  await page.close()
})
