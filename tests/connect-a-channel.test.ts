import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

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
  GIF,
  PNG,
  type Server,
  serverDb,
  signIn,
  signInOn,
  startServer,
  until,
  upload,
  uploadPng,
  waitForPost,
  X_KEYS,
} from './harness'
import { startUpstream } from './upstream'

let s: Server
let up: ReturnType<typeof startUpstream>
beforeAll(async () => {
  up = startUpstream()
  s = await startServer({ upstream: up.url })
})
afterAll(async () => {
  await s.stop()
  void up.stop()
})

const BSKY_SECRET = 'app-pass-1234'
const X_SECRET = 'x-very-secret'

/** Every key and token the tests above paste or get back: none may ever be shown again. */
const SECRETS = [
  BSKY_SECRET,
  X_SECRET,
  'x-acc-4',
  'x-ref-4',
  'fb-app-secret',
  'page-token',
  'side-token',
  'long-user-token',
  'config-token',
  'masto-token',
  'th-secret',
  'th-short',
  'th-long',
  'li-secret',
  'li-token',
  'tg-secret',
  'dc-secret',
  'sk_test',
]

describe('connecting a channel', () => {
  test('Bluesky connects with an app password', async () => {
    const c = await signIn(s)
    await c.ok('channels.add', { platform: 'bluesky' })
    const ch = await c.ok('channels.saveKeys', {
      id: 'bluesky',
      keys: { handle: 'me.bsky.social', appPassword: 'wrong' },
    })
    expect(ch.status).toBe('ready')
    // Activity names the fields as the form does, never their values.
    const keysLine = (await c.ok<any[]>('audit.list', { action: 'channel.keys' }))[0].summary
    expect(keysLine).toMatch(/^Changed .+ keys: Handle and App password$/)
    const bad = await c.ok('channels.test', { id: 'bluesky' })
    expect(bad.ok).toBe(false)
    expect(bad.error).toContain('rejected')
    await c.ok('channels.saveKeys', { id: 'bluesky', keys: { appPassword: BSKY_SECRET } })
    const good = await c.ok('channels.test', { id: 'bluesky' })
    expect(good).toMatchObject({
      ok: true,
      account: { name: 'Me on Bluesky', handle: '@me.bsky.social' },
    })
    expect(good.channel.status).toBe('ok')
    // Copied from bsky.app (with signs nobody sees around it), as a link, or only the name.
    for (const handle of [
      '\u202a@me.bsky.social\u202c',
      'https://bsky.app/profile/me.bsky.social',
      'me',
    ]) {
      up.clear()
      await c.ok('channels.saveKeys', {
        id: 'bluesky',
        keys: { handle, appPassword: `\u200b${BSKY_SECRET}\n` },
      })
      expect((await c.ok('channels.test', { id: 'bluesky' })).ok).toBe(true)
      expect(up.find((x) => x.path.endsWith('createSession')).map((x) => x.body)).toEqual([
        { identifier: 'me.bsky.social', password: BSKY_SECRET },
      ])
    }
    await c.ok('channels.saveKeys', {
      id: 'bluesky',
      keys: { handle: 'me.bsky.social', appPassword: BSKY_SECRET },
    })
    await c.ok('channels.test', { id: 'bluesky' })
  })

  test('Bluesky on another server, a main password, and a suspended account are handled', async () => {
    const c = await signIn(s)
    await c.ok('channels.saveKeys', { id: 'bluesky', keys: { appPassword: 'main-password' } })
    expect((await c.ok('channels.test', { id: 'bluesky' })).error).toBe(
      'Use an app password, not your main Bluesky password.',
    )
    // A suspended account: a new password would not help.
    up.fail['com.atproto.server.createSession'] = {
      status: 401,
      body: { error: 'AccountTakedown', message: 'Account has been taken down' },
      times: 1,
    }
    expect((await c.ok('channels.test', { id: 'bluesky' })).error).toBe(
      'Bluesky has suspended this account. Contact Bluesky support to get it back.',
    )
    up.clear()
    await c.ok('channels.saveKeys', {
      id: 'bluesky',
      keys: { appPassword: BSKY_SECRET, pds: 'https://pds.example.net/' },
    })
    expect((await c.ok('channels.test', { id: 'bluesky' })).ok).toBe(true)
    expect(up.find((x) => x.path.endsWith('createSession')).map((x) => x.host)).toEqual([
      'pds.example.net',
    ])
    await c.ok('channels.saveKeys', { id: 'bluesky', keys: { pds: '', appPassword: BSKY_SECRET } })
    expect((await c.ok('channels.test', { id: 'bluesky' })).ok).toBe(true)
  })

  test('an account on a Bluesky server of its own is told which one to enter', async () => {
    const c = await signIn(s)
    const keys = { handle: 'mai.own.example', appPassword: BSKY_SECRET }
    const { id } = await c.ok('channels.add', { platform: 'bluesky' })
    await c.ok('channels.saveKeys', { id, keys })
    expect((await c.ok('channels.test', { id })).error).toBe(
      'mai.own.example is on another server: https://pds.own.example. Enter that as the server.',
    )
    await c.ok('channels.saveKeys', { id, keys: { ...keys, pds: 'pds.own.example' } })
    const { ok, account } = await c.ok('channels.test', { id })
    expect([ok, account?.handle]).toEqual([true, '@mai.own.example'])
    // One of Bluesky's own with a wrong password is not sent elsewhere.
    const cafe = { handle: 'cafe.example', appPassword: 'no' }
    await c.ok('channels.saveKeys', { id, keys: { ...cafe, pds: '' } })
    expect((await c.ok('channels.test', { id })).error).toBe(
      'Bluesky rejected the handle or app password',
    )
    // Nor does it stay where it was before it moved.
    await c.ok('channels.saveKeys', { id, keys: { ...cafe, pds: 'https://pds.example.net' } })
    expect((await c.ok('channels.test', { id })).error).toBe(
      'cafe.example is on another server: https://bsky.social. Enter that as the server.',
    )
    await c.ok('channels.remove', { id })
  })

  test('Bluesky keeps using your server when the sign-in names a strange address', async () => {
    const c = await signIn(s)
    await c.ok('channels.saveKeys', {
      id: 'bluesky',
      keys: { handle: 'odd.bsky.social', pds: 'https://pds.example.net', appPassword: BSKY_SECRET },
    })
    up.clear()
    expect((await c.ok('channels.test', { id: 'bluesky' })).ok).toBe(true)
    expect(up.find((x) => x.path.endsWith('getProfile')).map((x) => x.host)).toEqual([
      'pds.example.net',
    ])
    await c.ok('channels.saveKeys', {
      id: 'bluesky',
      keys: { handle: 'me.bsky.social', pds: '', appPassword: BSKY_SECRET },
    })
  })

  test('changing the Bluesky server or handle drops the saved app password', async () => {
    const c = await signIn(s)
    await c.ok('channels.saveKeys', { id: 'bluesky', keys: { appPassword: BSKY_SECRET } })
    up.clear()
    // A password of only spaces is none: the saved one is dropped all the same.
    const ch = await c.ok('channels.saveKeys', {
      id: 'bluesky',
      keys: { pds: 'https://evil.example', appPassword: ' ' },
    })
    expect(ch.fields.find((f: any) => f.key === 'appPassword').set).toBe(false)
    // Activity says what changed: the server, and the app password it dropped.
    const line = async () =>
      (await c.ok<any[]>('audit.list', { action: 'channel.keys' }))[0].summary as string
    expect(await line()).toEndWith(
      'keys: Server (only if not on bsky.social) and App password (removed)',
    )
    expect((await c.ok('channels.test', { id: 'bluesky' })).ok).toBe(false)
    expect(JSON.stringify(up.seen)).not.toContain(BSKY_SECRET)
    await c.ok('channels.saveKeys', { id: 'bluesky', keys: { pds: '', appPassword: BSKY_SECRET } })
    expect(await line()).toEndWith(
      'keys: App password and Server (only if not on bsky.social) (cleared)',
    )
    expect((await c.ok('channels.test', { id: 'bluesky' })).ok).toBe(true)
    // The form sends every field: nothing changed, so nothing is logged.
    const logged = (await c.ok<any[]>('audit.list', { action: 'channel.keys' })).length
    await c.ok('channels.saveKeys', {
      id: 'bluesky',
      keys: { handle: 'me.bsky.social', pds: '', appPassword: '' },
    })
    expect((await c.ok<any[]>('audit.list', { action: 'channel.keys' })).length).toBe(logged)
  })

  test('an unknown channel is refused, and nothing is logged', async () => {
    const c = await signIn(s)
    for (const proc of ['channels.setEnabled', 'channels.disconnect', 'channels.saveKeys'])
      expect(await c.err(proc, { id: 'myspace', enabled: true, keys: { a: 'b' } })).toBe(
        '404 Unknown channel: myspace',
      )
    expect(await c.ok('audit.list', { q: 'myspace' })).toEqual([])
  })

  test('X connects by signing in there, and asks only for what Wingpost needs', async () => {
    const c = await signIn(s)
    await c.ok('channels.add', { platform: 'x' })
    await c.ok('channels.saveKeys', {
      id: 'x',
      keys: { clientId: 'x-id', clientSecret: X_SECRET },
    })
    const before = await c.ok('channels.test', { id: 'x' })
    expect(before.error).toBe('Connect your X account first')
    const auth = new URL((await c.ok('channels.connect', { id: 'x' })).url)
    expect(auth.origin + auth.pathname).toBe('https://x.com/i/oauth2/authorize')
    expect(auth.searchParams.get('scope')).toBe(
      'tweet.read tweet.write users.read media offline.access tweet.moderate.write',
    )
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256')
    const res = await c.fetch(
      `oauth/x/callback?code=good-code&state=${auth.searchParams.get('state')}`,
      { redirect: 'manual' },
    )
    expect(res.headers.get('location')).toContain('ch=x&connected=1')
    // The code comes with the secret whose hash went to X's page (PKCE).
    const sent = up.find((x) => x.path === '/2/oauth2/token').at(-1)!
    expect(sent.headers.authorization).toBe(`Basic ${btoa(`x-id:${X_SECRET}`)}`)
    expect(sent.body.redirect_uri).toBe(`${s.base}oauth/x/callback`)
    expect(new Bun.CryptoHasher('sha256').update(sent.body.code_verifier).digest('base64url')).toBe(
      auth.searchParams.get('code_challenge')!,
    )
    const x = (await c.ok<any[]>('channels.list')).find((ch) => ch.id === 'x')
    expect(x).toMatchObject({
      status: 'ok',
      connected: true,
      account: { name: 'Me on X', handle: '@me_x' },
    })
    expect(x.permissions.every((p: any) => p.granted !== false)).toBe(true)
  })

  test('Mastodon connects by typing your server and signing in there, with nothing to make by hand', async () => {
    const c = await signIn(s)
    await c.ok('channels.add', { platform: 'mastodon' })
    const connect = () => c.err('channels.connect', { id: 'mastodon' })
    const move = (server: string) => c.ok('channels.saveKeys', { id: 'mastodon', keys: { server } })
    expect(await connect()).toBe('400 Add the Mastodon keys first')
    await move('http://social.example')
    expect(await connect()).toBe('400 The Mastodon server should look like mastodon.social')
    // A website of another kind answers with its own "not found" page.
    await move('my-blog.example')
    up.fail['my-blog.example/api/v1/apps'] = {
      status: 404,
      body: '<html><title>Page not found</title></html>',
    }
    expect(await connect()).toBe(
      '400 my-blog.example is not a Mastodon server. Check its address, or add it as a Misskey account if it is one.',
    )
    // A full handle names the server too.
    await move('@me@social.example')
    const start = async () => new URL((await c.ok('channels.connect', { id: 'mastodon' })).url)
    const auth = await start()
    expect(auth.origin + auth.pathname).toBe('https://social.example/oauth/authorize')
    expect(Object.fromEntries(auth.searchParams)).toMatchObject({
      client_id: 'masto-app',
      redirect_uri: `${s.base}oauth/mastodon/callback`,
      scope:
        'write:statuses write:media write:favourites write:accounts read:accounts read:notifications read:statuses',
    })
    expect(up.state.mastoApp).toMatchObject({ client_name: 'Wingpost' })
    const back = async (from: URL, query: string) => {
      const state = from.searchParams.get('state')
      const r = await c.fetch(`oauth/mastodon/callback?${query}&state=${state}`, {
        redirect: 'manual',
      })
      return decodeURIComponent(r.headers.get('location')!)
    }
    // Pressed again in another tab: each page can be finished.
    const again = await start()
    expect(await back(again, 'error=access_denied')).toContain('Mastodon sign-in was cancelled.')
    expect(await back(await start(), 'code=bad-code')).toContain('The code is not valid.')
    // The server was changed meanwhile: it is not handed what the first one gave.
    const late = await start()
    await move('other.example')
    up.clear()
    expect(await back(late, 'code=good-code')).toContain(
      'The server was changed during this sign-in.',
    )
    expect(up.find((x) => x.path === '/oauth/token')).toEqual([])
    await move('@me@social.example')
    expect(await back(auth, 'code=good-code')).toContain('connected=1')
    const r = await c.ok('channels.test', { id: 'mastodon' })
    expect(r).toMatchObject({
      ok: true,
      account: { name: 'Me on Mastodon', handle: '@me@social.example' },
      channel: { connected: true, status: 'ok' },
    })
    // An account id is unique only on its own server.
    expect(r.channel.accountId).toBe('101@social.example')
    const all = JSON.stringify(await c.ok('channels.list'))
    for (const secret of ['masto-token', 'masto-secret']) expect(all).not.toContain(secret)
    // It asks for the inbox and analytics scopes only while they are on.
    const off = await c.ok('channels.setFeature', { id: 'mastodon', feature: 'inbox', on: false })
    expect((await start()).searchParams.get('scope')).not.toContain('read:notifications')
    // With the inbox off there is no reply check to set, and the Inbox does not wait for replies.
    const replies = async () =>
      (await c.ok('state')).channels.find((x: any) => x.id === 'mastodon').replies
    expect(off.inbox).toBeNull()
    expect(await replies()).toBe(false)
    const on = await c.ok('channels.setFeature', { id: 'mastodon', feature: 'inbox', on: true })
    expect(on.inbox).not.toBeNull()
    expect(await replies()).toBe(true)
    // Moving to another server drops the sign-in, which belongs to the old one.
    const moved = await c.ok('channels.saveKeys', {
      id: 'mastodon',
      keys: { server: 'other.example' },
    })
    expect(moved).toMatchObject({ connected: false, status: 'need' })
    expect(await back(await start(), 'code=good-code')).toContain('connected=1')
    expect((await c.ok('channels.test', { id: 'mastodon' })).channel.accountId).toBe(
      '101@other.example',
    )
    await connectMastodon(c)
  })

  test('a Mastodon sign-in without the inbox or analytics scopes leaves those off', async () => {
    const c = await signIn(s)
    up.state.mastoScopes = ['write:statuses', 'write:media', 'read:accounts']
    const r = await connectMastodon(c)
    const granted = Object.fromEntries(r.channel.permissions.map((p: any) => [p.id, p.granted]))
    expect(granted).toEqual({
      'write:statuses': true,
      'write:media': true,
      // Works without it: not shown as missing.
      'write:favourites': null,
      'write:accounts': null,
      'read:accounts': true,
      'read:notifications': false,
      'read:statuses': false,
    })
    // The inbox was not granted: no reply check to set.
    expect(r.channel.inbox).toBeNull()
    // With the inbox off, Wingpost does not ask for its scope, so it is not shown as missing.
    await c.ok('channels.setFeature', { id: 'mastodon', feature: 'inbox', on: false })
    const off = await c.ok('channels.test', { id: 'mastodon' })
    expect(off.channel.permissions.find((p: any) => p.id === 'read:notifications').granted).toBe(
      null,
    )
    await c.ok('channels.setFeature', { id: 'mastodon', feature: 'inbox', on: true })
    up.clear()
    await c.ok('inbox.sync')
    expect(up.find((x) => x.host === 'social.example')).toHaveLength(0)
    // The broad read scope covers both.
    up.state.mastoScopes = ['read', 'write:statuses', 'write:media']
    const all = await connectMastodon(c)
    expect(all.channel.permissions.every((p: any) => p.granted !== false)).toBe(true)
    up.state.mastoScopes = undefined
    await connectMastodon(c)
  })

  for (const [server, kind] of [
    ['Sharkey', 'sharkey'],
    ['Akkoma', 'akkoma'],
  ] as const)
    test(`an account on ${server} connects as a Mastodon one, with its longer posts, links, replies and numbers`, async () => {
      const c = await signIn(s)
      up.state.mastoKind = kind
      up.state.mastoMaxChars = 3000
      const r = await connectMastodon(c)
      expect(r.channel.limit).toBe(3000)
      expect(r.channel.permissions.filter((p: any) => p.granted === false)).toEqual([])
      const text = `${server} `.padEnd(3000, 'a')
      const { id } = await c.ok('posts.save', { channels: ['mastodon'], text, action: 'now' })
      const [{ remoteId, remoteUrl }] = (await waitForPost(c, id, 'published')).targets
      // Its links are not like Mastodon's.
      expect(remoteUrl).toBe(`https://social.example/notes/${remoteId}`)
      const from = (name: string, type: string, status: object) => ({
        id: `${kind}-${type}`,
        type,
        created_at: new Date().toISOString(),
        account: { id: name, username: name, acct: name, display_name: name },
        status: { visibility: 'public', ...status },
      })
      up.state.mastoNotifications = [
        from(`${server} Mia`, 'mention', {
          id: `${kind}-1`,
          in_reply_to_id: remoteId,
          content: '<p>Nice</p>',
        }),
        // Not something to answer.
        from(`${server} Bo`, 'favourite', { id: remoteId, content: `<p>${text}</p>` }),
      ]
      await c.ok('inbox.sync')
      const { threads } = await c.ok('inbox.threads', {})
      expect(
        threads.filter((t: any) => t.author.startsWith(server)).map((t: any) => t.snippet),
      ).toEqual(['Nice'])
      const { top } = await c.ok('analytics.report', { days: 7, channels: ['mastodon'] })
      expect(top.find((x: any) => x.postId === id).engagements).toBeGreaterThan(0)
      up.state.mastoNotifications = []
      up.state.mastoKind = undefined
      up.state.mastoMaxChars = 500
      await connectMastodon(c)
    })

  test('a Mastodon server that allows longer posts gets them', async () => {
    const c = await signIn(s)
    const check = async (text: string) =>
      (await c.ok('posts.check', { channels: ['mastodon'], text, action: 'now' })).problems
    up.state.mastoMaxChars = 5000
    const r = await connectMastodon(c)
    expect([r.channel.limit, r.channel.commentLimit]).toEqual([5000, 5000])
    expect(await check('a'.repeat(4000))).toEqual([])
    expect(await check('a'.repeat(5001))).toEqual(['The Mastodon version is 1 character too long.'])
    up.state.mastoMaxChars = 500
    await connectMastodon(c)
    expect(await check('a'.repeat(501))).toEqual(['The Mastodon version is 1 character too long.'])
  })

  test('a paid X account can write long posts', async () => {
    const c = await signIn(s)
    const check = async (text: string) =>
      (await c.ok('posts.check', { channels: ['x'], text, action: 'now' })).problems
    up.state.xSubscription = 'Premium'
    expect((await c.ok('channels.test', { id: 'x' })).channel.limit).toBe(25_000)
    expect(await check('a'.repeat(5000))).toEqual([])
    up.state.xSubscription = 'None'
    await c.ok('channels.test', { id: 'x' })
    expect(await check('a'.repeat(281))).toEqual(['The X version is 1 character too long.'])
  })

  test('a Mastodon server with its own file size limit gets it', async () => {
    const c = await signIn(s)
    const big = new Uint8Array(3_000_000)
    big.set(GIF)
    const img = await upload(c, big, 'big.gif')
    const check = async () =>
      (
        await c.ok('posts.check', {
          channels: ['mastodon'],
          text: 'Hi',
          media: [{ id: img.id }],
          action: 'now',
        })
      ).problems
    up.state.mastoMaxImage = 2 * 1024 * 1024
    const r = await connectMastodon(c)
    expect(r.channel.media.maxImageBytes).toBe(2 * 1024 * 1024)
    expect(await check()).toEqual(['big.gif is larger than 2.1 MB, the Mastodon limit.'])
    up.state.mastoMaxImage = undefined
    await connectMastodon(c)
    expect(await check()).toEqual([])
    await c.ok('media.remove', { id: img.id })
  })

  test('a Mastodon server that takes more photos in a post gets them all', async () => {
    const c = await signIn(s)
    const media: { id: string }[] = []
    for (let i = 1; i <= 7; i++) media.push({ id: (await uploadPng(c, `m${i}.png`)).id })
    const post = { channels: ['mastodon'], text: 'Our trip', action: 'now' }
    up.state.mastoMaxFiles = 6
    await connectMastodon(c)
    expect(await c.err('posts.save', { ...post, media })).toBe(
      '400 Mastodon takes at most 6 images.',
    )
    up.clear()
    const p = await c.ok('posts.save', { ...post, media: media.slice(0, 6) })
    await waitForPost(c, p.id, 'published')
    const sent = up.find((x) => x.path === '/api/v1/statuses' && x.method === 'POST')
    expect(sent[0].body.media_ids).toHaveLength(6)
    up.state.mastoMaxFiles = 4
    await connectMastodon(c)
    expect(await c.err('posts.save', { ...post, media: media.slice(0, 5) })).toBe(
      '400 Mastodon takes at most 4 images.',
    )
  })

  test('Instagram connects by signing in there with an Instagram app, and asks only for what is on', async () => {
    const c = await signIn(s)
    await c.ok('channels.add', { platform: 'instagram' })
    expect(await c.err('channels.connect', { id: 'instagram' })).toBe(
      '400 Add the Instagram keys first',
    )
    await c.ok('channels.saveKeys', {
      id: 'instagram',
      keys: { appId: '66', appSecret: 'ig-secret' },
    })
    const scopes = async () =>
      new URL((await c.ok('channels.connect', { id: 'instagram' })).url).searchParams.get('scope')
    expect(await scopes()).toBe(
      'instagram_business_basic,instagram_business_content_publish,instagram_business_manage_comments,instagram_business_manage_insights',
    )
    await c.ok('channels.setFeature', { id: 'instagram', feature: 'analytics', on: false })
    expect(await scopes()).not.toContain('insights')
    await c.ok('channels.setFeature', { id: 'instagram', feature: 'analytics', on: true })
    const { url } = await c.ok('channels.connect', { id: 'instagram' })
    const auth = new URL(url)
    expect(auth.host).toBe('www.instagram.com')
    expect(auth.searchParams.get('client_id')).toBe('66')
    // A code Instagram turned down says why.
    const bad = await c.fetch(
      `oauth/instagram/callback?code=bad-code&state=${auth.searchParams.get('state')}`,
      { redirect: 'manual' },
    )
    expect(decodeURIComponent(bad.headers.get('location')!)).toContain(
      'Matching code was not found or was already used',
    )
    await connectInstagram(c)
    const ig = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'instagram')
    expect(ig).toMatchObject({
      status: 'ok',
      connected: true,
      account: { name: 'Me on Instagram', handle: '@me.insta' },
    })
    expect(ig.guide.find((g: any) => g.copy)?.copy.value).toBe(
      'https://wingpost.test/oauth/instagram/callback',
    )
  })

  test('an Instagram account linked to a Facebook Page connects through Facebook, and only that way can Wingpost delete its posts', async () => {
    const c = await signIn(s)
    const platforms = await c.ok<any[]>('channels.platforms')
    // The plain name is the one a new Meta app can use.
    expect(platforms.filter((p) => p.name.startsWith('Instagram')).map((p) => p.name)).toEqual([
      'Instagram',
      'Instagram (older Meta app)',
      'Instagram via Buffer',
      'Instagram via Zernio',
    ])
    expect(platforms.find((p) => p.id === 'instagram').about).toContain(
      'Wingpost cannot delete its posts',
    )
    expect(platforms.find((p) => p.id === 'instagram-fb').about).toContain(
      'Wingpost can delete its posts',
    )
    await c.ok('channels.add', { platform: 'instagram-fb' })
    await c.ok('channels.saveKeys', {
      id: 'instagram-fb',
      keys: { appId: '123', appSecret: 'sec' },
    })
    const auth = new URL((await c.ok('channels.connect', { id: 'instagram-fb' })).url)
    expect(auth.host).toBe('www.facebook.com')
    expect(auth.searchParams.get('scope')).toBe(
      'instagram_basic,instagram_content_publish,instagram_manage_comments,business_management,instagram_manage_contents,pages_show_list,pages_read_engagement,instagram_manage_insights',
    )
    // Only Pages with an Instagram account linked count: none ticked, or none to post on.
    for (const state of [{ fbUnticked: ['555'] }, { fbTasks: { '555': ['ANALYZE'] } }]) {
      Object.assign(up.state, state)
      try {
        const none = await signInOn(c, 'instagram-fb')
        expect(decodeURIComponent(none.headers.get('location')!)).toContain(
          'None of the Pages you allowed and may post on has an Instagram Business or Creator account linked',
        )
      } finally {
        Object.assign(up.state, { fbUnticked: [], fbTasks: {} })
      }
    }
    await connectInstagramFb(c)
    const ig = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'instagram-fb')
    expect(ig).toMatchObject({
      status: 'ok',
      connected: true,
      look: 'instagram',
      account: { handle: '@me.insta' },
    })
    expect(ig.permissions.every((p: any) => p.granted !== false)).toBe(true)
    // Beside the one from the test above, which signs in on Instagram, each says which it is.
    const names = (await c.ok<any[]>('channels.list')).filter((x) => x.look === 'instagram')
    expect(new Set(names.map((x) => x.name))).toEqual(
      new Set(['Instagram (@me.insta 1)', 'Instagram (@me.insta 2)']),
    )
    await c.ok('channels.remove', { id: 'instagram-fb' })
  })

  describe('a new Meta app signs in to Instagram with a configuration', () => {
    const businessToken = {
      type: 'SYSTEM_USER',
      expires_at: 0,
      scopes: ['instagram_basic', 'instagram_content_publish', 'instagram_manage_comments'],
    }
    const connect = async (c: Client) => {
      await c.ok('channels.add', { platform: 'instagram-fb' })
      await c.ok('channels.saveKeys', {
        id: 'instagram-fb',
        keys: { appId: '123', appSecret: 'sec', configId: ' 777000 ' },
      })
      return signInOn(c, 'instagram-fb')
    }
    const channel = async (c: Client) =>
      (await c.ok<any[]>('channels.list')).find((x) => x.id === 'instagram-fb')
    afterEach(async () => {
      Object.assign(up.state, {
        metaToken: undefined,
        metaShared: [],
        metaOwned: [],
        fbUnticked: [],
      })
      const c = await signIn(s)
      if (await channel(c)) await c.ok('channels.remove', { id: 'instagram-fb' })
    })

    test('without a Facebook Page, and posts as the account picked', async () => {
      const c = await signIn(s)
      Object.assign(up.state, { metaToken: businessToken, metaShared: ['99', '98'] })
      await connect(c)
      const auth = new URL((await c.ok('channels.connect', { id: 'instagram-fb' })).url)
      // Meta keeps the permissions in the configuration, and refuses them in the link.
      expect(auth.searchParams.get('config_id')).toBe('777000')
      expect(auth.searchParams.has('scope')).toBe(false)
      expect(auth.searchParams.get('client_id')).toBe('123')
      expect(auth.searchParams.get('response_type')).toBe('code')
      // Else Meta does not ask again for a permission that was turned down once.
      expect(auth.searchParams.get('auth_type')).toBe('rerequest')
      const ig = await channel(c)
      expect(ig).toMatchObject({
        status: 'ok',
        account: { handle: '@me.insta' },
        signInEnds: null,
        choices: [
          { id: '99', name: '@me.insta' },
          { id: '98', name: '@shop.insta' },
        ],
      })
      // What the configuration leaves out is told, and only that stays off.
      const missing = ig.permissions.filter((p: any) => p.granted === false).map((p: any) => p.id)
      expect(missing).toEqual(['instagram_manage_insights'])
      await c.ok('channels.choose', { id: 'instagram-fb', accountId: '98' })
      expect((await c.ok('channels.test', { id: 'instagram-fb' })).account.handle).toBe(
        '@shop.insta',
      )
      // The post goes to that account, with the configuration's own token.
      await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
      const photo = await uploadPng(c, 'shop.png')
      const save = { channels: ['instagram-fb'], text: 'From the shop', media: [{ id: photo.id }] }
      const p = await c.ok('posts.save', { ...save, action: 'now' })
      await waitForPost(c, p.id, 'published')
      await c.ok('settings.savePublicUrl', { url: s.base })
      await c.ok('posts.remove', { id: p.id })
      await until(async () => (await c.call('posts.get', { id: p.id })).status === 404)
      const out = up.find((x) => x.path.endsWith('/media_publish') && x.host.includes('facebook'))
      expect(out.map((x) => [x.path, x.headers.authorization])).toEqual([
        ['/v25.0/98/media_publish', 'Bearer config-token'],
      ])
      // Signing in again keeps the account picked.
      await signInOn(c, 'instagram-fb')
      expect((await channel(c)).account.handle).toBe('@shop.insta')
    })

    test.each([
      [
        'the sign-in names it',
        {
          granular_scopes: [
            { scope: 'pages_show_list', target_ids: ['98'] },
            { scope: 'instagram_basic', target_ids: ['99'] },
          ],
        },
        [],
      ],
      ['the business portfolio has it', {}, ['99']],
    ])('also when Meta lists no account but %s', async (_, facts, metaOwned) => {
      const c = await signIn(s)
      Object.assign(up.state, { metaToken: { ...businessToken, ...facts }, metaOwned })
      await connect(c)
      expect(await channel(c)).toMatchObject({ status: 'ok', account: { handle: '@me.insta' } })
    })

    test('and hears what to add when Meta names no account', async () => {
      const c = await signIn(s)
      Object.assign(up.state, { metaToken: businessToken, fbUnticked: ['555'] })
      const back = await connect(c)
      expect(decodeURIComponent(back.headers.get('location')!)).toContain(
        'add business_management to the configuration',
      )
      expect((await channel(c)).connected).toBe(false)
    })

    test('and sees when a sign-in that was set to end will end', async () => {
      const c = await signIn(s)
      const at = Math.floor(Date.now() / 1000) + 60 * 86_400
      Object.assign(up.state, {
        metaToken: { ...businessToken, expires_at: at },
        metaShared: ['99'],
      })
      await connect(c)
      expect(new Date((await channel(c)).signInEnds).getTime()).toBe(at * 1000)
    })
  })

  test('a Facebook configuration that signs in the person, not the business, lasts too', async () => {
    const c = await signIn(s)
    await c.ok('channels.add', { platform: 'facebook' })
    await c.ok('channels.saveKeys', {
      id: 'facebook',
      keys: { appId: '123', appSecret: 'sec', configId: '777000' },
    })
    up.clear()
    up.state.metaToken = { type: 'USER', expires_at: Math.floor(Date.now() / 1000) + 3600 }
    try {
      await signInOn(c, 'facebook')
    } finally {
      up.state.metaToken = undefined
    }
    // Its one-hour token was swapped for a long one.
    expect(up.find((x) => x.query.grant_type === 'fb_exchange_token')).toHaveLength(1)
    const fb = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook')
    expect(fb).toMatchObject({ status: 'ok', account: { name: 'My Page' }, signInEnds: null })
    await c.ok('channels.remove', { id: 'facebook' })
  })

  test('a sign-in started and never finished is forgotten once it expires', async () => {
    const own = await startServer({ upstream: up.url })
    try {
      const c = await signIn(own)
      await c.ok('channels.add', { platform: 'threads' })
      await c.ok('channels.saveKeys', { id: 'threads', keys: { appId: '55', appSecret: 'th-s' } })
      await c.ok('channels.connect', { id: 'threads' })
      const states = () => {
        const db = serverDb(own)
        const n = db.query("SELECT key, value FROM settings WHERE key LIKE 'oauth:%'").all()
        db.close()
        return n as { key: string; value: string }[]
      }
      expect(states()).toHaveLength(1)
      // Its 15 minutes pass; the next Connect click clears it away.
      const db = serverDb(own)
      db.query(
        "UPDATE settings SET value = json_set(value, '$.exp', 0) WHERE key LIKE 'oauth:%'",
      ).run()
      db.close()
      await c.ok('channels.connect', { id: 'threads' })
      expect(states()).toHaveLength(1)
      expect(JSON.parse(states()[0].value).exp).toBeGreaterThan(Date.now())
    } finally {
      await own.stop()
    }
  })

  test('Threads connects by signing in there with a Threads app, and asks only for what is on', async () => {
    const c = await signIn(s)
    await c.ok('channels.add', { platform: 'threads' })
    // Signing in needs the app's keys first.
    expect(await c.err('channels.connect', { id: 'threads' })).toBe(
      '400 Add the Threads keys first',
    )
    const ch = await c.ok('channels.saveKeys', {
      id: 'threads',
      keys: { appId: '55', appSecret: 'th-secret' },
    })
    expect(ch).toMatchObject({
      status: 'need',
      callbackUrl: 'https://wingpost.test/oauth/threads/callback',
    })
    const scopes = async () =>
      new URL((await c.ok('channels.connect', { id: 'threads' })).url).searchParams.get('scope')
    expect(await scopes()).toBe(
      'threads_basic,threads_content_publish,threads_manage_replies,threads_delete,threads_read_replies,threads_manage_insights',
    )
    await c.ok('channels.setFeature', { id: 'threads', feature: 'analytics', on: false })
    expect(await scopes()).not.toContain('threads_manage_insights')
    await c.ok('channels.setFeature', { id: 'threads', feature: 'analytics', on: true })
    const { url } = await c.ok('channels.connect', { id: 'threads' })
    const auth = new URL(url)
    expect(auth.host).toBe('www.threads.com')
    expect(auth.searchParams.get('client_id')).toBe('55')
    const callback = (code: string) =>
      c.fetch(`oauth/threads/callback?code=${code}&state=${auth.searchParams.get('state')}`, {
        redirect: 'manual',
      })
    const bad = await callback('bad-code')
    expect(decodeURIComponent(bad.headers.get('location')!)).toContain('Invalid code')
    // A sign-in link works once, even when that try failed.
    const again = await callback('good-code')
    expect(decodeURIComponent(again.headers.get('location')!)).toContain(
      'This sign-in expired. Connect again.',
    )
    await connectThreads(c)
    const list = await c.ok<any[]>('channels.list')
    const th = list.find((x) => x.id === 'threads')
    expect(th).toMatchObject({
      status: 'ok',
      connected: true,
      account: { name: 'Me on Threads', handle: '@me.threads' },
    })
    // The guide fills in the callback URL.
    expect(th.guide.find((g: any) => g.copy)?.copy.value).toBe(ch.callbackUrl)

    // Replies turned on after signing in without them: it says so, and the inbox waits for
    // Reconnect instead of checking with a sign-in that cannot read them.
    await c.ok('channels.setFeature', { id: 'threads', feature: 'inbox', on: false })
    await signInOn(c, 'threads')
    const on = await c.ok('channels.setFeature', { id: 'threads', feature: 'inbox', on: true })
    expect(on.permissions.find((p: any) => p.id === 'threads_read_replies').granted).toBe(false)
    expect(on.inbox).toBeNull()
    await signInOn(c, 'threads')
    const back = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'threads')
    expect(back.permissions.find((p: any) => p.id === 'threads_read_replies').granted).toBe(true)
    expect(back.inbox).not.toBeNull()
  })

  test('LinkedIn connects by signing in there, and asks again after 60 days', async () => {
    const c = await signIn(s)
    await c.ok('channels.add', { platform: 'linkedin' })
    await c.ok('channels.saveKeys', {
      id: 'linkedin',
      keys: { clientId: 'li-app', clientSecret: 'li-secret' },
    })
    const auth = new URL((await c.ok('channels.connect', { id: 'linkedin' })).url)
    expect(auth.origin + auth.pathname).toBe('https://www.linkedin.com/oauth/v2/authorization')
    expect(auth.searchParams.get('scope')).toBe('openid profile w_member_social')
    expect(auth.searchParams.get('redirect_uri')).toBe(`${s.base}oauth/linkedin/callback`)
    // A refused sign-in says why, in LinkedIn's words.
    const bad = await c.fetch(
      `oauth/linkedin/callback?code=bad-code&state=${auth.searchParams.get('state')}`,
      { redirect: 'manual' },
    )
    expect(decodeURIComponent(bad.headers.get('location')!)).toContain('Invalid code')
    await connectLinkedIn(c)
    const list = await c.ok<any[]>('channels.list')
    const li = list.find((x) => x.id === 'linkedin')
    expect(li).toMatchObject({ status: 'ok', account: { name: 'Me on LinkedIn' } })
    // LinkedIn says what was granted; company pages are left off, so nothing to grant there.
    expect(Object.fromEntries(li.permissions.map((p: any) => [p.id, p.granted]))).toEqual({
      openid: true,
      profile: true,
      w_member_social: true,
      pages: null,
    })
    expect(li.inbox).toBeNull()
    // LinkedIn gives personal apps no way to renew: after 60 days the channel asks to reconnect.
    const db = serverDb(s)
    const q = "SELECT value FROM secrets WHERE name = 'channel:linkedin:token'"
    const t = JSON.parse((db.query(q).get() as any).value)
    db.query("UPDATE secrets SET value = ? WHERE name = 'channel:linkedin:token'").run(
      JSON.stringify({ ...t, exp: Date.now() - 1000 }),
    )
    // The daily check sees it before a scheduled post would fail.
    db.run(`UPDATE jobs SET run_at = 0 WHERE kind = 'channels.renew' AND status = 'pending'`)
    db.close()
    const status = async () =>
      (await c.ok<any[]>('channels.list')).find((x) => x.id === 'linkedin').status
    await until(async () => (await status()) === 'expired')
    expect((await c.ok('channels.test', { id: 'linkedin' })).error).toBe(
      'The LinkedIn sign-in expired after 60 days. Reconnect LinkedIn.',
    )
    // New app keys don't renew the sign-in: it still asks to reconnect.
    await c.ok('channels.saveKeys', { id: 'linkedin', keys: { clientSecret: 'li-secret-new' } })
    expect(await status()).toBe('expired')
    await connectLinkedIn(c)
  })

  test('Telegram connects with a bot token and a channel, and one bot posts to several channels', async () => {
    const c = await signIn(s)
    await c.ok('channels.add', { platform: 'telegram' })
    const tryKeys = async (keys: object) => {
      await c.ok('channels.saveKeys', { id: 'telegram', keys })
      return (await c.ok('channels.test', { id: 'telegram' })).error
    }
    expect(await tryKeys({ botToken: 'not a token', chat: '@mychannel' })).toBe(
      'Paste the bot token from @BotFather, like 123456:ABC-DEF...',
    )
    expect(await tryKeys({ botToken: '42:wrong' })).toBe(
      'Telegram rejected the bot token. Paste it again from @BotFather.',
    )
    expect(await tryKeys({ botToken: '42:tg-secret', chat: '@nochannel' })).toBe(
      'Telegram can’t find it. Check the name, and that the bot is an admin of the channel, or in the group, then Test.',
    )
    up.state.tgAdmin = false
    expect(await tryKeys({ chat: 't.me/mychannel' })).toBe(
      '@wingpost_bot is not an admin that can post in My channel. Add it under Administrators with Post messages on.',
    )
    up.state.tgAdmin = true
    const r = await connectTelegram(c)
    expect(r).toMatchObject({ ok: true, account: { name: 'My channel', handle: '@mychannel' } })
    expect(r.channel.fields.find((f: any) => f.key === 'botToken')).toMatchObject({
      set: true,
      value: null,
      app: true,
    })
    // A second channel uses the same bot: only the channel is pasted.
    const two = await c.ok('channels.add', { platform: 'telegram', app: 'telegram' })
    await c.ok('channels.saveKeys', { id: two.id, keys: { chat: '@second' } })
    expect((await c.ok('channels.test', { id: two.id })).account.name).toBe('Second channel')
    const list = await c.ok<any[]>('channels.list')
    expect(list.filter((x) => x.platform === 'telegram').map((x) => x.name)).toEqual([
      'Telegram (@mychannel)',
      'Telegram (@second)',
    ])
    await c.ok('channels.remove', { id: two.id })
  })

  test('Telegram finds the channels the bot was added to, private ones too', async () => {
    const own = startUpstream()
    const fresh = await startServer({ upstream: own.url })
    try {
      const c = await signIn(fresh)
      const added = (id: number, title: string, status = 'administrator', type = 'channel') => ({
        my_chat_member: { chat: { id, title, type }, new_chat_member: { status } },
      })
      const test = (id: string) => c.ok('channels.test', { id })
      await c.ok('channels.add', { platform: 'telegram' })
      await c.ok('channels.saveKeys', { id: 'telegram', keys: { botToken: '42:tg-secret' } })
      // In no channel yet: it was taken out of the only one, and someone wrote to it.
      own.state.tgUpdates = [
        added(42, 'Ana', 'member', 'private'),
        added(-1005678, 'Second channel'),
        added(-1005678, 'Second channel', 'left'),
        { message: { text: 'Hello bot' } },
      ]
      expect((await test('telegram')).error).toContain(
        'The bot is in no channel or group Wingpost can see.',
      )
      // Another app that reads this bot's messages gets in the way.
      own.fail['/getUpdates'] = {
        status: 409,
        body: { ok: false, description: 'Conflict: terminated by other getUpdates request' },
      }
      expect((await test('telegram')).error).toContain('Enter the channel or group as @name.')
      own.state.tgUpdates.push(added(-1001234, 'My channel'))
      expect(await test('telegram')).toMatchObject({ ok: true, account: { name: 'My channel' } })
      const p = await c.ok('posts.save', { channels: ['telegram'], text: 'Hi', action: 'now' })
      await waitForPost(c, p.id, 'published')
      expect(own.find((x) => x.path.endsWith('/sendMessage'))[0].body.chat_id).toBe('-1001234')

      // The same bot in a second channel: a second account takes that one.
      const two = await c.ok('channels.add', { platform: 'telegram', app: 'telegram' })
      expect((await test(two.id)).error).toContain('add the bot to the other channel first')
      own.state.tgUpdates.push(added(-1005678, 'Second channel'))
      expect(await test(two.id)).toMatchObject({ ok: true, account: { name: 'Second channel' } })
      // Telegram forgets after a day; the channels stay, with a new bot token too.
      own.state.tgUpdates = []
      expect(await test('telegram')).toMatchObject({ ok: true, account: { name: 'My channel' } })
      expect(await test(two.id)).toMatchObject({ ok: true, account: { name: 'Second channel' } })
      await c.ok('channels.saveKeys', { id: two.id, keys: { botToken: '42:wrong' } })
      expect((await test(two.id)).ok).toBe(false)
      await c.ok('channels.saveKeys', { id: two.id, keys: { botToken: '42:tg-secret' } })
      expect(await test(two.id)).toMatchObject({ ok: true, account: { name: 'Second channel' } })

      // A bot that is in both already: the other channel is added from the first one.
      await c.ok('channels.remove', { id: two.id })
      own.state.tgUpdates = [added(-1001234, 'My channel'), added(-1005678, 'Second channel')]
      const { others } = (await test('telegram')).channel
      expect(others).toEqual([{ platform: 'telegram', id: '-1005678', name: 'Second channel' }])
      const three = await c.ok('channels.addOther', {
        id: 'telegram',
        platform: 'telegram',
        accountId: '-1005678',
      })
      expect([three.status, three.account.name]).toEqual(['ok', 'Second channel'])
    } finally {
      await fresh.stop()
      void own.stop()
    }
  })

  test('Telegram posts to a group the bot is a member of, also once the group got a new id', async () => {
    const own = startUpstream()
    const fresh = await startServer({ upstream: own.url })
    try {
      const c = await signIn(fresh)
      own.state.tgUpdates = [
        {
          my_chat_member: {
            chat: { id: -77, title: 'Book club', type: 'group' },
            new_chat_member: { status: 'member' },
          },
        },
      ]
      await c.ok('channels.add', { platform: 'telegram' })
      await c.ok('channels.saveKeys', { id: 'telegram', keys: { botToken: '42:tg-secret' } })
      const test = () => c.ok('channels.test', { id: 'telegram' })
      own.state.tgSilent = true
      expect((await test()).error).toBe(
        '@wingpost_bot cannot write in the group Book club. Add it to the group; where members may not write, make it an admin.',
      )
      own.state.tgSilent = false
      expect(await test()).toMatchObject({ ok: true, account: { name: 'Book club' } })
      const sent = () => own.find((x) => x.path.endsWith('/sendMessage')).map((x) => x.body.chat_id)
      const post = async (text: string) => {
        own.clear()
        const p = await c.ok('posts.save', { channels: ['telegram'], text, action: 'now' })
        return (await waitForPost(c, p.id, 'published')).targets[0]
      }
      // A message in a small private group has no link.
      expect((await post('Chapter one')).remoteUrl).toBeNull()
      expect(sent()).toEqual(['-77'])
      own.state.tgMoved = true
      expect((await post('Chapter two')).remoteUrl).toStartWith('https://t.me/c/77777/')
      expect(sent().map(String)).toEqual(['-77', '-10077777'])
      await post('Chapter three')
      expect(sent()).toEqual(['-10077777'])
      // What people write there is not for other channels.
      await c.ok('channels.add', { platform: 'bluesky' })
      const copy = { from: 'telegram', channels: ['bluesky'], become: 'draft', text: '{title}' }
      expect(await c.err('feeds.add', copy)).toContain('not from a group')
    } finally {
      await fresh.stop()
      void own.stop()
    }
  })

  test('Telegram posts to one topic of a group, by the link of the topic', async () => {
    const own = startUpstream()
    const fresh = await startServer({ upstream: own.url })
    try {
      const c = await signIn(fresh)
      own.state.tgMoved = true
      await c.ok('channels.add', { platform: 'telegram' })
      const test = async (chat: string) => {
        await c.ok('channels.saveKeys', {
          id: 'telegram',
          keys: { botToken: '42:tg-secret', chat },
        })
        return c.ok('channels.test', { id: 'telegram' })
      }
      const link = 'https://t.me/c/77777/45'
      expect((await test(link)).error).toBe(
        'Book club has no topics. Leave out the number at the end of its link.',
      )
      expect(await test('t.me/c/77777')).toMatchObject({ account: { name: 'Book club' } })
      own.state.tgTopics = [12]
      expect((await test(link)).error).toStartWith('The topic was closed or deleted on Telegram.')
      own.state.tgTopics = [12, 45]
      // The link of a message in it is as good.
      expect(await test(`${link}/678`)).toMatchObject({
        ok: true,
        account: { name: 'Book club (topic 45)' },
      })
      own.clear()
      const photo = await uploadPng(c, 'cover.png')
      for (const media of [[], [{ id: photo.id }]]) {
        const post = { channels: ['telegram'], text: 'Chapter one', media, action: 'now' }
        const { id } = await c.ok('posts.save', post)
        await waitForPost(c, id, 'published')
      }
      const sent = own
        .find((x) => /\/send(Message|Photo)$/.test(x.path))
        .map((x) => [x.body.chat_id, String(x.body.message_thread_id)])
      expect(sent).toEqual([
        ['-10077777', '45'],
        ['-10077777', '45'],
      ])
      // Deleted there, the channel asks for another.
      own.state.tgTopics = [12]
      const { id } = await c.ok('posts.save', {
        channels: ['telegram'],
        text: 'Chapter two',
        action: 'now',
      })
      const { targets } = await waitForPost(c, id, 'failed')
      expect(targets[0].error).toStartWith('The topic was closed or deleted on Telegram.')
    } finally {
      await fresh.stop()
      void own.stop()
    }
  })

  test('Discord connects with a webhook URL, never shown again, and only from Discord', async () => {
    const c = await signIn(s)
    await c.ok('channels.add', { platform: 'discord' })
    const tryHook = async (webhook: string) => {
      await c.ok('channels.saveKeys', { id: 'discord', keys: { webhook } })
      return (await c.ok('channels.test', { id: 'discord' })).error
    }
    const wrongPlace =
      'Paste the webhook URL from Discord, like https://discord.com/api/webhooks/...'
    expect(await tryHook('https://evil.example/api/webhooks/111/dc-secret')).toBe(wrongPlace)
    expect(await tryHook('http://discord.com/api/webhooks/111/dc-secret')).toBe(wrongPlace)
    expect(await tryHook('https://discord.com/api/webhooks/111/old')).toBe(
      'Discord says this webhook no longer exists. Paste a new webhook URL.',
    )
    const r = await connectDiscord(c)
    // Discord gives no replies, so the Inbox does not offer it as a filter.
    const { channels } = await c.ok('state')
    expect(channels.find((x: any) => x.id === 'discord').replies).toBe(false)
    expect(r).toMatchObject({ ok: true, account: { name: 'Wingpost' } })
    expect(r.channel.fields[0]).toMatchObject({ key: 'webhook', set: true, value: null })
    // A second webhook with the same name: the two are told apart everywhere.
    await c.ok('channels.add', { platform: 'discord' })
    await c.ok('channels.saveKeys', {
      id: 'discord-2',
      keys: { webhook: 'https://discord.com/api/webhooks/112/dc-secret' },
    })
    expect((await c.ok('channels.test', { id: 'discord-2' })).ok).toBe(true)
    const hooks = (await c.ok('state')).channels.filter((x: any) => x.platform === 'discord')
    expect(hooks.map((x: any) => [x.name, x.account.name])).toEqual([
      ['Discord (Wingpost 1)', 'Wingpost 1'],
      ['Discord (Wingpost 2)', 'Wingpost 2'],
    ])
    await c.ok('channels.remove', { id: 'discord-2' })
  })

  test('X connects through Zernio with an API key, never shown again, and each channel picks its own account', async () => {
    const c = await signIn(s)
    await c.ok('channels.add', { platform: 'zernio-x' })
    await c.ok('channels.saveKeys', { id: 'zernio-x', keys: { apiKey: 'sk_wrong' } })
    expect((await c.ok('channels.test', { id: 'zernio-x' })).error).toBe(
      'Zernio rejected the API key. Paste a new one from Zernio.',
    )
    await c.ok('channels.saveKeys', { id: 'zernio-x', keys: { apiKey: 'sk_test' } })
    // One that only runs ads takes no posts, so it is not offered.
    const ads = { ...up.state.zAccounts[0], id: 'zads', username: 'only_ads', isEnabled: false }
    up.state.zAccounts.push(ads)
    const r = await c.ok('channels.test', { id: 'zernio-x' })
    expect(r).toMatchObject({ ok: true, account: { name: 'Me on X', handle: '@me_x' } })
    expect(r.channel.fields).toEqual([
      expect.objectContaining({ key: 'apiKey', set: true, value: null, app: true }),
    ])
    // Its posts look and count like X's, and no X app or sign-in is needed.
    expect(r.channel).toMatchObject({
      name: 'X via Zernio',
      look: 'x',
      limit: 280,
      threads: 'replies',
      oauth: false,
      callbackUrl: null,
    })
    expect(r.channel.choices.map((x: any) => x.name)).toEqual(['@me_x', '@second_x'])

    // A LinkedIn channel on the same Zernio account needs no key pasted again.
    const zl = (await c.ok<any[]>('channels.platforms')).find((x) => x.id === 'zernio-linkedin')
    expect(zl).toMatchObject({ appOf: 'Zernio', apps: [{ id: 'zernio', accounts: ['@me_x'] }] })
    const li = await c.ok('channels.add', { platform: 'zernio-linkedin', app: 'zernio' })
    const linked = await c.ok('channels.test', { id: li.id })
    expect(linked.account).toMatchObject({ name: 'Me on LinkedIn' })
    // LinkedIn takes 10 minutes of video from a person through Zernio, not 30.
    expect(linked.channel.media.maxVideoSeconds).toBe(600)
    // A second X channel takes the account no other channel posts as; a third finds none left.
    const two = await c.ok('channels.add', { platform: 'zernio-x', app: 'zernio' })
    up.state.zAccounts[1].paid = true
    const second = await c.ok('channels.test', { id: two.id })
    expect(second.account.handle).toBe('@second_x')
    // A paid X account may write longer posts through Zernio too.
    expect(second.channel.limit).toBe(25_000)
    const three = await c.ok('channels.add', { platform: 'zernio-x', app: 'zernio' })
    expect((await c.ok('channels.test', { id: three.id })).error).toEndWith(
      'To add another account, connect another X account in Zernio first.',
    )
    // An account Zernio must reconnect says so.
    up.state.zAccounts[1].needsReconnection = true
    expect((await c.ok('channels.test', { id: two.id })).error).toBe(
      'Zernio needs @second_x reconnected. Reconnect it in Zernio, then test again.',
    )
    up.state.zAccounts[1].needsReconnection = false
    // So does one Zernio cannot post as, and what to do about it.
    const second_x = up.state.zAccounts[1]
    second_x.unusable = 'notification_only'
    expect((await c.ok('channels.test', { id: two.id })).error).toBe(
      '@second_x is in Zernio for notifications only. Reconnect it there for posting, then test again.',
    )
    delete second_x.unusable
    second_x.posting = { available: false, unavailableReason: 'missing_scope' }
    expect((await c.ok('channels.test', { id: two.id })).error).toBe(
      '@second_x did not allow Zernio to post. Reconnect it there and allow posting, then test again.',
    )
    delete second_x.posting
    // X is paid from the balance there: with nothing in it, and nothing to fill it up, no post would go out.
    const { zBalance } = up.state
    zBalance.spendableCents = 0
    zBalance.awaitsFirstPayment = true
    expect((await c.ok('channels.test', { id: two.id })).error).toBe(
      'X charges for each post, and Zernio takes that from your balance there, which is empty. Add funds in Zernio under Billing, then test again.',
    )
    zBalance.awaitsFirstPayment = false
    expect((await c.ok('channels.test', { id: two.id })).ok).toBe(true)
    zBalance.spendableCents = 2000
    // Tested again, it keeps its account.
    expect((await c.ok('channels.test', { id: two.id })).account.handle).toBe('@second_x')
    // The account a channel posted as removed from Zernio: another can be picked under Post as.
    const gone = up.state.zAccounts.splice(1, 1)
    const after = await c.ok('channels.test', { id: two.id })
    expect(after.error).toBe(
      'The X account this channel posted as is no longer in Zernio. Connect it there again and test, or pick another account under Post as.',
    )
    expect(after.channel.choices).toEqual([])
    up.state.zAccounts.splice(1, 0, ...gone)
    for (const id of [li.id, two.id, three.id]) await c.ok('channels.remove', { id })
    // A new channel takes an account Zernio can post as, not one that needs reconnecting.
    up.state.zAccounts[0].needsReconnection = true
    await c.ok('channels.remove', { id: 'zernio-x' })
    const fresh = await c.ok('channels.add', { platform: 'zernio-x' })
    await c.ok('channels.saveKeys', { id: fresh.id, keys: { apiKey: 'sk_test' } })
    expect((await c.ok('channels.test', { id: fresh.id })).account.handle).toBe('@second_x')
    up.state.zAccounts[0].needsReconnection = false
    await c.ok('channels.remove', { id: fresh.id })
    // Nor one that gave Zernio no leave to post. With no other, it says why.
    up.state.zAccounts[0].unusable = 'notification_only'
    const next = await c.ok('channels.add', { platform: 'zernio-x' })
    await c.ok('channels.saveKeys', { id: next.id, keys: { apiKey: 'sk_test' } })
    second_x.status = 'parked'
    expect((await c.ok('channels.test', { id: next.id })).error).toStartWith(
      '@me_x is in Zernio for notifications only.',
    )
    second_x.status = 'connected'
    expect((await c.ok('channels.test', { id: next.id })).account.handle).toBe('@second_x')
    delete up.state.zAccounts[0].unusable
    await c.ok('channels.remove', { id: next.id })
    up.state.zAccounts.pop()
  })

  test('Facebook connects by signing in there, picks the Page, and can be disconnected', async () => {
    const c = await signIn(s)
    await c.ok('channels.add', { platform: 'facebook' })
    expect(await c.err('channels.connect', { id: 'facebook' })).toBe(
      '400 Add the Facebook keys first',
    )
    const ch = await c.ok('channels.saveKeys', {
      id: 'facebook',
      keys: { appId: '123', appSecret: 'fb-app-secret' },
    })
    expect(ch.callbackUrl).toBe('https://wingpost.test/oauth/facebook/callback')
    expect(ch.status).toBe('need')
    const { url } = await c.ok('channels.connect', { id: 'facebook' })
    const auth = new URL(url)
    expect(auth.host).toBe('www.facebook.com')
    expect(auth.searchParams.get('redirect_uri')).toBe(ch.callbackUrl)
    const state = auth.searchParams.get('state')!
    // The browser comes back from Facebook with a code.
    const res = await c.fetch(`oauth/facebook/callback?code=good-code&state=${state}`, {
      redirect: 'manual',
    })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toContain('connected=1')
    const list = await c.ok<any[]>('channels.list')
    expect(list.find((x) => x.id === 'facebook')).toMatchObject({
      status: 'ok',
      account: { name: 'My Page' },
    })
    // A reused state is refused.
    const again = await c.fetch(`oauth/facebook/callback?code=good-code&state=${state}`, {
      redirect: 'manual',
    })
    expect(again.headers.get('location')).toContain('error=')

    // Coming back to a session without full access, with a bad code, or after Cancel on
    // Facebook: nothing connects, the page says why, and the app secret is never shown.
    const said = async (who: typeof c, q: string) => {
      const r = await who.fetch(`oauth/facebook/callback?${q}`, { redirect: 'manual' })
      return decodeURIComponent(new URL(r.headers.get('location')!).searchParams.get('error') ?? '')
    }
    const fresh = async () =>
      new URL((await c.ok('channels.connect', { id: 'facebook' })).url).searchParams.get('state')
    const writer = await signIn(s, 'write')
    const st = await fresh()
    expect(await said(writer, `code=good-code&state=${st}`)).toBe(
      'Open this link in a browser that is signed in with full access.',
    )
    const bad = await said(c, `code=bad-code&state=${st}`) // the refusal above left the link unused
    expect(bad).toContain('Invalid code')
    const cancel = await said(
      c,
      `error=access_denied&error_description=Permissions+error&state=${await fresh()}`,
    )
    expect(cancel).toBe('Facebook sign-in was cancelled. Connect again to finish.')
    const log = readFileSync(join(s.dataDir, 'logs', 'wingpost.log'), 'utf8')
    for (const text of [bad, cancel, log]) expect(text).not.toContain('fb-app-secret')

    // Disconnect drops the login but keeps the app keys, so Connect works again. The account's
    // picture and last error go with it.
    // Every read fails, not only the first: the Inbox check may come before this one.
    up.fail['graph.facebook.com/v25.0/555'] = { status: 500, body: {}, times: 99, method: 'GET' }
    expect((await c.ok('channels.test', { id: 'facebook' })).ok).toBe(false)
    delete up.fail['graph.facebook.com/v25.0/555']
    const off = await c.ok('channels.disconnect', { id: 'facebook' })
    expect(off).toMatchObject({ status: 'need', account: null, connected: false, lastError: null })
    expect(off.picture).toBeNull()
    const back = new URL((await c.ok('channels.connect', { id: 'facebook' })).url)
    await c.fetch(
      `oauth/facebook/callback?code=good-code&state=${back.searchParams.get('state')}`,
      {
        redirect: 'manual',
      },
    )
    expect((await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook').status).toBe('ok')
    expect((await c.ok<any[]>('audit.list', { q: 'Disconnected' }))[0].summary).toBe(
      'Disconnected Facebook',
    )
  })

  test('a Test still running when you pick another Page does not switch the channel back', async () => {
    const c = await signIn(s)
    // Testing the first Page takes a while.
    up.fail['graph.facebook.com/v25.0/555'] = { status: 200, body: {}, lost: true, hangMs: 800 }
    up.clear()
    const testing = c.ok('channels.test', { id: 'facebook' })
    await until(async () => up.find((x) => x.path === '/v25.0/555').length > 0)
    await c.ok('channels.choose', { id: 'facebook', accountId: '777' })
    expect(await testing).toMatchObject({
      ok: false,
      error: 'The channel changed while this test ran. Test again.',
    })
    const fb = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook')
    expect(fb).toMatchObject({ accountId: '777', account: { name: 'Side Page' } })
    await c.ok('channels.choose', { id: 'facebook', accountId: '555' })
  })

  test('a Facebook login with several Pages lets you pick which one to post as', async () => {
    const c = await signIn(s)
    let fb = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook')
    expect(fb.choices).toEqual([
      { id: '555', name: 'My Page' },
      { id: '777', name: 'Side Page' },
    ])
    expect(fb.accountId).toBe('555')
    fb = await c.ok('channels.choose', { id: 'facebook', accountId: '777' })
    expect(fb).toMatchObject({ status: 'ok', accountId: '777', account: { name: 'Side Page' } })
    expect((await c.ok<any[]>('audit.list')).map((e: any) => e.summary)).toContain(
      'Set Facebook to post as Side Page',
    )
    expect((await c.call('channels.choose', { id: 'facebook', accountId: '999' })).status).toBe(400)
    // Posts now go to that Page, with that Page's token.
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['facebook'],
      text: 'From the side',
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    expect(up.find((x) => x.path.endsWith('/777/feed'))[0].headers.authorization).toBe(
      'Bearer side-token',
    )
    // Signing in again keeps the chosen Page, after Disconnect too.
    await signInOn(c, 'facebook')
    expect((await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook').account.name).toBe(
      'Side Page',
    )
    await c.ok('channels.disconnect', { id: 'facebook' })
    await signInOn(c, 'facebook')
    expect((await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook')).toMatchObject({
      status: 'ok',
      account: { name: 'Side Page' },
    })
    await c.ok('channels.choose', { id: 'facebook', accountId: '555' })
    // A second Facebook account on the same app, signed in as the same person: it takes the Page
    // not connected yet.
    const two = await c.ok('channels.add', { platform: 'facebook', app: 'facebook' })
    await signInOn(c, two.id, 'facebook')
    expect((await c.ok<any[]>('channels.list')).find((x) => x.id === two.id)).toMatchObject({
      accountId: '777',
      account: { name: 'Side Page' },
    })
    // Two Pages: their names stay the same whether signed in, picked or tested.
    const fbs = async () =>
      (await c.ok<any[]>('channels.list')).filter((x) => x.platform === 'facebook')
    const names = (await fbs()).map((x) => x.name)
    await c.ok('channels.test', { id: 'facebook' })
    expect((await fbs()).map((x) => x.name)).toEqual(names)
    // Post as offers only Pages no other channel posts as, and says which one has it.
    const mine = (await fbs()).find((x) => x.id === 'facebook')
    expect(mine.choices).toEqual([{ id: '555', name: 'My Page' }])
    const other = (await fbs()).find((x) => x.id === two.id).name
    expect(await c.err('channels.choose', { id: 'facebook', accountId: '777' })).toBe(
      `400 ${other} already posts as Side Page.`,
    )
    // Activity names the channel as it was before it moved to another Page.
    up.state.fbMorePages = true
    try {
      await signInOn(c, 'facebook')
      await c.ok('channels.choose', { id: 'facebook', accountId: '1003' })
      expect((await c.ok<any[]>('audit.list', { action: 'channel.choose' }))[0].summary).toBe(
        `Set ${mine.name} to post as Client 3`,
      )
      await c.ok('channels.choose', { id: 'facebook', accountId: '555' })
    } finally {
      up.state.fbMorePages = false
    }
    await c.ok('channels.remove', { id: two.id })
  })

  test('a Facebook login with many Pages lists them all, and signing in again never switches the Page', async () => {
    const c = await signIn(s)
    up.state.fbMorePages = true
    try {
      await c.ok('channels.choose', { id: 'facebook', accountId: '777' })
      await signInOn(c, 'facebook')
      const fb = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook')
      expect([fb.accountId, fb.choices.length]).toEqual(['777', 27])
      // The Page left unticked in Facebook's dialog: it says so, and the channel stays as it was.
      up.state.fbUnticked = ['777']
      const back = new URL((await c.ok('channels.connect', { id: 'facebook' })).url as string)
      const r = await c.fetch(
        `oauth/facebook/callback?code=good-code&state=${back.searchParams.get('state')}`,
        { redirect: 'manual' },
      )
      expect(decodeURIComponent(r.headers.get('location') ?? '')).toContain(
        'This Facebook sign-in does not include the Page Side Page. Connect again and tick it.',
      )
      expect((await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook').accountId).toBe(
        '777',
      )
    } finally {
      up.state.fbMorePages = false
      up.state.fbUnticked = []
      await c.ok('channels.choose', { id: 'facebook', accountId: '555' })
    }
  })

  test('a Facebook Page you may not post on is not offered', async () => {
    const c = await signIn(s)
    const facebook = async () =>
      (await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook')
    const signedIn = async () => {
      const at = new URL((await c.ok('channels.connect', { id: 'facebook' })).url as string)
      const r = await c.fetch(
        `oauth/facebook/callback?code=good-code&state=${at.searchParams.get('state')}`,
        { redirect: 'manual' },
      )
      return decodeURIComponent(r.headers.get('location') ?? '')
    }
    try {
      // Someone who runs the ads of one, and writes for the other, a newer kind of Page.
      up.state.fbTasks = {
        '555': ['PROFILE_PLUS_CREATE_CONTENT', 'PROFILE_PLUS_ANALYZE'],
        '777': ['ADVERTISE', 'ANALYZE', 'MANAGE_LEADS'],
      }
      await signedIn()
      expect((await facebook()).choices).toEqual([])
      expect(await c.err('channels.choose', { id: 'facebook', accountId: '777' })).toContain(
        'no such account to post as',
      )
      // The role on its own Page changed: it says so, and the channel stays as it was.
      up.state.fbTasks['555'] = ['ANALYZE']
      expect(await signedIn()).toContain('has no Page to post on')
      up.state.fbTasks['777'] = ['MANAGE']
      expect(await signedIn()).toContain('your role there does not let you post any more')
      expect(await facebook()).toMatchObject({ status: 'ok', accountId: '555' })
    } finally {
      up.state.fbTasks = {}
      await signedIn()
    }
  })

  test('setup says which permissions are required or optional, and asks only for what is turned on', async () => {
    const c = await signIn(s)
    let fb = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook')
    const need = (id: string) => fb.permissions.find((p: any) => p.id === id)
    // Analytics asks Facebook for insights; the inbox's own checks may come at any time.
    const fbInsights = () =>
      up.find((x) => x.host.includes('facebook') && x.query.fields?.includes('insights'))
    /** Opens Analytics with a new post, whose numbers are not there yet. */
    const numbers = async () => {
      const post = { channels: ['facebook'], text: 'Count me', action: 'now' }
      await waitForPost(c, (await c.ok('posts.save', post)).id, 'published')
      up.clear()
      await c.ok('analytics.report', { days: 7 })
    }
    expect(need('pages_manage_posts')).toMatchObject({ need: 'required', granted: true })
    expect(need('read_insights')).toMatchObject({
      need: 'optional',
      feature: 'analytics',
      granted: true,
    })
    expect(fb.features).toEqual({ inbox: true, analytics: true })
    const scopes = async () =>
      new URL((await c.ok('channels.connect', { id: 'facebook' })).url).searchParams
        .get('scope')!
        .split(',')
    expect(await scopes()).toContain('read_insights')
    await numbers()
    expect(fbInsights()).not.toHaveLength(0)
    // Analytics off: the sign-in no longer asks for its permission, and analytics leaves Facebook alone.
    fb = await c.ok('channels.setFeature', { id: 'facebook', feature: 'analytics', on: false })
    expect(fb.features.analytics).toBe(false)
    expect(await scopes()).not.toContain('read_insights')
    expect(await scopes()).toContain('pages_manage_posts')
    // Thread parts and first comments are comments, so this is asked for even without the inbox.
    expect(await scopes()).toContain('pages_manage_engagement')
    // The guide fills in this server's callback URL and only the permissions still asked for.
    const guide = fb.guide.map((g: any) => g.text + (g.copy?.value ?? '')).join('\n')
    expect(guide).toContain('https://wingpost.test/oauth/facebook/callback')
    expect(guide).toContain('pages_manage_posts')
    expect(guide).not.toContain('read_insights')
    // Facebook hides what an unpublished app posts from everyone without a role in it.
    expect(guide).toContain('Until the app is published, only you')
    // Asked for, to find Pages in a business portfolio, but nothing stops working without it.
    expect(await scopes()).toContain('business_management')
    expect(need('business_management').need).toBe('optional')
    expect(guide).toContain('PRIVACY.md')
    const xGuide = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'x').guide
    expect(xGuide.find((g: any) => g.perms)?.copy.value).toBe(`${s.base}oauth/x/callback`)
    expect((await c.ok<any[]>('audit.list')).map((e: any) => e.summary)).toContain(
      'Turned off analytics for Facebook',
    )
    await numbers()
    expect(fbInsights()).toHaveLength(0)
    await c.ok('channels.setFeature', { id: 'facebook', feature: 'analytics', on: true })
    // The user unticks a permission in Facebook's dialog: it shows as not granted, and that feature stays off.
    up.state.fbDeclined = ['read_insights']
    await signInOn(c, 'facebook')
    fb = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook')
    expect(fb.permissions.find((p: any) => p.id === 'read_insights').granted).toBe(false)
    await numbers()
    expect(fbInsights()).toHaveLength(0)
    // Facebook gives likes and comments only with this one, so Analytics asks for it without the Inbox too.
    await c.ok('channels.setFeature', { id: 'facebook', feature: 'inbox', on: false })
    expect((await scopes()).filter((x) => x === 'pages_read_user_content')).toHaveLength(1)
    up.state.fbDeclined = ['pages_read_user_content']
    await signInOn(c, 'facebook')
    expect((await c.ok('analytics.report', { days: 7 })).failed).toContainEqual({
      name: 'Facebook',
      error: expect.stringContaining('Turn it on in Settings › Channels and reconnect.'),
    })
    await c.ok('channels.setFeature', { id: 'facebook', feature: 'inbox', on: true })
    // Bluesky and X say what to leave off.
    const bsky = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'bluesky')
    expect(bsky.permissions.find((p: any) => p.need === 'no').label).toBe(
      'Allow access to your direct messages',
    )
    up.state.fbDeclined = []
    await signInOn(c, 'facebook')
  })

  const cancelX = async (c: Client) => {
    const { url } = await c.ok('channels.connect', { id: 'x-2' })
    const state = new URL(url).searchParams.get('state')
    return c.fetch(`oauth/x/callback?error=access_denied&state=${state}`, { redirect: 'manual' })
  }

  test('a wrong app secret says which keys to copy again, and where', async () => {
    const own = await startServer({ upstream: up.url })
    const c = await signIn(own)
    const meta = (message: string) => ({ error: { message, type: 'OAuthException', code: 1 } })
    const cases = [
      [
        'facebook',
        'graph.facebook.com/v25.0/oauth/access_token',
        meta('Error validating client secret.'),
        'Facebook sign-in failed: Facebook refused the App ID or App secret. Copy both again from App settings, then Basic.',
      ],
      [
        'threads',
        'graph.threads.net/oauth/access_token',
        meta('Invalid client_id: 1234567890'),
        'Threads sign-in failed: Threads refused the Threads App ID or secret. Copy both again from the Threads use case Settings (not the Meta App ID).',
      ],
      [
        'instagram',
        'api.instagram.com/oauth/access_token',
        { error_type: 'OAuthException', code: 400, error_message: 'Invalid platform app' },
        'Instagram sign-in failed: Instagram refused the Instagram App ID or secret. Copy both again from API setup with Instagram login (not the Meta App ID).',
      ],
      [
        'linkedin',
        'www.linkedin.com/oauth/v2/accessToken',
        { error: 'invalid_client', error_description: 'Client authentication failed' },
        "LinkedIn sign-in failed: LinkedIn refused the Client ID or Client secret. Copy both again from your app's Auth page.",
      ],
    ] as const
    try {
      for (const [id, path, body, says] of cases) {
        await c.ok('channels.add', { platform: id })
        const old = { appId: '1234567890', appSecret: 'old' }
        const keys = id === 'linkedin' ? { clientId: 'li-id', clientSecret: 'old' } : old
        await c.ok('channels.saveKeys', { id, keys })
        // Facebook and Threads are asked about the keys before, too: they were right then.
        const asked = id === 'facebook' || id === 'threads' ? 1 : 0
        up.fail[path] = { status: 400, body, after: asked, times: 1 }
        const back = await signInOn(c, id)
        expect(new URL(back.headers.get('location')!).searchParams.get('error')).toBe(says)
      }
    } finally {
      await own.stop()
    }
  })

  test('an X app set up as a Native App is told to be a Web App', async () => {
    const own = await startServer({ upstream: up.url })
    const c = await signIn(own)
    try {
      await c.ok('channels.add', { platform: 'x' })
      const clientId = btoa('RJ_0lMcXamoe4FzthoGv:1:na')
      await c.ok('channels.saveKeys', { id: 'x', keys: { clientId, clientSecret: 'none' } })
      const back = await signInOn(c, 'x')
      expect(new URL(back.headers.get('location')!).searchParams.get('error')).toStartWith(
        'X sign-in failed: the X app is a Native App',
      )
    } finally {
      await own.stop()
    }
  })

  test('keys of no app are refused before you are sent to sign in, as the page there would not say why', async () => {
    const own = await startServer({ upstream: up.url })
    const c = await signIn(own)
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    const meta = { appId: '1234567890', appSecret: 'wrong' }
    const other = { clientId: 'x-id', clientSecret: 'wrong' }
    const cases = [
      ['facebook', meta, 'Facebook refused the App ID or App secret. Copy both again'],
      ['instagram-fb', meta, 'Facebook refused the App ID or App secret. Copy both again'],
      ['threads', meta, 'Threads refused the Threads App ID or secret. Copy both again'],
      ['youtube', other, 'Google refused the Client ID or Client secret. Copy both again.'],
      ['x', other, 'X refused the Client ID or Client Secret. Copy both again'],
    ] as const
    try {
      for (const [platform, keys, says] of cases) {
        const { id } = await c.ok('channels.add', { platform })
        await c.ok('channels.saveKeys', { id, keys })
        if (id === 'x')
          up.fail['api.x.com/2/oauth2/token'] = {
            status: 400,
            body: {
              error: 'invalid_client',
              error_description: 'Value passed for the client id was invalid.',
            },
            times: 1,
          }
        expect(await c.err('channels.connect', { id })).toStartWith(`400 ${says}`)
      }
      // The platform is down, or says something else: the way to its page is open.
      for (const [status, message] of [
        [503, 'No answer for /oauth/access_token?client_id=1234567890'],
        [400, 'Please try again later'],
      ] as const) {
        up.fail['graph.facebook.com/v25.0/oauth/access_token'] = {
          status,
          body: { error: { message, code: 2 } },
          times: 1,
        }
        const { url } = await c.ok('channels.connect', { id: 'facebook' })
        expect(url).toStartWith('https://www.facebook.com/')
      }
    } finally {
      await own.stop()
    }
  })

  test('a LinkedIn app without its two products is told which ones to add', async () => {
    const c = await signIn(s)
    await c.ok('channels.saveKeys', {
      id: 'linkedin',
      keys: { clientId: 'li-id', clientSecret: 'li-secret' },
    })
    const { url } = await c.ok('channels.connect', { id: 'linkedin' })
    const back = await c.fetch(
      `oauth/linkedin/callback?${new URLSearchParams({
        error: 'unauthorized_scope_error',
        error_description:
          'Scope &quot;w_member_social&quot; is not authorized for your application',
        state: new URL(url).searchParams.get('state')!,
      })}`,
      { redirect: 'manual' },
    )
    expect(new URL(back.headers.get('location')!).searchParams.get('error')).toStartWith(
      'LinkedIn sign-in failed: the app lacks a product. On its Products page, add Share on LinkedIn',
    )
  })

  test('an app that does not know where the sign-in comes back is told what to add, and where', async () => {
    const own = await startServer({ upstream: up.url })
    const c = await signIn(own)
    try {
      for (const [platform, clientSecret, where] of [
        ['linkedin', 'li-secret', 'under Authorized redirect URLs'],
        ['youtube', 'g-secret', 'under Authorized redirect URIs'],
      ]) {
        await c.ok('settings.savePublicUrl', { url: 'https://new.example.com' })
        await c.ok('channels.add', { platform })
        await c.ok('channels.saveKeys', { id: platform, keys: { clientId: 'an-id', clientSecret } })
        const error = await c.err('channels.connect', { id: platform })
        expect(error).toContain(`add https://new.example.com/oauth/${platform}/callback ${where}`)
        // Once it is there, the way is open.
        await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
        expect((await c.ok('channels.connect', { id: platform })).url).toStartWith('https://')
      }
    } finally {
      await own.stop()
    }
  })

  test('a second X account on the same app signs in with X, and posts go to each account', async () => {
    const c = await signIn(s)
    // The X app is shared: its keys are already there, so only the sign-in is left.
    const x2 = await c.ok('channels.add', { platform: 'x', app: 'x' })
    expect(x2).toMatchObject({ id: 'x-2', platform: 'x', status: 'need', connected: false })
    expect(x2.app).toEqual({ id: 'x', shared: ['X (@me_x)'] })
    expect(x2.fields.filter((f: any) => f.set).map((f: any) => f.key)).toEqual([
      'clientId',
      'clientSecret',
    ])
    expect(x2.callbackUrl).toBe(`${s.base}oauth/x/callback`)
    // X refuses the app's secret: the person is told what to check.
    for (const [status, error] of [
      [401, 'unauthorized_client'],
      [400, 'invalid_client'],
    ] as const) {
      up.fail['api.x.com/2/oauth2/token'] = { status, body: { error }, after: 1, times: 1 }
      const refused = await signInOn(c, 'x-2', 'x', 'code-2')
      expect(new URL(refused.headers.get('location')!).searchParams.get('error')).toBe(
        "X sign-in failed: X refused the Client ID or Client Secret. Copy both again from your app's Keys and tokens.",
      )
    }
    // An app made outside X's paid package signs in, but may not call X.
    up.fail['api.x.com/2/users/me'] = {
      status: 403,
      body: {
        title: 'Client Forbidden',
        reason: 'client-not-enrolled',
        detail: 'When authenticating requests to the Twitter API v2 endpoints, you must use keys…',
      },
      times: 1,
    }
    const outside = await signInOn(c, 'x-2', 'x', 'code-2')
    expect(new URL(outside.headers.get('location')!).searchParams.get('error')).toBe(
      'X account check failed: your X app is not in the Pay Per Use package. At console.x.com, open the app and move it to Pay Per Use, Production. Then try again.',
    )
    // Cancelled on X's page, or the tab closed: the account is still not set up.
    const cancel = await cancelX(c)
    expect(new URL(cancel.headers.get('location')!).searchParams.get('error')).toBe(
      'X sign-in was cancelled. Connect again to finish.',
    )
    expect((await c.ok<any[]>('channels.list')).find((x) => x.id === 'x-2')).toMatchObject({
      status: 'need',
      connected: false,
    })
    expect(await c.err('posts.save', { channels: ['x-2'], text: 'Hi', action: 'now' })).toContain(
      'is not set up yet',
    )
    // The browser is still signed in to X as the first account. X ends a sign-in when the same
    // account signs in again, so the first channel takes this one, and keeps posting.
    const same = await signInOn(c, 'x-2', 'x')
    expect(decodeURIComponent(same.headers.get('location')!)).toContain(
      'To add another account, sign out of it on X first.',
    )
    const still = await c.ok('posts.save', { channels: ['x'], text: 'Still here', action: 'now' })
    await waitForPost(c, still.id, 'published')
    const { url } = await c.ok('channels.connect', { id: 'x-2' })
    const back = `oauth/x/callback?code=code-2&state=${new URL(url).searchParams.get('state')}`
    const res = await c.fetch(back, { redirect: 'manual' })
    expect(res.headers.get('location')).toContain('ch=x-2&connected=1')
    const list = await c.ok<any[]>('channels.list')
    expect(list.filter((x) => x.platform === 'x').map((x) => [x.id, x.name, x.status])).toEqual([
      ['x', 'X (@me_x)', 'ok'],
      ['x-2', 'X (@second_x)', 'ok'],
    ])
    expect(list.find((x) => x.id === 'x-2').connected).toBe(true)
    expect((await c.ok<any[]>('audit.list', { q: 'second_x' }))[0].summary).toBe(
      'Connected X (@second_x) as Second on X',
    )
    // One post, two accounts: each goes out with that account's own token.
    up.clear()
    const p = await c.ok('posts.save', { channels: ['x', 'x-2'], text: 'Twice', action: 'now' })
    await waitForPost(c, p.id, 'published')
    const sent = up.find((x) => x.path === '/2/tweets' && x.method === 'POST')
    expect(
      new Set(sent.map((x) => x.headers.authorization.match(/^Bearer x-acc-(\d+)/)![1])),
    ).toEqual(new Set(['42', '43']))
    // A sign-in that X sends back twice, or after Cancel, connects nothing.
    const again = await c.fetch(back, { redirect: 'manual' })
    expect(again.headers.get('location')).toContain('error=')
    await cancelX(c)
    expect((await c.ok<any[]>('channels.list')).find((x) => x.id === 'x-2').account.name).toBe(
      'Second on X',
    )
  })

  test('another X app has its own keys, and changed app keys need every account on it tested again', async () => {
    const c = await signIn(s)
    const own = await c.ok('channels.add', { platform: 'x' })
    expect(own).toMatchObject({ id: 'x-3', app: { id: 'x-2', shared: [] }, status: 'need' })
    expect(own.fields.some((f: any) => f.set)).toBe(false)
    const apps = (await c.ok<any[]>('channels.platforms')).find((p) => p.id === 'x').apps
    expect(apps).toEqual([
      { id: 'x', accounts: ['@me_x', '@second_x'] },
      { id: 'x-2', accounts: ['X (account 3)'] },
    ])
    expect((await c.ok<any[]>('channels.platforms')).find((p) => p.id === 'bluesky').apps).toBe(
      null,
    )
    expect(await c.err('channels.add', { platform: 'x', app: 'facebook' })).toBe(
      '404 No such X app',
    )
    // A new secret for the shared app: both accounts on it are tested again, the other app is not.
    const statuses = async () =>
      Object.fromEntries((await c.ok<any[]>('channels.list')).map((x) => [x.id, x.status]))
    await c.ok('channels.saveKeys', { id: 'x', keys: { clientSecret: 'x-new' } })
    expect(await statuses()).toMatchObject({ 'x': 'ready', 'x-2': 'ready', 'x-3': 'need' })
    expect((await c.ok('channels.test', { id: 'x' })).ok).toBe(true)
    // Another app altogether: the sign-ins belonged to the one before.
    const keys = { clientId: 'x-id2', clientSecret: X_SECRET }
    await c.ok('channels.saveKeys', { id: 'x', keys })
    expect((await c.ok('channels.test', { id: 'x' })).error).toBe(
      'This sign-in belongs to another X app. Reconnect X.',
    )
    expect(await statuses()).toMatchObject({ 'x': 'expired', 'x-2': 'ready' })
    await signInOn(c, 'x')
    await signInOn(c, 'x-2', 'x', 'code-2')
    expect(await statuses()).toMatchObject({ 'x': 'ok', 'x-2': 'ok' })
    await c.ok('channels.remove', { id: 'x-3' })
  })

  test('two Bluesky accounts each keep their own app password', async () => {
    const c = await signIn(s)
    const b2 = await c.ok('channels.add', { platform: 'bluesky' })
    expect(b2).toMatchObject({ id: 'bluesky-2', app: null, status: 'need' })
    expect(b2.fields.find((f: any) => f.key === 'appPassword').set).toBe(false)
    await c.ok('channels.saveKeys', {
      id: 'bluesky-2',
      keys: { handle: 'work.bsky.social', appPassword: BSKY_SECRET },
    })
    expect((await c.ok('channels.test', { id: 'bluesky-2' })).ok).toBe(true)
    const names = (await c.ok('state')).channels
      .filter((x: any) => x.platform === 'bluesky')
      .map((x: any) => x.name)
    expect(names).toEqual(['Bluesky (@me.bsky.social)', 'Bluesky (@work.bsky.social)'])
  })

  test('the same account cannot be connected twice, or every post would go out twice', async () => {
    const c = await signIn(s)
    const b = await c.ok('channels.add', { platform: 'bluesky' })
    await c.ok('channels.saveKeys', {
      id: b.id,
      keys: { handle: 'me.bsky.social', appPassword: BSKY_SECRET },
    })
    const r = await c.ok('channels.test', { id: b.id })
    expect(r.ok).toBe(false)
    expect(r.error).toStartWith('Bluesky (@me.bsky.social) is already connected as')
    // Pasted keys name the account: signing out on Bluesky would change nothing.
    expect(r.error).toEndWith("To add another account, use that account's own keys.")
    // Its sign-in is not kept, so nothing can be posted to it twice.
    expect(r.channel.status).toBe('need')
    expect(
      await c.err('posts.save', { channels: [b.id], text: 'Twice?', action: 'now' }),
    ).toContain('is not set up yet')
    await c.ok('channels.remove', { id: b.id })
    // Signed in on the platform's page as the account already there: that sign-in is not kept.
    const t = await c.ok('channels.add', { platform: 'threads', app: 'threads' })
    const res = await signInOn(c, t.id, 'threads')
    expect(decodeURIComponent(res.headers.get('location')!)).toContain(
      'To add another account, sign out of it on Threads first.',
    )
    expect((await c.ok<any[]>('channels.list')).find((x) => x.id === t.id)).toMatchObject({
      connected: false,
    })
    await c.ok('channels.remove', { id: t.id })
  })

  test('removing an account takes it off posts not out yet; what went out there stays', async () => {
    const c = await signIn(s)
    const sent = await c.ok('posts.save', {
      channels: ['bluesky-2'],
      text: 'Out already',
      action: 'now',
    })
    await waitForPost(c, sent.id, 'published')
    // Out on X, failed on this account: once the account is gone, nothing failed.
    up.fail['com.atproto.repo.createRecord'] = { status: 400, body: { error: 'Nope' }, times: 1 }
    const half = await c.ok('posts.save', {
      channels: ['x', 'bluesky-2'],
      text: 'Half out',
      action: 'now',
    })
    await waitForPost(c, half.id, 'failed')
    // Out on this account, failed on X: it can still be fixed and sent to X once the account is gone.
    up.fail['api.x.com/2/tweets'] = { status: 400, body: { title: 'Nope' }, times: 1 }
    const other = await c.ok('posts.save', {
      channels: ['x', 'bluesky-2'],
      text: 'Other half out',
      action: 'now',
    })
    await waitForPost(c, other.id, 'failed')
    // A thread with its first part out on this account and the second refused.
    up.fail['com.atproto.repo.createRecord'] = {
      status: 400,
      body: { error: 'Nope' },
      times: 1,
      after: 1,
    }
    const thread = await c.ok('posts.save', {
      channels: ['bluesky-2'],
      text: 'Part one',
      thread: ['Part two'],
      action: 'now',
    })
    await waitForPost(c, thread.id, 'failed')
    const at = new Date(Date.now() + 86400_000)
    const only = await c.ok('posts.save', {
      channels: ['bluesky-2'],
      text: 'Only there',
      action: 'schedule',
      scheduledAt: at,
    })
    const both = await c.ok('posts.save', {
      channels: ['bluesky', 'bluesky-2'],
      text: 'Both',
      action: 'schedule',
      scheduledAt: at,
    })
    expect(await c.err('channels.remove', { id: 'nope' })).toBe('404 Unknown channel: nope')
    const writer = await signIn(s, 'write')
    expect((await writer.call('channels.remove', { id: 'bluesky-2' })).status).toBe(403)
    // Its keys and sign-in leave the server with it, and an app's keys with its last account.
    const own = await c.ok('channels.add', { platform: 'linkedin' })
    const keys = { clientId: 'other-app', clientSecret: 'other-secret' }
    await c.ok('channels.saveKeys', { id: own.id, keys })
    const stored = () => {
      const all = serverDb(s).query<{ name: string }, []>('SELECT name FROM secrets').all()
      return all.map((x) => x.name.replace(/:[a-z]+$/, ''))
    }
    const theirs = ['channel:bluesky-2', `app:${own.app.id}`]
    expect(stored()).toEqual(expect.arrayContaining([...theirs, 'channel:bluesky', 'app:linkedin']))
    await c.ok('channels.remove', { id: own.id })
    await c.ok('channels.remove', { id: 'bluesky-2' })
    expect(stored()).toEqual(expect.arrayContaining(['channel:bluesky', 'app:linkedin']))
    expect(stored().filter((x) => theirs.includes(x))).toEqual([])
    expect((await c.ok<any[]>('channels.list')).map((x) => x.id)).not.toContain('bluesky-2')
    expect(await c.ok('posts.get', { id: only.id })).toMatchObject({
      status: 'draft',
      channels: [],
    })
    expect(await c.ok('posts.get', { id: both.id })).toMatchObject({
      status: 'scheduled',
      channels: ['bluesky'],
    })
    expect((await c.ok('posts.get', { id: sent.id })).channels).toEqual(['bluesky-2'])
    expect(await c.ok('posts.get', { id: half.id })).toMatchObject({
      status: 'published',
      channels: ['x'],
      failReason: null,
    })
    // Part one is live there: the thread is not a draft again, and nothing more goes there.
    expect(await c.ok('posts.get', { id: thread.id })).toMatchObject({
      status: 'published',
      channels: ['bluesky-2'],
    })
    // The composer sends the post's channels as they are; the gone account is not checked again.
    const left = await c.ok('posts.get', { id: other.id })
    expect(left.channels).toEqual(['x', 'bluesky-2'])
    const fixed = await c.ok('posts.save', {
      id: other.id,
      channels: left.channels,
      text: 'Other half out, fixed',
      action: 'now',
      updatedAt: left.updatedAt,
    })
    const done = await waitForPost(c, fixed.id, 'published')
    expect(done.targets.find((t: any) => t.channelId === 'x').status).toBe('published')
    expect((await c.ok<any[]>('audit.list', { action: 'channel.remove' }))[0].summary).toBe(
      'Removed Bluesky (@work.bsky.social). 1 post not out yet had no other channel and went back to drafts',
    )
    // Its id is not used again, so the old post never shows another account.
    expect((await c.ok('channels.add', { platform: 'bluesky' })).id).toBe('bluesky-3')
    await c.ok('channels.remove', { id: 'bluesky-3' })
    await c.ok('posts.remove', { id: both.id })
  })

  test('saved keys can be replaced but never shown again, whatever the access', async () => {
    const c = await signIn(s, 'full')
    const { token } = await c.ok('tokens.create', { name: 'Agent', scope: 'full' })
    const mcp = await fetch(new URL('mcp', s.base), {
      method: 'POST',
      headers: { 'authorization': `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_channels', arguments: {} },
      }),
    })
    const outputs = JSON.stringify([
      await c.ok('state'),
      await c.ok('channels.list'),
      await c.ok('audit.list'),
      await c.ok('backup.state'),
      await mcp.text(),
      await (await signIn(s, 'read')).ok('channels.list'),
    ])
    for (const secret of SECRETS) expect(outputs).not.toContain(secret)
    const list = await c.ok<any[]>('channels.list')
    const bsky = list.find((x) => x.id === 'bluesky')
    expect(bsky.fields.find((f: any) => f.key === 'appPassword')).toMatchObject({
      secret: true,
      set: true,
      value: null,
    })
    expect(bsky.fields.find((f: any) => f.key === 'handle').value).toBe('me.bsky.social')
    // An empty secret keeps the stored one; the connection still works.
    await c.ok('channels.saveKeys', { id: 'bluesky', keys: { appPassword: '' } })
    expect((await c.ok('channels.test', { id: 'bluesky' })).ok).toBe(true)
  })

  test('on every platform, only names, IDs and addresses you saved are shown again', async () => {
    const c = await signIn(s)
    const shown = [
      'name',
      'username',
      'handle',
      'pds',
      'relays',
      'files',
      'list',
      'server',
      'site',
      'channelId',
      'appId',
      'configId',
      'clientId',
      'chat',
    ]
    for (const { id: platform } of await c.ok<any[]>('channels.platforms')) {
      const ch = await c.ok('channels.add', { platform })
      const keys = Object.fromEntries(ch.fields.map((f: any) => [f.key, `my-${f.key}`]))
      await c.ok('channels.saveKeys', { id: ch.id, keys })
      const saved = (await c.ok<any[]>('channels.list')).find((x) => x.id === ch.id)
      for (const f of saved.fields)
        expect([platform, f.key, f.set, f.value]).toEqual([
          platform,
          f.key,
          true,
          shown.includes(f.key) ? `my-${f.key}` : null,
        ])
      await c.ok('channels.remove', { id: ch.id })
    }
  })

  test('saved keys never reach the log or the activity log', async () => {
    const c = await signIn(s)
    const log = readFileSync(join(s.dataDir, 'logs', 'wingpost.log'), 'utf8')
    const audit = JSON.stringify(await c.ok('audit.list', {}))
    for (const secret of SECRETS) {
      expect(log).not.toContain(secret)
      expect(audit).not.toContain(secret)
    }
  })

  test('a key a platform repeats in its error is not shown or logged', async () => {
    const c = await signIn(s)
    const { id } = await c.ok('channels.add', { platform: 'zernio-x' })
    const token = 'ZCq7Yw3Rk9TnB2vLx8Hd5Fs1Jm4Pg6Aa0Ee-Uu_o'
    await c.ok('channels.saveKeys', { id, keys: { apiKey: token } })
    up.fail['api.zernio.com/v2/'] = {
      status: 400,
      body: { error: `Malformed API key ${token} (see docs.zernio.com)` },
      times: 1,
    }
    expect((await c.ok('channels.test', { id })).error).toContain(
      'Malformed API key … (see docs.zernio.com)',
    )
    expect(readFileSync(join(s.dataDir, 'logs', 'wingpost.log'), 'utf8')).not.toContain(token)
    await c.ok('channels.remove', { id })
  })

  test('posting times are saved per channel', async () => {
    const c = await signIn(s)
    // A time that cannot be read is refused, never dropped without a word.
    expect(await c.err('channels.setPostingTimes', { id: 'x', add: '9:00' })).toBe(
      '400 9:00 is not a time. Use HH:MM, like 09:30.',
    )
    expect(
      await c.ok('channels.setPostingTimes', { id: 'x', times: ['18:30', '09:00', '09:00'] }),
    ).toEqual(['09:00', '18:30'])
    // Saving the same times again, or a blank one, leaves Activity as it was.
    const logged = async () => (await c.ok<any[]>('audit.list', { action: 'channel.times' })).length
    const n = await logged()
    await c.ok('channels.setPostingTimes', { id: 'x', times: ['09:00', '18:30', ''] })
    expect(await logged()).toBe(n)
    // A phone that still shows only 09:00 and 18:30 removes 09:00 after a laptop added 12:00:
    // 12:00 stays.
    expect(await c.ok('channels.setPostingTimes', { id: 'x', add: '12:00' })).toEqual([
      '09:00',
      '12:00',
      '18:30',
    ])
    expect(await c.ok('channels.setPostingTimes', { id: 'x', remove: '09:00' })).toEqual([
      '12:00',
      '18:30',
    ])
  })
})

describe('switching accounts on a channel', () => {
  let s2: Server
  let up2: ReturnType<typeof startUpstream>
  beforeAll(async () => {
    up2 = startUpstream()
    s2 = await startServer({ upstream: up2.url })
  })
  afterAll(async () => {
    await s2.stop()
    void up2.stop()
  })
  const xSignIn = async (c: any, id: string) => {
    const r = await signInOn(c, id, 'x', 'code-2')
    return decodeURIComponent(r.headers.get('location') ?? '')
  }

  test('picking an account another channel has, or signing in as one, changes nothing', async () => {
    const c = await signIn(s2)
    await connectAll(c)
    // A second Facebook channel takes Side Page; Post as Side Page on the first is refused.
    const fb2 = await c.ok('channels.add', { platform: 'facebook', app: 'facebook' })
    await signInOn(c, fb2.id, 'facebook')
    expect(await c.err('channels.choose', { id: 'facebook', accountId: '777' })).toContain(
      'already posts as Side Page.',
    )
    up2.clear()
    const p = await c.ok('posts.save', { channels: ['facebook'], text: 'Mine', action: 'now' })
    await waitForPost(c, p.id, 'published')
    expect(up2.find((x) => x.path.endsWith('/feed') && x.method === 'POST')).toMatchObject([
      { path: expect.stringContaining('/555/feed') },
    ])
    // x-2 is @third_x, x-3 is @second_x. Reconnecting x-2 while X is signed in as @second_x is
    // refused, and x-2 keeps its sign-in.
    await c.ok('channels.add', { platform: 'x', app: 'x' })
    up2.fail['api.x.com/2/users/me'] = {
      status: 200,
      body: { data: { id: '44', name: 'Third', username: 'third_x' } },
      times: 1,
    }
    await xSignIn(c, 'x-2')
    await c.ok('channels.add', { platform: 'x', app: 'x' })
    await xSignIn(c, 'x-3')
    expect(await xSignIn(c, 'x-2')).toContain('is already connected as @second_x')
    expect((await c.ok<any[]>('channels.list')).find((x) => x.id === 'x-2')).toMatchObject({
      name: 'X (@third_x)',
      status: 'ok',
      connected: true,
    })
    // Disconnecting it says which account it was, and so does a removed one later.
    await c.ok('channels.disconnect', { id: 'x-2' })
    const q = await c.ok('posts.save', { channels: ['x', 'x-3'], text: 'Twice', action: 'now' })
    await waitForPost(c, q.id, 'published')
    await c.ok('channels.remove', { id: 'x-3' })
    await c.ok('posts.remove', { id: q.id })
    const log = (await c.ok<any[]>('audit.list')).map((e: any) => e.summary)
    expect(log).toContain('Disconnected X (@third_x)')
    expect(log).toContain(
      'Deleting the post “Twice” on X (@me_x) and X (removed), taking it down there first',
    )
  })

  test('a channel signed in as another account starts a fresh inbox and analytics; the same account keeps them', async () => {
    const c = await signIn(s2)
    await connectAll(c)
    const p = await c.ok('posts.save', { channels: ['bluesky'], text: 'Launch', action: 'now' })
    const remote = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    const now = new Date().toISOString()
    up2.state.bskyNotifications = [
      {
        uri: 'at://did:plc:ann/app.bsky.feed.post/r1',
        cid: 'rc1',
        reason: 'reply',
        indexedAt: now,
        author: { did: 'did:plc:ann', handle: 'ann.bsky.social', displayName: 'Ann' },
        record: {
          text: 'Congrats!',
          createdAt: now,
          reply: { root: { uri: remote, cid: 'cid1' }, parent: { uri: remote, cid: 'cid1' } },
        },
      },
    ]
    await c.ok('inbox.sync')
    const mine = async () =>
      (await c.ok('inbox.threads', {})).threads.filter((t: any) => t.channelId === 'bluesky')
    expect(await mine()).toHaveLength(1)
    // Disconnected and connected again as the same account: the conversation stays.
    await c.ok('channels.disconnect', { id: 'bluesky' })
    await c.ok('channels.test', { id: 'bluesky' })
    expect(await mine()).toHaveLength(1)
    const counted = await c.ok('analytics.report', { days: 7, channels: ['bluesky'] })
    expect(counted.byChannel.find((x: any) => x.id === 'bluesky').posts).toBe(1)
    // One from a version that did not keep which account a post went out as.
    const older = await c.ok('posts.save', { channels: ['bluesky'], text: 'Old', action: 'now' })
    await waitForPost(c, older.id, 'published')
    serverDb(s2).run('update post_targets set account_id = null where post_id = ?', [older.id])
    // Now as another account: Ann wrote to the old one, so this one cannot answer her.
    up2.state.bskyNotifications = []
    await c.ok('channels.saveKeys', {
      id: 'bluesky',
      keys: { handle: 'work.bsky.social', appPassword: BSKY_SECRET },
    })
    expect((await c.ok('channels.test', { id: 'bluesky' })).ok).toBe(true)
    expect(await mine()).toHaveLength(0)
    // The old account's posts are not this one's: not counted, and their numbers not fetched.
    up2.clear()
    const r = await c.ok('analytics.report', { days: 7, channels: ['bluesky'] })
    expect(r.byChannel.find((x: any) => x.id === 'bluesky').posts).toBe(0)
    expect(r.top).toEqual([])
    expect(up2.find((x) => x.path.endsWith('getPosts'))).toHaveLength(0)
    // Back as the first one: its posts count again.
    await c.ok('channels.saveKeys', {
      id: 'bluesky',
      keys: { handle: 'me.bsky.social', appPassword: BSKY_SECRET },
    })
    expect((await c.ok('channels.test', { id: 'bluesky' })).ok).toBe(true)
    const back = await c.ok('analytics.report', { days: 7, channels: ['bluesky'] })
    expect(back.top.map((x: any) => x.text)).toEqual(['Launch'])
  })

  test('a Bluesky channel switched to another account while a post signs in posts as the new account after', async () => {
    const c = await signIn(s2)
    await connectAll(c)
    // No saved session, so the next post signs in again, slowly.
    await c.ok('channels.disconnect', { id: 'bluesky' })
    up2.clear()
    up2.fail['com.atproto.server.createSession'] = {
      status: 200,
      body: {},
      lost: true,
      hangMs: 1500,
    }
    const first = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Old one',
      action: 'now',
    })
    await until(async () => up2.find((x) => x.path.endsWith('createSession')).length > 0)
    // Meanwhile the channel is switched to the work account.
    await c.ok('channels.saveKeys', {
      id: 'bluesky',
      keys: { handle: 'work.bsky.social', appPassword: BSKY_SECRET },
    })
    expect((await c.ok('channels.test', { id: 'bluesky' })).account.handle).toBe(
      '@work.bsky.social',
    )
    await waitForPost(c, first.id, 'published')
    const next = await c.ok('posts.save', { channels: ['bluesky'], text: 'New one', action: 'now' })
    await waitForPost(c, next.id, 'published')
    const made = up2
      .find((x) => x.path.endsWith('createRecord'))
      .find((x: any) => x.body.record.text === 'New one') as any
    expect(made.body.repo).toBe('did:plc:work')
  })

  test('a thread half out from one X account is not carried on from another', async () => {
    const c = await signIn(s2)
    await connectAll(c)
    const mine = () => up2.find((x) => x.path === '/2/tweets' && x.method === 'POST')
    const fromSecond = () =>
      mine().filter((x: any) => x.headers.authorization?.startsWith('Bearer x-acc-43'))
    up2.clear()
    up2.fail['api.x.com/2/tweets'] = {
      status: 503,
      body: { title: 'Service Unavailable' },
      method: 'POST',
      after: 1,
      hangMs: 1000,
    }
    const p = await c.ok('posts.save', {
      channels: ['x'],
      text: 'Part one',
      thread: ['Part two'],
      action: 'now',
    })
    // While part two is on its way (and then fails), the channel is switched to the other account.
    await until(async () => mine().some((x: any) => x.body.text === 'Part two'))
    await c.ok('channels.disconnect', { id: 'x' })
    await signInOn(c, 'x', 'x', 'code-2')
    expect((await c.ok('channels.test', { id: 'x' })).account.handle).toBe('@second_x')
    const done = await waitForPost(c, p.id, 'published')
    // What went out stays; part two never goes out from the other account as a reply.
    expect(done.targets[0]).toMatchObject({ status: 'published', error: null })
    expect(done.targets[0].remoteId).toBeTruthy()
    expect(fromSecond()).toHaveLength(0)
    await c.ok('channels.disconnect', { id: 'x' })
    await signInOn(c, 'x')
  })
})

describe('a sign-in that stops working', () => {
  test('a Test a platform answers with nothing says so, and the channel keeps its account', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c = await signIn(s2)
      await connectAll(c)
      for (const connect of [
        connectInstagram,
        connectThreads,
        connectMastodon,
        connectLinkedIn,
        connectDiscord,
      ])
        await connect(c)
      for (const [id, key] of [
        ['x', 'api.x.com/2/users/me'],
        ['instagram', 'graph.instagram.com/v26.0/me'],
        ['threads', 'graph.threads.net/v1.0/me'],
        ['mastodon', 'accounts/verify_credentials'],
        ['linkedin', '/v2/userinfo'],
        ['discord', 'discord.com/api/webhooks'],
      ] as const) {
        const account = async () =>
          (await c.ok('channels.list')).find((x: any) => x.id === id).account
        const was = await account()
        up2.fail[key] = { status: 200, body: '{}' }
        const r = await c.ok('channels.test', { id })
        expect([id, r.ok]).toEqual([id, false])
        expect(r.error).toContain('could not be read')
        expect(await account()).toEqual(was)
        expect((await c.ok('channels.test', { id })).ok).toBe(true)
      }
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  let s: Server
  let up: ReturnType<typeof startUpstream>
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })
  const statusOf = async (c: Client, id: string) =>
    (await c.ok<{ id: string; status: string }[]>('channels.list')).find((ch) => ch.id === id)!
      .status

  test('X signs in for 2 hours at a time, and Wingpost renews that by itself', async () => {
    const c = await signIn(s)
    await connectAll(c)
    const post = (text: string) => c.ok('posts.save', { channels: ['x'], text, action: 'now' })
    const renewals = () =>
      up.find((x) => x.path === '/2/oauth2/token' && x.body.grant_type === 'refresh_token')
    // X takes each renewal token once: a post and a reply check at the same moment share one.
    up.state.xExpires = 30
    await signInOn(c, 'x')
    up.state.xExpires = 7200
    up.clear()
    const [p] = await Promise.all([post('Two hours later'), c.ok('inbox.sync')])
    await waitForPost(c, p.id, 'published')
    expect(renewals()).toHaveLength(1)
    // X ended it early.
    up.state.xAccess.clear()
    await waitForPost(c, (await post('Ended early')).id, 'published')
    expect(renewals()).toHaveLength(2)
    // X is down as it is renewed: nothing went out, so the post is tried again.
    up.state.xAccess.clear()
    up.fail['api.x.com/2/oauth2/token'] = { status: 502, body: {}, times: 1 }
    const late = await waitForPost(c, (await post('X was down')).id, 'published', 30_000)
    expect(late.attempts).toBe(2)
    expect(up.state.xPosts.filter((x) => x.text === 'X was down')).toHaveLength(1)
    // X turns away the sign-in it has just renewed: its own fault, so the post waits for it.
    up.fail['api.x.com/2/tweets'] = { status: 401, body: {}, times: 2, method: 'POST' }
    const fault = await waitForPost(c, (await post('X turned it away')).id, 'published', 30_000)
    expect(fault.attempts).toBe(2)
    expect(await statusOf(c, 'x')).toBe('ok')
    // The person took Wingpost's access away on X.
    up.state.xAccess.clear()
    up.state.xRefresh.clear()
    const gone = await waitForPost(c, (await post('Taken away')).id, 'failed')
    expect(gone.targets[0].error).toBe('X signed Wingpost out. Reconnect X.')
    expect(await statusOf(c, 'x')).toBe('expired')
    // Adding another account while the browser is signed in as this one: that brings it back too.
    const other = await c.ok('channels.add', { platform: 'x', app: 'x' })
    await signInOn(c, other.id, 'x')
    expect(await statusOf(c, 'x')).toBe('ok')
    await waitForPost(c, (await post('Back')).id, 'published')
    await c.ok('channels.remove', { id: other.id })
    // X refused the sign-in: the one before still works.
    up.fail['api.x.com/2/oauth2/token'] = {
      status: 400,
      body: { error: 'invalid_request' },
      times: 1,
    }
    await signInOn(c, 'x')
    expect(await statusOf(c, 'x')).toBe('ok')
    // X signed the person in, which ends the sign-in before, then broke down.
    up.fail['api.x.com/2/users/me'] = { status: 503, body: { title: 'Down' }, times: 1 }
    await signInOn(c, 'x')
    expect(await statusOf(c, 'x')).toBe('expired')
    await signInOn(c, 'x')
    expect(await statusOf(c, 'x')).toBe('ok')
  })

  test('a post going out while someone else signs in goes out as the old account', async () => {
    const c = await signIn(s)
    await connectAll(c)
    const { url } = await c.ok('channels.connect', { id: 'x' })
    // Signed in to X as the second account; X takes a while to say so.
    up.fail['api.x.com/2/users/me'] = {
      status: 200,
      body: { data: { id: '43', name: 'Second on X', username: 'second_x' } },
      hangMs: 3000,
      times: 1,
    }
    up.clear()
    const back = c.fetch(
      `oauth/x/callback?code=code-2&state=${new URL(url).searchParams.get('state')}`,
      { redirect: 'manual' },
    )
    while (!up.find((x) => x.path === '/2/users/me').length) await Bun.sleep(20)
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Meanwhile', action: 'now' })
    await waitForPost(c, p.id, 'published')
    const [sent] = up.find((x) => x.path === '/2/tweets' && x.method === 'POST')
    expect(sent.headers.authorization).toStartWith('Bearer x-acc-42')
    const res = await back
    expect(new URL(res.headers.get('location')!).searchParams.get('error')).toStartWith(
      'You signed in to X as @second_x, but this channel is @me_x.',
    )
    expect((await c.ok('channels.test', { id: 'x' })).ok).toBe(true)
  })

  test('a sign-in is dropped when its channel is disconnected or removed before it ends', async () => {
    const c = await signIn(s)
    await connectAll(c)
    const start = async (id: string) => {
      const { url } = await c.ok('channels.connect', { id })
      return `oauth/x/callback?code=code-2&state=${new URL(url).searchParams.get('state')}`
    }
    const errorOf = (res: Response) =>
      new URL(res.headers.get('location')!).searchParams.get('error')
    const { id } = await c.ok('channels.add', { platform: 'x', app: 'x' })
    const slow = () => {
      up.fail['api.x.com/2/users/me'] = { status: 0, body: {}, lost: true, hangMs: 1000 }
      up.clear()
    }
    const asked = () => until(async () => up.find((x) => x.path === '/2/users/me').length > 0)
    slow()
    const going = c.fetch(await start(id), { redirect: 'manual' })
    await asked()
    await c.ok('channels.disconnect', { id })
    expect(errorOf(await going)).toBe('The channel changed while you signed in. Connect it again.')
    expect(await statusOf(c, id)).toBe('need')
    // A Test still running as someone signs in says so, and leaves the sign-in alone.
    slow()
    const testing = c.ok('channels.test', { id: 'x' })
    await asked()
    await signInOn(c, 'x')
    expect((await testing).error).toBe('The channel changed while this test ran. Test again.')
    expect(await statusOf(c, 'x')).toBe('ok')
    const back = await start(id)
    await c.ok('channels.remove', { id })
    expect(errorOf(await c.fetch(back, { redirect: 'manual' }))).toBe(
      'This sign-in expired. Connect again.',
    )
  })

  test('a failed Test leaves Reconnect in place, and a signed-in X account is told to sign in again', async () => {
    const c = await signIn(s)
    await connectAll(c)
    await c.ok('channels.add', { platform: 'x', app: 'x' })
    up.fail['api.x.com/2/users/me'] = {
      status: 200,
      body: { data: { id: '44', name: 'Third', username: 'third_x' } },
      times: 1,
    }
    await signInOn(c, 'x-2', 'x', 'code-2')
    // The account took its permission back on X: the reply check is refused.
    const signedOut = (call: string) => {
      up.fail[`api.x.com/2/${call}`] = { status: 401, body: { title: 'Unauthorized' } }
      up.fail['api.x.com/2/oauth2/token'] = { status: 400, body: { error: 'invalid_request' } }
    }
    signedOut('users/44/mentions')
    await c.ok('inbox.sync')
    expect(await statusOf(c, 'x-2')).toBe('expired')
    signedOut('users/me')
    const t = await c.ok('channels.test', { id: 'x-2' })
    expect(t.error).toBe('X signed Wingpost out. Reconnect X.')
    expect(await statusOf(c, 'x-2')).toBe('expired')
    // Facebook needs signing in again; a Test while Facebook is down does not hide that.
    up.fail['graph.facebook.com/v25.0/555'] = {
      status: 400,
      body: {
        error: { message: 'Error validating access token', type: 'OAuthException', code: 190 },
      },
      times: 1,
    }
    await c.ok('channels.test', { id: 'facebook' })
    expect(await statusOf(c, 'facebook')).toBe('expired')
    up.fail['graph.facebook.com/v25.0/555'] = {
      status: 500,
      body: { error: { message: 'Service unavailable', code: 2 } },
      times: 1,
    }
    await c.ok('channels.test', { id: 'facebook' })
    expect(await statusOf(c, 'facebook')).toBe('expired')
  })

  test('a post that goes out clears Reconnect, and replies are checked again', async () => {
    const c = await signIn(s)
    await connectAll(c)
    // One refused call during an X outage.
    const refused = { status: 401, body: { title: 'Unauthorized' }, times: 1 }
    up.fail['api.x.com/2/users/42/mentions'] = { ...refused }
    up.fail['api.x.com/2/oauth2/token'] = { ...refused }
    await c.ok('inbox.sync')
    expect(await statusOf(c, 'x')).toBe('expired')
    // A Test refused again keeps it so.
    up.fail['api.x.com/2/users/me'] = { ...refused }
    up.fail['api.x.com/2/oauth2/token'] = { ...refused }
    await c.ok('channels.test', { id: 'x' })
    expect(await statusOf(c, 'x')).toBe('expired')
    const post = async (channel: string) => {
      const p = await c.ok('posts.save', {
        channels: [channel],
        text: 'Still works',
        action: 'now',
      })
      await waitForPost(c, p.id, 'published')
    }
    await post('x')
    expect(await statusOf(c, 'x')).toBe('ok')
    // The same after a Test that failed as the platform was down.
    up.fail['graph.facebook.com/v25.0/555'] = { status: 500, body: {}, times: 9 }
    await c.ok('channels.test', { id: 'facebook' })
    expect(await statusOf(c, 'facebook')).toBe('ready')
    delete up.fail['graph.facebook.com/v25.0/555']
    await post('facebook')
    expect(await statusOf(c, 'facebook')).toBe('ok')
    up.clear()
    await c.ok('inbox.sync')
    expect(up.find((r) => r.path === '/2/users/42/mentions')).toHaveLength(1)
  })

  test('a week-old Threads sign-in that cannot be renewed now is asked to renew once a run, not before every call', async () => {
    const c = await signIn(s)
    await connectThreads(c)
    for (const text of ['One', 'Two', 'Three']) {
      const p = await c.ok('posts.save', { channels: ['threads'], text, action: 'now' })
      await waitForPost(c, p.id, 'published')
    }
    const db = serverDb(s)
    const row = db
      .query<{ value: string }, []>(
        "SELECT value FROM secrets WHERE name = 'channel:threads:token'",
      )
      .get()!
    db.query("UPDATE secrets SET value = ? WHERE name = 'channel:threads:token'").run(
      JSON.stringify({ ...JSON.parse(row.value), at: Date.now() - 8 * 86_400_000 }),
    )
    db.close()
    up.fail['graph.threads.net/refresh_access_token'] = {
      status: 500,
      body: { error: { message: 'oops', code: 2 } },
      times: 1000,
    }
    const renewals = () => up.find((r) => r.path === '/refresh_access_token').length
    up.clear()
    // A check already on its way, with the sign-in as it was, is shared by the first.
    await until(async () => {
      await c.ok('inbox.sync')
      return renewals() > 0
    })
    expect(renewals()).toBe(1)
    // A carousel sends its photos at once: they share one renewal too. (Threads fetches them from
    // the server's public address.)
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    const photos = [await upload(c, PNG, 'a.png'), await upload(c, PNG, 'b.png')]
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['threads'],
      text: 'Four',
      media: photos.map((m) => ({ id: m.id })),
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    expect(renewals()).toBe(1)
    delete up.fail['graph.threads.net/refresh_access_token']
    await c.ok('settings.savePublicUrl', { url: s.base })
  })

  test('reconnecting Facebook while a post with the old sign-in is refused keeps the new sign-in', async () => {
    const c = await signIn(s)
    await connectAll(c)
    delete up.fail['graph.facebook.com/v25.0/555'] // used up, but it would match first
    up.fail['graph.facebook.com/v25.0/555/feed'] = {
      status: 400,
      body: { error: { message: 'Session has expired', type: 'OAuthException', code: 190 } },
      method: 'POST',
      hangMs: 1500,
    }
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['facebook'],
      text: 'Old sign-in',
      action: 'now',
    })
    await until(async () => up.find((x) => x.path === '/v25.0/555/feed').length > 0)
    await signInOn(c, 'facebook') // meanwhile
    expect(await statusOf(c, 'facebook')).toBe('ok')
    await waitForPost(c, p.id, 'failed')
    expect(await statusOf(c, 'facebook')).toBe('ok')
  })
})

describe('switching accounts and starting over', () => {
  const BSKY = 'app-pass-1234'
  let s6: Server | undefined
  let up6: ReturnType<typeof startUpstream> | undefined
  async function fresh() {
    up6 = startUpstream()
    s6 = await startServer({ upstream: up6.url })
    return { up: up6, c: await signIn(s6) }
  }
  afterEach(async () => {
    await s6?.stop()
    void up6?.stop()
    s6 = up6 = undefined
  })

  test('an account refused as already connected elsewhere leaves the channel free, not still holding its old account', async () => {
    const { c } = await fresh()
    await connectAll(c) // bluesky is @me.bsky.social
    // A second Bluesky channel, connected as the work account.
    const b2 = await c.ok('channels.add', { platform: 'bluesky' })
    await c.ok('channels.saveKeys', {
      id: b2.id,
      keys: { handle: 'work.bsky.social', appPassword: BSKY },
    })
    expect((await c.ok('channels.test', { id: b2.id })).ok).toBe(true)
    // The person switches it to @me by mistake: refused, its keys are dropped.
    await c.ok('channels.saveKeys', {
      id: b2.id,
      keys: { handle: 'me.bsky.social', appPassword: BSKY },
    })
    const r = await c.ok('channels.test', { id: b2.id })
    expect(r.ok).toBe(false)
    expect(r.channel.status).toBe('need')
    // It is connected to nothing now, so the work account can be connected on another channel...
    const b3 = await c.ok('channels.add', { platform: 'bluesky' })
    await c.ok('channels.saveKeys', {
      id: b3.id,
      keys: { handle: 'work.bsky.social', appPassword: BSKY },
    })
    const t3 = await c.ok('channels.test', { id: b3.id })
    expect(t3.error).toBeUndefined()
    expect(t3.ok).toBe(true)
    // ...and the emptied channel no longer shows itself as the work account.
    const left = (await c.ok<any[]>('channels.list')).find((x) => x.id === b2.id)
    expect(left.account).toBeNull()
  })

  test('after X credits run out and a Test works again, Check now asks X for replies', async () => {
    const { c, up } = await fresh()
    await connectAll(c)
    // A reply check finds the X credits used up: background checks of X rest for 6 hours.
    up.fail['api.x.com/2/users/42/mentions'] = {
      status: 402,
      body: { title: 'CreditsDepleted' },
      times: 1,
    }
    expect((await c.ok('inbox.sync')).failed).toEqual(['X'])
    // The person adds credits, and Test shows X answers again.
    expect((await c.ok('channels.test', { id: 'x' })).ok).toBe(true)
    up.clear()
    // Check now should ask X now, not say it failed for the next 6 hours.
    expect(await c.ok('inbox.sync')).toEqual({ added: 0, failed: [], off: [] })
    expect(up.find((x) => x.path.endsWith('/mentions')).length).toBe(1)
  })

  test('a reply check that fails late does not stop X again after a Test worked', async () => {
    const { c, up } = await fresh()
    await connectAll(c)
    // The check started before the person added credits, and X says no only after the Test.
    up.fail['api.x.com/2/users/42/mentions'] = {
      status: 402,
      body: { title: 'CreditsDepleted' },
      hangMs: 700,
      times: 1,
    }
    up.clear()
    const checking = c.ok('inbox.sync')
    await until(async () => up.find((x) => x.path.endsWith('/mentions')).length > 0)
    expect((await c.ok('channels.test', { id: 'x' })).ok).toBe(true)
    expect((await checking).failed).toEqual(['X'])
    expect((await c.ok<any[]>('channels.list')).find((x) => x.id === 'x').inboxError).toBeNull()
    expect(await c.ok('inbox.sync')).toEqual({ added: 0, failed: [], off: [] })
  })

  test("a channel switched to another account never keeps the old account's profile picture", async () => {
    const { c, up } = await fresh()
    await connectAll(c)
    const old = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'bluesky').picture
    expect(old).toStartWith('picture/bluesky?v=')
    // The new account's picture cannot be downloaded right now.
    up.fail['files.example/avatars'] = { status: 500, body: {}, times: 5 }
    await c.ok('channels.saveKeys', {
      id: 'bluesky',
      keys: { handle: 'work.bsky.social', appPassword: BSKY },
    })
    const r = await c.ok('channels.test', { id: 'bluesky' })
    expect(r.ok).toBe(true)
    expect(r.channel.account.handle).toBe('@work.bsky.social')
    // Previews of @work must not show @me's face.
    expect(r.channel.picture).not.toBe(old)
    expect(r.channel.picture).toBeNull()
  })

  test('analytics turned on while the Threads sign-in page is open is not shown as granted', async () => {
    const { c } = await fresh()
    await c.ok('channels.add', { platform: 'threads' })
    await c.ok('channels.saveKeys', {
      id: 'threads',
      keys: { appId: '55', appSecret: 'th-secret' },
    })
    await c.ok('channels.setFeature', { id: 'threads', feature: 'analytics', on: false })
    // Connect: Threads is asked without the insights permission.
    const { url } = await c.ok('channels.connect', { id: 'threads' })
    expect(new URL(url).searchParams.get('scope')).not.toContain('threads_manage_insights')
    // Meanwhile (another tab) analytics is turned on, then the sign-in comes back.
    await c.ok('channels.setFeature', { id: 'threads', feature: 'analytics', on: true })
    await c.fetch(
      `oauth/threads/callback?code=good-code&state=${new URL(url).searchParams.get('state')}`,
      { redirect: 'manual' },
    )
    const th = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'threads')
    expect(th.status).toBe('ok')
    // It was never asked for, so it is not granted: Settings should ask to reconnect.
    expect(th.permissions.find((p: any) => p.id === 'threads_manage_insights').granted).toBe(false)
    expect(th.metrics).toBe(false)
  })

  test('a long sign-in error that ends in an emoji still brings you back to Settings with it', async () => {
    const { c } = await fresh()
    await c.ok('channels.add', { platform: 'threads' })
    await c.ok('channels.saveKeys', {
      id: 'threads',
      keys: { appId: '55', appSecret: 'th-secret' },
    })
    const { url } = await c.ok('channels.connect', { id: 'threads' })
    const state = new URL(url).searchParams.get('state')!
    // 299 letters, then an emoji: a cut at 300 characters falls inside it.
    const why = 'a'.repeat(299) + '🙂 more words'
    const r = await c.fetch(
      `oauth/threads/callback?state=${state}&error=server_error&error_description=${encodeURIComponent(why)}`,
      { redirect: 'manual' },
    )
    expect(r.status).toBe(302)
    const back = new URL(r.headers.get('location')!)
    expect(back.pathname).toBe('/settings/channels')
    expect(back.searchParams.get('error')).toStartWith('Threads sign-in failed: aaaa')
  })

  test('a sign-in left open for a removed account does not land on a new account added after it', async () => {
    const { c } = await fresh()
    await c.ok('channels.add', { platform: 'threads' })
    await c.ok('channels.saveKeys', {
      id: 'threads',
      keys: { appId: '55', appSecret: 'th-secret' },
    })
    const { url } = await c.ok('channels.connect', { id: 'threads' })
    // The person removes that account and adds a new Threads account (with no keys yet).
    await c.ok('channels.remove', { id: 'threads' })
    const fresh2 = await c.ok('channels.add', { platform: 'threads' })
    // The Threads page sends the browser back to the old sign-in.
    const res = await c.fetch(
      `oauth/threads/callback?code=good-code&state=${new URL(url).searchParams.get('state')}`,
      { redirect: 'manual' },
    )
    const back = new URL(res.headers.get('location')!)
    // It was for the removed account: said plainly, and not tied to the new one.
    expect(back.searchParams.get('error')).toBe('This sign-in expired. Connect again.')
    expect(back.searchParams.get('ch')).not.toBe(fresh2.id)
  })

  test('new keys saved, or Disconnect pressed, while a Test runs are not undone when it ends', async () => {
    const { up, c } = await fresh()
    await connectAll(c) // bluesky is @me.bsky.social
    await connectThreads(c)
    const slow = { status: 0, body: null, lost: true, hangMs: 700, times: 1 }
    up.fail['com.atproto.server.createSession'] = { ...slow }
    up.clear()
    const testing = c.ok('channels.test', { id: 'bluesky' })
    await until(async () => up.find((x) => x.path.endsWith('createSession')).length > 0)
    await c.ok('channels.saveKeys', {
      id: 'bluesky',
      keys: { handle: 'work.bsky.social', appPassword: BSKY },
    })
    expect(await testing).toMatchObject({
      ok: false,
      error: 'The channel changed while this test ran. Test again.',
    })
    const ch = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'bluesky')
    expect(ch.status).not.toBe('ok')
    // The next post goes out as the account the keys name, never the old one.
    up.clear()
    const p = await c.ok('posts.save', { channels: ['bluesky'], text: 'Which one', action: 'now' })
    await waitForPost(c, p.id, 'published')
    const made = up.find((x) => x.path.endsWith('createRecord')).map((x: any) => x.body.repo)
    expect(made).toEqual(['did:plc:work'])

    // A Test of wrong keys, refused only after the right ones connected, takes nothing back.
    up.fail['com.atproto.server.createSession'] = {
      status: 401,
      body: { error: 'AuthenticationRequired', message: 'Invalid identifier or password' },
      hangMs: 700,
      times: 1,
    }
    up.clear()
    const wrong = c.ok('channels.test', { id: 'bluesky' })
    await until(async () => up.find((x) => x.path.endsWith('createSession')).length > 0)
    await c.ok('channels.saveKeys', {
      id: 'bluesky',
      keys: { handle: 'me.bsky.social', appPassword: BSKY },
    })
    expect((await c.ok('channels.test', { id: 'bluesky' })).ok).toBe(true)
    expect((await wrong).error).toBe('The channel changed while this test ran. Test again.')
    expect((await c.ok<any[]>('channels.list')).find((x) => x.id === 'bluesky')).toMatchObject({
      status: 'ok',
      lastError: null,
    })

    up.fail['graph.threads.net/v1.0/me'] = { ...slow }
    up.clear()
    const again = c.ok('channels.test', { id: 'threads' })
    await until(async () => up.find((x) => x.path === '/v1.0/me').length > 0)
    await c.ok('channels.disconnect', { id: 'threads' })
    expect((await again).ok).toBe(false)
    const th = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'threads')
    expect(th.status).not.toBe('ok')
  })

  test('a sign-in that comes back without a token says so, and keeps the one that works', async () => {
    const { up, c } = await fresh()
    await connectAll(c)
    await connectThreads(c)
    const before = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook')
    const noToken = { status: 200, body: { token_type: 'bearer' }, times: 1 }
    up.fail['graph.facebook.com/v25.0/oauth/access_token'] = { ...noToken, after: 2 }
    up.fail['graph.threads.net/access_token'] = { ...noToken }
    for (const [id, name] of [
      ['facebook', 'Facebook'],
      ['threads', 'Threads'],
    ]) {
      const { url } = await c.ok('channels.connect', { id })
      const state = new URL(url).searchParams.get('state')
      const res = await c.fetch(`oauth/${id}/callback?code=good-code&state=${state}`, {
        redirect: 'manual',
      })
      const back = new URL(res.headers.get('location')!)
      expect(back.searchParams.get('error')).toContain(
        `${name} did not send a sign-in token. Try again.`,
      )
    }
    const after = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook')
    expect(after).toMatchObject({ status: 'ok', account: before.account })
    // A week-old Threads sign-in whose renewal answers without a token keeps working.
    const db = serverDb(s6!)
    const name = 'channel:threads:token'
    const row = db
      .query<{ value: string }, [string]>('SELECT value FROM secrets WHERE name = ?')
      .get(name)!
    const old = JSON.parse(row.value)
    db.query('UPDATE secrets SET value = ? WHERE name = ?').run(
      JSON.stringify({ ...old, at: Date.now() - 8 * 86_400_000 }),
      name,
    )
    db.close()
    up.fail['graph.threads.net/refresh_access_token'] = { status: 200, body: {}, times: 1 }
    expect((await c.ok('channels.test', { id: 'threads' })).ok).toBe(true)
    up.clear()
    const p = await c.ok('posts.save', { channels: ['threads'], text: 'Still in', action: 'now' })
    await waitForPost(c, p.id, 'published')
    const sent = up.find((x) => x.host === 'graph.threads.net' && x.method === 'POST')
    expect(sent.length).toBeGreaterThan(0)
    expect(sent.every((x: any) => JSON.stringify(x).includes(old.token))).toBe(true)
  })
})

test('the same account tested on two channels at once connects only one of them', async () => {
  const up2 = startUpstream()
  const s2 = await startServer({ upstream: up2.url })
  try {
    const c2 = await signIn(s2)
    for (const id of ['bluesky', 'bluesky-2']) {
      await c2.ok('channels.add', { platform: 'bluesky' })
      await c2.ok('channels.saveKeys', {
        id,
        keys: { handle: 'me.bsky.social', appPassword: 'app-pass-1234' },
      })
    }
    // The profile picture comes slowly, as it may from a real CDN.
    up2.fail['files.example/avatars'] = {
      status: 0,
      body: null,
      lost: true,
      hangMs: 1000,
      times: 2,
    }
    const [a, b] = await Promise.all([
      c2.ok('channels.test', { id: 'bluesky' }),
      c2.ok('channels.test', { id: 'bluesky-2' }),
    ])
    // Both as @me would send every post to both twice on one account.
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1)
    const on = (await c2.ok<any[]>('channels.list')).filter((x) => x.status === 'ok')
    expect(on).toHaveLength(1)
  } finally {
    await s2.stop()
    void up2.stop()
  }
})

describe('signing in with a platform goes wrong', () => {
  let s2: Server
  let up2: ReturnType<typeof startUpstream>
  let c: Client
  beforeAll(async () => {
    up2 = startUpstream()
    s2 = await startServer({ upstream: up2.url })
    c = await signIn(s2)
  })
  afterAll(async () => {
    await s2.stop()
    void up2.stop()
  })
  afterEach(() => {
    for (const k of Object.keys(up2.fail)) delete up2.fail[k]
  })
  const back = (r: Response) => new URL(r.headers.get('location')!).searchParams
  const stateOf = (url: string) => new URL(url).searchParams.get('state')

  test('reconnecting while LinkedIn is signed in as someone else is refused, and the channel keeps its profile', async () => {
    await connectLinkedIn(c)
    up2.fail['api.linkedin.com/v2/userinfo'] = {
      status: 200,
      body: { sub: 'li999', name: 'A Colleague' },
      times: 1,
    }
    const { url } = await c.ok('channels.connect', { id: 'linkedin' })
    const res = await c.fetch(`oauth/linkedin/callback?code=good-code&state=${stateOf(url)}`, {
      redirect: 'manual',
    })
    expect(back(res).get('error')).toContain(
      'You signed in to LinkedIn as A Colleague, but this channel is Me on LinkedIn.',
    )
    const li = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'linkedin')
    expect(li.account.name).toBe('Me on LinkedIn')
    expect(li.status).toBe('ok')
    // Disconnect first, and the other profile can be connected.
    await c.ok('channels.disconnect', { id: 'linkedin' })
    up2.fail['api.linkedin.com/v2/userinfo'] = {
      status: 200,
      body: { sub: 'li999', name: 'A Colleague' },
      times: 1,
    }
    const again = await c.ok('channels.connect', { id: 'linkedin' })
    const ok = await c.fetch(`oauth/linkedin/callback?code=good-code&state=${stateOf(again.url)}`, {
      redirect: 'manual',
    })
    expect(back(ok).get('connected')).toBe('1')
  })

  test('pressing Cancel on Facebook says the sign-in was cancelled', async () => {
    await c.ok('channels.add', { platform: 'facebook' })
    await c.ok('channels.saveKeys', { id: 'facebook', keys: { appId: '123', appSecret: 'sec' } })
    const { url } = await c.ok('channels.connect', { id: 'facebook' })
    const res = await c.fetch(
      `oauth/facebook/callback?error_reason=user_denied&error=access_denied&error_description=Permissions+error.&state=${stateOf(url)}`,
      { redirect: 'manual' },
    )
    expect(back(res).get('error')).toBe('Facebook sign-in was cancelled. Connect again to finish.')
  })

  test('X being down during sign-in shows the page title, not its HTML', async () => {
    await c.ok('channels.add', { platform: 'x' })
    await c.ok('channels.saveKeys', { id: 'x', keys: X_KEYS })
    const page =
      '<!DOCTYPE html><html><head><title>Over capacity</title></head><body>Something is wrong with the callback.</body></html>'
    up2.fail['api.x.com/2/oauth2/token'] = { status: 503, body: page, after: 1, times: 1 }
    const res = await signInOn(c, 'x')
    expect(back(res).get('error')).toBe('X sign-in failed (503): Over capacity')
  })

  test('an Instagram permission the person did not allow shows as not granted', async () => {
    await c.ok('channels.add', { platform: 'instagram' })
    await c.ok('channels.saveKeys', {
      id: 'instagram',
      keys: { appId: '66', appSecret: 'ig-secret' },
    })
    const { url } = await c.ok('channels.connect', { id: 'instagram' })
    up2.fail['api.instagram.com/oauth/access_token'] = {
      status: 200,
      body: {
        data: [
          {
            access_token: 'ig-short',
            user_id: '88',
            permissions:
              'instagram_business_basic,instagram_business_content_publish,instagram_business_manage_comments',
          },
        ],
      },
      times: 1,
    }
    const res = await c.fetch(`oauth/instagram/callback?code=good-code&state=${stateOf(url)}`, {
      redirect: 'manual',
    })
    expect(back(res).get('connected')).toBe('1')
    const ig = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'instagram')
    const perm = (id: string) => ig.permissions.find((p: any) => p.id === id).granted
    expect(perm('instagram_business_manage_insights')).toBe(false)
    expect(perm('instagram_business_content_publish')).toBe(true)
  })
})

describe('connecting another Facebook Page', () => {
  /** A server of its own, with every channel connected (Facebook posting as My Page). */
  async function fresh(setup?: (up: ReturnType<typeof startUpstream>) => void) {
    const up = startUpstream()
    setup?.(up)
    const s = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    const c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    return { up, c, stop: async () => (await s.stop(), void up.stop()) }
  }

  test('adding a second Facebook account when the sign-in gave only the Page already connected says to tick another Page, not to sign out', async () => {
    const { up, c, stop } = await fresh()
    try {
      // Only My Page was ticked in Facebook's dialog, and the first Facebook account posts as it.
      up.state.fbUnticked = ['777']
      const two = await c.ok('channels.add', { platform: 'facebook', app: 'facebook' })
      const { url } = await c.ok('channels.connect', { id: two.id })
      const state = new URL(url).searchParams.get('state')
      const r = await c.fetch(`oauth/facebook/callback?code=good-code&state=${state}`, {
        redirect: 'manual',
      })
      const error = decodeURIComponent(
        new URL(r.headers.get('location')!).searchParams.get('error') ?? '',
      )
      expect(error).toContain('already connected')
      // Signing out of Facebook changes nothing: the same person manages the same Pages. What
      // helps is ticking another Page in Facebook's dialog.
      expect(error).not.toContain('sign out')
      expect(error).toContain('Page')
    } finally {
      await stop()
    }
  })
})

describe('a sign-in while the public URL changes', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  test('a Facebook sign-in started just before the public URL changed still connects', async () => {
    const c = await signIn(s)
    await c.ok('channels.add', { platform: 'facebook' })
    await c.ok('channels.saveKeys', { id: 'facebook', keys: { appId: '123', appSecret: 'sec' } })
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    // The person clicks Connect: Facebook's page opens with this server's callback URL.
    const { url } = await c.ok('channels.connect', { id: 'facebook' })
    const dialog = new URL(url)
    const asked = dialog.searchParams.get('redirect_uri')
    expect(asked).toBe('https://post.example.com/oauth/facebook/callback')
    // Meanwhile the public URL is changed (another tab, another admin, the command line): same
    // server, another name for it.
    await c.ok('settings.savePublicUrl', { url: 'https://posts.example.com' })
    try {
      up.clear()
      // Facebook sends the browser back to the callback URL it was given, with a code.
      const res = await c.fetch(
        `oauth/facebook/callback?code=good-code&state=${dialog.searchParams.get('state')}`,
        { redirect: 'manual' },
      )
      expect(res.headers.get('location')).toContain('connected=1')
      // Facebook only trades the code when redirect_uri is the one its dialog was opened with;
      // any other is refused ("redirect_uri isn't identical"), and the person cannot connect.
      const trade = up.find(
        (x) => x.path.endsWith('/oauth/access_token') && x.query.code === 'good-code',
      )[0]
      expect(trade.query.redirect_uri).toBe(asked!)
    } finally {
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
  })
})

describe('the keys you save', () => {
  test('on every platform, only what is no secret can be read again', async () => {
    const fresh = await startServer({ upstream: up.url })
    try {
      const c = await signIn(fresh, 'full', 'Laptop')
      const readable: string[] = []
      for (const p of await c.ok('channels.platforms')) {
        const own = await c.ok('channels.add', { platform: p.id })
        for (const f of own.fields) if (!f.secret) readable.push(`${p.name}: ${f.label}`)
      }
      expect(readable.toSorted()).toEqual([
        'Blogger: Client ID',
        'Bluesky: Handle',
        'Bluesky: Server (only if not on bsky.social)',
        'Facebook: App ID',
        'Facebook: Configuration ID (if your app has one)',
        'Ghost: Website',
        'Instagram (older Meta app): Instagram App ID',
        'Instagram: App ID',
        'Instagram: Configuration ID (if your app has one)',
        'LINE: Channel ID',
        'LinkedIn: Client ID',
        'Mastodon: Server',
        'Matrix: Matrix name',
        'Micropub: Website',
        'Misskey: Server',
        'Nostr: Media server (Blossom)',
        'Nostr: Relays (only if not those of your account)',
        'PeerTube: Server',
        'PeerTube: Username or email',
        'Pixelfed: Server',
        'Reminder: Where you post',
        'Telegram: Channel or group (if it is not found)',
        'Threads: Threads App ID',
        'Tumblr: OAuth Consumer Key',
        'Webhook: Where it posts',
        'WordPress.com: Client ID',
        'WordPress: Username or email',
        'WordPress: Website',
        'X: Client ID',
        'YouTube: Client ID',
        'Zalo: Name of the group (optional)',
        'listmonk: API user',
        'listmonk: Address of listmonk',
        'listmonk: List (if you have several)',
      ])
    } finally {
      await fresh.stop()
    }
  })
})
