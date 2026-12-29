// @everyone in a post on Discord: words, until you say that it is to notify people.
import { expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, connectAll, connectDiscord, mcpClient, signIn, waitForPost } from './harness'

openBrowser()

let c: Client
const ready = async () => {
  if (c) return c
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectDiscord(c)
  await c.ok('settings.finishSetup')
  return c
}
/** Whom each message notifies when it names them. */
const notified = () =>
  up
    .find((x) => x.host === 'discord.com' && x.method === 'POST')
    .map((x) => JSON.parse(x.body.payload_json).allowed_mentions.parse)
const send = async (post: object) => {
  const c = await ready()
  up.clear()
  const p = await c.ok('posts.save', { channels: ['discord'], action: 'now', ...post })
  await waitForPost(c, p.id, 'published')
}

test('@everyone notifies the server only when you say so; people and roles named by id always', async () => {
  await send({ text: 'Thanks @everyone who came! <@&123> and <@456>, see you next week.' })
  expect(notified()).toEqual([['users', 'roles']])
  await send({ text: 'We are live, @everyone', thread: ['Join us @here'], ping: true })
  const all = ['users', 'roles', 'everyone']
  expect(notified()).toEqual([all, all])
})

test('the composer says that @everyone notifies nobody, and turns it on in one press', async () => {
  await ready()
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'write', 'Host')
  await page.getByRole('button', { name: 'New post', exact: true }).click()
  const dialog = page.getByRole('dialog')
  const words = dialog.locator('#cm-text')
  const hint = dialog.getByText('@everyone and @here notify nobody unless you say so.')
  await words.fill('We are live')
  await gone(hint)
  await words.fill('We are live')
  await words.press('End')
  await page.keyboard.type(', @everyone')
  await see(hint)
  // It is no one person to give a name on each platform.
  await gone(dialog.getByRole('button', { name: 'on each platform' }))
  await shot(page, 'notify-hint')
  await dialog.getByRole('button', { name: 'Notify the server' }).click()
  await gone(hint)
  await see(dialog, '@everyone notifies all members of the server')
  await see(dialog.getByRole('switch', { name: 'Notify the server' }))
  // Kept with the draft.
  await dialog.getByRole('button', { name: 'Save draft' }).click()
  await gone(dialog)
  await see(page.locator('.toast'), 'Draft saved')
  await page.goto(s.base + 'queue?filter=draft')
  await page.locator('.qrow', { hasText: 'We are live' }).click()
  await see(dialog.getByRole('switch', { name: 'Notify the server' }))
  // Not where Discord does not get the post, or its own words do not say it.
  await dialog.getByRole('button', { name: 'Discord', exact: true }).click()
  await gone(dialog.getByRole('switch', { name: 'Notify the server' }))
  await page.close()
  expect(errors).toEqual([])
})

test('an AI agent can ask for it', async () => {
  const c = await ready()
  const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
  const r = await mcpClient(s.base, token)('tools/call', {
    name: 'create_draft',
    arguments: { channels: ['discord'], text: 'Hi @here', discord_notify_everyone: true },
  })
  const { id } = r.body.result.structuredContent
  expect((await c.ok('posts.get', { id })).ping).toBe(true)
})
