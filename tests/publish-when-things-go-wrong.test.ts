// Posts when something goes wrong: lost answers, rate limits, outages, crashes and restarts.
import { Database } from 'bun:sqlite'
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
  mp4,
  nextClockChange,
  photo,
  runCli,
  type Server,
  serverDb,
  signIn,
  signInOn,
  startServer,
  tmp,
  until,
  upload as addFile,
  uploadMp4,
  uploadPng,
  waitForPost,
  WEBP,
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
    for (const id of ids) await waitForPost(c2, id, 'published', 10_000)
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
    }, 15_000)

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
    // Retry is the person saying "it is not there, send it".
    await c.ok('posts.retry', { id: p.id })
    await final(p.id, 'published')
    expect(tweets('Lost answer')).toHaveLength(2)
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
    }, 15_000)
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

  test('a Mastodon post whose answer was lost goes out once, even after Retry', async () => {
    up.clear()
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
    // Edited after "Not sure": the edit is sent, as on X.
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
    }, 15_000)
    // Part 2 is known on Bluesky by a short code made from its words. These new words once got the
    // same code as the old ones (1 in 1024 do), so Bluesky seemed to have them, and they never went out.
    const code = (text: string) =>
      parseInt(sha(`${b.id}.bluesky-1-${sha(text).slice(0, 12)}`).slice(0, 8), 16) % 1024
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
      const failed = await waitForPost(c3, p.id, 'failed', 15_000)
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
        for (const id of ids.slice(1)) await waitForPost(c2, id, 'published', 15_000)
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
    const db = new Database(join(dataDir, 'wingpost.sqlite'))
    // Its time was three days ago; it was then waiting to try again until two days ago.
    const t = Math.floor((Date.now() - 3 * 86400_000) / 60_000) * 60_000
    db.run(`UPDATE jobs SET run_at = ? WHERE kind = 'post.publish'`, [t + 86400_000 + 5 * 3600_000])
    db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [t, p.id])
    db.close()
    const b = await startServer({ upstream: up2.url, dataDir, env })
    try {
      const c3 = await signIn(b, 'full', 'Laptop')
      const failed = await waitForPost(c3, p.id, 'failed', 15_000)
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
      await waitForPost(c3, p.id, 'published', 15_000)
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
    const db = new Database(join(a.dataDir, 'wingpost.sqlite'))
    const t = Date.now() - 2 * 86400_000
    db.run(`UPDATE jobs SET run_at = ? WHERE kind = 'post.publish' AND status = 'pending'`, [t])
    db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [t, p.id])
    db.close()
    const b = await startServer({ upstream: up2.url, dataDir: a.dataDir, env })
    try {
      const c3 = await signIn(b, 'full', 'Laptop')
      const missed = await waitForPost(c3, p.id, 'failed', 15_000)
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
    // changes Bluesky's version.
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
    // The lookup failed: once this try ends (X too), the post waits for its next one.
    await until(async () => (await c.ok('posts.get', { id: q.id })).status !== 'publishing')
    await c.ok('posts.save', {
      id: q.id,
      channels: ['bluesky'],
      text: 'Old text',
      overrides: { bluesky: 'New Bluesky text' },
      action: 'now',
    })
    delete up.fail['com.atproto.repo.getRecord']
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
      const end = await waitForPost(c2, p.id, 'failed', 15_000)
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
      await waitForPost(c2, p.id, 'published', 20_000)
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
        const db = new Database(join(s1.dataDir, 'wingpost.sqlite'))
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
      await waitForPost(c1, recent.id, 'published', 20_000)
      const missed = await waitForPost(c1, old.id, 'failed', 20_000)
      expect(missed.failReason).toMatch(
        /^Missed its time \(.+\) while Wingpost was off\. Use Retry/,
      )
      expect(up2.find((x) => x.body?.record?.text === 'Sale ends today')).toHaveLength(0)
      await c1.ok('posts.retry', { id: old.id })
      await waitForPost(c1, old.id, 'published', 20_000)
      // A paused queue holds posts on purpose: resumed, they go out however late.
      await c1.ok('settings.setQueuePaused', { paused: true })
      await offFor({ [held.id]: 2 * 86400_000 }, 3 * 86400_000)
      await c1.ok('settings.setQueuePaused', { paused: false })
      await waitForPost(c1, held.id, 'published', 20_000)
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
      const db = new Database(join(s1.dataDir, 'wingpost.sqlite'))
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
      const { failReason } = await waitForPost(c1, missed.id, 'failed', 20_000)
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
      const db = new Database(join(s1.dataDir, 'wingpost.sqlite'))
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
      for (const id of ids) await waitForPost(c1, id, 'published', 20_000)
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
  test('a post waits and tries again, saying why, even where a lost answer could not be checked', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2, 'full', 'Laptop')
      await connectTelegram(c2)
      await up2.stop()
      const p = await c2.ok('posts.save', { channels: ['telegram'], text: 'Hello', action: 'now' })
      const t = await until(async () => {
        const got = (await c2.ok('posts.get', { id: p.id })).targets[0]
        return got.error && got
      })
      // Nothing left the server, so it is safe to send again (Telegram cannot be asked what it got).
      expect(t.status).toBe('pending')
      expect(t.error).toBe('Could not reach api.telegram.org')
    } finally {
      await s2.stop()
    }
  })

  test('a post due while a platform cannot be reached waits, and says when it is tried again', async () => {
    const up2 = startUpstream()
    const a = await startServer({ upstream: up2.url })
    await connectTelegram(await signIn(a, 'full', 'Laptop'))
    await a.stop()
    await up2.stop()
    const b = await startServer({
      upstream: up2.url,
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
      expect(got.status).toBe('scheduled')
      expect(got.failReason).toMatch(
        /^Telegram: Could not reach api\.telegram\.org\. Trying again at (\w+ \d+, )?\d/,
      )
    } finally {
      await b.stop()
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
      expect((await waitForPost(c2, p.id, 'published', 20_000)).attempts).toBe(8)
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
    }, 15_000)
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

describe('a failed Instagram, Threads or LinkedIn post says what failed', () => {
  let s2: Server
  let c2: Awaited<ReturnType<typeof signIn>>
  beforeAll(async () => {
    s2 = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    c2 = await signIn(s2, 'full', 'Laptop')
    await connectInstagram(c2)
    await connectThreads(c2)
    await connectLinkedIn(c2)
    await c2.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  })
  afterAll(() => s2.stop())
  const failed = (id: string) =>
    until(async () => {
      const x = await c2.ok('posts.get', { id })
      return x.status === 'failed' && x
    }, 20_000)
  // Each test sets one failure on the mock and takes it off after.
  const failing = async (key: string, f: (typeof up.fail)[string], run: () => Promise<void>) => {
    up.fail[key] = f
    try {
      await run()
    } finally {
      delete up.fail[key]
    }
  }

  test('a video Threads could not download says so in words, and is tried again', async () => {
    const v = await uploadMp4(c2)
    await failing(
      'graph.threads.net/v1.0/tc',
      {
        status: 200,
        body: { id: 'x', status: 'ERROR', error_message: 'FAILED_DOWNLOADING_VIDEO' },
        method: 'GET',
        times: 1,
      },
      async () => {
        const p = await c2.ok('posts.save', {
          channels: ['threads'],
          text: 'Clip',
          media: [{ id: v.id }],
          action: 'now',
        })
        const t = await until(async () => {
          const x = await c2.ok('posts.get', { id: p.id })
          return x.targets[0].error && x
        }, 20_000)
        expect(t.targets[0].error).toContain(
          'Threads could not use clip.mp4: it could not download the file from this server.',
        )
        // The next try finds the video.
        await waitForPost(c2, p.id, 'published', 15_000)
      },
    )
  })

  test('a photo Threads can never download fails without saying it is tried again', async () => {
    const a = await uploadPng(c2, 'beach.png')
    await failing(
      'graph.threads.net/v1.0/tc',
      {
        status: 200,
        body: { id: 'x', status: 'ERROR', error_message: 'FAILED_DOWNLOADING_IMAGE' },
        method: 'GET',
        times: 100,
      },
      async () => {
        const p = await c2.ok('posts.save', {
          channels: ['threads'],
          text: 'Beach',
          media: [{ id: a.id }],
          action: 'now',
        })
        const done = await until(async () => {
          const x = await c2.ok('posts.get', { id: p.id })
          return x.status === 'failed' && x
        }, 40_000)
        expect(done.targets[0].error).toBe(
          "Threads could not use beach.png: it could not download the file from this server. Check that its address is open to the internet, with no sign-in page or bot check (Cloudflare's Bot Fight Mode) in the way.",
        )
      },
    )
  })

  test('a link preview picture in WebP goes to LinkedIn as a JPEG, a type it takes', async () => {
    up.state.heroPicture = WEBP
    try {
      up.clear()
      const p = await c2.ok('posts.save', {
        channels: ['linkedin'],
        text: 'Look: https://files.example/hero',
        action: 'now',
      })
      await waitForPost(c2, p.id, 'published')
      const put = up.find((x) => x.method === 'PUT' && x.path.startsWith('/dms-uploads/'))
      expect(put).toHaveLength(1)
      // A JPEG starts FF D8.
      expect([...(put[0].body as Uint8Array).subarray(0, 2)]).toEqual([0xff, 0xd8])
    } finally {
      up.state.heroPicture = null
    }
  })

  test('a post with the same words as one on LinkedIn already says so, with its link', async () => {
    await failing(
      'api.linkedin.com/rest/posts',
      {
        status: 422,
        method: 'POST',
        body: {
          message: 'Content is a duplicate of urn:li:share:7200000000000000000',
          status: 422,
        },
        times: 1,
      },
      async () => {
        const p = await c2.ok('posts.save', {
          channels: ['linkedin'],
          text: 'Twice',
          action: 'now',
        })
        expect((await waitForPost(c2, p.id, 'failed')).targets[0].error).toBe(
          'LinkedIn already has a post with these words: https://www.linkedin.com/feed/update/urn:li:share:7200000000000000000/ To post them again, change them a little.',
        )
        await c2.ok('posts.remove', { id: p.id })
      },
    )
  })

  test('LinkedIn’s daily limit waits for its reset at midnight UTC, and says when', async () => {
    await failing(
      'api.linkedin.com/rest/posts',
      {
        status: 429,
        method: 'POST',
        body: {
          message: 'Resource level throttle 1 DAY limit for calls to this resource is reached.',
          status: 429,
        },
        times: 1,
      },
      async () => {
        up.clear()
        const p = await c2.ok('posts.save', {
          channels: ['linkedin'],
          text: 'Daily limit',
          action: 'now',
        })
        const held = await until(async () => {
          const x = await c2.ok('posts.get', { id: p.id })
          return x.failReason && x
        })
        expect(held.status).not.toBe('failed')
        // A wait of ten minutes or more says when the next try is: not in the last minutes before
        // midnight UTC, when the limit resets.
        if (86400_000 - (Date.now() % 86400_000) > 11 * 60_000)
          expect(held.failReason).toContain('Trying again at')
        expect(up.find((x) => x.path === '/rest/posts' && x.method === 'POST')).toHaveLength(1)
        await c2.ok('posts.remove', { id: p.id })
      },
    )
  })

  test('a Wingpost too old for LinkedIn asks for an update, and does not keep trying', async () => {
    await failing(
      'api.linkedin.com/rest/posts',
      {
        status: 426,
        method: 'POST',
        body: {
          status: 426,
          code: 'NONEXISTENT_VERSION',
          message: 'Requested version 20250101 is not active',
        },
      },
      async () => {
        up.clear()
        const p = await c2.ok('posts.save', {
          channels: ['linkedin'],
          text: 'Old version',
          action: 'now',
        })
        expect((await waitForPost(c2, p.id, 'failed')).failReason).toContain('Update Wingpost')
        expect(up.find((x) => x.path === '/rest/posts' && x.method === 'POST')).toHaveLength(1)
      },
    )
  })

  test('a video LinkedIn could not process gives LinkedIn’s reason', async () => {
    const v = await uploadMp4(c2)
    await failing(
      'api.linkedin.com/rest/videos/',
      {
        status: 200,
        body: {
          status: 'PROCESSING_FAILED',
          processingFailureReason: 'Video aspect ratio is not supported',
        },
        method: 'GET',
        times: 1,
      },
      async () => {
        const p = await c2.ok('posts.save', {
          channels: ['linkedin'],
          text: 'Clip',
          media: [{ id: v.id }],
          action: 'now',
        })
        expect((await failed(p.id)).targets[0].error).toContain(
          'LinkedIn could not process clip.mp4: Video aspect ratio is not supported',
        )
      },
    )
  })

  test('a thread refused partway counts its parts without the first comment', async () => {
    // Part 1's container and publish go through; part 2's container is refused.
    await failing(
      'graph.threads.net/v1.0/77/threads',
      {
        status: 400,
        method: 'POST',
        body: { error: { message: 'Bad part', code: 100 } },
        after: 2,
        times: 1,
      },
      async () => {
        const p = await c2.ok('posts.save', {
          channels: ['threads'],
          text: 'One',
          thread: ['Two', 'Three'],
          firstComment: 'Links below',
          action: 'now',
        })
        expect((await failed(p.id)).targets[0].error).toStartWith(
          'Part 2 of 3 failed (part 1 is out)',
        )
      },
    )
  })

  test('a first comment whose answer was lost is called the first comment', async () => {
    const a = await addFile(c2, photo(40, 40), 'a.png', 'A')
    await failing(
      'graph.instagram.com/v26.0/ig',
      { status: 0, method: 'POST', body: null, lost: true, hangMs: 3000, times: 1 },
      async () => {
        const p = await c2.ok('posts.save', {
          channels: ['instagram'],
          text: 'Photo',
          firstComment: '#tags',
          media: [{ id: a.id }],
          action: 'now',
        })
        expect((await failed(p.id)).targets[0].error).toContain(
          'Not sure Instagram got the first comment',
        )
      },
    )
    await failing(
      'api.linkedin.com/v2/socialActions',
      { status: 0, method: 'POST', body: null, lost: true, hangMs: 3000, after: 2, times: 1 },
      async () => {
        const p = await c2.ok('posts.save', {
          channels: ['linkedin'],
          text: 'One',
          thread: ['Two', 'Three'],
          firstComment: 'Comment',
          action: 'now',
        })
        expect((await failed(p.id)).targets[0].error).toContain(
          'Not sure LinkedIn got the first comment',
        )
      },
    )
  })

  test('a carousel file Instagram cannot use is named', async () => {
    const a = await addFile(c2, photo(40, 40), 'beach.png', 'A')
    const b = await addFile(c2, photo(40, 40), 'sunset.png', 'B')
    await failing(
      'graph.instagram.com/v26.0/ic',
      {
        status: 200,
        method: 'GET',
        body: {
          status_code: 'ERROR',
          status: 'Error: Media upload has failed with error code 2207026',
        },
        times: 1,
      },
      async () => {
        const p = await c2.ok('posts.save', {
          channels: ['instagram'],
          text: 'Two photos',
          media: [{ id: a.id }, { id: b.id }],
          action: 'now',
        })
        expect((await failed(p.id)).targets[0].error).toMatch(
          /^Instagram could not use (beach|sunset)\.png: /,
        )
      },
    )
  })

  test('a carousel photo Instagram refuses as it is added is named', async () => {
    const a = await addFile(c2, photo(40, 40), 'beach.png')
    const b = await addFile(c2, photo(40, 40), 'sunset.png')
    await failing(
      'graph.instagram.com/v26.0/88/media',
      {
        status: 400,
        method: 'POST',
        after: 1,
        times: 1,
        body: {
          error: {
            message: 'Only photo or video can be accepted as media type.',
            code: 9004,
            error_subcode: 2207052,
          },
        },
      },
      async () => {
        const p = await c2.ok('posts.save', {
          channels: ['instagram'],
          text: 'Two photos',
          media: [{ id: a.id }, { id: b.id }],
          action: 'now',
        })
        expect((await failed(p.id)).targets[0].error).toMatch(
          /^Instagram upload of (beach|sunset)\.png failed: it could not download the file from this server/,
        )
      },
    )
  })

  test('a video Instagram cannot process says why in words', async () => {
    const v = await uploadMp4(c2)
    await failing(
      'graph.instagram.com/v26.0/ic',
      {
        status: 200,
        method: 'GET',
        times: 1,
        body: {
          status_code: 'ERROR',
          status: 'Error: Media upload has failed with error code 2207026',
        },
      },
      async () => {
        const p = await c2.ok('posts.save', {
          channels: ['instagram'],
          text: 'Clip',
          media: [{ id: v.id }],
          action: 'now',
        })
        expect((await failed(p.id)).targets[0].error).toBe(
          'Instagram could not use clip.mp4: its format is not one Instagram takes. Save it again as MP4 (H.264).',
        )
      },
    )
  })

  test.each([
    { message: 'Please retry your request later.', code: -2, error_subcode: 2207001 },
    { message: 'An unknown error has occurred.', code: 1 },
    { message: 'An unexpected error has occurred.', code: 2 },
  ])(
    'a publish Instagram fails with "$message" may be out, so it says to check first',
    async (error) => {
      const img = await addFile(c2, photo(40, 40), 'sq.png')
      await failing(
        'graph.instagram.com/v26.0/88/media_publish',
        {
          status: 400,
          method: 'POST',
          times: 1,
          body: { error },
        },
        async () => {
          const p = await c2.ok('posts.save', {
            channels: ['instagram'],
            text: 'Maybe out',
            media: [{ id: img.id }],
            action: 'now',
          })
          const err = (await failed(p.id)).targets[0].error
          expect(err).toContain('Not sure Instagram got the post')
          expect(err).toContain('Check your Instagram account')
        },
      )
    },
  )

  test('an Instagram post deleted before its first comment goes out says so', async () => {
    const img = await addFile(c2, photo(40, 40), 'sq.png')
    await failing(
      'graph.instagram.com/v26.0/ig',
      {
        status: 400,
        method: 'POST',
        body: {
          error: {
            message: "Unsupported post request. Object with ID '17900000000' does not exist.",
            type: 'GraphMethodException',
            code: 100,
            error_subcode: 33,
          },
        },
      },
      async () => {
        const p = await c2.ok('posts.save', {
          channels: ['instagram'],
          text: 'Photo',
          firstComment: '#tags',
          media: [{ id: img.id }],
          action: 'now',
        })
        expect((await failed(p.id)).targets[0].error).toBe(
          'The post was deleted on Instagram, so its first comment has nothing to go under. Take Instagram off this post, or delete the post.',
        )
      },
    )
  })
})

describe('a platform that answers oddly', () => {
  let up5: ReturnType<typeof startUpstream>
  let s5: Server
  let c5: Client
  // An answer swapped in after the platform did the work: the post may be out all the same.
  // `skip` lets that many go through first (part 1 of a thread).
  const after: Record<string, { status: number; body: any; times: number; skip?: number }> = {}
  let proxy: ReturnType<typeof Bun.serve>
  beforeAll(async () => {
    up5 = startUpstream()
    up5.state.behind = true // a post whose answer was lost stays unknown
    proxy = Bun.serve({
      port: 0,
      async fetch(req) {
        const u = new URL(req.url)
        const res = await fetch(new URL(u.pathname + u.search, up5.url), {
          method: req.method,
          headers: req.headers,
          body: ['GET', 'HEAD'].includes(req.method) ? undefined : await req.arrayBuffer(),
          redirect: 'manual',
        })
        const k = Object.keys(after).find(
          (p) => req.method === 'POST' && u.pathname.includes(p) && after[p].times > 0,
        )
        if (!k || (after[k].skip && after[k].skip--))
          return new Response(res.body, { status: res.status, headers: res.headers })
        after[k].times--
        await res.arrayBuffer()
        return Response.json(after[k].body, { status: after[k].status })
      },
    })
    s5 = await startServer({
      upstream: `http://127.0.0.1:${proxy.port}`,
      env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '2000' },
    })
    c5 = await signIn(s5, 'full', 'Laptop')
    await connectAll(c5)
    await connectDiscord(c5)
    await connectMastodon(c5)
    await connectInstagram(c5)
    await connectThreads(c5)
    await connectLinkedIn(c5)
  })
  afterAll(async () => {
    await s5.stop()
    void up5.stop()
    void proxy.stop(true)
  })
  const settled = (id: string) =>
    until(async () => {
      const p = await c5.ok('posts.get', { id })
      return (p.status === 'published' || p.status === 'failed') && p
    }, 30_000)

  for (const [ch, key, creates] of [
    ['discord', 'discord.com/api/webhooks/111/dc-secret', '/api/webhooks/111/dc-secret'],
    ['mastodon', 'social.example/api/v1/statuses', '/api/v1/statuses'],
    ['x', 'api.x.com/2/tweets', '/2/tweets'],
    ['facebook', 'graph.facebook.com/v25.0/555/feed', '/555/feed'],
  ] as const)
    test(`an empty answer from ${ch} to a new post says it may be out, and sends nothing again`, async () => {
      up5.fail[key] = { status: 200, body: '', method: 'POST', times: 1 }
      up5.clear()
      try {
        const p = await c5.ok('posts.save', { channels: [ch], text: `Empty ${ch}`, action: 'now' })
        const t = (await settled(p.id)).targets[0]
        expect(t.status).toBe('failed')
        expect(t.error).toContain('Not sure')
        expect(t.error).not.toMatch(/undefined|null|evaluating/)
        expect(t.remoteUrl).toBeNull()
        expect(up5.find((x) => x.method === 'POST' && x.path.endsWith(creates))).toHaveLength(1)
      } finally {
        delete up5.fail[key]
      }
    })

  test('a Facebook answer cut short is not taken as a failure to send again', async () => {
    const key = 'graph.facebook.com/v25.0/555/feed'
    up5.fail[key] = { status: 200, body: '{"id":"555_', method: 'POST', times: 1 }
    up5.clear()
    try {
      const p = await c5.ok('posts.save', { channels: ['facebook'], text: 'Cut', action: 'now' })
      expect((await settled(p.id)).targets[0].error).toBe(
        'Facebook: the answer could not be read. Not sure Facebook got the post. Check your Facebook account, then use Retry to send it.',
      )
      expect(up5.find((x) => x.method === 'POST' && x.path.endsWith('/555/feed'))).toHaveLength(1)
    } finally {
      delete up5.fail[key]
    }
  })

  test('an answer that makes no sense (the platform changed, say) is told in plain words, not in code', async () => {
    const plain = 'The answer could not be read. If this goes on, look for a newer Wingpost.'
    const photo = await uploadPng(c5)
    const odd = (body: unknown) => ({ status: 200, body, times: 99 })
    up5.fail['/media/upload/initialize'] = odd({})
    up5.fail['/mentions'] = odd({ data: [null] })
    up5.fail['discord.com/api/webhooks/111/dc-secret'] = odd(null)
    try {
      const p = await c5.ok('posts.save', {
        channels: ['x'],
        text: 'Odd',
        media: [{ id: photo.id }],
        action: 'now',
      })
      expect((await settled(p.id)).targets[0].error).toBe(plain)
      expect((await c5.ok('inbox.sync')).failed).toContain('X')
      const x = (await c5.ok<any[]>('channels.list')).find((ch) => ch.id === 'x')
      expect(x.inboxError).toBe(plain)
      expect((await c5.ok('channels.test', { id: 'discord' })).error).toBe(plain)
    } finally {
      for (const k of Object.keys(up5.fail)) delete up5.fail[k]
    }
  })

  test('Bluesky answering a new post with nothing is settled by looking the post up: one post', async () => {
    const key = 'com.atproto.repo.createRecord'
    up5.fail[key] = { status: 200, body: '', method: 'POST', times: 1 }
    up5.clear()
    try {
      const p = await c5.ok('posts.save', { channels: ['bluesky'], text: 'Empty', action: 'now' })
      const t = (await settled(p.id)).targets[0]
      expect(t.status).toBe('published')
      expect(t.remoteId).toStartWith('at://')
    } finally {
      delete up5.fail[key]
    }
  })

  test('a Discord limit page from Cloudflare is waited out, not sent again at once', async () => {
    const key = 'discord.com/api/webhooks/111/dc-secret'
    up5.fail[key] = {
      status: 429,
      body: '<html><head><title>Error 1015</title></head><body>You are being rate limited</body></html>',
      headers: { 'retry-after': '30' },
      method: 'POST',
      times: 50,
    }
    up5.clear()
    try {
      const p = await c5.ok('posts.save', { channels: ['discord'], text: 'Limit', action: 'now' })
      await until(async () => (await c5.ok('posts.get', { id: p.id })).targets[0].error)
      await Bun.sleep(500)
      expect(up5.find((x) => x.host === 'discord.com' && x.method === 'POST')).toHaveLength(1)
      expect((await c5.ok('posts.get', { id: p.id })).targets[0].error).toContain('Error 1015')
      await c5.ok('posts.remove', { id: p.id })
    } finally {
      delete up5.fail[key]
    }
  })

  const blocked = { message: 'We restrict certain activity.', code: 4, error_subcode: 2207051 }
  const over = { message: 'Application request limit reached', code: 4 }
  const odd = { message: 'An unexpected error has occurred.', code: 2 }
  test.each([
    ['Instagram', 'blocked', 403, blocked],
    ['Instagram', 'over its limit', 400, over],
    ['Instagram', 'an unexpected error', 500, odd],
    ['Threads', 'over its limit', 400, over],
    ['Threads', 'an unexpected error', 500, odd],
  ])(
    'a post that went out though %s said %s shows as published, and goes out once',
    async (name, _, status, error) => {
      const posts = name === 'Threads' ? up5.state.thPosts : up5.state.igPosts
      posts.length = 0
      up5.state.behind = false
      after['_publish'] = { status, body: { error }, times: 1 }
      await c5.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
      try {
        const m = await uploadPng(c5, 'out.png')
        const p = await c5.ok('posts.save', {
          channels: [name.toLowerCase()],
          text: 'Out all the same',
          media: [{ id: m.id }],
          action: 'now',
        })
        const t = (await settled(p.id)).targets[0]
        expect(t.error).toBeNull()
        expect(posts).toHaveLength(1)
        expect(t.remoteUrl).toContain(posts[0].id)
      } finally {
        up5.state.behind = true
        delete after['_publish']
        await c5.ok('settings.savePublicUrl', { url: s5.base })
      }
    },
  )

  test('a later part of a Threads thread that went out though Threads answered with an error is found too', async () => {
    up5.state.thPosts.length = 0
    up5.state.behind = false
    after['_publish'] = { status: 500, body: { error: odd }, times: 1, skip: 1 }
    const p = await c5.ok('posts.save', {
      channels: ['threads'],
      text: 'One',
      thread: ['Two', 'Three'],
      action: 'now',
    })
    const done = await settled(p.id)
    up5.state.behind = true
    expect(done.status).toBe('published')
    const [three, two, one] = up5.state.thPosts
    expect(up5.state.thPosts).toHaveLength(3)
    const under = (x: { container: string }) => up5.state.thContainers[x.container].reply_to_id
    expect([under(two), under(three)]).toEqual([one.id, two.id])
  })

  for (const [name, path, posts] of [
    ['Instagram', '/media_publish', 'igPosts'],
    ['Threads', '/threads_publish', 'thPosts'],
  ] as const)
    test(`a post Meta answered "unexpected error" for after it went out on ${name} is not sent twice`, async () => {
      // Meta does not say what became of it either: read once before publishing, then refused.
      const read = name === 'Threads' ? 'graph.threads.net/v1.0/tc' : 'graph.instagram.com/v26.0/ic'
      up5.fail[read] = { status: 500, method: 'GET', after: 1, times: 9, body: {} }
      ;(up5.state as any)[posts].length = 0
      after[path] = {
        status: 500,
        body: {
          error: {
            message: 'An unexpected error has occurred. Please retry your request later.',
            type: 'OAuthException',
            is_transient: true,
            code: 2,
          },
        },
        times: 1,
      }
      // Meta downloads the photo from this server's public address.
      await c5.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
      try {
        const m = await uploadPng(c5, 'once.png')
        const p = await c5.ok('posts.save', {
          channels: [name.toLowerCase()],
          text: `Once on ${name}`,
          media: [{ id: m.id }],
          action: 'now',
        })
        expect((await settled(p.id)).targets[0].error).toBe(
          `${name} post failed (500): An unexpected error has occurred. Please retry your request later. Not sure ${name} got the post. Check your ${name} account, then use Retry to send it.`,
        )
        expect((up5.state as any)[posts]).toHaveLength(1)
      } finally {
        delete up5.fail[read]
        delete after[path]
        await c5.ok('settings.savePublicUrl', { url: s5.base })
      }
    })

  test.each([
    ['x', '/2/tweets', 'https://x.com/me_x/status/'],
    ['facebook', '/555/feed', 'https://www.facebook.com/555/posts/'],
  ])(
    'a post that went out though %s gave an error shows as published soon after, and goes out once',
    async (ch, path, url) => {
      up5.state.behind = false
      const sent = () =>
        up5
          .find((x) => x.method === 'POST' && /\/(tweets|feed|comments)$/.test(x.path))
          .map((x) => x.body.text ?? x.body.message)
      const error = { status: 500, body: { error: { message: 'Oops', code: 1 } }, times: 1 }
      try {
        up5.clear()
        after[path] = { ...error }
        const text = 'Tea & cake: see https://example.com/menu'
        const p = await c5.ok('posts.save', { channels: [ch], text, action: 'now' })
        const t = (await settled(p.id)).targets[0]
        expect(t.error).toBeNull()
        expect(t.remoteUrl).toStartWith(url)
        expect(sent()).toEqual([text])

        // With a photo, and next to a newer post by hand that starts the same, and a visitor's on the Page.
        up5.clear()
        const later = Date.now() + 5000
        const id = '1900000000000000019'
        up5.state.xPosts.unshift({ id, by: '42', text: 'Sale tomorrow', at: later })
        for (const [message, by] of [
          ['Sale', '9'],
          ['Sale tomorrow', '555'],
        ])
          up5.state.fbPosts.unshift({
            id: `555_${by}19`,
            message,
            created_time: new Date(later).toISOString(),
            from: { id: by },
          })
        after[path] = { ...error }
        const m = await uploadPng(c5, 'sale.png')
        const sale = await c5.ok('posts.save', {
          channels: [ch],
          text: 'Sale',
          media: [{ id: m.id }],
          action: 'now',
        })
        const s = (await settled(sale.id)).targets[0]
        expect(s.error).toBeNull()
        expect(s.remoteId).not.toEndWith('19')
        expect(sent()).toEqual(['Sale'])

        // A later part too; the rest goes on under it.
        up5.clear()
        after[ch === 'x' ? path : '/comments'] = { ...error, skip: ch === 'x' ? 1 : 0 }
        const thread = await c5.ok('posts.save', {
          channels: [ch],
          text: `${ch} one`,
          thread: [`${ch} two`, `${ch} three`],
          action: 'now',
        })
        expect((await settled(thread.id)).status).toBe('published')
        expect(sent()).toEqual([`${ch} one`, `${ch} two`, `${ch} three`])
      } finally {
        up5.state.behind = true
        delete after[path]
        delete after['/comments']
      }
    },
  )

  test.each([
    ['x', '/2/tweets'],
    ['facebook', '/555/feed'],
    ['threads', '/threads_publish'],
    ['instagram', '/media_publish'],
  ])(
    'a post %s was not sure of, listed there by the time of Retry, is not sent twice',
    async (ch, path) => {
      const sent = () => up5.find((x) => x.method === 'POST' && x.path.endsWith(path))
      const error = { status: 500, body: { error: { message: 'Oops', code: 1 } }, times: 1 }
      // Meta fetches the photo itself: by a public address.
      await c5.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
      try {
        up5.clear()
        after[path] = { ...error }
        const m = await uploadPng(c5, 'late.png')
        const p = await c5.ok('posts.save', {
          channels: [ch],
          text: `Listed late on ${ch}`,
          media: [{ id: m.id }],
          action: 'now',
        })
        expect((await settled(p.id)).failReason).toContain('Not sure')
        up5.state.behind = false
        await c5.ok('posts.retry', { id: p.id })
        const [t] = (await settled(p.id)).targets
        expect(t).toMatchObject({ status: 'published', error: null })
        expect(t.remoteUrl).toStartWith('https://')
        expect(sent()).toHaveLength(1)
      } finally {
        up5.state.behind = true
        delete after[path]
        await c5.ok('settings.savePublicUrl', { url: s5.base })
      }
    },
  )

  test('a permission taken away on Threads says to reconnect', async () => {
    const message = '(#10) Application does not have permission for this action'
    up5.fail['graph.threads.net/v1.0/77/threads'] = {
      status: 403,
      method: 'POST',
      body: { error: { message, type: 'THApiException', code: 10 } },
    }
    try {
      const p = await c5.ok('posts.save', { channels: ['threads'], text: 'Hi', action: 'now' })
      expect((await settled(p.id)).targets[0].error).toEndWith(`${message}. Reconnect Threads.`)
    } finally {
      delete up5.fail['graph.threads.net/v1.0/77/threads']
    }
  })

  test('a post that may be out, on an account signed out meanwhile, says so and asks to reconnect', async () => {
    after['/555/feed'] = { status: 500, body: { error: { message: 'Oops', code: 1 } }, times: 1 }
    const read = 'graph.facebook.com/v25.0/555/feed'
    up5.fail[read] = {
      status: 400,
      method: 'GET',
      times: 9,
      body: { error: { message: 'Session expired', type: 'OAuthException', code: 190 } },
    }
    try {
      const p = await c5.ok('posts.save', { channels: ['facebook'], text: 'Out?', action: 'now' })
      const { error } = (await settled(p.id)).targets[0]
      expect(error).toContain('Reconnect Facebook')
      expect(error).toContain('Not sure Facebook got the post')
      expect(up5.fail[read].times).toBe(8) // not asked again
      const list = await c5.ok<any[]>('channels.list')
      expect(list.find((x) => x.id === 'facebook').status).toBe('expired')
    } finally {
      delete up5.fail[read]
      delete after['/555/feed']
      await connectAll(c5)
    }
  })

  test('a Facebook post, a Facebook thread comment or an Instagram first comment Meta answered "unexpected error" for is not sent twice', async () => {
    const unexpected = () => ({
      status: 500,
      body: {
        error: {
          message: 'An unexpected error has occurred. Please retry your request later.',
          type: 'OAuthException',
          is_transient: true,
          code: 2,
        },
      },
      times: 1,
    })
    const posted = (end: string) =>
      up5.find((x) => x.method === 'POST' && x.path.endsWith(end)).map((x) => x.body.message)
    up5.clear()
    after['/555/feed'] = unexpected()
    const p = await c5.ok('posts.save', {
      channels: ['facebook'],
      text: 'Once on FB',
      action: 'now',
    })
    expect((await settled(p.id)).targets[0].error).toContain('Not sure Facebook got the post')
    expect(posted('/555/feed')).toEqual(['Once on FB'])

    up5.clear()
    // Nor one with a link, which goes out as words only when Facebook refuses the link.
    after['/555/feed'] = unexpected()
    const text = 'Our menu: https://example.com/menu'
    const l = await c5.ok('posts.save', { channels: ['facebook'], text, action: 'now' })
    expect((await settled(l.id)).targets[0].error).toContain('Not sure Facebook got the post')
    expect(posted('/555/feed')).toEqual([text])

    // Nor a video.
    after['/555/videos'] = unexpected()
    const clip = await uploadMp4(c5)
    const v = await c5.ok('posts.save', {
      channels: ['facebook'],
      text: 'Clip on FB',
      media: [{ id: clip.id }],
      action: 'now',
    })
    expect((await settled(v.id)).targets[0].error).toContain('Not sure Facebook got the post')
    expect(posted('/555/videos')).toHaveLength(1)

    up5.clear()
    after['/comments'] = unexpected()
    const t = await c5.ok('posts.save', {
      channels: ['facebook'],
      text: 'FB part one',
      thread: ['FB part two'],
      action: 'now',
    })
    expect((await settled(t.id)).targets[0].error).toContain('Not sure Facebook got part 2')
    expect(posted('/comments')).toEqual(['FB part two'])

    up5.clear()
    after['/comments'] = unexpected()
    await c5.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    try {
      const m = await uploadPng(c5, 'ig.png')
      const i = await c5.ok('posts.save', {
        channels: ['instagram'],
        text: 'IG once',
        firstComment: 'IG comment',
        media: [{ id: m.id }],
        action: 'now',
      })
      expect((await settled(i.id)).targets[0].error).toContain(
        'Not sure Instagram got the first comment',
      )
      expect(posted('/comments')).toEqual(['IG comment'])
    } finally {
      delete after['/comments']
      delete after['/555/feed']
      await c5.ok('settings.savePublicUrl', { url: s5.base })
    }
  })

  test('an X post, an X thread part or a LinkedIn post answered with a 500 is not sent twice', async () => {
    const error = () => ({ status: 500, body: { title: 'Internal Server Error' }, times: 1 })
    const made = (path: string) =>
      up5
        .find((x) => x.method === 'POST' && x.path === path)
        .map((x) => x.body.text ?? x.body.commentary)

    up5.clear()
    after['/2/tweets'] = error()
    const p = await c5.ok('posts.save', { channels: ['x'], text: 'X once', action: 'now' })
    expect((await settled(p.id)).targets[0].error).toContain('Not sure X got the post')
    expect(made('/2/tweets')).toEqual(['X once'])

    up5.clear()
    after['/2/tweets'] = { ...error(), skip: 1 }
    const t = await c5.ok('posts.save', {
      channels: ['x'],
      text: 'X part one',
      thread: ['X part two'],
      action: 'now',
    })
    expect((await settled(t.id)).targets[0].error).toContain('Not sure X got part 2')
    expect(made('/2/tweets')).toEqual(['X part one', 'X part two'])

    up5.clear()
    after['/rest/posts'] = error()
    const l = await c5.ok('posts.save', { channels: ['linkedin'], text: 'Li once', action: 'now' })
    expect((await settled(l.id)).targets[0].error).toContain('Not sure LinkedIn got the post')
    expect(made('/rest/posts')).toEqual(['Li once'])
  })

  test('an X video X says to check on in a day goes out once X is done, not a day later', async () => {
    const m = await uploadMp4(c5)
    const key = 'api.x.com/2/media/upload'
    up5.fail[key] = {
      status: 200,
      body: { data: { processing_info: { state: 'in_progress', check_after_secs: 86400 } } },
      method: 'GET',
      times: 1,
    }
    try {
      const p = await c5.ok('posts.save', {
        channels: ['x'],
        text: 'Video',
        media: [{ id: m.id }],
        action: 'now',
      })
      expect((await settled(p.id)).status).toBe('published')
    } finally {
      delete up5.fail[key]
    }
  })
})

describe('a long pause', () => {
  test('a post held by a pause over a weekend goes out on resume, not failed as missed', async () => {
    // Bluesky is slow: the first post takes a while, the second waits its turn behind it.
    up.fail['com.atproto.repo.createRecord'] = {
      status: 200,
      body: {},
      lost: true,
      hangMs: 900,
      times: 1,
    }
    up.clear()
    const first = await c.ok('posts.save', { channels: ['bluesky'], text: 'Ahead', action: 'now' })
    const held = await c.ok('posts.save', { channels: ['bluesky'], text: 'Behind', action: 'now' })
    await until(async () => up.find((x) => x.path.endsWith('createRecord')).length > 0)
    // Paused while the second one waits its turn: it is held, as scheduled.
    await c.ok('settings.setQueuePaused', { paused: true })
    await waitForPost(c, first.id, 'published', 5000)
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

describe('Threads when something goes wrong', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Awaited<ReturnType<typeof signIn>>
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    c = await signIn(s, 'full', 'Laptop')
    await connectThreads(c)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  test('a Threads post deleted before the rest of its thread goes out says so, and is not tried again', async () => {
    // Part 1's container and publish go through; part 2 answers to a post that is gone, in
    // Meta's words (the same answer the Facebook test uses).
    up.fail['graph.threads.net/v1.0/77/threads'] = {
      status: 400,
      method: 'POST',
      after: 2,
      times: 1,
      body: {
        error: {
          message: "Unsupported post request. Object with ID 'th9' does not exist.",
          type: 'GraphMethodException',
          code: 100,
          error_subcode: 33,
        },
      },
    }
    try {
      const p = await c.ok('posts.save', {
        channels: ['threads'],
        text: 'Main post',
        thread: ['Second part'],
        action: 'now',
      })
      const failed = await waitForPost(c, p.id, 'failed')
      expect(failed.attempts).toBe(1)
      expect(failed.targets[0].error).toContain('deleted on Threads')
      await c.ok('posts.remove', { id: p.id }).catch(() => {})
    } finally {
      delete up.fail['graph.threads.net/v1.0/77/threads']
    }
  })

  test('a video Threads says is too wide or too tall says so in words', async () => {
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    // Threads names this reason INVALID_ASPEC_RATIO (sic), as its troubleshooting page lists it.
    up.fail['graph.threads.net/v1.0/tc'] = {
      status: 200,
      body: { id: 'x', status: 'ERROR', error_message: 'INVALID_ASPEC_RATIO' },
      method: 'GET',
      times: 1,
    }
    try {
      const v = await uploadMp4(c)
      const p = await c.ok('posts.save', {
        channels: ['threads'],
        text: 'Clip',
        media: [{ id: v.id }],
        action: 'now',
      })
      const failed = await waitForPost(c, p.id, 'failed')
      expect(failed.targets[0].error).toBe(
        'Threads could not use clip.mp4: it is too wide or too tall.',
      )
    } finally {
      delete up.fail['graph.threads.net/v1.0/tc']
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
  })
})

describe('Mastodon and Bluesky when something goes wrong', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Client

  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    await connectMastodon(c)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  const secs = (ms: number) => String(Math.ceil((Date.now() + ms) / 1000))

  describe('Mastodon and Bluesky', () => {
    test('a Mastodon server that allows longer posts keeps them when its server details are briefly down during a test', async () => {
      const check = async (text: string) =>
        (await c.ok('posts.check', { channels: ['mastodon'], text, action: 'now' })).problems
      up.state.mastoMaxChars = 5000
      await connectMastodon(c)
      expect(await check('a'.repeat(800))).toEqual([])
      // The server's details page has a blip while the person presses Test.
      up.fail['social.example/api/v2/instance'] = {
        status: 503,
        body: { error: 'Service Unavailable' },
        times: 1,
      }
      const r = await c.ok('channels.test', { id: 'mastodon' })
      expect(r.ok).toBe(true)
      // The server still takes 5000 characters: a post of 800 is fine.
      expect(await check('a'.repeat(800))).toEqual([])
      up.state.mastoMaxChars = 500
      delete up.fail['social.example/api/v2/instance']
      await connectMastodon(c)
    })

    test('a Bluesky sign-in that is rate limited waits until Bluesky says the limit resets', async () => {
      // Saving the server again drops the sign-in: the next post signs in, and Bluesky's sign-in
      // limit (30 in 5 minutes) is reached. Bluesky says when it resets, as it does for every limit.
      await c.ok('channels.saveKeys', {
        id: 'bluesky',
        keys: { pds: 'https://bsky.social', appPassword: 'app-pass-1234' },
      })
      up.fail['com.atproto.server.createSession'] = {
        status: 429,
        body: { error: 'RateLimitExceeded', message: 'Rate Limit Exceeded' },
        headers: { 'ratelimit-reset': secs(3000) },
        times: 1,
      }
      up.clear()
      const p = await c.ok('posts.save', {
        channels: ['bluesky'],
        text: 'Signed in later',
        action: 'now',
      })
      await waitForPost(c, p.id, 'published', 20_000)
      const tries = up.find((x) => x.path.endsWith('createSession'))
      expect(tries.length).toBe(2)
      expect(tries[1].at - tries[0].at).toBeGreaterThanOrEqual(1900)
    })

    test('a Mastodon thread whose first post was deleted before the rest went out says so, and to take Mastodon off the post', async () => {
      // Mastodon refuses a reply to a post that is gone, as it does for any deleted post.
      up.fail['social.example/api/v1/statuses'] = {
        status: 404,
        method: 'POST',
        body: { error: 'The post you are trying to reply to does not appear to exist.' },
        after: 1,
        times: 1,
      }
      const p = await c.ok('posts.save', {
        channels: ['mastodon'],
        text: 'Gone one',
        thread: ['Gone two'],
        action: 'now',
      })
      const got = await waitForPost(c, p.id, 'failed')
      delete up.fail['social.example/api/v1/statuses']
      expect(got.failReason).toContain('was deleted on Mastodon')
      expect(got.failReason).toContain('Take Mastodon off this post')
    })
  })
})

/** The status of a post's publish job, read from the server's database. */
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
      for (const p of [b1, b2, b3]) await waitForPost(c, p.id, 'published', 20_000)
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
      }, 15_000)
      expect(got.failReason).toStartWith('Missed its time')
      // It did not go out, so it is not counted as going out now.
      expect(resumed).toEqual({ paused: false, due: 0 })
    } finally {
      await s.stop()
      void up.stop()
    }
  })
})

describe('Instagram asks to try again', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Awaited<ReturnType<typeof signIn>>

  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    c = await signIn(s, 'full', 'Laptop')
    await connectInstagram(c)
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  /** Waits until the post is out or has failed for good, and returns it. */
  const settled = (id: string) =>
    until(async () => {
      const p = await c.ok('posts.get', { id })
      return (p.status === 'published' || p.status === 'failed') && p
    }, 30_000)

  test.each([
    ['is not ready to publish yet', 9007, 2207027],
    ['does not exist or has expired', 24, 2207008],
  ])('a post Instagram says %s goes out on the next try, once', async (_, code, sub) => {
    const img = await addFile(c, photo(40, 40), 'square.png')
    up.state.igPosts.length = 0
    // Instagram's answers when media_publish comes a moment too early: nothing was posted.
    up.fail['graph.instagram.com/v26.0/88/media_publish'] = {
      status: 400,
      method: 'POST',
      times: 1,
      body: {
        error: {
          message: 'Media ID is not available',
          type: 'OAuthException',
          code,
          error_subcode: sub,
          error_user_title: 'Media not ready for publishing',
          error_user_msg: 'The media is not ready for publishing, please wait for a moment',
        },
      },
    }
    try {
      const p = await c.ok('posts.save', {
        channels: ['instagram'],
        text: 'Not ready yet',
        media: [{ id: img.id }],
        action: 'now',
      })
      const done = await settled(p.id)
      expect(done.targets[0].error).toBeNull()
      expect(done.status).toBe('published')
      expect(up.state.igPosts).toHaveLength(1)
    } finally {
      delete up.fail['graph.instagram.com/v26.0/88/media_publish']
    }
  })

  test('a photo goes out on an account Instagram tells nothing about its uploads', async () => {
    const img = await addFile(c, photo(40, 40), 'square.png')
    up.state.igPosts.length = 0
    const refuse = (code: number, error_subcode: number, method: string, times: number) => ({
      status: 400,
      method,
      times,
      body: { error: { message: 'Unsupported request', code, error_subcode } },
    })
    up.fail['graph.instagram.com/v26.0/ic'] = refuse(100, 33, 'GET', 1000)
    up.fail['graph.instagram.com/v26.0/88/media_publish'] = refuse(9007, 2207027, 'POST', 2)
    up.clear()
    try {
      const p = await c.ok('posts.save', {
        channels: ['instagram'],
        text: 'Quiet account',
        media: [{ id: img.id }],
        action: 'now',
      })
      const done = await settled(p.id)
      expect(done.targets[0].error).toBeNull()
      expect(done.status).toBe('published')
      expect(up.state.igPosts).toHaveLength(1)
      // Published again as it is, not uploaded again.
      expect(up.find((x) => x.method === 'POST' && x.path.endsWith('/88/media'))).toHaveLength(1)
    } finally {
      delete up.fail['graph.instagram.com/v26.0/ic']
      delete up.fail['graph.instagram.com/v26.0/88/media_publish']
    }
  })

  test('a video Instagram says to upload again is uploaded again, not failed', async () => {
    const v = await uploadMp4(c)
    up.state.igPosts.length = 0
    // The reel's container ends in an error Meta says to fix by making a new container.
    up.fail['graph.instagram.com/v26.0/ic'] = {
      status: 200,
      method: 'GET',
      times: 1,
      body: {
        status_code: 'ERROR',
        status: 'Error: Media upload has failed with error code 2207053',
      },
    }
    try {
      const p = await c.ok('posts.save', {
        channels: ['instagram'],
        text: 'Clip',
        media: [{ id: v.id }],
        action: 'now',
      })
      const done = await settled(p.id)
      expect(done.targets[0].error).toBeNull()
      expect(done.status).toBe('published')
      expect(up.state.igPosts).toHaveLength(1)
    } finally {
      delete up.fail['graph.instagram.com/v26.0/ic']
    }
  })
})

describe('Bluesky mentions and threads when something is off', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Awaited<ReturnType<typeof signIn>>
  // Posts deleted on Bluesky, by record key: Bluesky no longer finds them.
  const deleted = new Set<string>()
  let bsky: ReturnType<typeof Bun.serve>

  beforeAll(async () => {
    up = startUpstream()
    bsky = Bun.serve({
      port: 0,
      async fetch(req) {
        const u = new URL(req.url)
        if (
          u.pathname.endsWith('com.atproto.repo.getRecord') &&
          deleted.has(u.searchParams.get('rkey')!)
        )
          return Response.json(
            { error: 'RecordNotFound', message: 'Could not locate record' },
            { status: 400 },
          )
        return fetch(up.url + u.pathname + u.search, {
          method: req.method,
          headers: req.headers,
          body: req.body,
        })
      },
    })
    s = await startServer({
      upstream: `http://127.0.0.1:${bsky.port}`,
      env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' },
    })
    c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
  })
  afterAll(async () => {
    await s.stop()
    void bsky.stop(true)
    void up.stop()
  })

  const records = () => up.find((x) => x.path.endsWith('createRecord')).map((x) => x.body.record)

  /** What each facet of a record covers, and what it links to. */
  const facets = (record: any) => {
    const bytes = new TextEncoder().encode(record.text)
    return (record.facets ?? []).map((f: any) => [
      new TextDecoder().decode(bytes.slice(f.index.byteStart, f.index.byteEnd)),
      f.features[0].did ?? f.features[0].uri ?? f.features[0].tag,
    ])
  }

  test('a Bluesky mention is not lost when Bluesky has a blip looking up the handle', async () => {
    // A handle that does not exist is left as text, as bsky.app does.
    up.fail['com.atproto.identity.resolveHandle'] = {
      status: 400,
      body: { error: 'InvalidRequest', message: 'Unable to resolve handle' },
      times: 1,
    }
    up.clear()
    const nobody = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Hi @nobody.example.com',
      action: 'now',
    })
    await waitForPost(c, nobody.id, 'published')
    expect(facets(records()[0])).toEqual([])

    // A lookup that fails for a moment (a gateway error) is no answer: the person would never be
    // told they were mentioned, and the post cannot be sent again.
    up.fail['com.atproto.identity.resolveHandle'] = {
      status: 502,
      body: { error: 'BadGateway', message: 'Bad gateway' },
      times: 1,
    }
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Thanks @ann.bsky.social for the help',
      action: 'now',
    })
    await waitForPost(c, p.id, 'published', 20_000)
    const sent = records()
    expect(sent).toHaveLength(1)
    expect(facets(sent[0])).toEqual([['@ann.bsky.social', 'did:plc:ann.bsky.social']])
  })

  test('a Bluesky thread whose middle part was deleted still gets its first comment on Retry', async () => {
    // Parts 1-3 go out, the first comment is refused.
    up.fail['com.atproto.repo.createRecord'] = {
      status: 400,
      body: { error: 'InvalidRequest', message: 'Bad record' },
      after: 3,
      times: 1,
    }
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Middle one',
      thread: ['Middle two', 'Middle three'],
      firstComment: 'Middle comment',
      action: 'now',
    })
    const failed = await waitForPost(c, p.id, 'failed')
    expect(failed.failReason).toContain('The first comment failed (the post is out)')
    const rkeys = up.find((x) => x.path.endsWith('createRecord')).map((x) => x.body.rkey)
    const out = rkeys.slice(0, 3).map((k: string) => `at://did:plc:me/app.bsky.feed.post/${k}`)
    expect(failed.targets[0].remoteId).toBe(out[0])
    // The person deletes part 2 on Bluesky (a typo). Parts 1 and 3, which the comment replies
    // under, are still there.
    deleted.add(rkeys[1])
    up.clear()
    await c.ok('posts.retry', { id: p.id })
    const done = await until(async () => {
      const x = await c.ok('posts.get', { id: p.id })
      return (x.status === 'published' || x.failReason?.includes('deleted')) && x
    }, 15_000)
    expect(done.failReason ?? null).toBeNull()
    expect(done.status).toBe('published')
    const [comment] = records()
    expect(comment.text).toBe('Middle comment')
    expect(comment.reply.root.uri).toBe(out[0])
    expect(comment.reply.parent.uri).toBe(out[2])
  })
})

describe('a part or a file turned down by Threads or Instagram', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Awaited<ReturnType<typeof signIn>>

  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    c = await signIn(s, 'full', 'Laptop')
    await connectInstagram(c)
    await connectThreads(c)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  test('Retry sends only what is missing: the rest of a Threads thread, the first comment on Instagram', async () => {
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    const no = { status: 400, body: { error: { message: 'Not now', code: 1 } }, method: 'POST' }
    up.fail['graph.threads.net/v1.0/77/threads_publish'] = { ...no, after: 1, times: 1 }
    up.fail['/comments'] = { ...no, times: 1 }
    const p = await c.ok('posts.save', {
      channels: ['threads', 'instagram'],
      text: 'Part one',
      thread: ['Part two'],
      firstComment: 'Link in bio',
      media: [await uploadPng(c, 'resume.png')],
      action: 'now',
    })
    const failed = await waitForPost(c, p.id, 'failed')
    expect(failed.failReason).toContain('Threads: Part 2 of 2 failed (part 1 is out)')
    expect(failed.failReason).toContain('Instagram: The first comment failed (the post is out)')
    up.clear()
    await c.ok('posts.retry', { id: p.id })
    await waitForPost(c, p.id, 'published')
    await c.ok('settings.savePublicUrl', { url: s.base })
    const sent = (host: string) => up.find((x) => x.host === host && x.method === 'POST')
    expect(sent('graph.threads.net').flatMap((x) => x.body.text ?? [])).toEqual([
      'Part two',
      'Link in bio',
    ])
    // Only the comment: not the photo again.
    expect(sent('graph.instagram.com').map((x) => x.body)).toEqual([{ message: 'Link in bio' }])
  })

  test('a photo Threads turns down in a carousel says which photo to replace', async () => {
    const a = await uploadPng(c, 'one.png')
    const b = await uploadPng(c, 'two.png')
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    up.fail['graph.threads.net/v1.0/77/threads'] = {
      status: 400,
      method: 'POST',
      body: {
        error: {
          message: 'Invalid parameter',
          error_user_msg: 'The image is not supported.',
          code: 100,
        },
      },
      times: 2,
    }
    try {
      const p = await c.ok('posts.save', {
        channels: ['threads'],
        text: 'Two photos',
        media: [{ id: a.id }, { id: b.id }],
        action: 'now',
      })
      const failed = await until(async () => {
        const x = await c.ok('posts.get', { id: p.id })
        return x.status === 'failed' && x
      }, 20_000)
      expect(failed.targets[0].error).toMatch(/one\.png|two\.png/)
    } finally {
      delete up.fail['graph.threads.net/v1.0/77/threads']
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
  })
})

describe('X processing a long video', () => {
  let up: ReturnType<typeof startUpstream>
  let s: Server
  let c: Client
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  const settled = (id: string, ms = 30_000) =>
    until(async () => {
      const p = await c.ok('posts.get', { id })
      return (p.status === 'published' || p.status === 'failed') && p
    }, ms)

  test('a long X video goes out once X is done processing it, even when X says to check every second', async () => {
    const v = await uploadMp4(c)
    const key = 'api.x.com/2/media/upload'
    // X keeps saying "in progress, check again in 1 s" just over 60 times (a long video).
    up.fail[key] = {
      status: 200,
      body: {
        data: {
          processing_info: { state: 'in_progress', check_after_secs: 1, progress_percent: 50 },
        },
      },
      method: 'GET',
      times: 61,
    }
    up.clear()
    try {
      const p = await c.ok('posts.save', {
        channels: ['x'],
        text: 'Long clip',
        media: [{ id: v.id }],
        action: 'now',
      })
      const done = await settled(p.id, 140_000)
      expect(done.status).toBe('published')
      // The video went up once: not uploaded again from the start while X was still working on it.
      expect(up.find((x) => x.path === '/2/media/upload/initialize')).toHaveLength(1)
    } finally {
      delete up.fail[key]
    }
  }, 150_000)
})
