// A post changed as it goes out or after, and deleted where it is out.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import {
  type Client,
  connectAll,
  connectDiscord,
  connectInstagram,
  connectInstagramFb,
  connectLinkedIn,
  connectMastodon,
  connectTelegram,
  connectThreads,
  connectZernio,
  photo,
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

let s: Server
let up: ReturnType<typeof startUpstream>
let c: Awaited<ReturnType<typeof signIn>>

beforeAll(async () => {
  up = startUpstream()
  s = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
})
afterAll(async () => {
  await s.stop()
  void up.stop()
})

describe('changing a post as it goes out', () => {
  let s2: Server
  let up2: ReturnType<typeof startUpstream>
  let c2: Awaited<ReturnType<typeof signIn>>
  beforeAll(async () => {
    up2 = startUpstream()
    s2 = await startServer({ upstream: up2.url })
    c2 = await signIn(s2)
    await connectAll(c2)
  })
  afterAll(async () => {
    await s2.stop()
    void up2.stop()
  })

  test('a fix saved from a composer opened before the post went out on one channel is refused, not lost there', async () => {
    // Bluesky asks to wait 3 hours: the post goes out on X and waits for Bluesky.
    up2.fail['com.atproto.repo.createRecord'] = {
      status: 429,
      body: { error: 'RateLimitExceeded', message: 'Rate Limit Exceeded' },
      headers: { 'ratelimit-reset': String(Math.ceil((Date.now() + 3 * 3600_000) / 1000)) },
    }
    const opened = await c2.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Big nwes',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 3000),
    })
    await until(async () => {
      const r = await c2.ok('posts.get', { id: opened.id })
      return r.failReason?.includes('Trying again at') && r
    })
    const said = await c2.err('posts.save', {
      id: opened.id,
      channels: ['x', 'bluesky'],
      text: 'Big news',
      action: 'schedule',
      scheduledAt: opened.scheduledAt,
      updatedAt: opened.updatedAt,
    })
    expect(said).toStartWith('409 This post changed since you opened it.')
    await c2.ok('posts.remove', { id: opened.id })
  })

  test('Retry on a post whose channel was turned off says to turn it on, and changes nothing', async () => {
    up2.fail['api.x.com/2/tweets'] = {
      status: 403,
      body: { title: 'Forbidden', detail: 'Nope' },
      method: 'POST',
    }
    const p = await c2.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Half out',
      action: 'now',
    })
    const failed = await waitForPost(c2, p.id, 'failed')
    await c2.ok('channels.setEnabled', { id: 'x', enabled: false })
    expect(await c2.err('posts.retry', { id: p.id })).toBe('400 X is turned off.')
    // Moving it to a later time on the calendar is refused the same way.
    expect(await c2.err('posts.move', { id: p.id, at: new Date(Date.now() + 3600_000) })).toBe(
      '400 X is turned off.',
    )
    expect((await c2.ok('posts.get', { id: p.id })).scheduledAt).toEqual(failed.scheduledAt)
    await c2.ok('channels.setEnabled', { id: 'x', enabled: true })
    await c2.ok('posts.remove', { id: p.id })
  })

  test('a post dragged on the calendar while it goes out says it is going out, not that it is published', async () => {
    up2.fail['com.atproto.repo.createRecord'] = {
      status: 400,
      body: { error: 'InvalidRequest', message: 'Bad record' },
      hangMs: 2000,
    }
    up2.clear()
    const p = await c2.ok('posts.save', { channels: ['bluesky'], text: 'Slow one', action: 'now' })
    await until(async () => up2.find((x) => x.path.endsWith('createRecord')).length > 0)
    expect(await c2.err('posts.move', { id: p.id, at: new Date(Date.now() + 3600_000) })).toBe(
      '409 This post is being published right now.',
    )
    await waitForPost(c2, p.id, 'failed')
  })
})

describe('a thread or text left out after a change on Telegram or Discord', () => {
  let s3: Server
  let c3: Awaited<ReturnType<typeof signIn>>
  beforeAll(async () => {
    s3 = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    c3 = await signIn(s3, 'full', 'Laptop')
    await connectTelegram(c3)
    await connectDiscord(c3)
  })
  afterAll(() => s3.stop())

  test('a Telegram post whose text failed after its photo sends the text when the photo is taken off', async () => {
    const img = await uploadPng(c3, 'first.png')
    up.fail['api.telegram.org/bot42:tg-secret/sendMessage'] = {
      status: 403,
      body: { ok: false, error_code: 403, description: 'Forbidden: bot is not a member' },
      times: 1,
    }
    up.clear()
    const long = 'a'.repeat(1500)
    const p = await c3.ok('posts.save', {
      channels: ['telegram'],
      text: long,
      media: [{ id: img.id }],
      action: 'now',
    })
    const failed = await waitForPost(c3, p.id, 'failed')
    expect(failed.targets[0].error).toStartWith('Part 2 of 2 failed (part 1 is out): ')
    // The photo is out, so the person takes it off the post and sends the rest.
    await c3.ok('posts.save', {
      id: p.id,
      channels: ['telegram'],
      text: long,
      media: [],
      action: 'now',
    })
    await waitForPost(c3, p.id, 'published')
    const sent = up
      .find((x) => /\/send\w+$/.test(x.path))
      .map((x) => [x.path.split('/').at(-1), x.body.caption ?? x.body.text ?? null])
    // The text must go out: the post says published.
    expect(sent).toEqual([
      ['sendPhoto', null],
      ['sendMessage', long],
      ['sendMessage', long],
    ])
  })

  test('a Discord thread whose webhook was deleted partway sends the rest once a new webhook is pasted', async () => {
    up.fail['discord.com/api/webhooks/111/dc-secret'] = {
      status: 404,
      body: { message: 'Unknown Webhook', code: 10015 },
      method: 'POST',
      after: 1,
      times: 1,
    }
    up.clear()
    const p = await c3.ok('posts.save', {
      channels: ['discord'],
      text: 'Part one',
      thread: ['Part two', 'Part three'],
      action: 'now',
    })
    const failed = await waitForPost(c3, p.id, 'failed')
    expect(failed.targets[0].error).toBe(
      'Part 2 of 3 failed (part 1 is out): Discord says this webhook no longer exists. Paste a new webhook URL.',
    )
    // As told: a new webhook (in the same channel), then Retry.
    await c3.ok('channels.saveKeys', {
      id: 'discord',
      keys: { webhook: 'https://discord.com/api/webhooks/112/dc-secret' },
    })
    await c3.ok('channels.test', { id: 'discord' })
    await c3.ok('posts.retry', { id: p.id })
    const done = await waitForPost(c3, p.id, 'published')
    const posted = up
      .find((x) => x.host === 'discord.com' && x.method === 'POST')
      .map((x) => [x.path.split('/')[3], JSON.parse(x.body.payload_json).content])
    expect(posted).toEqual([
      ['111', 'Part one'],
      ['111', 'Part two'],
      ['112', 'Part two'],
      ['112', 'Part three'],
    ])
    expect(done.targets[0].remoteUrl).toBe(
      `https://discord.com/channels/333/222/${done.targets[0].remoteId}`,
    )
  })

  test('in a Discord forum too, the rest goes in the forum post already opened', async () => {
    const webhook = (n: number) =>
      c3.ok('channels.saveKeys', {
        id: 'discord',
        keys: { webhook: `https://discord.com/api/webhooks/${n}/dc-secret` },
      })
    await webhook(112)
    await c3.ok('channels.test', { id: 'discord' })
    up.state.dcForum = true
    // Part one is refused for want of a title, then opens the forum post; part two finds no webhook.
    up.fail['discord.com/api/webhooks/112/dc-secret'] = {
      status: 404,
      body: { message: 'Unknown Webhook', code: 10015 },
      method: 'POST',
      after: 2,
      times: 1,
    }
    const p = await c3.ok('posts.save', {
      channels: ['discord'],
      text: 'Forum one',
      thread: ['Forum two', 'Forum three'],
      action: 'now',
    })
    const first = (await waitForPost(c3, p.id, 'failed')).targets[0].remoteId
    await webhook(111)
    await c3.ok('channels.test', { id: 'discord' })
    up.clear()
    await c3.ok('posts.retry', { id: p.id })
    await waitForPost(c3, p.id, 'published')
    up.state.dcForum = false
    const posted = up
      .find((x) => x.host === 'discord.com' && x.method === 'POST')
      .map((x) => [x.query.thread_id, JSON.parse(x.body.payload_json).content])
    expect(posted).toEqual([
      [undefined, 'Forum two'],
      [first, 'Forum two'],
      [first, 'Forum three'],
    ])
  })
})

describe('Telegram and Discord when something changed there', () => {
  let s2: Server
  let up2: ReturnType<typeof startUpstream>
  let c2: Awaited<ReturnType<typeof signIn>>
  beforeAll(async () => {
    up2 = startUpstream()
    s2 = await startServer({ upstream: up2.url })
    c2 = await signIn(s2, 'full', 'Laptop')
    await connectTelegram(c2)
    await connectDiscord(c2)
  })
  afterAll(async () => {
    await s2.stop()
    void up2.stop()
  })
  const statusOf = async (id: string) =>
    (await c2.ok<any[]>('channels.list')).find((x) => x.id === id)
  const HOOK = 'discord.com/api/webhooks/111/dc-secret'

  test('a Discord post saying @everyone or @here pings no one by itself', async () => {
    up2.clear()
    const p = await c2.ok('posts.save', {
      channels: ['discord'],
      text: 'Thanks @everyone who came! Ask @here.',
      action: 'now',
    })
    await waitForPost(c2, p.id, 'published')
    const sent = up2
      .find((x) => x.host === 'discord.com' && x.method === 'POST')
      .map((x: any) => JSON.parse(x.body.payload_json))
    expect(sent[0].allowed_mentions).toEqual({ parse: ['users', 'roles'] })
  })

  test('a Telegram bot removed from its channel asks to add it back', async () => {
    const key = 'api.telegram.org/bot42:tg-secret/sendMessage'
    up2.fail[key] = {
      status: 403,
      body: {
        ok: false,
        error_code: 403,
        description: 'Forbidden: bot was kicked from the channel chat',
      },
      times: 5,
    }
    try {
      const p = await c2.ok('posts.save', { channels: ['telegram'], text: 'Hello', action: 'now' })
      const done = await waitForPost(c2, p.id, 'failed')
      expect(done.targets[0].error).toBe(
        'Telegram says the bot can’t post there (bot was kicked from the channel chat). Add it to the channel as an admin with Post messages on, or to the group, then Test.',
      )
      expect((await statusOf('telegram')).status).toBe('expired')
    } finally {
      delete up2.fail[key]
    }
  })

  test('a Discord forum post deleted before Retry says so, and keeps the webhook', async () => {
    up2.state.dcForum = true
    try {
      // Part one opens the forum post; part two is refused.
      up2.fail[HOOK] = {
        status: 400,
        body: { message: 'Cannot send an empty message', code: 50006 },
        method: 'POST',
        after: 2,
        times: 1,
      }
      const p = await c2.ok('posts.save', {
        channels: ['discord'],
        text: 'Forum notes',
        thread: ['More'],
        action: 'now',
      })
      await waitForPost(c2, p.id, 'failed')
      // A moderator deletes the forum post.
      up2.fail[HOOK] = {
        status: 404,
        body: { message: 'Unknown Channel', code: 10003 },
        method: 'POST',
        times: 1,
      }
      await c2.ok('posts.retry', { id: p.id })
      const again = await waitForPost(c2, p.id, 'failed')
      expect(again.targets[0].error).toContain(
        'The forum post was deleted on Discord, so the rest has nothing to go under.',
      )
      expect((await statusOf('discord')).status).toBe('ok')
    } finally {
      up2.state.dcForum = false
      delete up2.fail[HOOK]
    }
  })
})

describe('saving a post that is partly out', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Awaited<ReturnType<typeof signIn>>

  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    await connectDiscord(c)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  const HOOK = 'discord.com/api/webhooks/111/dc-secret'

  describe('saving posts', () => {
    test('a save sent again after a lost answer, with another channel added, is not taken as done when the post went out meanwhile', async () => {
      const key = 'hunt126a-key-0000000001'
      const p = await c.ok('posts.save', {
        channels: ['bluesky'],
        text: 'Lost answer, then a channel added',
        action: 'now',
        key,
      })
      await waitForPost(c, p.id, 'published')
      // The person added X before the save was sent again with the same key.
      const r = await c.call('posts.save', {
        channels: ['bluesky', 'x'],
        text: 'Lost answer, then a channel added',
        overrides: { x: 'Written for X' },
        action: 'now',
        key,
      })
      // Never "saved" while X gets nothing.
      expect(r.status).toBe(409)
      expect(r.error?.message).toContain('went out meanwhile')
    })

    test('a failed post that went out on X with a first comment can be fixed for Discord without wiping the comment', async () => {
      up.fail[HOOK] = {
        status: 403,
        body: { message: 'Missing Permissions', code: 50013 },
        method: 'POST',
        times: 1,
      }
      const p = await c.ok('posts.save', {
        channels: ['x', 'discord'],
        text: 'Out on X, not on Discord',
        firstComment: 'Notes: https://example.com/notes',
        action: 'now',
      })
      const failed = await waitForPost(c, p.id, 'failed')
      expect(failed.targets.find((t: any) => t.channelId === 'x').status).toBe('published')
      delete up.fail[HOOK]
      // The person fixes the Discord version; the first comment (already out on X) stays as it is.
      const r = await c.call('posts.save', {
        id: p.id,
        channels: ['x', 'discord'],
        text: 'Out on X, not on Discord',
        overrides: { discord: 'Out on X, now on Discord too' },
        firstComment: 'Notes: https://example.com/notes',
        action: 'now',
        updatedAt: failed.updatedAt,
      })
      expect(r.error?.message ?? null).toBeNull()
      await waitForPost(c, p.id, 'published')
    })

    test('a save sent again after a lost answer does not undo a move made on the calendar meanwhile', async () => {
      const post = {
        channels: ['bluesky'],
        text: 'Saved, then moved',
        action: 'schedule',
        scheduledAt: new Date(Date.now() + 86400_000),
        key: 'moved-meanwhile-key-0001',
      }
      const p = await c.ok('posts.save', post)
      const at = new Date(Date.now() + 3 * 86400_000)
      await c.ok('posts.move', { id: p.id, at })
      expect(await c.err('posts.save', post)).toContain('changed since you opened it')
      expect((await c.ok('posts.get', { id: p.id })).scheduledAt).toEqual(at)
      await c.ok('posts.remove', { id: p.id })
    })

    test('a save key already used by another post is refused with a plain message, not a server error', async () => {
      const key = 'hunt126a-key-0000000002'
      await c.ok('posts.save', { channels: ['bluesky'], text: 'First', action: 'draft', key })
      const other = await c.ok('posts.save', {
        channels: ['bluesky'],
        text: 'Second',
        action: 'draft',
      })
      const r = await c.call('posts.save', {
        id: other.id,
        channels: ['bluesky'],
        text: 'Second, edited',
        action: 'draft',
        key,
      })
      expect(r.status).toBe(409)
      expect(r.error?.message).toBe('That save key belongs to another post. Use a new one.')
    })

    test('editing a post that failed on one channel keeps the text another channel got as it went out', async () => {
      up.fail[HOOK] = {
        status: 403,
        body: { message: 'Missing Permissions', code: 50013 },
        method: 'POST',
        times: 1,
      }
      up.clear()
      const p = await c.ok('posts.save', {
        channels: ['x', 'discord'],
        text: 'Typo in this pots',
        action: 'now',
      })
      const failed = await waitForPost(c, p.id, 'failed')
      delete up.fail[HOOK]
      // The typo is fixed for Discord, which is still to go; X has the old words already.
      await c.ok('posts.save', {
        id: p.id,
        channels: ['x', 'discord'],
        text: 'Typo in this post',
        action: 'now',
        updatedAt: failed.updatedAt,
      })
      const done = await waitForPost(c, p.id, 'published')
      const tweets = up.find((x) => x.path === '/2/tweets' && x.method === 'POST')
      expect(tweets.map((t) => t.body.text)).toEqual(['Typo in this pots'])
      // The post says what each channel got: X still shows the words it went out with.
      expect(done.overrides.x ?? done.text).toBe('Typo in this pots')
      expect(done.overrides.discord ?? done.text).toBe('Typo in this post')
    })
  })

  test('changing, retrying, moving or deleting a post leaves the other posts as they were', async () => {
    const files = [await uploadPng(c, 'one.png'), await uploadPng(c, 'two.png')]
    const later = (days: number) => new Date(Date.now() + days * 86400_000)
    const post = {
      channels: ['x', 'discord'],
      text: 'Another post',
      thread: ['Its second part'],
      overrides: { discord: 'Its Discord version' },
      media: files.map((f) => ({ id: f.id, alt: `Alt of ${f.name}` })),
    }
    const others = [
      await c.ok('posts.save', { ...post, action: 'schedule', scheduledAt: later(9) }),
      await c.ok('posts.save', { ...post, action: 'draft' }),
      await c.ok('posts.save', { ...post, action: 'now' }),
    ]
    await waitForPost(c, others[2].id, 'published')
    const refuse = { status: 403, body: { message: 'Missing Permissions', code: 50013 } }
    up.fail[HOOK] = { ...refuse, method: 'POST' }
    others.push(await c.ok('posts.save', { ...post, channels: ['discord'], action: 'now' }))
    await waitForPost(c, others[3].id, 'failed')
    const all = () => Promise.all(others.map((o) => c.ok('posts.get', { id: o.id })))
    const before = await all()
    const same = async () => expect(await all()).toEqual(before)

    // One that is out on X only.
    up.fail[HOOK] = { ...refuse, method: 'POST', times: 3 }
    const words = { channels: ['x', 'discord'], text: 'Mine', thread: ['Mine, part two'] }
    const p = await c.ok('posts.save', { ...words, action: 'now' })
    await waitForPost(c, p.id, 'failed')
    await same()
    await c.ok('posts.retry', { id: p.id })
    await same()
    await waitForPost(c, p.id, 'failed')
    const plan = { action: 'schedule', scheduledAt: later(3) }
    await c.ok('posts.save', { ...words, ...plan, id: p.id, text: 'Mine, better' })
    await same()
    await c.ok('posts.move', { id: p.id, at: later(5) })
    await same()

    // One with only its first part out on X.
    up.fail['api.x.com/2/tweets'] = { status: 403, body: {}, method: 'POST', after: 1 }
    const q = await c.ok('posts.save', { ...words, text: 'Mine too', action: 'now' })
    await waitForPost(c, q.id, 'failed')
    await c.ok('posts.move', { id: q.id, at: later(2) })
    await same()
    const fixed = { ...words, ...plan, id: q.id, text: 'Mine too' }
    await c.ok('posts.save', { ...fixed, thread: ['Better part two'] })
    await same()
    await c.ok('posts.save', { ...fixed, channels: ['discord'] })
    await same()
    await c.ok('posts.move', { id: q.id, at: later(4) })
    await same()

    for (const { id } of [p, q]) {
      await c.ok('posts.remove', { id })
      await same()
      await until(async () => (await c.call('posts.get', { id })).status === 404)
      await same()
    }
    // The planned one still goes out.
    const db = serverDb(s)
    const job = db.query('SELECT status FROM jobs WHERE dedupe_key = ?')
    expect(job.all(`post:${others[0].id}`)).toEqual([{ status: 'pending' }])
    db.close()
  })

  test('of two channels a post still has to go to, each keeps its own words and its own state', async () => {
    const soon = (n: number) => new Date(Date.now() + n * 60_000)
    /** X has the first part only; Bluesky waits for three hours. */
    const halfway = async (thread: string[]) => {
      up.fail['com.atproto.repo.createRecord'] = {
        status: 429,
        body: { error: 'RateLimitExceeded', message: 'Rate Limit Exceeded' },
        headers: { 'ratelimit-reset': String(Math.ceil((Date.now() + 3 * 3600_000) / 1000)) },
      }
      if (thread.length)
        up.fail['api.x.com/2/tweets'] = { status: 403, body: {}, method: 'POST', after: 1 }
      const post = { channels: ['x', 'bluesky'], text: 'Fresh rolls', thread }
      const { id } = await c.ok('posts.save', { ...post, action: 'now' })
      const state = async () =>
        Object.fromEntries(
          (await c.ok('posts.get', { id })).targets.map((t: any) => [t.channelId, t]),
        )
      await until(async () => {
        const { x, bluesky } = await state()
        return bluesky.retryAt && x.status === (thread.length ? 'failed' : 'published')
      })
      return { post: { ...post, id, action: 'schedule', scheduledAt: soon(60) }, id, state }
    }
    try {
      const { post, id, state } = await halfway(['With butter'])
      const overrides = { bluesky: 'Fresh rolls on Bluesky' }
      await c.ok('posts.save', { ...post, overrides })
      expect((await c.ok('posts.get', { id })).overrides).toEqual(overrides)
      // Taken off X, it still goes to Bluesky.
      await c.ok('posts.save', { ...post, channels: ['bluesky'] })
      const { x, bluesky } = await state()
      expect([x.status, bluesky.status]).toEqual(['published', 'pending'])
      await c.ok('posts.remove', { id })

      // Out on X as a whole: another time is only for Bluesky.
      const whole = await halfway([])
      await c.ok('posts.move', { id: whole.id, at: soon(90) })
      const now = await whole.state()
      expect([now.x.status, now.bluesky.status]).toEqual(['published', 'pending'])
    } finally {
      delete up.fail['com.atproto.repo.createRecord']
      delete up.fail['api.x.com/2/tweets']
    }
  })
})

describe('changing the words of a published post', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Client
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    await connectMastodon(c)
    await connectLinkedIn(c)
    await connectTelegram(c)
    await connectDiscord(c)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })
  const can = ['facebook', 'mastodon', 'linkedin', 'telegram', 'discord']
  const publish = async (post: object) => {
    const p = await c.ok('posts.save', { action: 'now', ...post })
    up.state.edits.length = 0
    return waitForPost(c, p.id, 'published')
  }
  const idOf = (p: any, ch: string) => p.targets.find((t: any) => t.channelId === ch).remoteId
  const words = async (id: string) => {
    const p = await c.ok('posts.get', { id })
    return { text: p.text, own: p.overrides }
  }

  test('a typo is put right on the platforms that let an app do it, and the others keep what they show', async () => {
    const other = await publish({ channels: ['mastodon'], text: 'Another one' })
    const p = await publish({ channels: ['x', 'bluesky', ...can], text: 'Big nwes (today)' })
    const r = await c.ok('posts.reword', { id: p.id, channels: can, text: 'Big news (today)' })
    expect(r.failed).toEqual([])
    expect(up.state.edits.toSorted((a, b) => a.on.localeCompare(b.on))).toEqual([
      { on: 'discord', id: idOf(p, 'discord'), text: 'Big news (today)' },
      { on: 'facebook', id: idOf(p, 'facebook'), text: 'Big news (today)' },
      // LinkedIn reads brackets as markup unless they are escaped.
      { on: 'linkedin', id: idOf(p, 'linkedin'), text: 'Big news \\(today\\)' },
      { on: 'mastodon', id: idOf(p, 'mastodon'), text: 'Big news (today)', files: undefined },
      { on: 'telegram', id: idOf(p, 'telegram'), text: 'Big news (today)', files: false },
    ])
    expect(await words(p.id)).toEqual({
      text: 'Big news (today)',
      own: { x: 'Big nwes (today)', bluesky: 'Big nwes (today)' },
    })
    expect(await words(other.id)).toEqual({ text: 'Another one', own: {} })
    const [log] = await c.ok<any[]>('audit.list', { action: 'post.reword' })
    expect(log.summary).toBe(
      'Changed the text of the published post “Big news (today)” on Facebook, Mastodon, LinkedIn, Telegram, and Discord. It said “Big nwes (today)”',
    )
    // The same words again: no platform is asked.
    up.state.edits.length = 0
    await c.ok('posts.reword', { id: p.id, channels: can, text: 'Big news (today)' })
    expect(up.state.edits).toEqual([])
  })

  test('a typo on Telegram alone is put right in a post with a first comment elsewhere', async () => {
    const p = await publish({
      channels: ['x', 'telegram'],
      text: 'Out today',
      overrides: { telegram: 'Out tody' },
      firstComment: 'Read more on our blog',
    })
    const fixed = { id: p.id, channels: ['telegram'], text: 'Out today!' }
    expect(await c.ok('posts.reword', fixed)).toEqual({ failed: [] })
    expect(await words(p.id)).toEqual({ text: 'Out today', own: { telegram: 'Out today!' } })
  })

  test('the photo stays, and words under it that are too long for Telegram are refused', async () => {
    const photo = await uploadPng(c, 'stays.png')
    const p = await publish({
      channels: ['mastodon', 'telegram'],
      text: 'Wiht a photo',
      media: [{ id: photo.id }],
    })
    await c.ok('posts.reword', {
      id: p.id,
      channels: ['mastodon', 'telegram'],
      text: 'With a photo',
    })
    expect(up.state.edits).toContainEqual({
      on: 'mastodon',
      id: idOf(p, 'mastodon'),
      text: 'With a photo',
      files: [expect.any(String)],
    })
    expect(up.state.edits).toContainEqual({
      on: 'telegram',
      id: idOf(p, 'telegram'),
      text: 'With a photo',
      files: true,
    })
    const r = await c.ok('posts.reword', {
      id: p.id,
      channels: ['telegram'],
      text: 'a'.repeat(1025),
    })
    expect(r.failed).toEqual([
      {
        name: 'Telegram',
        error: 'Telegram takes up to 1024 characters under a photo or video.',
      },
    ])
    expect((await words(p.id)).text).toBe('With a photo')
  })

  test('a channel that says no keeps its old words here too, and a second try reaches only that one', async () => {
    const p = await publish({ channels: ['facebook', 'mastodon', 'discord'], text: 'Teh plan' })
    up.fail[idOf(p, 'facebook')] = {
      status: 400,
      body: { error: { code: 200, message: '(#200) Permissions error' } },
      method: 'POST',
    }
    up.fail[`/messages/${idOf(p, 'discord')}`] = {
      status: 404,
      body: { message: 'Unknown Message', code: 10008 },
      method: 'PATCH',
    }
    const fix = { id: p.id, channels: ['facebook', 'mastodon', 'discord'], text: 'The plan' }
    const { failed } = await c.ok('posts.reword', fix)
    expect(failed).toHaveLength(2)
    expect(failed).toContainEqual({
      name: 'Discord',
      error: 'The post is no longer on Discord.',
    })
    expect(failed).toContainEqual({
      name: 'Facebook',
      error: expect.stringContaining('Permissions error'),
    })
    expect(await words(p.id)).toEqual({
      text: 'The plan',
      own: { facebook: 'Teh plan', discord: 'Teh plan' },
    })
    // Words for that one alone change only what it says.
    await c.ok('posts.reword', { ...fix, channels: ['facebook'], text: 'A plan' })
    expect(await words(p.id)).toEqual({
      text: 'The plan',
      own: { facebook: 'A plan', discord: 'Teh plan' },
    })
    up.state.edits.length = 0
    expect((await c.ok('posts.reword', fix)).failed).toEqual([])
    expect(up.state.edits.map((x) => x.on).toSorted()).toEqual(['discord', 'facebook'])
    expect(await words(p.id)).toEqual({ text: 'The plan', own: {} })
  })

  test('changed from two devices at once, only the first change is made', async () => {
    const p = await publish({ channels: ['mastodon'], text: 'Hi' })
    const change = (text: string) =>
      c.call('posts.reword', { id: p.id, channels: ['mastodon'], text })
    const { promise, resolve: answer } = Promise.withResolvers<void>()
    const at = `/api/v1/statuses/${idOf(p, 'mastodon')}`
    up.fail[at] = { status: 200, body: {}, lost: true, until: promise }
    up.clear()
    const first = change('From the phone')
    await until(async () => up.find((x) => x.path.startsWith(at)).length > 0)
    const second = await change('From the laptop')
    answer()
    expect(second.error!.message).toBe('Its text is being changed right now.')
    expect((await first).error).toBeNull()
    expect(up.state.edits.map((x) => x.text)).toEqual(['From the phone'])
    expect((await words(p.id)).text).toBe('From the phone')
  })

  test('a channel whose sign-in has ended says so, and asks to be connected again', async () => {
    const p = await publish({ channels: ['mastodon'], text: 'Hi' })
    const status = async () =>
      (await c.ok<any[]>('channels.list')).find((x) => x.id === 'mastodon').status
    const change = () =>
      c.ok('posts.reword', { id: p.id, channels: ['mastodon'], text: 'Hi there' })
    const lookup = `/api/v1/statuses/${idOf(p, 'mastodon')}`
    up.fail[lookup] = { status: 500, body: {}, times: 1000 }
    expect((await change()).failed).toHaveLength(1)
    expect(await status()).not.toBe('expired')
    up.fail[lookup] = { status: 401, body: { error: 'The access token was revoked' } }
    expect((await change()).failed).toHaveLength(1)
    expect(await status()).toBe('expired')
    await connectMastodon(c)
  })

  test('a post that went out through Zernio is put right there too', async () => {
    const zernio = ['zernio-facebook', 'zernio-linkedin', 'zernio-x']
    const [any] = up.state.zAccounts
    up.state.zAccounts.push({ ...any, id: 'zf1', platform: 'facebook', displayName: 'My Page' })
    for (const id of zernio) await connectZernio(c, id)
    const list = await c.ok<any[]>('channels.list')
    expect(zernio.map((id) => list.find((x) => x.id === id).edits)).toEqual([true, true, false])

    const p = await publish({ channels: zernio, text: 'Opne today' })
    const fix = { id: p.id, channels: zernio.slice(0, 2), text: 'Open today (till 5)' }
    up.state.zJobFails = 1
    const { failed } = await c.ok('posts.reword', fix)
    expect(failed).toEqual([
      {
        name: expect.stringMatching(/Facebook|LinkedIn/),
        error: expect.stringMatching(
          /^Zernio could not edit the .* post: The network is having trouble\. It may have changed/,
        ),
      },
    ])
    expect((await c.ok('posts.reword', fix)).failed).toEqual([])
    expect(up.state.edits.toSorted((a, b) => a.on.localeCompare(b.on))).toEqual([
      { on: 'facebook', id: expect.any(String), text: 'Open today (till 5)' },
      { on: 'linkedin', id: expect.any(String), text: 'Open today (till 5)' },
    ])
    expect(await words(p.id)).toEqual({
      text: 'Open today (till 5)',
      own: { 'zernio-x': 'Opne today' },
    })
    // Zernio's key never went to the networks themselves.
    expect(
      up.find((x) => JSON.stringify(x).includes('sk_test') && x.host !== 'api.zernio.com'),
    ).toEqual([])
  })

  test('on Bluesky the text changes once, in the first 5 minutes, and its photo, thread and links stay', async () => {
    const photo = await uploadPng(c, 'sky.png')
    const p = await publish({
      channels: ['bluesky'],
      text: 'Big nwes at https://example.com/a/very/long/path/to/read #launch',
      media: [{ id: photo.id }],
      thread: ['More of it'],
    })
    const record = () => up.state.bskyRecords.get(idOf(p, 'bluesky').split('/').pop())!
    const before = record().value
    const change = async (text: string) => {
      const { failed } = await c.ok('posts.reword', { id: p.id, channels: ['bluesky'], text })
      return failed[0]?.error
    }
    const good = 'Big news, today, at https://example.com/a/very/long/path/to/read #launch'
    // A change its app would pass over without a word is refused, and says why.
    expect(await change('Big news at https://example.com/b #launch')).toBe(
      'Bluesky does not let links, @mentions and #tags change once a post is out.',
    )
    record().indexedAt = new Date(Date.now() - 301_000).toISOString()
    expect(await change(good)).toBe(
      'Bluesky takes a change only in the first 5 minutes after a post goes out.',
    )
    expect(up.state.edits).toEqual([])
    record().indexedAt = new Date(Date.now() - 280_000).toISOString()
    expect(await change(good)).toBeUndefined()
    const { text, facets, ...rest } = record().value
    expect(text).toStartWith('Big news, today, at example.com/a/very')
    expect(facets.map((f: any) => f.features)).toEqual(before.facets.map((f: any) => f.features))
    expect(facets[0].index.byteStart).toBe(before.facets[0].index.byteStart + 8)
    expect(rest).toEqual({
      $type: 'app.bsky.feed.post',
      createdAt: before.createdAt,
      embed: before.embed,
      langs: before.langs,
    })
    expect(
      await change('Bigger news at https://example.com/a/very/long/path/to/read #launch'),
    ).toBe('Bluesky takes only one change of a post, and it had one.')
    expect((await words(p.id)).text).toBe(good)
  })

  test('the Inbox shows the new words over the replies to the post', async () => {
    const p = await publish({ channels: ['bluesky', 'mastodon'], text: 'Opne today' })
    const parent = { uri: idOf(p, 'bluesky'), cid: 'cid1' }
    const createdAt = new Date().toISOString()
    up.state.bskyNotifications = [
      {
        uri: 'at://did:plc:ann/app.bsky.feed.post/o1',
        cid: 'oc1',
        reason: 'reply',
        indexedAt: createdAt,
        author: { did: 'did:plc:ann', handle: 'ann.bsky.social', displayName: 'Ann' },
        record: { text: 'Until when?', createdAt, reply: { root: parent, parent } },
      },
    ]
    await c.ok('inbox.sync')
    const over = async () => (await c.ok('inbox.threads', { post: p.id })).threads[0].postText
    await c.ok('posts.reword', { id: p.id, channels: ['mastodon'], text: 'Open now' })
    expect(await over()).toBe('Opne today')
    await c.ok('posts.reword', { id: p.id, channels: ['bluesky'], text: 'Open today' })
    expect(await over()).toBe('Open today')
  })

  test('a change that Bluesky took though its answer was lost counts at the next try', async () => {
    const p = await publish({ channels: ['bluesky'], text: 'Lots answer' })
    const record = up.state.bskyRecords.get(idOf(p, 'bluesky').split('/').pop())!
    record.value = { ...record.value, text: 'Lost answer' }
    record.editedAt = new Date().toISOString()
    const fix = { id: p.id, channels: ['bluesky'], text: 'Lost answer' }
    expect((await c.ok('posts.reword', fix)).failed).toEqual([])
    expect(await words(p.id)).toEqual({ text: 'Lost answer', own: {} })
    up.state.bskyRecords.clear()
    expect((await c.ok('posts.reword', { ...fix, text: 'Gone' })).failed).toEqual([
      { name: 'Bluesky', error: 'The post is no longer on Bluesky.' },
    ])
  })

  test('a post not out yet, a platform that cannot, and empty or too long words are refused', async () => {
    const draft = await c.ok('posts.save', { channels: ['mastodon'], text: 'Hi', action: 'draft' })
    const p = await publish({ channels: ['x', 'mastodon'], text: 'Short' })
    const refused = async (input: object) => (await c.call('posts.reword', input)).error?.message
    expect(await refused({ id: draft.id, channels: ['mastodon'], text: 'Ho' })).toBe(
      'Only a published post has text to change here.',
    )
    const poll = { options: ['Tea', 'Coffee'], days: 1 }
    const asked = await publish({ channels: ['mastodon'], text: 'Which?', poll })
    expect(await refused({ id: asked.id, channels: ['mastodon'], text: 'What?' })).toBe(
      'A post with a poll cannot be changed once it is out.',
    )
    expect(await refused({ id: p.id, channels: ['mastodon'], text: ' ' })).toBe(
      'Write the post first.',
    )
    expect(await refused({ id: p.id, channels: ['mastodon'], text: 'a'.repeat(501) })).toContain(
      'too long',
    )
    const { failed } = await c.ok('posts.reword', { id: p.id, channels: ['x'], text: 'Shorter' })
    expect(failed).toEqual([{ name: 'X', error: 'X does not let Wingpost change a post.' }])
    expect(up.state.edits).toEqual([])
    expect((await words(p.id)).text).toBe('Short')
  })
})

describe('deleting a published post', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Client
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    await connectMastodon(c)
    await connectThreads(c)
    await connectLinkedIn(c)
    await connectTelegram(c)
    await connectDiscord(c)
    await connectInstagram(c)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })
  const upload = (name: string) => uploadPng(c, name)
  const gone = (id: string) =>
    until(async () => (await c.call('posts.get', { id })).error?.code === 'NOT_FOUND', 15_000)
  const deletes = () => up.find((x) => x.method === 'DELETE' || /delete/i.test(x.path))

  test('deleting a published post takes it down on every channel, then removes it from Wingpost', async () => {
    const all = [
      'x',
      'facebook',
      'bluesky',
      'mastodon',
      'threads',
      'linkedin',
      'telegram',
      'discord',
    ]
    const p = await c.ok('posts.save', { channels: all, text: 'Out by mistake', action: 'now' })
    const out = await waitForPost(c, p.id, 'published')
    up.clear()
    // X answers slowly, so the post can be seen meanwhile.
    up.fail['api.x.com/2/tweets/'] = {
      status: 200,
      body: {},
      lost: true,
      hangMs: 1000,
      method: 'DELETE',
    }
    expect(await c.ok('posts.remove', { id: p.id })).toEqual({ ok: true, deleted: false })
    // Kept until it is down everywhere, so nothing gets lost.
    expect((await c.ok('posts.get', { id: p.id })).status).toBe('deleting')
    await gone(p.id)
    const id = (ch: string) => out.targets.find((t: any) => t.channelId === ch).remoteId
    const asked = deletes().map((x) => `${x.host}${x.path}`)
    expect(asked).toEqual(
      expect.arrayContaining([
        `api.x.com/2/tweets/${id('x')}`,
        `graph.facebook.com/v25.0/${id('facebook')}`,
        'pds.example/xrpc/com.atproto.repo.deleteRecord',
        `social.example/api/v1/statuses/${id('mastodon')}`,
        `graph.threads.net/v1.0/${id('threads')}`,
        `api.linkedin.com/rest/posts/${encodeURIComponent(id('linkedin'))}`,
        'api.telegram.org/bot42:tg-secret/deleteMessage',
        `discord.com/api/webhooks/111/dc-secret/messages/${id('discord')}`,
      ]),
    )
    expect(asked).toHaveLength(8)
    const [log] = await c.ok<any[]>('audit.list', { action: 'post.deleted' })
    expect(log.summary).toBe(
      'Took down and deleted the post “Out by mistake” on X, Facebook, Threads, LinkedIn, Bluesky, Mastodon, Telegram, and Discord',
    )
    const [start] = await c.ok<any[]>('audit.list', { action: 'post.takedown' })
    expect(start.summary).toContain('taking it down there first')
  })

  test('a thread is taken down part by part, last part first', async () => {
    const p = await c.ok('posts.save', {
      channels: ['x', 'mastodon'],
      text: 'Part one',
      thread: ['Part two', 'Part three'],
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    const parts = serverDb(s)
      .query('SELECT channel_id, remote_parts FROM post_targets WHERE post_id = ?')
      .all(p.id) as { channel_id: string; remote_parts: string }[]
    up.clear()
    await c.ok('posts.remove', { id: p.id })
    await gone(p.id)
    for (const [ch, path] of [
      ['x', '/2/tweets/'],
      ['mastodon', '/api/v1/statuses/'],
    ]) {
      const ids = JSON.parse(parts.find((r) => r.channel_id === ch)!.remote_parts) as string[]
      expect(ids).toHaveLength(3)
      const asked = deletes()
        .filter((x) => x.path.startsWith(path))
        .map((x) => x.path.slice(path.length))
      expect(asked).toEqual(ids.toReversed())
    }
  })

  test('a Telegram post with several photos and a long text is taken down in full', async () => {
    const a = await upload('one.png')
    const b = await upload('two.png')
    const p = await c.ok('posts.save', {
      channels: ['telegram'],
      text: 'Too long for a caption. '.repeat(60),
      media: [{ id: a.id }, { id: b.id }],
      action: 'now',
    })
    const out = await waitForPost(c, p.id, 'published')
    // Each photo is a message of its own: all are kept, and the link is to the first.
    const ids = out.targets[0].remoteId.split(',')
    expect(ids).toHaveLength(2)
    expect(out.targets[0].remoteUrl).toBe(`https://t.me/mychannel/${ids[0]}`)
    up.clear()
    await c.ok('posts.remove', { id: p.id })
    await gone(p.id)
    const asked = up.find((x) => x.path.endsWith('/deleteMessage'))
    // The text went out after the photos, as a message of its own.
    expect(asked).toHaveLength(3)
    expect(asked.slice(1).map((x) => String(x.body.message_id))).toEqual(ids.toReversed())
    expect(Number(asked[0].body.message_id)).toBeGreaterThan(Number(ids[1]))
    const [log] = await c.ok<any[]>('audit.list', { action: 'post.deleted' })
    expect(log.summary).not.toContain('replaced')
  })

  test('a Telegram post older than 48 hours has its media replaced and its text cleared', async () => {
    const a = await upload('old.png')
    const oldPost = async () => {
      up.state.tgOld = false
      const p = await c.ok('posts.save', {
        channels: ['telegram'],
        text: 'Old photo',
        media: [{ id: a.id }],
        action: 'now',
      })
      const id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
      up.state.tgOld = true
      const db = serverDb(s)
      const at = Date.now() - 3 * 86400_000
      db.run('UPDATE post_targets SET published_at = ? WHERE post_id = ?', [at, p.id])
      db.close()
      return { p, id }
    }
    const { p, id } = await oldPost()
    try {
      up.clear()
      await c.ok('posts.remove', { id: p.id })
      await gone(p.id)
      const [edit] = up.find((x) => x.path.endsWith('/editMessageMedia'))
      expect(edit.body.message_id).toBe(id)
      expect(JSON.parse(edit.body.media)).toEqual({
        type: 'photo',
        media: 'attach://removed',
        caption: 'Removed',
      })
      expect(edit.body.removed).toStartWith('<file removed.png')
      const [log] = await c.ok<any[]>('audit.list', { action: 'post.deleted' })
      expect(log.summary).toContain('replaced with “Removed”')
      // One replaced on an earlier try is done too; one deleted by hand meanwhile was not replaced.
      for (const [description, was] of [
        ['Bad Request: message is not modified', true],
        ['Bad Request: message to edit not found', false],
      ] as const) {
        const again = await oldPost()
        up.fail['/editMessageMedia'] = { status: 400, body: { ok: false, description } }
        await c.ok('posts.remove', { id: again.p.id })
        await gone(again.p.id)
        const [said] = await c.ok<any[]>('audit.list', { action: 'post.deleted' })
        expect(said.summary.includes('replaced')).toBe(was)
      }
    } finally {
      up.state.tgOld = false
    }
  })

  test('an Instagram post says "Take down by hand", with its link, until you say it is done', async () => {
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    try {
      const a = await upload('ig.png')
      const p = await c.ok('posts.save', {
        channels: ['instagram', 'bluesky'],
        text: 'On Instagram',
        media: [{ id: a.id }],
        action: 'now',
      })
      const out = await waitForPost(c, p.id, 'published')
      await c.ok('posts.remove', { id: p.id })
      const stuck = await until(async () => {
        const r = await c.ok('posts.get', { id: p.id })
        return r.targets.every((t: any) => t.takedown !== 'pending') && r
      })
      const ig = stuck.targets.find((t: any) => t.channelId === 'instagram')
      expect(ig).toMatchObject({
        takedown: 'manual',
        error: 'Instagram does not let Wingpost delete posts. Delete it in the Instagram app.',
        remoteUrl: out.targets.find((t: any) => t.channelId === 'instagram').remoteUrl,
      })
      expect(stuck.targets.find((t: any) => t.channelId === 'bluesky').takedown).toBe('done')
      const [log] = await c.ok<any[]>('audit.list', { action: 'post.takedown.failed' })
      // Only where it is still up: Bluesky took it down.
      expect(log.summary).toStartWith(
        'Could not take down the post “On Instagram” on Instagram. Instagram does not let Wingpost delete posts.',
      )
      expect(log.summary).toContain(ig.remoteUrl)
      // Nothing to try again; once deleted there by hand, it is deleted here too.
      expect((await c.call('posts.remove', { id: p.id })).error?.message).toBe(
        'Delete it on Instagram yourself, then say it is done.',
      )
      expect(await c.ok('posts.remove', { id: p.id, byHand: true })).toEqual({
        ok: true,
        deleted: true,
      })
      await gone(p.id)
      const [hand] = await c.ok<any[]>('audit.list', { action: 'post.takedown.hand' })
      expect(hand.summary).toEndWith('was taken down by hand. By hand: Instagram')
    } finally {
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
  })

  test('a post taken down by hand on Instagram stays until it is down on X too', async () => {
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    const answer = Promise.withResolvers<void>()
    try {
      const a = await upload('ig.png')
      const p = await c.ok('posts.save', {
        channels: ['instagram', 'x'],
        text: 'On both',
        media: [{ id: a.id }],
        action: 'now',
      })
      await waitForPost(c, p.id, 'published')
      up.clear()
      up.fail['api.x.com/2/tweets/'] = {
        status: 200,
        body: {},
        lost: true,
        until: answer.promise,
        method: 'DELETE',
      }
      await c.ok('posts.remove', { id: p.id })
      const still = async (channelId: string) =>
        (await c.ok('posts.get', { id: p.id })).targets.find((t: any) => t.channelId === channelId)
          .takedown
      await until(async () => (await still('instagram')) === 'manual')
      const kept = { ok: true, deleted: false }
      expect(await c.ok('posts.remove', { id: p.id, byHand: true })).toEqual(kept)
      // Delete pressed once more meanwhile.
      expect(await c.ok('posts.remove', { id: p.id })).toEqual(kept)
      expect(await still('x')).toBe('pending')
      answer.resolve()
      await gone(p.id)
      expect(deletes()).toHaveLength(1)
    } finally {
      answer.resolve()
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
  })

  test('Instagram through Facebook publishes photos, a carousel and a reel, and takes them down', async () => {
    await connectInstagramFb(c)
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    try {
      const a = await upload('fb-one.png')
      const b = await upload('fb-two.png')
      const v = await uploadMp4(c)
      up.state.igFbContainers.length = 0
      const ids: string[] = []
      for (const media of [[a], [a, b], [v]]) {
        const p = await c.ok('posts.save', {
          channels: ['instagram-fb'],
          text: 'Through Facebook',
          firstComment: '#first',
          media: media.map((m) => ({ id: m.id })),
          action: 'now',
        })
        const out = await waitForPost(c, p.id, 'published')
        expect(out.targets[0].remoteUrl).toBe(
          `https://www.instagram.com/p/${out.targets[0].remoteId}/`,
        )
        ids.push(p.id)
      }
      // Made on Facebook's Graph API, with the Page's token.
      const made = up.state.igFbContainers
      expect(made.map((x) => x.media_type ?? (x.is_carousel_item ? 'ITEM' : 'IMAGE'))).toEqual([
        'IMAGE',
        'ITEM',
        'ITEM',
        'CAROUSEL',
        'REELS',
      ])
      expect(made[0]).toMatchObject({ caption: 'Through Facebook' })
      const comments = up.find((x) => /\/igm\d+\/comments$/.test(x.path))
      expect(comments.map((x) => x.body.message)).toEqual(['#first', '#first', '#first'])
      expect(comments[0].headers.authorization).toBe('Bearer page-token')
      // Deleting takes each down; Meta deletes a carousel whole, and the comment with the post.
      up.clear()
      for (const id of ids) await c.ok('posts.remove', { id })
      for (const id of ids) await gone(id)
      expect(deletes().map((x) => x.path)).toEqual(
        expect.arrayContaining([expect.stringMatching(/^\/v25\.0\/igm\d+$/)]),
      )
      expect(deletes()).toHaveLength(3)
    } finally {
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
  })

  test('if one channel fails, the post stays in Wingpost, and Try again finishes the job', async () => {
    const p = await c.ok('posts.save', {
      channels: ['x', 'mastodon'],
      text: 'Hard to remove',
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    up.fail['social.example/api/v1/statuses/'] = {
      status: 403,
      body: { error: 'This action is not allowed' },
      method: 'DELETE',
    }
    await c.ok('posts.remove', { id: p.id })
    const stuck = await until(async () => {
      const r = await c.ok('posts.get', { id: p.id })
      return r.targets.every((t: any) => t.takedown !== 'pending') && r
    })
    expect(stuck.status).toBe('deleting')
    const on = (ch: string) => stuck.targets.find((t: any) => t.channelId === ch)
    expect(on('x').takedown).toBe('done')
    expect(on('mastodon').takedown).toBe('failed')
    expect(on('mastodon').error).toContain('This action is not allowed')
    // Not editable meanwhile.
    expect(
      (await c.call('posts.save', { id: p.id, channels: ['x'], text: 'New', action: 'now' })).error
        ?.message,
    ).toBe('This post is being deleted.')
    up.clear()
    expect((await c.ok('posts.remove', { id: p.id })).deleted).toBe(false)
    await gone(p.id)
    // Only Mastodon is asked again.
    expect(deletes().map((x) => x.host)).toEqual(['social.example'])
  })

  test('a post you already deleted on its channels is deleted in Wingpost too', async () => {
    const p = await c.ok('posts.save', {
      channels: ['x', 'facebook', 'mastodon', 'linkedin', 'telegram', 'discord'],
      text: 'Deleted there by hand',
      action: 'now',
    })
    const out = await waitForPost(c, p.id, 'published')
    const id = (ch: string) => out.targets.find((t: any) => t.channelId === ch).remoteId
    const noObject = { error: { message: 'Object does not exist', code: 100, error_subcode: 33 } }
    for (const [at, status, body] of [
      ['api.x.com/2/tweets/', 404, { title: 'Not Found Error' }],
      [`graph.facebook.com/v25.0/${id('facebook')}`, 400, noObject],
      ['social.example/api/v1/statuses/', 404, { error: 'Record not found' }],
      ['api.linkedin.com/rest/posts/', 404, { code: 'NOT_FOUND' }],
      [
        '/deleteMessage',
        400,
        { ok: false, description: 'Bad Request: message to delete not found' },
      ],
      ['/dc-secret/messages/', 404, { code: 10008, message: 'Unknown Message' }],
    ] as const)
      up.fail[at] = { status, body, times: 9 }
    try {
      await c.ok('posts.remove', { id: p.id })
      await gone(p.id)
      for (const ch of await c.ok<any[]>('channels.list')) expect(ch.status).not.toBe('expired')
    } finally {
      for (const k of Object.keys(up.fail)) delete up.fail[k]
    }
  })

  test('a Discord post whose webhook was deleted stays in Wingpost, which asks for a new one', async () => {
    const p = await c.ok('posts.save', { channels: ['discord'], text: 'Still up', action: 'now' })
    await waitForPost(c, p.id, 'published')
    const q = await c.ok('posts.save', { channels: ['discord'], text: 'Kept', action: 'now' })
    await waitForPost(c, q.id, 'published')
    up.fail['/dc-secret/messages/'] = {
      status: 404,
      body: { message: 'Unknown Webhook', code: 10015 },
      times: 9,
    }
    try {
      await c.ok('posts.remove', { id: p.id })
      const failed = await until(async () => {
        const [t] = (await c.ok('posts.get', { id: p.id })).targets
        return t.takedown === 'failed' && t
      })
      expect(failed.error).toBe(
        'Discord says this webhook no longer exists. Paste a new webhook URL.',
      )
      const discord = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'discord')
      expect(discord.status).toBe('expired')
    } finally {
      delete up.fail['/dc-secret/messages/']
      await connectDiscord(c)
    }
    // With the new one it goes on by itself.
    await gone(p.id)
    // Only that one: the others there are not touched.
    const kept = await c.ok('posts.get', { id: q.id })
    expect([kept.status, kept.targets[0].takedown]).toEqual(['published', null])
  })

  test('a Facebook post that Facebook says it cannot find, but still shows, is not counted as taken down', async () => {
    const p = await c.ok('posts.save', { channels: ['facebook'], text: 'Still up', action: 'now' })
    const id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    // Facebook answers "not found" for a post this login may not delete, too.
    up.fail[`graph.facebook.com/v25.0/${id}`] = {
      status: 400,
      body: { error: { message: 'Unsupported delete request', code: 100, error_subcode: 33 } },
      method: 'DELETE',
      times: 9,
    }
    // Reading it back fails: unknown, so not done either.
    up.fail[`facebook.com/v25.0/${id}`] = {
      status: 400,
      body: { error: { message: 'Permissions error', code: 200 } },
      method: 'GET',
      times: 9,
    }
    await c.ok('posts.remove', { id: p.id })
    const failed = async () => {
      const r = await c.ok('posts.get', { id: p.id })
      return r.targets[0].takedown === 'failed' && r.targets[0]
    }
    expect((await until(failed, 20_000)).error).toContain('Permissions error')
    // Read back fine: it is still there, so it says Facebook would not delete it.
    up.fail[`facebook.com/v25.0/${id}`] = { status: 200, body: { id }, method: 'GET', times: 9 }
    await c.ok('posts.remove', { id: p.id })
    const still = await until(async () => {
      const t = await failed()
      return t && t.error.includes('would not delete') && t
    })
    expect(still.error).toContain('Facebook would not delete it')
    expect((await c.ok('posts.get', { id: p.id })).status).toBe('deleting')
    // Facebook lets it go now: Try again finishes.
    delete up.fail[`graph.facebook.com/v25.0/${id}`]
    delete up.fail[`facebook.com/v25.0/${id}`]
    await c.ok('posts.remove', { id: p.id })
    await gone(p.id)
  })

  test('removing a channel where the post had failed leaves it being deleted, not published again', async () => {
    up.fail['social.example/api/v1/statuses'] = {
      status: 422,
      body: { error: 'Validation failed' },
      method: 'POST',
    }
    const p = await c.ok('posts.save', {
      channels: ['x', 'mastodon'],
      text: 'Half out',
      action: 'now',
    })
    await waitForPost(c, p.id, 'failed')
    delete up.fail['social.example/api/v1/statuses']
    // X will not delete it for now.
    up.fail['api.x.com/2/tweets/'] = {
      status: 403,
      body: { title: 'Forbidden', detail: 'Not allowed' },
      method: 'DELETE',
    }
    await c.ok('posts.remove', { id: p.id })
    const onX = async () =>
      (await c.ok('posts.get', { id: p.id })).targets.find((t: any) => t.channelId === 'x')
    await until(async () => (await onX()).takedown === 'failed')
    await c.ok('channels.remove', { id: 'mastodon' })
    const r = await c.ok('posts.get', { id: p.id })
    expect(r.status).toBe('deleting')
    expect(r.targets.map((t: any) => [t.channelId, t.takedown])).toEqual([['x', 'failed']])
    delete up.fail['api.x.com/2/tweets/']
    await c.ok('posts.remove', { id: p.id })
    await gone(p.id)
    await connectMastodon(c)
  })

  test('the job finishes after a restart part way through', async () => {
    const p = await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Down after a restart',
      thread: ['Second part'],
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    // The second X delete never answers: the server stops while it waits.
    up.fail['api.x.com/2/tweets/'] = {
      status: 200,
      body: {},
      method: 'DELETE',
      after: 1,
      hangMs: 30_000,
    }
    up.clear()
    await c.ok('posts.remove', { id: p.id })
    await until(async () => up.find((x) => x.method === 'DELETE').length === 2)
    await s.stop(true)
    delete up.fail['api.x.com/2/tweets/']
    s = await startServer({ upstream: up.url, dataDir: s.dataDir })
    c = await signIn(s, 'full', 'Laptop')
    await gone(p.id)
    // The part taken down before the stop is not asked again.
    const x = up.find((r) => r.method === 'DELETE').map((r) => r.path)
    expect(new Set(x).size).toBe(2)
    expect(x).toHaveLength(3)
  })

  test('Draft access cannot delete a published post', async () => {
    const p = await c.ok('posts.save', { channels: ['bluesky'], text: 'Mine', action: 'now' })
    await waitForPost(c, p.id, 'published')
    const drafter = await signIn(s, 'draft')
    expect((await drafter.call('posts.remove', { id: p.id })).error?.message).toBe(
      'Draft access can only delete drafts.',
    )
    expect((await c.ok('posts.get', { id: p.id })).status).toBe('published')
  })
})

describe('Facebook after a permission left off or a Page picked back', () => {
  /** A server of its own, with every channel connected (Facebook posting as My Page). */
  async function fresh(setup?: (up: ReturnType<typeof startUpstream>) => void) {
    const up = startUpstream()
    setup?.(up)
    const s = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    const c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    return { up, c, stop: async () => (await s.stop(), void up.stop()) }
  }

  test('a Facebook thread without the permission to comment is refused before its first part goes out', async () => {
    // pages_manage_engagement (thread parts and the first comment) unticked in Facebook's dialog.
    const { c, stop } = await fresh((up) => {
      up.state.fbDeclined = ['pages_manage_engagement']
    })
    try {
      const fb = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook')
      expect(fb.permissions.find((p: any) => p.id === 'pages_manage_engagement').granted).toBe(
        false,
      )
      // Facebook would take the post and refuse every comment under it: half a thread goes out.
      const { problems } = await c.ok('posts.check', {
        channels: ['facebook'],
        text: 'Part one',
        thread: ['Part two'],
        action: 'now',
      })
      expect(problems).toEqual([
        'Facebook was not given pages_manage_engagement. Connect it again and allow every permission it asks for.',
      ])
    } finally {
      await stop()
    }
  })

  test('a Facebook thread stopped partway goes on after picking another Page and back', async () => {
    const { up, c, stop } = await fresh()
    try {
      // Part two is refused once: part one is out, the post fails until Retry.
      up.fail['graph.facebook.com/v25.0/555_'] = {
        status: 400,
        method: 'POST',
        body: { error: { message: '(#100) Invalid parameter', type: 'OAuthException', code: 100 } },
        times: 1,
      }
      const p = await c.ok('posts.save', {
        channels: ['facebook'],
        text: 'Part one',
        thread: ['Part two'],
        action: 'now',
      })
      const failed = await waitForPost(c, p.id, 'failed')
      expect(failed.targets[0].error).toContain('Part 2 of 2 failed (part 1 is out)')
      // Side Page picked by mistake, then My Page again: the channel posts as the same Page.
      await c.ok('channels.choose', { id: 'facebook', accountId: '777' })
      await c.ok('channels.choose', { id: 'facebook', accountId: '555' })
      up.clear()
      await c.ok('posts.retry', { id: p.id })
      const done = await waitForPost(c, p.id, 'published')
      // The rest of the thread goes under the post, as My Page.
      expect(up.find((x) => x.method === 'POST' && x.path.endsWith('/comments'))).toHaveLength(1)
      expect(done.targets[0].remoteUrl).toStartWith('https://www.facebook.com/555/posts/')
    } finally {
      await stop()
    }
  })

  test('a post that waited its turn while another Page was picked can still be deleted from that Page', async () => {
    const { up, c, stop } = await fresh()
    try {
      const release = Promise.withResolvers<void>()
      up.fail['/555/feed'] = { status: 200, body: {}, lost: true, until: release.promise }
      const post = (text: string) =>
        c.ok('posts.save', { channels: ['facebook'], text, action: 'now' })
      const first = await post('Slow first')
      await until(async () => up.seen.some((x) => x.path.endsWith('/555/feed')))
      const behind = await post('Behind it')
      await waitForPost(c, behind.id, 'publishing')
      await c.ok('channels.choose', { id: 'facebook', accountId: '777' })
      release.resolve()
      await waitForPost(c, first.id, 'published')
      const { remoteId } = (await waitForPost(c, behind.id, 'published')).targets[0]
      expect(up.find((x) => x.path.endsWith('/777/feed'))).toHaveLength(1)
      await c.ok('posts.remove', { id: behind.id })
      await until(async () =>
        up.seen.some((x) => x.method === 'DELETE' && x.path.endsWith(`/${remoteId}`)),
      )
    } finally {
      await stop()
    }
  })
})

describe('posting times after a post went out on some channels', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Awaited<ReturnType<typeof signIn>>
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
  const hm = (ms: number) => new Date(ms).toISOString().slice(11, 16)
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)

  test("a post already out on X does not take X's posting time when it goes again to Bluesky", async () => {
    await c.ok('settings.saveGeneral', { timezone: 'UTC' })
    const slot = hm(Date.now() + 2 * 3600_000)
    await c.ok('channels.setPostingTimes', { id: 'x', times: [slot] })
    await c.ok('channels.setPostingTimes', { id: 'bluesky', times: [slot] })
    // Out on X, refused by Bluesky.
    up.fail['com.atproto.repo.createRecord'] = { status: 400, body: { error: 'Nope' }, times: 1 }
    const p = await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Out on X only',
      action: 'now',
    })
    const failed = await waitForPost(c, p.id, 'failed')
    expect(failed.targets.find((t: any) => t.channelId === 'x').status).toBe('published')
    // Add to queue: it goes again to Bluesky only, at Bluesky's next posting time.
    const again = await c.ok('posts.save', {
      id: p.id,
      channels: ['x', 'bluesky'],
      text: 'Out on X only',
      action: 'queue',
      updatedAt: failed.updatedAt,
    })
    const at = +new Date(again.scheduledAt)
    expect(hm(at)).toBe(slot)
    // Nothing goes to X then, so that time is still free for X.
    const open = (await c.ok('posts.openTimes', { dates: [day(at)], channels: ['x'] }))[day(at)]
    expect(open).toMatchObject([{ time: slot, channels: ['x'] }])
    expect(+(await c.ok('posts.nextSlot', { channels: ['x'] })).at).toBe(at)
    const q = await c.ok('posts.save', { channels: ['x'], text: 'X next', action: 'queue' })
    expect(+new Date(q.scheduledAt)).toBe(at)
  })
})

describe('LinkedIn photos and a deleted post', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Awaited<ReturnType<typeof signIn>>
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    await connectLinkedIn(c)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  test('a LinkedIn post deleted before its first comment goes out says so, and is not tried again', async () => {
    // LinkedIn answers a comment on a post that is gone with 404.
    up.fail['api.linkedin.com/v2/socialActions/'] = {
      status: 404,
      method: 'POST',
      body: { status: 404, code: 'NOT_FOUND', message: 'Not Found' },
    }
    try {
      const p = await c.ok('posts.save', {
        channels: ['linkedin'],
        text: 'Main post',
        firstComment: 'Link in the comments',
        action: 'now',
      })
      const failed = await waitForPost(c, p.id, 'failed')
      expect(failed.targets[0].error).toBe(
        'The post was deleted on LinkedIn, so the rest has nothing to go under. Take LinkedIn off this post, or delete the post.',
      )
      await c.ok('posts.remove', { id: p.id })
    } finally {
      delete up.fail['api.linkedin.com/v2/socialActions/']
    }
  })

  test('when only the first comment on LinkedIn fails, Retry sends the comment and not the post again', async () => {
    up.fail['api.linkedin.com/v2/socialActions/'] = {
      status: 403,
      method: 'POST',
      body: { status: 403, code: 'ACCESS_DENIED', message: 'Not now' },
    }
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['linkedin'],
      text: 'Post once',
      firstComment: 'Comment later',
      action: 'now',
    })
    const failed = await waitForPost(c, p.id, 'failed')
    expect(failed.targets[0].error).toContain('The first comment failed (the post is out)')
    await c.ok('posts.retry', { id: p.id })
    const done = await waitForPost(c, p.id, 'published')
    expect(done.targets[0].remoteId).toBe(failed.targets[0].remoteId)
    const to = (path: string) => up.find((x) => x.method === 'POST' && x.path.startsWith(path))
    expect(to('/rest/posts')).toHaveLength(1)
    expect(to('/v2/socialActions/')).toHaveLength(2)
  })

  test('a 24-megapixel camera photo goes to LinkedIn at full size, as LinkedIn takes up to 36 megapixels', async () => {
    // A Nikon Z6 photo: 6048 x 4024, 24.3 megapixels, well under LinkedIn's 36,152,320 pixels.
    const big = await addFile(c, photo(6048, 4024, false, true), 'camera.png')
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['linkedin'],
      text: 'Sharp',
      media: [{ id: big.id }],
      action: 'now',
    })
    await waitForPost(c, p.id, 'published', 30_000)
    const put = up.find((x) => x.method === 'PUT' && x.path.startsWith('/dms-uploads/'))[0]
    expect((await new Bun.Image(put.body).metadata()).width).toBe(6048)
  })
})

describe('a Threads part deleted', () => {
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

  test('a thread whose second part was deleted on Threads says the second part is gone, not the post', async () => {
    // Parts 1 and 2 go out (container and publish each); part 3's container answers that the post
    // it replies to (part 2) is gone, in Meta's words.
    up.fail['graph.threads.net/v1.0/77/threads'] = {
      status: 400,
      method: 'POST',
      after: 4,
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
        thread: ['Second part', 'Third part'],
        action: 'now',
      })
      const failed = await waitForPost(c, p.id, 'failed')
      const error: string = failed.targets[0].error
      // The main post is still on Threads: only part 2 was deleted.
      expect(error).toContain('Part 2 was deleted on Threads')
    } finally {
      delete up.fail['graph.threads.net/v1.0/77/threads']
    }
  })
})

describe('deleting a post while a platform is down, signed out or never answered', () => {
  const gone = (id: string) =>
    until(async () => (await c.call('posts.get', { id })).error?.code === 'NOT_FOUND', 15_000)
  const settled = (id: string) =>
    until(async () => {
      const [t] = (await c.ok('posts.get', { id })).targets
      return t.takedown !== 'pending' && t
    }, 30_000)
  const out = async (channel: string, text: string) => {
    const p = await c.ok('posts.save', { channels: [channel], text, action: 'now' })
    await waitForPost(c, p.id, 'published')
    up.clear()
    return p.id as string
  }
  const deletes = () => up.find((x) => x.method === 'DELETE' || /delete/i.test(x.path))

  test('a platform down for a moment is asked again by itself, no sooner than it says', async () => {
    const id = await out('x', 'Down for a moment')
    const x = { body: { title: 'Try later' }, method: 'DELETE' }
    up.fail['api.x.com/2/tweets/'] = { ...x, status: 503, times: 2 }
    await c.ok('posts.remove', { id })
    await gone(id)
    expect(deletes()).toHaveLength(3)
    const busy = await out('x', 'Busy for two seconds')
    up.fail['api.x.com/2/tweets/'] = {
      ...x,
      status: 429,
      headers: { 'retry-after': '2' },
      times: 1,
    }
    await c.ok('posts.remove', { id: busy })
    await gone(busy)
    const [first, second, ...more] = deletes()
    expect(second.at - first.at).toBeGreaterThan(1900)
    expect(more).toEqual([])
  })

  test('a platform that stays down is given up on after a while, and Try again finishes it', async () => {
    const other = await out('x', 'Stays where it is')
    const id = await out('x', 'Down all day')
    up.fail['api.x.com/2/tweets/'] = {
      status: 503,
      body: { title: 'Down' },
      method: 'DELETE',
      times: 99,
    }
    await c.ok('posts.remove', { id })
    expect(await settled(id)).toMatchObject({
      takedown: 'failed',
      error: expect.stringContaining('Down'),
    })
    expect(deletes()).toHaveLength(8)
    delete up.fail['api.x.com/2/tweets/']
    await c.ok('posts.remove', { id })
    const [log] = await c.ok<any[]>('audit.list', { action: 'post.takedown.retry' })
    expect(log.summary).toContain('Again: X')
    await gone(id)
    expect((await c.ok('posts.get', { id: other })).targets[0].takedown).toBeNull()
  })

  test('a channel signed out meanwhile says to reconnect, and the post is deleted once it is', async () => {
    const id = await out('bluesky', 'Signed out before deleting')
    up.fail['com.atproto.server.'] = {
      status: 401,
      body: { error: 'AuthenticationRequired' },
      times: 99,
    }
    up.fail['com.atproto.repo.deleteRecord'] = {
      status: 401,
      body: { error: 'ExpiredToken' },
      times: 99,
    }
    await c.ok('posts.remove', { id })
    expect((await settled(id)).takedown).toBe('failed')
    const { channels } = await c.ok('state')
    expect(channels.find((x: any) => x.id === 'bluesky').status).toBe('expired')
    delete up.fail['com.atproto.server.']
    delete up.fail['com.atproto.repo.deleteRecord']
    await connectAll(c)
    await gone(id)
  })

  test('a post the platform never answered for says to look there yourself', async () => {
    up.state.behind = true // X does not list the post yet
    up.fail['api.x.com/2/tweets'] = {
      status: 0,
      body: null,
      method: 'POST',
      lost: true,
      hangMs: 3000,
      times: 1,
    }
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Out or not?', action: 'now' })
    await waitForPost(c, p.id, 'failed')
    await c.ok('posts.remove', { id: p.id })
    expect(await settled(p.id)).toMatchObject({
      takedown: 'manual',
      error: 'Wingpost cannot tell whether the post is out. If you see it on X, delete it there.',
    })
    up.state.behind = false
    expect((await c.ok('posts.remove', { id: p.id, byHand: true })).deleted).toBe(true)
  })

  test.each([
    ['x', 'api.x.com/2/tweets'],
    ['facebook', '/555/feed'],
    ['threads', 'threads_publish'],
  ])(
    'a post %s never answered for is found and taken down once it is listed there',
    async (channel, call) => {
      if (channel === 'threads') await connectThreads(c)
      up.clear()
      up.state.behind = true
      up.fail[call] = {
        status: 0,
        body: null,
        method: 'POST',
        lost: true,
        hangMs: 3000,
        times: 1,
      }
      const text = `Out there on ${channel}`
      const p = await c.ok('posts.save', { channels: [channel], text, action: 'now' })
      expect((await waitForPost(c, p.id, 'failed')).failReason).toContain('Not sure')
      up.state.behind = false
      // Down for a moment as it is looked for: that is no reason to leave it to you.
      if (channel === 'x') up.fail['/tweets'] = { status: 503, body: {}, method: 'GET', times: 2 }
      await c.ok('posts.remove', { id: p.id })
      await gone(p.id)
      expect(up.find((x) => x.method === 'DELETE')).toHaveLength(1)
    },
  )
})
