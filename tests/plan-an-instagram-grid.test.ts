// How an Instagram profile will look with the posts to come.
import { expect, test } from 'bun:test'

import { browser, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  connectAll,
  connectInstagramFb,
  connectZernio,
  serverDb,
  signIn,
  until,
  upload,
  waitForPost,
} from './harness'

openBrowser()

test('the grid shows the posts to come above those that are out, and two can trade times', async () => {
  const c = await signIn(s, 'full', 'API')
  await c.ok('settings.finishSetup')
  await c.ok('settings.saveGeneral', { timezone: 'UTC' })
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  await connectAll(c)
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'full', 'Laptop')
  // Only with an Instagram account.
  const views = page.getByRole('group', { name: 'Calendar view' })
  await see(views.getByRole('button', { name: 'Month' }))
  expect(await views.getByRole('button', { name: 'Grid' }).count()).toBe(0)
  await connectInstagramFb(c)
  await page.reload()

  const png = async (colour: string) => {
    const base64 = await page.evaluate((colour) => {
      const c = Object.assign(document.createElement('canvas'), { width: 1080, height: 1080 })
      const at = c.getContext('2d')!
      at.fillStyle = colour
      at.fillRect(0, 0, 1080, 1080)
      return c.toDataURL().split(',')[1]
    }, colour)
    return Buffer.from(base64, 'base64')
  }
  const photo = async (name: string, colour: string) => ({
    id: (await upload(c, await png(colour), `${name}.png`)).id,
  })
  const day = (n: number) => new Date(Math.floor(Date.now() / 864e5) * 864e5 + n * 864e5 + 36e6)
  const post = async (text: string, colour: string, more: object = {}) =>
    (
      await c.ok('posts.save', {
        channels: ['instagram-fb'],
        text,
        media: [await photo(text, colour)],
        action: 'schedule',
        ...more,
      })
    ).id as string
  const out = await post('Sea', '#1d6fa5', { action: 'now' })
  await waitForPost(c, out, 'published')
  const hill = await post('Hill', '#3b7d3b', { scheduledAt: day(2) })
  const door = await post('Door', '#a33a2a', {
    scheduledAt: day(4),
    media: [await photo('Door', '#a33a2a'), await photo('Key', '#ddd')],
  })
  await post('Idea', '#c9a227', { action: 'draft', scheduledAt: day(6) })
  // Not on the profile: a story, a post for X, a draft with no time.
  await post('A story', '#000', { scheduledAt: day(3), story: true })
  await post('For X', '#000', { scheduledAt: day(3), channels: ['x'] })
  await post('Some day', '#000', { action: 'draft' })

  await views.getByRole('button', { name: 'Grid' }).click()
  const cells = page.getByRole('list', { name: 'Profile grid' }).getByRole('button')
  await see(cells.nth(3))
  const texts = async () =>
    (await cells.evaluateAll((all) => all.map((x) => x.getAttribute('aria-label')!))).map((x) =>
      x.split(': ').at(-1),
    )
  expect(await texts()).toEqual(['Idea', 'Door', 'Hill', 'Sea'])
  await until(() =>
    page.evaluate(() =>
      [...document.querySelectorAll<HTMLImageElement>('.igrid img')].every((x) => x.naturalWidth),
    ),
  )
  await shot(page, 'grid')

  await cells.nth(2).dragTo(cells.nth(1))
  await see(page.locator('.toast'), 'Traded times')
  await until(async () => (await texts()).join() === 'Idea,Hill,Door,Sea')
  const at = async (id: string) => +new Date((await c.ok('posts.get', { id })).scheduledAt)
  expect([await at(hill), await at(door)]).toEqual([+day(4), +day(2)])
  await page.getByRole('button', { name: 'Undo' }).click()
  await until(async () => (await texts()).join() === 'Idea,Door,Hill,Sea')

  await cells.nth(1).click()
  await see(page.getByRole('dialog').getByLabel('Post text'))
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click()
  await gone(page.getByRole('dialog'))
  // A reload stays here; Month goes back to the dates.
  await page.reload()
  await see(cells.nth(3))
  await page.setViewportSize({ width: 390, height: 844 })
  await shot(page, 'grid-phone')

  // Posts that were not made in Wingpost are here too, each a link to Instagram.
  await page.setViewportSize({ width: 1280, height: 1000 })
  const old = (days: number) => new Date(Date.now() - days * 864e5).toISOString()
  up.state.avatar = new Blob([await png('#7b5ea7')])
  up.state.igOlder = {
    older1: { timestamp: old(3), media_type: 'CAROUSEL_ALBUM' },
    older2: { timestamp: old(9), media_type: 'VIDEO' },
    older3: { timestamp: old(5), media_type: 'VIDEO', is_shared_to_feed: false },
    // One Instagram gives no address for is a picture without a link.
    older4: { timestamp: old(4), permalink: undefined },
  }
  await page.reload()
  const links = page.getByRole('list', { name: 'Profile grid' }).getByRole('link')
  await see(links.nth(1))
  expect(await links.evaluateAll((all) => all.map((x) => (x as HTMLAnchorElement).href))).toEqual([
    'https://www.instagram.com/p/older1/',
    'https://www.instagram.com/p/older2/',
  ])
  await until(() =>
    links
      .locator('img')
      .evaluateAll((all) => all.length === 2 && all.every((x: any) => x.naturalWidth)),
  )
  await see(page.getByRole('img', { name: 'On Instagram since' }))
  expect(await page.getByText('Only posts made in Wingpost').count()).toBe(0)
  await shot(page, 'grid-older')
  // Their pictures are for people who are signed in.
  expect((await fetch(`${s.base}profile/instagram-fb/older1`)).status).toBe(401)
  const noChannel = `${s.base}profile/removed/older1`
  expect((await fetch(noChannel, { headers: { cookie: c.cookie } })).status).toBe(404)
  // One taken down on Instagram is no longer here.
  up.state.igFbPosts = []
  serverDb(s).run(`UPDATE posts SET published_at = ${Date.now() - 864e5} WHERE id = '${out}'`)
  await page.reload()
  await see(links.nth(1))
  await until(async () => (await texts()).join() === 'Idea,Door,Hill')
  // When Instagram does not answer, what was made here is still here.
  up.fail['graph.facebook.com/v25.0/99/media'] = { status: 500, body: {}, times: 1000 }
  await page.reload()
  await see(page.getByText('Only posts made in Wingpost are here.'))
  await until(async () => (await texts()).join() === 'Idea,Door,Hill,Sea')
  delete up.fail['graph.facebook.com/v25.0/99/media']
  // Through Zernio the profile is there too, with its pictures.
  await connectZernio(c, 'zernio-instagram')
  up.state.listed['/v2/accounts/zi1/posts'] = {
    data: ['VIDEO', 'CAROUSEL_ALBUM'].map((mediaType, i) => ({
      id: `z${i}`,
      platform: 'instagram',
      message: '',
      createdTime: old(i + 1),
      permalink: `https://www.instagram.com/p/z${i}/`,
      picture: 'https://files.example/avatars/photo.png',
      mediaType,
    })),
  }
  await page.reload()
  await page.getByLabel('Profile of').selectOption('zernio-instagram')
  await see(page.locator('a[href="https://www.instagram.com/p/z1/"]'))
  await until(() =>
    links
      .locator('img')
      .evaluateAll((all) => all.length === 2 && all.every((x: any) => x.naturalWidth)),
  )

  await views.getByRole('button', { name: 'Month' }).click()
  await see(page.getByRole('grid', { name: 'Month' }))
  await page.close()
})
