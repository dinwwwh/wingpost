// Pins for Pinterest, through a Zernio account.
import { beforeAll, expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectZernio,
  mcpClient,
  photo,
  sendStill,
  signIn,
  until,
  uploadMp4,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
const channels = ['zernio-pinterest']
beforeAll(async () => {
  up.state.zAccounts.push({
    ...up.state.zAccounts[0],
    id: 'zp1',
    platform: 'pinterest',
    username: 'me.pins',
    displayName: 'Me on Pinterest',
  })
  c = await signIn(s, 'full', 'Laptop')
  await connectZernio(c, channels[0])
  await c.ok('settings.finishSetup')
})
/** Posts now, and gives what Zernio was sent. */
const send = async (post: object) => {
  up.clear()
  const { id } = await c.ok('posts.save', { channels, action: 'now', ...post })
  const out = await waitForPost(c, id, 'published')
  const [{ body }] = up.find((x) => x.path === '/v2/posts' && x.method === 'POST')
  return { id, out, body, options: body.platforms[0].platformOptions }
}

test('a photo is pinned to the board you picked, with a title and where a click leads', async () => {
  const media = [{ id: (await uploadPng(c, 'loaf.png')).id }]
  expect(await c.ok('posts.lists', { channel: channels[0], of: 'board' })).toEqual([
    'Kitchen Ideas',
    'Summer Bread',
  ])
  const { id, body, options } = await send({
    text: 'Bread in ten minutes\nNo oven needed.\nhttps://bun.example/bread',
    media,
    board: 'Summer Bread',
    ai: true,
  })
  expect(body.content).toBe('No oven needed.')
  expect(options).toEqual({
    title: 'Bread in ten minutes',
    link: 'https://bun.example/bread',
    boardId: 'board1',
    isAiGenerated: true,
  })
  // Deleted here, it is taken down there.
  await c.ok('posts.remove', { id })
  await until(async () => up.find((x) => x.path.endsWith('/platform-deletions')).length === 1)

  // No board: Pinterest has a default one.
  const plain = await send({ text: 'Just bread', media })
  expect(plain.body.content).toBeUndefined()
  expect(plain.options).toEqual({ title: 'Just bread' })
})

test('a board that is gone by then does not hold the pin up', async () => {
  const media = [{ id: (await uploadPng(c, 'loaf.png')).id }]
  const { out, options } = await send({ text: 'Rye', media, board: 'Old Pies' })
  expect(options).toEqual({ title: 'Rye' })
  expect(out.targets[0].error).toContain('none named “Old Pies”')
})

test('a video goes with its cover', async () => {
  const clip = await uploadMp4(c)
  expect((await sendStill(c, clip.id, photo(90, 160), 2)).status).toBe(200)
  const { options } = await send({ text: 'How we bake', media: [{ id: clip.id }] })
  expect(options).toEqual({
    title: 'How we bake',
    thumbnailUrl: expect.stringContaining('https://media.zernio.example/'),
  })
})

test('an AI assistant picks the board by its name', async () => {
  const { token } = await c.ok('tokens.create', { name: 'Helper', scope: 'draft' })
  const { id: photoId } = await uploadPng(c, 'loaf.png')
  const draft = async (pinterest_board: string) =>
    (
      await mcpClient(s.base, token)('tools/call', {
        name: 'create_draft',
        arguments: { channels, text: 'Rolls', media_ids: [photoId], pinterest_board },
      })
    ).body.result.content[0].text
  // It cannot see them, so a wrong name tells it which there are.
  expect(await draft('Bread')).toContain(
    'There is no board “Bread”. There are: Kitchen Ideas, Summer Bread.',
  )
  expect(JSON.parse(await draft('Summer Bread')).pinterest_board).toBe('Summer Bread')
})

test('the composer lists the boards and shows where a click leads', async () => {
  const page = track(await browser.newPage())
  await login(page, 'full', 'Desk')
  const { id: photoId } = await uploadPng(c, 'loaf.png')
  const text = 'Bread in ten minutes\nNo oven needed. https://bun.example/bread'
  const { id } = await c.ok('posts.save', {
    channels,
    text,
    media: [{ id: photoId }],
    action: 'draft',
  })
  await page.goto(`${s.base}?post=${id}`)
  const pin = page.locator('.pv-p-pinterest')
  await see(pin, 'A click leads to bun.example/bread')
  await see(pin.locator('.pvy-title'), 'Bread in ten minutes')
  await page.getByRole('button', { name: 'More options' }).click()
  await page.getByRole('button', { name: 'Board on Pinterest' }).click()
  await page.locator('#x-board select').selectOption('Summer Bread')
  await shot(page, 'pinterest-in-the-composer')
  await page.setViewportSize({ width: 390, height: 800 })
  await shot(page, 'pinterest-on-a-phone')
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.getByRole('button', { name: 'Save draft' }).click()
  await until(async () => (await c.ok('posts.get', { id })).board === 'Summer Bread')
  // Nobody can answer a pin from here.
  const chan = (await c.ok('channels.list')).find((x: any) => x.id === channels[0])
  expect([chan.replies, chan.inbox]).toEqual([false, null])
  expect(errors).toEqual([])
  await page.close()
})
