// A post on Threads is listed under a topic, which people can follow.
import { describe, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectThreads,
  connectZernio,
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
  // Threads fetches the photos itself.
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  return c
}
const send = async (post: object) => {
  const c = await ready()
  const p = await c.ok('posts.save', { action: 'now', text: 'What I read this week', ...post })
  return waitForPost(c, p.id, 'published')
}
/** What the newest posts on Threads were made of, the newest first. */
const made = (n: number) =>
  up.state.thPosts.slice(0, n).map((x) => up.state.thContainers[x.container])

describe('a topic on Threads', () => {
  test('a post is listed under it, once per thread, with or without photos', async () => {
    const c = await ready()
    const topic = '#Book Threads'
    const channels = ['threads', 'x']
    const out = await send({ channels, topic, thread: ['And next week'] })
    expect(out.targets.map((t: any) => t.error)).toEqual([null, null])
    expect(made(2).map((x) => x.topic_tag)).toEqual([undefined, 'Book Threads'])

    const media = []
    for (const name of ['one.png', 'two.png']) media.push({ id: (await uploadPng(c, name)).id })
    await send({ channels, topic, media: media.slice(1) })
    expect(made(1)[0]).toMatchObject({ media_type: 'IMAGE', topic_tag: 'Book Threads' })
    await send({ channels, topic, media })
    expect(made(1)[0]).toMatchObject({ media_type: 'CAROUSEL', topic_tag: 'Book Threads' })
    for (const id of made(1)[0].children.split(','))
      expect(up.state.thContainers[id].topic_tag).toBeUndefined()

    await send({ channels })
    expect(made(1)[0].topic_tag).toBeUndefined()
  })

  test('through Zernio it is too', async () => {
    const c = await ready()
    up.state.zAccounts.push({ ...up.state.zAccounts[0], id: 'zth', platform: 'threads' })
    const ids = ['zernio-threads', 'zernio-x']
    for (const id of ids) await connectZernio(c, id)
    await send({ channels: ids, topic: 'Book Threads' })
    const options = up.state.zPosts.slice(-2).map((x) => x.platforms[0])
    expect(
      Object.fromEntries(options.map((x: any) => [x.platform, x.platformOptions?.topicTag])),
    ).toEqual({ threads: 'Book Threads', twitter: undefined })
    for (const id of ids) await c.ok('channels.remove', { id })
  })

  test('one Threads would refuse is refused before the post goes out', async () => {
    const c = await ready()
    const check = (post: object) =>
      c.ok('posts.check', { channels: ['threads'], text: 'Hi', action: 'now', ...post })
    const no = ['A topic on Threads takes no “.” or “&”. Leave them out.']
    expect((await check({ topic: 'Node.js' })).problems).toEqual(no)
    expect((await check({ topic: 'R&B' })).problems).toEqual(no)
    expect((await check({ topic: 'Jazz' })).problems).toEqual([])
    // Nothing to do with a post that does not go to Threads.
    expect((await check({ topic: 'R&B', channels: ['x'] })).problems).toEqual([])
    const long = { channels: ['threads'], text: 'Hi', topic: 'x'.repeat(51), action: 'draft' }
    expect(await c.err('posts.save', long)).toContain('A topic takes at most 50 characters.')
  })

  test('an AI agent picks one, and an edit that does not say leaves it so', async () => {
    const c = await ready()
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const list: any[] = await tool('list_channels', {})
    expect(list.filter((x) => x.options?.includes('threads_topic')).map((x) => x.id)).toEqual([
      'threads',
    ])
    const post = { channels: ['threads'], text: 'A review', threads_topic: 'Book Threads' }
    const { id } = await tool('create_draft', post)
    expect(await tool('update_post', { id, text: 'A long review' })).toMatchObject({
      text: 'A long review',
      threads_topic: 'Book Threads',
    })
    expect((await tool('update_post', { id, threads_topic: null })).threads_topic).toBeUndefined()
  })

  test('the composer offers it, shows it beside your name, and keeps it', async () => {
    await ready()
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Notebook')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const field = dialog.getByRole('textbox', { name: 'Topic on Threads' })
    await dialog.getByLabel('Post text').fill('Three books for the winter')
    await dialog.getByRole('button', { name: 'More options' }).click()
    await dialog.getByRole('button', { name: 'Topic on Threads' }).click()
    await field.fill('#Book Threads')
    await see(dialog.locator('.pv-p-threads .pvf-h'), '› Book Threads')
    await field.scrollIntoViewIfNeeded()
    await shot(page, '06o-topic')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    await see(page.locator('.toast'), 'Draft saved')
    await page.goto(s.base + 'queue?filter=draft')
    await page.locator('.qrow', { hasText: 'Three books' }).click()
    await see(field)
    expect(await field.inputValue()).toBe('Book Threads')
    await dialog.getByRole('switch', { name: 'Topic on Threads' }).click()
    await see(dialog.getByRole('button', { name: 'Topic on Threads' }))

    // The next post offers it again.
    await page.goto(s.base + 'queue')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    await dialog.getByRole('button', { name: 'Topic on Threads' }).click()
    await dialog.getByRole('group', { name: 'Topics you used' }).getByText('Book Threads').click()
    expect(await field.inputValue()).toBe('Book Threads')
    await shot(page, '06o-topics-used')
    await page.close()
    expect(errors).toEqual([])
  })
})
