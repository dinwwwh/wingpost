// WordPress.com: a blog hosted there, signed in to through the person's own free app.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectWordPressCom,
  serverDb,
  signIn,
  signInOn,
  until,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

const wp = () => up.state.wp
let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
})
const publish = async (text: string, more: object = {}, until = 'published') => {
  const post = { channels: ['wordpress-com'], text, action: 'now', ...more }
  return waitForPost(c, (await c.ok('posts.save', post)).id, until)
}

describe('a blog at WordPress.com', () => {
  test('is connected through your own app, and the keys are checked first', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/channels`)
    await page.getByRole('button', { name: 'WordPress.com', exact: true }).click()
    await see(page.locator('.chan-detail'), 'Client Secret')
    await shot(page, 'wordpress-com-keys')
    await page.close()
    const id = 'wordpress-com'
    await c.ok('channels.saveKeys', { id, keys: { clientId: 'wc-app', clientSecret: 'typo' } })
    expect(await c.err('channels.connect', { id })).toContain(
      'WordPress.com refused the Client ID or Client Secret',
    )
    const back = await connectWordPressCom(c)
    expect(back.headers.get('location')).toContain('connected=1')
    const [channel] = await c.ok('channels.list')
    expect(channel).toMatchObject({ status: 'ok', name: 'WordPress.com' })
    expect(channel.account).toMatchObject({ name: 'Ana bakes', handle: 'ana.wordpress.example' })
    // Nor is the token told to anyone.
    expect(JSON.stringify(await c.ok('channels.list'))).not.toContain('wc-token')
    // Signing in again leads to the same blog.
    const { url } = await c.ok('channels.connect', { id })
    expect(new URL(url).searchParams.get('blog')).toBe('77')
  })

  test('says why the sign-in did not work out', async () => {
    const id = 'wordpress-com'
    const back = async (answer: string) => {
      const { url } = await c.ok('channels.connect', { id })
      const state = new URL(url).searchParams.get('state')
      const res = await c.fetch(`oauth/${id}/callback?${answer}&state=${state}`, {
        redirect: 'manual',
      })
      return new URL(res.headers.get('location')!, s.base).searchParams.get('error')
    }
    expect(await back('error=access_denied')).toContain('sign-in was cancelled')
    expect(await back('code=old')).toContain('did not go through. Connect once more.')
    wp().can.upload_files = false
    expect(await back('code=good-code')).toContain('Ask its owner for the role Author or Editor')
    wp().can.upload_files = true
    expect(await back('code=good-code')).toBe(null)
  })

  test('gets an article with its photo and tags, which can be changed and deleted', async () => {
    const pic = await uploadPng(c, 'loaf.png', 'A loaf')
    const post = await publish('Slow rye\n\nFlour and **time**.\n\n#bread #rye', {
      media: [{ id: pic.id }],
    })
    const [there] = wp().posts
    expect(there).toMatchObject({ title: { raw: 'Slow rye' }, featured_media: 500, tags: [1, 2] })
    expect(there.content.raw).toContain('<p>Flour and <strong>time</strong>.</p>')
    expect(post.targets[0].remoteUrl).toBe(`https://ana.wordpress.example/?p=${there.id}`)
    await c.ok('posts.reword', {
      id: post.id,
      channels: ['wordpress-com'],
      text: 'Slower rye\n\nWait.',
    })
    expect(there.title.raw).toBe('Slower rye')
    await c.ok('posts.remove', { id: post.id })
    await until(async () => there.status === 'trash')
  })

  test('brings its comments to the Inbox, and its views, likes and followers to Analytics', async () => {
    const post = await publish('Oven on\n\nCome by at 7.')
    const { id } = wp().posts[0]
    wp().say(id, 'How hot?', 'Bob', 0, 'approved')
    await c.ok('inbox.sync')
    const [thread] = (await c.ok('inbox.threads', {})).threads
    await c.ok('inbox.reply', { key: thread.key, text: '240 degrees' })
    expect(wp().comments[0]).toMatchObject({ post: id, parent: 1, author: 2 })
    const db = serverDb(s)
    db.run('UPDATE metrics SET fetched_at = 0')
    db.close()
    const report = () => c.ok('analytics.report', { days: 7, all: true })
    const each = async () => (await report()).each.find((x: any) => x.postId === post.id)
    await until(async () => (await each())?.likes === 6)
    expect(await each()).toMatchObject({ impressions: 90 + id, likes: 6, replies: 2 })
    await until(async () => (await report()).followers[0]?.count === 412)
    // Who may not see the views still gets the rest.
    wp().can.view_stats = false
    await publish('Oven off')
    await until(async () =>
      (await report()).each.some((x: any) => x.postId !== post.id && x.likes === 6),
    )
    wp().can.view_stats = true
  })

  test('says so when WordPress.com signed it out', async () => {
    wp().out = true
    const post = await publish('Too late\n\nSorry', {}, 'failed')
    expect(post.targets[0].error).toContain('Reconnect WordPress.com')
    wp().out = false
    await signInOn(c, 'wordpress-com')
    await c.ok('posts.retry', { id: post.id })
    await waitForPost(c, post.id, 'published')
  })

  test('is not taken for a WordPress website with an app password', async () => {
    await c.ok('channels.add', { platform: 'wordpress' })
    const keys = { site: 'ana.wordpress.example', username: 'ana', appPassword: 'abcd' }
    await c.ok('channels.saveKeys', { id: 'wordpress', keys })
    const said = await c.ok('channels.test', { id: 'wordpress' })
    expect(JSON.stringify(said)).toContain('Add it as a WordPress.com channel instead')
  })
})
