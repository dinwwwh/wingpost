// A post on Telegram whose text goes above its photos, not below them.
import { expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectTelegram,
  mcpClient,
  signIn,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
const ready = async () => {
  if (c) return c
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectTelegram(c)
  await c.ok('settings.finishSetup')
  return c
}
const calls = (method: string) =>
  up.find((x) => x.host === 'api.telegram.org' && x.path.endsWith(`/${method}`)).map((x) => x.body)

test('the text goes above one photo and above an album, and stays there after a change', async () => {
  const c = await ready()
  const media = [await uploadPng(c, 'one.png'), await uploadPng(c, 'two.png')]
  const send = async (post: object) => {
    const p = await c.ok('posts.save', { action: 'now', channels: ['telegram'], ...post })
    return waitForPost(c, p.id, 'published')
  }
  const one = await send({ text: 'Look below', media: media.slice(1), textAbove: true })
  expect(calls('sendPhoto').at(-1)).toMatchObject({
    caption: 'Look below',
    show_caption_above_media: 'true',
  })
  await c.ok('posts.reword', { id: one.id, channels: ['telegram'], text: 'Look down' })
  expect(calls('editMessageCaption').at(-1)).toMatchObject({
    caption: 'Look down',
    show_caption_above_media: true,
  })
  await send({ text: 'Both of them', media, textAbove: true })
  const album = JSON.parse(calls('sendMediaGroup').at(-1).media)
  expect(album).toMatchObject([
    { caption: 'Both of them', show_caption_above_media: true },
    { show_caption_above_media: true },
  ])
  const usual = await send({ text: 'As usual', media })
  expect(calls('sendMediaGroup').at(-1).media).not.toContain('show_caption_above_media')
  await c.ok('posts.reword', { id: usual.id, channels: ['telegram'], text: 'As always' })
  expect(calls('editMessageCaption').at(-1).show_caption_above_media).toBeUndefined()
})

test('the composer offers it with a photo, and the preview shows it', async () => {
  const c = await ready()
  const photo = await uploadPng(c, 'pier.png')
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'write', 'Above')
  const draft = await c.ok('posts.save', {
    action: 'draft',
    channels: ['telegram', 'x'],
    text: 'Under the pier',
    media: [photo],
  })
  await page.goto(`${s.base}?post=${draft.id}`)
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Preview on Telegram' }).click()
  const bubble = dialog.locator('.pvt-bubble')
  /** Whether the words are above the photo. */
  const above = async () => {
    const [words, file] = await Promise.all([
      bubble.getByText('Under the pier').boundingBox(),
      bubble.locator('.pvm').first().boundingBox(),
    ])
    return words!.y < file!.y
  }
  expect(await above()).toBe(false)
  await dialog.getByRole('button', { name: 'More options' }).click()
  await dialog.getByRole('button', { name: 'Text above the files' }).click()
  await see(dialog, 'On Telegram, the text goes above the photos and videos')
  expect(await above()).toBe(true)
  await shot(page, 'text-above')
  await dialog.getByRole('button', { name: 'Save draft' }).click()
  await gone(dialog)
  expect((await c.ok('posts.get', { id: draft.id })).textAbove).toBe(true)
  await page.close()
  expect(errors).toEqual([])
})

test('an assistant can ask for it', async () => {
  const c = await ready()
  const { token } = await c.ok('tokens.create', { name: 'Agent', scope: 'draft' })
  const { body } = await mcpClient(s.base, token)('tools/call', {
    name: 'create_draft',
    arguments: { channels: ['telegram'], text: 'Words first', text_above_media: true },
  })
  const { id } = JSON.parse(body.result.content[0].text)
  expect((await c.ok('posts.get', { id })).textAbove).toBe(true)
})
