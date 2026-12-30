// A post whose answer was lost, or that was cut off halfway, never goes out twice.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import {
  type Client,
  connectAll,
  connectDiscord,
  connectInstagram,
  connectMastodon,
  connectTelegram,
  connectThreads,
  type Server,
  serverDb,
  signIn,
  startServer,
  until,
  uploadMp4,
  uploadPng,
  waitForPost,
} from './harness'
import { startUpstream } from './upstream'

let s: Server
let up: ReturnType<typeof startUpstream>
let c: Awaited<ReturnType<typeof signIn>>

beforeAll(async () => {
  up = startUpstream()
  up.state.behind = true // a post whose answer was lost stays unknown
  s = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectMastodon(c)
})
afterAll(async () => {
  await s.stop()
  void up.stop()
})

const upload = (name = 'shot.png') => uploadPng(c, name)

describe('a post is never sent twice', () => {
  const tweets = (has: string) =>
    up.find(
      (x) => x.path === '/2/tweets' && x.method === 'POST' && String(x.body?.text).includes(has),
    )
  const final = (id: string, status: string) =>
    until(async () => {
      const x = await c.ok('posts.get', { id })
      return x.status === status && x
    })

  test('a post going out right now cannot be edited or deleted until it is out', async () => {
    up.clear()
    // Bluesky takes its time answering, but the post does go out.
    up.fail['com.atproto.repo.createRecord'] = { status: 0, body: null, lost: true, hangMs: 2000 }
    const p = await c.ok('posts.save', { channels: ['bluesky'], text: 'In flight', action: 'now' })
    await until(async () => up.find((x) => x.path.endsWith('createRecord')).length > 0, 10_000)
    const busy = '409 This post is being published right now.'
    expect(await c.err('posts.remove', { id: p.id })).toBe(busy)
    const edit = { id: p.id, channels: ['bluesky'], text: 'Changed', action: 'now' }
    expect(await c.err('posts.save', edit)).toBe(busy)
    const out = await final(p.id, 'published')
    expect(out.text).toBe('In flight')
    // A refused change is not in Activity.
    const log = (await c.ok<any[]>('audit.list', { q: 'In flight' })).map((e) => e.action)
    expect(log).not.toContain('post.delete')
    expect(up.find((x) => x.path.endsWith('createRecord'))).toHaveLength(1)
  })

  test('a post edited before Wingpost knows if X got it is not sent to X twice', async () => {
    up.clear()
    up.state.behind = false
    up.fail['api.x.com/2/tweets'] = { status: 0, body: null, method: 'POST', lost: true }
    const text = 'Did X get this'
    try {
      const p = await c.ok('posts.save', { channels: ['x'], text, action: 'now' })
      await until(async () => tweets(text).length === 1)
      await c.ok('settings.setQueuePaused', { paused: true })
      const waiting = await final(p.id, 'scheduled')
      expect(waiting.targets[0].error).toBeTruthy()
      // Bluesky is added while the post waits.
      await c.ok('posts.save', { id: p.id, channels: ['x', 'bluesky'], text, action: 'now' })
      await c.ok('settings.setQueuePaused', { paused: false })
      const out = await final(p.id, 'published')
      expect(out.targets.map((t: any) => t.status)).toEqual(['published', 'published'])
      expect(tweets(text)).toHaveLength(1)
    } finally {
      await c.ok('settings.setQueuePaused', { paused: false })
      up.state.behind = true
    }
  })

  test('a post Bluesky may have is not sent twice when your website is changed in Settings meanwhile', async () => {
    up.clear()
    await c.ok('settings.saveGeneral', { sites: 'shop.com' })
    up.fail['com.atproto.repo.createRecord'] = { status: 0, body: null, lost: true }
    const text = 'Our shop https://shop.com/once'
    const sent = () => up.find((x) => x.path.endsWith('createRecord'))
    try {
      const p = await c.ok('posts.save', { channels: ['bluesky'], text, action: 'now' })
      await until(async () => sent().length === 1)
      await c.ok('settings.setQueuePaused', { paused: true })
      await final(p.id, 'scheduled')
      await c.ok('settings.saveGeneral', { sites: '' })
      await c.ok('settings.setQueuePaused', { paused: false })
      await final(p.id, 'published')
      expect(sent()).toHaveLength(1)
      const { record } = sent()[0].body
      expect(record.text).toBe('Our shop shop.com/once')
      expect(record.facets[0].features[0].uri).toBe(
        'https://shop.com/once?utm_source=bluesky&utm_medium=social',
      )
    } finally {
      await c.ok('settings.saveGeneral', { sites: '' })
      await c.ok('settings.setQueuePaused', { paused: false })
    }
  })

  test('new words for a post X did get are refused, rather than posted beside the old ones', async () => {
    up.clear()
    up.state.behind = false
    up.fail['api.x.com/2/tweets'] = { status: 0, body: null, method: 'POST', lost: true }
    const post = { channels: ['x'], text: 'X has thees words', action: 'now' }
    try {
      const { id } = await c.ok('posts.save', post)
      await until(async () => tweets('thees').length === 1)
      await c.ok('settings.setQueuePaused', { paused: true })
      await final(id, 'scheduled')
      expect(await c.err('posts.save', { ...post, id, text: 'X has these words' })).toContain(
        'The first part of this post is already live on X: leave it as it is.',
      )
      await c.ok('settings.setQueuePaused', { paused: false })
      await final(id, 'published')
      expect(tweets('words')).toHaveLength(1)
    } finally {
      await c.ok('settings.setQueuePaused', { paused: false })
      up.state.behind = true
    }
  })

  test('new words wait while Bluesky may have the post and does not say, so only one goes out', async () => {
    const save = (post: object) => c.call('posts.save', { channels: ['bluesky'], ...post })
    const first = (await save({ text: 'The first one', action: 'now' })).data
    await final(first.id, 'published')
    const link = `${s.base}?post=${first.id}`
    const create = 'com.atproto.repo.createRecord'
    const look = 'com.atproto.repo.getRecord'
    try {
      // A quote keeps what went out as its words on Bluesky, so its main text may change.
      for (const [words, what] of [
        ['plain', 'words'],
        ['quoted', link],
      ]) {
        up.clear()
        await c.ok('settings.setQueuePaused', { paused: false })
        up.fail[create] = { status: 0, body: null, lost: true, times: 1 }
        const { id } = (await save({ text: `Old ${words} ${what}`, action: 'now' })).data
        await until(async () => up.find((r) => r.path.endsWith(create)).length === 1)
        up.fail[look] = { status: 503, body: { message: 'Down' }, times: 1000 }
        await c.ok('settings.setQueuePaused', { paused: true })
        const post = await final(id, 'scheduled')
        const edit = await save({ ...post, media: [], text: `New ${words} ${what}`, action: 'now' })
        expect(edit.error?.message).toBe(
          words === 'plain'
            ? 'This post may already be on Bluesky. Wingpost is still checking: try again in a few minutes.'
            : undefined,
        )
        delete up.fail[look]
        await c.ok('settings.setQueuePaused', { paused: false })
        await final(id, 'published')
        const out = [...up.state.bskyRecords.values()].map((r) => r.value.text)
        expect(out.filter((t) => t?.includes(` ${words} `) || t?.startsWith('New'))).toHaveLength(1)
      }
    } finally {
      delete up.fail[look]
      await c.ok('settings.setQueuePaused', { paused: false })
    }
  })

  test('a post Mastodon got without saying so does not go out again when it is moved to another day', async () => {
    up.clear()
    up.fail['/api/v1/statuses'] = { status: 0, body: null, method: 'POST', lost: true, times: 1 }
    up.fail['/api/v1/accounts/'] = { status: 503, body: {}, method: 'GET', times: 1000 }
    const post = { channels: ['mastodon'], text: 'Once is enough', action: 'now' }
    const { id } = await c.ok('posts.save', post)
    await until(async () => up.find((r) => r.path === '/api/v1/statuses').length === 1)
    await c.ok('settings.setQueuePaused', { paused: true })
    const all = up.state.mastoStatuses
    const mine = () => [...all].filter(([, x]) => x.status === post.text)
    try {
      await final(id, 'scheduled')
      await c.ok('posts.move', { id, at: new Date(Date.now() + 3000) })
      // As a day later: Mastodon has forgotten the key it was sent with.
      using db = serverDb(s)
      const [[key, status]] = mine()
      const then = new Date(Date.now() - 86400_000)
      all.delete(key)
      all.set('old', { ...status, created_at: then.toISOString() })
      db.run('UPDATE post_targets SET sent_at = ? WHERE post_id = ?', [+then, id])
      delete up.fail['/api/v1/accounts/']
      await c.ok('settings.setQueuePaused', { paused: false })
      await final(id, 'published')
      expect(mine()).toHaveLength(1)
    } finally {
      await c.ok('settings.setQueuePaused', { paused: false })
    }
  })

  test('a post Mastodon may have below 20 newer ones is not sent again on a guess', async () => {
    up.clear()
    up.fail['/api/v1/statuses'] = { status: 0, body: null, method: 'POST', lost: true, times: 1 }
    up.fail['/api/v1/accounts/'] = { status: 503, body: {}, method: 'GET', times: 1000 }
    const post = { channels: ['mastodon'], text: 'Below many others', action: 'now' }
    const { id } = await c.ok('posts.save', post)
    await until(async () => up.find((r) => r.path === '/api/v1/statuses').length === 1)
    const all = up.state.mastoStatuses
    const [key, mine] = [...all].at(-1)!
    // As hours later: Mastodon has forgotten the key it was sent with.
    all.delete(key)
    all.set('old', mine)
    for (let n = 0; n < 20; n++) all.set(`new${n}`, { ...mine, id: `9${n}`, status: `Newer ${n}` })
    delete up.fail['/api/v1/accounts/']
    expect((await final(id, 'failed')).failReason).toContain('Not sure Mastodon got the post')
    expect([...all.values()].filter((x) => x.status === post.text)).toHaveLength(1)
    for (let n = 0; n < 20; n++) all.delete(`new${n}`)
  })

  test('a post edited while X asks to wait still waits as long as X says', async () => {
    up.clear()
    const reset = Math.ceil((Date.now() + 3000) / 1000)
    up.fail['api.x.com/2/tweets'] = {
      status: 429,
      body: {},
      method: 'POST',
      headers: { 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': String(reset) },
    }
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Too fast', action: 'now' })
    await until(async () => (await c.ok('posts.get', { id: p.id })).targets[0].retryAt)
    await c.ok('posts.save', { id: p.id, channels: ['x'], text: 'Too fast, fixed', action: 'now' })
    await final(p.id, 'published')
    const [again] = tweets('fixed')
    expect(again.at).toBeGreaterThanOrEqual(reset * 1000)
  })

  test('a scheduled post turned back into a draft, or deleted, never goes out', async () => {
    up.clear()
    const soon = () => new Date(Date.now() + 1500)
    const save = (text: string) =>
      c.ok('posts.save', { channels: ['bluesky'], text, action: 'schedule', scheduledAt: soon() })
    const back = await save('Second thoughts')
    await c.ok('posts.save', {
      id: back.id,
      channels: ['bluesky'],
      text: 'Second thoughts',
      action: 'draft',
    })
    const gone = await save('Never mind')
    await c.ok('posts.remove', { id: gone.id })
    await Bun.sleep(2500) // past their time
    expect((await c.ok('posts.get', { id: back.id })).status).toBe('draft')
    expect(up.find((x) => x.path.endsWith('createRecord'))).toHaveLength(0)
  })

  test('an X post whose answer was lost is not sent again on a guess', async () => {
    up.fail['api.x.com/2/tweets'] = {
      status: 0,
      body: null,
      method: 'POST',
      lost: true,
      hangMs: 5000,
      times: 1,
    }
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Lost answer', action: 'now' })
    const failed = await final(p.id, 'failed')
    expect(failed.failReason).toContain('Not sure X got the post')
    await Bun.sleep(1500) // time for any automatic retry
    expect(tweets('Lost answer')).toHaveLength(1)
    // Opened before that was known, and saved now: they see it first.
    const edit = { id: p.id, channels: ['x'], text: 'Lost answer, better', action: 'now' }
    expect(await c.err('posts.save', { ...edit, updatedAt: p.updatedAt })).toContain(
      'This post changed since you opened it.',
    )
    // Also while another channel still has tries to come.
    up.fail['api.x.com/2/tweets'] = { status: 0, body: null, method: 'POST', lost: true, times: 1 }
    up.fail['/api/v1/statuses'] = { status: 503, body: {}, method: 'POST', times: 1000 }
    const two = { channels: ['x', 'mastodon'], text: 'One of two is lost', action: 'now' }
    const q = await c.ok('posts.save', two)
    const x = async () => {
      const { status, targets } = await c.ok('posts.get', { id: q.id })
      return status === 'scheduled' && targets.find((t: any) => t.channelId === 'x').status
    }
    await until(async () => (await x()) === 'failed')
    await c.ok('settings.setQueuePaused', { paused: true })
    await until(async () => (await x()) === 'failed')
    const late = { ...two, id: q.id, text: 'Lost, better', updatedAt: q.updatedAt }
    expect(await c.err('posts.save', late)).toContain('This post changed since you opened it.')
    delete up.fail['/api/v1/statuses']
    await c.ok('settings.setQueuePaused', { paused: false })
    // Retry is the person saying "it is not there, send it".
    await c.ok('posts.retry', { id: p.id })
    await final(p.id, 'published')
    expect(tweets('Lost answer')).toHaveLength(2)
  })

  test.each([
    ['x', 'api.x.com/2/tweets', 'X'],
    ['facebook', '/555/feed', 'Facebook'],
    ['threads', 'threads_publish', 'Threads'],
  ])(
    'Retry all sends a post %s never answered for only once an hour has passed with nothing there',
    async (channel, call, name) => {
      if (channel === 'threads') await connectThreads(c)
      up.fail[call] = { status: 200, body: '', method: 'POST', times: 1 }
      const text = `Never made on ${name}`
      const { id } = await c.ok('posts.save', { channels: [channel], text, action: 'now' })
      expect((await final(id, 'failed')).failReason).toContain(`Not sure ${name} got the post`)
      const all = () => c.ok('posts.retryAll', { ids: [id] })
      const left = {
        retried: 0,
        why: ['A post that may be out already is left: open it to check.'],
      }
      expect(await all()).toEqual(left)
      using db = serverDb(s)
      db.run('UPDATE post_targets SET sent_at = sent_at - 7200000 WHERE post_id = ?', [id])
      db.run('UPDATE posts SET scheduled_at = scheduled_at - 7200000 WHERE id = ?', [id])
      // Another post of yours there may be this one, its words changed by the platform.
      up.state.behind = false
      await c
        .ok('posts.save', { channels: [channel], text: 'Another', action: 'now' })
        .then((p) => final(p.id, 'published'))
      expect(await all()).toEqual(left)
      up.state.behind = true
      expect(await all()).toEqual({ retried: 1, why: [] })
      await final(id, 'published')
    },
  )

  test('a post found on one channel says nothing of another channel, or of another post there', async () => {
    const lost = { method: 'POST', times: 1, status: 0, body: null, lost: true }
    const send = async (channels: string[], text: string) => {
      up.fail['/555/feed'] = { ...lost }
      const { id } = await c.ok('posts.save', { channels, text, action: 'now' })
      return (await final(id, 'failed')).id
    }
    up.state.behind = true
    up.fail['api.x.com/2/tweets'] = { ...lost }
    const mine = await send(['facebook', 'x'], 'Found on Facebook')
    const other = await send(['facebook'], 'Not looked for yet')
    up.state.behind = false
    // X cannot be asked now.
    up.fail['api.x.com/2/users'] = { status: 503, body: {}, method: 'GET', times: 1000 }
    try {
      await c.ok('posts.move', { id: mine, at: new Date(Date.now() + 3600_000) })
      const isOut = async (id: string) =>
        Object.fromEntries(
          (await c.ok('posts.get', { id })).targets.map((t: any) => [t.channelId, !!t.remoteId]),
        )
      expect(await isOut(mine)).toEqual({ facebook: true, x: false })
      expect(await isOut(other)).toEqual({ facebook: false })
      for (const id of [mine, other]) await c.ok('posts.remove', { id })
    } finally {
      delete up.fail['api.x.com/2/users']
    }
  })

  test('a post that may be out settles by itself: Wingpost looks again a while later', async () => {
    up.clear()
    const wall = { method: 'POST', times: 1 }
    const lookNow = () => {
      using db = serverDb(s)
      db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'post.look' AND status = 'pending'")
    }
    const looks = (id: string) => {
      using db = serverDb(s)
      return db
        .query(
          "SELECT count(*) n FROM jobs WHERE kind = 'post.look' AND payload LIKE ? AND status = 'pending'",
        )
        .get(`%${id}%`) as { n: number }
    }
    // Facebook made it, but its answer was lost and its list does not have it yet.
    up.state.behind = true
    up.fail['/555/feed'] = { ...wall, status: 0, body: null, lost: true }
    const text = 'There all along'
    const { id } = await c.ok('posts.save', { channels: ['facebook'], text, action: 'now' })
    expect((await final(id, 'failed')).failReason).toContain('Not sure Facebook got the post')
    // Still not listed: it looks once more later.
    lookNow()
    await until(
      async () => up.find((r) => r.path.endsWith('/555/feed') && r.method === 'GET').length > 1,
    )
    await until(async () => looks(id).n === 1)
    expect((await c.ok('posts.get', { id })).failReason).toContain('Not sure Facebook got the post')
    up.state.behind = false
    using db1 = serverDb(s)
    db1.run('UPDATE post_targets SET sent_at = sent_at - 1200000 WHERE post_id = ?', [id])
    lookNow()
    const out = await final(id, 'published')
    // It shows when it went out, not when it was found.
    for (const at of [out.publishedAt, out.targets[0].publishedAt])
      expect(Date.now() - +new Date(at)).toBeGreaterThan(1200_000)
    expect(out.targets[0].remoteUrl).toContain('facebook.com')
    const sent = (words: string) =>
      up.find(
        (r) =>
          r.path.endsWith('/555/feed') &&
          r.method === 'POST' &&
          JSON.stringify(r.body).includes(words),
      )
    expect(sent(text)).toHaveLength(1)

    // It never made this one: after an hour it says so, and leaves sending it to the person.
    up.state.behind = true
    up.fail['/555/feed'] = { ...wall, status: 200, body: '' }
    const p = await c.ok('posts.save', {
      channels: ['facebook'],
      text: 'Lost for good',
      action: 'now',
    })
    await final(p.id, 'failed')
    using db = serverDb(s)
    db.run('UPDATE post_targets SET sent_at = sent_at - 7200000 WHERE post_id = ?', [p.id])
    lookNow()
    await until(
      async () =>
        (await c.ok('posts.get', { id: p.id })).failReason ===
        'Facebook never got the post. Use Retry to send it.',
    )
    expect(sent('Lost for good')).toHaveLength(1)
    expect(looks(p.id).n).toBe(0)
    await c.ok('posts.retry', { id: p.id })
    await final(p.id, 'published')
    expect(sent('Lost for good')).toHaveLength(2)
  })

  test('a video Facebook never answered for stays "Not sure": its lists may leave out reels', async () => {
    const media = [{ id: (await uploadMp4(c)).id }]
    up.fail['/555/videos'] = { status: 200, body: '', method: 'POST', times: 1 }
    const post = { channels: ['facebook'], text: 'A lost clip', media, action: 'now' }
    const { id } = await c.ok('posts.save', post)
    expect((await final(id, 'failed')).failReason).toContain('Not sure Facebook got the post')
    using db = serverDb(s)
    db.run('UPDATE post_targets SET sent_at = sent_at - 7200000 WHERE post_id = ?', [id])
    db.run('UPDATE posts SET scheduled_at = scheduled_at - 7200000 WHERE id = ?', [id])
    expect((await c.ok('posts.retryAll', { ids: [id] })).retried).toBe(0)
  })

  test('an X post with a photo whose answer was lost is found there, not posted twice', async () => {
    const photo = await uploadPng(c, 'lost.png')
    up.fail['api.x.com/2/tweets'] = {
      status: 0,
      body: null,
      method: 'POST',
      lost: true,
      hangMs: 3000,
      times: 1,
    }
    up.state.behind = false
    try {
      const p = await c.ok('posts.save', {
        channels: ['x'],
        text: 'Lost photo at example.com/shop',
        media: [{ id: photo.id }],
        action: 'now',
      })
      const { targets } = await final(p.id, 'published')
      expect(targets[0].remoteUrl).toContain(up.state.xPosts[0].id)
      expect(tweets('Lost photo')).toHaveLength(1)
    } finally {
      up.state.behind = true
    }
  })

  test('marked as published on X, a post that Bluesky refused is still to be tried there', async () => {
    const lost = { status: 200, body: '', method: 'POST', times: 1, done: true }
    up.fail['api.x.com/2/tweets'] = { ...lost }
    const other = await c.ok('posts.save', {
      channels: ['x'],
      text: 'Not looked at',
      action: 'now',
    })
    const before = await final(other.id, 'failed')
    up.fail['api.x.com/2/tweets'] = { ...lost }
    up.fail['com.atproto.repo.createRecord'] = { status: 400, body: { message: 'No' }, times: 1 }
    const text = 'Seen on X'
    const { id } = await c.ok('posts.save', { channels: ['x', 'bluesky'], text, action: 'now' })
    expect((await final(id, 'failed')).failReason).toContain('Not sure X got the post')
    const after = await c.ok('posts.markPublished', { id })
    expect(after).toMatchObject({
      status: 'failed',
      failReason: 'Bluesky post failed (400): No',
    })
    expect(await c.ok('posts.get', { id: other.id })).toEqual(before)
    await c.ok('posts.retry', { id })
    await final(id, 'published')
    expect(tweets(text)).toHaveLength(1)
    const log = (await c.ok<any[]>('audit.list', { q: text })).map((x: any) => x.summary)
    expect(log).toContain(`Marked “${text}” on X and Bluesky as published. Seen on X`)
  })

  test('a post that X refused and Bluesky took can be left at that; later ones still go to X', async () => {
    up.fail['api.x.com/2/tweets'] = { status: 403, body: { detail: 'No' }, method: 'POST' }
    const text = 'Fine without X'
    const post = { channels: ['x', 'bluesky'], text, repeat: 'week', action: 'now' }
    const { id } = await c.ok('posts.save', post)
    await final(id, 'failed')
    expect(await c.ok('posts.markPublished', { id })).toMatchObject({
      status: 'published',
      channels: ['bluesky'],
      failReason: null,
    })
    const [log] = await c.ok<any[]>('audit.list', { action: 'post.seen' })
    expect(log.summary).toBe(`Marked “${text}” on Bluesky as published. Stopped trying X`)
    // Pressed again in another window.
    expect((await c.call('posts.markPublished', { id })).error.message).toBe(
      'This post is no longer failed. Open it again.',
    )
    const [next] = (await c.ok('posts.list', { status: ['scheduled'] })).filter(
      (p: any) => p.text === text,
    )
    expect(next.channels.toSorted()).toEqual(['bluesky', 'x'])
    await c.ok('posts.remove', { id: next.id })
    // Out nowhere, there is nothing to leave it at.
    up.fail['api.x.com/2/tweets'] = { status: 403, body: { detail: 'No' }, method: 'POST' }
    const none = await c.ok('posts.save', { channels: ['x'], text: 'Nowhere', action: 'now' })
    await final(none.id, 'failed')
    expect((await c.call('posts.markPublished', { id: none.id })).status).toBe(409)
  })

  test('a post "Not sure X got" is not sent to X again when moved on the calendar', async () => {
    const lost = { status: 0, body: null, method: 'POST', lost: true, hangMs: 3000, times: 1 }
    // Alone it fails; next to Bluesky waiting out a rate limit it waits.
    up.fail['api.x.com/2/tweets'] = { ...lost }
    const failed = await c.ok('posts.save', { channels: ['x'], text: 'Moved one', action: 'now' })
    expect((await final(failed.id, 'failed')).failReason).toContain('Not sure X got the post')
    up.fail['api.x.com/2/tweets'] = { ...lost }
    up.fail['com.atproto.repo.createRecord'] = {
      status: 429,
      body: { error: 'RateLimitExceeded', message: 'Rate Limit Exceeded' },
      headers: { 'ratelimit-reset': String(Math.ceil((Date.now() + 3 * 3600_000) / 1000)) },
      times: 1,
    }
    const waiting = await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Moved two',
      action: 'now',
    })
    const held = await until(async () => {
      const x = await c.ok('posts.get', { id: waiting.id })
      return x.failReason?.includes('Not sure X got the post') && x
    })
    expect(held.status).toBe('scheduled')
    for (const p of [failed, waiting])
      await c.ok('posts.move', { id: p.id, at: new Date(Date.now() + 1000) })
    await Bun.sleep(3000) // past the new time
    expect(tweets('Moved one')).toHaveLength(1)
    expect(tweets('Moved two')).toHaveLength(1)
    delete up.fail['com.atproto.repo.createRecord']
  })

  test('a Bluesky post whose answer was lost is found, not posted twice', async () => {
    up.clear()
    up.fail['com.atproto.repo.createRecord'] = {
      status: 0,
      body: null,
      lost: true,
      hangMs: 5000,
      times: 1,
    }
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Lost on Bluesky',
      action: 'now',
    })
    const done = await final(p.id, 'published')
    expect(up.find((x) => x.path.endsWith('createRecord')).length).toBe(1)
    expect(up.find((x) => x.path.endsWith('getRecord')).length).toBeGreaterThan(0)
    expect(done.targets[0].remoteId).toStartWith('at://did:plc:me/app.bsky.feed.post/')
  })

  test('a Mastodon post whose answer was lost is found, not posted twice', async () => {
    up.clear()
    const mine = (text: string) =>
      [...up.state.mastoStatuses.values()].filter((x) => x.status === text)
    up.fail['social.example/api/v1/statuses'] = {
      status: 0,
      body: null,
      method: 'POST',
      lost: true,
    }
    up.state.mastoKind = 'sharkey' // its links are not like Mastodon's
    const text = 'Slow server\n\nhttps://example.com & friends'
    const p = await c.ok('posts.save', {
      channels: ['mastodon'],
      text,
      thread: ['Part two'],
      action: 'now',
    })
    const out = await final(p.id, 'published')
    expect(mine(text)).toHaveLength(1)
    expect(mine('Part two')).toMatchObject([{ in_reply_to_id: mine(text)[0].id }])
    const [t] = out.targets
    expect(t.remoteId).toBe(mine(text)[0].id)
    expect(t.remoteUrl).toBe(`https://social.example/notes/${t.remoteId}`)
    up.state.mastoKind = undefined
  })

  test('without the scope to look, a Mastodon post whose answer was lost goes out once, even after Retry', async () => {
    up.clear()
    up.state.mastoScopes = ['write:statuses', 'write:media', 'read:accounts']
    await connectMastodon(c)
    up.fail['social.example/api/v1/statuses'] = {
      status: 0,
      body: null,
      method: 'POST',
      lost: true,
      hangMs: 5000,
      times: 1,
    }
    const p = await c.ok('posts.save', {
      channels: ['mastodon'],
      text: 'Lost on Mastodon',
      action: 'now',
    })
    expect((await final(p.id, 'failed')).failReason).toContain('Not sure Mastodon got the post')
    // Mastodon answers a create sent again with the same key with the post it already made.
    await c.ok('posts.retry', { id: p.id })
    await final(p.id, 'published')
    const sent = up.find((x) => x.path === '/api/v1/statuses' && x.method === 'POST')
    expect(sent).toHaveLength(2)
    expect(sent[0].headers['idempotency-key']).toBe(sent[1].headers['idempotency-key'])
    const made = [...up.state.mastoStatuses.values()].filter((x) => x.status === 'Lost on Mastodon')
    expect(made).toHaveLength(1)
    up.state.mastoScopes = undefined
    await connectMastodon(c)
  })

  test('a Bluesky post that could not be checked on any try says it may be out, and Retry does not send it twice', async () => {
    up.clear()
    up.fail['com.atproto.repo.createRecord'] = {
      status: 0,
      body: null,
      lost: true,
      hangMs: 5000,
      times: 1,
    }
    const down = { status: 502, body: { error: 'BadGateway' }, times: 99 }
    up.fail['com.atproto.repo.getRecord'] = down
    const p = await c.ok('posts.save', { channels: ['bluesky'], text: 'Unchecked', action: 'now' })
    expect((await final(p.id, 'failed')).failReason).toContain('Not sure Bluesky got the post')
    delete up.fail['com.atproto.repo.getRecord']
    await c.ok('posts.retry', { id: p.id })
    await final(p.id, 'published')
    // Bluesky makes one post for one key, however often it is asked.
    const keys = up.find((x) => x.path.endsWith('createRecord')).map((x) => x.body.rkey)
    expect(new Set(keys).size).toBe(1)
  })

  test('a Mastodon or Bluesky post that may be out, then edited or with a part taken off, goes out as now written', async () => {
    up.clear()
    const lost = (after = 0) =>
      ({
        status: 0,
        body: null,
        method: 'POST',
        lost: true,
        hangMs: 5000,
        after,
        times: 1,
      }) as const
    const sha = (x: string) => new Bun.CryptoHasher('sha256').update(x).digest('hex')
    const masto = () => [...up.state.mastoStatuses.values()].map((x) => x.status as string)
    // Edited after "Not sure" (this Mastodon token may not look): the edit is sent, as on X.
    up.state.mastoScopes = ['write:statuses', 'write:media', 'read:accounts']
    await connectMastodon(c)
    up.fail['social.example/api/v1/statuses'] = lost()
    const p = await c.ok('posts.save', { channels: ['mastodon'], text: 'Typo hree', action: 'now' })
    expect((await final(p.id, 'failed')).failReason).toContain('Not sure Mastodon got the post')
    await c.ok('posts.save', { id: p.id, channels: ['mastodon'], text: 'Typo here', action: 'now' })
    await final(p.id, 'published')
    expect(masto()).toContain('Typo here')
    // Part 2 is out though its answer was lost: taken off the post, part 3 still goes out.
    up.fail['social.example/api/v1/statuses'] = lost(1)
    const t = await c.ok('posts.save', {
      channels: ['mastodon'],
      text: 'Masto one',
      thread: ['Masto two', 'Masto three'],
      action: 'now',
    })
    expect((await final(t.id, 'failed')).failReason).toContain('Not sure Mastodon got part 2')
    await c.ok('posts.save', {
      id: t.id,
      channels: ['mastodon'],
      text: 'Masto one',
      thread: ['Masto three'],
      action: 'now',
    })
    await final(t.id, 'published')
    expect(masto().filter((x) => x.startsWith('Masto '))).toEqual([
      'Masto one',
      'Masto two',
      'Masto three',
    ])
    up.state.mastoScopes = undefined
    await connectMastodon(c)
    // The same on Bluesky, which could not be asked meanwhile whether part 2 is there.
    up.fail['com.atproto.repo.createRecord'] = { ...lost(1), method: undefined }
    up.fail['com.atproto.repo.getRecord'] = {
      status: 502,
      body: { error: 'BadGateway' },
      times: 99,
    }
    const b = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Sky one',
      thread: ['Sky two', 'Sky three'],
      action: 'now',
    })
    await until(async () => {
      const x = await c.ok('posts.get', { id: b.id })
      return x.status === 'scheduled' && !!x.failReason
    })
    // Part 2 is known on Bluesky by a short code made from its words. These new words once got the
    // same code as the old ones (1 in 1024 do), so Bluesky seemed to have them, and they never went out.
    const code = (text: string) =>
      parseInt(sha(`${b.id}.bluesky-1-${sha(text).slice(0, 12)}`).slice(0, 12), 16) % 1024
    let three = 'Sky three'
    for (let n = 0; code(three) !== code('Sky two'); n++) three = `Sky three ${n}`
    // Refused in the moments a try is running, as it should be: saved again right after.
    const edit = { id: b.id, channels: ['bluesky'], text: 'Sky one', thread: [three] }
    await until(async () => {
      const r = await c.call('posts.save', { ...edit, action: 'now' })
      if (r.status !== 409) expect(r.status).toBe(200)
      return r.status === 200
    })
    delete up.fail['com.atproto.repo.getRecord']
    await final(b.id, 'published')
    const sky = up
      .find((x) => x.path.endsWith('createRecord'))
      .map((x) => x.body.record.text as string)
    expect(sky).toContain(three)
  })

  test('stopping the server (docker stop) while an Instagram post goes out lets Instagram still fetch its photo', async () => {
    const up2 = startUpstream()
    const a = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(a, 'full', 'Laptop')
      await connectInstagram(c2)
      await c2.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
      const m = await uploadPng(c2, 'shot.png')
      // Instagram takes a moment to make the post, and reads the photo from this server meanwhile.
      up2.fail['graph.instagram.com/v26.0/88/media'] = {
        status: 0,
        body: null,
        method: 'POST',
        lost: true,
        hangMs: 3000,
        times: 1,
      }
      await c2.ok('posts.save', {
        channels: ['instagram'],
        text: 'Last one',
        media: [{ id: m.id }],
        action: 'now',
      })
      const asked = () => up2.find((x) => x.path === '/v26.0/88/media' && x.method === 'POST')
      await until(async () => asked().length > 0)
      a.proc.kill() // as docker stop does
      await Bun.sleep(300)
      // Instagram asks the public address; the proxy in front passes it to this server.
      const link = new URL(asked()[0].body.image_url)
      const photo = await fetch(new URL(link.pathname.slice(1) + link.search, a.base))
      expect(photo.status).toBe(200)
      expect(await a.proc.exited).toBe(0)
    } finally {
      await a.stop()
      void up2.stop()
    }
  })

  /** A post on X, and the power going out while X is answering it. `before` runs just before. */
  async function crashWhileSending(text: string, before?: (c: Client) => Promise<unknown>) {
    const up2 = startUpstream()
    const env = { WINGPOST_UPSTREAM_TIMEOUT_MS: '60000' }
    const a = await startServer({ upstream: up2.url, env })
    const c2 = await signIn(a, 'full', 'Laptop')
    await connectAll(c2)
    up2.fail['api.x.com/2/tweets'] = {
      status: 0,
      body: null,
      method: 'POST',
      lost: true,
      hangMs: 60_000,
      times: 1,
    }
    const p = await c2.ok('posts.save', { channels: ['x'], text, action: 'now' })
    await until(
      async () => up2.find((x) => x.path === '/2/tweets' && x.method === 'POST').length > 0,
    )
    await before?.(c2)
    a.proc.kill(9)
    await a.proc.exited
    const sent = () => up2.find((x) => x.path === '/2/tweets' && x.method === 'POST').length
    return { up2, env, dataDir: a.dataDir, p, sent }
  }

  test('a post whose answer was lost, on a channel turned off meanwhile, still says it may be out', async () => {
    // The person turns X off while the post is going out; then the power goes.
    const { up2, env, dataDir, p } = await crashWhileSending('Lost then off', (c2) =>
      c2.ok('channels.setEnabled', { id: 'x', enabled: false }),
    )
    const b = await startServer({ upstream: up2.url, dataDir, env })
    try {
      const c3 = await signIn(b, 'full', 'Laptop')
      const failed = await waitForPost(c3, p.id, 'failed')
      expect(failed.failReason).toContain('Not sure X got the post')
      expect(failed.failReason).toContain('Turned off. Turn it on in Settings › Channels')
    } finally {
      await b.stop()
      void up2.stop()
    }
  })

  test('stopping the server starts no new send: posts still waiting their turn wait for the next start', async () => {
    const up2 = startUpstream()
    const env = { WINGPOST_UPSTREAM_TIMEOUT_MS: '60000' }
    const s1 = await startServer({ upstream: up2.url, env })
    try {
      const c1 = await signIn(s1, 'full', 'Laptop')
      await connectAll(c1)
      // Each X post takes 2 s to answer.
      up2.fail['api.x.com/2/tweets'] = {
        status: 0,
        body: null,
        method: 'POST',
        lost: true,
        hangMs: 2000,
        times: 3,
      }
      const ids: string[] = []
      for (const text of ['One', 'Two', 'Three'])
        ids.push((await c1.ok('posts.save', { channels: ['x'], text, action: 'now' })).id)
      const tweets = () => up2.find((x) => x.path === '/2/tweets' && x.method === 'POST')
      await until(async () => tweets().length > 0)
      const stopAt = Date.now()
      await s1.stop()
      expect(tweets().filter((x) => x.at > stopAt)).toHaveLength(0)
      // The next start sends the rest, each once.
      delete up2.fail['api.x.com/2/tweets']
      const s2 = await startServer({ upstream: up2.url, dataDir: s1.dataDir, env })
      try {
        const c2 = await signIn(s2, 'full', 'Laptop')
        for (const id of ids.slice(1)) await waitForPost(c2, id, 'published')
        expect(tweets()).toHaveLength(3)
      } finally {
        await s2.stop()
      }
    } finally {
      void up2.stop()
    }
  })

  test('a post waiting on two busy channels takes one job slot back, not two', async () => {
    const up = startUpstream()
    const s = await startServer({
      upstream: up.url,
      env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '60000' },
    })
    try {
      const c = await signIn(s, 'full', 'Laptop')
      await connectAll(c)
      await connectMastodon(c)
      await connectTelegram(c)
      await connectDiscord(c)
      // Every send takes 3 s.
      const slow = { status: 0, body: null, method: 'POST', lost: true, hangMs: 3000, times: 2 }
      for (const k of [
        'api.x.com/2/tweets',
        'com.atproto.repo.createRecord',
        'graph.facebook.com/v25.0/555/feed',
        'social.example/api/v1/statuses',
        'api.telegram.org/bot42:tg-secret/sendMessage',
        'discord.com/api/webhooks/111/dc-secret',
      ])
        up.fail[k] = { ...slow }
      up.clear()
      // When each post's sends began. A post sends to its channels at once, so a post on two
      // channels is one job with two sends: jobs are counted by the post's words.
      const starts = () =>
        up.seen.flatMap((x) => {
          const job = x.method === 'POST' && /Job [\w ]+?(?=\\?")/.exec(JSON.stringify(x.body))
          return job ? [{ at: x.at, job: job[0] }] : []
        })
      await c.ok('posts.save', { channels: ['x'], text: 'Job H1', action: 'now' })
      await c.ok('posts.save', { channels: ['bluesky'], text: 'Job H2', action: 'now' })
      await until(async () => starts().length >= 2)
      // Waits on both busy channels, then four posts elsewhere.
      const ids = [
        (await c.ok('posts.save', { channels: ['x', 'bluesky'], text: 'Job M', action: 'now' })).id,
      ]
      for (const ch of ['facebook', 'mastodon', 'telegram', 'discord'])
        ids.push(
          (await c.ok('posts.save', { channels: [ch], text: `Job P ${ch}`, action: 'now' })).id,
        )
      for (const id of ids) await waitForPost(c, id, 'published', 30_000)
      // While it waits, only its own slot is free: H1, H2 and two others send (the limit is 4), and
      // the other two start once some are done.
      const at = starts()
      expect(new Set(at.map((x) => x.job)).size).toBe(7)
      const first = Math.min(...at.filter((x) => x.job === 'Job M').map((x) => x.at))
      expect(at.filter((x) => x.at < first)).toHaveLength(4)
    } finally {
      await s.stop()
      void up.stop()
    }
  })

  test('a post going out when the power went, with the queue paused, can still be changed', async () => {
    const { up2, env, dataDir, p } = await crashWhileSending('Paused crash', (c2) =>
      c2.ok('settings.setQueuePaused', { paused: true }),
    )
    const b = await startServer({ upstream: up2.url, dataDir, env })
    try {
      const c3 = await signIn(b, 'full', 'Laptop')
      // Waiting again, not "Publishing" until the queue is resumed.
      await until(async () => (await c3.ok('posts.get', { id: p.id })).status === 'scheduled')
      await c3.ok('posts.remove', { id: p.id })
    } finally {
      await b.stop()
      void up2.stop()
    }
  })

  test('a post going out when the power went, then off for days, says it may be out already', async () => {
    const { up2, env, dataDir, p, sent } = await crashWhileSending('Long outage')
    const db = serverDb({ dataDir })
    // Its time was three days ago; it was then waiting to try again until two days ago.
    const t = Math.floor((Date.now() - 3 * 86400_000) / 60_000) * 60_000
    db.run(`UPDATE jobs SET run_at = ? WHERE kind = 'post.publish'`, [t + 86400_000 + 5 * 3600_000])
    db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [t, p.id])
    db.close()
    const b = await startServer({ upstream: up2.url, dataDir, env })
    try {
      const c3 = await signIn(b, 'full', 'Laptop')
      const failed = await waitForPost(c3, p.id, 'failed')
      // It names the post's own time, not the time it would have tried again.
      const timeZone = (await c3.ok('state')).general.timezone
      const at = new Date(t)
        .toLocaleString('en-US', {
          timeZone,
          hour: 'numeric',
          minute: '2-digit',
          month: 'short',
          day: 'numeric',
        })
        .replace(/\s/g, ' ')
      expect(failed.failReason).toStartWith(`Missed its time (${at})`)
      expect(failed.failReason).toContain('Not sure X got the post')
      expect(failed.targets[0].error).toContain('Not sure X got the post')
      expect(sent()).toBe(1)
    } finally {
      await b.stop()
      void up2.stop()
    }
  })

  test('a post going out to X when the power went is found there, and not sent again', async () => {
    const { up2, env, dataDir, p } = await crashWhileSending('Crash test')
    const b = await startServer({ upstream: up2.url, dataDir, env })
    try {
      const c3 = await signIn(b, 'full', 'Laptop')
      await waitForPost(c3, p.id, 'published')
      expect(up2.find((x) => x.path === '/2/tweets' && x.method === 'POST')).toHaveLength(1)
    } finally {
      await b.stop()
      void up2.stop()
    }
  })

  test('a post that failed says so even when the server is cut off at that very moment', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2, 'full', 'Laptop')
      await connectAll(c2)
      // The server gets no further than this: that its work on the post ended is never written.
      const db = serverDb(s2)
      db.run(`CREATE TRIGGER cut_off BEFORE UPDATE ON jobs WHEN NEW.status = 'failed'
        BEGIN SELECT RAISE(ABORT, 'cut off'); END`)
      up2.fail['api.x.com/2/tweets'] = { status: 403, body: { title: 'No' }, method: 'POST' }
      const p = await c2.ok('posts.save', { channels: ['x'], text: 'Cut off', action: 'now' })
      await waitForPost(c2, p.id, 'failed')
      await s2.stop(true)
      db.run('DROP TRIGGER cut_off')
      db.close()
      // The next start leaves it failed, and sends nothing.
      const s3 = await startServer({ upstream: up2.url, dataDir: s2.dataDir })
      try {
        const c3 = await signIn(s3, 'full', 'Laptop')
        await Bun.sleep(1000)
        expect((await c3.ok('posts.get', { id: p.id })).status).toBe('failed')
        expect(up2.find((x) => x.path === '/2/tweets' && x.method === 'POST')).toHaveLength(1)
      } finally {
        await s3.stop()
      }
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('a thread partly out, then missed while Wingpost was off, says what is out already', async () => {
    const up2 = startUpstream()
    // Long waits between tries, so the post still waits to try again when the server stops.
    const env = { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000', WINGPOST_RETRY_BASE_MS: '600000' }
    const a = await startServer({ upstream: up2.url, env })
    const c2 = await signIn(a, 'full', 'Laptop')
    await connectAll(c2)
    up2.fail['api.x.com/2/tweets'] = {
      status: 503,
      body: { title: 'Service Unavailable' },
      method: 'POST',
      after: 1,
      times: 1,
    }
    const p = await c2.ok('posts.save', {
      channels: ['x'],
      text: 'Off one',
      thread: ['Off two', 'Off three'],
      action: 'now',
    })
    await until(async () => {
      const x = await c2.ok('posts.get', { id: p.id })
      return x.status === 'scheduled' && !!x.failReason
    })
    await a.stop()
    // Off for two days.
    const db = serverDb(a)
    const t = Date.now() - 2 * 86400_000
    db.run(`UPDATE jobs SET run_at = ? WHERE kind = 'post.publish' AND status = 'pending'`, [t])
    db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [t, p.id])
    db.close()
    const b = await startServer({ upstream: up2.url, dataDir: a.dataDir, env })
    try {
      const c3 = await signIn(b, 'full', 'Laptop')
      const missed = await waitForPost(c3, p.id, 'failed')
      // Not written again as a new post: Retry, or a new time, sends only the rest.
      expect(missed.failReason).toStartWith('Missed its time')
      expect(missed.failReason).toContain('X: part 1 is out already; Retry sends the rest.')
    } finally {
      await b.stop()
      void up2.stop()
    }
  })

  test('a thread that stopped halfway carries on from where it stopped', async () => {
    up.clear()
    up.fail['api.x.com/2/tweets'] = {
      status: 503,
      body: { title: 'Service Unavailable' },
      method: 'POST',
      after: 1,
      times: 1,
    }
    const p = await c.ok('posts.save', {
      channels: ['x'],
      text: 'Half one',
      thread: ['Half two', 'Half three'],
      action: 'now',
    })
    await final(p.id, 'published')
    const sent = tweets('Half ')
    expect(sent.map((x) => x.body.text)).toEqual(['Half one', 'Half two', 'Half two', 'Half three'])
    // Part two replies to part one, from the first try.
    const first = up.find(
      (x) => x.path === '/2/tweets' && x.method === 'POST' && x.body?.text === 'Half one',
    )
    expect(first).toHaveLength(1)
    expect(sent[2].body.reply.in_reply_to_tweet_id).toBe(sent[1].body.reply.in_reply_to_tweet_id)
  })

  test('a Facebook thread stopped at a comment carries on from that comment, without posting again', async () => {
    up.clear()
    up.fail['graph.facebook.com/v25.0/555_'] = {
      status: 503,
      body: { error: { message: 'Service temporarily unavailable', code: 2 } },
      method: 'POST',
      after: 1,
      times: 1,
    }
    const p = await c.ok('posts.save', {
      channels: ['facebook'],
      text: 'Part one',
      thread: ['Part two', 'Part three'],
      action: 'now',
    })
    await final(p.id, 'published')
    expect(up.find((x) => x.path === '/v25.0/555/feed' && x.method === 'POST')).toHaveLength(1)
    expect(up.find((x) => x.path.endsWith('/comments')).map((x) => x.body.message)).toEqual([
      'Part two',
      'Part three',
      'Part three',
    ])
  })

  test('a thread rejected halfway carries on from there after an edit', async () => {
    up.clear()
    up.fail['api.x.com/2/tweets'] = {
      status: 400,
      body: { title: 'Invalid Request', detail: 'Bad part' },
      method: 'POST',
      after: 1,
      times: 1,
    }
    const p = await c.ok('posts.save', {
      channels: ['x'],
      text: 'Fix one',
      thread: ['Fix two'],
      action: 'now',
    })
    const failed = await final(p.id, 'failed')
    expect(failed.targets[0].status).toBe('failed')
    // It says which part failed, and that the one before it is out.
    expect(failed.failReason).toStartWith('X: Part 2 of 2 failed (part 1 is out): ')
    // The part already live cannot change: the rest is matched to it by position.
    const fix = { id: p.id, channels: ['x'], text: 'Fix one', thread: ['Fix two, fixed'] }
    expect(await c.err('posts.save', { ...fix, text: 'Fix one, edited', action: 'now' })).toBe(
      '409 The first part of this post is already live on X: leave it as it is.',
    )
    expect(
      await c.err('posts.save', {
        ...fix,
        text: 'Fix zero',
        thread: ['Fix one', 'Fix two, fixed'],
        action: 'now',
      }),
    ).toStartWith('409')
    await c.ok('posts.save', { ...fix, action: 'now' })
    await final(p.id, 'published')
    expect(tweets('Fix ').map((x) => x.body.text)).toEqual(['Fix one', 'Fix two', 'Fix two, fixed'])
  })

  test('what you wrote for one channel is still there after it fails there, and Retry sends it', async () => {
    up.clear()
    up.fail['api.x.com/2/tweets'] = {
      status: 400,
      body: { title: 'Invalid Request', detail: 'Not now' },
      method: 'POST',
      times: 1,
    }
    const p = await c.ok('posts.save', {
      channels: ['x'],
      text: 'Own for all',
      overrides: { x: 'Own for X' },
      action: 'now',
    })
    expect((await final(p.id, 'failed')).overrides).toEqual({ x: 'Own for X' })
    await c.ok('posts.retry', { id: p.id })
    await final(p.id, 'published')
    expect(tweets('Own').map((x) => x.body.text)).toEqual(['Own for X', 'Own for X'])
  })

  test('a channel taken off a half-sent post gets nothing more; a changed version goes out as changed', async () => {
    up.clear()
    up.fail['api.x.com/2/tweets'] = {
      status: 400,
      body: { title: 'Invalid Request', detail: 'Bad part' },
      method: 'POST',
      after: 1,
      times: 1,
    }
    const p = await c.ok('posts.save', {
      channels: ['x'],
      text: 'Gone one',
      thread: ['Gone two'],
      action: 'now',
    })
    await final(p.id, 'failed')
    // X is taken off: its first part stays up, the fixed thread goes to Bluesky only.
    await c.ok('posts.save', {
      id: p.id,
      channels: ['bluesky'],
      text: 'Gone one',
      thread: ['Gone two, fixed'],
      action: 'now',
    })
    const done = await final(p.id, 'published')
    expect(tweets('Gone').map((x) => x.body.text)).toEqual(['Gone one', 'Gone two'])
    expect(done.targets.find((t: any) => t.channelId === 'x').status).toBe('published')

    // Bluesky does not answer and the lookup fails; before the next try the person drops X and
    // changes Bluesky's version, which waits until Bluesky says that it does not have the post.
    up.clear()
    up.fail['com.atproto.repo.createRecord'] = { status: 0, body: null, hangMs: 5000, times: 1 }
    up.fail['com.atproto.repo.getRecord'] = {
      status: 502,
      body: { error: 'BadGateway' },
      times: 99,
    }
    up.fail['api.x.com/2/tweets'] = { status: 503, body: {}, method: 'POST', times: 99 }
    const q = await c.ok('posts.save', {
      channels: ['bluesky', 'x'],
      text: 'Old text',
      action: 'now',
    })
    await until(async () => up.find((x) => x.path.endsWith('getRecord')).length > 0)
    const change = {
      id: q.id,
      channels: ['bluesky'],
      text: 'Old text',
      overrides: { bluesky: 'New Bluesky text' },
      action: 'now',
    }
    // The lookup failed: once a try ends (X too), the post waits for its next one.
    let no = ''
    await until(async () => !(no = await c.err('posts.save', change)).includes('right now'))
    expect(no).toContain('This post may already be on Bluesky')
    delete up.fail['com.atproto.repo.getRecord']
    await c.ok('posts.save', change)
    const toX = tweets('Old text').length
    const sent = await final(q.id, 'published')
    expect(sent.channels).toEqual(['bluesky'])
    expect(sent.overrides).toEqual({ bluesky: 'New Bluesky text' })
    const made = up.find((x) => x.path.endsWith('createRecord')).map((x) => x.body.record.text)
    expect(made.at(-1)).toBe('New Bluesky text')
    await Bun.sleep(1000) // time for any try on X
    expect(tweets('Old text')).toHaveLength(toX)
  })

  test('a Bluesky post whose lookup fails is looked up again, and Retry never posts it twice', async () => {
    up.clear()
    up.fail['com.atproto.repo.createRecord'] = {
      status: 0,
      body: null,
      lost: true,
      hangMs: 5000,
      times: 1,
    }
    up.fail['com.atproto.repo.getRecord'] = { status: 502, body: { error: 'BadGateway' }, times: 1 }
    const p = await c.ok('posts.save', { channels: ['bluesky'], text: 'Hiccup', action: 'now' })
    await final(p.id, 'published')
    expect(up.find((x) => x.path.endsWith('createRecord'))).toHaveLength(1)

    // The lookup fails on every try: the post fails, and Retry finds the one Bluesky made.
    up.clear()
    up.fail['com.atproto.repo.createRecord'] = {
      status: 0,
      body: null,
      lost: true,
      hangMs: 5000,
      times: 1,
    }
    up.fail['com.atproto.repo.getRecord'] = {
      status: 502,
      body: { error: 'BadGateway' },
      times: 99,
    }
    const q = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Lookup down',
      action: 'now',
    })
    await final(q.id, 'failed')
    delete up.fail['com.atproto.repo.getRecord']
    await c.ok('posts.retry', { id: q.id })
    const done = await final(q.id, 'published')
    const made = up.find((x) => x.path.endsWith('createRecord'))
    expect(made).toHaveLength(1)
    expect(done.targets[0].remoteId).toEndWith(`/${made[0].body.rkey}`)
  })

  test('an edit after "Not sure X got the post" sends the edit, and a blank first comment is left out', async () => {
    up.clear()
    up.fail['api.x.com/2/tweets'] = {
      status: 0,
      body: null,
      method: 'POST',
      lost: true,
      hangMs: 5000,
      times: 1,
    }
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Unsure', action: 'now' })
    expect((await final(p.id, 'failed')).failReason).toContain('Not sure X got the post')
    // Editing is the person saying "send this".
    const edited = await c.ok('posts.save', {
      id: p.id,
      channels: ['x'],
      text: 'Unsure, edited',
      firstComment: '  ',
      action: 'now',
    })
    expect(edited.firstComment).toBeNull()
    await final(p.id, 'published')
    expect(tweets('Unsure').map((x) => x.body.text)).toEqual(['Unsure', 'Unsure, edited'])
  })

  test('a thread partly out keeps its photos, and one whose post was deleted on Bluesky says so', async () => {
    up.clear()
    const a = await upload('out.png')
    const b = await upload('other.png')
    up.fail['api.x.com/2/tweets'] = {
      status: 400,
      body: { title: 'Invalid Request', detail: 'Bad part' },
      method: 'POST',
      after: 1,
      times: 1,
    }
    const p = await c.ok('posts.save', {
      channels: ['x'],
      text: 'Pic one',
      thread: ['Pic two'],
      media: [{ id: a.id }],
      action: 'now',
    })
    expect((await final(p.id, 'failed')).failReason).toContain('part 1 is out')
    // Part 1 is on X with its photo: Wingpost keeps showing that photo, swapped or taken off.
    for (const media of [[{ id: b.id }], []])
      expect(
        await c.err('posts.save', {
          id: p.id,
          channels: ['x'],
          text: 'Pic one',
          thread: ['Pic two, fixed'],
          media,
          action: 'now',
        }),
      ).toBe(
        '409 The photos and videos of this post are already live on X: leave them as they are.',
      )
    await c.ok('posts.save', {
      id: p.id,
      channels: ['x'],
      text: 'Pic one',
      thread: ['Pic two, fixed'],
      media: [{ id: a.id }],
      action: 'now',
    })
    expect((await final(p.id, 'published')).media.map((m: any) => m.id)).toEqual([a.id])

    // The post is deleted on Bluesky after it went out: the rest has nothing to reply to.
    up.fail['com.atproto.repo.createRecord'] = {
      status: 400,
      body: { error: 'InvalidRequest', message: 'Bad record' },
      after: 1,
      times: 1,
    }
    const d = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Del one',
      thread: ['Del two'],
      action: 'now',
    })
    await final(d.id, 'failed')
    up.fail['com.atproto.repo.getRecord'] = {
      status: 400,
      body: { error: 'RecordNotFound', message: 'Could not locate record' },
      times: 99,
    }
    try {
      await c.ok('posts.retry', { id: d.id })
      await until(async () =>
        (await c.ok('posts.get', { id: d.id })).failReason?.includes('deleted'),
      )
      expect((await c.ok('posts.get', { id: d.id })).failReason).toBe(
        'Bluesky: The post was deleted on Bluesky, so the rest has nothing to reply to. Take Bluesky off this post, or delete the post.',
      )
    } finally {
      delete up.fail['com.atproto.repo.getRecord']
    }
  })

  test('editing a post that is live on some channels does not send it there again', async () => {
    up.clear()
    up.fail['com.atproto.repo.createRecord'] = {
      status: 400,
      body: { error: 'InvalidRequest', message: 'Bad record' },
      times: 1,
    }
    const p = await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Edit me',
      action: 'now',
    })
    const failed = await final(p.id, 'failed')
    expect(failed.targets.find((t: any) => t.channelId === 'x').status).toBe('published')
    await c.ok('posts.save', {
      id: p.id,
      channels: ['x', 'bluesky'],
      text: 'Edit me, fixed',
      action: 'now',
    })
    await final(p.id, 'published')
    expect(tweets('Edit me')).toHaveLength(1)
    expect(
      up.find((x) => x.path.endsWith('createRecord') && x.body?.record?.text === 'Edit me, fixed'),
    ).toHaveLength(1)
  })
})
