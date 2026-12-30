// Posts when something goes wrong: lost answers, rate limits, outages, crashes and restarts.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import {
  connectAll,
  connectDiscord,
  connectLinkedIn,
  connectMastodon,
  connectTelegram,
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
      // Meta switches off an app nobody used for 90 days, or one it has questions about: signing in
      // again is not enough then.
      for (const [code, message, says] of [
        [
          200,
          'API access deactivated. To reactivate, go to the app dashboard.',
          'Meta has switched off your app. Open it at developers.facebook.com/apps and do what Meta asks there. Reconnect Facebook.',
        ],
        [
          190,
          'Error validating application. Application has been deleted.',
          'Your Meta app was deleted. Make a new one, as the setup guide shows, and paste its keys.',
        ],
      ] as const) {
        await connectAll(c2)
        up2.fail['graph.facebook.com/v25.0/555/feed'] = {
          status: 400,
          body: { error: { message, type: 'OAuthException', code } },
          method: 'POST',
          times: 1,
        }
        const no = await c2.ok('posts.save', { channels: ['facebook'], text: says, action: 'now' })
        expect((await waitForPost(c2, no.id, 'failed')).targets[0].error).toBe(says)
        const page = (await c2.ok('channels.list')).find((x: any) => x.id === 'facebook')
        expect(page.status).toBe('expired')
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
