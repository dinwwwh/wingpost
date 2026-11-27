import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto'

import {
  client,
  connectAll,
  mcpClient,
  type Server,
  signIn,
  startServer,
  until,
  uploadPng,
} from './harness'
import { startUpstream } from './upstream'

let s: Server
let up: ReturnType<typeof startUpstream>
let c: Awaited<ReturnType<typeof signIn>>
let post: any

beforeAll(async () => {
  up = startUpstream()
  s = await startServer({ upstream: up.url })
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  const p = await c.ok('posts.save', {
    channels: ['x', 'facebook', 'bluesky'],
    text: 'Launch day',
    action: 'now',
  })
  post = await until(async () => {
    const x = await c.ok('posts.get', { id: p.id })
    return x.status === 'published' && x
  })
})
afterAll(async () => {
  await s.stop()
  void up.stop()
})

const remote = (ch: string) => post.targets.find((t: any) => t.channelId === ch).remoteId

describe('inbox', () => {
  test('pulls replies from all three platforms, links them to the post, and replies', async () => {
    const now = new Date().toISOString()
    up.state.bskyNotifications = [
      {
        uri: 'at://did:plc:ann/app.bsky.feed.post/r1',
        cid: 'rc1',
        reason: 'reply',
        indexedAt: now,
        author: { did: 'did:plc:ann', handle: 'ann.bsky.social', displayName: 'Ann' },
        record: {
          text: 'Congrats!',
          createdAt: now,
          reply: {
            root: { uri: remote('bluesky'), cid: 'cid1' },
            parent: { uri: remote('bluesky'), cid: 'cid1' },
          },
        },
      },
    ]
    up.state.xMentions = [
      {
        id: '900',
        text: '@me nice',
        author_id: '7',
        conversation_id: remote('x'),
        created_at: now,
      },
    ]
    up.state.fbComments = [
      { id: '555_1_c1', from: { id: '77', name: 'Fiona' }, message: 'Love it', created_time: now },
    ]

    expect(await c.ok('inbox.sync')).toEqual({ added: 3 })
    expect(await c.ok('inbox.sync')).toEqual({ added: 0 }) // no duplicates
    const { threads, counts } = await c.ok('inbox.threads', {})
    expect(counts).toMatchObject({
      all: 3,
      unread: 3,
      byChannel: { x: 1, facebook: 1, bluesky: 1 },
    })
    const ann = threads.find((t: any) => t.channelId === 'bluesky')
    expect(ann).toMatchObject({
      author: 'Ann',
      handle: '@ann.bsky.social',
      snippet: 'Congrats!',
      postText: 'Launch day',
      unread: true,
    })
    expect((await c.ok('state')).unread).toBe(3)

    // A read-only session can read but not reply or mark done.
    const r = await signIn(s, 'read', 'Phone')
    expect((await r.ok('inbox.thread', { key: ann.key })).messages).toHaveLength(1)
    expect((await r.call('inbox.reply', { key: ann.key, text: 'hi' })).status).toBe(403)
    expect((await r.call('inbox.setDone', { key: ann.key, done: true })).status).toBe(403)

    // A channel that is turned off sends nothing.
    await c.ok('channels.setEnabled', { id: 'bluesky', enabled: false })
    up.clear()
    const off = await c.call('inbox.reply', { key: ann.key, text: 'hi' })
    expect(off.error.message).toContain('Bluesky is turned off')
    expect(up.seen).toHaveLength(0)
    await c.ok('channels.setEnabled', { id: 'bluesky', enabled: true })

    up.clear()
    for (const t of threads) await c.ok('inbox.reply', { key: t.key, text: 'Thank you!' })
    const bsky = up.find((x) => x.path.endsWith('createRecord'))[0].body.record
    expect(bsky.reply.parent.uri).toBe('at://did:plc:ann/app.bsky.feed.post/r1')
    expect(bsky.reply.root.uri).toBe(remote('bluesky'))
    expect(up.find((x) => x.path === '/2/tweets' && x.method === 'POST')[0].body).toEqual({
      text: 'Thank you!',
      reply: { in_reply_to_tweet_id: '900' },
    })
    expect(up.find((x) => x.path.endsWith('555_1_c1/comments'))).toHaveLength(1)

    const t = await c.ok('inbox.thread', { key: ann.key })
    expect(t.messages.map((m: any) => [m.mine, m.text])).toEqual([
      [false, 'Congrats!'],
      [true, 'Thank you!'],
    ])
    expect((await c.ok('inbox.threads', {})).counts.unread).toBe(0)
    expect((await c.ok('state')).unread).toBe(0)

    await c.ok('inbox.setDone', { key: ann.key, done: true })
    const after = await c.ok('inbox.threads', { filter: 'done' })
    expect(after.threads.map((x: any) => x.key)).toEqual([ann.key])
    expect((await c.ok('audit.list', { action: 'inbox.*' })).map((e: any) => e.summary)).toContain(
      'Replied to Ann on Bluesky: “Thank you!”',
    )
  })

  test('a busy day: every reply is pulled, past the first page and on older posts', async () => {
    const at = (i: number) => new Date(Date.now() - i * 1000).toISOString()
    up.state.xMentions = Array.from({ length: 120 }, (_, i) => ({
      id: `m${i}`,
      text: `x ${i}`,
      author_id: '7',
      conversation_id: remote('x'),
      created_at: at(i),
    }))
    up.state.bskyNotifications = Array.from({ length: 120 }, (_, i) => ({
      uri: `at://did:plc:bob/app.bsky.feed.post/b${i}`,
      cid: `bc${i}`,
      reason: 'reply',
      indexedAt: at(i),
      author: { did: 'did:plc:bob', handle: 'bob.bsky.social', displayName: 'Bob' },
      record: {
        text: `b ${i}`,
        createdAt: at(i),
        reply: {
          root: { uri: remote('bluesky'), cid: 'cid1' },
          parent: { uri: remote('bluesky'), cid: 'cid1' },
        },
      },
    }))
    // A post from three weeks ago that still gets comments, more than one page of them.
    up.state.fbPostTime = new Date(Date.now() - 21 * 86400_000).toISOString()
    up.state.fbComments = Array.from({ length: 80 }, (_, i) => ({
      id: `555_1_k${i}`,
      from: { id: '78', name: 'Gus' },
      message: `f ${i}`,
      created_time: at(80 - i),
    }))

    expect(await c.ok('inbox.sync')).toEqual({ added: 320 })
    expect(await c.ok('inbox.sync')).toEqual({ added: 0 })
    const gus = (await c.ok('inbox.threads', {})).threads.find((t: any) => t.author === 'Gus')
    expect(gus.snippet).toBe('f 79') // the newest comment made it in
  })
})

describe('reply checks', () => {
  test('each channel has its own reply check interval; X defaults to 30 minutes and can be off', async () => {
    const every = async () =>
      Object.fromEntries(
        (await c.ok<any[]>('channels.list'))
          .filter((x) => x.inbox)
          .map((x) => [x.id, x.inbox.every]),
      )
    expect(await every()).toEqual({ x: 30, facebook: 5, bluesky: 5 })
    expect((await c.ok<any[]>('channels.list')).find((x) => x.id === 'x').inbox.note).toContain(
      'X API credits',
    )
    expect((await c.call('channels.setInboxEvery', { id: 'x', minutes: 2 })).status).toBe(400) // 5 minutes at least
    const r = await signIn(s, 'draft', 'Helper')
    expect((await r.call('channels.setInboxEvery', { id: 'x', minutes: 0 })).status).toBe(403)

    await c.ok('channels.setInboxEvery', { id: 'x', minutes: 0 })
    up.clear()
    await c.ok('inbox.sync')
    expect(up.find((x) => x.path.startsWith('/2/users/42/mentions'))).toHaveLength(0)
    expect(up.find((x) => x.path.endsWith('listNotifications')).length).toBeGreaterThan(0)
    expect((await c.ok('audit.list', { action: 'channel.inbox' }))[0].summary).toBe(
      'Turned off reply checks for X',
    )

    await c.ok('channels.setInboxEvery', { id: 'x', minutes: 60 })
    expect((await every()).x).toBe(60)
    expect((await c.ok('audit.list', { action: 'channel.inbox' }))[0].summary).toBe(
      'Set X to check for replies every 1 h',
    )
    await c.ok('inbox.sync') // "Check now" still asks X when it is on
    expect(up.find((x) => x.path.startsWith('/2/users/42/mentions')).length).toBeGreaterThan(0)
  })
})

describe('analytics', () => {
  test('syncs metrics and reports totals per channel', async () => {
    await c.ok('analytics.sync')
    const r = await c.ok('analytics.report', { days: 7 })
    expect(r.kpis.current.posts).toBe(1)
    expect(r.kpis.current.impressions).toBe(800) // X 500 + Facebook 300; Bluesky has none
    expect(r.hasImpressions).toBe(true)
    const by = Object.fromEntries(r.byChannel.map((x: any) => [x.id, x]))
    expect(by.x.impressions).toBe(500)
    expect(by.bluesky.engagements).toBeGreaterThan(0)
    expect(r.top[0].text).toBe('Launch day')
    expect(r.heat.cells.flat().reduce((a: number, b: number) => a + b, 0)).toBeGreaterThanOrEqual(0)
    const only = await c.ok('analytics.report', { days: 30, channel: 'x' })
    expect(only.kpis.current.impressions).toBe(500)
  })
})

describe('MCP', () => {
  test('adding media by link only downloads from public addresses', async () => {
    const agent = mcpClient(
      s.base,
      (await c.ok('tokens.create', { name: 'Linker', scope: 'draft' })).token,
    )
    const add = async (url: string) =>
      (
        await agent('tools/call', {
          name: 'upload_media',
          arguments: { name: 'dot.png', mime: 'image/png', url },
        })
      ).body.result
    up.clear()
    expect((await add('https://files.example/moved')).isError).toBeFalsy() // a public redirect is fine
    for (const url of [
      `http://127.0.0.1:${new URL(s.base).port}/manifest.webmanifest`,
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/',
      'http://10.0.0.7/',
      'http://[::ffff:127.0.0.1]/',
      'https://files.example/to-metadata',
      'file:///etc/passwd',
    ]) {
      const r = await add(url)
      expect([url, r.isError]).toEqual([url, true])
    }
    // The type comes from the bytes, not from what the caller says.
    const html = await agent('tools/call', {
      name: 'upload_media',
      arguments: {
        name: 'x.png',
        mime: 'image/png',
        data_base64: Buffer.from('<script>alert(1)</script>').toString('base64'),
      },
    })
    expect(html.body.result.isError).toBe(true)
    const gif = await agent('tools/call', {
      name: 'upload_media',
      arguments: {
        name: 'dot.mp4',
        mime: 'video/mp4',
        data_base64: Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;').toString('base64'),
      },
    })
    expect(
      (await c.ok('media.list')).items.find(
        (m: any) => m.id === gif.body.result.structuredContent.id,
      ).mime,
    ).toBe('image/gif')
    // Nothing private was ever asked for.
    expect(up.find((x) => x.host !== 'files.example').map((x) => x.host)).toEqual([])
    // Each request went to the address that was checked, not a fresh lookup of the name.
    expect(new Set(up.find((x) => x.host === 'files.example').map((x) => x.addr))).toEqual(
      new Set(['203.0.113.10']),
    )
  })

  test("tools follow the token's scope, switches, and the on/off setting", async () => {
    const tok = async (scope: string, name: string) =>
      (await c.ok('tokens.create', { name, scope })).token as string
    const readT = mcpClient(s.base, await tok('read', 'Reader'))
    const draftT = mcpClient(s.base, await tok('draft', 'Claude Desktop'))
    const fullT = mcpClient(s.base, await tok('full', 'Agent'))

    const init = await draftT('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    })
    expect(init.body.result.serverInfo.name).toBe('wingpost')

    const names = async (m: typeof readT) =>
      (await m('tools/list')).body.result.tools.map((t: any) => t.name)
    expect(await names(readT)).toEqual([
      'list_channels',
      'list_posts',
      'read_inbox',
      'list_media',
      'get_analytics',
    ])
    expect(await names(draftT)).toContain('create_draft')
    expect(await names(draftT)).not.toContain('publish_now')
    expect(await names(fullT)).toHaveLength(12)
    // Settings › MCP shows when each token was last used.
    const used = (await c.ok<any[]>('tokens.list')).find((t) => t.name === 'Reader')
    expect(used.lastUsedAt).toBeInstanceOf(Date)

    const call = (m: typeof readT, name: string, args: unknown) =>
      m('tools/call', { name, arguments: args })
    const d = await call(draftT, 'create_draft', { channels: ['bluesky'], text: 'From an agent' })
    expect(d.body.result.isError).toBeFalsy()
    const drafts = await c.ok('posts.list', { status: ['draft'] })
    expect(drafts.map((p: any) => p.text)).toContain('From an agent')

    const denied = await call(readT, 'publish_now', { channels: ['x'], text: 'nope' })
    expect(denied.body.result.isError).toBe(true)
    expect(denied.body.result.content[0].text).toContain('needs Write access')

    await c.ok('mcp.setTool', { id: 'create_draft', on: false })
    expect(await names(draftT)).not.toContain('create_draft')
    expect(
      (await call(draftT, 'create_draft', { channels: ['x'], text: 'x' })).body.result.isError,
    ).toBe(true)
    await c.ok('mcp.setTool', { id: 'create_draft', on: true })

    const st = await c.ok('mcp.state')
    expect(st.url).toBe(s.base + 'mcp')
    expect(st.activity.some((a: any) => a.tool === 'create_draft' && a.ok)).toBe(true)
    expect(st.activity.some((a: any) => a.tool === 'publish_now' && !a.ok)).toBe(true)

    const log = await c.ok('audit.list', { q: 'From an agent' })
    expect(log[0].actor).toBe('Token “Claude Desktop” (Draft)')

    // Session cookies are not MCP credentials.
    const viaCookie = await c.fetch('mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    expect(viaCookie.status).toBe(401)

    await c.ok('mcp.setEnabled', { enabled: false })
    expect((await readT('ping')).status).toBe(503)
    await c.ok('mcp.setEnabled', { enabled: true })
    expect((await readT('ping')).status).toBe(200)
  })

  test('agents can schedule, edit and delete posts and answer comments', async () => {
    const tok = async (scope: string, name: string) =>
      mcpClient(s.base, (await c.ok('tokens.create', { name, scope })).token)
    const drafter = await tok('draft', 'Drafter')
    const writer = await tok('write', 'Writer')
    const call = async (m: typeof writer, name: string, args: unknown) =>
      (await m('tools/call', { name, arguments: args })).body.result
    const at = new Date(Date.now() + 3 * 86_400_000)
    at.setUTCSeconds(0, 0)

    const sch = await call(writer, 'schedule_post', {
      channels: ['bluesky'],
      text: 'Agent scheduled',
      at: at.toISOString(),
    })
    expect(sch.structuredContent).toMatchObject({
      status: 'scheduled',
      scheduled_at: at.toISOString(),
    })
    const id = sch.structuredContent.id
    const queued = await call(writer, 'schedule_post', { channels: ['bluesky'], text: 'Queued' })
    expect(queued.structuredContent.status).toBe('scheduled')

    // Draft tokens edit drafts only; Write tokens also edit scheduled posts and keep their time.
    const denied = await call(drafter, 'update_post', { id, text: 'nope' })
    expect(denied.content[0].text).toBe('Editing a scheduled post needs Write access.')
    const edited = await call(writer, 'update_post', { id, text: 'Agent edited' })
    expect(edited.structuredContent).toMatchObject({
      text: 'Agent edited',
      status: 'scheduled',
      scheduled_at: at.toISOString(),
    })
    const d = await call(drafter, 'create_draft', { channels: ['x'], text: 'Draft one' })
    const d2 = await call(drafter, 'update_post', { id: d.structuredContent.id, text: 'Draft two' })
    expect(d2.structuredContent).toMatchObject({ text: 'Draft two', status: 'draft' })

    // Published posts stay; others are deleted.
    const kept = await call(writer, 'delete_post', { id: post.id })
    expect(kept.content[0].text).toBe('Published posts cannot be deleted from here.')
    expect((await call(writer, 'delete_post', { id })).isError).toBeFalsy()
    expect((await c.call('posts.get', { id })).status).toBe(404)

    up.state.fbComments = [
      {
        id: '555_1_c9',
        from: { id: '78', name: 'Gus' },
        message: 'Any docs?',
        created_time: new Date().toISOString(),
      },
    ]
    await c.ok('inbox.sync')
    const gus = (await c.ok('inbox.threads', {})).threads.find((t: any) => t.author === 'Gus')
    up.clear()
    const r = await call(writer, 'reply_to_comment', { thread_key: gus.key, text: 'Soon!' })
    expect(r.isError).toBeFalsy()
    expect(up.find((x) => x.path.endsWith('555_1_c9/comments'))).toHaveLength(1)
    expect((await c.ok('audit.list', { q: 'Soon!' }))[0].actor).toBe('Token “Writer” (Write)')
  })
})

describe('web push', () => {
  test('sends an encrypted notification a browser can decrypt, and drops dead subscriptions', async () => {
    const ua = createECDH('prime256v1')
    const uaPub = ua.generateKeys()
    const auth = randomBytes(16)
    const { key } = await c.ok('push.publicKey')
    expect(Buffer.from(key, 'base64url')).toHaveLength(65)

    await c.ok('push.subscribe', {
      endpoint: 'https://push.example/live',
      keys: { p256dh: uaPub.toString('base64url'), auth: auth.toString('base64url') },
    })
    await c.ok('push.subscribe', {
      endpoint: 'https://push.example/dead',
      keys: { p256dh: uaPub.toString('base64url'), auth: auth.toString('base64url') },
    })
    expect(
      (
        await c.call('push.subscribe', {
          endpoint: 'http://push.example/insecure',
          keys: { p256dh: 'a', auth: 'b' },
        })
      ).status,
    ).not.toBe(200)

    up.fail['push.example/dead'] = { status: 410, body: {}, times: 5 }
    up.clear()
    await c.ok('push.test')
    const sent = up.find((x) => x.host.includes('push.example') && x.path === '/live')[0]
    expect(sent.headers['content-encoding']).toBe('aes128gcm')
    expect(sent.headers.authorization).toStartWith('vapid t=')
    const jwt = JSON.parse(
      Buffer.from(sent.headers.authorization.split('t=')[1].split('.')[1], 'base64url').toString(),
    )
    expect(jwt.aud).toBe('https://push.example')

    // RFC 8291 decryption, as the browser does it.
    const body = Buffer.from(sent.body as Uint8Array)
    const salt = body.subarray(0, 16)
    const idlen = body[20]
    const asPub = body.subarray(21, 21 + idlen)
    const ct = body.subarray(21 + idlen)
    const shared = ua.computeSecret(asPub)
    const ikm = Buffer.from(
      hkdfSync(
        'sha256',
        shared,
        auth,
        Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]),
        32,
      ),
    )
    const cek = Buffer.from(
      hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16),
    )
    const nonce = Buffer.from(
      hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12),
    )
    const dec = createDecipheriv('aes-128-gcm', cek, nonce)
    dec.setAuthTag(ct.subarray(ct.length - 16))
    const plain = Buffer.concat([dec.update(ct.subarray(0, ct.length - 16)), dec.final()])
    const msg = JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString())
    expect(msg).toMatchObject({ title: 'Wingpost', body: 'Notifications are on.' })

    up.clear()
    await c.ok('push.test')
    expect(up.find((x) => x.path === '/dead')).toHaveLength(0)
    expect(up.find((x) => x.path === '/live')).toHaveLength(1)
  })

  test('sends only to public addresses, and stops when a session signs out', async () => {
    const keys = {
      p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
      auth: 'YQ',
    }
    const phone = await signIn(s, 'read', 'Phone')
    await phone.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys })
    await phone.ok('push.subscribe', { endpoint: 'https://10.0.0.5/inside', keys })
    up.clear()
    await c.ok('push.test')
    expect(up.find((x) => x.path === '/phone')).toHaveLength(1)
    expect(up.find((x) => x.path === '/inside' || x.addr === '10.0.0.5')).toHaveLength(0)

    const id = (await c.ok<any[]>('access.sessions')).find((x) => x.name === 'Phone').id
    await c.ok('access.revoke', { id })
    up.clear()
    await c.ok('push.test')
    expect(up.find((x) => x.path === '/phone')).toHaveLength(0)
    expect(up.find((x) => x.path === '/live')).toHaveLength(1)
  })
})

describe('activity log', () => {
  test('says who did what in plain words, newest first, and is filterable', async () => {
    const all = await c.ok('audit.list', { limit: 200 })
    expect(all.length).toBeGreaterThan(5)
    expect(all[0].id).toBeGreaterThan(all[all.length - 1].id)
    const summaries = all.map((e: any) => `${e.actor}: ${e.summary}`)
    expect(summaries).toContain('Laptop (Full): Signed in with Full access')
    expect(
      summaries.some(
        (x: string) => x.startsWith('Laptop (Full): Published now') || x.includes('Launch day'),
      ),
    ).toBe(true)
    expect(all.some((e: any) => e.action === 'post.published' && e.actor === 'System')).toBe(true)
    expect(all.some((e: any) => e.action === 'channel.keys')).toBe(true)

    const mine = await c.ok('audit.list', {
      actorId: all.find((e: any) => e.actor.startsWith('Laptop')).actorId,
      limit: 200,
    })
    expect(mine.every((e: any) => e.actor.startsWith('Laptop'))).toBe(true)
    const page2 = await c.ok('audit.list', { before: all[2].id, limit: 2 })
    expect(page2.map((e: any) => e.id)).toEqual([all[3].id, all[4].id])

    // Readable by every scope, so anyone on the team can look things up.
    const r = await signIn(s, 'read', 'Viewer')
    expect((await r.call('audit.list', {})).status).toBe(200)
    expect((await client(s.base).call('audit.list', {})).status).toBe(401)
  })
})

describe('media library', () => {
  test('files are served as their checked type in a sandbox; missing ones are 404', async () => {
    const m = await uploadPng(c, 'photo.png')
    expect(m.path).toEndWith('.png')
    const got = await c.fetch(m.path)
    expect(got.status).toBe(200)
    expect(got.headers.get('content-type')).toBe('image/png')
    expect(got.headers.get('content-security-policy')).toContain('sandbox')
    expect(got.headers.get('x-content-type-options')).toBe('nosniff')
    // Bun reads a part's type from its file name, so an HTML name never passes as an image.
    const b = '----wpboundary'
    const body = `--${b}\r\nContent-Disposition: form-data; name="file"; filename="evil.html"\r\nContent-Type: image/png\r\n\r\n<script></script>\r\n--${b}--\r\n`
    expect(
      (
        await c.fetch('api/media', {
          method: 'POST',
          body,
          headers: { 'content-type': `multipart/form-data; boundary=${b}` },
        })
      ).status,
    ).toBe(400)
    // Missing files and paths outside the media folder are 404, never a server error.
    expect((await c.fetch('media/2020-01/nothing.png')).status).toBe(404)
    expect((await c.fetch('media/..%2Fsecret.key')).status).toBe(404)
    expect((await client(s.base).fetch(m.path)).status).toBe(401)
  })

  test('alt text can be edited; deleting a file removes it from disk and the list', async () => {
    const m = await uploadPng(c, 'alt.png')
    expect(await c.ok('media.setAlt', { id: m.id, alt: 'A red dot' })).toMatchObject({
      alt: 'A red dot',
    })
    const reader = await signIn(s, 'read')
    expect((await reader.call('media.setAlt', { id: m.id, alt: 'x' })).status).toBe(403)
    const drafter = await signIn(s, 'draft')
    expect((await drafter.call('media.remove', { id: m.id })).status).toBe(403)

    await c.ok('media.remove', { id: m.id })
    expect((await c.fetch(m.path)).status).toBe(404)
    expect((await c.ok('media.list')).items.map((x: any) => x.id)).not.toContain(m.id)
    expect((await c.call('media.setAlt', { id: m.id, alt: 'x' })).status).toBe(404)
    expect((await c.ok<any[]>('audit.list', { q: 'alt.png' }))[0].summary).toBe(
      'Deleted the file alt.png',
    )
  })
})

describe('API budget', () => {
  test('when X says the credits are used up, background syncs leave X alone for a while', async () => {
    up.clear()
    up.fail['api.x.com/2/users/42/mentions'] = {
      status: 402,
      body: { title: 'CreditsDepleted', detail: 'Your account has no credits' },
      times: 1,
    }
    await c.ok('inbox.sync')
    await c.ok('inbox.sync')
    await c.ok('analytics.sync')
    expect(up.find((x) => x.path.startsWith('/2/users/42/mentions'))).toHaveLength(1)
    expect(up.find((x) => x.path === '/2/tweets' && x.method === 'GET')).toHaveLength(0)
    // Other channels carry on.
    expect(up.find((x) => x.path.endsWith('listNotifications')).length).toBeGreaterThanOrEqual(2)
  })
})

describe('expired logins', () => {
  test('a login that stops working in the background marks the channel to reconnect, and syncs leave it alone', async () => {
    up.clear()
    const expired = {
      status: 400,
      body: {
        error: { message: 'Error validating access token', type: 'OAuthException', code: 190 },
      },
      times: 1,
    }
    up.fail['graph.facebook.com/v21.0/555/feed'] = { ...expired, method: 'GET' }
    await c.ok('inbox.sync')
    const fb = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook')
    expect(fb).toMatchObject({
      status: 'expired',
      lastError: 'The Facebook token expired. Reconnect Facebook.',
    })
    // One notification (the browser subscribed in the web push test), sent once.
    await until(
      async () =>
        up.find((x) => x.host.includes('push.example') && x.path === '/live').length === 1,
    )
    up.clear()
    await c.ok('inbox.sync')
    await c.ok('analytics.sync')
    expect(up.find((x) => x.host.includes('facebook'))).toHaveLength(0)
    expect(up.find((x) => x.host.includes('push.example'))).toHaveLength(0)
    // Other channels carry on.
    expect(up.find((x) => x.path.endsWith('listNotifications')).length).toBeGreaterThanOrEqual(1)
  })
})

describe('Facebook rate limits', () => {
  test('a Graph API rate limit makes background syncs leave Facebook alone; a deleted post only skips itself', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    const c2 = await signIn(s2)
    await connectAll(c2)
    const ids: string[] = []
    for (const text of ['One', 'Two']) {
      const p = await c2.ok('posts.save', { channels: ['facebook'], text, action: 'now' })
      const done = await until(async () => {
        const x = await c2.ok('posts.get', { id: p.id })
        return x.status === 'published' && x
      })
      ids.push(done.targets[0].remoteId)
    }
    const metricCalls = () =>
      up2.find((x) => x.host.includes('facebook') && ids.some((id) => x.path.endsWith(`/${id}`)))
    // One post was deleted on Facebook: the other still gets its numbers.
    up2.fail[`graph.facebook.com/v21.0/${ids[0]}`] = {
      status: 400,
      body: {
        error: { message: 'Unsupported get request', type: 'GraphMethodException', code: 100 },
      },
      method: 'GET',
    }
    up2.clear()
    await c2.ok('analytics.sync')
    expect(metricCalls()).toHaveLength(2)
    // A rate limit stops the sync at once, and the next syncs skip Facebook.
    up2.fail[`graph.facebook.com/v21.0/${ids[0]}`] = {
      status: 400,
      body: {
        error: { message: 'Application request limit reached', type: 'OAuthException', code: 4 },
      },
      method: 'GET',
    }
    up2.clear()
    await c2.ok('analytics.sync')
    expect(metricCalls()).toHaveLength(1)
    up2.clear()
    await c2.ok('analytics.sync')
    await c2.ok('inbox.sync')
    expect(up2.find((x) => x.host.includes('facebook'))).toHaveLength(0)
    expect((await c2.ok<any[]>('channels.list')).find((x) => x.id === 'facebook').status).not.toBe(
      'expired',
    )
    await s2.stop()
    void up2.stop()
  }, 30_000)
})
