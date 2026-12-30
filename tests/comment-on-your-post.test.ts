// A comment of your own under a post that is out already.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagram,
  connectLinkedIn,
  connectMastodon,
  connectTelegram,
  connectThreads,
  connectYouTube,
  connectZernio,
  mcpClient,
  mp4,
  signIn,
  until,
  upload,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectInstagram(c)
  await connectLinkedIn(c)
  await connectMastodon(c)
  await connectTelegram(c)
  await connectThreads(c)
  await connectYouTube(c)
  await connectZernio(c)
  await connectZernio(c, 'zernio-linkedin')
  await c.ok('channels.add', { platform: 'webhook' })
  const keys = { name: 'My site', url: 'https://n8n.example/webhook/1' }
  await c.ok('channels.saveKeys', { id: 'webhook', keys })
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  await c.ok('settings.finishSetup')
})
const publish = async (post: object) => {
  const { id } = await c.ok('posts.save', { action: 'now', ...post })
  const p = await waitForPost(c, id, 'published')
  up.clear()
  return p
}
/** The calls that make something on a host. The app looks at the other channels meanwhile. */
const made = (host: string) =>
  up.find((x) => x.method !== 'GET' && x.host === host).map((x) => x.path)

describe('a comment under a post that is out', () => {
  const everywhere = ['x', 'facebook', 'instagram', 'threads', 'linkedin', 'bluesky', 'mastodon']

  test('goes under it on each channel, and nothing else is sent again', async () => {
    const image = await uploadPng(c)
    const p = await publish({
      channels: everywhere,
      text: 'Fresh bread',
      thread: ['Every day'],
      media: [{ id: image.id }],
    })
    const text = 'Order: https://cafe.com/order'
    expect(await c.ok('posts.comment', { id: p.id, channels: everywhere, text })).toEqual({
      failed: [],
    })
    // The words of the post are in none of the calls.
    const sent = up
      .find((x) => x.method !== 'GET' && !x.body?.scrape)
      .map((x) => JSON.stringify(x.body ?? ''))
    expect(sent.filter((x) => /Fresh bread|Every day/.test(x))).toEqual([])
    expect(sent.filter((x) => x.includes('cafe.com/order'))).toHaveLength(everywhere.length)
    const [tweet] = up.find((x) => x.path === '/2/tweets')
    const now = await c.ok('posts.get', { id: p.id })
    expect(now.firstComment).toBe(text)
    expect(now.status).toBe('published')
    expect(+now.publishedAt).toBe(+p.publishedAt)
    // Under the last post of the thread there.
    expect(tweet.body.text).toBe(text)
    expect(tweet.body.reply.in_reply_to_tweet_id).not.toBe(
      p.targets.find((t: any) => t.channelId === 'x').remoteId,
    )
    const [log] = await c.ok('audit.list', { action: 'post.comment' })
    expect(log.summary).toBe(
      'Added a comment under “Fresh bread” on X, Facebook, Instagram, Threads, LinkedIn, Bluesky, and Mastodon. It says “Order: https://cafe.com/order”',
    )
    // One is enough: the Inbox is for the rest.
    expect(await c.err('posts.comment', { id: p.id, channels: ['x'], text: 'More' })).toBe(
      '409 This post has a first comment already.',
    )

    // Deleted with the post.
    up.clear()
    await c.ok('posts.remove', { id: p.id })
    await Bun.sleep(1000)
    expect(up.find((x) => x.method === 'DELETE' && x.path.startsWith('/2/tweets/'))).toHaveLength(3)
  })

  test('pressed twice, it is sent once, and other posts stay as they are', async () => {
    const other = await publish({ channels: ['mastodon'], text: 'Something else' })
    const p = await publish({ channels: ['mastodon'], text: 'New hours' })
    const send = () =>
      c.call('posts.comment', { id: p.id, channels: ['mastodon'], text: 'From Monday' })
    // The first is still on its way when the second comes.
    const hold = { method: 'POST', status: 200, body: {}, lost: true, hangMs: 500 }
    up.fail['/api/v1/statuses'] = hold
    const both = await Promise.all([send(), send()])
    expect(both.map((r) => r.status).toSorted((x, y) => x - y)).toEqual([200, 409])
    // Pressed once more, after it is there.
    expect((await send()).status).toBe(200)
    expect(made('social.example')).toEqual(['/api/v1/statuses'])
    expect((await c.ok('posts.get', { id: other.id })).firstComment).toBeNull()
  })

  test('a channel that is signed out says so in Settings too', async () => {
    const p = await publish({ channels: ['mastodon'], text: 'New menu' })
    up.fail['/api/v1/statuses'] = {
      method: 'POST',
      status: 401,
      body: { error: 'Revoked' },
      times: 1,
    }
    const args = { id: p.id, channels: ['mastodon'], text: 'Come and see' }
    expect((await c.ok('posts.comment', args)).failed).toHaveLength(1)
    const { channels } = await c.ok('state')
    expect(channels.find((x: any) => x.id === 'mastodon').status).toBe('expired')
    await c.ok('channels.test', { id: 'mastodon' })
    expect((await c.ok('posts.comment', args)).failed).toEqual([])
  })

  test('goes under a video on YouTube', async () => {
    const video = await upload(c, mp4(3), 'clip.mp4')
    const p = await publish({
      channels: ['youtube'],
      text: 'How we bake',
      media: [{ id: video.id }],
    })
    await c.ok('posts.comment', { id: p.id, channels: ['youtube'], text: 'The recipe' })
    expect(made('www.googleapis.com')).toEqual(['/youtube/v3/commentThreads'])
  })

  test('failed on one channel, it is sent there again and nowhere else', async () => {
    const p = await publish({ channels: ['x', 'bluesky'], text: 'Open on Sunday' })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Comments')
    await page.goto(`${s.base}?post=${p.id}`)
    const dialog = page.getByRole('dialog')
    await page.setViewportSize({ width: 390, height: 844 })
    await dialog.getByRole('button', { name: 'Add a comment' }).waitFor()
    await shot(page, 'comment-phone')
    await page.setViewportSize({ width: 1280, height: 900 })
    await dialog.getByRole('button', { name: 'Add a comment' }).click()
    const box = dialog.getByRole('group', { name: 'Add a comment' })
    await box.getByLabel('Comment on X and Bluesky').fill('Book: https://cafe.com')
    await see(box, 'X charges $0.20')
    await shot(page, 'comment')
    up.fail['com.atproto.repo.createRecord'] = {
      method: 'POST',
      status: 400,
      body: { error: 'InvalidRequest', message: 'Not now' },
      times: 1,
    }
    await box.getByRole('button', { name: 'Send' }).click()
    await see(box.getByRole('alert'), 'Bluesky: ')
    await see(box.getByRole('alert'), 'Not now')
    await shot(page, 'comment-failed')
    expect(up.find((x) => x.path === '/2/tweets')).toHaveLength(1)
    // Left for later, the post still offers it for Bluesky, and shows it on X alone.
    await page.goto(`${s.base}?post=${p.id}`)
    const preview = dialog.locator('.cm-prev')
    await see(preview, 'Book: cafe.com')
    await dialog.getByRole('button', { name: 'Preview on Bluesky' }).click()
    await gone(preview.getByText('Book: cafe.com'))
    await dialog.getByRole('button', { name: 'Add a comment' }).click()
    expect(await box.getByLabel('Comment on Bluesky').inputValue()).toBe('Book: https://cafe.com')
    await box.getByRole('button', { name: 'Send' }).click()
    await see(page.locator('.toast'), 'Comment added')
    expect(up.find((x) => x.path === '/2/tweets')).toHaveLength(1)
    // A post that has one: the button is gone.
    await page.goto(`${s.base}?post=${p.id}`)
    await see(dialog, 'Book: https://cafe.com')
    expect(await dialog.getByRole('button', { name: 'Add a comment' }).count()).toBe(0)
    await page.close()
    expect(errors).toEqual([])
  })

  test('goes under a post sent through Zernio, and is deleted with it', async () => {
    const channels = ['zernio-x', 'zernio-linkedin']
    const p = await publish({ channels, text: 'Hiring' })
    const args = { id: p.id, channels, text: 'Write to jobs@cafe.com' }
    // One answer is lost: sent again, it is the same comment to Zernio.
    up.fail['/v2/comments'] = { method: 'POST', status: 500, body: {}, times: 1 }
    expect((await c.ok('posts.comment', args)).failed).toHaveLength(1)
    expect((await c.ok('posts.comment', args)).failed).toEqual([])
    const sent = up.find((x) => x.method === 'POST' && x.path === '/v2/comments')
    expect(sent).toHaveLength(3)
    expect(new Set(sent.map((x) => x.headers['idempotency-key'])).size).toBe(2)
    expect(sent[0].body.text).toBe('Write to jobs@cafe.com')
    expect((await c.ok('posts.get', { id: p.id })).firstComment).toBe('Write to jobs@cafe.com')
    up.clear()
    await c.ok('posts.remove', { id: p.id })
    const deleted = (path: string) =>
      up.find((x) => x.host === 'api.zernio.com' && x.path.includes(path) && x.method !== 'GET')
    await until(async () => deleted('/platform-deletions').length === 2)
    expect(deleted('/comments/')).toHaveLength(2)
  })

  test('can be sent again when Zernio could not tell whether it is there', async () => {
    const channels = ['zernio-x']
    const p = await publish({ channels, text: 'Open late' })
    const args = { id: p.id, channels, text: 'Until ten' }
    up.state.zUnsure = 1
    expect((await c.ok('posts.comment', args)).failed).toMatchObject([
      { error: expect.stringContaining('look before you send it again') },
    ])
    expect((await c.ok('posts.comment', args)).failed).toEqual([])
    expect((await c.ok('posts.get', { id: p.id })).firstComment).toBe('Until ten')
  })

  test('says why where it cannot go', async () => {
    const p = await publish({ channels: ['telegram', 'webhook', 'bluesky'], text: 'Closed' })
    const { failed } = await c.ok('posts.comment', {
      id: p.id,
      channels: ['webhook', 'bluesky'],
      text: 'Until Monday',
    })
    expect(failed).toMatchObject([
      { channel: 'webhook', error: 'Webhook takes no comment once a post is out.' },
    ])
    const q = await publish({ channels: ['bluesky'], text: 'Closed' })
    // Deleted in the app of the platform.
    up.fail['com.atproto.repo.getRecord'] = {
      status: 400,
      body: { error: 'RecordNotFound', message: 'Could not locate record' },
      times: 1,
    }
    const gone = { id: q.id, channels: ['bluesky'], text: 'Hi' }
    expect((await c.ok('posts.comment', gone)).failed).toMatchObject([
      { error: 'The post is no longer on Bluesky.' },
    ])
    const say = (text: string, channels = ['bluesky']) =>
      c.err('posts.comment', { id: q.id, channels, text })
    expect(await say('a'.repeat(301))).toBe(
      '400 The first comment is 1 character too long for Bluesky.',
    )
    expect(await say('Hi', ['telegram'])).toContain('Telegram takes no first comment')
    const draft = await c.ok('posts.save', { channels: ['x'], text: 'Later', action: 'draft' })
    expect(await c.err('posts.comment', { id: draft.id, channels: ['x'], text: 'Hi' })).toBe(
      '409 Only a published post can get a comment here.',
    )
  })

  test('is not for someone with Draft access', async () => {
    const p = await publish({ channels: ['bluesky'], text: 'Holidays' })
    const helper = await signIn(s, 'draft', 'Helper')
    const args = { id: p.id, channels: ['bluesky'], text: 'Hi' }
    expect(await helper.err('posts.comment', args)).toStartWith('403')
    expect(made('pds.example')).toEqual([])
  })

  test('an AI app can add it too', async () => {
    const p = await publish({ channels: ['mastodon'], text: 'A good week' })
    const { token } = await c.ok('tokens.create', { name: 'Agent', scope: 'write' })
    const call = mcpClient(s.base, token)
    const args = { id: p.id, channels: ['mastodon'], text: 'Thank you all' }
    const r = await call('tools/call', { name: 'comment_on_post', arguments: args })
    expect(JSON.parse(r.body.result.content[0].text)).toMatchObject({
      first_comment: 'Thank you all',
    })
    expect(made('social.example')).toEqual(['/api/v1/statuses'])
  })
})
