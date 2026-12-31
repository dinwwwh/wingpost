// A shop or café puts its place on every post, so people nearby find it.
import { beforeAll, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagramFb,
  cutOff,
  mcpClient,
  signIn,
  until,
  uploadMp4,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()
let c: Client
const HANOI = { city: 'Hanoi', latitude: 21.03 }

const send = async (post: object) => {
  const p = await c.ok('posts.save', { action: 'now', ...post })
  return waitForPost(c, p.id, 'published')
}
const container = () => up.state.igFbContainers.at(-1)

beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectInstagramFb(c)
  await c.ok('settings.finishSetup')
  // Instagram fetches the files itself.
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
})

test('you turn it on per channel, once your Page has an address', async () => {
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'full', 'Desk')
  await page.goto(new URL('settings/channels?ch=facebook', s.base).href)
  const on = page.getByRole('switch', { name: 'Add your place to posts on Facebook' })
  await on.click()
  await see(page.locator('.toast'), 'Your Page has no address. Add it on Facebook')
  expect(await on.getAttribute('aria-checked')).toBe('false')

  up.state.fbAddress = HANOI
  await on.click()
  await see(page.locator('body'), 'Each post says My Page, Hanoi. Not on stories or videos.')
  await shot(page, 'place-on')
  await page.setViewportSize({ width: 360, height: 740 })
  expect(await cutOff(page, 360)).toEqual([])
  await shot(page, 'place-on-phone')
  await page.setViewportSize({ width: 1280, height: 900 })
  expect((await c.ok('audit.list', { action: 'channel.place' }))[0].summary).toBe(
    'Put My Page, Hanoi on every post on Facebook',
  )
  expect(await c.ok('channels.setPlace', { id: 'instagram-fb', on: true })).toEqual({
    place: 'My Page, Hanoi',
  })
  expect(await c.err('channels.setPlace', { id: 'x', on: true })).toContain('X takes no place')

  // The composer shows it as the post will.
  await page.getByRole('button', { name: 'New post', exact: true }).click()
  const box = page.getByRole('dialog')
  await box.getByRole('textbox', { name: 'Post text' }).fill('Fresh bread')
  await box.getByRole('button', { name: /Preview on (My Page|Facebook)/ }).click()
  await see(box.locator('.pv'), 'is at My Page, Hanoi')
  await shot(page, 'place-preview')
  await page.close()

  const { token } = await c.ok('tokens.create', { name: 'Helper', scope: 'read' })
  const said = await mcpClient(s.base, token)('tools/call', {
    name: 'list_channels',
    arguments: {},
  })
  expect(JSON.stringify(said)).toContain('My Page, Hanoi')
})

test('posts on Instagram and Facebook then say where you are', async () => {
  const photo = await uploadPng(c)
  const channels = ['facebook', 'instagram-fb']
  await send({ channels, text: 'New cake', media: [{ id: photo.id }] })
  expect(up.state.fbPosts[0].place).toBe('555')
  expect(container()).toMatchObject({ caption: 'New cake', location_id: '555' })

  const clip = await uploadMp4(c)
  await send({ channels, text: 'How we bake', media: [{ id: clip.id }] })
  expect(container()).toMatchObject({ media_type: 'REELS', location_id: '555' })

  // Of several photos the whole has it, not each.
  const other = await uploadPng(c)
  await send({ channels, text: 'Two cakes', media: [{ id: photo.id }, { id: other.id }] })
  const [first, , whole] = up.state.igFbContainers.slice(-3)
  expect(whole).toMatchObject({ media_type: 'CAROUSEL', location_id: '555' })
  expect(first.location_id).toBeUndefined()

  await send({ channels, text: '', story: true, media: [{ id: photo.id }] })
  expect(container()).toMatchObject({ media_type: 'STORIES' })
  expect(container().location_id).toBeUndefined()
})

test('a post goes out without the place when Meta takes it no more, and you are told', async () => {
  up.state.fbAddress = null
  const photo = await uploadPng(c)
  const out = await send({
    channels: ['facebook', 'instagram-fb'],
    text: 'We are moving',
    media: [{ id: photo.id }],
  })
  expect(out.targets.map((t: any) => t.error).toSorted()).toEqual([
    'Facebook left your place off.',
    'Instagram left your place off. Add it in the Instagram app.',
  ])
  expect(container().caption).toBe('We are moving')
  up.state.fbAddress = HANOI
})

test('another account does not get the place of the one before, and off is off', async () => {
  const place = async (id: string) =>
    (await c.ok('channels.list')).find((x: any) => x.id === id).place
  await c.ok('channels.setPlace', { id: 'instagram-fb', on: false })
  expect(await place('instagram-fb')).toBeNull()
  expect(await place('facebook')).toBe('My Page, Hanoi')
  await c.ok('channels.choose', { id: 'facebook', accountId: '777' })
  await until(async () => (await place('facebook')) === null)
  await send({ channels: ['instagram-fb'], text: 'Bye', media: [{ id: (await uploadPng(c)).id }] })
  expect(container().location_id).toBeUndefined()
})
