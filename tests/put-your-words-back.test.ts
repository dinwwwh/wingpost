// An AI agent rewrote a post: the words from before are one click away.
import { expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track } from './browser'
import { type Client, connectAll, mcpClient, signIn, uploadPng } from './harness'

openBrowser()

const agent = async (c: Client, name: string) => {
  const { token } = await c.ok('tokens.create', { name, scope: 'write' })
  const rpc = mcpClient(s.base, token)
  return async (tool: string, args: object) => {
    const r = (await rpc('tools/call', { name: tool, arguments: args })).body.result
    if (r.isError) throw new Error(r.content[0].text)
    return r.structuredContent
  }
}

test('a draft an agent rewrote shows who did, and gets your words back', async () => {
  const c = await signIn(s, 'full', 'API')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  const claude = await agent(c, 'Claude')
  const file = await uploadPng(c, 'cat.png')
  const mine = {
    channels: ['x', 'bluesky'],
    text: 'My own words',
    thread: ['And my second post'],
    overrides: { bluesky: 'My words for Bluesky' },
  }
  const { id } = await c.ok('posts.save', {
    ...mine,
    media: [{ id: file.id, part: 1 }],
    action: 'draft',
  })
  await claude('update_post', { id, text: 'Buzzwords', thread: ['A', 'B'] })
  // New words for a post of the thread do not drop its photo.
  const photo = [{ id: file.id, part: 1 }]
  expect((await c.ok('posts.get', { id })).media).toMatchObject(photo)
  await claude('update_post', { id, thread: ['New', 'A', 'B'] })
  expect((await c.ok('posts.get', { id })).media).toMatchObject([{ id: file.id, part: 2 }])
  await claude('update_post', { id, thread: ['A', { text: 'B' }] })
  expect((await c.ok('posts.get', { id })).media).toMatchObject(photo)
  // Changed twice: the words kept are still yours, not its own first try.
  await claude('update_post', { id, text: 'More buzzwords' })

  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'write', 'Notebook')
  await page.getByRole('link', { name: /^Queue/ }).click()
  await page.getByRole('button', { name: /^Drafts/ }).click()
  await page.locator('.qrow', { hasText: 'More buzzwords' }).click()
  const dialog = page.getByRole('dialog')
  const words = dialog.getByLabel('Post text')
  await see(dialog, 'Claude changed these words.')
  await shot(page, 'words-from-before')
  const back = dialog.getByRole('button', { name: 'Put back the words from before' })
  await back.click()
  expect(await words.inputValue()).toBe('My own words')
  await back.waitFor({ state: 'detached' })
  // Not what was wanted after all.
  await page.locator('.toast').getByRole('button', { name: 'Undo' }).click()
  expect(await words.inputValue()).toBe('More buzzwords')
  await back.click()
  await dialog.getByRole('button', { name: 'Save draft' }).click()
  await dialog.waitFor({ state: 'detached' })
  const saved = await c.ok('posts.get', { id })
  expect(saved).toMatchObject({ ...mine, before: null })
  expect(saved.media).toMatchObject(photo)

  // Words you saved after its change are yours again, so there is nothing older to go back to.
  await claude('update_post', { id, text: 'Buzzwords again' })
  await claude('update_post', { id, labels: ['spring'] })
  expect((await c.ok('posts.get', { id })).before).toMatchObject({ text: mine.text, by: 'Claude' })
  // Back to your words by itself: nothing to say.
  await claude('update_post', { id, text: mine.text })
  expect((await c.ok('posts.get', { id })).before).toBeNull()
  await page.close()
})

test('an agent that works on its own draft is not pointed out', async () => {
  const c = await signIn(s, 'full', 'API')
  const claude = await agent(c, 'Claude')
  const { id } = await claude('create_draft', { channels: ['x'], text: 'First try' })
  await claude('update_post', { id, text: 'Second try' })
  expect((await c.ok('posts.get', { id })).before).toBeNull()
  // Once you changed it, it is yours.
  const now = await c.ok('posts.get', { id })
  await c.ok('posts.save', {
    id,
    channels: ['x'],
    text: 'My try',
    action: 'draft',
    updatedAt: now.updatedAt,
  })
  await claude('schedule_post', { id, text: 'Third try', at: '2031-01-02T03:04:00Z' })
  expect((await c.ok('posts.get', { id })).before).toMatchObject({ text: 'My try' })
  await c.ok('posts.remove', { id })
})
