// Posts to X, Instagram, TikTok, Pinterest and other networks through a Buffer account.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import {
  type Client,
  connectBuffer,
  mp4,
  photo,
  sendStill,
  type Server,
  serverDb,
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
    // So is one of another network, which is not here yet.
    await c.ok('channels.remove', { id: 'buffer-substack' })
    await c.ok('channels.test', { id: 'buffer-x' })
    const { others } = (await c.ok<any[]>('channels.list')).find((l) => l.id === 'buffer-x')
    expect(others.map((o: any) => o.name)).toContain('My Cafe on Substack Notes')
    await connectBuffer(c, 'buffer-substack')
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

  test('a Short, a trial reel, the cover of a video and the topic on Threads go along', async () => {
    const { id } = await upload(c, mp4(20, { width: 1080, height: 1920 }), 'rolls.mp4')
    expect((await sendStill(c, id, photo(90, 160), 1.5)).status).toBe(200)
    const out = await send({
      channels: ['buffer-youtube', 'buffer-instagram', 'buffer-threads', 'buffer-tiktok'],
      text: 'Rolls',
      media: [{ id }],
      trial: true,
      tags: ['baker'],
      topic: 'Baking',
      ai: true,
    })
    expect(got('byt').metadata.youtube).toMatchObject({ type: 'short', isAiGenerated: true })
    const cover = { metadata: { thumbnailOffset: 1500 } }
    expect(got('big')).toMatchObject({
      assets: [{ video: cover }],
      metadata: { instagram: { type: 'reel', trialReelGraduationStrategy: 'automatic' } },
    })
    expect(got('btt').assets).toMatchObject([{ video: cover }])
    expect(got('bth').metadata.threads).toEqual({ topic: 'Baking' })
    const note = (on: string) => out.targets.find((t: any) => t.channelId === on).error
    expect(note('buffer-instagram')).toContain(
      'Buffer tags people only on photos, so nobody is tagged.',
    )
    expect(note('buffer-tiktok')).toBeNull()
  })

  test('on the free plan a post goes without its first comment and tags, and says so', async () => {
    const plan = up.state.bufPlan
    up.state.bufPlan = []
    const [cake, clip] = [await upload(c, photo(620, 620), 'bun.jpg'), await uploadMp4(c)]
    await sendStill(c, clip.id, photo(90, 160), 0.5)
    const post = { text: 'Buns', firstComment: 'Order here', tags: ['baker'] }
    const channels = ['buffer-instagram', 'buffer-linkedin']
    const out = await send({ ...post, channels, media: [{ id: cake.id }] })
    expect(out.targets.map((t: any) => t.error.split(': ').slice(1).join(': '))).toEqual([
      'Your Buffer plan has no first comment and no tagged people: it went without.',
      'Your Buffer plan has no first comment: it went without.',
    ])
    expect(got('big').assets[0].image.metadata?.userTags).toBeUndefined()
    expect(got('big').metadata.instagram.firstComment).toBeUndefined()
    expect(got('bli').metadata).toBeUndefined()
    await send({ channels: ['buffer-instagram'], text: 'Film', media: [{ id: clip.id }] })
    expect(got('big').assets).toEqual([{ video: { id: expect.any(String) } }])
    up.state.bufPlan = plan
  })

  test('photos to swipe on LinkedIn go as a document', async () => {
    const media = []
    for (const n of [300, 310]) media.push({ id: (await upload(c, photo(n, n), `${n}.jpg`)).id })
    await send({ channels: ['buffer-linkedin'], text: 'Our year\n\nSwipe', media, carousel: true })
    const [{ document }, ...more] = got('bli').assets
    expect([document.title, more]).toEqual(['Our year', []])
    expect(up.state.bufUploads.find((x) => x.id === document.id)!.name).toBe('photos.pdf')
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

  test('with no requests left for today, the post says so and does not go out later by itself', async () => {
    const headers = { 'retry-after': '7200' }
    up.fail['api.buffer.com'] = { status: 429, body: {}, headers, asks: 'createPost' }
    const p = await send({ channels: ['buffer-x'], text: 'One too many' }, 'failed')
    expect(p.targets[0].error).toContain('Your Buffer plan allows no more requests for now.')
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
    const lost = { status: 200, body: {}, lost: true, hangMs: 2000 }
    up.fail['api.buffer.com'] = { ...lost, asks: 'createPost' }
    const text = 'Was it taken?'
    const p = await c.ok('posts.save', { channels: ['buffer-x'], text, action: 'now' })
    const [t] = (await waitForPost(c, p.id, 'published')).targets
    const made = up.state.bufPosts.filter((x) => x.text === text)
    expect(made.map((x) => x.id)).toEqual([t.remoteId])
  })

  test('a video with only a title is not taken for the one before it', async () => {
    const { id } = await uploadMp4(c)
    const film = { channels: ['buffer-youtube'], media: [{ id }] }
    await send({ ...film, text: 'The first film' })
    up.fail['api.buffer.com'] = { status: 502, body: {}, asks: 'createPost' }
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
    // Not the newest: Buffer lists them on several pages.
    for (const n of [1, 2]) await send({ channels: ['buffer-x'], text: `Later ${n}` })
    const post = up.state.bufPosts.find((x) => x.text === 'Count me')
    post.metrics = [
      { type: 'reactions', value: 7 },
      { type: 'reposts', value: 2 },
      { type: 'comments', value: 1 },
      { type: 'views', value: 300 },
      { type: 'averageTimeWatched', value: 4 },
    ]
    const row = await until(async () => {
      const { each } = await c.ok('analytics.report', { days: 7, all: true })
      const it = each.find((x: any) => x.postId === p.id)
      return it?.likes && it
    })
    expect(row).toMatchObject({
      likes: 7,
      reposts: 2,
      replies: 1,
      impressions: 300,
      watchedSeconds: 4,
    })
  })

  describe('comments', () => {
    const comment = (id: string, channelId: string, more: any) => ({
      id,
      channelId,
      publishedAt: new Date(Date.now() - 60_000).toISOString(),
      parentId: null,
      publicUrl: `https://social.example/c/${id}`,
      isOwnEngagement: false,
      isHidden: false,
      isDeleted: false,
      author: { name: 'Kim Lee', username: 'kim' },
      assets: [],
      metadata: null,
      ...more,
    })
    const talk = async (words: string) => {
      const [t] = (await c.ok('inbox.threads', { q: words })).threads
      return c.ok('inbox.thread', { key: t.key })
    }

    test('comments come to the Inbox under their post, and can be answered and liked', async () => {
      const p = await send({ channels: ['buffer-linkedin'], text: 'We open on Sunday' })
      const on = up.state.bufPosts.find((x) => x.text === 'We open on Sunday').id
      up.state.bufComments = [
        // Three pages of them, newest first.
        comment('e5', 'bli', { postId: on, text: 'Spam', isHidden: true }),
        comment('e4', 'bli', { postId: on, text: 'Gone', isDeleted: true }),
        comment('e3', 'bli', { postId: on, text: 'Our first comment', isOwnEngagement: true }),
        comment('e2', 'bli', {
          postId: on,
          parentId: 'e3',
          text: 'With a photo',
          author: { name: null, username: 'lou' },
          assets: [{ type: 'image', thumbnail: 'https://files.example/a.jpg' }],
        }),
        comment('e1', 'bli', { postId: on, text: 'At what time?' }),
      ]
      expect(await c.ok('inbox.sync')).toMatchObject({ added: 2, failed: [] })
      const lou = await talk('With a photo')
      expect(lou).toMatchObject({ author: 'lou', handle: null, postId: p.id })
      expect(lou.messages[0]).toMatchObject({
        url: 'https://social.example/c/e2',
        files: [{ kind: 'photo', shown: true }],
      })
      const t = await talk('At what time?')
      expect(t).toMatchObject({ author: 'Kim Lee', postId: p.id })

      await c.ok('inbox.reply', { key: t.key, text: '@kim At nine' })
      const [said] = up.find((x) => JSON.stringify(x.body).includes('replyToEngagement('))
      expect(said.body.variables.input).toEqual({
        engagementId: 'e1',
        engagementType: 'comment',
        text: '@kim At nine',
      })
      // Buffer lists that answer too: it is not shown twice. What they write back joins in.
      up.state.bufComments.unshift(
        comment('e9', 'bli', {
          postId: on,
          parentId: 'e2',
          text: 'Answered in the app of LinkedIn',
          isOwnEngagement: true,
          publishedAt: new Date().toISOString(),
        }),
        comment('e8', 'bli', {
          postId: on,
          parentId: 'e1',
          text: 'Never went out',
          isOwnEngagement: true,
          publishingStatus: { status: 'error' },
        }),
        comment('e7', 'bli', { postId: on, parentId: 'e6', text: 'See you then' }),
        comment('e6', 'bli', {
          postId: on,
          parentId: 'e1',
          text: '@kim At nine',
          isOwnEngagement: true,
          publishedAt: new Date().toISOString(),
        }),
      )
      expect(await c.ok('inbox.sync')).toMatchObject({ added: 1, failed: [] })
      const now = await c.ok('inbox.thread', { key: t.key })
      expect(now.messages.map((m: any) => m.text).toSorted()).toEqual([
        '@kim At nine',
        'At what time?',
        'See you then',
      ])
      expect((await talk('Answered in the app')).messages).toHaveLength(2)
      const first = now.messages.find((m: any) => m.text === 'At what time?')
      for (const on of [true, false]) await c.ok('inbox.like', { id: first.id, on })
      const likes = up.find((x) => JSON.stringify(x.body).includes('reactToEngagement('))
      expect(likes.map((x) => x.body.variables.input.action)).toEqual(['add', 'remove'])
    })

    test('a review on Google shows its stars, and is answered like a comment', async () => {
      up.state.bufComments = [
        comment('r1', 'bgo', { postId: '', text: 'Good soup', metadata: { userRating: 4 } }),
      ]
      await c.ok('inbox.sync')
      const t = await talk('Good soup')
      expect(t.messages[0].text).toBe('★★★★☆ Good soup')
      await c.ok('inbox.reply', { key: t.key, text: 'Thank you' })
    })

    test('an answer Buffer refuses says why, and is not shown as sent', async () => {
      up.state.bufComments = [comment('t1', 'bth', { postId: 'other', text: 'Hello Threads' })]
      await c.ok('inbox.sync')
      const t = await talk('Hello Threads')
      up.state.bufRefused = 'Daily reply limit reached.'
      expect(await c.err('inbox.reply', { key: t.key, text: 'Hi' })).toContain(
        'Daily reply limit reached.',
      )
      up.state.bufRefused = ''
      expect((await talk('Hello Threads')).messages).toHaveLength(1)
    })

    test('once the answers of a day are used up, an auto-answer waits for the next day', async () => {
      const p = await send({
        channels: ['buffer-threads'],
        text: 'Say TEA',
        wordAnswer: { word: 'TEA', answer: 'Here it is' },
      })
      const on = up.state.bufPosts.find((x) => x.text === 'Say TEA').id
      up.state.bufRefused = 'Daily reply limit reached.'
      up.state.bufComments = [comment('t2', 'bth', { postId: on, text: 'Tea' })]
      await c.ok('inbox.sync')
      const db = serverDb(s)
      const job = () =>
        db
          .query<{ run_at: number; waits: number }, []>(
            "SELECT run_at, waits FROM jobs WHERE kind = 'inbox.answer'",
          )
          .get()
      await until(async () => job()?.waits === 1)
      expect(job()!.run_at).toBeGreaterThan(Date.now() + 4 * 3600_000)
      // Comments are still looked for meanwhile.
      const rest = "SELECT * FROM settings WHERE key = 'rest:buffer-threads'"
      expect(db.query(rest).all()).toEqual([])
      up.state.bufRefused = ''
      db.run("UPDATE jobs SET run_at = ? WHERE kind = 'inbox.answer'", [Date.now()])
      db.close()
      const done = async () => (await c.ok('inbox.threads', { filter: 'done' })).threads
      await until(async () => (await done()).some((t: any) => t.postId === p.id && t.mine))
    })

    test('a key made without permission for comments says so', async () => {
      up.fail['api.buffer.com'] = {
        status: 200,
        body: { errors: [{ message: 'No', extensions: { code: 'FORBIDDEN' } }] },
      }
      await c.ok('inbox.sync')
      const list = await c.ok<any[]>('channels.list')
      expect(JSON.stringify(list.map((x) => x.inboxError))).toContain('may not do this')
    })
  })
})
