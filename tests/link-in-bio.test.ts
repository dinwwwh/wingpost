// One page for the link of an Instagram or TikTok profile: your links, and where each post leads.
import { expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track } from './browser'
import {
  client,
  connectInstagram,
  connectTelegram,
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
  await card.getByLabel('Name of link 1').fill('Shop')
  await card.getByLabel('Address of link 1').fill('https://rye.example/shop?a=1&b=2')
  await card.getByLabel('Name of link 2').fill('Baking class')
  await card.getByLabel('Address of link 2').fill('https://rye.example/class')
  await shot(page, 'links-settings')
  await card.getByRole('button', { name: 'Save' }).click()
  await see(page.locator('.toast'), 'Links page saved')
  await until(async () => (await c.ok('state')).linksPage.links.length === 2)

  // One post says it under More options, one has a link in the text of another channel.
  await page.goto(`${s.base}?post=${draft.id}`)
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
  const leads = () =>
    guest.locator('a').evaluateAll((all) => all.map((a) => a.getAttribute('href')))
  expect(await leads()).toEqual([
    'https://rye.example/shop?a=1&b=2',
    'https://rye.example/class',
    'https://rolls.example',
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
    'https://rolls.example',
  ])
  await c.ok('settings.saveGeneral', { sites: '' })

  // A post that is out can get its link later, or another one.
  await page.goto(`${s.base}?post=${plain}`)
  await page.getByRole('button', { name: 'Put it on your links page' }).click()
  await page.getByLabel('Link on your links page').fill('https://rye.example/plain')
  await page.getByLabel('Link on your links page').press('Enter')
  await see(page.getByRole('button', { name: 'Change where it leads to' }))
  await until(async () => {
    await guest.reload()
    return (await leads()).includes('https://rye.example/plain')
  })

  // One without words is called by where it leads, never by the name of its file.
  const { id: unnamed } = await upload(c, photo(310, 400, false, true), 'IMG_2231 for Ana.png')
  await send({ text: '', bioLink: 'https://silent.example/x', media: [{ id: unnamed }] })
  await guest.reload()
  await see(guest.getByRole('link', { name: 'silent.example' }))
  expect(await guest.content()).not.toContain('for Ana')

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
