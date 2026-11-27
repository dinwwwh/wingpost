import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { connectMastodon, type Server, signIn, startServer, tmp } from './harness'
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
const X_SECRETS = {
  apiKey: 'ck',
  apiSecret: 'cs-very-secret',
  accessToken: 'at-very-secret',
  accessSecret: 'ats-very-secret',
}

describe('connecting a channel', () => {
  test('Bluesky connects with an app password', async () => {
    const c = await signIn(s)
    await c.ok('channels.setEnabled', { id: 'bluesky', enabled: true })
    const ch = await c.ok('channels.saveKeys', {
      id: 'bluesky',
      keys: { handle: 'me.bsky.social', appPassword: 'wrong' },
    })
    expect(ch.status).toBe('ready')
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
  })

  test('Bluesky on another server, and a main password, are handled', async () => {
    const c = await signIn(s)
    await c.ok('channels.saveKeys', { id: 'bluesky', keys: { appPassword: 'main-password' } })
    expect((await c.ok('channels.test', { id: 'bluesky' })).error).toBe(
      'Use an app password, not your main Bluesky password.',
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

  test('changing the Bluesky server or handle drops the saved app password', async () => {
    const c = await signIn(s)
    await c.ok('channels.saveKeys', { id: 'bluesky', keys: { appPassword: BSKY_SECRET } })
    up.clear()
    const ch = await c.ok('channels.saveKeys', {
      id: 'bluesky',
      keys: { pds: 'https://evil.example', appPassword: '' },
    })
    expect(ch.fields.find((f: any) => f.key === 'appPassword').set).toBe(false)
    expect((await c.ok('channels.test', { id: 'bluesky' })).ok).toBe(false)
    expect(JSON.stringify(up.seen)).not.toContain(BSKY_SECRET)
    await c.ok('channels.saveKeys', { id: 'bluesky', keys: { pds: '', appPassword: BSKY_SECRET } })
    expect((await c.ok('channels.test', { id: 'bluesky' })).ok).toBe(true)
  })

  test('an unknown channel is refused, and nothing is logged', async () => {
    const c = await signIn(s)
    for (const proc of ['channels.setEnabled', 'channels.disconnect', 'channels.saveKeys'])
      expect(await c.err(proc, { id: 'myspace', enabled: true, keys: { a: 'b' } })).toBe(
        '404 Unknown channel: myspace',
      )
    expect(await c.ok('audit.list', { q: 'myspace' })).toEqual([])
  })

  test('X connects with four keys', async () => {
    const c = await signIn(s)
    await c.ok('channels.setEnabled', { id: 'x', enabled: true })
    await c.ok('channels.saveKeys', { id: 'x', keys: X_SECRETS })
    const r = await c.ok('channels.test', { id: 'x' })
    expect(r).toMatchObject({ ok: true, account: { name: 'Me on X', handle: '@me_x' } })
    const call = up.find((x) => x.path === '/2/users/me').at(-1)!
    expect(call.headers.authorization).toMatch(/oauth_signature_method="HMAC-SHA1"/)
    expect(call.headers.authorization).toMatch(/oauth_token="at-very-secret"/)
  })

  test('Mastodon connects with a server and an access token, never shown again', async () => {
    const c = await signIn(s)
    await c.ok('channels.setEnabled', { id: 'mastodon', enabled: true })
    await c.ok('channels.saveKeys', {
      id: 'mastodon',
      keys: { server: 'http://social.example', token: 'masto-token' },
    })
    expect((await c.ok('channels.test', { id: 'mastodon' })).error).toBe(
      'The Mastodon server should look like mastodon.social',
    )
    await c.ok('channels.saveKeys', {
      id: 'mastodon',
      keys: { server: 'https://social.example/', token: 'wrong' },
    })
    expect((await c.ok('channels.test', { id: 'mastodon' })).error).toBe(
      'Mastodon rejected the access token. Paste a new one.',
    )
    await c.ok('channels.saveKeys', { id: 'mastodon', keys: { token: 'masto-token' } })
    const r = await c.ok('channels.test', { id: 'mastodon' })
    expect(r).toMatchObject({
      ok: true,
      account: { name: 'Me on Mastodon', handle: '@me@social.example' },
    })
    const token = r.channel.fields.find((f: any) => f.key === 'token')
    expect(token).toMatchObject({ set: true, value: null })
    expect(JSON.stringify(await c.ok('channels.list'))).not.toContain('masto-token')
    // The guide lists the scopes to tick: inbox and analytics ones only while they are on.
    const step = (ch: any) => ch.guide.find((g: any) => g.perms).text
    expect(step(r.channel)).toContain(
      'write:statuses, write:media, read:accounts, read:notifications, read:statuses',
    )
    const off = await c.ok('channels.setFeature', { id: 'mastodon', feature: 'inbox', on: false })
    expect(step(off)).not.toContain('read:notifications')
    await c.ok('channels.setFeature', { id: 'mastodon', feature: 'inbox', on: true })
    // Moving to another server drops the token, which belongs to the old one.
    const moved = await c.ok('channels.saveKeys', {
      id: 'mastodon',
      keys: { server: 'other.example' },
    })
    expect(moved.fields.find((f: any) => f.key === 'token').set).toBe(false)
    await connectMastodon(c)
  })

  test('a Mastodon token without the inbox or analytics scopes leaves those off', async () => {
    const c = await signIn(s)
    up.state.mastoScopes = ['write:statuses', 'write:media', 'read:accounts']
    const r = await connectMastodon(c)
    const granted = Object.fromEntries(r.channel.permissions.map((p: any) => [p.id, p.granted]))
    expect(granted).toEqual({
      'write:statuses': true,
      'write:media': true,
      'read:accounts': true,
      'read:notifications': false,
      'read:statuses': false,
      'broad': null,
    })
    up.clear()
    await c.ok('inbox.sync')
    expect(up.find((x) => x.host === 'social.example')).toHaveLength(0)
    // A token with the broad read scope covers both.
    up.state.mastoScopes = ['read', 'write:statuses', 'write:media']
    const all = await c.ok('channels.test', { id: 'mastodon' })
    expect(all.channel.permissions.every((p: any) => p.granted !== false)).toBe(true)
    up.state.mastoScopes = undefined
    await c.ok('channels.test', { id: 'mastodon' })
  })

  test('Facebook connects by signing in there, picks the Page, and can be disconnected', async () => {
    const c = await signIn(s)
    await c.ok('channels.setEnabled', { id: 'facebook', enabled: true })
    expect(await c.err('channels.connect', { id: 'facebook' })).toBe(
      '400 Add the Facebook keys first',
    )
    const ch = await c.ok('channels.saveKeys', {
      id: 'facebook',
      keys: { appId: '123', appSecret: 'fb-app-secret' },
    })
    expect(ch.callbackUrl).toBe(`${s.base}oauth/facebook/callback`)
    expect(ch.status).toBe('need')
    const { url } = await c.ok('channels.connect', { id: 'facebook' })
    const auth = new URL(url)
    expect(auth.host).toBe('www.facebook.com')
    expect(auth.searchParams.get('redirect_uri')).toBe(`${s.base}oauth/facebook/callback`)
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
    expect(cancel).toBe('Permissions error')
    const log = readFileSync(join(s.dataDir, 'logs', 'wingpost.log'), 'utf8')
    for (const text of [bad, cancel, log]) expect(text).not.toContain('fb-app-secret')

    // Disconnect drops the login but keeps the app keys, so Connect works again.
    const off = await c.ok('channels.disconnect', { id: 'facebook' })
    expect(off).toMatchObject({ status: 'need', account: null, connected: false })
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
    for (let i = 0; i < 50 && (await c.ok('posts.get', { id: p.id })).status !== 'published'; i++)
      await Bun.sleep(100)
    expect(up.find((x) => x.path.endsWith('/777/feed'))[0].headers.authorization).toBe(
      'Bearer side-token',
    )
    // Signing in again keeps the chosen Page.
    const { url } = await c.ok('channels.connect', { id: 'facebook' })
    await c.fetch(
      `oauth/facebook/callback?code=good-code&state=${new URL(url).searchParams.get('state')}`,
      { redirect: 'manual' },
    )
    expect((await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook').account.name).toBe(
      'Side Page',
    )
    await c.ok('channels.choose', { id: 'facebook', accountId: '555' })
  })

  test('setup says which permissions are required or optional, and asks only for what is turned on', async () => {
    const c = await signIn(s)
    let fb = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook')
    const need = (id: string) => fb.permissions.find((p: any) => p.id === id)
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
    // Analytics off: the sign-in no longer asks for its permission, and analytics leaves Facebook alone.
    fb = await c.ok('channels.setFeature', { id: 'facebook', feature: 'analytics', on: false })
    expect(fb.features.analytics).toBe(false)
    expect(await scopes()).not.toContain('read_insights')
    expect(await scopes()).toContain('pages_manage_posts')
    // The guide fills in this server's callback URL and only the permissions still asked for.
    const guide = fb.guide.map((g: any) => g.text + (g.copy?.value ?? '')).join('\n')
    expect(guide).toContain(`${s.base}oauth/facebook/callback`)
    expect(guide).toContain('pages_manage_posts')
    expect(guide).not.toContain('read_insights')
    const xGuide = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'x').guide
    expect(xGuide.find((g: any) => g.perms)?.copy.value).toBe(s.base)
    expect((await c.ok<any[]>('audit.list')).map((e: any) => e.summary)).toContain(
      'Turned off analytics for Facebook',
    )
    up.clear()
    await c.ok('analytics.report', { days: 7 })
    expect(up.find((x) => x.host.includes('facebook'))).toHaveLength(0)
    await c.ok('channels.setFeature', { id: 'facebook', feature: 'analytics', on: true })
    // The user unticks a permission in Facebook's dialog: it shows as not granted, and that feature stays off.
    up.state.fbDeclined = ['read_insights']
    const { url } = await c.ok('channels.connect', { id: 'facebook' })
    await c.fetch(
      `oauth/facebook/callback?code=good-code&state=${new URL(url).searchParams.get('state')}`,
      { redirect: 'manual' },
    )
    fb = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook')
    expect(fb.permissions.find((p: any) => p.id === 'read_insights').granted).toBe(false)
    up.clear()
    await c.ok('analytics.report', { days: 7 })
    expect(up.find((x) => x.host.includes('facebook'))).toHaveLength(0)
    // Bluesky and X say what to leave off.
    const bsky = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'bluesky')
    expect(bsky.permissions.find((p: any) => p.need === 'no').label).toBe(
      'Allow access to your direct messages',
    )
    up.state.fbDeclined = []
    const again = await c.ok('channels.connect', { id: 'facebook' })
    await c.fetch(
      `oauth/facebook/callback?code=good-code&state=${new URL(again.url).searchParams.get('state')}`,
      { redirect: 'manual' },
    )
  })

  test('a read-only X access token gets a message that says how to fix it', async () => {
    const c = await signIn(s)
    up.fail['api.x.com/2/tweets'] = {
      status: 403,
      method: 'POST',
      times: 1,
      body: {
        title: 'Forbidden',
        type: 'https://api.twitter.com/2/problems/oauth1-permissions',
        detail:
          'Your client app is not configured with the appropriate oauth1 app permissions for this endpoint.',
      },
    }
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Hello', action: 'now' })
    let got: any
    for (let i = 0; i < 50; i++) {
      got = await c.ok('posts.get', { id: p.id })
      if (got.status === 'failed') break
      await Bun.sleep(100)
    }
    expect(got.targets[0].error).toContain('the access token is read-only')
    // X answered, so the post surely did not go out.
    expect(got.targets[0].error).not.toContain('Not sure')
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
    for (const secret of [
      BSKY_SECRET,
      X_SECRETS.apiSecret,
      X_SECRETS.accessToken,
      X_SECRETS.accessSecret,
      'fb-app-secret',
      'page-token',
      'side-token',
      'long-user-token',
    ]) {
      expect(outputs).not.toContain(secret)
    }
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

  test('saved keys never reach the log or the activity log', async () => {
    const c = await signIn(s)
    const log = readFileSync(join(s.dataDir, 'logs', 'wingpost.log'), 'utf8')
    const audit = JSON.stringify(await c.ok('audit.list', {}))
    for (const secret of [BSKY_SECRET, X_SECRETS.accessSecret, 'page-token']) {
      expect(log).not.toContain(secret)
      expect(audit).not.toContain(secret)
    }
  })

  test('posting times are saved per channel', async () => {
    const c = await signIn(s)
    expect(
      await c.ok('channels.setPostingTimes', {
        id: 'x',
        times: ['18:30', '09:00', 'bad', '09:00'],
      }),
    ).toEqual(['09:00', '18:30'])
  })
})
