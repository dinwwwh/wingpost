// Posts a platform refuses or answers oddly: what the person is told, and what is sent again.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import {
  type Client,
  connectAll,
  connectDiscord,
  connectInstagram,
  connectLinkedIn,
  connectMastodon,
  connectThreads,
  photo,
  type Server,
  signIn,
  startServer,
  until,
  upload as addFile,
  uploadMp4,
  uploadPng,
  waitForPost,
  WEBP,
} from './harness'
import { startUpstream } from './upstream'

describe('a failed Instagram, Threads or LinkedIn post says what failed', () => {
  let s2: Server
  let c2: Awaited<ReturnType<typeof signIn>>
  let up: ReturnType<typeof startUpstream>
  beforeAll(async () => {
    up = startUpstream()
    up.state.behind = true // a post whose answer was lost stays unknown
    s2 = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    c2 = await signIn(s2, 'full', 'Laptop')
    await connectInstagram(c2)
    await connectThreads(c2)
    await connectLinkedIn(c2)
    await c2.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  })
  afterAll(async () => {
    await s2.stop()
    void up.stop()
  })
  const failed = (id: string) =>
    until(async () => {
      const x = await c2.ok('posts.get', { id })
      return x.status === 'failed' && x
    })
  // Each test sets one failure on the mock and takes it off after.
  const failing = async (key: string, f: (typeof up.fail)[string], run: () => Promise<void>) => {
    up.fail[key] = f
    try {
      await run()
    } finally {
      delete up.fail[key]
    }
  }

  test.each([
    ['could not download', 'FAILED_DOWNLOADING_VIDEO', 'it could not download the file from this'],
    ['fails without a reason', 'UNKNOWN', 'Meta gives no reason.'],
  ])('a video Threads %s says so in words, and is tried again', async (_, error_message, said) => {
    const v = await uploadMp4(c2)
    await failing(
      'graph.threads.net/v1.0/tc',
      {
        status: 200,
        body: { id: 'x', status: 'ERROR', error_message },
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
        })
        expect(t.targets[0].error).toContain(`Threads could not use clip.mp4: ${said}`)
        // The next try finds the video.
        await waitForPost(c2, p.id, 'published')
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
          "Threads could not use beach.png: it could not download the file from this server. Check that its address is open to the internet, with no sign-in page or bot check (Cloudflare's Bot Fight Mode) in the way. Or save storage in Settings, Backup: it is then downloaded from there.",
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

  test('a refusal whose words say nothing shows its number, to look it up', async () => {
    const img = await addFile(c2, photo(40, 40), 'sq.png')
    const error = { message: 'Invalid parameter', code: 100, error_subcode: 2207999 }
    await failing(
      'graph.instagram.com/v26.0/88/media_publish',
      { status: 400, method: 'POST', times: 1, body: { error } },
      async () => {
        const p = await c2.ok('posts.save', {
          channels: ['instagram'],
          text: 'Photo',
          media: [{ id: img.id }],
          action: 'now',
        })
        expect((await failed(p.id)).targets[0].error).toBe(
          "Instagram post failed (400): Invalid parameter (Meta's number 100/2207999)",
        )
      },
    )
  })

  test('a video Instagram refuses with only "Fatal" says what to do', async () => {
    const v = await uploadMp4(c2)
    await failing(
      'graph.instagram.com/v26.0/88/media_publish',
      {
        status: 400,
        method: 'POST',
        times: 1,
        body: { error: { message: 'Fatal', code: -1, error_subcode: 2207085 } },
      },
      async () => {
        const p = await c2.ok('posts.save', {
          channels: ['instagram'],
          text: 'Clip',
          media: [{ id: v.id }],
          action: 'now',
        })
        expect((await failed(p.id)).targets[0].error).toBe(
          'Instagram post failed: Instagram gives no reason. Save the video again as MP4 (H.264, 25 Mbps at most) and replace it, or post it in the Instagram app.',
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
          expect(err).toContain('If you see it on Instagram, mark it as published.')
        },
      )
    },
  )

  test('an Instagram account that is restricted or not reachable says what to do in the apps', async () => {
    const img = await addFile(c2, photo(40, 40), 'held.png')
    const post = {
      channels: ['instagram'],
      text: 'Photo',
      media: [{ id: img.id }],
      action: 'now',
    }
    for (const [error, said] of [
      [
        {
          message: "Unsupported post request. Object with ID '178414' does not exist.",
          type: 'GraphMethodException',
          code: 100,
          error_subcode: 33,
        },
        'Instagram does not let Wingpost post to this account. Open the Instagram app, and your Page in the Facebook app if it has one: they may ask you to confirm who you are, or to connect the two again. Then try again.',
      ],
      [
        { message: 'User is unavailable', code: 25, error_subcode: 2207050 },
        'Instagram upload of held.png failed: Instagram has restricted this account. Open the Instagram app and do what it asks, then try again.',
      ],
      // About the post, not a permission that is missing: connecting again would not help.
      [
        {
          message: 'The user anna cannot be tagged on this media.',
          code: 210,
          error_subcode: 2207066,
        },
        'Instagram upload of held.png failed (400): The user anna cannot be tagged on this media.',
      ],
    ] as const)
      await failing(
        'graph.instagram.com/v26.0/',
        { status: 400, method: 'POST', body: { error } },
        async () => {
          const p = await c2.ok('posts.save', post)
          expect((await failed(p.id)).targets[0].error).toBe(said)
          await c2.ok('posts.remove', { id: p.id })
        },
      )
  })

  test('a first comment Instagram refuses says when its many hashtags may be why', async () => {
    const img = await addFile(c2, photo(40, 40), 'tags.png')
    const error = { message: 'Invalid parameter', type: 'OAuthException', code: 100 }
    await failing(
      'graph.instagram.com/v26.0/ig',
      { status: 400, method: 'POST', times: 2, body: { error } },
      async () => {
        const why = async (firstComment: string) => {
          const p = await c2.ok('posts.save', {
            channels: ['instagram'],
            text: 'Photo',
            firstComment,
            media: [{ id: img.id }],
            action: 'now',
          })
          return (await failed(p.id)).targets[0].error
        }
        expect(await why('#a #b #c #d #e #f')).toContain(
          "Invalid parameter. It may be the 6 hashtags: Instagram's own app takes at most 5.",
        )
        expect(await why('#a #b #c #d #e')).not.toContain('hashtags')
      },
    )
  })

  test('an Instagram post thrown away because Meta wants something of you says where to look', async () => {
    const img = await addFile(c2, photo(40, 40), 'sq.png')
    const message = "Unsupported post request. Object with ID '17900000000' does not exist."
    const error = { message, type: 'GraphMethodException', code: 100, error_subcode: 33 }
    await failing(
      'graph.instagram.com/v26.0/88/media_publish',
      { status: 400, method: 'POST', body: { error } },
      async () => {
        const p = await c2.ok('posts.save', {
          channels: ['instagram'],
          text: 'Photo',
          media: [{ id: img.id }],
          action: 'now',
        })
        expect((await failed(p.id)).targets[0].error).toBe(
          'Instagram post failed: Instagram did not keep what it was just given. See in the Facebook and Instagram apps whether Meta asks something of you, do that, then use Retry.',
        )
      },
    )
  })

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

  test('an empty answer from mastodon to a new post has it looked for there, and it goes out once', async () => {
    const key = 'social.example/api/v1/statuses'
    const made = (text: string) =>
      [...up5.state.mastoStatuses.values()].filter((x) => x.status === text)
    // Once the post was made all the same, once it was not.
    for (const done of [true, false]) {
      up5.fail[key] = { status: 200, body: '', method: 'POST', times: 1, done }
      const text = `Empty, ${done ? 'made' : 'not made'}`
      const p = await c5.ok('posts.save', { channels: ['mastodon'], text, action: 'now' })
      const [t] = (await settled(p.id)).targets
      expect(t).toMatchObject({ status: 'published', error: null })
      expect(made(text).map((x) => x.id)).toEqual([t.remoteId])
    }
  })

  test.each([
    ['facebook', '/555/photos'],
    ['bluesky', 'repo.uploadBlob'],
    ['mastodon', 'api/v2/media'],
    ['threads', '/threads'],
  ])(
    'an upload %s answers with nothing is sent again: no post goes out without its photo',
    async (channel, key) => {
      // Threads fetches photos from a public address, which this server has not: words only.
      const media =
        channel === 'threads' ? [] : [{ id: (await uploadPng(c5, `${channel}.png`)).id }]
      up5.fail[key] = { status: 200, body: '', method: 'POST', times: 1 }
      up5.clear()
      const p = await c5.ok('posts.save', {
        channels: [channel],
        text: 'Shown',
        media,
        action: 'now',
      })
      expect((await settled(p.id)).targets[0]).toMatchObject({ status: 'published', error: null })
      expect(up5.find((x) => x.method === 'POST' && x.path.endsWith(key))).toHaveLength(2)
    },
  )

  test('a Facebook Page that is gone says so, and what to look at', async () => {
    const key = 'graph.facebook.com/v25.0/555/feed'
    const message = "Unsupported post request. Object with ID '555' does not exist."
    const error = { message, type: 'GraphMethodException', code: 100, error_subcode: 33 }
    up5.fail[key] = { status: 400, body: { error }, method: 'POST' }
    try {
      const p = await c5.ok('posts.save', { channels: ['facebook'], text: 'Hello', action: 'now' })
      const [t] = (await settled(p.id)).targets
      expect(t.status).toBe('failed')
      expect(t.error).toMatch(
        /^Facebook does not let Wingpost use the Page \w.+ Look at the Page on Facebook, then reconnect Facebook\.$/,
      )
    } finally {
      delete up5.fail[key]
    }
  })

  test('a Facebook video links to its post, though Facebook once does not say how it is doing', async () => {
    const media = [{ id: (await uploadMp4(c5)).id }]
    const key = 'graph.facebook.com/v25.0/v'
    up5.fail[key] = { status: 500, body: {}, method: 'GET', times: 1 }
    const p = await c5.ok('posts.save', {
      channels: ['facebook'],
      text: 'A clip',
      media,
      action: 'now',
    })
    const [t] = (await settled(p.id)).targets
    expect(up5.fail[key].times).toBe(0)
    expect(t.remoteId).toMatch(/^555_\d+$/)
  })

  test('a Facebook answer cut short is not taken as a failure to send again', async () => {
    const key = 'graph.facebook.com/v25.0/555/feed'
    up5.fail[key] = { status: 200, body: '{"id":"555_', method: 'POST', times: 1 }
    up5.clear()
    try {
      const p = await c5.ok('posts.save', { channels: ['facebook'], text: 'Cut', action: 'now' })
      expect((await settled(p.id)).targets[0].error).toBe(
        'Facebook: the answer could not be read. Not sure Facebook got the post. If you see it on Facebook, mark it as published. If not, use Retry.',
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
          `${name} post failed (500): An unexpected error has occurred. Please retry your request later. Not sure ${name} got the post. If you see it on ${name}, mark it as published. If not, use Retry.`,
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

  test('a permission taken away on Threads, or an account it restricted, says what to do', async () => {
    const message = '(#10) Application does not have permission for this action'
    const at = 'graph.threads.net/v1.0/77/threads'
    for (const [error, said] of [
      [{ message, type: 'THApiException', code: 10 }, `${message}. Reconnect Threads.`],
      [
        { message: 'Restricted', code: 25, error_subcode: 4279013 },
        'Threads has restricted this account. Open the Threads app and do what it asks, then try again.',
      ],
    ] as const)
      try {
        up5.fail[at] = { status: 403, method: 'POST', body: { error } }
        const p = await c5.ok('posts.save', { channels: ['threads'], text: 'Hi', action: 'now' })
        expect((await settled(p.id)).targets[0].error).toEndWith(said)
      } finally {
        delete up5.fail[at]
      }
  })

  test('a post that may be out, on an account signed out meanwhile, says so and asks to reconnect', async () => {
    after['/555/feed'] = { status: 500, body: { error: { message: 'Oops', code: 1 } }, times: 1 }
    const read = 'graph.facebook.com/v25.0/555/feed'
    up5.fail[read] = {
      status: 400,
      method: 'GET',
      times: 9,
      body: {
        error: { message: 'Checkpoint', type: 'OAuthException', code: 190, error_subcode: 459 },
      },
    }
    try {
      const p = await c5.ok('posts.save', { channels: ['facebook'], text: 'Out?', action: 'now' })
      const { error } = (await settled(p.id)).targets[0]
      expect(error).toContain('Meta asks something of you first: sign in at facebook.com')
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

  test.each([
    ['made', 2],
    ['published', 3],
  ])(
    'a Threads post deleted before the rest of its thread is %s says so, and is not tried again',
    async (_, after) => {
      // Part 1's container and publish go through; part 2 answers to a post that is gone, in
      // Meta's words (the same answer the Facebook test uses).
      up.fail['graph.threads.net/v1.0/77/threads'] = {
        status: 400,
        method: 'POST',
        after,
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
    },
  )

  test.each([
    ['', 'https://example.com/new', 'threads_publish'],
    [' to a post it quotes', 'https://www.threads.com/@ana/post/Dq1', 'threads'],
  ])(
    'a post whose link%s Threads refuses is tried again later, as that passes',
    async (_, link, path) => {
      const call = `graph.threads.net/v1.0/77/${path}`
      const out = up.state.thPosts.length
      up.fail[call] = {
        status: 400,
        method: 'POST',
        times: 1,
        body: {
          error: {
            message: 'Fatal',
            code: -1,
            error_subcode: 4279047,
            is_transient: false,
            error_user_title: 'Invalid Link Attachment',
            error_user_msg: "The post you're trying to publish has an invalid link attachment.",
          },
        },
      }
      try {
        const text = `Out today: ${link}`
        const { id } = await c.ok('posts.save', { channels: ['threads'], text, action: 'now' })
        const waits = await until(async () => {
          const p = await c.ok('posts.get', { id })
          return (p.failReason || p.status === 'published') && p
        })
        expect(waits.status).toBe('scheduled')
        expect(waits.failReason).toMatch(
          /^Threads did not take the link in this post\. .+ opens for everyone\. Trying again at .+/,
        )
        expect(up.state.thPosts).toHaveLength(out)
      } finally {
        delete up.fail[call]
      }
    },
  )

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
      await waitForPost(c, p.id, 'published')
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

  // 0 is when Meta had no time for it, or does not say.
  test.each(['2207053', '0'])(
    'a video Instagram could not take for now (%s) is uploaded again, not failed',
    async (code) => {
      const v = await uploadMp4(c)
      up.state.igPosts.length = 0
      // The reel's container ends in an error that a new container can mend.
      up.fail['graph.instagram.com/v26.0/ic'] = {
        status: 200,
        method: 'GET',
        times: 1,
        body: {
          status_code: 'ERROR',
          status: `Error: Media upload has failed with error code ${code}`,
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
    },
  )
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
    await waitForPost(c, p.id, 'published')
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
    })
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
      })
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
