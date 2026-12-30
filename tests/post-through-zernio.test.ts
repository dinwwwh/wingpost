// Posts to X, Facebook, Instagram, Threads and LinkedIn through a Zernio account.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import {
  type Client,
  connectZernio,
  GIF,
  photo,
  sendStill,
  type Server,
  serverDb,
  signIn,
  startServer,
  until,
  upload as addFile,
  uploadMp4,
  uploadPng,
  waitForPost,
} from './harness'
import { startUpstream } from './upstream'

describe('posting through Zernio', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Client
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    c = await signIn(s, 'full', 'Laptop')
    // One API key for all of them, as the page offers.
    await connectZernio(c)
    for (const platform of ['zernio-linkedin', 'zernio-instagram']) {
      await c.ok('channels.add', { platform, app: 'zernio' })
      await c.ok('channels.test', { id: platform })
    }
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })
  const zPosts = () =>
    up.find((x) => x.host === 'api.zernio.com' && x.path === '/v2/posts' && x.method === 'POST')

  const comments = () => up.find((x) => x.path === '/v2/comments' && x.method === 'POST')

  test('a thread with a photo goes to X as one Zernio thread, and LinkedIn gets the first comment', async () => {
    const a = await uploadPng(c, 'shot.png')
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['zernio-x', 'zernio-linkedin'],
      text: 'Hello from Zernio',
      thread: ['Part two'],
      firstComment: 'Link in here',
      media: [{ id: a.id }],
      action: 'now',
    })
    const out = await waitForPost(c, p.id, 'published')
    // The photo goes to Zernio itself (a reserved upload, as Zernio takes only small files
    // sent with the request): this server need not be reachable from the internet.
    expect(up.state.zUploads.map((u) => [u.type, u.name])).toEqual([
      ['image/png', 'shot.png'],
      ['image/png', 'shot.png'],
    ])
    const sent = Object.fromEntries(zPosts().map((x) => [x.body.platforms[0].platform, x.body]))
    const photo = {
      type: 'image',
      url: expect.stringMatching(/^https:\/\/media\.zernio\.example\//),
      altText: 'A tiny test image',
    }
    expect(sent.twitter).toMatchObject({
      content: 'Hello from Zernio',
      publishNow: true,
      mediaItems: [photo],
      platforms: [
        {
          accountId: 'zx1',
          platformOptions: {
            threadItems: [
              { content: 'Hello from Zernio', mediaItems: [photo] },
              { content: 'Part two' },
              { content: 'Link in here' },
            ],
          },
        },
      ],
    })
    // On LinkedIn the thread and the first comment go under the post, one by one.
    expect(sent.linkedin).toMatchObject({
      content: 'Hello from Zernio',
      platforms: [{ accountId: 'zl1' }],
    })
    const postId = out.targets.find((t: any) => t.channelId === 'zernio-linkedin').remoteId
    expect(comments().map((x) => x.body)).toEqual([
      { accountId: 'zl1', postId, text: 'Part two' },
      { accountId: 'zl1', postId, text: 'Link in here' },
    ])
    // Each create carries a key, so Zernio never makes it twice.
    expect(zPosts().every((x) => x.headers['idempotency-key'] === x.body.externalId)).toBe(true)
    const x = out.targets.find((t: any) => t.channelId === 'zernio-x')
    expect(x.remoteId).toStartWith('zp')
    expect(x.remoteUrl).toBe(`https://twitter.example/posts/${x.remoteId}`)
  })

  test('a post that repeats every day waits until Zernio takes the same words again', async () => {
    const again = async () => {
      const post = { channels: ['zernio-x'], text: 'Good morning', action: 'now' }
      return (await c.ok('posts.save', post)).id as string
    }
    await waitForPost(c, await again(), 'published')
    // The same day: it says why, and what to do.
    const no = await waitForPost(c, await again(), 'failed')
    expect(no.failReason).toBe(
      'X via Zernio: Zernio sends the same post to an account only once in 24 hours. Change its words, or retry later.',
    )
    // The next day, two hours early: it is not asked again before then.
    const first = up.state.zPosts.find((x) => x.content === 'Good morning')
    first.createdAt = new Date(Date.now() - 22 * 3600_000).toISOString()
    const early = await again()
    await until(async () => (await c.ok('posts.get', { id: early })).failReason)
    const db = serverDb(s)
    const row = db.query('SELECT retry_at FROM post_targets WHERE post_id = ?').get(early) as any
    db.close()
    expect(row.retry_at - Date.now()).toBeGreaterThan(1.9 * 3600_000)
    await c.ok('posts.remove', { id: early })
    // A few seconds early.
    first.createdAt = new Date(Date.now() - 24 * 3600_000 + 3000).toISOString()
    const id = await again()
    await until(async () => (await c.ok('posts.get', { id })).failReason)
    expect(await c.ok('posts.get', { id })).toMatchObject({
      status: 'scheduled',
      failReason: expect.stringMatching(/once in 24 hours\. Trying again at /),
    })
    await waitForPost(c, id, 'published')
  })

  test('a post Zernio could not confirm, and does not have, is sent again', async () => {
    up.state.zUnsure = 1
    const post = { channels: ['zernio-x'], text: 'Good evening', action: 'now' }
    await waitForPost(c, (await c.ok('posts.save', post)).id, 'published')
    expect(up.state.zPosts.filter((x) => x.content === 'Good evening')).toHaveLength(1)
  })

  test('a post that waits at Zernio, as it sends only so many an hour, is looked at again then', async () => {
    up.state.zLater = 8000
    const post = { channels: ['zernio-x'], text: 'One of many', action: 'now' }
    const { id } = await c.ok('posts.save', post)
    await until(async () => (await c.ok('posts.get', { id })).failReason)
    up.state.zLater = 0
    expect(await c.ok('posts.get', { id })).toMatchObject({
      status: 'scheduled',
      failReason: expect.stringMatching(/25 posts an hour, so this one waits there\. Trying again/),
    })
    await waitForPost(c, id, 'published')
    expect(up.state.zPosts.filter((x) => x.content === 'One of many')).toHaveLength(1)
  })

  test('with an empty Zernio balance, a post on X says so, and can be retried once funds are there', async () => {
    const channels = await c.ok<any[]>('channels.list')
    const costs = channels.filter((x) => x.linkCost).map((x) => x.platform)
    expect(costs).toContain('zernio-x')
    expect(costs).not.toContain('zernio-facebook')
    const message = 'Insufficient balance: this post costs $0.015.'
    up.fail['api.zernio.com/v2/posts'] = {
      status: 402,
      body: { error: { code: 'insufficient_balance', message } },
      method: 'POST',
      times: 1,
    }
    const post = { channels: ['zernio-x'], text: 'Paid for by the post', action: 'now' }
    const { id } = await c.ok('posts.save', post)
    expect((await waitForPost(c, id, 'failed')).failReason).toBe(
      'X via Zernio: Zernio X post failed: your Zernio balance is empty. Add funds in Zernio under Billing, then try again.',
    )
    await c.ok('posts.retry', { id })
    await waitForPost(c, id, 'published')
  })

  test('a post that Zernio says may be out is never sent again by itself', async () => {
    up.clear()
    up.state.zFail.push({
      message: 'X did not answer. The post may already be live',
      category: 'platform_error',
    })
    const post = { channels: ['zernio-x'], text: 'Is it there?', action: 'now' }
    const { id } = await c.ok('posts.save', post)
    const no = await waitForPost(c, id, 'failed')
    expect(no.failReason).toContain('If you see it on X via Zernio, mark it as published.')
    const retries = () => up.find((x) => x.path.endsWith('/retries'))
    expect(retries()).toHaveLength(0)
    // You looked, and it is not there.
    await c.ok('posts.retry', { id })
    await waitForPost(c, id, 'published')
    expect(retries()).toHaveLength(1)
  })

  test('a thread that Zernio could not finish is not sent again by itself, as its start may be out', async () => {
    up.clear()
    up.state.zFail.push({ message: 'X refused item 2.', category: 'platform_error' })
    const post = { channels: ['zernio-x'], text: 'One', thread: ['Two'], action: 'now' }
    const { id } = await c.ok('posts.save', post)
    expect((await waitForPost(c, id, 'failed')).failReason).toBe(
      'X via Zernio: Zernio could not post to X: X refused item 2. Part of the thread may be out: look at it there first, as Retry sends the whole thread again.',
    )
    const retries = () => up.find((x) => x.path.endsWith('/retries'))
    expect(retries()).toHaveLength(0)
    await c.ok('posts.remove', { id })

    // Also when the account is to be fixed, and when the answer to the post itself was lost.
    up.state.zFail.push({ message: 'Signed out', category: 'auth_expired' })
    const off = await c.ok('posts.save', { ...post, text: 'Two and a half' })
    expect((await waitForPost(c, off.id, 'failed')).failReason).toContain('may be out')
    up.state.zFail.push({ message: 'X refused item 2.', category: 'platform_error' })
    up.fail['api.zernio.com/v2/posts'] = {
      status: 200,
      body: {},
      method: 'POST',
      times: 1,
      hangMs: 1500,
      lost: true,
    }
    const lost = await c.ok('posts.save', { ...post, text: 'Three' })
    await waitForPost(c, lost.id, 'failed')
    expect(retries()).toHaveLength(0)
    await c.ok('posts.retry', { id: lost.id })
    await waitForPost(c, lost.id, 'published')
    expect(retries()).toHaveLength(1)
  })

  test('a first comment that fails through Zernio is told, and Retry sends only the comment', async () => {
    up.clear()
    const no = { error: { code: 'platform_api_error', message: 'Comments are off' } }
    up.fail['api.zernio.com/v2/comments'] = { status: 403, body: no, method: 'POST', times: 1 }
    const post = { channels: ['zernio-linkedin'], text: 'Read on', firstComment: 'Here' }
    const { id } = await c.ok('posts.save', { ...post, action: 'now' })
    expect((await waitForPost(c, id, 'failed')).failReason).toContain('Comments are off')
    await c.ok('posts.retry', { id })
    await waitForPost(c, id, 'published')
    expect(zPosts()).toHaveLength(1)
    expect(comments()).toHaveLength(2)
  })

  test('a first comment that Zernio could not confirm is not sent twice', async () => {
    up.clear()
    const post = { channels: ['zernio-linkedin'], text: 'And more', firstComment: 'There' }
    up.fail['api.zernio.com/v2/comments'] = {
      status: 503,
      body: { error: { code: 'platform_api_error', message: 'No answer', retryable: false } },
      method: 'POST',
      times: 1,
    }
    const { id } = await c.ok('posts.save', { ...post, action: 'now' })
    const no = await waitForPost(c, id, 'failed')
    expect(no.failReason).toContain('comment')
    expect(comments()).toHaveLength(1)
    await c.ok('posts.retry', { id })
    await waitForPost(c, id, 'published')
    expect(zPosts()).toHaveLength(1)
    expect(comments()).toHaveLength(2)
    const [first, second] = comments().map((x) => x.headers['idempotency-key'])
    expect(second).not.toBe(first)
  })

  test('with an old Zernio plan without the Inbox, the first comment goes along with the post', async () => {
    up.clear()
    up.state.zNoInbox = true
    const post = {
      channels: ['zernio-linkedin'],
      text: 'An old plan',
      thread: ['More'],
      firstComment: 'Below',
    }
    const { id } = await c.ok('posts.save', { ...post, action: 'now' })
    await waitForPost(c, id, 'published')
    up.state.zNoInbox = false
    expect(zPosts()[0].body.platforms[0].platformOptions).toEqual({
      firstComment: 'More\n\nBelow',
    })
    expect(comments()).toHaveLength(0)
  })

  const sentNow = async (post: object) => {
    up.clear()
    const { id } = await c.ok('posts.save', { action: 'now', ...post })
    const out = await waitForPost(c, id, 'published')
    const [{ body }] = zPosts()
    return { id, ...out.targets[0], body, options: body.platforms[0].platformOptions }
  }

  test('photos go to LinkedIn through Zernio as pages to swipe through', async () => {
    const pics = [await uploadPng(c, 'one.png'), await addFile(c, photo(40, 30), 'two.png')]
    up.state.zUploads = []
    const { body, options } = await sentNow({
      channels: ['zernio-linkedin'],
      text: 'Two steps\nSwipe',
      media: pics.map((m) => ({ id: m.id })),
      carousel: true,
    })
    expect(up.state.zUploads.map((u) => [u.type, u.name])).toEqual([
      ['application/pdf', 'photos.pdf'],
    ])
    expect(body.mediaItems).toEqual([{ type: 'document', url: expect.any(String) }])
    expect(options).toEqual({ documentTitle: 'Two steps' })
  })

  test('a link to LinkedIn through Zernio can go without its preview', async () => {
    const post = { channels: ['zernio-linkedin'], text: 'Read https://files.example/article' }
    expect((await sentNow({ ...post, noCard: true })).options).toEqual({ disableLinkPreview: true })
  })

  test('a post through Zernio quotes one of yours, on X without the price of a link', async () => {
    for (const channel of ['zernio-linkedin', 'zernio-x']) {
      const post = { channels: [channel] }
      const first = await sentNow({ ...post, text: `We are hiring on ${channel}` })
      const link = `${s.base}?post=${first.id}`
      const still = await sentNow({ ...post, text: `Still looking\n\n${link}` })
      if (channel === 'zernio-x') {
        expect(still.body.content).toBe('Still looking')
        expect(still.options).toEqual({ quoteTweetId: first.remoteId })
        // Taken out of the middle, it would leave a hole.
        const middle = await sentNow({ ...post, text: `See ${link} for more` })
        expect(middle.body.content).toBe(`See ${first.remoteUrl} for more`)
        expect(middle.options).toBeUndefined()
        const alone = await sentNow({ ...post, text: link })
        expect(alone.body.content).toBe(first.remoteUrl)
      } else {
        expect(still.body.content).toBe(`Still looking\n\n${first.remoteUrl}`)
        expect(still.options).toEqual({ reshareUrl: first.remoteId })
      }
    }
  })

  test('X through Zernio takes photos, or one video or GIF on its own', async () => {
    const [png, clip] = [await uploadPng(c), await uploadMp4(c)]
    const gif = await addFile(c, GIF, 'dance.gif')
    const check = async (...ids: string[]) =>
      (
        await c.ok('posts.check', {
          channels: ['zernio-x'],
          text: 'All of it',
          media: ids.map((id) => ({ id })),
          action: 'now',
        })
      ).problems.map((p: string) => p.replace(/^.* takes/, 'takes'))
    expect(await check(png.id, clip.id)).toEqual(['takes one video on its own, with no images.'])
    expect(await check(png.id, gif.id)).toEqual(['takes one GIF on its own, with no other files.'])
  })

  test('a post Zernio could not publish says why, and Retry has Zernio try the same post again', async () => {
    up.clear()
    up.state.zFail.push({ message: 'Text is too long for LinkedIn', category: 'user_content' })
    const p = await c.ok('posts.save', {
      channels: ['zernio-linkedin'],
      text: 'Try me',
      action: 'now',
    })
    const failed = await waitForPost(c, p.id, 'failed')
    // A post the network refused is not tried again by itself.
    expect(failed.attempts).toBe(1)
    expect(failed.targets[0].error).toBe(
      'Zernio could not post to LinkedIn: Text is too long for LinkedIn',
    )
    await c.ok('posts.retry', { id: p.id })
    await waitForPost(c, p.id, 'published')
    expect(zPosts()).toHaveLength(1)
    expect(up.find((x) => x.path.endsWith('/retries'))).toHaveLength(1)
  })

  test('a failed X thread edited in a later part goes to Zernio as now written', async () => {
    up.clear()
    up.state.zFail.push({ message: 'Part two is not allowed', category: 'user_content' })
    const p = await c.ok('posts.save', {
      channels: ['zernio-x'],
      text: 'Thread start',
      thread: ['Part two'],
      action: 'now',
    })
    await waitForPost(c, p.id, 'failed')
    await c.ok('posts.save', {
      id: p.id,
      channels: ['zernio-x'],
      text: 'Thread start',
      thread: ['Part two, fixed'],
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    // A new Zernio post with the new words, not the old one tried again.
    expect(
      zPosts().map((x) =>
        x.body.platforms[0].platformOptions.threadItems.map((t: any) => t.content),
      ),
    ).toEqual([
      ['Thread start', 'Part two'],
      ['Thread start', 'Part two, fixed'],
    ])
    expect(up.find((x) => x.path.endsWith('/retries'))).toHaveLength(0)
  })

  test('a Zernio post whose answer was lost is found, not posted twice', async () => {
    up.clear()
    up.fail['api.zernio.com/v2/posts'] = {
      status: 200,
      body: {},
      lost: true,
      hangMs: 3000,
      method: 'POST',
    }
    try {
      const p = await c.ok('posts.save', {
        channels: ['zernio-x'],
        text: 'Lost answer',
        action: 'now',
      })
      const out = await waitForPost(c, p.id, 'published')
      expect(zPosts()).toHaveLength(1)
      expect(out.targets[0].remoteUrl).toStartWith('https://twitter.example/posts/')
    } finally {
      delete up.fail['api.zernio.com/v2/posts']
    }
  })

  test('tags for Instagram changed while a Zernio post to X is unclear never make a second one', async () => {
    up.clear()
    up.fail['api.zernio.com/v2/posts'] = {
      status: 200,
      body: {},
      lost: true,
      hangMs: 3000,
      method: 'POST',
    }
    const post = { channels: ['zernio-x'], text: 'Only once', action: 'now' }
    const { id } = await c.ok('posts.save', { ...post, tags: ['anna.bakes'] })
    try {
      await until(async () => zPosts().length === 1)
      await c.ok('settings.setQueuePaused', { paused: true })
      await waitForPost(c, id, 'scheduled')
      const edit = { ...post, id, tags: ['ben_99'] }
      // Zernio does not say whether it has the post.
      up.fail['api.zernio.com/v2/posts'] = { status: 503, body: {}, times: 1000 }
      expect(await c.err('posts.save', edit)).toContain('This post may already be on X via Zernio')
      delete up.fail['api.zernio.com/v2/posts']
      await c.ok('posts.save', edit)
    } finally {
      delete up.fail['api.zernio.com/v2/posts']
      await c.ok('settings.setQueuePaused', { paused: false })
    }
    await waitForPost(c, id, 'published')
    expect(zPosts()).toHaveLength(1)
  })

  test('a Zernio post that went out though its answer was lost takes no new words, and is taken down when deleted', async () => {
    up.clear()
    const lost = { status: 200, body: {}, lost: true, hangMs: 3000, method: 'POST' }
    up.fail['api.zernio.com/v2/posts'] = lost
    const post = { channels: ['zernio-x'], text: 'It has thees words', action: 'now' }
    try {
      const { id } = await c.ok('posts.save', post)
      await until(async () => zPosts().length === 1)
      await c.ok('settings.setQueuePaused', { paused: true })
      await waitForPost(c, id, 'scheduled')
      // Zernio still works on it: whether it goes out is waited for.
      up.state.zBusy = 1
      expect(await c.err('posts.save', { ...post, id, text: 'It has these words' })).toContain(
        'already live on X via Zernio',
      )
      await c.ok('posts.remove', { id })
      await until(async () => (await c.call('posts.get', { id })).status === 404)
      expect(up.find((x) => x.path.endsWith('/platform-deletions'))).toHaveLength(1)
      expect(zPosts()).toHaveLength(1)
    } finally {
      delete up.fail['api.zernio.com/v2/posts']
      await c.ok('settings.setQueuePaused', { paused: false })
    }
  })

  test('a post Zernio took, then could not say how it went, takes no new words until that is known', async () => {
    up.clear()
    up.state.zBusy = 1000
    up.fail['api.zernio.com/v2/posts/'] = {
      status: 503,
      body: {},
      headers: { 'retry-after': '1' },
      method: 'GET',
      times: 1000,
    }
    const post = { channels: ['zernio-x'], text: 'Taken in', thread: ['Part two'], action: 'now' }
    try {
      const { id } = await c.ok('posts.save', post)
      await until(async () => zPosts().length === 1)
      await c.ok('settings.setQueuePaused', { paused: true })
      const waits = await waitForPost(c, id, 'scheduled')
      // Zernio is asked again once it said, and has the whole thread, not only its first part.
      expect(waits.targets[0].retryAt).not.toBeNull()
      for (const change of [{ text: 'Taken in, better' }, { thread: ['Part two, better'] }])
        expect(await c.err('posts.save', { ...post, id, ...change })).toContain(
          'This post may already be on X via Zernio',
        )
      up.state.zBusy = 0
      delete up.fail['api.zernio.com/v2/posts/']
      await c.ok('settings.setQueuePaused', { paused: false })
      await waitForPost(c, id, 'published')
      expect(zPosts()).toHaveLength(1)
    } finally {
      up.state.zBusy = 0
      delete up.fail['api.zernio.com/v2/posts/']
      await c.ok('settings.setQueuePaused', { paused: false })
    }
  })

  test('a post Zernio holds back says what to do there, and goes out once with Retry', async () => {
    up.clear()
    up.state.zHold = 'account_inactive'
    try {
      const post = { channels: ['zernio-x'], text: 'Held back', action: 'now' }
      const { id } = await c.ok('posts.save', post)
      const p = await waitForPost(c, id, 'failed')
      expect(p.targets[0].error).toStartWith(
        'Zernio holds the post back: reconnect this account there to send it. Not sure',
      )
      up.state.zHold = ''
      await c.ok('posts.retry', { id })
      await waitForPost(c, id, 'published')
      expect(zPosts()).toHaveLength(1)
    } finally {
      up.state.zHold = ''
    }
  })

  test('a lost post found while the channel moves to another account stays the first account’s', async () => {
    up.clear()
    const answer = Promise.withResolvers<void>()
    const zernio = 'api.zernio.com/v2/posts'
    up.fail[zernio] = { status: 0, body: {}, lost: true, method: 'POST', times: 1 }
    try {
      const post = { channels: ['zernio-x'], text: 'Whose is it', action: 'now' }
      const { id } = await c.ok('posts.save', post)
      await until(async () => zPosts().length === 1)
      await c.ok('settings.setQueuePaused', { paused: true })
      await waitForPost(c, id, 'scheduled')
      up.fail[zernio] = { status: 0, body: {}, lost: true, until: answer.promise, method: 'GET' }
      const looks = () => up.find((x) => x.method === 'GET' && x.path === '/v2/posts').length
      const before = looks()
      const save = c.call('posts.save', { ...post, id })
      await until(async () => looks() > before)
      await c.ok('channels.choose', { id: 'zernio-x', accountId: 'zx2' })
      answer.resolve()
      await save
      expect((await c.ok('posts.get', { id })).targets[0].accountId).toBe('zx1')
    } finally {
      answer.resolve()
      await c.ok('settings.setQueuePaused', { paused: false })
      delete up.fail[zernio]
      await c.ok('channels.choose', { id: 'zernio-x', accountId: 'zx1' })
    }
  })

  test('a post Zernio is still taking in is looked for again, not called failed', async () => {
    up.fail['api.zernio.com/v2/posts'] = {
      status: 409,
      body: {
        error: {
          code: 'idempotency_conflict',
          message: 'A request with this Idempotency-Key is still being processed.',
        },
      },
      method: 'POST',
    }
    const p = await c.ok('posts.save', { channels: ['zernio-x'], text: 'Busy', action: 'now' })
    await waitForPost(c, p.id, 'published')
  })

  test('an account that lost its sign-in in Zernio says to reconnect it there, not to paste a new key', async () => {
    const answer = (status: number, code: string) => {
      up.fail['api.zernio.com/v2/posts'] = {
        status,
        body: { error: { code, message: 'Refused' } },
        method: 'POST',
      }
    }
    answer(409, 'account_reconnect_required')
    const p = await c.ok('posts.save', { channels: ['zernio-x'], text: 'Lost it', action: 'now' })
    const why = 'Zernio needs this account reconnected. Reconnect it in Zernio, then try again.'
    expect((await waitForPost(c, p.id, 'failed')).targets[0].error).toBe(why)
    for (const code of ['reconnect_required', 'platform_api_error']) {
      answer(401, code)
      await c.ok('posts.retry', { id: p.id })
      expect((await waitForPost(c, p.id, 'failed')).targets[0].error).toBe(why)
    }
    // Zernio takes the post, then the network turns the account down.
    up.state.zFail.push({ message: 'Sign-in expired', category: 'auth_expired' })
    await c.ok('posts.retry', { id: p.id })
    expect((await waitForPost(c, p.id, 'failed')).targets[0].error).toBe(
      'Zernio could not post to X: Sign-in expired. Fix the account in Zernio, then retry.',
    )
    // The key still works, so the channel stays connected and Retry is all it takes.
    const x = (await c.ok('state')).channels.find((v: any) => v.id === 'zernio-x')
    expect(x.status).toBe('ok')
    await c.ok('posts.retry', { id: p.id })
    await waitForPost(c, p.id, 'published')
  })

  test('a photo whose upload link ran out before the next try is uploaded again', async () => {
    const a = await uploadPng(c, 'late.png')
    // Zernio takes the photo but not the post, and by the next try the photo's link has run out.
    up.fail['api.zernio.com/v2/posts'] = {
      status: 402,
      body: { error: { code: 'insufficient_balance', message: 'Add a card' } },
      method: 'POST',
    }
    const p = await c.ok('posts.save', {
      channels: ['zernio-x'],
      text: 'With a late photo',
      media: [{ id: a.id }],
      action: 'now',
    })
    await waitForPost(c, p.id, 'failed')
    up.state.expireZernioUploads()
    await c.ok('posts.retry', { id: p.id })
    await waitForPost(c, p.id, 'published')
  })

  test('a failed post tried again after picking another account goes out as that account', async () => {
    up.clear()
    up.state.zFail.push({ message: 'Not allowed here', category: 'user_content' })
    const p = await c.ok('posts.save', { channels: ['zernio-x'], text: 'Who am I', action: 'now' })
    await waitForPost(c, p.id, 'failed')
    await c.ok('channels.choose', { id: 'zernio-x', accountId: 'zx2' })
    try {
      await c.ok('posts.retry', { id: p.id })
      await waitForPost(c, p.id, 'published')
      expect(zPosts().map((x) => x.body.platforms[0].accountId)).toEqual(['zx1', 'zx2'])
      expect(up.find((x) => x.path.endsWith('/retries'))).toHaveLength(0)
    } finally {
      await c.ok('channels.choose', { id: 'zernio-x', accountId: 'zx1' })
    }
  })

  test('a new Zernio API key saved on one channel keeps the others posting', async () => {
    await c.ok('channels.saveKeys', { id: 'zernio-x', keys: { apiKey: 'sk_test2' } })
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['zernio-linkedin'],
      text: 'After the new key',
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    expect(zPosts()[0].headers.authorization).toBe('Bearer sk_test2')

    // The same once the key stopped working: a new one brings every channel back.
    const status = async () =>
      (await c.ok<any[]>('channels.list')).find((x) => x.id === 'zernio-linkedin').status
    await c.ok('channels.saveKeys', { id: 'zernio-x', keys: { apiKey: 'sk_revoked' } })
    const refused = await c.ok('posts.save', {
      channels: ['zernio-linkedin'],
      text: 'With a dead key',
      action: 'now',
    })
    await waitForPost(c, refused.id, 'failed')
    expect(await status()).toBe('expired')
    await c.ok('channels.saveKeys', { id: 'zernio-x', keys: { apiKey: 'sk_test' } })
    expect(await status()).toBe('ready')
    await c.ok('posts.retry', { id: refused.id })
    await waitForPost(c, refused.id, 'published')
  })

  test('a post Zernio could not delete is deleted by a later try', async () => {
    const p = await c.ok('posts.save', { channels: ['zernio-x'], text: 'Stubborn', action: 'now' })
    await waitForPost(c, p.id, 'published')
    up.state.zJobFails = 1
    await c.ok('posts.remove', { id: p.id })
    const gone = (id: string) =>
      until(async () => (await c.call('posts.get', { id })).status === 404, 20_000)
    await gone(p.id)
    expect(up.state.zPosts.at(-1).platforms[0].removedFromPlatformAt).toBeTruthy()

    // One deleted in Zernio already is not deleted again.
    const q = await c.ok('posts.save', { channels: ['zernio-x'], text: 'By hand', action: 'now' })
    await waitForPost(c, q.id, 'published')
    up.state.zPosts.at(-1).platforms[0].removedFromPlatformAt = new Date().toISOString()
    up.clear()
    await c.ok('posts.remove', { id: q.id })
    await gone(q.id)
    expect(up.find((x) => x.path.endsWith('/platform-deletions'))).toHaveLength(0)
  })

  test('a photo Zernio could not take in at first goes up again, and the post is not sent without it', async () => {
    const a = await uploadPng(c, 'again.png')
    up.clear()
    up.fail['uploads.zernio.example'] = { status: 500, body: '<Error/>', method: 'PUT' }
    const p = await c.ok('posts.save', {
      channels: ['zernio-x'],
      text: 'With its photo',
      media: [{ id: a.id }],
      action: 'now',
    })
    const out = await waitForPost(c, p.id, 'published')
    expect(out.attempts).toBe(2)
    expect(zPosts().map((x) => x.body.mediaItems.length)).toEqual([1])
  })

  test('deleting a post takes it down through Zernio; Instagram there is taken down by hand', async () => {
    const a = await uploadPng(c, 'ig.png')
    const p = await c.ok('posts.save', {
      channels: ['zernio-x', 'zernio-instagram'],
      text: 'Gone soon',
      media: [{ id: a.id }],
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    // Instagram takes only JPEG photos: Zernio is sent a JPEG copy.
    expect(
      up.state.zUploads
        .slice(-2)
        .map((u) => u.type)
        .toSorted(),
    ).toEqual(['image/jpeg', 'image/png'])
    up.clear()
    await c.ok('posts.remove', { id: p.id })
    const stuck = await until(async () => {
      const r = await c.ok('posts.get', { id: p.id })
      return r.targets.every((t: any) => t.takedown !== 'pending') && r
    })
    expect(stuck.targets.find((t: any) => t.channelId === 'zernio-x').takedown).toBe('done')
    expect(stuck.targets.find((t: any) => t.channelId === 'zernio-instagram')).toMatchObject({
      takedown: 'manual',
      error: 'Instagram does not let Zernio delete posts. Delete it in the Instagram app.',
    })
    const del = up.find((x) => x.path.endsWith('/platform-deletions'))
    expect(del.map((x) => x.body)).toEqual([{ platform: 'twitter', accountId: 'zx1' }])
  })

  test('photos go through Zernio in a size and type it takes for each network', async () => {
    up.state.zAccounts.push(
      { ...up.state.zAccounts[0], id: 'zf1', platform: 'facebook', displayName: 'My Page' },
      { ...up.state.zAccounts[0], id: 'zt1', platform: 'threads', displayName: 'Me on Threads' },
    )
    for (const platform of ['zernio-facebook', 'zernio-threads']) {
      await c.ok('channels.add', { platform, app: 'zernio' })
      await c.ok('channels.test', { id: platform })
    }
    // About 5 MB: over the 4 MB Zernio takes for Facebook, under its 8 MB for LinkedIn.
    const large = await addFile(c, photo(1300, 1300), 'large.png')
    const webp = await addFile(c, await new Bun.Image(photo(40, 30)).webp().blob(), 'small.webp')
    const sent = async (channel: string, id: string) => {
      up.state.zUploads = []
      const p = await c.ok('posts.save', {
        channels: [channel],
        text: 'Look',
        media: [{ id }],
        action: 'now',
      })
      await waitForPost(c, p.id, 'published')
      return up.state.zUploads[0]
    }
    const facebook = await sent('zernio-facebook', large.id)
    expect(facebook.type).toBe('image/jpeg')
    expect(facebook.size).toBeLessThan(4_000_000)
    expect((await sent('zernio-linkedin', large.id)).type).toBe('image/png')
    expect((await sent('zernio-threads', webp.id)).type).toBe('image/jpeg')
  })

  test('a video goes to Facebook and LinkedIn through Zernio with the cover picked for it, and a GIF plays', async () => {
    const clip = await uploadMp4(c)
    const send = async (id: string) => {
      up.clear()
      const channels = ['zernio-facebook', 'zernio-linkedin']
      const post = { channels, text: `Look ${Bun.randomUUIDv7()}`, media: [{ id }], action: 'now' }
      await waitForPost(c, (await c.ok('posts.save', post)).id, 'published')
      return zPosts()
        .toSorted((a, b) =>
          a.body.platforms[0].accountId.localeCompare(b.body.platforms[0].accountId),
        )
        .map((x) => [x.body.mediaItems[0].type, x.body.mediaItems[0].thumbnail])
    }
    const none = ['video', undefined]
    expect(await send(clip.id)).toEqual([none, none])
    expect((await sendStill(c, clip.id, photo(1600, 900, false, true), 2)).status).toBe(200)
    const its = ['video', expect.stringMatching(/^https:\/\/media\.zernio\.example\//)]
    expect(await send(clip.id)).toEqual([its, its])
    const gif = await addFile(c, GIF, 'dance.gif')
    expect(await send(gif.id)).toEqual([none, ['gif', undefined]])
  })
})
