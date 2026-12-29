// A post that arrives without a sound on people's phones, on Telegram and Discord, or that YouTube tells nobody of.
import { describe, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectDiscord,
  connectTelegram,
  connectYouTube,
  mcpClient,
  signIn,
  upload,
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
  await connectDiscord(c)
  await c.ok('settings.finishSetup')
  return c
}
const send = async (post: object) => {
  const c = await ready()
  up.clear()
  const p = await c.ok('posts.save', { action: 'now', channels: ['telegram', 'discord'], ...post })
  return waitForPost(c, p.id, 'published')
}
/** Each message sent to Telegram: how, and whether it said to keep quiet. */
const onTelegram = () =>
  up
    .find((x) => x.host === 'api.telegram.org' && /\/send\w+$/.test(x.path))
    .map((x) => [x.path.split('/').pop(), String(x.body.disable_notification)])
const onDiscord = () =>
  up
    .find((x) => x.host === 'discord.com' && x.method === 'POST')
    .map((x) => JSON.parse(x.body.payload_json).flags)
const SUPPRESS_NOTIFICATIONS = 4096

describe('posts without a sound', () => {
  test('every message of the post keeps quiet: words, photos, a thread and a poll', async () => {
    const c = await ready()
    const [a, b] = [await uploadPng(c, 'a.png'), await uploadPng(c, 'b.png')]
    await send({ text: 'Good night', thread: ['Sleep well'], silent: true })
    expect(onTelegram()).toEqual([['sendMessage', 'true']])
    expect(onDiscord()).toEqual([SUPPRESS_NOTIFICATIONS, SUPPRESS_NOTIFICATIONS])
    await send({ text: 'Moon', media: [{ id: a.id }], silent: true })
    expect(onTelegram()).toEqual([['sendPhoto', 'true']])
    // Too long for a caption: the files, then the words.
    await send({ text: 'z'.repeat(1100), media: [{ id: a.id }, { id: b.id }], silent: true })
    expect(onTelegram()).toEqual([
      ['sendMediaGroup', 'true'],
      ['sendMessage', 'true'],
    ])
    await send({ text: 'Awake?', poll: { options: ['Yes', 'No'], days: 1 }, silent: true })
    expect(onTelegram()).toEqual([['sendPoll', 'true']])
    await send({ text: 'Good morning' })
    expect(onTelegram()).toEqual([['sendMessage', 'undefined']])
    expect(onDiscord()).toEqual([undefined])
  })

  test('YouTube tells your subscribers of a video, unless you say no', async () => {
    const c = await ready()
    await connectYouTube(c)
    const v = await upload(c, await Bun.file('tests/film.mp4').bytes(), 'film.mp4')
    const told = () =>
      up
        .find((x) => x.path.endsWith('/upload/youtube/v3/videos') && x.method === 'POST')
        .map((x) => x.query.notifySubscribers ?? 'as usual')
    await send({ channels: ['youtube'], text: 'One of ten', media: [{ id: v.id }], silent: true })
    expect(told()).toEqual(['false'])
    await send({ channels: ['youtube'], text: 'The big one', media: [{ id: v.id }] })
    expect(told()).toEqual(['as usual'])
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Films')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'More options' }).click()
    await dialog.getByRole('button', { name: 'Send silently' }).click()
    await see(
      dialog,
      'On Telegram and Discord, it arrives without a sound on people’s phones. YouTube sends your subscribers no notification of the video.',
    )
    await page.close()
    await c.ok('channels.remove', { id: 'youtube' })
  })

  test('the composer offers it for Telegram and Discord only, and keeps it', async () => {
    await ready()
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Night desk')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('Late news')
    await dialog.getByRole('button', { name: 'More options' }).click()
    await dialog.getByRole('button', { name: 'Send silently' }).click()
    await see(dialog.getByText('On Telegram and Discord, it arrives without a sound'))
    await dialog.getByRole('switch', { name: 'Send silently' }).scrollIntoViewIfNeeded()
    await shot(page, 'no-sound')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    await see(page.locator('.toast'), 'Draft saved')
    await page.goto(s.base + 'queue?filter=draft')
    await page.locator('.qrow', { hasText: 'Late news' }).click()
    await see(dialog.getByRole('switch', { name: 'Send silently' }))
    await page.close()
    expect(errors).toEqual([])
  })

  test('an AI agent can ask for it, and an edit that does not say leaves it so', async () => {
    const c = await ready()
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const list: any[] = await tool('list_channels', {})
    expect(list.filter((x) => x.options?.includes('silent')).map((x) => x.id)).toEqual([
      'telegram',
      'discord',
    ])
    const { id } = await tool('create_draft', {
      channels: ['telegram'],
      text: 'Hush',
      silent: true,
    })
    expect(await tool('update_post', { id, text: 'Hush now' })).toMatchObject({ silent: true })
    expect((await tool('update_post', { id, silent: false })).silent).toBeUndefined()
  })
})
