// Posts made by hand, or before Wingpost: added from the account, so Analytics counts them too.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { browser, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagram,
  connectMastodon,
  connectTelegram,
  connectThreads,
  connectZernio,
  PNG,
  type Server,
  serverDb,
  signIn,
  startServer,
  uploadPng,
  waitForPost,
} from './harness'
import { startUpstream } from './upstream'

/** Noon, some days ago. */
const day = (n: number) => new Date(new Date(Date.now() - n * 86400_000).setUTCHours(12, 0, 0, 0))
const meta = (t: Date) => t.toISOString().replace(/\.\d+Z$/, '+0000')
const published = async (c: Client) =>
  (await c.ok('posts.list', { status: ['published'] })).map((p: any) => p.text)

describe('posts made outside Wingpost', () => {
  let s: Server, up: ReturnType<typeof startUpstream>, c: Client
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    c = await signIn(s, 'full', 'Owner')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    await connectMastodon(c)
    await connectThreads(c)
    await connectInstagram(c)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })
  const bring = async (channel: string) => (await c.ok('posts.bringIn', { channel })).added
  const byText = async (text: string) =>
    (await c.ok('posts.list', { status: ['published'] })).find((p: any) => p.text === text)

  test('Bluesky: my own posts are added with full links, not what I reposted', async () => {
    const post = (key: string, record: object) => ({
      post: {
        uri: `at://did:plc:me/app.bsky.feed.post/${key}`,
        author: { handle: 'me.bsky.social' },
        record: { createdAt: day(3).toISOString(), ...record },
        indexedAt: day(3).toISOString(),
      },
    })
    const link = 'https://example.com/a-long-page-about-tea'
    up.state.listed['/xrpc/app.bsky.feed.getAuthorFeed'] = {
      feed: [
        post('one', { text: 'Two cups', embed: { images: [{}, {}] } }),
        post('two', {
          text: 'Read example.com/a-lo...',
          facets: [
            {
              index: { byteStart: 5, byteEnd: 24 },
              features: [{ $type: 'app.bsky.richtext.facet#link', uri: link }],
            },
          ],
        }),
        { ...post('theirs', { text: 'By a friend' }), reason: { by: {} } },
        post('then', { text: 'And a third', reply: { parent: { uri: post('one', {}).post.uri } } }),
      ],
    }
    expect(await bring('bluesky')).toBe(2)
    expect(await byText('Two cups')).toMatchObject({
      thread: ['And a third'],
      outside: true,
      filesWere: 'photos',
      publishedAt: day(3),
      targets: [{ remoteUrl: 'https://bsky.app/profile/me.bsky.social/post/one' }],
    })
    expect(await byText(`Read ${link}`)).toMatchObject({ filesWere: null })
    expect(await byText('By a friend')).toBeUndefined()
    // Asked again, it adds only what is new.
    expect(await bring('bluesky')).toBe(0)
  })

  test('photos deleted here come back from the channel, each on its post of the thread', async () => {
    const media = [
      { id: (await uploadPng(c, 'one.png')).id },
      { id: (await uploadPng(c, 'two.png')).id, part: 1 },
    ]
    const { id } = await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'A walk',
      thread: ['And back'],
      media,
      action: 'now',
    })
    await waitForPost(c, id, 'published')
    const embed = { images: [{ alt: 'A red dot', image: { ref: { $link: 'blob1' } } }] }
    up.state.listed['/xrpc/app.bsky.feed.getPosts'] = { posts: [{ record: { embed } }] }
    for (const m of media) await c.ok('media.remove', { id: m.id })
    up.state.listed['/xrpc/com.atproto.sync.getBlob'] = 'gone'
    expect(await c.err('posts.bringFiles', { id })).toContain('They could not be copied.')
    up.state.listed['/xrpc/com.atproto.sync.getBlob'] = PNG
    const all = await Promise.all([1, 2].map(() => c.ok('posts.bringFiles', { id })))
    expect(all.map((r) => r.missing)).toEqual([false, false])
    const post = await c.ok('posts.get', { id })
    expect(post.media.map((m: any) => [m.part, m.alt])).toEqual([
      [0, 'A red dot'],
      [1, 'A red dot'],
    ])
    const said = (await c.ok<any[]>('audit.list', {})).map((a): string => a.summary)
    expect(said.filter((x) => x === 'Copied the photos or video of “A walk” here')).toHaveLength(1)
  })

  test('Mastodon: a poll comes with its answers, messages to some people are left out', async () => {
    const status = (id: string, more: object) => ({
      id,
      url: `https://social.example/@me/${id}`,
      created_at: day(4).toISOString(),
      visibility: 'public',
      media_attachments: [],
      ...more,
    })
    up.state.listed['/api/v1/accounts/101/statuses'] = [
      status('s3', { content: '<p>Tea &amp; cake</p>', media_attachments: [{ type: 'image' }] }),
      status('s2', { content: '<p>Only for you</p>', visibility: 'direct' }),
      status('s1', {
        content: '<p>Tea?</p>',
        poll: { options: [{ title: 'Yes' }, { title: 'No' }] },
      }),
    ]
    expect(await bring('mastodon')).toBe(2)
    expect(await byText('Tea?')).toMatchObject({ poll: { options: ['Yes', 'No'] } })
    expect(await byText('Tea & cake')).toMatchObject({ filesWere: 'photo' })
    // One of them can get a comment of yours too.
    const { id } = await byText('Tea & cake')
    const comment = { id, channels: ['mastodon'], text: 'All day' }
    expect(await c.ok('posts.comment', comment)).toEqual({ failed: [] })
    const sent = up.find((x) => x.method === 'POST' && x.path === '/api/v1/statuses')
    expect(sent.at(-1)!.body).toMatchObject({ status: 'All day', in_reply_to_id: 's3' })
  })

  test('the same words on Facebook, Threads and Instagram within an hour are one post', async () => {
    const at = (m: number) => meta(new Date(+day(5) + m * 60_000))
    up.state.listed['/v25.0/555/posts'] = {
      data: [
        {
          id: '555_70',
          message: 'We open today',
          permalink_url: 'https://www.facebook.com/555/posts/70',
          created_time: at(0),
          attachments: { data: [{ media_type: 'photo' }] },
        },
        // A new cover photo: nothing to say.
        {
          id: '555_71',
          permalink_url: 'https://www.facebook.com/555/posts/71',
          created_time: at(1),
        },
      ],
    }
    const one = (id: string, more: object) => ({
      id,
      permalink: `https://there.example/${id}`,
      timestamp: at(20),
      media_type: 'IMAGE',
      ...more,
    })
    up.state.listed['/v1.0/me/threads'] = {
      data: [
        one('t1', { text: 'We open today' }),
        one('t2', { text: 'By a friend', media_type: 'REPOST_FACADE' }),
        // Said in the same hour, but other words: a post of its own.
        one('t3', { text: 'Rye is ready' }),
      ],
    }
    up.state.listed['/v26.0/88/media'] = {
      data: [
        one('i1', { caption: 'We open today' }),
        one('i2', { media_type: 'VIDEO', timestamp: at(-3000) }),
      ],
    }
    expect(await bring('facebook')).toBe(1)
    expect(await bring('threads')).toBe(2)
    expect(await bring('instagram')).toBe(2)
    const post = await byText('We open today')
    expect(post.targets.map((t: any) => [t.channelId, t.remoteId]).toSorted()).toEqual([
      ['facebook', '555_70'],
      ['instagram', 'i1'],
      ['threads', 't1'],
    ])
    expect((await published(c)).filter((t: string) => t === 'We open today')).toHaveLength(1)
    expect((await byText('Rye is ready')).targets).toHaveLength(1)
    // A film with no words is one too.
    expect(await byText('')).toMatchObject({ filesWere: 'video' })
  })

  test('X: links read as they were written, and a second time only newer posts are paid for', async () => {
    up.state.listed['/2/users/42/tweets'] = {
      data: [
        {
          id: '700',
          text: 'Tea &amp; https://t.co/a https://t.co/b',
          created_at: day(2).toISOString(),
          entities: {
            urls: [
              { url: 'https://t.co/a', expanded_url: 'https://example.com/tea' },
              { url: 'https://t.co/b', expanded_url: 'https://x.com/x', media_key: '7_1' },
            ],
          },
          attachments: { media_keys: ['7_1'] },
        },
      ],
    }
    const asked = () => up.find((r) => r.path === '/2/users/42/tweets').at(-1)!.query
    expect(await bring('x')).toBe(1)
    expect(asked().start_time).toBeUndefined()
    expect(await byText('Tea & https://example.com/tea')).toMatchObject({ filesWere: 'video' })
    expect(await bring('x')).toBe(0)
    expect(asked().start_time).toBe(day(2).toISOString())
  })

  test('through Zernio: read from the network, fewer the second time where each read is paid', async () => {
    await connectZernio(c)
    const row = (id: string, more: object) => ({
      id,
      platform: 'twitter',
      message: id,
      createdTime: day(6).toISOString(),
      permalink: `https://x.com/me_x/status/${id}`,
      mediaType: null,
      ...more,
    })
    up.state.listed['/v2/accounts/zx1/posts'] = {
      data: [
        row('Sent by hand', { mediaType: 'photo' }),
        row('A film', { mediaType: 'VIDEO' }),
        row('By another Page', { isOwner: false }),
      ],
      pagination: { nextCursor: null, hasMore: false },
    }
    const asked = () => up.find((r) => r.path === '/v2/accounts/zx1/posts').at(-1)!.query.limit
    expect(await bring('zernio-x')).toBe(2)
    expect(asked()).toBe('100')
    expect(await byText('Sent by hand')).toMatchObject({
      filesWere: 'photo',
      targets: [{ remoteUrl: 'https://x.com/me_x/status/Sent by hand' }],
    })
    expect(await byText('A film')).toMatchObject({ filesWere: 'video' })
    expect(await bring('zernio-x')).toBe(0)
    expect(asked()).toBe('25')
    await connectZernio(c, 'zernio-linkedin')
    expect(await c.err('posts.bringIn', { channel: 'zernio-linkedin' })).toContain(
      'does not let apps read your posts',
    )
  })

  test('a post sent from here is not added again, even one Wingpost is not sure of', async () => {
    const m = await uploadPng(c, 'tea.png')
    const { id } = await c.ok('posts.save', {
      channels: ['mastodon'],
      text: 'Sent from here',
      media: [{ id: m.id, alt: '' }],
      action: 'now',
    })
    const mine = await waitForPost(c, id, 'published')
    const now = new Date().toISOString()
    const status = (id: string, text: string) => ({
      id,
      url: 'https://social.example/@me/x',
      created_at: now,
      content: `<p>${text}</p>`,
    })
    up.state.listed['/api/v1/accounts/101/statuses'] = [
      status(mine.targets[0].remoteId, 'Sent from here'),
    ]
    expect(await bring('mastodon')).toBe(0)
    // Its answer got lost: what came out then may be that post.
    const db = serverDb(s)
    db.run(
      "UPDATE post_targets SET status = 'failed', sending = 0, sent_at = ?, remote_id = NULL, remote_parts = NULL WHERE post_id = ?",
      [Date.now(), id],
    )
    db.close()
    expect(await bring('mastodon')).toBe(0)
  })

  test('a channel that does not let apps read posts says so, and a Draft session cannot add any', async () => {
    await connectTelegram(c)
    expect(await c.err('posts.bringIn', { channel: 'telegram' })).toContain(
      'Telegram does not let apps read your posts.',
    )
    const draft = await signIn(s, 'draft')
    expect((await draft.call('posts.bringIn', { channel: 'x' })).status).toBe(403)
    const said = (await c.ok('audit.list', {})).map((a: any) => a.summary)
    expect(said).toContain('Added 2 posts made outside Wingpost from Bluesky')
    expect(said).toContain('Added a post made outside Wingpost from X')
  })
})

openBrowser()

test('Analytics adds my earlier posts at the press of a button, and counts them', async () => {
  const c = await signIn(s, 'full', 'API')
  await c.ok('settings.finishSetup')
  await connectAll(c)
  up.state.listed['/xrpc/app.bsky.feed.getAuthorFeed'] = {
    feed: [1, 2, 3].map((n) => ({
      post: {
        uri: `at://did:plc:me/app.bsky.feed.post/p${n}`,
        author: { handle: 'me.bsky.social' },
        record: {
          text: `By hand ${n}`,
          createdAt: day(n).toISOString(),
          embed: { images: [{}] },
        },
        indexedAt: day(n).toISOString(),
      },
    })),
  }
  up.state.listed['/v25.0/555/posts'] = { data: [] }
  up.state.listed['/2/users/42/tweets'] = { meta: {} }
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'full', 'Desk')
  await page.getByRole('link', { name: 'Analytics' }).click()
  await see(page.locator('.empty').first(), 'No published posts')
  // What to do about it comes first.
  await see(page.locator('.an-sec h3').first(), 'Posts made outside Wingpost')
  await shot(page, 'bring-in-empty')
  // X charges for reading: the price is said before anything is read.
  const part = page.getByRole('region', { name: 'Posts made outside Wingpost' })
  const add = part.getByRole('button')
  await see(part, 'Reading them on X costs at most $0.50 of your credits.')
  await add.click()
  await see(add, 'Click again to pay and add')
  expect(up.find((r) => r.path === '/2/users/42/tweets')).toHaveLength(0)
  await shot(page, 'bring-in-price')
  await add.click({ delay: 600 })
  await see(page.locator('.toast'), '3 posts added')
  await see(page.locator('.kpi', { hasText: 'Posts' }).locator('.kpi-v'), '3')
  await see(page.locator('.kpi', { hasText: 'Engagements' }).locator('.kpi-v'), '39')
  await shot(page, 'bring-in-done')
  // Nothing new the next time.
  await add.click()
  await add.click({ delay: 600 })
  await see(page.locator('.toast').first(), 'Nothing new: every post is here already')
  // The post itself says where it was made.
  await page.getByRole('button', { name: 'By hand 1' }).click()
  await see(page.locator('.cm'), 'Made outside Wingpost. Its photo is only on the channel.')
  await shot(page, 'bring-in-post')
  // Duplicate takes its photo along, once it is here.
  const embed = { images: [{ alt: 'A red dot', image: { ref: { $link: 'blob1' } } }] }
  up.state.listed['/xrpc/app.bsky.feed.getPosts'] = { posts: [{ record: { embed } }] }
  up.state.listed['/xrpc/com.atproto.sync.getBlob'] = PNG
  await page.getByRole('button', { name: 'Copy it here' }).click()
  await see(page.locator('.cm .thumb'))
  await see(page.locator('.cm').getByText('Made outside Wingpost.', { exact: true }))
  await shot(page, 'bring-in-photo')
  await page.getByRole('button', { name: 'Duplicate' }).click()
  await see(page.locator('.toast'), 'A copy of the post, as a new post')
  await see(page.locator('.cm .thumb'))
  await page.keyboard.press('Escape')
  await gone(page.locator('.cm'))
  await page.close()
}, 60_000)
