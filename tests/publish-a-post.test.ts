import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'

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
  dayIn,
  DISCORD_HOOK,
  GIF,
  mcpClient,
  memoryRise,
  mp4,
  nextClockChange,
  phonePhoto,
  photo,
  PNG,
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
  s = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
})
afterAll(async () => {
  await s.stop()
  void up.stop()
})

const upload = (name = 'shot.png') => uploadPng(c, name)

describe('publishing a post', () => {
  test('publish now goes to X, Facebook and Bluesky with a thread, image and first comment', async () => {
    const m = await upload()
    expect(m).toMatchObject({ kind: 'image', width: 1, height: 1, alt: 'A tiny test image' })
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['x', 'facebook', 'bluesky'],
      text: 'Wingpost 0.1 is out https://example.com #selfhosted',
      overrides: { facebook: 'Wingpost 0.1 is out. Read more: https://example.com' },
      thread: ['It runs from one folder.'],
      firstComment: 'Source: https://example.com/notes',
      media: [{ id: m.id }],
      action: 'now',
    })
    expect(p.status).toBe('scheduled')
    const done = await waitForPost(c, p.id, 'published')
    // Open screens look for changes often only while a post is about to go out.
    expect((await c.ok('state')).publishingSoon).toBe(false)
    const soon = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'In half a minute',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 30_000),
    })
    expect((await c.ok('state')).publishingSoon).toBe(true)
    await c.ok('posts.remove', { id: soon.id })
    expect((await c.ok('state')).publishingSoon).toBe(false)
    expect(done.targets.map((t: any) => t.status)).toEqual(['published', 'published', 'published'])
    expect(done.targets.find((t: any) => t.channelId === 'bluesky').remoteUrl).toStartWith(
      'https://bsky.app/profile/me.bsky.social/post/',
    )

    const tweets = up.find((x) => x.path === '/2/tweets' && x.method === 'POST')
    expect(tweets.map((t) => t.body.text)).toEqual([
      'Wingpost 0.1 is out https://example.com #selfhosted',
      'It runs from one folder.',
      'Source: https://example.com/notes',
    ])
    expect(tweets[0].body.media.media_ids).toHaveLength(1)
    // Media went up through X's v2 upload, with its alt text.
    const xm = up.state.xMedia[tweets[0].body.media.media_ids[0]]
    expect(xm).toMatchObject({
      media_type: 'image/png',
      media_category: 'tweet_image',
      parts: 1,
      alt: 'A tiny test image',
    })
    expect(up.find((x) => x.host.includes('upload.twitter.com'))).toHaveLength(0)
    expect(tweets[1].body.reply.in_reply_to_tweet_id).toBeTruthy()

    const records = up.find((x) => x.path.endsWith('createRecord')).map((x) => x.body.record)
    expect(records).toHaveLength(3)
    expect(records[0].embed.images[0].alt).toBe('A tiny test image')
    expect(records[0].embed.images[0].aspectRatio).toEqual({ width: 1, height: 1 })
    expect(records[0].facets.map((f: any) => f.features[0].$type)).toEqual([
      'app.bsky.richtext.facet#link',
      'app.bsky.richtext.facet#tag',
    ])
    expect(records[1].reply.root.uri).toBe(records[2].reply.root.uri)

    // One image: uploaded unpublished, then carried by a feed post (whose id is a real post id).
    const photo = up.find((x) => x.path.endsWith('/555/photos'))[0]
    expect(photo.body.published).toBe('false')
    const feed = up.find((x) => x.path.endsWith('/555/feed') && x.method === 'POST')[0]
    expect(feed.body.message).toBe('Wingpost 0.1 is out. Read more: https://example.com')
    expect(JSON.parse(feed.body['attached_media[0]']).media_fbid).toMatch(/^ph\d+$/)
    expect(done.targets.find((t: any) => t.channelId === 'facebook').remoteUrl).toMatch(
      /^https:\/\/www\.facebook\.com\/555\/posts\/\d+$/,
    )
    // Facebook has no threads: the thread, then the first comment, are comments under the post.
    const comments = up.find((x) => x.host.includes('facebook') && x.path.endsWith('/comments'))
    expect(comments.map((x) => [x.path, x.body.message])).toEqual([
      [
        `/v25.0/${done.targets.find((t: any) => t.channelId === 'facebook').remoteId}/comments`,
        'It runs from one folder.',
      ],
      [expect.any(String), 'Source: https://example.com/notes'],
    ])
    expect(comments[1].path).toBe(comments[0].path)
  })

  test('several images go out in the order you put them', async () => {
    const imgs = []
    for (const alt of ['First', 'Second', 'Third']) imgs.push(await uploadPng(c, `${alt}.png`, alt))
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['x', 'facebook', 'bluesky'],
      text: 'Three pictures',
      media: imgs.map((m) => ({ id: m.id })),
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    const tweet = up.find((x) => x.path === '/2/tweets' && x.method === 'POST')[0].body
    expect(tweet.media.media_ids.map((id: string) => up.state.xMedia[id].alt)).toEqual([
      'First',
      'Second',
      'Third',
    ])
    const rec = up.find((x) => x.path.endsWith('createRecord'))[0].body.record
    expect(rec.embed.images.map((i: any) => i.alt)).toEqual(['First', 'Second', 'Third'])
    const feed = up.find((x) => x.path.endsWith('/555/feed') && x.method === 'POST')[0].body
    expect(Object.keys(feed).filter((k) => k.startsWith('attached_media'))).toHaveLength(3)
  })

  test('a Bluesky post with a link and no image gets a link card, typed with https:// or not', async () => {
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Read this: https://files.example/article.',
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    const rec = up.find((x) => x.path.endsWith('createRecord'))[0].body.record
    expect(rec.embed).toMatchObject({
      $type: 'app.bsky.embed.external',
      external: {
        uri: 'https://files.example/article',
        title: 'Wingpost & you—at home – it’s',
        description: "Self-hosted posting that's yours",
      },
    })
    expect(rec.embed.external.thumb.mimeType).toBe('image/png')

    // A link typed without https:// gets one too, as on bsky.app.
    up.clear()
    const bare = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Read this: files.example.com/article',
      action: 'now',
    })
    await waitForPost(c, bare.id, 'published')
    const rec2 = up.find((x) => x.path.endsWith('createRecord'))[0].body.record
    expect(rec2.embed.external.uri).toBe('https://files.example.com/article')
  })

  test('Bluesky keeps Japanese text written right after a link, and leaves an email address unlinked', async () => {
    up.clear()
    const typed =
      '詳しくはhttps://example.com/newsをご覧ください（https://example.com/a）。Mail hello.world@example.com or hi.example.com.au@example.com'
    const p = await c.ok('posts.save', { channels: ['bluesky'], text: typed, action: 'now' })
    await waitForPost(c, p.id, 'published')
    const rec = up.find((x) => x.path.endsWith('createRecord'))[0].body.record
    expect(rec.text).toBe(
      '詳しくはexample.com/newsをご覧ください（example.com/a）。Mail hello.world@example.com or hi.example.com.au@example.com',
    )
    expect(rec.facets.map((f: any) => f.features[0].uri)).toEqual([
      'https://example.com/news',
      'https://example.com/a',
    ])
  })

  test('a Bluesky link card picture over 1 MB is made smaller, not left out', async () => {
    up.state.heroPicture = new Blob([photo(720, 720)], { type: 'image/png' })
    expect(up.state.heroPicture.size).toBeGreaterThan(1_000_000)
    try {
      up.clear()
      const p = await c.ok('posts.save', {
        channels: ['bluesky'],
        text: 'Look https://files.example/hero',
        action: 'now',
      })
      await waitForPost(c, p.id, 'published')
      const rec = up.find((x) => x.path.endsWith('createRecord'))[0].body.record
      expect(rec.embed.external.title).toBe('Hero')
      expect(rec.embed.external.thumb.mimeType).toBe('image/jpeg')
      const sent = up.find((x) => x.path.endsWith('uploadBlob'))[0].body
      expect(sent.byteLength).toBeLessThanOrEqual(1_000_000)
    } finally {
      up.state.heroPicture = null
    }
  })

  test('a post Bluesky refuses says it was the post, in words', async () => {
    up.fail['com.atproto.repo.createRecord'] = {
      status: 400,
      body: {
        error: 'InvalidRequest',
        message: 'Record/text must not be longer than 300 graphemes',
      },
      times: 1,
    }
    const p = await c.ok('posts.save', { channels: ['bluesky'], text: 'Refused', action: 'now' })
    const failed = await waitForPost(c, p.id, 'failed')
    expect(failed.failReason).toBe(
      'Bluesky: Bluesky post failed (400): Record/text must not be longer than 300 graphemes',
    )
  })

  test('Bluesky shows long links short and links ones typed without https:// or in quotes, as bsky.app does, and checks its byte limit', async () => {
    up.clear()
    const long = `https://example.com/guides/${'very-long-slug-'.repeat(20)}end?ref=wingpost`
    const raw = `New guide 🎉 ${long} and https://example.com/ #docs (or wingpost.app/docs). Mail me@mail.com`
    expect(raw.length).toBeGreaterThan(300)
    const p = await c.ok('posts.save', { channels: ['bluesky'], text: raw, action: 'now' })
    await waitForPost(c, p.id, 'published')
    const rec = up.find((x) => x.path.endsWith('createRecord'))[0].body.record
    expect(rec.text).toBe(
      'New guide 🎉 example.com/guides/very-... and example.com #docs (or wingpost.app/docs). Mail me@mail.com',
    )
    const bytes = new TextEncoder().encode(rec.text)
    const shown = rec.facets.map((f: any) => [
      new TextDecoder().decode(bytes.slice(f.index.byteStart, f.index.byteEnd)),
      f.features[0].uri ?? f.features[0].tag,
    ])
    expect(shown).toEqual([
      ['example.com/guides/very-...', long],
      ['example.com', 'https://example.com/'],
      ['#docs', 'docs'],
      // Typed without https://, linked as bsky.app links it; an email address is not a link.
      ['wingpost.app/docs', 'https://wingpost.app/docs'],
    ])
    // Quotes typed around a link stay outside it, a quote or a bracket in a link stays in it, and
    // #️⃣ is an emoji, not a tag.
    up.clear()
    const wiki = 'https://en.wikipedia.org/wiki/Python_(programming_language)'
    const guide = "https://en.wikipedia.org/wiki/Hitchhiker's_Guide"
    const q = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: `Đọc “https://example.com/bai-viet” và ${wiki} #️⃣ xong, ${guide}.`,
      action: 'now',
    })
    await waitForPost(c, q.id, 'published')
    const rec2 = up.find((x) => x.path.endsWith('createRecord'))[0].body.record
    expect(rec2.text).toBe(
      'Đọc “example.com/bai-viet” và en.wikipedia.org/wiki/Python_... #️⃣ xong, en.wikipedia.org/wiki/Hitchhi....',
    )
    expect(rec2.facets.map((f: any) => f.features[0].uri ?? f.features[0].tag)).toEqual([
      'https://example.com/bai-viet',
      wiki,
      guide,
    ])
    // Bluesky also takes at most 3000 bytes, which emoji reach before 300 characters.
    expect(
      (
        await c.ok('posts.check', {
          channels: ['bluesky'],
          text: '👩🏽‍💻'.repeat(250),
          action: 'now',
        })
      ).problems,
    ).toEqual(['The Bluesky version is 3750 bytes; Bluesky takes at most 3000. Use fewer emoji.'])
  })

  test('Mastodon gets the thread as replies, with the image, its alt text and a first comment', async () => {
    await connectMastodon(c)
    const m = await upload()
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['mastodon'],
      text: 'Wingpost 0.1 is out https://example.com',
      thread: ['It runs from one folder.'],
      firstComment: 'Notes: https://example.com/notes',
      media: [{ id: m.id }],
      action: 'now',
    })
    const done = await waitForPost(c, p.id, 'published')
    const posts = up.find((x) => x.path === '/api/v1/statuses' && x.method === 'POST')
    expect(posts.map((x) => x.body.status)).toEqual([
      'Wingpost 0.1 is out https://example.com',
      'It runs from one folder.',
      'Notes: https://example.com/notes',
    ])
    const t = done.targets[0]
    expect(t.remoteUrl).toBe(`https://social.example/@me/${t.remoteId}`)
    const ids = posts.map((x) => up.state.mastoStatuses.get(x.headers['idempotency-key']).id)
    expect(ids[0]).toBe(t.remoteId)
    expect(posts[1].body.in_reply_to_id).toBe(ids[0])
    expect(posts[2].body.in_reply_to_id).toBe(ids[1])
    expect(new Set(posts.map((x) => x.headers['idempotency-key'])).size).toBe(3)
    expect(up.state.mastoMedia[posts[0].body.media_ids[0]].description).toBe('A tiny test image')
    // Mastodon counts a link as 23 characters and @name@server as @name.
    const long = `${'a'.repeat(450)} https://example.com/${'b'.repeat(100)} @ann@social.example`
    expect(
      (await c.ok('posts.check', { channels: ['mastodon'], text: long, action: 'now' })).problems,
    ).toEqual([])
  })

  test('Threads gets the thread as replies, and downloads the images from a link that needs no sign-in', async () => {
    await connectThreads(c)
    const a = await upload('one.png')
    const b = await upload('two.png')
    const input = {
      channels: ['threads'],
      text: 'Wingpost on Threads',
      thread: ['Second part'],
      firstComment: 'First comment',
      media: [{ id: a.id }, { id: b.id }],
      action: 'now',
    }
    const post = () => c.ok('posts.save', input)
    // On a private address Threads could not download the images: the post is refused at once,
    // saying how to fix it, not when it is due.
    expect(await c.err('posts.save', input)).toBe(
      '400 Threads downloads images and video from this server, so it needs a public address. Set the public URL in Settings, General.',
    )
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    try {
      up.clear()
      const done = await waitForPost(c, (await post()).id, 'published')
      const made = up.find((x) => x.path === '/v1.0/77/threads').map((x) => x.body)
      const images = made.filter((x) => x.media_type === 'IMAGE')
      expect(images.map((x) => x.is_carousel_item)).toEqual(['true', 'true'])
      expect(images[0].alt_text).toBe('A tiny test image')
      expect(made.filter((x) => x.media_type !== 'IMAGE')).toMatchObject([
        { media_type: 'CAROUSEL', text: 'Wingpost on Threads' },
        { media_type: 'TEXT', text: 'Second part' },
        { media_type: 'TEXT', text: 'First comment' },
      ])
      const t = done.targets[0]
      expect(t.remoteUrl).toBe(`https://www.threads.net/@me.threads/post/${t.remoteId}`)
      expect(made.at(-2).reply_to_id).toBe(t.remoteId)
      expect(made.at(-1).reply_to_id).toBe(up.state.thPosts[1].id) // newest first
      // Threads fetches each image from this server without a session, and only with the signed link.
      const link = new URL(images[0].image_url)
      expect(link.origin).toBe('https://post.example.com')
      const anyone = (q: string) => fetch(new URL(link.pathname.slice(1) + q, s.base))
      const got = await anyone(link.search)
      expect(got.status).toBe(200)
      // A JPEG copy, at most 1440 px wide, as Threads shows it.
      expect(link.searchParams.has('jpeg')).toBe(true)
      expect(got.headers.get('content-type')).toBe('image/jpeg')
      expect((await anyone('')).status).toBe(401)
      // A signature off by one character is refused.
      const forged = link.search.replace(/sig=(.)/, (_, ch) => `sig=${ch === '0' ? '1' : '0'}`)
      expect((await anyone(forged)).status).toBe(401)
      const other = new URL(images[1].image_url)
      expect((await anyone(other.search)).status).toBe(401) // a link works for its own file only
    } finally {
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
    // Threads counts each emoji as its UTF-8 bytes: 497 letters and one emoji are 501.
    const check = (text: string) =>
      c.ok('posts.check', { channels: ['threads'], text, action: 'now' })
    expect((await check('a'.repeat(497) + '🙂')).problems).toEqual([
      'The Threads version is 1 character too long.',
    ])
    expect((await check('ế'.repeat(500))).problems).toEqual([])
  })

  test('Instagram gets the photos as JPEG copies in a carousel with the caption, then the first comment', async () => {
    await connectInstagram(c)
    const a = await addFile(c, photo(40, 40), 'one.png', 'A square')
    const b = await upload('two.png')
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    try {
      up.clear()
      const p = await c.ok('posts.save', {
        channels: ['instagram'],
        text: 'Wingpost on Instagram #launch',
        thread: ['More words'],
        firstComment: '#selfhosted #scheduler',
        media: [{ id: a.id }, { id: b.id }],
        action: 'now',
      })
      const done = await waitForPost(c, p.id, 'published')
      const made = up.find((x) => x.path === '/v26.0/88/media').map((x) => x.body)
      expect(made.map((x) => x.is_carousel_item ?? x.media_type)).toEqual([
        'true',
        'true',
        'CAROUSEL',
      ])
      expect(made[0].alt_text).toBe('A square')
      // No threads on Instagram: the thread is joined into the caption.
      expect(made[2].caption).toBe('Wingpost on Instagram #launch\n\nMore words')
      const comment = up.find((x) => x.path.endsWith('/comments') && x.method === 'POST')[0]
      expect(comment.path).toBe(`/v26.0/${done.targets[0].remoteId}/comments`)
      expect(comment.body.message).toBe('#selfhosted #scheduler')
      expect(done.targets[0].remoteUrl).toBe(
        `https://www.instagram.com/p/${done.targets[0].remoteId}/`,
      )
      // Instagram takes only JPEG: it downloads a JPEG copy of each photo, without signing in.
      const link = new URL(made[0].image_url)
      expect(link.origin).toBe('https://post.example.com')
      expect(link.searchParams.has('jpeg')).toBe(true)
      const got = await fetch(new URL(link.pathname.slice(1) + link.search, s.base))
      expect(got.headers.get('content-type')).toBe('image/jpeg')
      expect([...new Uint8Array(await got.arrayBuffer()).slice(0, 3)]).toEqual([0xff, 0xd8, 0xff])
    } finally {
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
  })

  test('an Instagram video goes out as a reel once Instagram has processed it', async () => {
    await connectInstagram(c)
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    try {
      const v = await uploadMp4(c)
      up.clear()
      const p = await c.ok('posts.save', {
        channels: ['instagram'],
        text: 'Clip',
        media: [{ id: v.id }],
        action: 'now',
      })
      await waitForPost(c, p.id, 'published')
      const made = up.find((x) => x.path === '/v26.0/88/media')[0].body
      expect(made).toMatchObject({ media_type: 'REELS', caption: 'Clip' })
      expect(made.video_url).not.toContain('jpeg')
      const checks = up.find((x) => /^\/v26\.0\/ic\d+$/.test(x.path))
      expect(checks).toHaveLength(2)
      expect(up.find((x) => x.path === '/v26.0/88/media_publish')[0].at).toBeGreaterThanOrEqual(
        checks[1].at,
      )
    } finally {
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
  })

  test('when Instagram turns a photo down, the post says why in words a person can use', async () => {
    await connectInstagram(c)
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    try {
      const img = await uploadPng(c)
      up.fail['graph.instagram.com/v26.0/88/media'] = {
        status: 400,
        method: 'POST',
        body: {
          error: {
            message: 'Invalid parameter',
            error_user_msg: 'The aspect ratio is not supported.',
            code: 100,
          },
        },
      }
      const p = await c.ok('posts.save', {
        channels: ['instagram'],
        text: 'Hi',
        media: [{ id: img.id }],
        action: 'now',
      })
      const failed = await waitForPost(c, p.id, 'failed')
      expect(failed.targets[0].error).toBe(
        'Instagram upload of shot.png failed (400): The aspect ratio is not supported.',
      )
      await c.ok('posts.remove', { id: p.id })
    } finally {
      delete up.fail['graph.instagram.com/v26.0/88/media']
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
  })

  test("Instagram's daily limit waits some hours, a post Instagram calls spam is not sent again, and Facebook's app limit waits as long as Meta says", async () => {
    await connectInstagram(c)
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    const publish = 'graph.instagram.com/v26.0/88/media_publish'
    const refuse = (key: string, code: number, sub: number | undefined, message: string) => {
      up.fail[key] = {
        status: 400,
        method: 'POST',
        body: { error: { message, code, error_subcode: sub } },
      }
    }
    const held = (id: string) =>
      until(async () => {
        const r = await c.ok('posts.get', { id })
        return r.failReason?.includes('Trying again at') && r
      })
    try {
      const img = await uploadPng(c)
      const post = (channels: string[], text: string) =>
        c.ok('posts.save', { channels, text, media: [{ id: img.id }], action: 'now' })
      // 25 posts in 24 hours: tried again in a few hours, not failed.
      refuse(publish, 9, 2207042, 'You reached maximum number of posts.')
      const a = await post(['instagram'], 'Daily limit')
      const waits = await held(a.id)
      expect(waits.status).toBe('scheduled')
      const db = serverDb(s)
      const row = db.query('SELECT retry_at FROM post_targets WHERE post_id = ?').get(a.id) as any
      db.close()
      expect(row.retry_at - Date.now()).toBeGreaterThan(2.5 * 3600_000)
      await c.ok('posts.remove', { id: a.id })
      // Looks like spam to Instagram: said, and not sent again on its own.
      refuse(publish, 4, 2207051, 'We restrict certain activity to protect our community.')
      const b = await post(['instagram'], 'Flagged')
      const failed = await waitForPost(c, b.id, 'failed')
      expect(failed.targets[0].error).toContain('We restrict certain activity')
      await c.ok('posts.remove', { id: b.id })
      // Facebook's app limit passes with time.
      refuse(
        'graph.facebook.com/v25.0/555/photos',
        341,
        undefined,
        '(#341) Feed action request limit reached',
      )
      // Meta says when the Page can post again: in 2 hours.
      up.fail['graph.facebook.com/v25.0/555/photos'].headers = {
        'x-business-use-case-usage': JSON.stringify({
          555: [{ type: 'pages', call_count: 100, estimated_time_to_regain_access: 120 }],
        }),
      }
      const f = await post(['facebook'], 'App limit')
      expect((await held(f.id)).status).toBe('scheduled')
      const db2 = serverDb(s)
      const fb = db2.query('SELECT retry_at FROM post_targets WHERE post_id = ?').get(f.id) as any
      db2.close()
      expect(fb.retry_at - Date.now()).toBeGreaterThan(115 * 60_000)
      await c.ok('posts.remove', { id: f.id })
    } finally {
      delete up.fail[publish]
      delete up.fail['graph.facebook.com/v25.0/555/photos']
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
  })

  test('a Facebook post deleted before the rest of its thread goes out says so, and is not tried again', async () => {
    // What Meta answers when the post a comment goes under is gone.
    up.fail['graph.facebook.com/v25.0/555_'] = {
      status: 400,
      method: 'POST',
      body: {
        error: {
          message: "Unsupported post request. Object with ID '555_9' does not exist.",
          type: 'GraphMethodException',
          code: 100,
          error_subcode: 33,
        },
      },
    }
    try {
      const p = await c.ok('posts.save', {
        channels: ['facebook'],
        text: 'Main post',
        thread: ['Second part'],
        action: 'now',
      })
      const failed = await waitForPost(c, p.id, 'failed')
      expect(failed.attempts).toBe(1)
      expect(failed.targets[0].error).toBe(
        'The post was deleted on Facebook, so the rest has nothing to go under. Take Facebook off this post, or delete the post.',
      )
      await c.ok('posts.remove', { id: p.id })
    } finally {
      delete up.fail['graph.facebook.com/v25.0/555_']
    }
  })

  test('an Instagram post without a photo, with too many hashtags or mentions, a photo too tall, see-through or a video too long is refused first', async () => {
    await connectInstagram(c)
    const check = async (text: string, media: { id: string }[] = []) =>
      (await c.ok('posts.check', { channels: ['instagram'], text, media, action: 'now' })).problems
    expect(await check('Just words')).toEqual(['Instagram needs a photo or video.'])
    const square = await addFile(c, photo(40, 40), 'square.png')
    // Instagram downloads the photos from this server, which must be on a public address.
    expect(await check('Photo', [square])).toEqual([
      'Instagram downloads images and video from this server, so it needs a public address. Set the public URL in Settings, General.',
    ])
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    const tags = Array.from({ length: 31 }, (_, i) => `#tag${i}`).join(' ')
    expect(await check(tags, [square])).toEqual([
      'The Instagram version has 31 hashtags; Instagram takes at most 30.',
    ])
    // Where hashtags often go instead, the first comment takes as many.
    expect(
      (
        await c.ok('posts.check', {
          channels: ['instagram'],
          text: 'Photo',
          firstComment: tags,
          media: [square],
          action: 'now',
        })
      ).problems,
    ).toEqual(['The first comment has 31 hashtags; Instagram takes at most 30.'])
    // An email address is no mention.
    const people = Array.from({ length: 21 }, (_, i) => `@friend.${i}`).join(' ')
    expect(await check(`${people} me@example.com`, [square])).toEqual([
      'The Instagram version mentions 21 accounts; Instagram takes at most 20.',
    ])
    // A video goes alone as a reel of 3 s to 15 min, or in a carousel for up to 60 s.
    const short = await addFile(c, mp4(2), 'short.mp4')
    const long = await addFile(c, mp4(120), 'long.mp4')
    expect(await check('Clip', [short])).toEqual([
      'short.mp4 is 2 s long; Instagram takes videos of 3 s or more.',
    ])
    // Just short of it is short, though its length shows as 0:03 in the library.
    const nearly = await addFile(c, mp4(2.9), 'nearly.mp4')
    expect(await check('Clip', [nearly])).toEqual([
      'nearly.mp4 is 2.9 s long; Instagram takes videos of 3 s or more.',
    ])
    expect(await check('Clip', [long])).toEqual([])
    expect(await check('Clip', [long, square])).toEqual([
      'long.mp4 is 2:00 long; Instagram takes videos up to 1:00 with other files.',
    ])
    const tall = await addFile(c, photo(30, 60), 'tall.png')
    const wide = await addFile(c, photo(60, 20), 'wide.png')
    expect(await check('Photos', [tall])).toEqual([
      'tall.png is too tall for Instagram, which takes photos up to 4:5. Crop it first.',
    ])
    expect(await check('Photos', [wide])).toEqual([
      'wide.png is too wide for Instagram, which takes photos up to 1.91:1. Crop it first.',
    ])
    expect(await check('Photo', [square])).toEqual([])
    // Instagram gets a JPEG copy, where see-through parts would turn black; X takes the PNG itself.
    const logo = await addFile(c, photo(40, 40, true), 'logo.png')
    expect(await check('Logo', [logo])).toEqual([
      'logo.png has see-through parts, which would show black on Instagram. Save it with a background first.',
    ])
    expect(
      (await c.ok('posts.check', { channels: ['x'], text: 'Logo', media: [logo], action: 'now' }))
        .problems,
    ).toEqual([])
    await c.ok('settings.savePublicUrl', { url: s.base })
  })

  test('a Threads video waits until Threads has processed it', async () => {
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    try {
      const v = await uploadMp4(c)
      up.clear()
      const p = await c.ok('posts.save', {
        channels: ['threads'],
        text: 'Clip',
        media: [{ id: v.id }],
        action: 'now',
      })
      await waitForPost(c, p.id, 'published')
      const made = up.find((x) => x.path === '/v1.0/77/threads')[0].body
      expect(made).toMatchObject({ media_type: 'VIDEO', text: 'Clip' })
      expect(made.video_url).toStartWith('https://post.example.com/media/')
      const checks = up.find((x) => /^\/v1\.0\/tc\d+$/.test(x.path))
      expect(checks).toHaveLength(2)
      const pub = up.find((x) => x.path === '/v1.0/77/threads_publish')[0]
      expect(pub.at).toBeGreaterThanOrEqual(checks[1].at)
    } finally {
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
  })

  test('Bluesky links the hashtags and mentions its own app would, and no others', async () => {
    up.clear()
    const text = 'We are #1 (#launch) and #ship. #café! #2024goals (@ann.bsky.social) me@mail.com'
    const p = await c.ok('posts.save', { channels: ['bluesky'], text, action: 'now' })
    await waitForPost(c, p.id, 'published')
    const { record } = up.find((x) => x.path.endsWith('createRecord'))[0].body
    const bytes = new TextEncoder().encode(record.text)
    const tags = record.facets.map((f: any) => [
      f.features[0].tag ?? f.features[0].did,
      new TextDecoder().decode(bytes.slice(f.index.byteStart, f.index.byteEnd)),
    ])
    // Not "#1" (a number), not "(#launch)" (no space before it), no trailing punctuation, and
    // not an email address.
    expect(tags).toEqual([
      ['ship', '#ship'],
      ['café', '#café'],
      ['2024goals', '#2024goals'],
      ['did:plc:ann.bsky.social', '@ann.bsky.social'],
    ])
  })

  test('a Bluesky video goes out as a video with all its alt text; a WebM is refused first where it cannot go', async () => {
    await connectMastodon(c)
    const v = await uploadMp4(c)
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Clip',
      media: [{ id: v.id, alt: 'a'.repeat(1500) }],
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    const { embed } = up.find((x) => x.path.endsWith('createRecord'))[0].body.record
    expect(embed).toMatchObject({
      $type: 'app.bsky.embed.video',
      video: { mimeType: 'video/mp4' },
      alt: 'a'.repeat(1500),
    })
    expect(embed.aspectRatio).toBeUndefined() // its size is not known
    // A phone clip filmed upright (stored sideways) shows upright, not cropped to a square.
    const upright = await addFile(
      c,
      mp4(12, { width: 1920, height: 1080, turned: true }),
      'phone.mp4',
    )
    expect([upright.width, upright.height]).toEqual([1080, 1920])
    up.clear()
    const q = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Upright',
      media: [{ id: upright.id }],
      action: 'now',
    })
    await waitForPost(c, q.id, 'published')
    const sent = up.find((x) => x.path.endsWith('createRecord'))[0].body.record.embed
    expect(sent.aspectRatio).toEqual({ width: 1080, height: 1920 })
    const webm = await addFile(
      c,
      new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]),
      'clip.webm',
    )
    const check = { channels: ['bluesky', 'mastodon', 'x'], text: 'Clip', media: [{ id: webm.id }] }
    expect((await c.ok('posts.check', { ...check, action: 'now' })).problems).toEqual([
      'clip.webm: Bluesky takes only MP4 videos.',
      'clip.webm: X takes only MP4 or MOV videos.',
    ])
    // A GIF would show as a still photo on Bluesky.
    const gif = await addFile(c, GIF, 'dance.gif')
    const still = { channels: ['bluesky'], text: 'Dance', media: [{ id: gif.id }], action: 'now' }
    expect((await c.ok('posts.check', still)).problems).toEqual([
      'dance.gif: Bluesky takes only JPEG, PNG or WebP images.',
    ])
    for (const m of [webm, gif, upright]) await c.ok('media.remove', { id: m.id })
  })

  test('a video longer than a channel takes is refused before anything is sent', async () => {
    await connectMastodon(c)
    const v = await addFile(c, mp4(620), 'long.mp4')
    expect(v.seconds).toBe(620)
    const check = { channels: ['x', 'bluesky', 'mastodon'], text: 'Clip', media: [{ id: v.id }] }
    expect((await c.ok('posts.check', { ...check, action: 'now' })).problems).toEqual([
      'long.mp4 is 10:20 long; Bluesky takes videos up to 10:00.',
    ])
    // X takes 20 minutes.
    const talk = await addFile(c, mp4(1300), 'talk.mp4')
    expect(
      (await c.ok('posts.check', { ...check, media: [{ id: talk.id }], action: 'now' })).problems,
    ).toContain('talk.mp4 is 21:40 long; X takes videos up to 20:00.')
    for (const m of [v, talk]) await c.ok('media.remove', { id: m.id })
  })

  test('a large video goes to Facebook and Mastodon without the server holding it in memory', async () => {
    await connectMastodon(c)
    // 90 MB, sent from a file. A form used to hold all of it in memory, plus a copy.
    const file = join(tmp('video'), 'trip.mp4')
    const head = new TextEncoder().encode('\0\0\0\x18ftypisom')
    await Bun.write(file, new Blob([head, new Uint8Array(90_000_000 - head.length)]))
    const r = await c.fetch('api/media?name=trip.mp4', { method: 'POST', body: Bun.file(file) })
    const video = await r.json()
    rmSync(file)
    const rise = memoryRise(s)
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['facebook', 'mastodon'],
      text: 'Our trip',
      media: [{ id: video.id }],
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    expect(rise()).toBeLessThan(50)
    // Each got the whole file under its name (never its path on the server), with the text.
    const [fb] = up.find((x) => x.path.endsWith('/555/videos'))
    expect(fb.body).toEqual({ source: '<file trip.mp4 90000000>', description: 'Our trip' })
    const [mast] = up.find((x) => x.host === 'social.example' && x.path === '/api/v2/media')
    expect(mast.body.file).toBe('<file trip.mp4 90000000>')
  })

  test('a Threads post with more than five links is refused before anything is sent', async () => {
    await connectThreads(c)
    const links = (n: number) =>
      Array.from({ length: n }, (_, i) => `https://example.com/${i}`).join(' ')
    const problems = async (text: string) =>
      (await c.ok('posts.check', { channels: ['threads'], text, action: 'now' })).problems
    // The same link twice counts once, with or without https://.
    expect(await problems(`${links(5)} https://example.com/0 example.com/1`)).toEqual([])
    // A link written without https:// counts too, as Threads counts it.
    expect(await problems(`${links(5)} www.example.org`)).toEqual([
      'The Threads version has 6 links; Threads takes at most 5.',
    ])
    expect(await problems(links(6))).toEqual([
      'The Threads version has 6 links; Threads takes at most 5.',
    ])
    // Threads takes photos up to 10:1 either way.
    const strip = await addFile(c, photo(100, 1100), 'strip.png')
    expect(
      (
        await c.ok('posts.check', {
          channels: ['threads'],
          text: 'Strip',
          media: [{ id: strip.id }],
          action: 'now',
        })
      ).problems,
    ).toContain('strip.png is too tall for Threads, which takes photos up to 1:10. Crop it first.')
    // Thread posts and the first comment are posts of their own, each with the same limit.
    const parts = await c.ok('posts.check', {
      channels: ['threads'],
      text: 'Links below',
      thread: [links(6)],
      firstComment: links(7),
      action: 'now',
    })
    expect(parts.problems).toEqual([
      'Thread post 2 has 6 links; Threads takes at most 5.',
      'The first comment has 7 links; Threads takes at most 5.',
    ])
    expect(
      await c.err('posts.save', { channels: ['threads'], text: links(6), action: 'now' }),
    ).toBe('400 The Threads version has 6 links; Threads takes at most 5.')
  })

  test('an empty post asks once to be written, not once per channel', async () => {
    const check = async (post: object) =>
      (
        await c.ok('posts.check', {
          channels: ['x', 'bluesky', 'instagram'],
          text: '',
          action: 'now',
          ...post,
        })
      ).problems
    expect(await check({ text: '  ' })).toEqual([
      'Write the post first.',
      'Instagram needs a photo or video.',
    ])
    // Written for one channel only: the others are named.
    expect(await check({ overrides: { bluesky: 'Only on Bluesky' } })).toEqual([
      'The X version is empty.',
      'Instagram needs a photo or video.',
    ])
  })

  test('a post says plainly when it holds more than Wingpost takes', async () => {
    // A channel group may hold up to 100 channels, and a post can go to all of them.
    expect(
      await c.ok('posts.save', {
        channels: Array(100).fill('bluesky'),
        text: 'All',
        action: 'draft',
      }),
    ).toMatchObject({ channels: ['bluesky'] })
    expect(
      await c.err('posts.save', {
        channels: Array(101).fill('bluesky'),
        text: 'a',
        action: 'draft',
      }),
    ).toBe('400 A post goes to at most 100 channels.')
    expect(
      await c.err('posts.save', {
        channels: ['bluesky'],
        text: 'a',
        thread: Array(26).fill('more'),
        action: 'draft',
      }),
    ).toBe('400 A thread takes at most 26 posts.')
    // A channel's own version holds as much as the post.
    expect(
      await c.err('posts.save', {
        channels: ['bluesky'],
        text: 'a',
        overrides: { bluesky: 'a'.repeat(70001) },
        action: 'draft',
      }),
    ).toBe('400 Too long: at most 70000 characters.')
    const m = await uploadPng(c, 'long-alt.png')
    expect(await c.err('media.setAlt', { id: m.id, alt: 'a'.repeat(1501) })).toBe(
      '400 Alt text takes at most 1500 characters.',
    )
    // Alt text longer than a channel keeps is flagged, not cut short unseen: the file's own, or
    // the one written for this post.
    const altCheck = async (alt?: string) =>
      (
        await c.ok('posts.check', {
          channels: ['x', 'mastodon'],
          text: 'Alt',
          media: [{ id: m.id, alt }],
          action: 'now',
        })
      ).problems
    await c.ok('media.setAlt', { id: m.id, alt: 'a'.repeat(1200) })
    expect(await altCheck()).toEqual([
      'long-alt.png: its alt text is 1,200 characters; X takes up to 1,000.',
    ])
    expect(await altCheck('A short one')).toEqual([])
    // A video's alt text too, where it is sent (X, Threads); Instagram sends none.
    const clip = await uploadMp4(c)
    await c.ok('media.setAlt', { id: clip.id, alt: '🎬'.repeat(1200) })
    await connectInstagram(c)
    await connectThreads(c)
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' }) // they download files
    const clipCheck = await c.ok('posts.check', {
      channels: ['x', 'instagram', 'threads'],
      text: 'Alt',
      media: [{ id: clip.id }],
      action: 'now',
    })
    await c.ok('settings.savePublicUrl', { url: s.base })
    expect(clipCheck.problems.filter((p: string) => p.includes('alt text'))).toEqual(
      ['X', 'Threads'].map(
        (n) => `${clip.name}: its alt text is 1,200 characters; ${n} takes up to 1,000.`,
      ),
    )
    // Two videos where one is taken say just that.
    const other = await uploadMp4(c)
    const two = await c.ok('posts.check', {
      channels: ['x'],
      text: 'Two clips',
      media: [{ id: clip.id, alt: '' }, { id: other.id }],
      action: 'now',
    })
    expect(two.problems).toEqual(['X takes one video in a post.'])
  })

  test('a file type a channel cannot show is refused before anything is sent', async () => {
    await connectThreads(c)
    await connectLinkedIn(c)
    const gif = await addFile(c, GIF, 'moving.gif')
    const webp = await addFile(c, WEBP, 'photo.webp')
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' }) // Threads downloads files
    const problems = async (id: string) =>
      (
        await c.ok('posts.check', {
          channels: ['threads', 'linkedin', 'facebook', 'x'],
          text: 'Look',
          media: [{ id }],
          action: 'now',
        })
      ).problems
    expect(await problems(gif.id)).toEqual([
      'moving.gif: Threads takes only JPEG, PNG or WebP images.',
    ])
    // A WebP photo goes as a JPEG copy where the channel takes no WebP.
    expect(await problems(webp.id)).toEqual([])
    // An iPhone video is a MOV.
    const mov = await addFile(c, '\0\0\0\x14ftypqt  ', 'clip.mov')
    expect(await problems(mov.id)).toEqual(['clip.mov: LinkedIn takes only MP4 videos.'])
    // LinkedIn takes videos of 3 s or more.
    const blink = await addFile(c, mp4(2), 'blink.mp4')
    expect(await problems(blink.id)).toEqual([
      'blink.mp4 is 2 s long; LinkedIn takes videos of 3 s or more.',
    ])
    for (const m of [gif, webp, mov, blink]) await c.ok('media.remove', { id: m.id })
    await c.ok('settings.savePublicUrl', { url: s.base })
  })

  test('a WebP photo goes to LinkedIn and Threads as a JPEG, which they can show', async () => {
    await connectThreads(c)
    await connectLinkedIn(c)
    const webp = await new Bun.Image(photo(40, 30)).webp().blob()
    const m = await addFile(c, webp, 'photo.webp')
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    try {
      up.clear()
      const p = await c.ok('posts.save', {
        channels: ['linkedin', 'threads'],
        text: 'Look',
        media: [{ id: m.id }],
        action: 'now',
      })
      await waitForPost(c, p.id, 'published')
      const jpeg = (b: Uint8Array) => Array.from(b.subarray(0, 3))
      const [put] = up.find((x) => x.path.startsWith('/dms-uploads/') && x.method === 'PUT')
      expect(jpeg(put.body)).toEqual([0xff, 0xd8, 0xff])
      const [made] = up.find((x) => x.path === '/v1.0/77/threads').map((x) => x.body)
      const link = new URL(made.image_url)
      const got = await fetch(new URL(link.pathname.slice(1) + link.search, s.base))
      expect(got.headers.get('content-type')).toBe('image/jpeg')
      expect(jpeg(new Uint8Array(await got.arrayBuffer()))).toEqual([0xff, 0xd8, 0xff])
    } finally {
      await c.ok('settings.savePublicUrl', { url: s.base })
      await c.ok('media.remove', { id: m.id }).catch(() => {})
    }
  })

  test('an X video goes up as a video and the post waits until X has processed it', async () => {
    const v = await uploadMp4(c)
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['x'],
      text: 'Clip',
      media: [{ id: v.id }],
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    const tweet = up.find((x) => x.path === '/2/tweets' && x.method === 'POST')[0]
    const [id] = tweet.body.media.media_ids
    expect(up.state.xMedia[id]).toMatchObject({ media_category: 'tweet_video', parts: 1 })
    const check = up.find((x) => x.path === '/2/media/upload' && x.method === 'GET')
    expect(check).toHaveLength(1)
    expect(tweet.at).toBeGreaterThanOrEqual(check[0].at)
  })

  test('a video X cannot process fails at once, without spending more tries', async () => {
    const v = await uploadMp4(c)
    up.fail['api.x.com/2/media/upload'] = {
      status: 200,
      body: { data: { processing_info: { state: 'failed', error: { message: 'InvalidMedia' } } } },
      method: 'GET',
    }
    const p = await c.ok('posts.save', {
      channels: ['x'],
      text: 'Broken clip',
      media: [{ id: v.id }],
      action: 'now',
    })
    const failed = await waitForPost(c, p.id, 'failed')
    expect(failed.attempts).toBe(1)
    expect(failed.targets[0].error).toBe('X could not process clip.mp4: InvalidMedia')
    await c.ok('posts.remove', { id: p.id })
  })

  test('X out of credits while a photo goes up says to add credits', async () => {
    const m = await upload('credits.png')
    // X takes the start of the upload, then refuses the file itself.
    up.fail['/append'] = {
      status: 402,
      body: { title: 'CreditsDepleted' },
      method: 'POST',
    }
    const p = await c.ok('posts.save', {
      channels: ['x'],
      text: 'No credits',
      media: [{ id: m.id }],
      action: 'now',
    })
    const failed = await waitForPost(c, p.id, 'failed')
    expect(failed.targets[0].error).toBe(
      'X media upload failed: your X API credits are used up. Add credits at console.x.com.',
    )
    await c.ok('posts.remove', { id: p.id })
  })

  test('LinkedIn gets the post with its images and alt text, the thread and first comment as comments, and no character is lost', async () => {
    await connectLinkedIn(c)
    const a = await upload('one.png')
    const b = await upload('two.png')
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['linkedin'],
      text: 'Ship it (v0.1) #launch #हिन्दी @team_x <3 *really* example.com/docs#setup issue#42',
      thread: ['More in the comments'],
      firstComment: 'Notes: https://example.com',
      media: [{ id: a.id }, { id: b.id }],
      action: 'now',
    })
    const t = (await waitForPost(c, p.id, 'published')).targets[0]
    const posted = () =>
      up.find((x) => x.host === 'api.linkedin.com' && x.path === '/rest/posts').map((x) => x.body)
    const [post] = posted()
    // LinkedIn cuts a post at its special characters unless they are escaped; #tags stay hashtags,
    // but a # inside a word or a link does not start one.
    expect(post.commentary).toBe(
      'Ship it \\(v0.1\\) {hashtag|\\#|launch} {hashtag|\\#|हिन्दी} \\@team\\_x \\<3 \\*really\\* example.com/docs\\#setup issue\\#42',
    )
    expect(post).toMatchObject({ author: 'urn:li:person:li123', visibility: 'PUBLIC' })
    expect(post.content.multiImage.images).toEqual([
      { id: expect.stringMatching(/^urn:li:image:/), altText: 'A tiny test image' },
      { id: expect.stringMatching(/^urn:li:image:/), altText: 'A tiny test image' },
    ])
    expect(up.find((x) => x.path.startsWith('/dms-uploads/') && x.method === 'PUT')).toHaveLength(2)
    expect(t.remoteId).toStartWith('urn:li:share:')
    expect(t.remoteUrl).toBe(`https://www.linkedin.com/feed/update/${t.remoteId}/`)
    const comment = up.find((x) => x.path.endsWith('/comments') && x.host === 'api.linkedin.com')
    expect(comment.map((x) => x.body)).toEqual([
      {
        actor: 'urn:li:person:li123',
        object: t.remoteId,
        message: { text: 'More in the comments' },
      },
      {
        actor: 'urn:li:person:li123',
        object: t.remoteId,
        message: { text: 'Notes: https://example.com' },
      },
    ])
    // LinkedIn takes up to 20 images in one post; a post takes no more than that.
    const many = []
    for (let i = 0; i < 21; i++) many.push({ id: (await upload(`p${i}.png`)).id })
    expect(
      await c.err('posts.save', {
        channels: ['linkedin'],
        text: 'Album',
        media: many,
        action: 'draft',
      }),
    ).toBe('400 A post takes at most 20 files.')
    up.clear()
    const album = await c.ok('posts.save', {
      channels: ['linkedin'],
      text: 'Album',
      media: many.slice(0, 20),
      action: 'now',
    })
    await waitForPost(c, album.id, 'published')
    expect(posted()[0].content.multiImage.images).toHaveLength(20)
    // A video goes up in the parts LinkedIn asks for and waits until LinkedIn can post it.
    const v = await uploadMp4(c)
    up.clear()
    const vp = await c.ok('posts.save', {
      channels: ['linkedin'],
      text: 'Clip',
      media: [{ id: v.id }],
      action: 'now',
    })
    await waitForPost(c, vp.id, 'published')
    const fin = up.find((x) => x.query.action === 'finalizeUpload')[0].body
    expect(fin.finalizeUploadRequest.uploadedPartIds).toEqual(['etag-v1a', 'etag-v1b'])
    expect(up.find((x) => x.path.startsWith('/rest/videos/'))).toHaveLength(2)
    expect(posted().at(-1).content).toEqual({ media: { id: 'urn:li:video:V1' } })
    // Signed out while an image goes up: the channel asks to reconnect, as for the post itself.
    up.fail['www.linkedin.com/dms-uploads/'] = { status: 401, body: {}, method: 'PUT' }
    const out = await c.ok('posts.save', {
      channels: ['linkedin'],
      text: 'Photo',
      media: [{ id: a.id }],
      action: 'now',
    })
    expect((await waitForPost(c, out.id, 'failed')).targets[0].error).toBe(
      'LinkedIn signed Wingpost out. Reconnect LinkedIn.',
    )
    const li = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'linkedin')
    expect(li.status).toBe('expired')
    await connectLinkedIn(c)
  })

  test('a LinkedIn photo over 36 megapixels goes as a smaller copy', async () => {
    await connectLinkedIn(c)
    // 6100 x 6000 is just over LinkedIn's 36,152,320 pixels.
    const wide = await addFile(c, photo(6100, 6000), 'panorama.png')
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['linkedin'],
      text: 'Wide',
      media: [{ id: wide.id }],
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    const put = up.find((x) => x.method === 'PUT' && x.path.startsWith('/dms-uploads/'))[0]
    expect((await new Bun.Image(put.body).metadata()).width).toBe(2048)
  })

  test('a LinkedIn post with a link and no image gets a link preview', async () => {
    await connectLinkedIn(c)
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['linkedin'],
      text: 'Read this: https://files.example/article.',
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    const post = up.find((x) => x.host === 'api.linkedin.com' && x.path === '/rest/posts')[0].body
    // LinkedIn does not read the page when a post comes through its API: Wingpost sends the card.
    expect(post.content).toEqual({
      article: {
        source: 'https://files.example/article',
        title: 'Wingpost & you—at home – it’s',
        description: "Self-hosted posting that's yours",
        thumbnail: expect.stringMatching(/^urn:li:image:/),
      },
    })
  })

  test('a LinkedIn post that went through without saying its id is never sent again', async () => {
    up.clear()
    up.fail['api.linkedin.com/rest/posts'] = { status: 201, body: {}, method: 'POST', times: 1 }
    const p = await c.ok('posts.save', { channels: ['linkedin'], text: 'Once only', action: 'now' })
    const done = await waitForPost(c, p.id, 'failed')
    expect(done.targets[0].error).toStartWith(
      'LinkedIn did not say which post it made. Not sure LinkedIn got the post',
    )
    expect(up.find((x) => x.path === '/rest/posts' && x.method === 'POST')).toHaveLength(1)
  })

  test('Telegram gets the text under the images, or after them when it is too long for a caption', async () => {
    await connectTelegram(c)
    const a = await upload('one.png')
    const b = await upload('two.png')
    const sent = () =>
      up
        .find((x) => x.host === 'api.telegram.org' && /\/send\w+$/.test(x.path))
        .map((x) => ({ method: x.path.split('/').at(-1), body: x.body }))
    const send = async (text: string, media: { id: string }[]) => {
      up.clear()
      const p = await c.ok('posts.save', { channels: ['telegram'], text, media, action: 'now' })
      return (await waitForPost(c, p.id, 'published')).targets[0]
    }
    const t = await send('Short news', [{ id: a.id }, { id: b.id }])
    const [album] = sent()
    expect(album.method).toBe('sendMediaGroup')
    expect(album.body.chat_id).toBe('@mychannel')
    expect(JSON.parse(album.body.media)).toEqual([
      { type: 'photo', media: 'attach://f0', caption: 'Short news' },
      { type: 'photo', media: 'attach://f1' },
    ])
    // Each photo is a message: all are kept, and the link goes to the first.
    const [first] = t.remoteId.split(',')
    expect(t.remoteId.split(',')).toHaveLength(2)
    expect(t.remoteUrl).toBe(`https://t.me/mychannel/${first}`)
    // Over 1024 characters: the photo goes first, then the text as its own message.
    const long = 'a'.repeat(1500)
    await send(long, [{ id: a.id }])
    expect(sent().map((x) => [x.method, x.body.caption ?? x.body.text ?? null])).toEqual([
      ['sendPhoto', null],
      ['sendMessage', long],
    ])
    // A GIF on its own keeps moving.
    const gif = await addFile(c, GIF, 'moving.gif')
    await send('Look', [{ id: gif.id }])
    expect(sent().map((x) => [x.method, x.body.caption])).toEqual([['sendAnimation', 'Look']])
    await send('Just text', [])
    expect(sent()).toEqual([
      { method: 'sendMessage', body: { chat_id: '@mychannel', text: 'Just text' } },
    ])
    // Telegram's limit is 4096; the thread is joined into one message.
    const check = (text: string) =>
      c.ok('posts.check', { channels: ['telegram'], text, action: 'now' })
    expect((await check('a'.repeat(4097))).problems).toEqual([
      'The Telegram version is 1 character too long.',
    ])
    // A photo at most 20 times as tall as wide; a very long one goes as a smaller copy.
    const banner = await addFile(c, photo(60, 1300), 'banner.png')
    const scroll = await addFile(c, photo(300, 5100), 'scroll.png')
    const withFile = async (m: { id: string }) =>
      (
        await c.ok('posts.check', {
          channels: ['telegram'],
          text: 'Shot',
          media: [m],
          action: 'now',
        })
      ).problems
    expect(await withFile(banner)).toEqual([
      'banner.png is too tall for Telegram, which takes photos up to 1:20. Crop it first.',
    ])
    expect(await withFile(scroll)).toEqual([])
    // A GIF goes as an animation, which has no shape limit.
    const tall = Buffer.from(GIF)
    tall.writeUInt16LE(40, 6)
    tall.writeUInt16LE(1000, 8)
    expect(await withFile(await addFile(c, tall, 'tall.gif'))).toEqual([])
    // Telegram plays MP4 and MOV; a WebM would go as a file to download.
    const webm = new Uint8Array([
      0x1a,
      0x45,
      0xdf,
      0xa3,
      0x8f,
      0x42,
      0x86,
      0x81,
      0x01,
      0x42,
      0x82,
      0x84,
      ...new TextEncoder().encode('webm'),
    ])
    expect(await withFile(await addFile(c, webm, 'clip.webm'))).toEqual([
      'clip.webm: Telegram takes only MP4 or MOV videos.',
    ])
    // A video goes with its size, so it shows in shape (not square) and plays while it loads.
    const clip = await addFile(c, mp4(3, { width: 1280, height: 720 }), 'wide.mp4')
    await send('Watch', [{ id: clip.id }, { id: a.id }])
    expect(JSON.parse(sent()[0].body.media)[0]).toMatchObject({
      type: 'video',
      width: 1280,
      height: 720,
      supports_streaming: true,
    })
    await send('Watch', [{ id: clip.id }])
    expect(sent()[0]).toMatchObject({
      method: 'sendVideo',
      body: { width: '1280', height: '720', supports_streaming: 'true' },
    })
  })

  test('a Telegram post whose text failed after its photo sends the text, even edited short', async () => {
    await connectTelegram(c)
    const img = await upload('first.png')
    up.fail['api.telegram.org/bot42:tg-secret/sendMessage'] = {
      status: 403,
      body: { ok: false, error_code: 403, description: 'Forbidden: bot is not a member' },
      times: 1,
    }
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['telegram'],
      text: 'a'.repeat(1500),
      media: [{ id: img.id }],
      action: 'now',
    })
    const failed = await waitForPost(c, p.id, 'failed')
    expect(failed.targets[0].error).toStartWith('Part 2 of 2 failed (part 1 is out): ')
    // The photo is out; the text, now short enough for a caption, still goes on its own.
    await c.ok('posts.save', {
      id: p.id,
      channels: ['telegram'],
      text: 'Short now',
      media: [{ id: img.id }],
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    expect(
      up
        .find((x) => /\/send\w+$/.test(x.path))
        .map((x) => [x.path.split('/').at(-1), x.body.caption ?? x.body.text ?? null]),
    ).toEqual([
      ['sendPhoto', null],
      ['sendMessage', 'a'.repeat(1500)],
      ['sendMessage', 'Short now'],
    ])
  })

  test('a Telegram limit waits as long as Telegram asks', async () => {
    up.fail['api.telegram.org/bot42:tg-secret/sendMessage'] = {
      status: 429,
      body: {
        ok: false,
        error_code: 429,
        description: 'Too Many Requests: retry after 2',
        parameters: { retry_after: 2 },
      },
      times: 1,
    }
    up.clear()
    const p = await c.ok('posts.save', { channels: ['telegram'], text: 'Slow down', action: 'now' })
    await waitForPost(c, p.id, 'published')
    const tries = up.seen.filter((x) => x.path.endsWith('/sendMessage'))
    expect(tries.length).toBe(2)
    expect(tries[1].at - tries[0].at).toBeGreaterThanOrEqual(1900)
  })

  test('a Telegram answer cut short is not taken as a refusal: the message may be out, so it is not sent again', async () => {
    await connectTelegram(c)
    const key = 'api.telegram.org/bot42:tg-secret/sendMessage'
    up.fail[key] = { status: 200, body: '', times: 1 }
    up.clear()
    try {
      const p = await c.ok('posts.save', {
        channels: ['telegram'],
        text: 'Cut short',
        action: 'now',
      })
      const done = await waitForPost(c, p.id, 'failed')
      expect(done.targets[0].error).toContain('Not sure Telegram got the post')
      await Bun.sleep(500) // time for any try
      expect(up.seen.filter((x) => x.path.endsWith('/sendMessage'))).toHaveLength(1)
    } finally {
      delete up.fail[key]
    }
  })

  test("a long Discord thread waits out Discord's limit of 5 messages in 2 seconds, in one try", async () => {
    await connectDiscord(c)
    up.fail['discord.com/api/webhooks/111/dc-secret'] = {
      status: 429,
      body: { message: 'You are being rate limited.', retry_after: 0.3, global: false },
      method: 'POST',
      times: 2,
    }
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['discord'],
      text: 'Part one',
      thread: ['Part two', 'Part three'],
      action: 'now',
    })
    const done = await waitForPost(c, p.id, 'published')
    expect([done.attempts, done.failReason]).toEqual([1, null])
    const sent = up.find((x) => x.path.endsWith('/111/dc-secret') && x.method === 'POST')
    expect(sent).toHaveLength(5)
    expect(sent[1].at - sent[0].at).toBeGreaterThanOrEqual(250)
  })

  test('a gateway error in front of Discord is not sent again on a guess: Discord may have posted it', async () => {
    await connectDiscord(c)
    up.fail['discord.com/api/webhooks/111/dc-secret'] = {
      status: 504,
      body: '<html><head><title>504 Gateway Time-out</title></head></html>',
      method: 'POST',
      times: 1,
    }
    up.clear()
    try {
      const p = await c.ok('posts.save', { channels: ['discord'], text: 'Once', action: 'now' })
      const done = await waitForPost(c, p.id, 'failed')
      expect(done.targets[0].error).toContain('Not sure Discord got the post')
      await Bun.sleep(500) // time for any try
      expect(up.find((x) => x.host === 'discord.com' && x.method === 'POST')).toHaveLength(1)
    } finally {
      delete up.fail['discord.com/api/webhooks/111/dc-secret']
    }
  })

  test('Discord gets each thread post as its own message, with the images and their alt text, up to 25 MB', async () => {
    await connectDiscord(c)
    const a = await upload('one.png')
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['discord'],
      text: 'Release notes ¯\\_(ツ)_/¯ for 2*3*4: https://example.com/a_b_c',
      thread: ['- More below'],
      media: [{ id: a.id }],
      action: 'now',
    })
    const t = (await waitForPost(c, p.id, 'published')).targets[0]
    const sent = up
      .find((x) => x.host === 'discord.com' && x.method === 'POST')
      .map((x) => ({ ...x.body, payload: JSON.parse(x.body.payload_json), wait: x.query.wait }))
    // Discord reads Markdown: the words show as written, and the link still works.
    expect(sent.map((x) => x.payload.content)).toEqual([
      'Release notes ¯\\\\\\_(ツ)\\_/¯ for 2\\*3\\*4: https://example.com/a_b_c',
      '\\- More below',
    ])
    const [first, second] = sent
    expect(first.wait).toBe('true')
    expect(first.payload.attachments).toEqual([
      { id: 0, filename: 'one.png', description: 'A tiny test image' },
    ])
    expect(first['files[0]']).toStartWith('<file one.png')
    expect(second.payload.attachments).toEqual([])
    expect(t.remoteUrl).toBe(`https://discord.com/channels/333/222/${t.remoteId}`)
    // A file named without its type (an agent's file from a link) goes as what it is, so Discord
    // shows it as a photo.
    const bare = await upload('photo')
    up.clear()
    const q = await c.ok('posts.save', {
      channels: ['discord'],
      text: 'Bare name',
      media: [{ id: bare.id }],
      action: 'now',
    })
    await waitForPost(c, q.id, 'published')
    const named = up.find((x) => x.host === 'discord.com' && x.method === 'POST')[0]
    expect(JSON.parse(named.body.payload_json).attachments[0].filename).toBe('photo.png')
    expect(named.body['files[0]']).toStartWith('<file photo.png')
    const check = (text: string) =>
      c.ok('posts.check', { channels: ['discord'], text, action: 'now' })
    expect((await check('a'.repeat(2001))).problems).toEqual([
      'The Discord version is 1 character too long.',
    ])
    // Each file up to 20 MB, and 25 MB in one message.
    const clip = (size = 9_000_000) => {
      const b = new Uint8Array(size)
      b.set([0, 0, 0, 0x18, ...new TextEncoder().encode('ftypmp42')])
      return addFile(c, b, 'clip.mp4')
    }
    const clips = [await clip(), await clip(), await clip()]
    // Videos and photos go together, as Discord takes any files.
    expect(
      (
        await c.ok('posts.check', {
          channels: ['discord'],
          text: 'Mixed',
          media: [clips[0], clips[1], a].map((m) => ({ id: m.id })),
          action: 'now',
        })
      ).problems,
    ).toEqual([])
    expect(
      (
        await c.ok('posts.check', {
          channels: ['discord'],
          text: 'Clips',
          media: clips.map((m) => ({ id: m.id })),
          action: 'now',
        })
      ).problems,
    ).toContain('These files are 27 MB together; Discord takes 25 MB in one post.')
    // A big photo goes out shrunk under 20 MB, so it counts as that.
    const big = await addFile(c, photo(2800, 2600), 'big.png')
    expect(big.size).toBeGreaterThan(21_000_000)
    const small = await clip(4_000_000)
    expect(
      (
        await c.ok('posts.check', {
          channels: ['discord'],
          text: 'Big photo and a clip',
          media: [big, small].map((m) => ({ id: m.id })),
          action: 'now',
        })
      ).problems,
    ).toEqual([])
    for (const m of [...clips, big, small]) await c.ok('media.remove', { id: m.id })
  })

  test('a Discord webhook in a forum channel opens a forum post, and the thread goes in it', async () => {
    await connectDiscord(c)
    up.state.dcForum = true
    up.clear()
    try {
      const p = await c.ok('posts.save', {
        channels: ['discord'],
        text: 'Release notes\nAll the details',
        thread: ['More below'],
        action: 'now',
      })
      const t = (await waitForPost(c, p.id, 'published')).targets[0]
      const sent = () =>
        up
          .find((x) => x.host === 'discord.com' && x.method === 'POST')
          .map((x) => [
            JSON.parse(x.body.payload_json).thread_name ?? null,
            x.query.thread_id ?? null,
          ])
      // Refused without a title, then a forum post titled with its first line.
      expect(sent()).toEqual([
        [null, null],
        ['Release notes', null],
        [null, t.remoteId],
      ])
      expect(t.remoteUrl).toBe(`https://discord.com/channels/333/${t.remoteId}/${t.remoteId}`)

      // Stopped after the forum post opened: the next try puts the rest straight in it.
      up.clear()
      up.fail['discord.com/api/webhooks/111/dc-secret'] = {
        status: 503,
        body: { message: 'Busy' },
        method: 'POST',
        after: 2,
        times: 1,
      }
      const q = await c.ok('posts.save', {
        channels: ['discord'],
        text: 'Second notes\nMore',
        thread: ['And more'],
        action: 'now',
      })
      const t2 = (await waitForPost(c, q.id, 'published')).targets[0]
      expect(sent()).toEqual([
        [null, null],
        ['Second notes', null],
        [null, t2.remoteId],
        [null, t2.remoteId],
      ])
      expect(t2.remoteUrl).toBe(`https://discord.com/channels/333/${t2.remoteId}/${t2.remoteId}`)
    } finally {
      up.state.dcForum = false
      delete up.fail['discord.com/api/webhooks/111/dc-secret']
    }
  })

  test('a file too big for a channel is refused before anything is sent', async () => {
    await connectDiscord(c)
    await connectTelegram(c)
    // A small file padded out to `mb`.
    const send = (name: string, head: ArrayLike<number>, mb: number) => {
      const bytes = new Uint8Array(mb * 1_000_000)
      bytes.set(head)
      return addFile(c, bytes, name)
    }
    const photo = await send('big.png', PNG, 1.1)
    const clip = await send('big.mp4', [0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70], 21)
    const problems = async (channel: string, ...ids: string[]) =>
      (
        await c.ok('posts.check', {
          channels: [channel],
          text: '',
          media: ids.map((id) => ({ id })),
          action: 'now',
        })
      ).problems
    // A photo is made smaller when it goes out; a GIF cannot be, or it would stop moving.
    expect(await problems('bluesky', photo.id)).toEqual([])
    expect(await problems('discord', clip.id)).toEqual([
      'big.mp4 is larger than 20 MB, the Discord limit.',
    ])
    expect(await problems('telegram', clip.id)).toEqual([])
    // X takes animated GIFs up to 15 MB, other images up to 5.
    const gif = await send('big.gif', GIF, 6)
    const png = await send('six.png', PNG, 6)
    expect(await problems('x', gif.id)).toEqual([])
    expect(await problems('x', png.id)).toEqual([])
    // Bluesky would show a GIF still, so it says that, not that the file is too big.
    expect(await problems('bluesky', gif.id)).toEqual([
      'big.gif: Bluesky takes only JPEG, PNG or WebP images.',
    ])
    // Telegram sends a GIF as an animation, up to 50 MB like a video; a photo stops at 10.
    const moving = await send('moving.gif', GIF, 12)
    expect(await problems('telegram', moving.id)).toEqual([])
    // On X a GIF goes out alone; on Telegram too, since an album would show it still.
    expect(await problems('x', gif.id, photo.id)).toEqual([
      'X takes one GIF on its own, with no other files.',
    ])
    expect(await problems('telegram', photo.id, gif.id)).toEqual([
      'Telegram takes one GIF on its own, with no other files.',
    ])
    for (const m of [photo, clip, gif, png, moving]) await c.ok('media.remove', { id: m.id })
  })

  test('a scheduled post goes out at its time', async () => {
    const at = new Date(Date.now() + 1500)
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Later',
      action: 'schedule',
      scheduledAt: at,
    })
    expect((await c.ok('posts.get', { id: p.id })).status).toBe('scheduled')
    const done = await waitForPost(c, p.id, 'published', 10_000)
    expect(done.publishedAt.getTime()).toBeGreaterThanOrEqual(at.getTime())
  }, 20_000)

  test('a post that is too long, in the past or has no channels is refused with a reason', async () => {
    const save = (input: object) => c.err('posts.save', { channels: ['x'], text: 'hi', ...input })
    expect(await save({ text: 'a'.repeat(281), action: 'now' })).toBe(
      '400 The X version is 1 character too long.',
    )
    expect(await save({ action: 'schedule' })).toBe('400 Pick a date and time.')
    expect(await save({ action: 'schedule', scheduledAt: new Date(Date.now() - 3600_000) })).toBe(
      '400 That time is in the past. Pick a later time or use Publish now.',
    )
    expect(await save({ channels: [], action: 'now' })).toBe('400 Pick at least one channel.')
    // An account with no keys yet can hold a draft, but nothing can go out on it.
    const fresh = await c.ok('channels.add', { platform: 'bluesky' })
    expect(await save({ channels: [fresh.id], action: 'now' })).toBe(
      `400 ${fresh.name} is not set up yet. Finish it in Settings › Channels.`,
    )
    const kept = await c.ok('posts.save', { channels: [fresh.id], text: 'hi', action: 'draft' })
    await c.ok('posts.remove', { id: kept.id })
    await c.ok('channels.remove', { id: fresh.id })
    const pub = (await c.ok<any[]>('posts.list', { status: ['published'] }))[0]
    expect(await save({ id: pub.id, action: 'draft' })).toBe(
      '409 This post is already published and cannot be changed.',
    )
    // A channel picked twice goes out once; a file that is gone is named, not a server error.
    const twice = await c.ok('posts.save', { channels: ['x', 'x'], text: 'hi', action: 'draft' })
    expect(twice.channels).toEqual(['x'])
    await c.ok('posts.remove', { id: twice.id })
    expect(await save({ media: [{ id: 'gone' }], action: 'draft' })).toBe(
      '400 A file in this post is not in the media library: it was deleted, or its id is wrong. Take it off the post.',
    )
    // X counts every link as 23 characters.
    const url = 'https://example.com/' + 'a'.repeat(300)
    expect(
      (await c.call('posts.check', { channels: ['x'], text: url, action: 'now' })).data.problems,
    ).toEqual([])
    // A name typed without https:// is a link there too, accented letters and all: 260 + 5 + 23.
    const bare = 'a'.repeat(260) + ' see café.fr/menu'
    expect(
      (await c.call('posts.check', { channels: ['x'], text: bare, action: 'now' })).data.problems,
    ).toEqual(['The X version is 8 characters too long.'])
    // Digits of other scripts are text there, not a link: 270 + 5.
    const digits = 'a'.repeat(270) + ' ١.fr'
    expect(
      (await c.call('posts.check', { channels: ['x'], text: digits, action: 'now' })).data.problems,
    ).toEqual([])
  })

  test('a failed post is tried again, then shows why it failed, and Retry works', async () => {
    up.fail['api.x.com/2/tweets'] = {
      status: 503,
      body: { title: 'Service Unavailable' },
      times: 10,
    }
    const p = await c.ok('posts.save', { channels: ['x', 'bluesky'], text: 'Flaky', action: 'now' })
    const failed = await waitForPost(c, p.id, 'failed', 15_000)
    expect(failed.attempts).toBe(4)
    expect(failed.failReason).toContain('X: X post failed (503)')
    expect(failed.targets.find((t: any) => t.channelId === 'bluesky').status).toBe('published')
    const state = await c.ok('state')
    expect(state.counts.failed).toBeGreaterThan(0)

    delete up.fail['api.x.com/2/tweets']
    const before = up.find((x) => x.path.endsWith('createRecord')).length
    await c.ok('posts.retry', { id: p.id })
    const ok = await waitForPost(c, p.id, 'published')
    expect(ok.targets.every((t: any) => t.status === 'published')).toBe(true)
    // Bluesky was not posted twice.
    expect(up.find((x) => x.path.endsWith('createRecord')).length).toBe(before)
    expect(await c.err('posts.retry', { id: p.id })).toBe('409 Only failed posts can be retried.')
    // Activity names only X, where it failed and was tried again: Bluesky had it already.
    const log = (await c.ok<any[]>('audit.list', { q: 'Flaky' })).map((e) => e.summary)
    expect(log).toContain('Retried “Flaky” on X')
    expect(log.some((e) => e.startsWith('Could not publish “Flaky” on X.'))).toBe(true)
  }, 30_000)

  test('a failed post dragged to a later time goes out then', async () => {
    // A web page from a firewall in front of X shows as its title, not as HTML.
    up.fail['api.x.com/2/tweets'] = {
      status: 400,
      body: '<!DOCTYPE html>\n<html><head><title>Blocked &amp; logged</title></head><body><h1>No</h1></body></html>',
      times: 1,
    }
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Moved on', action: 'now' })
    const failed = await waitForPost(c, p.id, 'failed')
    expect(failed.targets[0].error).toBe('X post failed (400): Blocked & logged')
    expect(await c.err('posts.move', { id: p.id, at: new Date(Date.now() - 86400_000) })).toBe(
      '400 That time is in the past.',
    )
    const moved = await c.ok('posts.move', { id: p.id, at: new Date(Date.now() + 1000) })
    expect(moved.status).toBe('scheduled')
    expect(moved.failReason).toBeNull()
    await waitForPost(c, p.id, 'published')
  })

  test('a post waiting out a limit, dragged to another time, tries a channel that failed again', async () => {
    // X refuses it, and Bluesky asks to wait 3 hours: the post waits, saying both.
    up.fail['api.x.com/2/tweets'] = {
      status: 403,
      body: { title: 'Forbidden', detail: 'Not allowed' },
      method: 'POST',
      times: 1,
    }
    up.fail['com.atproto.repo.createRecord'] = {
      status: 429,
      body: { error: 'RateLimitExceeded', message: 'Rate Limit Exceeded' },
      headers: { 'ratelimit-reset': String(Math.ceil((Date.now() + 3 * 3600_000) / 1000)) },
      times: 1,
    }
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Dragged on',
      action: 'now',
    })
    const held = await until(async () => {
      const r = await c.ok('posts.get', { id: p.id })
      return r.failReason?.includes('Trying again at') && r
    })
    expect(held.status).toBe('scheduled')
    expect(held.targets.find((t: any) => t.channelId === 'x').status).toBe('failed')
    // Dragged: the old reason goes, and X is asked again at the new time.
    const moved = await c.ok('posts.move', { id: p.id, at: new Date(Date.now() + 1000) })
    expect(moved.failReason).toBeNull()
    expect(moved.targets.map((t: any) => t.status)).toEqual(['pending', 'pending'])
    const after = await until(async () => {
      const r = await c.ok('posts.get', { id: p.id })
      return r.targets.find((t: any) => t.channelId === 'x').status === 'published' && r
    })
    expect(up.find((x) => x.path === '/2/tweets' && x.method === 'POST')).toHaveLength(2)
    // Bluesky still waits for its limit, and says so again.
    expect(after.status).toBe('scheduled')
    await c.ok('posts.remove', { id: p.id })
  })

  test('an expired Bluesky sign-in is renewed quietly', async () => {
    up.expireBluesky()
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'after a long weekend',
      action: 'now',
    })
    const done = await waitForPost(c, p.id, 'published')
    expect(done.targets[0].status).toBe('published')
    const paths = up.seen.map((x) => x.path.split('/').pop())
    expect(paths).toContain('com.atproto.server.refreshSession')
    expect(paths).not.toContain('com.atproto.server.createSession')
    // The next call uses the new access token.
    const last = up.seen.filter((x) => x.path.endsWith('createRecord')).at(-1)!
    expect(last.headers.authorization).toMatch(/^Bearer acc\d+$/)
    expect(last.headers.authorization).not.toBe('Bearer acc')
  })

  test('a rejected post fails at once instead of retrying', async () => {
    up.fail['api.x.com/2/tweets'] = {
      status: 403,
      body: { detail: 'You are not allowed to create a Tweet with duplicate content.' },
      times: 5,
    }
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Same again', action: 'now' })
    const failed = await waitForPost(c, p.id, 'failed')
    expect(failed.attempts).toBe(1)
    expect(failed.failReason).toContain('duplicate content')
    const [log] = await c.ok<any[]>('audit.list', { action: 'post.failed' })
    expect(log.actor).toBe('System')
    expect(log.summary).toStartWith('Could not publish “Same again” on X')

    // X's own words for a refused field, not its generic "One or more parameters" line.
    up.fail['api.x.com/2/tweets'] = {
      status: 400,
      body: {
        title: 'Invalid Request',
        detail: 'One or more parameters to your request was invalid.',
        errors: [{ message: '$.reply_settings: must be one of [following, mentionedUsers]' }],
      },
      times: 1,
    }
    const q = await c.ok('posts.save', { channels: ['x'], text: 'Odd field', action: 'now' })
    const bad = await waitForPost(c, q.id, 'failed')
    expect(bad.failReason).toContain('reply_settings: must be one of')
    delete up.fail['api.x.com/2/tweets']
  })

  test('a rate limit waits as long as the platform asks, or until Bluesky says it resets', async () => {
    up.fail['com.atproto.repo.createRecord'] = {
      status: 429,
      body: { error: 'RateLimitExceeded', message: 'Rate Limit Exceeded' },
      headers: { 'retry-after': '2' },
      times: 1,
    }
    up.clear()
    const p = await c.ok('posts.save', { channels: ['bluesky'], text: 'Busy day', action: 'now' })
    await waitForPost(c, p.id, 'published')
    const tries = up.seen.filter((x) => x.path.endsWith('createRecord'))
    expect(tries.length).toBe(2)
    expect(tries[1].at - tries[0].at).toBeGreaterThanOrEqual(1900)
    // Bluesky itself says when its limit resets, in epoch seconds.
    const reset = Math.ceil((Date.now() + 2000) / 1000)
    up.fail['com.atproto.repo.createRecord'] = {
      status: 429,
      body: { error: 'RateLimitExceeded', message: 'Rate Limit Exceeded' },
      headers: { 'ratelimit-reset': String(reset) },
      times: 1,
    }
    up.clear()
    const q = await c.ok('posts.save', { channels: ['bluesky'], text: 'Busy night', action: 'now' })
    await waitForPost(c, q.id, 'published')
    const again = up.seen.filter((x) => x.path.endsWith('createRecord'))
    expect(again.length).toBe(2)
    // Not before that time (the clock started before the post was saved, so no fixed gap).
    expect(again[1].at).toBeGreaterThanOrEqual(reset * 1000 - 100)
  })

  test('waiting out a rate limit is not a try: a blip after a few waits is still tried again', async () => {
    const key = 'com.atproto.repo.createRecord'
    const busy = {
      status: 429,
      body: { error: 'RateLimitExceeded' },
      headers: { 'retry-after': '1' },
    }
    up.fail[key] = { ...busy, times: 3 }
    up.clear()
    const calls = () => up.seen.filter((x) => x.path.endsWith('createRecord')).length
    const p = await c.ok('posts.save', { channels: ['bluesky'], text: 'Waited', action: 'now' })
    await until(async () => calls() === 3)
    up.fail[key] = { status: 503, body: { error: 'Down' }, times: 1 }
    const done = await waitForPost(c, p.id, 'published', 20_000)
    expect(calls()).toBe(5)
    // Two tries: the blip and the one that went out.
    expect(done.attempts).toBe(2)
  }, 30_000)

  test("a Mastodon limit waits for the server's reset time", async () => {
    up.fail['social.example/api/v1/statuses'] = {
      status: 429,
      method: 'POST',
      body: { error: 'Too many requests' },
      headers: { 'x-ratelimit-reset': new Date(Date.now() + 2500).toISOString() },
      times: 1,
    }
    up.clear()
    const p = await c.ok('posts.save', { channels: ['mastodon'], text: 'Busy', action: 'now' })
    await waitForPost(c, p.id, 'published')
    const tries = up.find((x) => x.path === '/api/v1/statuses' && x.method === 'POST')
    expect(tries.length).toBe(2)
    expect(tries[1].at - tries[0].at).toBeGreaterThanOrEqual(1900)
  })

  test("an X limit waits for X's reset time; a daily cap says when it tries again and holds up no other channel", async () => {
    const xPosts = (t: string) =>
      up.find((x) => x.path === '/2/tweets' && x.method === 'POST' && x.body?.text === t)
    const secs = (ms: number) => String(Math.ceil((Date.now() + ms) / 1000))
    up.fail['api.x.com/2/tweets'] = {
      status: 429,
      body: { title: 'Too Many Requests' },
      method: 'POST',
      times: 1,
      headers: { 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': secs(3000) },
    }
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Window limit', action: 'now' })
    await waitForPost(c, p.id, 'published', 15_000)
    const tries = xPosts('Window limit')
    expect(tries).toHaveLength(2)
    expect(tries[1].at - tries[0].at).toBeGreaterThanOrEqual(1900)

    up.fail['api.x.com/2/tweets'] = {
      status: 429,
      body: { title: 'Too Many Requests' },
      method: 'POST',
      times: 1,
      headers: {
        'x-user-limit-24hour-remaining': '0',
        'x-user-limit-24hour-reset': secs(3 * 3600_000),
      },
    }
    // Bluesky has a blip at the same time: it tries again soon, not when X does.
    up.fail['com.atproto.repo.createRecord'] = { status: 503, body: { error: 'Busy' }, times: 1 }
    up.clear()
    const q = await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Daily cap',
      action: 'now',
    })
    const held = await until(async () => {
      const x = await c.ok('posts.get', { id: q.id })
      return x.failReason && x
    })
    expect(held.failReason).toMatch(
      /^X: .*Trying again at ([A-Z][a-z]{2} \d{1,2}, )?\d{1,2}:\d\d [AP]M\./m,
    )
    const out = await until(async () => {
      const x = await c.ok('posts.get', { id: q.id })
      return x.targets.find((t: any) => t.channelId === 'bluesky').status === 'published' && x
    })
    expect(up.find((x) => x.path.endsWith('createRecord'))).toHaveLength(2)
    await Bun.sleep(2000) // the usual backoff would have used up every try by now
    const now = await c.ok('posts.get', { id: q.id })
    expect(now.status).toBe('scheduled')
    expect(now.failReason).toBe(out.failReason)
    expect(now.failReason).not.toContain('Bluesky')
    expect(xPosts('Daily cap')).toHaveLength(1)
    // Waiting hours for X is nothing to watch, and resuming the queue does not send it now.
    expect((await c.ok('state')).publishingSoon).toBe(false)
    await c.ok('settings.setQueuePaused', { paused: true })
    expect((await c.ok('settings.setQueuePaused', { paused: false })).due).toBe(0)
    // Fixing the X version and pressing Publish now keeps the wait: X is not asked again yet.
    const fix = await c.ok('posts.get', { id: q.id })
    await c.ok('posts.save', {
      id: q.id,
      channels: ['x', 'bluesky'],
      text: 'Daily cap',
      overrides: { x: 'Daily cap, fixed' },
      action: 'now',
      updatedAt: fix.updatedAt,
    })
    await Bun.sleep(1500)
    expect(up.find((x) => x.path === '/2/tweets' && x.method === 'POST')).toHaveLength(1)
    const after = await c.ok('posts.get', { id: q.id })
    expect(after.status).toBe('scheduled')
    expect(after.failReason).toMatch(/^X: .*Trying again at/)
    // Live on Bluesky already, so it cannot go back to being a draft.
    const draft = await c.call('posts.save', {
      id: q.id,
      channels: ['x', 'bluesky'],
      text: 'Daily cap',
      action: 'draft',
      updatedAt: after.updatedAt,
    })
    expect(draft.status).toBe(409)
    expect(draft.error.message).toContain('cannot be a draft again')
    await c.ok('posts.remove', { id: q.id })
    // Deleting it takes it down on Bluesky first, and Activity says so.
    expect((await c.ok('audit.list', { action: 'post.takedown' }))[0].summary).toMatch(
      /^Deleting the post “Daily cap” on .+, taking it down there first$/,
    )
  }, 30_000)

  test('a big upload on a slow line gets more time', async () => {
    // A valid PNG with 2 MB of padding after it, on a line where the answer takes 2.5 s.
    const m = await addFile(c, new Blob([PNG, new Uint8Array(2 * 1024 * 1024)]), 'big.png')
    up.fail['/555/photos'] = {
      status: 200,
      body: { id: 'ph-slow', post_id: '555_slow' },
      hangMs: 2500,
      times: 1,
    }
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['facebook'],
      text: 'Big picture',
      media: [{ id: m.id }],
      action: 'now',
    })
    const done = await until(async () => {
      const x = await c.ok('posts.get', { id: p.id })
      return ['published', 'failed'].includes(x.status) && x
    }, 15_000)
    expect([done.status, done.failReason]).toEqual(['published', null])
    // In one try: the first did not time out.
    expect(up.find((x) => x.path.endsWith('/555/photos'))).toHaveLength(1)
  }, 20_000)

  test('a platform that never answers times out and is retried', async () => {
    up.fail['com.atproto.repo.createRecord'] = { status: 200, body: {}, hangMs: 40_000, times: 1 }
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Slow network',
      action: 'now',
    })
    const done = await waitForPost(c, p.id, 'published', 15_000)
    expect(done.attempts).toBe(2)
    // Other jobs were not stuck behind it.
    const q = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Right after',
      action: 'now',
    })
    await waitForPost(c, q.id, 'published')
  }, 30_000)

  test('a slow channel does not hold up the others', async () => {
    // Bluesky goes first and answers just inside the time limit.
    up.fail['com.atproto.repo.createRecord'] = { status: 200, body: {}, lost: true, hangMs: 800 }
    const p = await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'One slow, one quick',
      action: 'now',
    })
    // X is live while Bluesky is still sending.
    const mid = await until(async () => {
      const r = await c.ok('posts.get', { id: p.id })
      return r.targets.find((t: any) => t.channelId === 'x').status === 'published' && r
    }, 700)
    expect(mid.targets.find((t: any) => t.channelId === 'bluesky').status).not.toBe('published')
    await waitForPost(c, p.id, 'published')
  })

  test('posts waiting their turn on a slow channel do not hold up other channels', async () => {
    // Six Bluesky posts, each answered after 0.7 s, go out one after another.
    up.fail['com.atproto.repo.createRecord'] = {
      status: 200,
      body: {},
      lost: true,
      hangMs: 700,
      times: 6,
    }
    up.clear()
    const slow = []
    for (let i = 1; i <= 6; i++)
      slow.push(
        await c.ok('posts.save', { channels: ['bluesky'], text: `Slow ${i}`, action: 'now' }),
      )
    await until(async () => up.find((x) => x.path.endsWith('createRecord')).length > 0)
    // An X post made now goes out at once, not after the Bluesky ones.
    const x = await c.ok('posts.save', { channels: ['x'], text: 'Quick', action: 'now' })
    await waitForPost(c, x.id, 'published', 1500)
    expect((await c.ok('posts.get', { id: slow[5].id })).status).not.toBe('published')
    for (const p of slow) await waitForPost(c, p.id, 'published', 8000)
  }, 20_000)

  test('pausing the queue stops posts still waiting their turn on a channel', async () => {
    up.fail['com.atproto.repo.createRecord'] = {
      status: 200,
      body: {},
      lost: true,
      hangMs: 900,
      times: 3,
    }
    up.clear()
    const ps = []
    for (let i = 1; i <= 3; i++)
      ps.push(
        await c.ok('posts.save', { channels: ['bluesky'], text: `Lined up ${i}`, action: 'now' }),
      )
    // Paused while the first is on its way: it goes out, the two behind it wait.
    await until(async () => up.find((x) => x.path.endsWith('createRecord')).length > 0)
    await c.ok('settings.setQueuePaused', { paused: true })
    await waitForPost(c, ps[0].id, 'published', 3000)
    await Bun.sleep(1500)
    for (const p of ps.slice(1)) {
      const r = await c.ok('posts.get', { id: p.id })
      expect([r.status, r.failReason]).toEqual(['scheduled', null])
    }
    expect(up.find((x) => x.path.endsWith('createRecord'))).toHaveLength(1)
    // On resume they go out, in order.
    expect((await c.ok('settings.setQueuePaused', { paused: false })).due).toBe(2)
    for (const p of ps.slice(1)) await waitForPost(c, p.id, 'published', 5000)
    const texts = up
      .find((x) => x.path.endsWith('createRecord'))
      .map((x: any) => x.body.record.text)
    expect(texts).toEqual(['Lined up 1', 'Lined up 2', 'Lined up 3'])
  }, 20_000)

  test('an expired sign-in fails at once, says to reconnect, and marks the channel', async () => {
    up.fail['graph.facebook.com/v25.0/555/feed'] = {
      status: 400,
      body: { error: { message: 'Session has expired', type: 'OAuthException', code: 190 } },
      times: 1,
    }
    const p = await c.ok('posts.save', {
      channels: ['facebook'],
      text: 'Hello Page',
      action: 'now',
    })
    const failed = await waitForPost(c, p.id, 'failed')
    expect(failed.attempts).toBe(1)
    expect(failed.targets[0].error).toBe('The Facebook token expired. Reconnect Facebook.')
    const fb = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook')
    expect(fb.status).toBe('expired')
    // X and LinkedIn say so with a 401, and say what to do.
    await connectLinkedIn(c)
    up.fail['api.x.com/2/tweets'] = { status: 401, body: {}, times: 1, method: 'POST' }
    up.fail['api.linkedin.com/rest/posts'] = { status: 401, body: {}, times: 1, method: 'POST' }
    const both = await c.ok('posts.save', {
      channels: ['x', 'linkedin'],
      text: 'Hello all',
      action: 'now',
    })
    const out = await waitForPost(c, both.id, 'failed')
    expect(out.attempts).toBe(1)
    expect(Object.fromEntries(out.targets.map((t: any) => [t.channelId, t.error]))).toEqual({
      x: 'X rejected the keys. Check them or regenerate the access token.',
      linkedin: 'LinkedIn signed Wingpost out. Reconnect LinkedIn.',
    })
    const list = await c.ok<any[]>('channels.list')
    expect(list.filter((x) => x.id === 'x' || x.id === 'linkedin').map((x) => x.status)).toEqual([
      'expired',
      'expired',
    ])
    expect((await c.ok('channels.test', { id: 'x' })).ok).toBe(true)
    await connectLinkedIn(c)
  })

  test("a file's alt text changed in the library after scheduling leaves the post as scheduled", async () => {
    const img = await uploadPng(c, 'owner.png', 'What the owner wrote')
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Owner scheduled this',
      media: [{ id: img.id }],
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 3000),
    })
    // A Draft session cannot change the post, nor what it sends.
    const helper = await signIn(s, 'draft', 'Helper')
    await helper.ok('media.setAlt', { id: img.id, alt: 'Changed by the helper' })
    await waitForPost(c, p.id, 'published')
    const sent = up
      .find((x) => x.path.endsWith('createRecord'))
      .map((x) => x.body.record)
      .find((r) => r.text === 'Owner scheduled this')
    expect(sent.embed.images[0].alt).toBe('What the owner wrote')
  })

  test("a sent post keeps the alt text it went out with when the file's alt text changes later", async () => {
    const img = await uploadPng(c, 'dog.png', 'A dog')
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Look at this dog',
      media: [{ id: img.id }],
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    await c.ok('media.setAlt', { id: img.id, alt: 'A brown dog on a beach' })
    expect((await c.ok('posts.get', { id: p.id })).media[0].alt).toBe('A dog')
  })

  test('alt text written in Media later reaches a draft that uses the file, unless the draft has its own', async () => {
    const img = await uploadPng(c, 'chart.png', '')
    // As the composer saves it: with the alt text it shows, the file's own.
    const d = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Our numbers',
      media: [{ id: img.id, alt: '' }],
      action: 'draft',
    })
    const own = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Our numbers, described here',
      media: [{ id: img.id, alt: 'Sign-ups by month' }],
      action: 'draft',
    })
    await c.ok('media.setAlt', { id: img.id, alt: 'A bar chart of sign-ups by month' })
    expect((await c.ok('posts.get', { id: d.id })).media[0].alt).toBe(
      'A bar chart of sign-ups by month',
    )
    expect((await c.ok('posts.get', { id: own.id })).media[0].alt).toBe('Sign-ups by month')
  })

  test('the workspace name is kept on one line, and spaces around it do not count toward its length', async () => {
    const before = (await c.ok('state')).general.workspaceName
    await c.ok('settings.saveGeneral', { workspaceName: `  ${'a'.repeat(80)}  ` })
    expect((await c.ok('state')).general.workspaceName).toBe('a'.repeat(80))
    await c.ok('settings.saveGeneral', { workspaceName: 'Acme\nnews\u0000 desk' })
    expect((await c.ok('state')).general.workspaceName).toBe('Acme news desk')
    // Spaces inside count once, as kept.
    await c.ok('settings.saveGeneral', { workspaceName: `${'a'.repeat(39)}   ${'b'.repeat(39)}` })
    expect((await c.ok('state')).general.workspaceName).toBe(`${'a'.repeat(39)} ${'b'.repeat(39)}`)
    await c.ok('settings.saveGeneral', { workspaceName: before })
  })

  test('Add to queue picks the next free posting time', async () => {
    expect(await c.err('settings.saveGeneral', { timezone: 'Mars/Olympus' })).toBe(
      '400 Unknown time zone: Mars/Olympus',
    )
    expect(await c.err('settings.saveGeneral', { defaultTime: '9am' })).toBe(
      '400 Default time must look like 09:00',
    )
    // An offset is not a place to pick from.
    expect(await c.err('settings.saveGeneral', { timezone: '+05:30' })).toBe(
      '400 Unknown time zone: +05:30',
    )
    await c.ok('settings.saveGeneral', { timezone: 'UTC' })
    // Typed in any case, it is kept as named.
    await c.ok('settings.saveGeneral', { timezone: 'asia/ho_chi_minh', defaultTime: '09:00' })
    expect((await c.ok('state')).general.timezone).toBe('Asia/Ho_Chi_Minh')
    // Activity says what changed, in words.
    expect((await c.ok<any[]>('audit.list', { action: 'settings.general' }))[0].summary).toBe(
      'Changed the time zone to Asia/Ho_Chi_Minh',
    )
    await c.ok('channels.setPostingTimes', { id: 'bluesky', times: ['09:00', '18:00'] })
    const a = await c.ok('posts.save', { channels: ['bluesky'], text: 'Q1', action: 'queue' })
    const b = await c.ok('posts.save', { channels: ['bluesky'], text: 'Q2', action: 'queue' })
    const hm = (d: Date) =>
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Ho_Chi_Minh',
        hour: '2-digit',
        minute: '2-digit',
      }).format(d)
    expect(['09:00', '18:00']).toContain(hm(a.scheduledAt))
    expect(['09:00', '18:00']).toContain(hm(b.scheduledAt))
    expect(b.scheduledAt.getTime()).toBeGreaterThan(a.scheduledAt.getTime())
    expect(b.scheduledAt.getTime() - a.scheduledAt.getTime()).toBeLessThanOrEqual(24 * 3600_000)
    // The composer shows the next free time; the post being edited keeps its own time.
    const next = await c.ok('posts.nextSlot', { channels: ['bluesky'] })
    expect(next.at.getTime()).toBeGreaterThan(b.scheduledAt.getTime())
    expect(await c.ok('posts.nextSlot', { channels: ['bluesky'], exceptPost: b.id })).toEqual({
      at: b.scheduledAt,
      reason: null,
    })
  })

  test("open times show a time another channel's post takes, for the channels still free then", async () => {
    const was = Object.fromEntries(
      (await c.ok<any[]>('channels.list')).map((x) => [x.id, x.postingTimes]),
    )
    await c.ok('channels.setPostingTimes', { id: 'bluesky', times: ['10:00'] })
    await c.ok('channels.setPostingTimes', { id: 'x', times: ['10:00'] })
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Takes 10:00',
      action: 'queue',
    })
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(
      p.scheduledAt,
    )
    const open = (await c.ok('posts.openTimes', { dates: [date] }))[date]
    expect(open.find((o: any) => o.time === '10:00').channels).toEqual(['x'])
    // Add to queue for X agrees.
    expect((await c.ok('posts.nextSlot', { channels: ['x'] })).at).toEqual(p.scheduledAt)
    // A channel with no posting times of its own is open at the default time, as Add to queue uses.
    const plain = (await c.ok<any[]>('channels.list')).find(
      (x) => x.enabled && !x.postingTimes.length,
    )
    const later = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(
      p.scheduledAt.getTime() + 86_400_000,
    )
    const slots = (await c.ok('posts.openTimes', { dates: [later], channels: [plain.id] }))[later]
    expect(slots).toMatchObject([{ time: '09:00', channels: [plain.id] }])
    // A channel still waiting for its keys has no open times: a post could not be scheduled there.
    const waiting = await c.ok('channels.add', { platform: 'bluesky' })
    const all = (await c.ok('posts.openTimes', { dates: [later] }))[later]
    expect(all.flatMap((o: any) => o.channels)).not.toContain(waiting.id)
    await c.ok('channels.remove', { id: waiting.id })
    // With a channel that has its own times, it still goes at the default time when that comes first.
    const hm = (ms: number) =>
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Ho_Chi_Minh',
        hour: '2-digit',
        minute: '2-digit',
      }).format(ms)
    await c.ok('settings.saveGeneral', { defaultTime: hm(Date.now() + 61 * 60_000) })
    await c.ok('channels.setPostingTimes', { id: 'x', times: [hm(Date.now() + 121 * 60_000)] })
    const both = await c.ok('posts.nextSlot', { channels: ['x', plain.id] })
    expect(both.at).toEqual((await c.ok('posts.nextSlot', { channels: [plain.id] })).at)
    await c.ok('settings.saveGeneral', { defaultTime: '09:00' })
    await c.ok('posts.remove', { id: p.id })
    for (const id of ['bluesky', 'x'])
      await c.ok('channels.setPostingTimes', { id, times: was[id] })
  })

  test('when every posting time is taken, Add to queue says why', async () => {
    await c.ok('channels.setPostingTimes', { id: 'facebook', times: ['04:00'] })
    const ids: string[] = []
    for (let i = 0; i < 120; i++) {
      const r = await c.call('posts.save', {
        channels: ['facebook'],
        text: `Full ${i}`,
        action: 'queue',
      })
      if (r.status !== 200) break
      ids.push(r.data.id)
    }
    const why = 'No free posting time in the next 120 days. Add more posting times.'
    expect(await c.ok('posts.nextSlot', { channels: ['facebook'] })).toEqual({
      at: null,
      reason: why,
    })
    expect(
      await c.err('posts.save', { channels: ['facebook'], text: 'One more', action: 'queue' }),
    ).toBe(`400 ${why}`)
    for (const id of ids) await c.ok('posts.remove', { id })
    await c.ok('channels.setPostingTimes', { id: 'facebook', times: [] })
  })

  test('posting times survive clock changes', async () => {
    await c.ok('settings.saveGeneral', { timezone: 'America/New_York' })
    await c.ok('channels.setPostingTimes', {
      id: 'bluesky',
      times: ['01:30', '02:30', '03:30', '09:00'],
    })
    const open = async (date: string, channels?: string[]): Promise<any[]> =>
      (await c.ok('posts.openTimes', { dates: [date], channels }))[date]
    const iso = async (date: string) =>
      Object.fromEntries(
        (await open(date))
          .filter((t) => t.channels.includes('bluesky'))
          .map((t) => [t.time, new Date(t.at).toISOString()]),
      )
    const spring = dayIn('America/New_York', nextClockChange('America/New_York', true))
    const fall = dayIn('America/New_York', nextClockChange('America/New_York', false))
    // In March the clocks jump from 02:00 to 03:00, so 02:30 becomes 03:30 EDT, never 01:30. It is
    // offered once, as the 3:30 it is.
    expect(await iso(spring)).toEqual({
      '01:30': `${spring}T06:30:00.000Z`,
      '03:30': `${spring}T07:30:00.000Z`,
      '09:00': `${spring}T13:00:00.000Z`,
    })
    expect((await open(spring)).filter((t) => t.time === '03:30')).toHaveLength(1)
    // In November 01:30 happens twice; the first one (EDT) is used.
    expect((await iso(fall))['01:30']).toBe(`${fall}T05:30:00.000Z`)
    expect((await iso(fall))['09:00']).toBe(`${fall}T14:00:00.000Z`)
    // Several days come back in one answer, one list per day.
    expect(Object.keys(await c.ok('posts.openTimes', { dates: [spring, fall] }))).toEqual([
      spring,
      fall,
    ])
    for (const date of ['soon', '2027-02-30'])
      expect(await c.err('posts.openTimes', { dates: [date] })).toBe(
        '400 Use a date like 2026-11-26',
      )
    // With "Show posts for" set, only those channels' open times show.
    const shown = await open(spring, ['bluesky'])
    expect(shown.length).toBeGreaterThan(0)
    expect(shown.every((t) => t.channels.join() === 'bluesky')).toBe(true)
    await c.ok('settings.saveGeneral', { timezone: 'Asia/Ho_Chi_Minh' })
  })

  test('in Greenland, Add to queue keeps posts in the order they were queued over the clock change', async () => {
    const was = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'bluesky').postingTimes
    await c.ok('settings.saveGeneral', { timezone: 'America/Nuuk' })
    // In March at 23:00 on a Saturday the clocks in Nuuk jump to 00:00 on Sunday: that 23:30 never
    // comes.
    await c.ok('channels.setPostingTimes', { id: 'bluesky', times: ['00:15', '23:30'] })
    const change = nextClockChange('America/Nuuk', true)
    const day = (t: number | Date) => dayIn('America/Nuuk', t)
    const [saturday, sunday, monday] = [-60_000, 0, 86400_000].map((d) => day(+change + d))
    // The queue looks 120 days ahead, so the change is in reach from about December to March.
    const reach = +change - Date.now() < 110 * 86400_000
    const ids: string[] = []
    const ats: number[] = []
    try {
      while (!ats.length || (reach ? day(ats.at(-1)!) < monday : ats.length < 10)) {
        const p = await c.ok('posts.save', { channels: ['bluesky'], text: 'Q', action: 'queue' })
        ids.push(p.id)
        ats.push(+new Date(p.scheduledAt))
      }
      // Each goes after the one queued before it: no 00:30 (the skipped 23:30) before the 00:15.
      expect(ats).toEqual(ats.toSorted((a, b) => a - b))
      if (reach) {
        expect(ats.filter((t) => day(t) === saturday)).toHaveLength(1)
        expect(ats.filter((t) => day(t) === sunday)).toHaveLength(2)
      }
    } finally {
      for (const id of ids) await c.ok('posts.remove', { id })
      await c.ok('channels.setPostingTimes', { id: 'bluesky', times: was })
      await c.ok('settings.saveGeneral', { timezone: 'Asia/Ho_Chi_Minh' })
    }
  })

  test('pausing the queue holds posts until resumed, and a held post can be fixed meanwhile', async () => {
    await c.ok('settings.setQueuePaused', { paused: true })
    const p = await c.ok('posts.save', { channels: ['bluesky'], text: 'Held', action: 'now' })
    // The post waits, and never fails or uses up its tries.
    await Bun.sleep(2000)
    expect((await c.ok('posts.get', { id: p.id })).status).toBe('scheduled')
    expect((await c.ok('state')).publishingSoon).toBe(false) // nothing to watch while paused
    // Its time is two hours ago now: fixing a typo keeps that time. The composer sends the time
    // to the minute only.
    const db = serverDb(s)
    db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [Date.now() - 2 * 3600_000, p.id])
    db.close()
    const held = await c.ok('posts.get', { id: p.id })
    const fixed = await c.ok('posts.save', {
      id: p.id,
      channels: ['bluesky'],
      text: 'Held, fixed',
      action: 'schedule',
      scheduledAt: new Date(Math.floor(+held.scheduledAt / 60_000) * 60_000),
      updatedAt: held.updatedAt,
    })
    expect(+fixed.scheduledAt).toBe(+held.scheduledAt)
    // A new time in the past is still refused.
    expect(
      await c.err('posts.save', {
        id: p.id,
        channels: ['bluesky'],
        text: 'Held, fixed',
        action: 'schedule',
        scheduledAt: new Date(Date.now() - 3600_000),
      }),
    ).toContain('That time is in the past')
    // Resuming says how many posts came due and go out now.
    expect(await c.ok('settings.setQueuePaused', { paused: false })).toEqual({
      paused: false,
      due: 1,
    })
    expect((await waitForPost(c, p.id, 'published', 3000)).text).toBe('Held, fixed')
    const log = (await c.ok<any[]>('audit.list', { q: 'the queue' })).map((e) => e.summary)
    expect(log.slice(0, 2)).toEqual(['Resumed the queue', 'Paused the queue'])
    // Resumed again on a device that still showed it paused: nothing changes or is logged.
    await c.ok('settings.setQueuePaused', { paused: false })
    expect(await c.ok<any[]>('audit.list', { q: 'the queue' })).toHaveLength(log.length)
  })

  test('a post moved later while the queue is paused keeps its new time', async () => {
    await c.ok('settings.setQueuePaused', { paused: true })
    const p = await c.ok('posts.save', { channels: ['bluesky'], text: 'Not yet', action: 'now' })
    await Bun.sleep(600)
    await c.ok('posts.move', { id: p.id, at: new Date(Date.now() + 86400_000) })
    await c.ok('settings.setQueuePaused', { paused: false })
    await Bun.sleep(2000)
    expect((await c.ok('posts.get', { id: p.id })).status).toBe('scheduled')
    await c.ok('posts.remove', { id: p.id })
  })

  test('a scheduled post moved to an earlier time, by dragging or editing, goes out then, once', async () => {
    const tomorrow = new Date(Date.now() + 86400_000)
    const schedule = (text: string) =>
      c.ok('posts.save', { channels: ['bluesky'], text, action: 'schedule', scheduledAt: tomorrow })
    const dragged = await schedule('Dragged earlier')
    const edited = await schedule('Edited earlier')
    up.clear()
    await c.ok('posts.move', { id: dragged.id, at: new Date(Date.now() + 1000) })
    await c.ok('posts.save', {
      id: edited.id,
      channels: ['bluesky'],
      text: 'Edited earlier',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 1000),
    })
    await waitForPost(c, dragged.id, 'published')
    await waitForPost(c, edited.id, 'published')
    const sent = up.find((x) => x.path.endsWith('createRecord')).map((x) => x.body.record.text)
    expect(sent.toSorted((a, b) => a.localeCompare(b))).toEqual([
      'Dragged earlier',
      'Edited earlier',
    ])
    // The Activity log says who moved it.
    const log = await c.ok<any[]>('audit.list', { q: 'Dragged earlier' })
    expect(log.some((e) => e.action === 'post.move' && e.summary.startsWith('Moved'))).toBe(true)
  })

  test('X counts like X: Vietnamese letters with marks and emoji weigh 2, links 23, whatever their domain ending', async () => {
    const at = new Date(Date.now() + 3 * 86400_000)
    const save = (text: string) =>
      c.call('posts.save', { channels: ['x'], text, action: 'schedule', scheduledAt: at })
    const tooLong = async (text: string) => {
      const r = await save(text)
      if (r.status === 200) await c.ok('posts.remove', { id: r.data.id })
      return r.status === 400 && String(r.error?.message)
    }
    expect(await tooLong('ế'.repeat(140))).toBe(false)
    expect(await tooLong('ế'.repeat(141))).toContain('X version is 2 characters too long')
    expect(await tooLong('👍'.repeat(141))).toContain('too long')
    expect(await tooLong('Xin chào thế giới '.repeat(13) + 'x'.repeat(20))).toBe(false) // 13 × 20 + 20 = 280
    expect(await tooLong('e\u0301'.repeat(280))).toBe(false) // the same é, typed with a combining mark
    expect(await tooLong('https://example.com/' + 'a'.repeat(300) + ' ' + 'x'.repeat(256))).toBe(
      false,
    )
    // A full stop after a link is text: 256 + 1 + 23 + 1 = 281.
    expect(await tooLong('x'.repeat(256) + ' https://example.com.')).toContain(
      'X version is 1 character too long',
    )
    expect(await tooLong('x'.repeat(255) + ' (example.com/a).')).toContain('too long')
    // An email address is text, not a link: 268 + 1 + 11 = 280.
    expect(await tooLong('x'.repeat(268) + ' me@mail.com')).toBe(false)
    // Any domain ending makes a link, short or long: 265 + 1 + 23 = 289; 256 + 1 + 23 = 280.
    expect(await tooLong('x'.repeat(265) + ' cbc.ca')).toContain('X version is 9 characters')
    expect(await tooLong('x'.repeat(256) + ' abc.net.au/news/world')).toBe(false)
    // Quotes around a link, and brackets that close inside it: 254 + 1 + 1 + 23 + 1 = 280.
    expect(await tooLong('x'.repeat(254) + ' “https://example.com”')).toBe(false)
    expect(await tooLong('x'.repeat(256) + ' en.wikipedia.org/wiki/Fork_(software)')).toBe(false)
    // © is a letter, unless written as an emoji: 279 + 1 = 280.
    expect(await tooLong('x'.repeat(279) + '©')).toBe(false)
    // A link ends where a character a link can't hold starts, like Japanese brackets or a dash:
    // 238 + 12 + 23 + 8 = 281, and 238 + 9 + 23 + 11 = 281.
    expect(
      await tooLong('x'.repeat(238) + '新しい記事：https://example.com/post/1（無料）'),
    ).toContain('X version is 1 character too long')
    expect(await tooLong('x'.repeat(238) + 'Read it: https://example.com/a—it is good')).toContain(
      'X version is 1 character too long',
    )
    // A name without a real domain ending is text: 22 + 258 = 280.
    expect(await tooLong('https://wingpost.home/' + 'x'.repeat(258))).toBe(false)
  })

  test('Activity says what happened to a post, at the time the app shows', async () => {
    const year = new Date().getUTCFullYear() + 1
    await c.ok('settings.saveGeneral', { timezone: 'Asia/Ho_Chi_Minh' })
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Year plan',
      action: 'schedule',
      scheduledAt: new Date(`${year}-01-05T02:00:00Z`),
    })
    const d = await c.ok('posts.save', { channels: [], text: 'An idea', action: 'draft' })
    const said = async (q: string) => (await c.ok<any[]>('audit.list', { q }))[0].summary
    expect(await said('Year plan')).toMatch(
      new RegExp(
        `^Scheduled “Year plan” on .+ for Jan 5, ${year}, 9:00 AM \\(Asia/Ho_Chi_Minh\\)$`,
      ),
    )
    expect(await said('An idea')).toBe('Saved a draft: “An idea”')
    for (const x of [p, d]) await c.ok('posts.remove', { id: x.id })
  })

  test('Activity search matches % and _ as typed, in any case and language', async () => {
    const d = await c.ok('posts.save', { channels: [], text: '50% off_today', action: 'draft' })
    const found = async (q: string) =>
      (await c.ok<any[]>('audit.list', { q })).map((e) => e.summary)
    expect(await found('50% off_')).toEqual(['Saved a draft: “50% off_today”'])
    expect(await found('5_%')).toEqual([])
    await c.ok('posts.remove', { id: d.id })
    // Any case, in any language.
    const v = await c.ok('posts.save', { channels: [], text: 'Ếch ĐỒNG', action: 'draft' })
    expect(await found('ếch đồng')).toEqual(['Saved a draft: “Ếch ĐỒNG”'])
    await c.ok('posts.remove', { id: v.id })
  })

  test('drafts can be moved anywhere, scheduled posts only later; published posts stay put', async () => {
    const d = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Draft',
      action: 'draft',
      scheduledAt: new Date(Date.now() + 86400_000),
    })
    const moved = await c.ok('posts.move', { id: d.id, at: new Date(Date.now() + 2 * 86400_000) })
    expect(moved.status).toBe('draft')
    const yesterday = new Date(Date.now() - 86400_000)
    expect((await c.ok('posts.move', { id: d.id, at: yesterday })).status).toBe('draft')
    const sched = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Later',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 86400_000),
    })
    expect(await c.err('posts.move', { id: sched.id, at: yesterday })).toBe(
      '400 That time is in the past.',
    )
    await c.ok('posts.remove', { id: sched.id })
    const pub = (await c.ok<any[]>('posts.list', { status: ['published'] }))[0]
    expect(await c.err('posts.move', { id: pub.id, at: new Date(Date.now() + 86400_000) })).toBe(
      '409 Published posts stay where they are.',
    )
  })

  test('a Draft session changes, moves and deletes drafts only', async () => {
    const helper = await signIn(s, 'draft', 'Helper')
    const later = new Date(Date.now() + 5 * 86400_000)
    const sched = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Scheduled by the owner',
      action: 'schedule',
      scheduledAt: later,
    })
    const edit = { id: sched.id, channels: ['bluesky'], text: 'Changed', action: 'draft' }
    expect((await helper.call('posts.save', edit)).error.message).toBe(
      'Draft access can only change drafts.',
    )
    expect((await helper.call('posts.move', { id: sched.id, at: later })).error.message).toBe(
      'Draft access can only move drafts.',
    )
    expect((await helper.call('posts.remove', { id: sched.id })).error.message).toBe(
      'Draft access can only delete drafts.',
    )
    expect((await c.ok('posts.get', { id: sched.id })).text).toBe('Scheduled by the owner')

    const d = await helper.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Mine',
      action: 'draft',
    })
    await helper.ok('posts.move', { id: d.id, at: later })
    await helper.ok('posts.remove', { id: d.id })
    expect((await c.call('posts.get', { id: d.id })).status).toBe(404)
    await c.ok('posts.remove', { id: sched.id })
  })

  test('a file gone from the data folder is named: refused on save, and the post waiting with it fails saying so', async () => {
    const m = await addFile(c, photo(20, 20), 'gone.png')
    await c.ok('settings.setQueuePaused', { paused: true })
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'With a photo',
      media: [{ id: m.id }],
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 1000),
    })
    rmSync(join(s.dataDir, m.path))
    const why = 'gone.png is missing from the media library. Take it off the post and add it again.'
    expect(
      await c.err('posts.save', {
        channels: ['bluesky'],
        text: 'Another',
        media: [{ id: m.id }],
        action: 'now',
      }),
    ).toBe(`400 ${why}`)
    // Due while the queue is paused, then sent on resume.
    await Bun.sleep(1000)
    await c.ok('settings.setQueuePaused', { paused: false })
    const failed = await waitForPost(c, p.id, 'failed')
    expect(failed.failReason).toBe(`Bluesky: ${why}`)
    await c.ok('posts.remove', { id: p.id })
    await c.ok('media.remove', { id: m.id })
  })
})

describe('a busy month', () => {
  test('the calendar shows every post in it, past the first 1,000', async () => {
    const s2 = await startServer()
    try {
      const c2 = await signIn(s2, 'full', 'Laptop')
      // 1,200 posts in March 2030, two an hour.
      const from = new Date(Date.UTC(2030, 2, 1))
      const db = serverDb(s2)
      const add = db.prepare(
        `INSERT INTO posts (id, status, text, thread, scheduled_at, created_at, updated_at) VALUES (?, 'scheduled', ?, '[]', ?, ?, ?)`,
      )
      db.transaction(() => {
        for (let i = 0; i < 1200; i++) add.run(`busy${i}`, `Post ${i}`, +from + i * 1800_000, 0, 0)
      })()
      db.close()
      const month = await c2.ok<any[]>('posts.list', {
        from,
        to: new Date(+from + 42 * 86400_000),
      })
      expect(month).toHaveLength(1200)
      expect(month.at(-1).text).toBe('Post 1199')
    } finally {
      await s2.stop()
    }
  })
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
  }, 60_000)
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
  }, 30_000)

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
  }, 30_000)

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
  }, 30_000)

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
  }, 40_000)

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
  }, 30_000)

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
  }, 30_000)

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
  }, 30_000)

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
    await c.ok('posts.save', {
      id: b.id,
      channels: ['bluesky'],
      text: 'Sky one',
      thread: ['Sky three'],
      action: 'now',
    })
    delete up.fail['com.atproto.repo.getRecord']
    await final(b.id, 'published')
    const sky = up
      .find((x) => x.path.endsWith('createRecord'))
      .map((x) => x.body.record.text as string)
    expect(sky).toContain('Sky three')
  }, 60_000)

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
  }, 30_000)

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
  }, 60_000)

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
  }, 60_000)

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
  }, 60_000)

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
  }, 60_000)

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
  }, 60_000)

  test('a crash in the middle of sending does not send the post again', async () => {
    const { up2, env, dataDir, p } = await crashWhileSending('Crash test')
    const b = await startServer({ upstream: up2.url, dataDir, env })
    try {
      const c3 = await signIn(b, 'full', 'Laptop')
      const failed = await waitForPost(c3, p.id, 'failed', 15_000)
      expect(failed.failReason).toContain('Not sure X got the post')
      expect(up2.find((x) => x.path === '/2/tweets' && x.method === 'POST')).toHaveLength(1)
    } finally {
      await b.stop()
      void up2.stop()
    }
  }, 60_000)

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
  }, 60_000)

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
  }, 60_000)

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
  }, 30_000)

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
  }, 30_000)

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
  }, 30_000)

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
  }, 30_000)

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
    expect(made).toHaveLength(2)
    expect(made[1].body.rkey).toBe(made[0].body.rkey)
    expect(done.targets[0].remoteId).toEndWith(`/${made[0].body.rkey}`)
  }, 30_000)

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
  }, 30_000)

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
  }, 40_000)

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
  }, 30_000)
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
    } finally {
      await s2.stop()
      void up2.stop()
    }
  }, 40_000)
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

describe('channels and limits', () => {
  test('a channel turned off after scheduling gets nothing', async () => {
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Off by then',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 1500),
    })
    // Turning it off says that scheduled posts will fail there.
    const off = await c.ok('channels.setEnabled', { id: 'bluesky', enabled: false })
    expect(off.scheduled).toBeGreaterThanOrEqual(1)
    // Turned off again (a double-click, another tab): Activity says it once.
    await c.ok('channels.setEnabled', { id: 'bluesky', enabled: false })
    const log = await c.ok<any[]>('audit.list', { action: 'channel.enable' })
    expect(log[0].summary).toBe('Turned off Bluesky')
    expect(log[1]?.summary).not.toBe('Turned off Bluesky')
    try {
      const failed = await waitForPost(c, p.id, 'failed')
      // Named once, and what to do.
      expect(failed.failReason).toBe(
        'Bluesky: Turned off. Turn it on in Settings › Channels, then use Retry.',
      )
      expect(up.find((x) => x.path.endsWith('createRecord'))).toHaveLength(0)
    } finally {
      await c.ok('channels.setEnabled', { id: 'bluesky', enabled: true })
    }
  })

  test('a channel turned off while a post waits its turn there gets nothing', async () => {
    up.clear()
    up.fail['com.atproto.repo.createRecord'] = {
      status: 200,
      body: { uri: 'at://did:plc:me/app.bsky.feed.post/slow', cid: 'c1' },
      hangMs: 900, // the answer limit here is 1 s
      times: 1,
    }
    const first = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Slow first',
      action: 'now',
    })
    await until(async () => up.seen.some((x) => x.path.endsWith('createRecord')))
    const behind = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Behind it',
      action: 'now',
    })
    await waitForPost(c, behind.id, 'publishing')
    await c.ok('channels.setEnabled', { id: 'bluesky', enabled: false })
    try {
      await waitForPost(c, first.id, 'published')
      expect((await waitForPost(c, behind.id, 'failed')).failReason).toContain(
        'Bluesky: Turned off.',
      )
      expect(up.seen.filter((x) => x.path.endsWith('createRecord'))).toHaveLength(1)
    } finally {
      await c.ok('channels.setEnabled', { id: 'bluesky', enabled: true })
    }
  })

  test('a post waiting to try again can be edited: its tries do not count as changes', async () => {
    up.fail['com.atproto.repo.createRecord'] = { status: 503, body: { error: 'Down' }, times: 2 }
    up.clear()
    const p = await c.ok('posts.save', { channels: ['bluesky'], text: 'Typo', action: 'now' })
    await until(async () => (await c.ok('posts.get', { id: p.id })).failReason)
    const opened = await c.ok('posts.get', { id: p.id })
    // Another try runs (and ends) while it is open.
    await until(
      async () =>
        up.seen.filter((x) => x.path.endsWith('createRecord')).length === 2 &&
        (await c.ok('posts.get', { id: p.id })).status !== 'publishing',
    )
    const fixed = await c.ok('posts.save', {
      id: p.id,
      updatedAt: opened.updatedAt,
      channels: ['bluesky'],
      text: 'Fixed',
      action: 'now',
    })
    expect(fixed.text).toBe('Fixed')
    expect((await waitForPost(c, p.id, 'published')).text).toBe('Fixed')
  })

  test('an account disconnected after scheduling fails at once and says to connect it', async () => {
    await connectLinkedIn(c)
    const p = await c.ok('posts.save', {
      channels: ['linkedin'],
      text: 'Gone by then',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 1500),
    })
    // Disconnecting says that scheduled posts there will fail.
    expect(
      (await c.ok('channels.disconnect', { id: 'linkedin' })).scheduled,
    ).toBeGreaterThanOrEqual(1)
    try {
      const failed = await waitForPost(c, p.id, 'failed')
      expect(failed.attempts).toBe(1)
      expect(failed.targets[0].error).toBe('Connect your LinkedIn account first')
      // LinkedIn never turned the login down, so it is not marked "Reconnect".
      const li = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'linkedin')
      expect(li.status).toBe('need')
    } finally {
      await connectLinkedIn(c)
    }
  })

  test('a photo too big for X and Bluesky goes out smaller there, and the library keeps it whole', async () => {
    // A photo of noise: 5.4 MB, over X's 5 MB and Bluesky's 2 MB.
    const png = photo(1800, 1000)
    expect(png.length).toBeGreaterThan(5_000_000)
    const m = await addFile(c, png, 'noise.png')
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Big photo',
      media: [{ id: m.id }],
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')

    const blob = up.find((x) => x.path.endsWith('uploadBlob'))[0]
    expect(blob.headers['content-type']).toBe('image/jpeg')
    expect(blob.body.length).toBeLessThanOrEqual(2_000_000)
    const record = up.find((x) => x.path.endsWith('createRecord'))[0].body.record
    expect(record.embed.images[0].aspectRatio).toEqual({ width: 1800, height: 1000 })
    const init = up.find((x) => x.path === '/2/media/upload/initialize')[0].body
    expect(init.media_type).toBe('image/jpeg')
    expect(init.total_bytes).toBeLessThanOrEqual(5_000_000)
    expect((await c.ok('media.list')).items.find((x: any) => x.id === m.id).size).toBe(png.length)
    await c.ok('posts.remove', { id: p.id }).catch(() => {})
  })

  test('a thread sent as comments is held to the comment limit, and Telegram counts it all in one post', async () => {
    await connectLinkedIn(c)
    await connectTelegram(c)
    const check = async (channels: string[], thread: string[], firstComment?: string) =>
      (
        await c.ok('posts.check', {
          channels,
          text: 'a'.repeat(4000),
          thread,
          firstComment,
          action: 'now',
        })
      ).problems
    // Facebook takes 63,206 in the post and 8,000 in a comment.
    expect(await check(['facebook'], ['b'.repeat(8000)])).toEqual([])
    expect(await check(['facebook'], ['b'.repeat(8001)])).toEqual([
      'Thread post 2 is 1 character too long for Facebook.',
    ])
    // LinkedIn takes 3,000 in the post and 1,250 in a comment.
    expect(await check(['linkedin'], ['b'.repeat(1251)], 'c'.repeat(1251))).toEqual([
      'The LinkedIn version is 1000 characters too long.',
      'Thread post 2 is 1 character too long for LinkedIn.',
      'The first comment is 1 character too long for LinkedIn.',
    ])
    // Telegram has no threads: 4,000 + two line breaks + 100 is 6 over its 4,096 limit.
    expect(await check(['telegram'], ['b'.repeat(100)])).toEqual([
      'The Telegram version is 6 characters too long.',
    ])
  })

  test('a video goes on its own, so adding images is refused', async () => {
    const v = await uploadMp4(c)
    const img = await uploadPng(c)
    const r = await c.call('posts.save', {
      channels: ['x', 'facebook'],
      text: 'Clip',
      media: [{ id: v.id }, { id: img.id }],
      action: 'now',
    })
    expect(r.status).toBe(400)
    expect(r.error.message).toContain('X takes one video on its own, with no images.')
    expect(r.error.message).toContain('Facebook takes one video on its own')
    const alone = await c.ok('posts.check', {
      channels: ['x'],
      text: 'Clip',
      media: [{ id: v.id }],
      action: 'now',
    })
    expect(alone.problems).toEqual([])
  })

  test('Instagram, Threads and Telegram take photos and a video together in one post', async () => {
    await connectInstagram(c)
    await connectThreads(c)
    await connectTelegram(c)
    const v = await uploadMp4(c)
    const img = await uploadPng(c)
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    try {
      up.clear()
      const p = await c.ok('posts.save', {
        channels: ['instagram', 'threads', 'telegram'],
        text: 'Clip and photo',
        media: [{ id: img.id }, { id: v.id }],
        action: 'now',
      })
      await waitForPost(c, p.id, 'published')
      // One carousel each, the video in it, published once every item has been processed. The
      // items are made side by side, so in either order.
      const kinds = (path: string) => {
        const k = up
          .find((x) => x.path === path && x.method === 'POST')
          .map((x) => (x.body.video_url ? 'video' : x.body.image_url ? 'photo' : x.body.media_type))
        return [...k.slice(0, -1).toSorted((a, b) => a.localeCompare(b)), k.at(-1)]
      }
      expect(kinds('/v26.0/88/media')).toEqual(['photo', 'video', 'CAROUSEL'])
      expect(kinds('/v1.0/77/threads')).toEqual(['photo', 'video', 'CAROUSEL'])
      const igChecks = up.find((x) => /^\/v26\.0\/ic\d+$/.test(x.path))
      expect(up.find((x) => x.path === '/v26.0/88/media_publish')[0].at).toBeGreaterThanOrEqual(
        igChecks.at(-1)!.at,
      )
      const album = up.find((x) => x.path.endsWith('/sendMediaGroup'))[0].body
      expect(JSON.parse(album.media).map((m: any) => m.type)).toEqual(['photo', 'video'])
      // The video counts toward the files a post takes: up to 20 in an Instagram carousel and 10
      // in a Telegram album.
      const imgs = [img]
      while (imgs.length < 20) imgs.push(await uploadPng(c))
      const check = async (n: number, channels = ['instagram', 'telegram']) =>
        (
          await c.ok('posts.check', {
            channels,
            text: 'Many',
            media: [v, ...imgs].slice(0, n).map((m) => ({ id: m.id })),
            action: 'now',
          })
        ).problems
      expect(await check(10)).toEqual([])
      expect(await check(11)).toEqual(['Telegram takes at most 10 photos and videos.'])
      // As many as a post takes.
      expect(await check(20, ['instagram'])).toEqual([])
    } finally {
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
  })

  test('a Mastodon video waits until the server has processed it', async () => {
    const v = await uploadMp4(c)
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['mastodon'],
      text: 'Clip',
      media: [{ id: v.id }],
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    const checks = up.find((x) => x.path.startsWith('/api/v1/media/'))
    const post = up.find((x) => x.path === '/api/v1/statuses' && x.method === 'POST')[0]
    expect(checks.length).toBe(2)
    // Sent after the second check answered (both can land in the same millisecond).
    expect(post.at).toBeGreaterThanOrEqual(checks[1].at)
  })

  test('a phone photo reaches Bluesky without its EXIF, such as where it was taken, and upright', async () => {
    const m = await addFile(c, await phonePhoto(), 'IMG_0003.jpg')
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['bluesky', 'x'],
      text: 'From my phone',
      media: [{ id: m.id }],
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    const sent: Uint8Array = up.find((x) => x.path.endsWith('uploadBlob'))[0].body
    expect([sent[0], sent[1]]).toEqual([0xff, 0xd8])
    expect(Buffer.from(sent).includes('Exif')).toBe(false)
    expect(await new Bun.Image(sent).metadata()).toMatchObject({ width: 200, height: 300 })
    const record = up.find((x) => x.path.endsWith('createRecord'))[0].body.record
    expect(record.embed.images[0].aspectRatio).toEqual({ width: 200, height: 300 })
    // X takes EXIF off itself: it gets the file as it is.
    expect(up.find((x) => x.path === '/2/media/upload/initialize')[0].body.total_bytes).toBe(m.size)
  })

  test('two posts going out together renew an expired Bluesky sign-in only once', async () => {
    up.clear()
    up.expireBluesky()
    const a = await c.ok('posts.save', { channels: ['bluesky'], text: 'Twin one', action: 'now' })
    const b = await c.ok('posts.save', { channels: ['bluesky'], text: 'Twin two', action: 'now' })
    for (const p of [a, b]) await waitForPost(c, p.id, 'published')
    expect(up.find((x) => x.path.endsWith('refreshSession'))).toHaveLength(1)
    expect(up.find((x) => x.path.endsWith('createSession'))).toHaveLength(0) // no fallback sign-in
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
  }, 40_000)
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

  test('posts caught up after being off go out in their order on each channel', async () => {
    const up2 = startUpstream()
    let s1 = await startServer({ upstream: up2.url })
    try {
      let c1 = await signIn(s1, 'full', 'Laptop')
      await connectAll(c1)
      const img = await uploadPng(c1)
      const at = new Date(Date.now() + 3600_000)
      const ids: string[] = []
      // The first has a photo, so it takes longest to send.
      for (const [i, text] of ['First', 'Second', 'Third', 'Fourth'].entries())
        ids.push(
          (
            await c1.ok('posts.save', {
              channels: ['x', 'bluesky'],
              text,
              action: 'schedule',
              scheduledAt: at,
              media: i ? [] : [{ id: img.id }],
            })
          ).id,
        )
      // Off for five hours past the first one's time, an hour apart.
      await s1.stop()
      const db = new Database(join(s1.dataDir, 'wingpost.sqlite'))
      for (const [i, id] of ids.entries()) {
        const t = Date.now() - (5 - i) * 3600_000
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
  }, 60_000)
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
      expect(t.error).toMatch(/^ECONNREFUSED/)
    } finally {
      await s2.stop()
    }
  }, 30_000)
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
}, 30_000)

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
          'Threads could not use clip.mp4: it could not download the video from this server.',
        )
        expect(t.status).not.toBe('failed')
        await c2.ok('posts.remove', { id: p.id })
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
          'Threads could not use beach.png: it could not download the photo from this server.',
        )
      },
    )
  }, 45_000)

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
  }, 30_000)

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
      'api.linkedin.com/rest/socialActions',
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
  }, 45_000)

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
  }, 30_000)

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
            message: 'Media download has failed. The media URI doesn’t meet our requirements.',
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
          /^Instagram upload of (beach|sunset)\.png failed \(400\): Media download has failed/,
        )
      },
    )
  }, 30_000)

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
  }, 30_000)

  test('a publish Instagram says to try again may be out, so it says to check first', async () => {
    const img = await addFile(c2, photo(40, 40), 'sq.png')
    await failing(
      'graph.instagram.com/v26.0/88/media_publish',
      {
        status: 400,
        method: 'POST',
        times: 1,
        body: {
          error: {
            message: 'An unexpected error has occurred. Please retry your request later.',
            code: -2,
            error_subcode: 2207001,
          },
        },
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
  }, 30_000)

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
  }, 30_000)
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
})

describe('what the composer says matches what is sent', () => {
  let s4: Server
  let c4: Awaited<ReturnType<typeof signIn>>
  // Its own platforms: tests above leave the shared ones in odd states (an expired Bluesky session).
  const up4 = startUpstream()
  beforeAll(async () => {
    s4 = await startServer({ upstream: up4.url })
    c4 = await signIn(s4, 'full', 'Laptop')
    await connectAll(c4)
    await connectMastodon(c4)
  })
  afterAll(async () => {
    await s4.stop()
    void up4.stop()
  })
  const check = async (input: any) =>
    (await c4.ok('posts.check', { action: 'now', ...input })).problems
  // A phone keyboard starts a sentence with a capital: "Https://...".
  const long = `example.com/guides/${'very-long-slug-'.repeat(20)}end`

  test('a link typed as Https:// is linked and shortened on Bluesky, and counted as a link', async () => {
    const p = await c4.ok('posts.save', {
      channels: ['bluesky'],
      text: 'New guide. Https://example.com/guides/very-long-slug',
      action: 'now',
    })
    await waitForPost(c4, p.id, 'published')
    const rec = up4.find((x) => x.path.endsWith('createRecord'))[0].body.record
    expect(rec.text).toBe('New guide. example.com/guides/very-...')
    expect(rec.facets.map((f: any) => f.features[0].uri)).toEqual([
      'https://example.com/guides/very-long-slug',
    ])
    expect(await check({ channels: ['bluesky'], text: `New guide. Https://${long}` })).toEqual([])
    const text = `${'a'.repeat(470)} Https://${long}`
    expect(await check({ channels: ['mastodon'], text })).toEqual([])
  })

  test('Mastodon counts @jane-doe@blog.example and @first.last@pixelfed.example by name only', async () => {
    for (const [mention, name] of [
      ['@jane-doe@blog.example.com', '@jane-doe'],
      ['@first.last@pixelfed.social', '@first.last'],
    ]) {
      const text = `${mention} ${'a'.repeat(500 - name.length - 1)}`
      expect(await check({ channels: ['mastodon'], text })).toEqual([])
    }
  })

  test("an agent's blank thread posts and first comment are not checked, and posts are numbered as sent", async () => {
    expect(await check({ channels: ['x'], text: 'Hello', thread: ['', 'b'.repeat(281)] })).toEqual([
      'Thread post 2 is 1 character too long for X.',
    ])
    expect(await check({ channels: ['x'], text: 'Hello', thread: [' '.repeat(300)] })).toEqual([])
    expect(await check({ channels: ['x'], text: 'Hello', firstComment: ' '.repeat(300) })).toEqual(
      [],
    )
    const agent = mcpClient(
      s4.base,
      (await c4.ok('tokens.create', { name: 'A', scope: 'full' })).token,
    )
    const r = await agent('tools/call', {
      name: 'publish_now',
      arguments: { channels: ['x'], text: 'Hello', thread: ['', 'b'.repeat(281)] },
    })
    expect(r.body.result.content[0].text).toContain('Thread post 2 ')
  })

  test('Add to queue on a post out on one channel goes at the time the button said', async () => {
    await c4.ok('settings.saveGeneral', { timezone: 'UTC' })
    const hm = (ms: number) => new Date(ms).toISOString().slice(11, 16)
    const a = hm(Date.now() + 2 * 3600_000)
    const b = hm(Date.now() + 4 * 3600_000)
    await c4.ok('channels.setPostingTimes', { id: 'x', times: [a] })
    await c4.ok('channels.setPostingTimes', { id: 'bluesky', times: [b] })
    const p = await c4.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Partly out',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 30 * 3600_000),
    })
    // Out on X, failed on Bluesky.
    const db = serverDb(s4)
    db.run(
      "UPDATE post_targets SET status = 'published', published_at = ? WHERE post_id = ? AND channel_id = 'x'",
      [Date.now(), p.id],
    )
    db.run(
      "UPDATE post_targets SET status = 'failed', error = 'boom' WHERE post_id = ? AND channel_id = 'bluesky'",
      [p.id],
    )
    db.run("UPDATE posts SET status = 'failed', scheduled_at = ? WHERE id = ?", [
      Date.now() - 600_000,
      p.id,
    ])
    db.run("DELETE FROM jobs WHERE dedupe_key = 'post:' || ?", [p.id])
    db.close()
    // The button's hint ("Next free slot") is Bluesky's time, the only channel still to go.
    const hint = await c4.ok('posts.nextSlot', { channels: ['x', 'bluesky'], exceptPost: p.id })
    expect(hm(+hint.at)).toBe(b)
    const saved = await c4.ok('posts.save', {
      id: p.id,
      channels: ['x', 'bluesky'],
      text: 'Partly out',
      action: 'queue',
      updatedAt: (await c4.ok('posts.get', { id: p.id })).updatedAt,
    })
    expect(saved.scheduledAt).toEqual(hint.at)
  })

  test('a photo too large in pixels for Mastodon goes smaller; a GIF or video too large is refused first', async () => {
    // Mastodon takes photos up to 7680 × 4320, GIFs up to 1280 × 720 and videos up to 3840 × 2160.
    const big = await addFile(c4, photo(8000, 5000, false, true), 'big.png')
    const gif = Buffer.from(GIF)
    gif.writeUInt16LE(1920, 6)
    gif.writeUInt16LE(1080, 8)
    const hd = await addFile(c4, gif, 'hd.gif')
    const clip = await addFile(c4, mp4(10, { width: 7680, height: 4320 }), '8k.mp4')
    expect([hd.width, clip.width]).toEqual([1920, 7680])
    const media = (...m: { id: string }[]) => m.map(({ id }) => ({ id }))
    const problems = (m: { id: string }) =>
      check({ channels: ['mastodon'], text: 'Big', media: media(m) })
    expect(await problems(big)).toEqual([])
    expect(await problems(hd)).toEqual([
      'hd.gif is 1920 × 1080 pixels; Mastodon takes GIFs up to 0.9 megapixels.',
    ])
    expect(await problems(clip)).toEqual([
      '8k.mp4 is 7680 × 4320 pixels; Mastodon takes videos up to 8.3 megapixels.',
    ])
    up4.clear()
    const p = await c4.ok('posts.save', {
      channels: ['mastodon'],
      text: 'Big photo',
      media: media(big),
      action: 'now',
    })
    await waitForPost(c4, p.id, 'published')
    const [sent] = up4.find((x) => x.path === '/api/v2/media')
    expect(sent.body.file).not.toContain(` ${big.size}>`)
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

  for (const [name, path, posts] of [
    ['Instagram', '/media_publish', 'igPosts'],
    ['Threads', '/threads_publish', 'thPosts'],
  ] as const)
    test(`a post Meta answered "unexpected error" for after it went out on ${name} is not sent twice`, async () => {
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
        delete after[path]
        await c5.ok('settings.savePublicUrl', { url: s5.base })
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
  }, 40_000)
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

  test('a Discord post saying @everyone or @here pings no one', async () => {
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
    expect(sent[0].allowed_mentions).toEqual({ parse: ['users'] })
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
        'Telegram says the bot can’t post in this channel (bot was kicked from the channel chat). Add the bot to the channel as an admin with Post messages on, then Test.',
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

describe('publishing to X', () => {
  const up2 = startUpstream()
  let s2: Server
  let c2: Awaited<ReturnType<typeof signIn>>
  beforeAll(async () => {
    s2 = await startServer({ upstream: up2.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    c2 = await signIn(s2)
    await connectAll(c2)
  })
  afterAll(async () => {
    await s2.stop()
    void up2.stop()
  })

  test('a link to a .рф or .中国 address counts 23, as X counts it', async () => {
    const check = async (text: string) =>
      (await c2.ok('posts.check', { action: 'now', channels: ['x'], text })).problems as string[]
    // 250 + 1 + 23 = 274: X takes it.
    expect(await check('x'.repeat(250) + ' https://госуслуги.рф/ru/help/faq')).toEqual([])
    // 260 + 1 + 23 = 284, and 258 + 1 + 23 = 282: X refuses them.
    expect(await check('x'.repeat(260) + ' https://мвд.рф')).toEqual([
      expect.stringContaining('X version is 4 characters too long'),
    ])
    expect(await check('x'.repeat(258) + ' https://新华网.中国')).toEqual([
      expect.stringContaining('X version is 2 characters too long'),
    ])
  })

  test('an X account signed in with X whose sign-in is read-only is told to reconnect, not to paste a token', async () => {
    await c2.ok('channels.add', { platform: 'x', app: 'x' })
    await c2.ok('channels.connect', { id: 'x-2' })
    await c2.fetch('oauth/x/callback?oauth_token=rt1&oauth_verifier=v1', { redirect: 'manual' })
    up2.fail['api.x.com/2/tweets'] = {
      status: 403,
      method: 'POST',
      times: 1,
      body: {
        title: 'Unsupported Authentication',
        type: 'https://api.twitter.com/2/problems/oauth1-permissions',
        detail: 'Your client app is not configured with the appropriate oauth1 app permissions.',
      },
    }
    try {
      const p = await c2.ok('posts.save', { channels: ['x-2'], text: 'Read only', action: 'now' })
      const got = await waitForPost(c2, p.id, 'failed')
      expect(got.targets[0].error).toBe(
        'X refused: this sign-in is read-only. Set App permissions to Read and write at console.x.com, then reconnect X.',
      )
      await c2.ok('posts.remove', { id: p.id })
    } finally {
      delete up2.fail['api.x.com/2/tweets']
    }
  })

  test('a thread whose first part was deleted on X says so, and to take X off the post', async () => {
    up2.fail['api.x.com/2/tweets'] = {
      status: 400,
      body: { title: 'Invalid Request', detail: 'Bad part' },
      method: 'POST',
      after: 1,
      times: 1,
    }
    const p = await c2.ok('posts.save', {
      channels: ['x'],
      text: 'Gone one',
      thread: ['Gone two'],
      action: 'now',
    })
    await waitForPost(c2, p.id, 'failed')
    // Part 1 is deleted on X meanwhile: X refuses a reply to it.
    up2.fail['api.x.com/2/tweets'] = {
      status: 403,
      body: {
        title: 'Forbidden',
        detail: 'You attempted to reply to a Tweet that is deleted or not visible to you.',
      },
      method: 'POST',
      times: 1,
    }
    try {
      await c2.ok('posts.retry', { id: p.id })
      await until(async () =>
        (await c2.ok('posts.get', { id: p.id })).failReason?.includes('deleted on X'),
      )
      const got = await waitForPost(c2, p.id, 'failed')
      expect(got.failReason).toBe(
        'X (@me_x): The post was deleted on X, so the rest has nothing to reply to. Take X off this post, or delete the post.',
      )
    } finally {
      delete up2.fail['api.x.com/2/tweets']
    }
  }, 30_000)

  test('alt text X turns away for a moment is sent again, so the photo goes out with it', async () => {
    const m = await uploadPng(c2, 'alt.png', 'A chart of sales by month')
    up2.fail['api.x.com/2/media/metadata'] = {
      status: 503,
      body: { title: 'Service Unavailable' },
      method: 'POST',
      times: 1,
    }
    up2.clear()
    const p = await c2.ok('posts.save', {
      channels: ['x'],
      text: 'Chart',
      media: [{ id: m.id }],
      action: 'now',
    })
    await waitForPost(c2, p.id, 'published')
    const tweet = up2.find((x) => x.path === '/2/tweets' && x.method === 'POST')[0]
    const [id] = tweet.body.media.media_ids
    expect(up2.state.xMedia[id].alt).toBe('A chart of sales by month')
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
  }, 30_000)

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
  }, 30_000)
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
      expect(r.status).toBeLessThan(500)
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
    }, 30_000)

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

describe('Telegram and Discord: limits, rights and links', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Awaited<ReturnType<typeof signIn>>

  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    c = await signIn(s, 'full', 'Laptop')
    await connectTelegram(c)
    await connectDiscord(c)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  const statusOf = async (id: string) =>
    (await c.ok<any[]>('channels.list')).find((x) => x.id === id)

  test('alt text in Hindi is counted as Discord counts it, so Discord does not refuse the post', async () => {
    // "किताब " shows as 4 characters, but Discord counts 6 (letters and their vowel signs).
    const alt = 'किताब '.repeat(200)
    const img = await uploadPng(c, 'book.png', 'A book')
    const { problems } = await c.ok('posts.check', {
      channels: ['discord'],
      text: 'New book',
      media: [{ id: img.id, alt }],
      action: 'now',
    })
    expect(problems).toEqual([
      'book.png: its alt text is 1,199 characters; Discord takes up to 1,024.',
    ])
  })

  test('a Telegram bot that lost its Post messages right asks to turn it back on', async () => {
    const key = 'api.telegram.org/bot42:tg-secret/sendMessage'
    // What Telegram answers when the bot is still an admin of the channel, but without Post messages.
    up.fail[key] = {
      status: 400,
      body: {
        ok: false,
        error_code: 400,
        description: 'Bad Request: need administrator rights in the channel chat',
      },
      times: 5,
    }
    try {
      const p = await c.ok('posts.save', { channels: ['telegram'], text: 'Hello', action: 'now' })
      const done = await waitForPost(c, p.id, 'failed')
      expect(done.targets[0].error).toContain('Post messages')
      expect((await statusOf('telegram')).status).toBe('expired')
    } finally {
      delete up.fail[key]
      await connectTelegram(c)
    }
  })

  test('a Telegram post whose photo is out never shows another photo than the one in the channel', async () => {
    const first = await uploadPng(c, 'first.png')
    const other = await uploadPng(c, 'other.png')
    const key = 'api.telegram.org/bot42:tg-secret/sendMessage'
    up.fail[key] = {
      status: 403,
      body: { ok: false, error_code: 403, description: 'Forbidden: bot is not a member' },
      times: 1,
    }
    up.clear()
    const long = 'a'.repeat(1500)
    const p = await c.ok('posts.save', {
      channels: ['telegram'],
      text: long,
      media: [{ id: first.id }],
      action: 'now',
    })
    const failed = await waitForPost(c, p.id, 'failed')
    expect(failed.targets[0].error).toStartWith('Part 2 of 2 failed (part 1 is out): ')
    await connectTelegram(c)
    // The person swaps the photo, then sends the rest.
    const r = await c.call('posts.save', {
      id: p.id,
      channels: ['telegram'],
      text: long,
      media: [{ id: other.id }],
      action: 'now',
    })
    if (r.status === 409) return // refused: the photo out stays the post's photo
    const done = await waitForPost(c, p.id, 'published')
    const photos = up.find((x) => /\/send(Photo|MediaGroup)$/.test(x.path))
    // Published with other.png, so other.png must be what went to Telegram.
    expect(done.media.map((m: any) => m.name)).toEqual(['other.png'])
    expect(photos.map((x) => x.body.photo)).toContain(expect.stringContaining('other.png'))
  })

  test('a Telegram post whose photo is out and whose text is then taken off links to the photo', async () => {
    const img = await uploadPng(c, 'only.png')
    const key = 'api.telegram.org/bot42:tg-secret/sendMessage'
    up.fail[key] = {
      status: 403,
      body: { ok: false, error_code: 403, description: 'Forbidden: bot is not a member' },
      times: 1,
    }
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['telegram'],
      text: 'a'.repeat(1500),
      media: [{ id: img.id }],
      action: 'now',
    })
    await waitForPost(c, p.id, 'failed')
    await connectTelegram(c)
    // The photo is out: the person drops the text and keeps the photo.
    await c.ok('posts.save', {
      id: p.id,
      channels: ['telegram'],
      text: '',
      media: [{ id: img.id }],
      action: 'now',
    })
    const t = (await waitForPost(c, p.id, 'published')).targets[0]
    expect(t.remoteUrl).toBe(`https://t.me/mychannel/${t.remoteId}`)
  })

  test('a Discord forum post whose thread part is taken off after it failed links to the forum post', async () => {
    const hook = 'discord.com/api/webhooks/111/dc-secret'
    up.state.dcForum = true
    try {
      // Part one opens the forum post (refused without a title, then sent with one); part two fails.
      up.fail[hook] = {
        status: 400,
        body: { message: 'Cannot send an empty message', code: 50006 },
        method: 'POST',
        after: 2,
        times: 1,
      }
      const p = await c.ok('posts.save', {
        channels: ['discord'],
        text: 'Forum notes',
        thread: ['More'],
        action: 'now',
      })
      await waitForPost(c, p.id, 'failed')
      // The person drops the part that failed and sends the post as it is.
      await c.ok('posts.save', {
        id: p.id,
        channels: ['discord'],
        text: 'Forum notes',
        thread: [],
        action: 'now',
      })
      const t = (await waitForPost(c, p.id, 'published')).targets[0]
      // A forum post's messages are in its own thread, whose id is its first message's.
      expect(t.remoteUrl).toBe(`https://discord.com/channels/333/${t.remoteId}/${t.remoteId}`)
    } finally {
      up.state.dcForum = false
      delete up.fail[hook]
    }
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
  }, 60_000)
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
  }, 60_000)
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

  test('a post Instagram says is not ready to publish yet goes out on the next try, once', async () => {
    const img = await addFile(c, photo(40, 40), 'square.png')
    up.state.igPosts.length = 0
    // Instagram's answer when media_publish comes a moment too early: nothing was posted.
    up.fail['graph.instagram.com/v26.0/88/media_publish'] = {
      status: 400,
      method: 'POST',
      times: 1,
      body: {
        error: {
          message: 'Media ID is not available',
          type: 'OAuthException',
          code: 9007,
          error_subcode: 2207027,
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
  }, 30_000)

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
  }, 30_000)
})

describe('a Threads file turned down', () => {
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
      'Took down and deleted the post “Out by mistake” on Bluesky, Discord, Facebook, LinkedIn, Mastodon, Telegram, Threads, and X',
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

  test('a Telegram post with several photos is taken down in full', async () => {
    const a = await upload('one.png')
    const b = await upload('two.png')
    const p = await c.ok('posts.save', {
      channels: ['telegram'],
      text: 'Album',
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
    expect(
      up.find((x) => x.path.endsWith('/deleteMessage')).map((x) => String(x.body.message_id)),
    ).toEqual(ids.toReversed())
  })

  test('a Telegram post older than 48 hours has its media replaced and its text cleared', async () => {
    const a = await upload('old.png')
    const p = await c.ok('posts.save', {
      channels: ['telegram'],
      text: 'Old photo',
      media: [{ id: a.id }],
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    up.state.tgOld = true
    try {
      up.clear()
      await c.ok('posts.remove', { id: p.id })
      await gone(p.id)
      const [edit] = up.find((x) => x.path.endsWith('/editMessageMedia'))
      expect(JSON.parse(edit.body.media)).toEqual({
        type: 'photo',
        media: 'attach://removed',
        caption: 'Removed',
      })
      expect(edit.body.removed).toStartWith('<file removed.png')
      const [log] = await c.ok<any[]>('audit.list', { action: 'post.deleted' })
      expect(log.summary).toContain('replaced with “Removed”')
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
      expect(log.summary).toContain(`Instagram: Instagram does not let Wingpost delete posts.`)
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
    expect(still.error).toContain('Facebook would not delete the post')
    expect((await c.ok('posts.get', { id: p.id })).status).toBe('deleting')
    // Facebook lets it go now: Try again finishes.
    delete up.fail[`graph.facebook.com/v25.0/${id}`]
    delete up.fail[`facebook.com/v25.0/${id}`]
    await c.ok('posts.remove', { id: p.id })
    await gone(p.id)
  }, 60_000)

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
      expect(problems.join(' ')).toContain('Facebook')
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
    up.fail['api.linkedin.com/rest/socialActions/'] = {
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
      delete up.fail['api.linkedin.com/rest/socialActions/']
    }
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
  }, 60_000)
})

describe('a see-through file on Bluesky', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Awaited<ReturnType<typeof signIn>>
  let root: string

  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    const p = await c.ok('posts.save', { channels: ['bluesky'], text: 'Launch day', action: 'now' })
    const post = await waitForPost(c, p.id, 'published')
    root = post.targets.find((t: any) => t.channelId === 'bluesky').remoteId
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  test('a see-through logo with EXIF reaches Bluesky see-through, without its EXIF', async () => {
    // A see-through PNG logo that carries an EXIF chunk (as design tools and phones may write).
    const png = photo(40, 40, true)
    const tiff = Buffer.from([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0])
    const chunk = Buffer.alloc(12 + tiff.length)
    chunk.writeUInt32BE(tiff.length)
    chunk.write('eXIf', 4)
    tiff.copy(chunk, 8)
    chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + tiff.length)), 8 + tiff.length)
    // After IHDR (8-byte signature + 25-byte IHDR chunk).
    const file = Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)])
    const logo = await addFile(c, file, 'logo.png', 'Our logo')
    expect(logo.seeThrough).toBe(true)
    const check = await c.ok('posts.check', {
      channels: ['bluesky'],
      text: 'New logo',
      media: [{ id: logo.id }],
      action: 'now',
    })
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'New logo',
      media: [{ id: logo.id }],
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    const sent: Uint8Array = up.find((x) => x.path.endsWith('uploadBlob'))[0].body
    const isJpeg = sent[0] === 0xff && sent[1] === 0xd8
    // Still a PNG (a JPEG would turn its background black), and where it was made is gone.
    expect(check.problems).toEqual([])
    expect(isJpeg).toBe(false)
    expect(Buffer.from(sent).includes('eXIf')).toBe(false)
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
      const done = await settled(p.id, 90_000)
      expect(done.status).toBe('published')
      // The video went up once: not uploaded again from the start while X was still working on it.
      expect(up.find((x) => x.path === '/2/media/upload/initialize')).toHaveLength(1)
    } finally {
      delete up.fail[key]
    }
  }, 100_000)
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

describe('Discord forum titles and thread webhooks', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Awaited<ReturnType<typeof signIn>>

  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    c = await signIn(s, 'full', 'Laptop')
    await connectTelegram(c)
    await connectDiscord(c)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  const statusOf = async (id: string) =>
    (await c.ok<any[]>('channels.list')).find((x) => x.id === id)

  test('a Discord forum post whose text starts with a blank line is titled with its first words', async () => {
    up.state.dcForum = true
    try {
      up.clear()
      const p = await c.ok('posts.save', {
        channels: ['discord'],
        text: '\nBig news today\nMore below.',
        action: 'now',
      })
      await waitForPost(c, p.id, 'published')
      const titles = up
        .find((x) => x.host === 'discord.com' && x.method === 'POST')
        .map((x) => JSON.parse(x.body.payload_json).thread_name)
        .filter(Boolean)
      expect(titles).toEqual(['Big news today'])
    } finally {
      up.state.dcForum = false
    }
  })

  test('a Discord webhook that posts in a thread says the thread was deleted, not the webhook', async () => {
    // Discord lets a webhook post in a thread of its channel: its URL ends in ?thread_id=.
    await c.ok('channels.saveKeys', {
      id: 'discord',
      keys: { webhook: `${DISCORD_HOOK}?thread_id=777` },
    })
    await c.ok('channels.test', { id: 'discord' })
    const key = 'discord.com/api/webhooks/111/dc-secret'
    // A moderator deletes the thread: the webhook is still there.
    up.fail[key] = {
      status: 404,
      body: { message: 'Unknown Channel', code: 10003 },
      method: 'POST',
      times: 1,
    }
    try {
      const p = await c.ok('posts.save', { channels: ['discord'], text: 'Update', action: 'now' })
      const failed = await waitForPost(c, p.id, 'failed')
      expect(failed.targets[0].error).not.toContain('webhook no longer exists')
      expect((await statusOf('discord')).status).not.toBe('expired')
    } finally {
      delete up.fail[key]
      await connectDiscord(c)
    }
  })
})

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
    // LinkedIn has no threads through Zernio: the thread joins the post, the comment goes under it.
    expect(sent.linkedin).toMatchObject({
      content: 'Hello from Zernio\n\nPart two',
      platforms: [{ accountId: 'zl1', platformOptions: { firstComment: 'Link in here' } }],
    })
    // Each create carries a key, so Zernio never makes it twice.
    expect(zPosts().every((x) => x.headers['idempotency-key'] === x.body.externalId)).toBe(true)
    const x = out.targets.find((t: any) => t.channelId === 'zernio-x')
    expect(x.remoteId).toStartWith('zp')
    expect(x.remoteUrl).toBe(`https://twitter.example/posts/${x.remoteId}`)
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
      const out = await waitForPost(c, p.id, 'published', 20_000)
      expect(zPosts()).toHaveLength(1)
      expect(out.targets[0].remoteUrl).toStartWith('https://twitter.example/posts/')
    } finally {
      delete up.fail['api.zernio.com/v2/posts']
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
    await waitForPost(c, p.id, 'published', 20_000)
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
    up.state.zDeleteFails = 1
    await c.ok('posts.remove', { id: p.id })
    await until(async () => (await c.call('posts.get', { id: p.id })).status === 404, 20_000)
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
})
