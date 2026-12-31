// A text too long for a post on Threads: the post starts it, and the rest opens with a press.
import { expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectThreads,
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
  await connectThreads(c)
  await c.ok('settings.finishSetup')
  return c
}
const sent = () =>
  up.find((x) => x.path === '/v1.0/77/threads' && x.method === 'POST').map((x) => x.body)

const opening = 'We baked our first loaf in a garage in 2016.'
const middle = 'It was flat. '.repeat(30).trim()
const end = `${'Then we met Linh, who knew what rye needs. '.repeat(30)}Read it all: https://bakery.example/story`
const story = [opening, middle, end].join('\n\n')

test('the post has what fits of a long text, and the rest opens with a press', async () => {
  const c = await ready()
  const p = await c.ok('posts.save', { action: 'now', channels: ['threads'], text: story })
  await waitForPost(c, p.id, 'published')
  const post = sent().at(-1)!
  expect(post.text).toBe(`${opening}\n\n${middle}`)
  expect(JSON.parse(post.text_attachment)).toEqual({
    plaintext: end,
    link_attachment_url: 'https://bakery.example/story',
  })
  // One that fits is a post as ever.
  const short = await c.ok('posts.save', { action: 'now', channels: ['threads'], text: opening })
  await waitForPost(c, short.id, 'published')
  expect(sent().at(-1)).not.toHaveProperty('text_attachment')
})

test('a long text with a photo, a poll, a warning or a thread is still too long', async () => {
  const c = await ready()
  const save = (post: object) =>
    c.call('posts.save', { action: 'queue', channels: ['threads'], text: story, ...post })
  for (const post of [
    { media: [await uploadPng(c, 'loaf.png')] },
    { poll: { options: ['Rye', 'Wheat'], days: 1 } },
    { warning: 'Bread' },
    { thread: ['And more'] },
    { text: 'Bread. '.repeat(1500) },
  ])
    expect(JSON.stringify((await save(post)).error)).toContain('too long')
})

test('a long text whose answer got lost is found there, not posted again', async () => {
  const c = await ready()
  up.fail.threads_publish = { method: 'POST', times: 1, status: 200, body: '', done: true }
  const text = `${story} Lost`
  const p = await c.ok('posts.save', { action: 'now', channels: ['threads'], text })
  await waitForPost(c, p.id, 'published')
  expect(sent().filter((x) => x.text_attachment?.includes('Lost'))).toHaveLength(1)
})

test('an AI app hears how long a text may be, and can schedule a long one', async () => {
  const c = await ready()
  const { token } = await c.ok('tokens.create', { name: 'Agent', scope: 'write' })
  const mcp = mcpClient(s.base, token)
  const heard = await mcp('tools/call', { name: 'list_channels', arguments: {} })
  expect(heard.body.result.content[0].text).toContain('"limit_words_only":10000')
  const ask = async (name: string, args: object) =>
    (await mcp('tools/call', { name, arguments: args })).body.result.content[0].text
  const { id } = JSON.parse(await ask('create_draft', { channels: ['threads'], text: story }))
  await ask('schedule_post', { id, at: '2090-01-01T09:00' })
  expect((await c.ok('posts.get', { id })).status).toBe('scheduled')
})

test('the composer shows where the post stops, and can make it a thread instead', async () => {
  await ready()
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
  await login(page, 'write', 'Desk')
  const draft = await c.ok('posts.save', { action: 'draft', channels: ['threads'], text: story })
  await page.goto(`${s.base}?post=${draft.id}`)
  await see(page.getByText('On Threads, a press on the post opens the rest of the text.'))
  const rest = page.locator('.pv-rest')
  await see(rest, 'Then we met Linh')
  await shot(page, 'long-text-on-threads')
  await rest.getByRole('button', { name: 'Read more' }).click()
  await see(rest, 'bakery.example')
  await page.getByRole('button', { name: 'Split into a thread' }).click()
  await rest.waitFor({ state: 'detached' })
  expect(await page.getByText('opens the rest of the text').count()).toBe(0)
  await page.close()
  expect(errors).toEqual([])
})
