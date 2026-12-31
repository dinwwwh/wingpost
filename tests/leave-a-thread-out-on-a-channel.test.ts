// A thread on one channel, and one post with words of its own on another.
import { beforeAll, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectLinkedIn,
  connectTelegram,
  mcpClient,
  signIn,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectLinkedIn(c)
  await connectTelegram(c)
  await c.ok('settings.finishSetup')
})
const bodies = (host: string, path: string) =>
  up.find((x) => x.method === 'POST' && x.host.includes(host) && x.path.endsWith(path))

test('goes out as one post there, also when it repeats or is changed', async () => {
  const photo = await uploadPng(c, 'late.png', 'Late')
  up.clear()
  const post = {
    channels: ['x', 'linkedin', 'telegram'],
    text: 'Short',
    overrides: { linkedin: 'All of it in one long text' },
    thread: ['Second', 'Third'],
    media: [{ id: photo.id, part: 1 }],
  }
  const p = await c.ok('posts.save', {
    ...post,
    noThread: ['linkedin', 'telegram'],
    repeat: 'week',
    action: 'draft',
  })
  // Left out of a save, it stays.
  await c.ok('posts.save', { ...post, id: p.id, action: 'now' })
  await waitForPost(c, p.id, 'published')
  expect(bodies('x.com', '/2/tweets').map((x) => x.body.text)).toEqual(['Short', 'Second', 'Third'])
  const [linkedin] = bodies('linkedin', '/rest/posts')
  expect(linkedin.body.commentary).toBe('All of it in one long text')
  // Nor the photo of a later post.
  expect(linkedin.body.content).toBe(undefined)
  expect(bodies('linkedin', '/comments')).toEqual([])
  expect(bodies('telegram', '/sendMessage').map((x) => x.body.text)).toEqual(['Short'])
  const [next] = await c.ok('posts.list', { status: ['scheduled'] })
  expect([next.text, next.noThread]).toEqual(['Short', ['linkedin', 'telegram']])
  await c.ok('posts.remove', { id: next.id })
})

test('a thread post too long for that channel is no trouble', async () => {
  const post = {
    channels: ['x', 'telegram'],
    text: 'Short',
    overrides: { telegram: 'a '.repeat(14_000) },
    thread: Array.from({ length: 20 }, () => 'a '.repeat(130)),
    action: 'now',
  }
  expect((await c.ok('posts.check', post)).problems[0]).toMatch(/Telegram version is .* too long/)
  expect((await c.ok('posts.check', { ...post, noThread: ['telegram'] })).problems).toEqual([])
})

test('an AI agent can do it', async () => {
  const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
  const agent = mcpClient(s.base, token)
  const tool = async (name: string, args: object) =>
    JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
  const draft = await tool('create_draft', {
    channels: ['x', 'linkedin'],
    text: 'Short',
    thread: ['Second'],
    no_thread_on: ['linkedin'],
  })
  expect(draft.no_thread_on).toEqual(['linkedin'])
  const changed = await tool('update_post', { id: draft.id, text: 'Shorter' })
  expect(changed.no_thread_on).toEqual(['linkedin'])
})

test('is chosen on the tab of the channel, and seen in the preview', async () => {
  const p = await c.ok('posts.save', {
    channels: ['x', 'linkedin'],
    text: 'In the composer',
    thread: ['And more'],
    action: 'draft',
  })
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'full', 'Desk')
  await page.goto(`${s.base}?post=${p.id}`)
  const dlg = page.getByRole('dialog')
  await see(dlg, 'The thread goes to X as replies; LinkedIn as comments.')
  await dlg.locator('.ctab', { hasText: 'LinkedIn' }).click()
  await see(dlg.locator('.cm-prev'), 'And more')
  await dlg.getByRole('button', { name: 'No thread on LinkedIn' }).click()
  await see(dlg, 'The thread goes to X as replies; LinkedIn gets only the first post.')
  expect(await dlg.locator('.cm-prev').getByText('And more').count()).toBe(0)
  expect(await dlg.locator('.tp-text').count()).toBe(0)
  await shot(page, 'no-thread')
  await dlg.locator('.ctab', { hasText: 'All channels' }).click()
  expect(await dlg.locator('.tp-text').inputValue()).toBe('And more')
  await dlg.getByRole('button', { name: 'Save draft' }).click()
  await gone(dlg)
  await see(page.locator('.toast'), 'Draft saved')
  expect((await c.ok('posts.get', { id: p.id })).noThread).toEqual(['linkedin'])
  // And put back.
  await page.goto(`${s.base}?post=${p.id}`)
  await dlg.locator('.ctab', { hasText: 'LinkedIn' }).click()
  await dlg.getByRole('button', { name: 'Send the thread to LinkedIn' }).click()
  await see(dlg.locator('.cm-prev'), 'And more')
  expect(errors).toEqual([])
  await page.close()
})
