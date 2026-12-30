// Posts when something goes wrong: lost answers, rate limits, outages, crashes and restarts.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import {
  type Client,
  connectAll,
  connectDiscord,
  connectInstagram,
  connectLinkedIn,
  connectMastodon,
  connectTelegram,
  connectThreads,
  dayIn,
  nextClockChange,
  runCli,
  type Server,
  serverDb,
  signIn,
  signInOn,
  startServer,
  tmp,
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

function jobStatus(s: { dataDir: string }, postId: string) {
  const db = serverDb(s)
  try {
    const r = db
      .query(
        `SELECT status FROM jobs WHERE kind = 'post.publish' AND json_extract(payload, '$.postId') = ? ORDER BY id DESC`,
      )
      .get(postId) as { status: string } | null
    return r?.status
  } finally {
    db.close()
  }
}

test('a post sent now goes out at once, and so does one that waits for others on their way', async () => {
  const up2 = startUpstream()
  // Wingpost looks for posts that are due once a minute here.
  const s2 = await startServer({ upstream: up2.url, env: { WINGPOST_JOB_INTERVAL_MS: '60000' } })
  // Four go out at a time: none gets its answer before the fifth is sent too.
  const all = Promise.withResolvers<void>()
  try {
    const c2 = await signIn(s2, 'full', 'Laptop')
    await connectAll(c2)
    await connectMastodon(c2)
    await connectLinkedIn(c2)
    const slow = { status: 200, body: {}, lost: true, until: all.promise, method: 'POST' }
    const paths = ['2/tweets', '555/feed', 'createRecord', 'v1/statuses', 'rest/posts']
    for (const path of paths) up2.fail[path] = { ...slow }
    const ids: string[] = []
    for (const channel of ['x', 'facebook', 'bluesky', 'mastodon', 'linkedin'])
      ids.push(
        (await c2.ok('posts.save', { channels: [channel], text: `To ${channel}`, action: 'now' }))
          .id,
      )
    const sent = (x: any) => x.method === 'POST' && paths.some((p) => x.path.endsWith(p))
    await until(async () => up2.find(sent).length === 4)
    all.resolve()
    for (const id of ids) await waitForPost(c2, id, 'published')
  } finally {
    all.resolve()
    await s2.stop()
    void up2.stop()
  }
  // Nothing is left to do again at the next start.
  const db = serverDb(s2)
  expect(db.query(`SELECT kind FROM jobs WHERE status = 'running'`).all()).toEqual([])
  db.close()
})

describe('a slow background task', () => {
  test('never holds up a post that is due', async () => {
    const up2 = startUpstream()
    // Background checks start 3 s after the server instead of 10 s.
    const s2 = await startServer({ upstream: up2.url, env: { WINGPOST_FIRST_RUN_MS: '3000' } })
    try {
      // The background inbox check hangs on Bluesky.
      up2.fail['listNotifications'] = { status: 200, body: { notifications: [] }, hangMs: 30_000 }
      const c2 = await signIn(s2, 'full', 'Laptop')
      await connectAll(c2)
      await until(
        async () => up2.find((x) => x.path.endsWith('listNotifications')).length > 0,
        20_000,
      )
      const p = await c2.ok('posts.save', { channels: ['bluesky'], text: 'On time', action: 'now' })
      await until(
        async () => (await c2.ok('posts.get', { id: p.id })).status === 'published',
        5_000,
      )
    } finally {
      await s2.stop(true)
      void up2.stop()
    }
  })
})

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

describe('each channel tries again on its own', () => {
  test('a bad login on one channel does not stop another from trying again', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2, 'full', 'Laptop')
      await connectAll(c2)
      up2.fail['graph.facebook.com/v25.0/555/feed'] = {
        status: 400,
        body: { error: { message: 'Session has expired', type: 'OAuthException', code: 190 } },
        method: 'POST',
        times: 1,
      }
      up2.fail['com.atproto.repo.createRecord'] = {
        status: 503,
        body: { error: 'Unavailable', message: 'Try later' },
        times: 1,
      }
      const p = await c2.ok('posts.save', {
        channels: ['facebook', 'bluesky'],
        text: 'Mixed luck',
        action: 'now',
      })
      const end = await waitForPost(c2, p.id, 'failed')
      expect(Object.fromEntries(end.targets.map((t: any) => [t.channelId, t.status]))).toEqual({
        facebook: 'failed',
        bluesky: 'published',
      })
      expect(up2.find((x) => x.path.endsWith('createRecord'))).toHaveLength(2)
      expect(up2.find((x) => x.path.endsWith('/555/feed') && x.method === 'POST')).toHaveLength(1)

      // Facebook's "temporarily blocked from posting" passes with time: it waits instead of failing.
      await c2.ok('channels.setEnabled', { id: 'facebook', enabled: true })
      await signInOn(c2, 'facebook')
      up2.fail['graph.facebook.com/v25.0/555/feed'] = {
        status: 400,
        body: {
          error: {
            message: "You're temporarily blocked from posting",
            type: 'OAuthException',
            code: 368,
          },
        },
        method: 'POST',
        times: 1,
      }
      const q = await c2.ok('posts.save', {
        channels: ['facebook'],
        text: 'Blocked for now',
        action: 'now',
      })
      const held = await until(async () => {
        const x = await c2.ok('posts.get', { id: q.id })
        return x.failReason && x
      })
      expect(held.status).toBe('scheduled')
      expect(held.failReason).toContain('Trying again at')
      // So does a limit on calls to one Page or Instagram account.
      up2.fail['graph.facebook.com/v25.0/555/feed'] = {
        status: 400,
        body: {
          error: { message: 'There have been too many calls to this Page account', code: 80001 },
        },
        method: 'POST',
        times: 1,
      }
      const r = await c2.ok('posts.save', { channels: ['facebook'], text: 'Busy', action: 'now' })
      const waits = await until(async () => {
        const x = await c2.ok('posts.get', { id: r.id })
        return x.failReason && x
      })
      expect([waits.status, waits.failReason]).toEqual([
        'scheduled',
        expect.stringContaining('Trying again at'),
      ])
      // But not a refusal of the link, or of the person's role: those say so at once.
      for (const [code, error_subcode, message] of [
        [368, 1404102, 'This link goes against our Community Standards'],
        [368, 4854002, 'Confirm your identity before you can publish as this Page'],
        [368, 1404006, 'A security check is required to proceed.'],
        [1, 2853006, 'Your role on the Page does not allow this action'],
      ] as const) {
        up2.fail['graph.facebook.com/v25.0/555/feed'] = {
          status: 400,
          body: { error: { message, code, error_subcode } },
          method: 'POST',
          times: 1,
        }
        const no = await c2.ok('posts.save', {
          channels: ['facebook'],
          text: message,
          action: 'now',
        })
        const end = await waitForPost(c2, no.id, 'failed')
        expect(end.targets[0].error).toContain(message)
        expect(end.targets[0].error).not.toContain('Not sure')
      }
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })
})

describe('secrets stay secret when things go wrong', () => {
  test('a failed publish leaves no stored secret in the log file, the post or the audit log', async () => {
    // Each platform fails in a way that echoes the request back.
    up.fail['api.x.com/2/tweets'] = {
      status: 400,
      body: { title: 'Bad', detail: 'rejected' },
      method: 'POST',
      times: 1,
    }
    up.fail['/555/feed'] = {
      status: 400,
      body: { error: { message: 'Invalid parameter', code: 100 } },
      method: 'POST',
      times: 1,
    }
    up.fail['com.atproto.repo.createRecord'] = {
      status: 400,
      body: { error: 'InvalidRequest', message: 'rejected' },
      times: 1,
    }
    const p = await c.ok('posts.save', {
      channels: ['x', 'facebook', 'bluesky'],
      text: 'Will fail',
      action: 'now',
    })
    const failed = await waitForPost(c, p.id, 'failed')
    // Facebook's token travels in a header, never in a URL a proxy or log could keep.
    expect(
      up.find((x) => x.host.includes('facebook') && (x.query.access_token || x.body?.access_token)),
    ).toHaveLength(0)
    const log = await Bun.file(`${s.dataDir}/logs/wingpost.log`).text()
    const audit = JSON.stringify(await c.ok('audit.list', {}))
    for (const secret of ['app-pass-1234', 'page-token', 'long-user-token', 'short-user-token']) {
      for (const [where, text] of [
        ['log', log],
        ['post', JSON.stringify(failed)],
        ['audit', audit],
      ] as const)
        expect([where, secret, text.includes(secret)]).toEqual([where, secret, false])
    }
  })
})

describe('a token inside a link', () => {
  test('a Telegram or Discord post that gets no answer keeps the token out of the log and the post', async () => {
    await connectTelegram(c)
    await connectDiscord(c)
    up.fail['api.telegram.org/bot42:tg-secret/sendMessage'] = {
      status: 200,
      body: {},
      hangMs: 3000,
    }
    up.fail['discord.com/api/webhooks/111/dc-secret'] = {
      status: 200,
      body: {},
      hangMs: 3000,
      method: 'POST',
    }
    const p = await c.ok('posts.save', {
      channels: ['telegram', 'discord'],
      text: 'No answer',
      action: 'now',
    })
    const failed = await waitForPost(c, p.id, 'failed')
    const errors = failed.targets.map((t: any) => t.error).join('\n')
    expect(errors).toContain('No answer from api.telegram.org')
    expect(errors).toContain('No answer from discord.com')
    const log = await Bun.file(`${s.dataDir}/logs/wingpost.log`).text()
    const audit = JSON.stringify(await c.ok('audit.list', {}))
    for (const text of [log, audit, JSON.stringify(failed)])
      for (const secret of ['tg-secret', 'dc-secret']) expect(text).not.toContain(secret)
  })
})

describe('a rate limit next to a short outage', () => {
  test("a channel waiting out its limit is not failed by another channel's quick retries", async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2, 'full', 'Laptop')
      await connectAll(c2)
      await connectMastodon(c2)
      // X says its limit resets in 4 seconds; Mastodon fails three quick tries meanwhile.
      up2.fail['api.x.com/2/tweets'] = {
        status: 429,
        body: { title: 'Too Many Requests' },
        method: 'POST',
        times: 1,
        headers: {
          'x-rate-limit-remaining': '0',
          'x-rate-limit-reset': String(Math.ceil((Date.now() + 4000) / 1000)),
        },
      }
      up2.fail['social.example/api/v1/statuses'] = {
        status: 503,
        body: { error: 'Service Unavailable' },
        method: 'POST',
        times: 3,
      }
      const p = await c2.ok('posts.save', {
        channels: ['x', 'mastodon'],
        text: 'Limit and outage',
        action: 'now',
      })
      await waitForPost(c2, p.id, 'published')
      expect(up2.find((x) => x.path === '/2/tweets' && x.method === 'POST')).toHaveLength(2)
      expect(up2.find((x) => x.path === '/api/v1/statuses' && x.method === 'POST')).toHaveLength(4)
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('a channel still down after its last try is given up on, while one waiting out a longer limit goes out', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2, 'full', 'Laptop')
      await connectAll(c2)
      await connectMastodon(c2)
      // Mastodon's eight tries take about 7 seconds; X says to wait 12.
      up2.fail['api.x.com/2/tweets'] = {
        status: 429,
        body: { title: 'Too Many Requests' },
        method: 'POST',
        times: 1,
        headers: {
          'x-rate-limit-remaining': '0',
          'x-rate-limit-reset': String(Math.ceil((Date.now() + 12_000) / 1000)),
        },
      }
      up2.fail['social.example/api/v1/statuses'] = {
        status: 503,
        body: { error: 'Service Unavailable' },
        method: 'POST',
        times: 99,
      }
      const p = await c2.ok('posts.save', {
        channels: ['x', 'mastodon'],
        text: 'Long limit, long outage',
        action: 'now',
      })
      const { targets } = await waitForPost(c2, p.id, 'failed', 30_000)
      const status = Object.fromEntries(targets.map((t: any) => [t.channelId, t.status]))
      expect(status).toEqual({ x: 'published', mastodon: 'failed' })
      expect(up2.find((x) => x.path === '/2/tweets' && x.method === 'POST')).toHaveLength(2)
      expect(up2.find((x) => x.path === '/api/v1/statuses' && x.method === 'POST')).toHaveLength(8)
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })
})

describe('when the disk fills up halfway through a change', () => {
  test('a post never says Scheduled without going out: the change is not made at all', async () => {
    const c = await signIn(s, 'full', 'Full disk')
    const at = new Date(Date.now() + 3600_000)
    const plan = { channels: ['bluesky'], text: 'Planned', scheduledAt: at }
    const { id } = await c.ok('posts.save', { ...plan, action: 'schedule' })
    const draft = await c.ok('posts.save', { ...plan, text: 'Only a draft', action: 'draft' })
    up.fail['com.atproto.repo.createRecord'] = { status: 400, body: { message: 'No' }, times: 1 }
    const failed = await c.ok('posts.save', { channels: ['bluesky'], text: 'Bad', action: 'now' })
    await waitForPost(c, failed.id, 'failed')
    // The post still fits, what makes it go out does not.
    const db = serverDb(s)
    db.run(
      "CREATE TRIGGER full BEFORE INSERT ON jobs WHEN NEW.kind = 'post.publish' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    )
    const queued = () =>
      db
        .query("SELECT run_at FROM jobs WHERE status = 'pending' AND dedupe_key = ?")
        .all(`post:${id}`)
    try {
      for (const [proc, input] of [
        ['posts.save', { ...plan, id: draft.id, action: 'schedule' }],
        ['posts.save', { ...plan, text: 'New', action: 'schedule' }],
        ['posts.move', { id, at: new Date(+at + 3600_000) }],
        ['posts.retry', { id: failed.id }],
      ] as const)
        expect([proc, (await c.call(proc, input)).status]).toEqual([proc, 500])
      expect(queued()).toEqual([{ run_at: +at }])
    } finally {
      db.run('DROP TRIGGER full')
      db.close()
    }
    expect(await c.ok('posts.get', { id: draft.id })).toMatchObject({
      status: 'draft',
      text: 'Only a draft',
    })
    expect((await c.ok('posts.get', { id })).scheduledAt).toEqual(at)
    expect((await c.ok('posts.get', { id: failed.id })).status).toBe('failed')
    const all = await c.ok<any[]>('posts.list', {})
    expect(all.filter((p) => p.text === 'New')).toEqual([])
    for (const x of [id, draft.id, failed.id]) await c.ok('posts.remove', { id: x })
  })

  test('a Telegram post that went out but could not be saved as out says its words once', async () => {
    await connectTelegram(c)
    const db = serverDb(s)
    db.run(
      "CREATE TRIGGER full BEFORE UPDATE ON post_targets WHEN NEW.status = 'published' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    )
    const png = await uploadPng(c, 'one.png')
    up.clear()
    const sent = async (media: object[]) => {
      const p = await c.ok('posts.save', {
        channels: ['telegram'],
        text: 'Only once',
        media,
        action: 'now',
      })
      await waitForPost(c, p.id, 'failed')
      return p.id
    }
    try {
      const ids = [await sent([]), await sent([{ id: png.id }])]
      db.run('DROP TRIGGER full')
      // New words would never be sent: what is out stays.
      for (const id of ids)
        expect(
          await c.err('posts.save', {
            id,
            channels: ['telegram'],
            text: 'Twice',
            media: id === ids[1] ? [{ id: png.id }] : [],
            action: 'now',
          }),
        ).toBe('409 The words of this post are already live on Telegram: leave them as they are.')
      for (const id of ids) {
        await c.ok('posts.retry', { id })
        await waitForPost(c, id, 'published')
      }
    } finally {
      db.run('DROP TRIGGER IF EXISTS full')
      db.close()
    }
    const calls = up.find((x) => x.host === 'api.telegram.org' && /\/send\w+$/.test(x.path))
    expect(calls.map((x) => x.path.split('/').at(-1))).toEqual(['sendMessage', 'sendPhoto'])
  })

  test('a change that is made says so, also when it cannot be written to Activity', async () => {
    const c = await signIn(s, 'full', 'No room for Activity')
    const db = serverDb(s)
    db.run("CREATE TRIGGER full BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'disk full'); END")
    try {
      const post = { channels: ['bluesky'], text: 'Kept without a line', action: 'draft' }
      const { id } = await c.ok('posts.save', post)
      await c.ok('posts.remove', { id })
    } finally {
      db.run('DROP TRIGGER full')
      db.close()
    }
    expect(await c.ok<any[]>('audit.list', { q: 'Kept without a line' })).toEqual([])
    expect(await Bun.file(join(s.dataDir, 'logs', 'wingpost.log')).text()).toContain(
      'Could not write to Activity: No room for Activity (Full)',
    )
  })

  test('new keys are not kept beside the old sign-in: the channel stays as it was', async () => {
    const c = await signIn(s, 'full', 'Full disk again')
    const bluesky = async () => (await c.ok('channels.list')).find((x: any) => x.id === 'bluesky')
    const before = await bluesky()
    expect(before.status).toBe('ok')
    const db = serverDb(s)
    db.run(
      "CREATE TRIGGER full BEFORE UPDATE ON channels BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    )
    const signIns = () => db.query('SELECT * FROM secrets ORDER BY name').all()
    const had = signIns()
    try {
      const keys = { handle: 'someone.else', appPassword: 'aaaa-bbbb-cccc-dddd' }
      expect((await c.call('channels.saveKeys', { id: 'bluesky', keys })).status).toBe(500)
      expect(signIns()).toEqual(had)
    } finally {
      db.run('DROP TRIGGER full')
      db.close()
    }
    expect(await bluesky()).toEqual(before)
    expect((await c.ok('channels.test', { id: 'bluesky' })).ok).toBe(true)
  })
})

describe('when Wingpost was off', () => {
  test('a post more than a day late waits for you, a less late one goes out, and a paused queue still posts on resume', async () => {
    const up2 = startUpstream()
    let s1 = await startServer({ upstream: up2.url })
    try {
      let c1 = await signIn(s1, 'full', 'Laptop')
      await connectAll(c1)
      const at = new Date(Date.now() + 3600_000)
      const plan = (text: string) =>
        c1.ok('posts.save', { channels: ['bluesky'], text, action: 'schedule', scheduledAt: at })
      const old = await plan('Sale ends today')
      const recent = await plan('Still fine an hour late')
      const held = await plan('Held by the pause')
      // Off for two days past the first one's time, two hours past the second's.
      const offFor = async (ms: Record<string, number>, pausedFor = 0) => {
        await s1.stop()
        const db = serverDb(s1)
        // Paused before the post came due.
        if (pausedFor)
          db.run("UPDATE settings SET value = ? WHERE key = 'queuePausedAt'", [
            JSON.stringify(Date.now() - pausedFor),
          ])
        for (const [id, late] of Object.entries(ms)) {
          const t = Date.now() - late
          db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [t, id])
          db.run(
            `UPDATE jobs SET run_at = ? WHERE kind = 'post.publish' AND status = 'pending' AND json_extract(payload, '$.postId') = ?`,
            [t, id],
          )
        }
        db.close()
        s1 = await startServer({ upstream: up2.url, dataDir: s1.dataDir })
        c1 = await signIn(s1, 'full', 'Laptop')
      }
      await offFor({ [old.id]: 2 * 86400_000, [recent.id]: 2 * 3600_000 })
      await waitForPost(c1, recent.id, 'published')
      const missed = await waitForPost(c1, old.id, 'failed')
      expect(missed.failReason).toMatch(
        /^Missed its time \(.+\) while Wingpost was off\. Use Retry/,
      )
      expect(up2.find((x) => x.body?.record?.text === 'Sale ends today')).toHaveLength(0)
      await c1.ok('posts.retry', { id: old.id })
      await waitForPost(c1, old.id, 'published')
      // A paused queue holds posts on purpose: resumed, they go out however late.
      await c1.ok('settings.setQueuePaused', { paused: true })
      await offFor({ [held.id]: 2 * 86400_000 }, 3 * 86400_000)
      await c1.ok('settings.setQueuePaused', { paused: false })
      await waitForPost(c1, held.id, 'published')
    } finally {
      await s1.stop()
      void up2.stop()
    }
  }, 90_000)

  test('posts going out, failing or missed leave the other posts as they were', async () => {
    const up2 = startUpstream()
    let s1 = await startServer({ upstream: up2.url })
    try {
      let c1 = await signIn(s1, 'full', 'Laptop')
      await connectAll(c1)
      await connectMastodon(c1)
      const plan = (text: string) =>
        c1.ok('posts.save', {
          channels: ['x', 'mastodon'],
          text,
          action: 'schedule',
          scheduledAt: new Date(Date.now() + 5 * 86400_000),
        })
      const { id } = await plan('Next week')
      const before = await c1.ok('posts.get', { id })
      const missed = await plan('Cut off')
      // Mastodon is down for good, while X only says to wait a little.
      const limit = String(Math.ceil((Date.now() + 9000) / 1000))
      up2.fail['api.x.com/2/tweets'] = {
        status: 429,
        body: {},
        method: 'POST',
        headers: { 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': limit },
      }
      up2.fail['social.example/api/v1/statuses'] = {
        status: 503,
        body: {},
        method: 'POST',
        times: 99,
      }
      const down = await c1.ok('posts.save', {
        channels: ['x', 'mastodon'],
        text: 'Goes out now',
        action: 'now',
      })
      await waitForPost(c1, down.id, 'failed', 30_000)
      // The server stopped while one was on its way to X, and was off for two days.
      await s1.stop()
      const db = serverDb(s1)
      const t = Date.now() - 2 * 86400_000
      db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [t, missed.id])
      db.run(
        `UPDATE jobs SET run_at = ? WHERE kind = 'post.publish' AND json_extract(payload, '$.postId') = ?`,
        [t, missed.id],
      )
      db.run(`UPDATE post_targets SET sending = 0 WHERE post_id = ? AND channel_id = 'x'`, [
        missed.id,
      ])
      db.close()
      s1 = await startServer({ upstream: up2.url, dataDir: s1.dataDir })
      c1 = await signIn(s1, 'full', 'Laptop')
      const { failReason } = await waitForPost(c1, missed.id, 'failed')
      expect(failReason).toContain('Not sure X got the post')
      expect(await c1.ok('posts.get', { id })).toEqual(before)
      expect(await c1.ok('audit.list', { action: 'post.failed' })).toHaveLength(2)
    } finally {
      await s1.stop()
      void up2.stop()
    }
  }, 90_000)

  test('posts caught up after being off go out in their order on each channel', async () => {
    const up2 = startUpstream()
    let s1 = await startServer({ upstream: up2.url })
    try {
      let c1 = await signIn(s1, 'full', 'Laptop')
      await connectAll(c1)
      const img = await uploadPng(c1)
      const at = new Date(Date.now() + 3600_000)
      const ids: string[] = []
      // Written last to first. The first has a photo, so it takes longest to send.
      for (const text of ['Fourth', 'Third', 'Second', 'First'])
        ids.push(
          (
            await c1.ok('posts.save', {
              channels: ['x', 'bluesky'],
              text,
              action: 'schedule',
              scheduledAt: at,
              media: text === 'First' ? [{ id: img.id }] : [],
            })
          ).id,
        )
      // Off for five hours past the first one's time, an hour apart.
      await s1.stop()
      const db = serverDb(s1)
      for (const [i, id] of ids.entries()) {
        const t = Date.now() - (2 + i) * 3600_000
        db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [t, id])
        db.run(
          `UPDATE jobs SET run_at = ? WHERE kind = 'post.publish' AND status = 'pending' AND json_extract(payload, '$.postId') = ?`,
          [t, id],
        )
      }
      db.close()
      up2.clear()
      s1 = await startServer({ upstream: up2.url, dataDir: s1.dataDir })
      c1 = await signIn(s1, 'full', 'Laptop')
      for (const id of ids) await waitForPost(c1, id, 'published')
      const order = ['First', 'Second', 'Third', 'Fourth']
      expect(
        up2.find((x) => x.path === '/2/tweets' && x.method === 'POST').map((x) => x.body.text),
      ).toEqual(order)
      expect(
        up2.find((x) => x.path.endsWith('createRecord')).map((x) => x.body.record.text),
      ).toEqual(order)
    } finally {
      await s1.stop()
      void up2.stop()
    }
  })
})

describe('when a platform cannot be reached', () => {
  // Even where a lost answer could not be checked: nothing left the server.
  test('a post due while a platform cannot be reached waits, and says when it is tried again', async () => {
    const up2 = startUpstream()
    const a = await startServer({ upstream: up2.url })
    await connectTelegram(await signIn(a, 'full', 'Laptop'))
    await a.stop()
    await up2.stop()
    const b = await startServer({
      // Nothing listens there. The port of a stopped server may soon be another test's server.
      upstream: 'http://127.0.0.1:1',
      dataDir: a.dataDir,
      env: { WINGPOST_RETRY_BASE_MS: '1200000' },
    })
    try {
      const c2 = await signIn(b, 'full', 'Laptop')
      const p = await c2.ok('posts.save', { channels: ['telegram'], text: 'Hello', action: 'now' })
      const got = await until(async () => {
        const x = await c2.ok('posts.get', { id: p.id })
        return x.failReason && x
      })
      expect(got.failReason).toMatch(
        /^Telegram: Could not reach api\.telegram\.org\. Trying again at (\w+ \d+, )?\d/,
      )
      expect(got.status).toBe('scheduled')
      expect(got.targets[0]).toMatchObject({
        status: 'pending',
        error: 'Could not reach api.telegram.org',
      })
    } finally {
      await b.stop()
    }
  })

  test('with no internet at all, a post for several channels says so once, and when it is tried again', async () => {
    const up2 = startUpstream()
    const a = await startServer({ upstream: up2.url })
    const c1 = await signIn(a, 'full', 'Laptop')
    await connectAll(c1)
    await connectTelegram(c1)
    await a.stop()
    await up2.stop()
    const b = await startServer({
      upstream: 'http://127.0.0.1:1',
      dataDir: a.dataDir,
      env: { WINGPOST_RETRY_BASE_MS: '60000' },
    })
    try {
      const c2 = await signIn(b, 'full', 'Laptop')
      const why = async (channels: string[]) => {
        const { id } = await c2.ok('posts.save', { channels, text: 'Hello', action: 'now' })
        const got = await until(async () => {
          const x = await c2.ok('posts.get', { id })
          return x.failReason && x
        })
        expect(got.status).toBe('scheduled')
        return got.failReason
      }
      expect(await why(['telegram', 'bluesky', 'x'])).toMatch(
        /^Could not reach X, Bluesky, and Telegram\. Check this server’s internet connection\. Trying again at [^\n]+\.$/,
      )
      expect(await why(['telegram'])).toMatch(
        /^Telegram: Could not reach api\.telegram\.org\. Trying again at [^\n]+\.$/,
      )
      // One of them was reached: it is not this server's internet.
      const { id: shop } = await c2.ok('channels.add', { platform: 'reminder' })
      await c2.ok('channels.saveKeys', { id: shop, keys: { name: 'TikTok' } })
      await c2.ok('channels.test', { id: shop })
      expect(await why(['telegram', 'bluesky', shop])).toMatch(
        /^Bluesky: Could not reach pds\.example\nTelegram: Could not reach api\.telegram\.org\.\nTrying again at [^\n]+\.$/,
      )
    } finally {
      await b.stop()
    }
  })

  test('without internet, a post is tried every few minutes for an hour, then fails', async () => {
    const up2 = startUpstream()
    const a = await startServer({ upstream: up2.url })
    await connectAll(await signIn(a, 'full', 'Laptop'))
    await a.stop()
    await up2.stop()
    // Here 30 seconds are 60 ms.
    const base = 60
    const b = await startServer({
      upstream: 'http://127.0.0.1:1',
      dataDir: a.dataDir,
      env: { WINGPOST_RETRY_BASE_MS: String(base) },
    })
    try {
      const c2 = await signIn(b, 'full', 'Laptop')
      const channels = ['bluesky', 'x']
      const p = await c2.ok('posts.save', { channels, text: 'Hello', action: 'now' })
      const tries = new Set<number>()
      const got = await until(async () => {
        const x = await c2.ok('posts.get', { id: p.id })
        if (x.lastTryAt) tries.add(+x.lastTryAt)
        return x.status === 'failed' && x
      })
      expect(got.failReason).toBe(
        'Could not reach X and Bluesky. Check this server’s internet connection.',
      )
      // An hour is 120 of them, 5 minutes are 10 (more on a busy machine).
      const all = [...tries]
      expect(all.length).toBeGreaterThan(12)
      expect(all.at(-1)! - all[0]).toBeGreaterThan(120 * base)
      const longest = Math.max(...all.slice(1).map((t, i) => t - all[i]))
      expect(longest).toBeLessThan(50 * base)
    } finally {
      await b.stop()
    }
  })

  test('a post says when it is tried again, also where the platform would take it sooner', async () => {
    const up2 = startUpstream()
    // The wait after the first try, as long as it is after the sixth.
    const s2 = await startServer({
      upstream: up2.url,
      env: { WINGPOST_RETRY_BASE_MS: String(16 * 60_000) },
    })
    try {
      const c2 = await signIn(s2, 'full', 'Laptop')
      await connectTelegram(c2)
      up2.fail['/sendMessage'] = {
        status: 429,
        body: { ok: false, parameters: { retry_after: 600 } },
      }
      const { id } = await c2.ok('posts.save', {
        channels: ['telegram'],
        text: 'Hi',
        action: 'now',
      })
      const { failReason } = await until(async () => {
        const x = await c2.ok('posts.get', { id })
        return x.failReason && x
      })
      const inMinutes = (n: number) =>
        new Date(Date.now() + n * 60_000).toLocaleTimeString('en-US', {
          hour: 'numeric',
          minute: '2-digit',
          timeZone: 'UTC',
        })
      expect([inMinutes(15), inMinutes(16)]).toContain(/([\d:]+ [AP]M)\.$/.exec(failReason)![1])
    } finally {
      await s2.stop()
      await up2.stop()
    }
  })

  test('a post outlives a platform that is down for a while', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2, 'full', 'Laptop')
      await connectTelegram(c2)
      // Down for the first seven tries: about an hour with the real waits.
      up2.fail['/sendMessage'] = { status: 503, body: { ok: false }, times: 7 }
      const p = await c2.ok('posts.save', { channels: ['telegram'], text: 'Hello', action: 'now' })
      expect((await waitForPost(c2, p.id, 'published')).attempts).toBe(8)
    } finally {
      await s2.stop()
      await up2.stop()
    }
  })
})

test('"Trying again at" names the minute the post is tried again, also after a slow answer', async () => {
  const up2 = startUpstream()
  const s2 = await startServer({ upstream: up2.url })
  try {
    const c2 = await signIn(s2)
    await connectAll(c2)
    await c2.ok('settings.finishSetup')
    await c2.ok('settings.saveGeneral', { timezone: 'UTC' })
    // Bluesky takes 5 s to answer (a slow line, a long upload), then says its limit resets 2 s past
    // a minute, about two hours from now.
    const reset = Math.ceil((Date.now() + 2 * 3600_000) / 60_000) * 60_000 + 2_000
    up2.fail['com.atproto.repo.createRecord'] = {
      status: 429,
      body: { error: 'RateLimitExceeded', message: 'Rate Limit Exceeded' },
      headers: { 'ratelimit-reset': String(reset / 1000) },
      hangMs: 5_000,
    }
    const p = await c2.ok('posts.save', { channels: ['bluesky'], text: 'Slow', action: 'now' })
    const held = await until(async () => {
      const r = await c2.ok('posts.get', { id: p.id })
      return r.failReason?.includes('Trying again at') && r
    })
    const said = new Date(reset).toLocaleTimeString('en-US', {
      timeZone: 'UTC',
      hour: 'numeric',
      minute: '2-digit',
    })
    // With the date first when that is another day (near midnight).
    expect(held.failReason.replace(/\s/g, ' ')).toMatch(
      new RegExp(`Trying again at ([A-Z][a-z]{2} \\d+, )?${said.replace(/\s/g, ' ')}\\.$`),
    )
  } finally {
    await s2.stop()
    void up2.stop()
  }
})

test('in Greenland, a queue time the clocks skip past midnight is not offered on the day before', async () => {
  const up2 = startUpstream()
  const s2 = await startServer({ upstream: up2.url })
  try {
    const c2 = await signIn(s2)
    await connectAll(c2)
    await c2.ok('settings.finishSetup')
    await c2.ok('settings.saveGeneral', { timezone: 'America/Nuuk' })
    // In March at 23:00 on a Saturday the clocks in Nuuk jump to 00:00 on Sunday.
    await c2.ok('channels.setPostingTimes', { id: 'bluesky', times: ['23:30'] })
    const change = nextClockChange('America/Nuuk', true)
    const [saturday, sunday] = [-60_000, 0].map((d) => dayIn('America/Nuuk', +change + d))
    const open = await c2.ok('posts.openTimes', {
      dates: [saturday, sunday],
      channels: ['bluesky'],
    })
    expect(open[saturday]).toEqual([])
    expect(open[sunday].map((o: any) => o.time)).toEqual(['23:30'])
  } finally {
    await s2.stop()
    void up2.stop()
  }
})

describe('a long pause', () => {
  test('a post held by a pause over a weekend goes out on resume, not failed as missed', async () => {
    // Bluesky is slow: the first post takes a while, the second waits its turn behind it.
    const answers = Promise.withResolvers<void>()
    up.fail['com.atproto.repo.createRecord'] = {
      status: 200,
      body: {},
      lost: true,
      until: answers.promise,
      times: 1,
    }
    up.clear()
    const first = await c.ok('posts.save', { channels: ['bluesky'], text: 'Ahead', action: 'now' })
    const held = await c.ok('posts.save', { channels: ['bluesky'], text: 'Behind', action: 'now' })
    await until(async () => up.find((x) => x.path.endsWith('createRecord')).length > 0)
    // Paused while the second one waits its turn: it is held, as scheduled.
    await c.ok('settings.setQueuePaused', { paused: true })
    answers.resolve()
    await waitForPost(c, first.id, 'published')
    await Bun.sleep(1000)
    expect((await c.ok('posts.get', { id: held.id })).status).toBe('scheduled')
    // The pause lasts 25 hours (a weekend): the pause, the post's time and its turn all move back.
    const back = 25 * 3600_000
    const db = serverDb(s)
    const { value } = db.query("SELECT value FROM settings WHERE key = 'queuePausedAt'").get() as {
      value: string
    }
    db.run("UPDATE settings SET value = ? WHERE key = 'queuePausedAt'", [
      JSON.stringify(Number(JSON.parse(value)) - back),
    ])
    db.run("UPDATE jobs SET run_at = run_at - ? WHERE dedupe_key = 'post:' || ?", [back, held.id])
    db.run('UPDATE posts SET scheduled_at = scheduled_at - ? WHERE id = ?', [back, held.id])
    db.close()
    // Resumed: it came due while paused, so it goes out now, as any other held post does.
    await c.ok('settings.setQueuePaused', { paused: false })
    const p = await until(async () => {
      const r = await c.ok('posts.get', { id: held.id })
      return r.status !== 'scheduled' && r.status !== 'publishing' && r
    })
    expect([p.status, p.failReason]).toEqual(['published', null])
  })

  test('a post due a minute before a weekend pause, not started yet, goes out on resume', async () => {
    await c.ok('settings.setQueuePaused', { paused: true })
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Just before the pause',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 3600_000),
    })
    // The pause began 25 hours ago, a minute after the post's time.
    const pausedAt = Date.now() - 25 * 3600_000
    const db = serverDb(s)
    db.run("UPDATE settings SET value = ? WHERE key = 'queuePausedAt'", [JSON.stringify(pausedAt)])
    db.run("UPDATE jobs SET run_at = ? WHERE dedupe_key = 'post:' || ?", [pausedAt - 60_000, p.id])
    db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [pausedAt - 60_000, p.id])
    db.close()
    await c.ok('settings.setQueuePaused', { paused: false })
    const r = await until(async () => {
      const x = await c.ok('posts.get', { id: p.id })
      return x.status !== 'scheduled' && x.status !== 'publishing' && x
    })
    expect([r.status, r.failReason]).toEqual(['published', null])
  })
})

describe('stopping the server while posts catch up', () => {
  test('posts on one channel still go out in their order after a docker stop', async () => {
    const up = startUpstream()
    const env = { WINGPOST_UPSTREAM_TIMEOUT_MS: '60000' }
    let s = await startServer({ upstream: up.url, env })
    try {
      let c = await signIn(s, 'full', 'Laptop')
      await connectAll(c)
      await connectMastodon(c)
      // Each of these sends is slow (it goes through, the answer takes a few seconds).
      const slow = (ms: number) => ({
        status: 0,
        body: null,
        method: 'POST',
        lost: true,
        hangMs: ms,
        times: 1,
      })
      up.fail['com.atproto.repo.createRecord'] = slow(4000)
      up.fail['api.x.com/2/tweets'] = slow(5000)
      up.fail['graph.facebook.com/v25.0/555/feed'] = slow(5000)
      up.fail['social.example/api/v1/statuses'] = slow(5000)
      up.clear()
      const records = () =>
        up
          .find((x) => x.path.endsWith('createRecord'))
          .map((x) => x.body?.record?.text as string)
          .filter((t) => t?.startsWith('In order'))
      const now = (channels: string[], text: string) =>
        c.ok('posts.save', { channels, text, action: 'now' })
      // The first Bluesky post is going out, the second waits its turn behind it.
      const b1 = await now(['bluesky'], 'In order 1')
      await until(async () => records().length === 1)
      const b2 = await now(['bluesky'], 'In order 2')
      await until(async () => jobStatus(s, b2.id) === 'running')
      // Three slow posts elsewhere take the other places, so the third Bluesky post waits to start.
      for (const ch of ['x', 'facebook', 'mastodon']) await now([ch], `Busy ${ch}`)
      await until(
        async () =>
          up.find(
            (x) =>
              x.method === 'POST' &&
              (x.path === '/2/tweets' || x.path.endsWith('/feed') || x.path.endsWith('/statuses')),
          ).length === 3,
      )
      const b3 = await now(['bluesky'], 'In order 3')
      await Bun.sleep(600)
      expect(jobStatus(s, b3.id)).toBe('pending')
      // docker stop: what is going out finishes, nothing new starts.
      await s.stop()
      expect(records()).toEqual(['In order 1'])
      s = await startServer({ upstream: up.url, dataDir: s.dataDir, env })
      c = await signIn(s, 'full', 'Laptop')
      for (const p of [b1, b2, b3]) await waitForPost(c, p.id, 'published')
      // Written first, sent first: the third never jumps ahead of the second.
      expect(records()).toEqual(['In order 1', 'In order 2', 'In order 3'])
    } finally {
      await s.stop()
      void up.stop()
    }
  })
})

describe('starting again on an older data folder', () => {
  test('resuming after a restore does not say a post days late goes out now, when it waits for you', async () => {
    const up = startUpstream()
    let s = await startServer({ upstream: up.url })
    try {
      let c = await signIn(s, 'full', 'Laptop')
      await connectAll(c)
      const p = await c.ok('posts.save', {
        channels: ['bluesky'],
        text: 'Weekend sale',
        action: 'schedule',
        scheduledAt: new Date(Date.now() + 3600_000),
      })
      await s.stop()
      // In the backup, the post was due 3 days ago.
      const db = serverDb(s)
      const t = Date.now() - 3 * 86400_000
      db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [t, p.id])
      db.run(`UPDATE jobs SET run_at = ? WHERE kind = 'post.publish' AND status = 'pending'`, [t])
      db.close()
      const file = join(tmp('wp-hunt-late'), 'old.tar')
      expect((await runCli(s.dataDir, 'backup', file)).code).toBe(0)
      expect((await runCli(s.dataDir, 'restore', file, '--yes')).code).toBe(0)
      s = await startServer({ upstream: up.url, dataDir: s.dataDir })
      c = await signIn(s, 'full', 'Laptop')
      expect((await c.ok('state')).queuePaused).toBe(true)
      // The app says "Queue resumed: N posts that came due go out now".
      const resumed = await c.ok('settings.setQueuePaused', { paused: false })
      const got = await until(async () => {
        const r = await c.ok('posts.get', { id: p.id })
        return (r.status === 'failed' || r.status === 'published') && r
      })
      expect(got.failReason).toStartWith('Missed its time')
      // It did not go out, so it is not counted as going out now.
      expect(resumed).toEqual({ paused: false, moved: 0, due: 0 })
    } finally {
      await s.stop()
      void up.stop()
    }
  })
})

describe('a post with a link to a page that is not up yet', () => {
  test('waits up to ten minutes for the page, so its card is not empty', async () => {
    const up = startUpstream()
    const s = await startServer({ upstream: up.url })
    const db = serverDb(s)
    try {
      const c = await signIn(s, 'full', 'Laptop')
      await connectAll(c)
      await c.ok('push.saveHook', { url: 'https://ntfy.push.example/pages' })
      up.clear()
      const link = 'https://files.example/article'
      up.fail['files.example/article'] = { status: 404, body: {}, times: 1000 }
      /** A post planned for `minutes` ago. */
      const due = async (text: string, minutes = 0) => {
        const p = await c.ok('posts.save', {
          channels: ['bluesky'],
          text,
          action: 'schedule',
          scheduledAt: new Date(Date.now() + 3600_000),
        })
        const at = Date.now() - minutes * 60_000
        db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [at, p.id])
        db.run("UPDATE jobs SET run_at = ? WHERE dedupe_key = 'post:' || ?", [at, p.id])
        return p.id as string
      }
      const cards = () =>
        up.find((x) => x.path.endsWith('createRecord')).map((x) => x.body.record.embed?.external)

      const id = await due(`Out now: ${link}`)
      const waiting = await until(async () => {
        const p = await c.ok('posts.get', { id })
        return p.status === 'scheduled' && p.failReason && p
      })
      expect(waiting.failReason).toMatch(
        /^Waiting for https:\/\/files\.example\/article, which is not there yet\. The post goes out at (\w+ \d+, )?\d+:\d\d [AP]M at the latest\.$/,
      )
      expect(cards()).toEqual([])
      const lookNow = () =>
        until(async () => {
          const sql = `UPDATE jobs SET run_at = ? WHERE status = 'pending' AND dedupe_key = 'post:' || ?`
          return db.run(sql, [Date.now(), id]).changes
        })
      // Still not there at the next look, past midnight, when the same moment is said another way.
      // Your phone hears of it once.
      db.run(
        `UPDATE posts SET fail_reason = replace(fail_reason, 'goes out at', 'goes out Dec 1 at')`,
      )
      await lookNow()
      await until(async () => {
        const p = await c.ok('posts.get', { id })
        return p.status === 'scheduled' && +p.lastTryAt > +waiting.lastTryAt
      })
      const told = up
        .find((x) => x.host === 'ntfy.push.example')
        .map((x) => new TextDecoder().decode(x.body))
      expect(told).toEqual([expect.stringContaining('A post waits for its link')])
      // The article comes out.
      delete up.fail['files.example/article']
      await lookNow()
      expect((await waitForPost(c, id, 'published')).failReason).toBeNull()
      expect(cards()).toEqual([expect.objectContaining({ uri: link, title: expect.any(String) })])

      // It never comes: the post goes out all the same. So does one sent by hand, at once.
      up.fail['files.example/article'] = { status: 404, body: {}, times: 1000 }
      await waitForPost(c, await due(`Too late: ${link}`, 10), 'published')
      const now = await c.ok('posts.save', { channels: ['bluesky'], text: link, action: 'now' })
      await waitForPost(c, now.id, 'published')
      expect(cards()).toHaveLength(3)
    } finally {
      db.close()
      await s.stop()
      void up.stop()
    }
  })
})
