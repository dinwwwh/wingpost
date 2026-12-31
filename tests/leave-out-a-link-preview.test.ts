// A post whose links show as text only, without the picture and title of the page they lead to.
import { describe, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectDiscord,
  connectLinkedIn,
  connectTelegram,
  mcpClient,
  signIn,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

const LINK = 'https://files.example/article'
const EVERY = ['telegram', 'discord', 'bluesky', 'linkedin', 'facebook']
const SUPPRESS_EMBEDS = 4
const SUPPRESS_NOTIFICATIONS = 4096

let c: Client
const ready = async () => {
  if (c) return c
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectTelegram(c)
  await connectDiscord(c)
  await connectLinkedIn(c)
  await c.ok('settings.finishSetup')
  return c
}
const send = async (post: object) => {
  const c = await ready()
  up.clear()
  const p = await c.ok('posts.save', { action: 'now', channels: EVERY, ...post })
  await waitForPost(c, p.id, 'published')
  return p.id as string
}
const bodies = (path: string) =>
  up.find((x) => x.path.endsWith(path) && x.method === 'POST').map((x) => x.body)
const flags = () =>
  up
    .find((x) => x.host === 'discord.com' && x.method === 'POST')
    .map((x) => JSON.parse(x.body.payload_json).flags ?? 0)
/** For each channel, whether the post went out with a preview of its link. */
const previews = () => ({
  telegram: bodies('/sendMessage').map((x) => !x.link_preview_options?.is_disabled),
  discord: flags().map((x) => !(x & SUPPRESS_EMBEDS)),
  bluesky: bodies('createRecord').map((x) => !!x.record.embed),
  linkedin: bodies('/rest/posts').map((x) => !!x.content),
  facebook: bodies('/feed').map((x) => !!x.link),
})

describe('posts without a link preview', () => {
  test('a link shows its preview, unless you say no', async () => {
    await send({ text: `Read this ${LINK}` })
    expect(previews()).toEqual({
      telegram: [true],
      discord: [true],
      bluesky: [true],
      linkedin: [true],
      facebook: [true],
    })
    const id = await send({ text: `Read this ${LINK}`, noCard: true })
    expect(previews()).toEqual({
      telegram: [false],
      discord: [false],
      bluesky: [false],
      linkedin: [false],
      facebook: [false],
    })
    // New words for the post that is out do not bring it back.
    up.clear()
    await c.ok('posts.reword', { id, channels: ['telegram'], text: `Do read this ${LINK}` })
    const edited = () => up.find((x) => x.path.endsWith('/editMessageText'))
    expect(edited().map((x) => x.body.link_preview_options)).toEqual([{ is_disabled: true }])
    // Nor do they take it from one that has it.
    const shown = await send({ channels: ['telegram'], text: `Read this ${LINK}` })
    up.clear()
    await c.ok('posts.reword', { id: shown, channels: ['telegram'], text: `Do read ${LINK}` })
    expect(edited().map((x) => x.body.link_preview_options)).toEqual([undefined])
  })

  test('every message of a thread leaves it out, also one without a sound', async () => {
    await send({
      channels: ['discord', 'bluesky'],
      text: 'Two things',
      thread: [`One ${LINK}`, `Two ${LINK}`],
      noCard: true,
      silent: true,
    })
    const both = SUPPRESS_EMBEDS | SUPPRESS_NOTIFICATIONS
    expect(flags()).toEqual([both, both, both])
    expect(previews().bluesky).toEqual([false, false, false])
  })

  test('the composer offers it once there is a link that would show one', async () => {
    const c = await ready()
    const photo = await uploadPng(c, 'pier.png')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Links')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const words = dialog.getByLabel('Post text')
    const offer = dialog.getByRole('button', { name: 'No link preview' })
    await words.fill('Hello')
    await dialog.getByRole('button', { name: 'More options' }).click()
    await see(dialog.getByRole('button', { name: 'Send silently' }))
    await gone(offer)
    await words.fill(`Hello ${LINK}`)
    await dialog.getByRole('button', { name: 'Preview on Telegram' }).click()
    await see(dialog.locator('.pvc'), 'Wingpost & you')
    await offer.click()
    await gone(dialog.locator('.pvc'))
    await see(dialog, 'a link shows as text only')
    await see(dialog, 'X shows the preview all the same.')
    await dialog.getByRole('switch', { name: 'No link preview' }).scrollIntoViewIfNeeded()
    await shot(page, 'no-link-preview')
    // Kept with the draft.
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    await see(page.locator('.toast'), 'Draft saved')
    await page.goto(s.base + 'queue?filter=draft')
    await page.locator('.qrow', { hasText: 'Hello' }).click()
    await see(dialog.getByRole('switch', { name: 'No link preview' }))
    await page.close()
    // A photo takes the preview's place everywhere but on Discord.
    const p = await c.ok('posts.save', {
      channels: ['telegram', 'bluesky'],
      text: `By the sea ${LINK}`,
      media: [{ id: photo.id }],
      action: 'draft',
    })
    const again = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(again, 'write', 'Photos')
    await again.goto(`${s.base}queue?post=${p.id}`)
    await again.getByRole('button', { name: 'More options' }).click()
    await see(again.getByRole('button', { name: 'Send silently' }))
    await gone(again.getByRole('button', { name: 'No link preview' }))
    await again.getByRole('button', { name: 'Discord', exact: true }).click()
    await see(again.getByRole('button', { name: 'No link preview' }))
    await again.close()
    expect(errors).toEqual([])
  })

  test('an AI agent can ask for it', async () => {
    const c = await ready()
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const draft = { channels: ['telegram'], text: `Hush ${LINK}`, no_link_preview: true }
    const { id } = await tool('create_draft', draft)
    expect(await tool('update_post', { id, text: `Hush now ${LINK}` })).toMatchObject({
      no_link_preview: true,
    })
    expect((await c.ok('posts.get', { id })).noCard).toBe(true)
  })
})
