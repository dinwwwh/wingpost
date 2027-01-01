// One page for the link of an Instagram or TikTok profile: your links, and where each post leads.
import { expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track } from './browser'
import {
  client,
  connectAll,
  connectInstagram,
  connectMastodon,
  connectTelegram,
  connectYouTube,
  mcpClient,
  photo,
  sendStill,
  signIn,
  until,
  upload,
  uploadMp4,
  waitForPost,
} from './harness'

openBrowser()

test('the links page shows your links, and your Instagram posts with where each leads', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
  await c.ok('settings.saveGeneral', { workspaceName: 'Rye & Co' })
  await connectInstagram(c)
  await connectTelegram(c)
  // Instagram fetches the files itself.
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'full', 'Desk')
  const send = async (post: object) => {
    const { id } = await c.ok('posts.save', { channels: ['instagram'], action: 'now', ...post })
    await waitForPost(c, id, 'published')
    return id as string
  }
  const pic = async (name: string) => ({
    id: (await upload(c, photo(300, 400, false, true), name, `${name} "fresh"`)).id,
  })

  // Off until it is turned on, and so is its option.
  const open = (path = 'links') => client(s.base).fetch(path)
  expect((await open()).status).toBe(404)
  const draft = await c.ok('posts.save', {
    channels: ['instagram'],
    text: 'Order the loaf. Link in bio.',
    media: [await pic('loaf.png')],
    action: 'draft',
  })
  await page.goto(`${s.base}?post=${draft.id}`)
  await page.getByRole('button', { name: 'More options' }).click()
  await see(page.getByRole('button', { name: 'Collaborators' }))
  expect(await page.getByRole('button', { name: 'Link on your links page' }).count()).toBe(0)

  await page.goto(`${s.base}settings`)
  const card = page.locator('.card', { hasText: 'Your links page' })
  await card.getByRole('switch').click()
  await see(card.locator('code'), 'https://post.example.com/links')
  await card.getByLabel('About you').fill('Bread from <Hanoi>')
  await card.getByLabel('Name of link 1').fill('Baking class')
  await card.getByLabel('Address of link 1').fill('https://rye.example/class')
  await card.getByLabel('Name of link 2').fill('Shop')
  await card.getByLabel('Address of link 2').fill('https://rye.example/shop?a=1&b=2')
  // The shop is to be the first one.
  await card.getByRole('button', { name: 'Move link 2 up' }).click()
  expect(await card.getByLabel('Name of link 1').inputValue()).toBe('Shop')
  await page.setViewportSize({ width: 390, height: 844 })
  await card.getByLabel('Name of link 2').scrollIntoViewIfNeeded()
  await shot(page, 'links-settings-phone')
  await page.setViewportSize({ width: 1280, height: 900 })
  await shot(page, 'links-settings')
  await card.getByRole('button', { name: 'Save' }).click()
  await see(page.locator('.toast'), 'Links page saved')
  await until(async () => (await c.ok('state')).linksPage.links.length === 2)
  // For a card or a shop window.
  await see(card.getByRole('img', { name: 'QR code of this link' }))
  const [code] = await Promise.all([
    page.waitForEvent('download'),
    card.getByRole('button', { name: 'Download the code' }).click(),
  ])
  expect(code.suggestedFilename()).toBe('our-links.png')
  const png = await Bun.file(await code.path()).bytes()
  const [width, height] = [16, 20].map((at) => new DataView(png.buffer).getUint32(at))
  expect(width).toBe(height)
  expect(width).toBeGreaterThanOrEqual(1200)
  if (process.env.SHOTS) await code.saveAs(`${process.env.SHOTS}/our-links.png`)

  // One post says it under More options, one has a link in the text of another channel.
  await page.goto(`${s.base}?post=${draft.id}`)
  await page.getByRole('button', { name: 'More options' }).click()
  await page.getByRole('button', { name: 'Link on your links page' }).click()
  await page.locator('#x-bioLink input[type=url]').fill('https://rye.example/loaf')
  await shot(page, 'links-option')
  await page.getByRole('button', { name: 'Publish now' }).click()
  await waitForPost(c, draft.id, 'published')
  await gone(page.locator('.cm-dialog'))
  const clip = await uploadMp4(c)
  await send({
    channels: ['instagram', 'telegram'],
    text: 'New buns: https://rye.example/buns',
    overrides: { instagram: 'New buns. Link in bio.' },
    media: [{ id: clip.id }],
  })
  const plain = await send({ text: 'No link here', media: [await pic('plain.png')] })
  // The same post again is there once. A file that did not go to Instagram is not its picture.
  const { media, text } = await c.ok('posts.get', { id: draft.id })
  const loaves = { text, bioLink: 'https://rye.example/loaf', media: [{ id: media[0].id }] }
  const again = await send(loaves)
  const elsewhere = { ...(await pic('elsewhere.png')), skip: ['instagram'] }
  await send({
    channels: ['instagram', 'telegram'],
    text: 'Rolls: https://rolls.example',
    media: [elsewhere, await pic('rolls.png')],
  })
  // Neither a story, nor one that is only elsewhere.
  await send({ text: 'https://rye.example/story', story: true, media: [await pic('story.png')] })
  await send({ channels: ['telegram'], text: 'Only here: https://rye.example/telegram' })

  const guest = track(await browser.newPage({ viewport: { width: 390, height: 844 } }))
  await guest.goto(`${s.base}links`)
  await see(guest.getByRole('heading', { level: 1 }), 'Rye & Co')
  await see(guest.locator('header'), 'Bread from <Hanoi>')
  // Each goes by Wingpost, which counts it, to where it leads.
  const goes = async (href: string, headers = {}) =>
    fetch(href, { redirect: 'manual', headers: { 'user-agent': 'Googlebot/2.1', ...headers } })
  const leads = async () => {
    const all = await guest.locator('a').evaluateAll((x) => x.map((a) => (a as any).href as string))
    return Promise.all(all.map(async (href) => (await goes(href)).headers.get('location')))
  }
  expect(await leads()).toEqual([
    'https://rye.example/shop?a=1&b=2',
    'https://rye.example/class',
    'https://rolls.example/',
    'https://rye.example/loaf',
    'https://rye.example/buns',
  ])
  await see(guest.getByRole('link', { name: 'rolls.png "fresh"' }))
  const loaf = guest.getByRole('link', { name: 'loaf.png "fresh"' }).locator('img')
  expect(await loaf.evaluate((x: HTMLImageElement) => x.decode().then(() => x.naturalWidth))).toBe(
    300,
  )
  // A video with no picture of it yet is there by its words.
  const buns = guest.getByRole('link', { name: 'New buns' })
  await see(buns)
  expect(await buns.locator('img').count()).toBe(0)
  expect((await sendStill(c, clip.id, photo(90, 160), 1)).status).toBe(200)
  await guest.reload()
  expect(
    await buns
      .locator('img')
      .evaluate((x: HTMLImageElement) => x.decode().then(() => x.naturalWidth)),
  ).toBe(90)
  await shot(guest, 'links-page')
  // Only what is on the page can be asked for.
  expect((await open(`links/${again}`)).status).toBe(200)
  expect((await open(`links/${plain}`)).status).toBe(404)

  // Links to your own website say where the visitor came from.
  await c.ok('settings.saveGeneral', { sites: 'rye.example' })
  await guest.reload()
  expect((await leads()).slice(1, 3)).toEqual([
    'https://rye.example/class?utm_source=link_in_bio&utm_medium=social',
    'https://rolls.example/',
  ])
  await c.ok('settings.saveGeneral', { sites: '' })

  // A post that is out can get its link later, or another one.
  await page.goto(`${s.base}?post=${plain}`)
  await page.getByRole('button', { name: 'Put it on your links page' }).click()
  await page.getByLabel('Link on your links page').fill('https://rye.example/bánh-mì')
  await page.getByLabel('Link on your links page').press('Enter')
  await see(page.getByRole('button', { name: 'Change where it leads to' }))
  await until(async () => {
    await guest.reload()
    return (await leads()).includes(new URL('https://rye.example/bánh-mì').href)
  })

  // One without words is called by where it leads, never by the name of its file.
  const { id: unnamed } = await upload(c, photo(310, 400, false, true), 'IMG_2231 for Ana.png')
  await send({ text: '', bioLink: 'https://silent.example/x', media: [{ id: unnamed }] })
  await guest.reload()
  await see(guest.getByRole('link', { name: 'silent.example' }))
  expect(await guest.content()).not.toContain('for Ana')

  // Analytics says what people pressed: not what a search engine or the owner opened.
  const pressed = async () => (await c.ok('analytics.report', { days: 7 })).linksPage
  const before = await pressed()
  expect(before.opened).toBeGreaterThan(3)
  expect(before).toMatchObject({ pressed: 0, top: [] })
  const [shop, , post] = await guest
    .locator('a')
    .evaluateAll((x) => x.map((a) => (a as any).href as string))
  const phone = { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Instagram' }
  for (const href of [shop, post, shop]) expect((await goes(href, phone)).status).toBe(302)
  await goes(shop, { ...phone, 'sec-purpose': 'prefetch' })
  await goes(shop, { ...phone, cookie: c.cookie })
  await goes(`${s.base}links`, { ...phone, cookie: c.cookie })
  expect(await pressed()).toEqual({
    opened: before.opened,
    pressed: 3,
    top: [
      { post: null, name: 'Shop', pressed: 2 },
      { post: expect.any(String), name: 'IMG_2231 for Ana.png', pressed: 1 },
    ],
  })
  // One no longer there leads back to the page.
  expect((await goes(`${s.base}links/to/gone`)).headers.get('location')).toEndWith('/links')
  await page.goto(`${s.base}analytics`)
  const section = page.locator('.an-sec', { hasText: 'Your links page' })
  await see(section, '3 links pressed')
  await see(section.locator('li').first(), 'Shop')
  await section.scrollIntoViewIfNeeded()
  await shot(page, 'links-analytics')

  // An assistant can say it too.
  const { token } = await c.ok('tokens.create', { name: 'Bot', scope: 'write' })
  const made = await mcpClient(s.base, token)('tools/call', {
    name: 'create_draft',
    arguments: {
      text: 'By a bot',
      channels: ['instagram'],
      link_in_bio: 'https://rye.example/bot',
    },
  })
  const { id } = JSON.parse(made.body.result.content[0].text)
  expect((await c.ok('posts.get', { id })).bioLink).toBe('https://rye.example/bot')
  expect(
    await c.err('posts.save', {
      channels: ['instagram'],
      text: 'x',
      bioLink: 'rye',
      action: 'draft',
    }),
  ).toContain('Paste the whole link.')

  // The app installed in the same browser keeps no copy of it in place of its own page, which it
  // knows by this.
  expect(await (await open()).text()).not.toContain('<base')
  await page.close()

  await c.ok('settings.saveLinks', { on: false, about: '', links: [] })
  expect((await open()).status).toBe(404)
  expect((await open(`links/${again}`)).status).toBe(404)
  const said = await c.ok<any[]>('audit.list', { action: 'settings.links' })
  expect(said.map((x) => x.summary)).toEqual([
    'Turned off the links page',
    'Changed the links page',
    'Turned on the links page',
  ])
  expect(errors).toEqual([])
  await guest.close()
})

test('your accounts elsewhere stand below the links, those you pick', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectMastodon(c)
  await connectYouTube(c)
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'full', 'Desk')
  await page.goto(`${s.base}settings`)
  const card = page.locator('.card', { hasText: 'Your links page' })
  if (!(await c.ok('state')).linksPage.on) await card.getByRole('switch').click()
  const accounts = card.getByRole('group', { name: 'Your accounts, below the links' })
  for (const name of ['X', 'Mastodon', 'YouTube'])
    await accounts.getByRole('button', { name, exact: false }).first().click()
  await shot(page, 'links-accounts')
  await card.getByRole('button', { name: 'Save' }).click()
  await see(page.locator('.toast'), 'Links page saved')
  await page.close()

  const guest = track(await browser.newPage({ viewport: { width: 390, height: 844 } }))
  await guest.goto(`${s.base}links`)
  const shown = guest.getByRole('group', { name: 'Accounts' }).getByRole('link')
  expect(
    await shown.evaluateAll((all) =>
      all.map((a) => [a.textContent, a.getAttribute('href'), a.getAttribute('rel')]),
    ),
  ).toEqual([
    ['X', 'https://x.com/me_x', 'me'],
    ['YouTube', 'https://www.youtube.com/@me-tube', 'me'],
    ['Mastodon', 'https://social.example/@me', 'me'],
  ])
  await shot(guest, 'links-page-accounts')
  await guest.close()
  // One that is removed here leaves the page too.
  await c.ok('channels.remove', { id: 'youtube' })
  expect(await (await client(s.base).fetch('links')).text()).not.toContain('youtube.com')
  expect(errors).toEqual([])
})
