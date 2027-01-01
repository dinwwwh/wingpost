// Posts to X, Instagram, TikTok, Pinterest and other networks through a Buffer account.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import {
  type Client,
  connectBuffer,
  photo,
  type Server,
  signIn,
  startServer,
  until,
  upload,
  uploadMp4,
  uploadPng,
  waitForPost,
} from './harness'
import { startUpstream } from './upstream'

describe('posting through Buffer', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Client
  const ALL = ['x', 'facebook', 'instagram', 'threads', 'linkedin', 'tiktok', 'pinterest']
  const MORE = ['google', 'youtube', 'substack']
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    c = await signIn(s, 'full', 'Laptop')
    for (const on of [...ALL, ...MORE]) await connectBuffer(c, `buffer-${on}`)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  /** Sends a post now and answers with it, once it is out. */
  const send = async (post: any, as = 'published') => {
    const p = await c.ok('posts.save', { text: '', action: 'now', ...post })
    return waitForPost(c, p.id, as)
  }
  /** What Buffer got of it, for the channel `id` there. */
  const got = (id: string) => up.state.bufPosts.find((x) => x.input.channelId === id).input

  test('one key connects an account on each network, and each says who it posts as', async () => {
    const list = await c.ok<any[]>('channels.list')
    expect(list).toHaveLength(10)
    expect(list.every((x) => x.status === 'ok')).toBe(true)
    const x = list.find((l) => l.id === 'buffer-x')
    expect(x.account).toMatchObject({ name: 'Me on X', handle: '@me_x' })
    expect(JSON.stringify(list)).not.toContain('buffer-key')
    // The other account on X is offered too. It pays X, so its posts may be longer.
    expect(JSON.stringify(x.others)).toContain('@second_x')
    await c.ok('channels.choose', { id: 'buffer-x', accountId: 'bx2' })
    const now = (await c.ok<any[]>('channels.list')).find((l) => l.id === 'buffer-x')
    expect(now).toMatchObject({ account: { handle: '@second_x' }, limit: 25_000 })
    await c.ok('channels.choose', { id: 'buffer-x', accountId: 'bx' })
  })

  test('a wrong key, an account signed out there and a personal Instagram account each say what to do', async () => {
    const { id } = await c.ok('channels.add', { platform: 'buffer-instagram' })
    await c.ok('channels.saveKeys', { id, keys: { apiKey: 'wrong' } })
    const why = async () => (await c.ok('channels.test', { id })).error
    expect(await why()).toBe('Buffer rejected the API key. Paste a new one from Buffer.')
    await c.ok('channels.saveKeys', { id, keys: { apiKey: 'buffer-key' } })
    const ig = up.state.bufChannels.find((x) => x.id === 'big')
    ig.isDisconnected = true
    expect(await why()).toBe(
      'Buffer needs @my.cafe reconnected. Reconnect it in Buffer, then test again.',
    )
    Object.assign(ig, { isDisconnected: false, type: 'profile' })
    expect(await why()).toContain('Make it a business or creator account')
    ig.type = 'business'
    await c.ok('channels.remove', { id })
  })

  test('a thread goes to X and Threads whole, and the first comment goes along elsewhere', async () => {
    const { id } = await uploadPng(c, 'shot.png')
    const out = await send({
      channels: ['buffer-x', 'buffer-threads', 'buffer-linkedin', 'buffer-facebook'],
      text: 'Hello from Buffer',
      thread: ['Part two'],
      firstComment: 'Link in here',
      media: [{ id }],
    })
    const image = {
      image: { id: expect.stringMatching(/^ba/), metadata: { altText: 'A tiny test image' } },
    }
    expect(got('bx')).toEqual({
      channelId: 'bx',
      schedulingType: 'automatic',
      mode: 'shareNow',
      text: 'Hello from Buffer',
      assets: [image],
      metadata: {
        twitter: {
          thread: [
            { text: 'Hello from Buffer', assets: [image] },
            { text: 'Part two', assets: [] },
            { text: 'Link in here', assets: [] },
          ],
        },
      },
    })
    expect(got('bth').metadata.threads.thread).toHaveLength(3)
    expect(got('bli')).toMatchObject({
      text: 'Hello from Buffer\n\nPart two',
      metadata: { linkedin: { firstComment: 'Link in here' } },
    })
    expect(got('bfb').metadata.facebook).toEqual({ type: 'post', firstComment: 'Link in here' })
    const x = out.targets.find((t: any) => t.channelId === 'buffer-x')
    expect(x.remoteUrl).toBe(`https://social.example/${x.remoteId}`)
    expect(up.state.bufUploads[0]).toMatchObject({ name: 'shot.png', size: expect.any(Number) })
  })

  test('each network gets what it needs: a board, a title, a category, a button', async () => {
    const { id } = await upload(c, photo(600, 600), 'cake.jpg', 'A cake')
    await send({
      channels: [
        'buffer-pinterest',
        'buffer-tiktok',
        'buffer-google',
        'buffer-instagram',
        'buffer-substack',
      ],
      text: 'Carrot cake\n\nFresh today. https://cafe.example/cake',
      media: [{ id }],
      board: 'Cakes',
      button: 'order',
      tags: ['baker'],
      collaborators: ['farm'],
      paid: true,
      ai: true,
    })
    expect(got('bpi')).toMatchObject({
      text: 'Fresh today.',
      metadata: {
        pinterest: { title: 'Carrot cake', url: 'https://cafe.example/cake', boardServiceId: '72' },
      },
    })
    expect(got('btt')).toMatchObject({
      text: expect.stringMatching(/^Fresh today/),
      metadata: { tiktok: { title: 'Carrot cake', isBrandedContent: true, isAiGenerated: true } },
    })
    expect(got('bgo')).toMatchObject({
      text: 'Carrot cake\n\nFresh today.',
      metadata: {
        google: {
          type: 'whats_new',
          detailsWhatsNew: { button: 'order', link: 'https://cafe.example/cake' },
        },
      },
    })
    expect(got('big')).toMatchObject({
      assets: [
        { image: { metadata: { altText: 'A cake', userTags: [{ handle: 'baker', x: 0.5 }] } } },
      ],
      metadata: {
        instagram: {
          type: 'post',
          shouldShareToFeed: true,
          isAiGenerated: true,
          collaborators: ['farm'],
        },
      },
    })
    expect(got('bsu').text).toStartWith('Carrot cake')
  })

  test('a video goes to YouTube with its title and category, and to Instagram as a reel', async () => {
    const { id } = await uploadMp4(c)
    await c.ok('media.setCover', { id, at: 1 }).catch(() => {})
    await send({
      channels: ['buffer-youtube', 'buffer-instagram'],
      text: 'How we bake\n\nEvery morning.',
      media: [{ id }],
      category: 'Howto & Style',
      visibility: 'unlisted',
      silent: true,
    })
    expect(got('byt')).toMatchObject({
      text: 'Every morning.',
      assets: [{ video: { id: expect.stringMatching(/^ba/) } }],
      metadata: {
        youtube: {
          title: 'How we bake',
          categoryId: '26',
          privacy: 'unlisted',
          notifySubscribers: false,
        },
      },
    })
    expect(got('big').metadata.instagram.type).toBe('reel')
  })

  test('each photo of a story goes as a story of its own', async () => {
    const before = up.state.bufPosts.length
    const media = []
    for (const n of [40, 50]) media.push({ id: (await upload(c, photo(n, 90), `${n}.jpg`, '')).id })
    await send({ channels: ['buffer-instagram'], story: true, media })
    const made = up.state.bufPosts.slice(0, up.state.bufPosts.length - before)
    expect(made.map((x) => x.input.metadata.instagram.type)).toEqual(['story', 'story'])
    expect(made.every((x) => x.input.assets.length === 1)).toBe(true)
  })

  test('a link shows as a card on LinkedIn, unless the post goes without', async () => {
    const post = { channels: ['buffer-linkedin'], text: 'Read https://files.example/article' }
    await send(post)
    expect(got('bli').metadata.linkedin.linkAttachment).toMatchObject({
      url: 'https://files.example/article',
      title: expect.stringContaining('Wingpost'),
      thumbnail: { id: expect.stringMatching(/^ba/) },
    })
    await send({ ...post, text: 'Read it https://files.example/article', noCard: true })
    expect(got('bli').metadata).toBeUndefined()
  })

  test('a post the network refused says why, and can be retried', async () => {
    up.state.bufRefused = 'X says no'
    const p = await send({ channels: ['buffer-x'], text: 'Refused' }, 'failed')
    expect(p.targets[0].error).toContain('Buffer could not post to X: X says no')
    up.state.bufRefused = undefined
    await c.ok('posts.retry', { id: p.id })
    await waitForPost(c, p.id, 'published')
  })

  test('a post whose answer was lost is found in Buffer, not posted twice', async () => {
    up.fail['api.buffer.com'] = { status: 200, body: {}, lost: true, hangMs: 2000 }
    const text = 'Was it taken?'
    const p = await c.ok('posts.save', { channels: ['buffer-x'], text, action: 'now' })
    await waitForPost(c, p.id, 'published')
    expect(up.state.bufPosts.filter((x) => x.text === text)).toHaveLength(1)
  })

  test('a video with only a title is not taken for the one before it', async () => {
    const { id } = await uploadMp4(c)
    const film = { channels: ['buffer-youtube'], media: [{ id }] }
    await send({ ...film, text: 'The first film' })
    up.fail['api.buffer.com'] = { status: 502, body: {} }
    const p = await c.ok('posts.save', { ...film, text: 'The second film', action: 'now' })
    const { error } = (await waitForPost(c, p.id, 'failed')).targets[0]
    expect(error).toContain('Not sure')
  })

  test('deleting a post says that it has to be deleted on the network', async () => {
    const p = await send({ channels: ['buffer-x'], text: 'Goes nowhere' })
    await c.ok('posts.remove', { id: p.id })
    const left = await until(async () => {
      const [t] = (await c.ok('posts.get', { id: p.id })).targets
      return t.takedown !== 'pending' && t
    })
    expect(left).toMatchObject({
      takedown: 'manual',
      error: 'Buffer cannot delete a post that is out. Delete it on X.',
    })
  })

  test('Analytics shows the numbers Buffer has read', async () => {
    const p = await send({ channels: ['buffer-x'], text: 'Count me' })
    const post = up.state.bufPosts.find((x) => x.text === 'Count me')
    post.metrics = [
      { type: 'reactions', value: 7 },
      { type: 'reposts', value: 2 },
      { type: 'comments', value: 1 },
      { type: 'impressions', value: 300 },
    ]
    const row = await until(async () => {
      const { each } = await c.ok('analytics.report', { days: 7, all: true })
      const it = each.find((x: any) => x.postId === p.id)
      return it?.likes && it
    })
    expect(row).toMatchObject({ likes: 7, reposts: 2, replies: 1, impressions: 300 })
  })
})
