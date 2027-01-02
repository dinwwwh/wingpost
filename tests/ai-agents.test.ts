import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

import {
  client,
  connectAll,
  connectDiscord,
  connectInstagramFb,
  connectTelegram,
  mcpClient,
  mp4,
  phoneKeys,
  photo,
  PNG,
  sendStill,
  type Server,
  serverDb,
  signIn,
  startServer,
  until,
  uploadMp4,
  uploadPng,
  waitForPost,
  X_KEYS,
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
  post = await waitForPost(c, p.id, 'published')
})
afterAll(async () => {
  await s.stop()
  void up.stop()
})

/** An agent with its own token of this access. */
const agent = async (scope: string, name: string) =>
  mcpClient(s.base, (await c.ok('tokens.create', { name, scope })).token)
type Agent = Awaited<ReturnType<typeof agent>>
const call = async (m: Agent, name: string, args: unknown) =>
  (await m('tools/call', { name, arguments: args })).body.result

describe('AI agents over MCP', () => {
  test('an agent looks at a photo and writes its alt text, and drafts with it follow', async () => {
    const reader = await agent('read', 'Eyes')
    const drafter = await agent('draft', 'Describer')
    const pic = await uploadPng(c, 'beach.png', '')
    const draft = await c.ok('posts.save', {
      channels: ['x'],
      text: 'Holiday',
      media: [{ id: pic.id }],
      action: 'draft',
    })
    const seen = await call(reader, 'view_media', { media_id: pic.id })
    expect(seen.structuredContent).toEqual({ id: pic.id, name: 'beach.png', alt: '' })
    const [, image] = seen.content
    expect(image).toMatchObject({ type: 'image', mimeType: 'image/webp' })
    const size = await new Bun.Image(Buffer.from(image.data, 'base64')).metadata()
    expect(size.width).toBeGreaterThan(0)
    const describe = (m: Agent, media_id: string, alt: string) =>
      call(m, 'set_alt_text', { media_id, alt })
    expect((await describe(reader, pic.id, 'No')).content[0].text).toContain('needs Draft access')
    const set = await describe(drafter, pic.id, ' A beach at noon ')
    expect(set.structuredContent).toEqual({ id: pic.id, name: 'beach.png', alt: 'A beach at noon' })
    expect((await c.ok('posts.get', { id: draft.id })).media[0].alt).toBe('A beach at noon')
    expect((await c.ok('audit.list', { action: 'media.alt' }))[0]).toMatchObject({
      actor: 'Token “Describer” (Draft)',
      summary: 'Changed the alt text of beach.png',
    })
    // A video from the browser comes with a still; without one, or a file that is gone: said plainly.
    const video = await uploadMp4(c)
    expect((await call(reader, 'view_media', { media_id: video.id })).content[0].text).toBe(
      'This video has no still to look at: only one uploaded in the browser does.',
    )
    expect((await sendStill(c, video.id, photo(640, 360))).status).toBe(200)
    const [, frame] = (await call(reader, 'view_media', { media_id: video.id })).content
    expect(await new Bun.Image(Buffer.from(frame.data, 'base64')).metadata()).toMatchObject({
      width: 640,
      height: 360,
    })
    expect((await call(reader, 'view_media', { media_id: 'gone' })).content[0].text).toBe(
      'File not found',
    )
  })

  test('an agent can add media by link, from public addresses only', async () => {
    const linker = await agent('draft', 'Linker')
    const add = (url: string) => call(linker, 'upload_media', { name: 'dot.png', url })
    up.clear()
    expect((await add('https://files.example/moved')).isError).toBeFalsy() // a public redirect is fine
    // Private, link-local (cloud metadata), carrier, test and multicast ranges: their first and last.
    const inside = `
      0.0.0.1 10.0.0.7 100.64.0.1 100.127.0.1 127.0.0.1 169.254.169.254 172.16.0.1 172.31.0.1
      192.0.0.192 192.168.1.1 198.18.0.1 198.19.0.1 224.0.0.1 255.255.255.255 [::] [::1]
      [::ffff:127.0.0.1] [fc00::1] [fd12::1] [fe80::1] [fec0::1] [ff02::1] [64:ff9b::10.0.0.7]
      [64:ff9b:1::a9fe:a9fe] [::7f00:1] [2002:7f00:1::] [2002:a00:7::1] [2001:0:4136::1] [2001::1]`
    for (const host of inside.trim().split(/\s+/)) {
      const r = await add(`http://${host}/pic.png`)
      expect([host, r.isError, r.content[0].text]).toEqual([
        host,
        true,
        expect.stringContaining('is a private address'),
      ])
    }
    expect(up.find((x) => x.path === '/pic.png')).toEqual([])
    // The addresses right beside them are asked.
    const beside = `
      1.0.0.1 9.0.0.1 11.0.0.1 100.63.0.1 100.128.0.1 126.0.0.1 128.0.0.1 169.253.0.1 172.15.0.1
      172.32.0.1 192.0.1.1 192.167.0.1 192.169.0.1 198.17.0.1 198.20.0.1 223.0.0.1 8.254.0.1
      8.168.0.1 8.64.0.1 8.18.0.1 8.0.0.1 [2001:db8::1] [2606:4700::1111] [3fff::1]
      [64:ff9b::8.8.8.8]`
    for (const host of beside.trim().split(/\s+/)) {
      up.clear()
      await add(`http://${host}/pic.png`)
      // Once more for the picture of a page, which is what this gets.
      expect([host, up.find((x) => x.path === '/pic.png').length]).toEqual([host, 2])
    }
    up.clear()
    for (const url of [
      `http://127.0.0.1:${new URL(s.base).port}/manifest.webmanifest`,
      'https://files.example/to-metadata',
      'file:///etc/passwd',
    ]) {
      const r = await add(url)
      expect([url, r.isError]).toEqual([url, true])
    }
    // The type comes from the bytes, not from the file name.
    const b64 = (s: string) => Buffer.from(s).toString('base64')
    const html = await call(linker, 'upload_media', {
      name: 'x.png',
      data_base64: b64('<script>alert(1)</script>'),
    })
    expect(html.isError).toBe(true)
    const gif = await call(linker, 'upload_media', {
      name: 'dot.mp4',
      data_base64: b64('GIF89a\x01\x00\x01\x00\x00\x00\x00;'),
    })
    const gifId = gif.structuredContent.id
    expect((await c.ok('media.list')).items.find((m: any) => m.id === gifId).mime).toBe('image/gif')
    // Agents see which files no post uses yet.
    const files = await call(linker, 'list_media', {})
    expect(files.structuredContent.items.find((m: any) => m.id === gifId).used).toBe(0)
    // Newest first, as many as asked for.
    const newest = await call(linker, 'list_media', { limit: 1 })
    expect(newest.structuredContent.items.map((m: any) => m.id)).toEqual([gifId])
    expect(newest.structuredContent.next).toBeString() // told there are more past these
    // Older files are reached from where the last answer ended, or found by the words in their name. A
    // file added meanwhile shifts nothing: none is listed twice.
    const all = files.structuredContent.items.map((m: any) => m.id)
    await call(linker, 'upload_media', {
      name: 'new.gif',
      data_base64: b64('GIF89a\x01\x00\x01\x00\x00\x00\x00;'),
    })
    const next = await call(linker, 'list_media', {
      limit: 1,
      after: newest.structuredContent.next,
    })
    expect(next.structuredContent.items.map((m: any) => m.id)).toEqual([all[1]])
    const named = await call(linker, 'list_media', { q: 'DOT.MP4' })
    expect(named.structuredContent.items.map((m: any) => m.id)).toEqual([gifId])
    // A file sent inline is held in memory whole: a big one is refused before it is read, and
    // goes by link instead.
    const token = (await c.ok('tokens.create', { name: 'Big', scope: 'draft' })).token
    const res = await fetch(new URL('mcp', s.base), {
      method: 'POST',
      headers: { 'authorization': `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'upload_media',
          arguments: { name: 'big.png', data_base64: 'A'.repeat(21 << 20) },
        },
      }),
    })
    expect(res.status).toBe(413)
    expect((await res.json()).error.message).toBe(
      'Too large: at most 20 MB. Send big files by url.',
    )
    // So is a batch of more messages than an agent needs at once.
    const many = await fetch(new URL('mcp', s.base), {
      method: 'POST',
      headers: { 'authorization': `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(
        Array.from({ length: 21 }, (_, id) => ({ jsonrpc: '2.0', id, method: 'ping' })),
      ),
    })
    expect(many.status).toBe(400)
    expect((await many.json()).error.message).toBe('Too many messages: send at most 20 at once.')
    // A message that is not one is told so, not met with silence.
    const raw = async (body: unknown) => {
      const r = await fetch(new URL('mcp', s.base), {
        method: 'POST',
        headers: { 'authorization': `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const j = await r.json()
      return Array.isArray(j) ? j.map((x) => x.error.code) : j.error.code
    }
    for (const body of [[], 5, [5], { jsonrpc: '2.0', id: 1 }])
      expect(await raw(body)).toEqual(Array.isArray(body) && body.length ? [-32600] : -32600)
    // Nothing private was ever asked for.
    expect(up.find((x) => x.host !== 'files.example').map((x) => x.host)).toEqual([])
    // Each request went to the address that was checked, not a fresh lookup of the name.
    expect(new Set(up.find((x) => x.host === 'files.example').map((x) => x.addr))).toEqual(
      new Set(['203.0.113.10']),
    )
  })

  test('an agent reads only about what your channels can do and your posts use', async () => {
    const s = await startServer({ upstream: up.url })
    const c = await signIn(s, 'full', 'Laptop')
    const m = mcpClient(s.base, (await c.ok('tokens.create', { name: 'A', scope: 'write' })).token)
    const offered = async () => {
      const { tools } = (await m('tools/list')).body.result
      const draft = tools.find((t: any) => t.name === 'create_draft').inputSchema.properties
      return [
        'poll' in draft,
        'instagram_music' in draft,
        tools.some((t: any) => t.name === 'find_music'),
      ]
    }
    expect(await offered()).toEqual([false, false, false])
    await connectDiscord(c)
    expect(await offered()).toEqual([true, false, false])
    const made = await call(m, 'create_draft', {
      channels: ['discord'],
      text: 'Tea or coffee?',
      poll: { options: ['Tea', 'Coffee'], days: 1 },
      // Known, though not offered: an agent may still have the list from before.
      instagram_tags: [],
    })
    expect(Object.keys(made.structuredContent).toSorted()).toEqual([
      'channels',
      'id',
      'poll',
      'review_url',
      'status',
      'text',
      'updated_at',
    ])
    await connectInstagramFb(c)
    expect(await offered()).toEqual([true, true, true])
    await s.stop()
  })

  test('an agent gets only the tools its access and your switches allow', async () => {
    const readT = await agent('read', 'Reader')
    const draftT = await agent('draft', 'Claude Desktop')
    const fullT = await agent('full', 'Agent')

    const init = await draftT('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    })
    const { name, title, icons } = init.body.result.serverInfo
    expect({ name, title }).toEqual({ name: 'wingpost', title: 'Wingpost' })
    expect((await fetch(icons[0].src)).headers.get('content-type')).toBe('image/png')
    expect(init.body.result.protocolVersion).toBe('2025-06-18')
    // An older client gets its own version; one this server doesn't know gets the newest.
    const older = await draftT('initialize', { protocolVersion: '2024-11-05', capabilities: {} })
    expect(older.body.result.protocolVersion).toBe('2024-11-05')
    const unknown = await draftT('initialize', { protocolVersion: '2099-01-01', capabilities: {} })
    expect(unknown.body.result.protocolVersion).toBe('2025-11-25')

    const names = async (m: Agent) =>
      (await m('tools/list')).body.result.tools.map((t: any) => t.name)
    expect(await names(readT)).toEqual([
      'list_channels',
      'how_to_connect',
      'list_groups',
      'list_saved_texts',
      'list_posts',
      'read_inbox',
      'show_posts',
      'list_media',
      'view_media',
      'get_analytics',
      'get_poll_votes',
    ])
    expect(await names(draftT)).toContain('create_draft')
    expect(await names(draftT)).not.toContain('publish_now')
    // All but find_music and mark_posted: no channel here takes a song or is a reminder.
    expect(await names(fullT)).toHaveLength(30)
    // Every id an agent passes says which tool it comes from.
    const tools = (await fullT('tools/list')).body.result.tools
    for (const tool of tools)
      for (const [key, prop] of Object.entries<any>(tool.inputSchema.properties ?? {}))
        if (/^(id|thread_key|group|media_id|media_ids)$/.test(key))
          expect(`${tool.name}.${key}: ${prop.description}`).toMatch(/from (list|read|upload)_/)
    // What a post can have is explained once, in the first tool that takes one: each word costs.
    const told = (name: string, key: string) =>
      tools.find((t: any) => t.name === name).inputSchema.properties[key].description
    expect(told('create_draft', 'who_can_reply')).toContain('Who can reply')
    for (const name of ['update_post', 'schedule_post', 'publish_now']) {
      expect(told(name, 'who_can_reply')).toBeUndefined()
      expect(tools.find((t: any) => t.name === name).description).toContain(
        'create_draft explains the fields of a post.',
      )
    }
    expect(told('schedule_post', 'at')).toContain('Omit to use the time a draft has')
    // Clients that ask before a call can tell which tools only read, and which post or delete.
    const hints = Object.fromEntries(tools.map((t: any) => [t.name, t.annotations]))
    const tool = (name: string) => tools.find((t: any) => t.name === name)
    expect(tool('publish_now').title).toBe('Publish now')
    expect(hints.list_posts).toEqual({ readOnlyHint: true, openWorldHint: false })
    expect(hints.create_draft).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    })
    const saying = (hint: string) =>
      Object.keys(hints)
        .filter((name) => hints[name][hint])
        .toSorted()
    expect(saying('destructiveHint')).toEqual([
      'change_posts',
      'delete_post',
      'edit_published_post',
      'set_alt_text',
      'update_post',
    ])
    expect(saying('idempotentHint')).toEqual([
      'auto_answer_comments',
      'delete_post',
      'draft_a_plan',
      'draft_reply',
      'edit_published_post',
      'hide_comment',
      'label_media',
      'label_posts',
      'mark_done',
      'set_alt_text',
      'share_preview',
      'update_post',
    ])
    expect(saying('openWorldHint')).toEqual([
      'auto_answer_comments',
      'change_posts',
      'comment_on_post',
      'delete_post',
      'draft_a_plan',
      'edit_published_post',
      'hide_comment',
      'publish_now',
      'reply_to_comment',
      'schedule_post',
      'upload_media',
    ])
    // Settings › MCP shows when each token was last used.
    const used = (await c.ok<any[]>('tokens.list')).find((t) => t.name === 'Reader')
    expect(used.lastUsedAt).toBeInstanceOf(Date)

    const d = await call(draftT, 'create_draft', { channels: ['bluesky'], text: 'From an agent' })
    expect(d.isError).toBeFalsy()
    const drafts = await c.ok('posts.list', { status: ['draft'] })
    expect(drafts.map((p: any) => p.text)).toContain('From an agent')

    const denied = await call(readT, 'publish_now', { channels: ['x'], text: 'nope' })
    expect(denied.isError).toBe(true)
    expect(denied.content[0].text).toContain('needs Write access')

    await c.ok('mcp.setTool', { id: 'create_draft', on: false })
    expect(await names(draftT)).not.toContain('create_draft')
    // The next one that takes a post explains its fields then.
    const left = (await draftT('tools/list')).body.result.tools
    const update = left.find((t: any) => t.name === 'update_post')
    expect(update.inputSchema.properties.who_can_reply.description).toContain('Who can reply')
    expect(update.description).not.toContain('explains')
    expect((await call(draftT, 'create_draft', { channels: ['x'], text: 'x' })).isError).toBe(true)
    await c.ok('mcp.setTool', { id: 'create_draft', on: true })
    expect(await c.err('mcp.setTool', { id: 'make_coffee', on: true })).toBe(
      '404 No MCP tool called make_coffee.',
    )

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
    expect((await viaCookie.json()).error).toBe(
      'Send an access token as Authorization: Bearer <token>',
    )
    // An app that can sign in by itself is told where to start.
    expect(viaCookie.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${s.base}.well-known/oauth-protected-resource"`,
    )

    await c.ok('mcp.setEnabled', { enabled: false })
    expect((await readT('ping')).status).toBe(503)
    await c.ok('mcp.setEnabled', { enabled: true })
    expect((await readT('ping')).status).toBe(200)
  })

  test('a token turned away is not shown as used, and Activity lists only switches that changed', async () => {
    const c = await signIn(s, 'full', 'Laptop')
    const { token } = await c.ok('tokens.create', { name: 'Idle', scope: 'read' })
    await c.ok('mcp.setEnabled', { enabled: false })
    expect((await mcpClient(s.base, token)('tools/list')).status).toBe(503)
    // The app's own API does not take tokens either.
    expect((await client(s.base, { bearer: token }).call('state')).status).toBe(401)
    await c.ok('mcp.setEnabled', { enabled: true })
    const used = async (name: string) =>
      (await c.ok<any[]>('tokens.list')).find((t) => t.name === name).lastUsedAt
    expect(await used('Idle')).toBeNull()
    // Already on, already allowed (another tab, an agent asking twice): nothing is logged.
    const before = (await c.ok<any[]>('audit.list', {})).length
    await c.ok('mcp.setEnabled', { enabled: true })
    await c.ok('mcp.setTool', { id: 'list_posts', on: true })
    expect((await c.ok<any[]>('audit.list', {})).length).toBe(before)
    // Each one that did change is there, newest first.
    await c.ok('mcp.setTool', { id: 'list_posts', on: false })
    await c.ok('mcp.setTool', { id: 'list_posts', on: true })
    const lines = await c.ok<any[]>('audit.list', { q: 'MCP' })
    expect(lines.slice(0, 4).map((l) => l.summary)).toEqual([
      'Allowed the MCP tool list_posts',
      'Blocked the MCP tool list_posts',
      'Turned on the MCP server',
      'Turned off the MCP server',
    ])
    // Settings › MCP lists the last 20 calls.
    const { token: busy } = await c.ok('tokens.create', { name: 'Busy', scope: 'read' })
    for (let i = 0; i < 21; i++) await call(mcpClient(s.base, busy), 'list_channels', {})
    expect((await c.ok('mcp.state')).activity).toHaveLength(20)
    expect([await used('Busy'), await used('Idle')]).toEqual([expect.any(Date), null])
  })

  test('agents can schedule, edit and delete posts and answer comments', async () => {
    const drafter = await agent('draft', 'Drafter')
    const writer = await agent('write', 'Writer')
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
    // A time that is not a date, or a post larger than the app allows, is refused.
    for (const at of ['soon', '2030-02-30T09:00', '2030-03-01T25:00']) {
      const badTime = await call(writer, 'schedule_post', { channels: ['x'], text: 'hi', at })
      expect(badTime.content[0].text).toContain('Use an ISO 8601 date-time')
    }
    const tooLong = { channels: ['x'], text: 'hi', thread: Array(26).fill('more') }
    expect((await call(drafter, 'create_draft', tooLong)).isError).toBe(true)
    // An agent sees how each channel sends a thread, and how long its comments can be.
    const chans = (await call(drafter, 'list_channels', {})).structuredContent.items
    expect(chans.find((x: any) => x.id === 'facebook')).toMatchObject({
      threads: 'comments',
      comment_limit: 8000,
      // By the names a post takes them.
      options: expect.arrayContaining(['first_comment', 'story', 'made_with_ai']),
    })
    // And that a link costs the person more on X.
    expect(chans.find((x: any) => x.id === 'x').link_cost).toContain('$0.20')

    // Draft tokens edit drafts only; Write tokens also edit scheduled posts and keep their time.
    const denied = await call(drafter, 'update_post', { id, text: 'nope' })
    expect(denied.content[0].text).toBe('Draft access can only change drafts.')
    const edited = await call(writer, 'update_post', { id, text: 'Agent edited' })
    expect(edited.structuredContent).toMatchObject({
      text: 'Agent edited',
      status: 'scheduled',
      scheduled_at: at.toISOString(),
    })
    // A scheduled post changes only through update_post, so switching that tool off keeps it as it is.
    for (const tool of ['schedule_post', 'publish_now']) {
      const again = await call(writer, tool, { id, text: 'Rewritten' })
      expect(again.content[0].text).toBe(
        'This post is scheduled already. Change it with update_post.',
      )
    }
    expect((await c.ok('posts.get', { id })).text).toBe('Agent edited')
    // A day's posts: a date alone as `to` includes that whole day.
    const { timezone } = (await c.ok('state')).general
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(at)
    const thatDay = await call(drafter, 'list_posts', { from: day, to: day })
    expect(thatDay.structuredContent.items.map((x: any) => x.id)).toContain(id)
    // An edit keeps what it does not name, like the text written for one channel and the
    // alt text written in the app.
    const pic = await call(drafter, 'upload_media', {
      name: 'dot.png',
      url: 'https://files.example/moved',
    })
    const d = await call(drafter, 'create_draft', {
      channels: ['x', 'bluesky'],
      text: 'Draft one',
      overrides: { bluesky: 'Draft for Bluesky' },
      media_ids: [pic.structuredContent.id],
    })
    const did = d.structuredContent.id
    await c.ok('posts.save', {
      id: did,
      channels: ['x', 'bluesky'],
      text: 'Draft one',
      overrides: { bluesky: 'Draft for Bluesky' },
      media: [{ id: pic.structuredContent.id, alt: 'A red dot' }],
      action: 'draft',
    })
    const d2 = await call(drafter, 'update_post', { id: did, text: 'Draft two' })
    expect(d2.structuredContent).toMatchObject({ text: 'Draft two', status: 'draft' })
    const after = await c.ok('posts.get', { id: did })
    expect(after.overrides).toEqual({ bluesky: 'Draft for Bluesky' })
    expect(after.media.map((m: any) => m.alt)).toEqual(['A red dot'])
    // Text for one more channel is added to what is there; a typo in a channel id is refused, not
    // quietly posted with the main text.
    await call(drafter, 'update_post', { id: did, overrides: { x: 'Draft for X' } })
    expect((await c.ok('posts.get', { id: did })).overrides).toEqual({
      x: 'Draft for X',
      bluesky: 'Draft for Bluesky',
    })
    const typo = await call(drafter, 'update_post', { id: did, overrides: { bsky: 'Short' } })
    expect(typo.isError).toBe(true)
    expect(typo.content[0].text).toBe(
      'overrides names bsky, which this post does not go to. Its channels: x, bluesky.',
    )
    await call(drafter, 'update_post', { id: did, overrides: { x: null } })
    // A Write token sends that draft as it is: no copy of it is made.
    const sent = await call(writer, 'schedule_post', { id: did, at: at.toISOString() })
    expect(sent.structuredContent).toMatchObject({
      id: did,
      status: 'scheduled',
      text: 'Draft two',
    })
    expect((await c.ok('posts.get', { id: did })).overrides).toEqual({
      bluesky: 'Draft for Bluesky',
    })
    expect((await call(drafter, 'schedule_post', { id: did })).isError).toBe(true)
    await c.ok('posts.remove', { id: did })
    // A failed post is fixed and sent again with its id; an edit alone says how.
    up.fail['api.x.com/2/tweets'] = { status: 400, body: { title: 'Nope' }, times: 1 }
    const flop = (await call(writer, 'publish_now', { channels: ['x'], text: 'Flop' }))
      .structuredContent.id
    await waitForPost(c, flop, 'failed')
    expect((await call(writer, 'update_post', { id: flop, text: 'Fixed' })).content[0].text).toBe(
      'This post failed. Give it a new time with at, or send it with publish_now and its id.',
    )
    await call(writer, 'publish_now', { id: flop, text: 'Fixed' })
    expect((await waitForPost(c, flop, 'published')).text).toBe('Fixed')
    // Once out it says only where to see it, and is not sent twice.
    const out = await call(writer, 'list_posts', { q: 'Fixed' })
    const [seen] = out.structuredContent.items
    expect(seen.links.x).toContain('https://')
    expect(seen).not.toContainAnyKeys(['takedown', 'notes'])
    const twice = await call(writer, 'publish_now', { id: flop })
    expect(twice.content[0].text).toBe('This post is published: it cannot be sent again.')
    // Its text can still change where the platform allows it, and it is told how.
    expect((await call(writer, 'update_post', { id: flop, text: 'x' })).content[0].text).toBe(
      'This post is out already. Change its text with edit_published_post.',
    )

    // Draft tokens delete drafts only, as Draft sessions do; published posts stay.
    expect((await call(drafter, 'delete_post', { id })).content[0].text).toBe(
      'Draft access can only delete drafts.',
    )
    const gone = await call(drafter, 'create_draft', {
      channels: ['x'],
      text: 'Throw\r\naway',
      thread: ['And this'],
      repeat: 'week',
      repeat_until: '2031-02-01',
      at: '2031-01-02T03:04:00Z',
    })
    // Lines from an agent on Windows end as everyone's do.
    expect((await c.ok('posts.get', { id: gone.structuredContent.id })).text).toBe('Throw\naway')
    const { was } = (await call(drafter, 'delete_post', { id: gone.structuredContent.id }))
      .structuredContent
    // Deleted by mistake: the answer is all it takes to make it again.
    const back = (await call(drafter, 'create_draft', was)).structuredContent
    expect(await c.ok('posts.get', { id: back.id })).toMatchObject({
      text: 'Throw\naway',
      thread: ['And this'],
      repeat: 'week',
      scheduledAt: new Date('2031-01-02T03:04:00Z'),
    })
    await call(drafter, 'delete_post', { id: back.id })
    // A published post is taken down where it is out, then deleted.
    const down = await call(writer, 'delete_post', { id: post.id })
    expect(down.structuredContent).toMatchObject({ ok: true, deleted: false })
    expect(down.structuredContent.takedown.map((t: any) => t.takedown)).toContain('pending')
    await until(async () => (await c.call('posts.get', { id: post.id })).status === 404)
    expect((await call(writer, 'delete_post', { id })).isError).toBeFalsy()
    expect((await c.call('posts.get', { id })).status).toBe(404)
    // Activity shows only the delete that happened.
    const deletes = await c.ok('audit.list', { action: 'post.delete' })
    expect(deletes.map((e: any) => e.summary)).toEqual([
      'Deleted the post “Agent edited” on Bluesky',
      'Deleted the post “Throw away” on X',
      'Deleted the post “Throw away” on X',
      'Deleted the post “Draft two” on X and Bluesky',
    ])

    up.state.fbComments = [
      {
        id: '555_1_c9',
        from: { id: '78', name: 'Gus' },
        message: 'Any docs?',
        created_time: new Date().toISOString(),
      },
    ]
    await c.ok('inbox.sync')
    const gus = (await call(writer, 'read_inbox', {})).structuredContent.items.find(
      (t: any) => t.author === 'Gus',
    )
    up.clear()
    // An agent that sends the same reply twice at once, or again after a lost answer, posts it once.
    const answer = () =>
      call(writer, 'reply_to_comment', {
        thread_key: gus.thread_key,
        last_read: gus.messages.at(-1).id,
        text: 'Soon!',
      })
    const [r, twin] = await Promise.all([answer(), answer()])
    expect(r.isError).toBeFalsy()
    expect(twin.isError ? twin.content[0].text : 'sent once').toMatch(
      /^(sent once|A reply to this conversation is on its way\. Try again in a moment\.)$/,
    )
    expect((await answer()).isError).toBeFalsy()
    expect(up.find((x) => x.path.endsWith('555_1_c9/comments'))).toHaveLength(1)
    const said = (await c.ok('audit.list', { q: 'Soon!' }))[0]
    expect(said.actor).toBe('Token “Writer” (Write)')
    expect(said.summary).toBe('Replied to Gus on Facebook: “Soon!”')
    // Agents read each conversation whole.
    const read = await call(writer, 'read_inbox', {})
    const convo = read.structuredContent.items.find((t: any) => t.thread_key === gus.thread_key)
    expect(convo.messages.map((m: any) => m.text)).toEqual(['Any docs?', 'Soon!'])
    // Newest first, as many as asked for, saying when there are more.
    const one = await call(writer, 'read_inbox', { limit: 1 })
    expect(one.structuredContent).toEqual({
      items: [expect.objectContaining({ thread_key: gus.thread_key })],
    })
    up.state.fbComments.push({
      id: '555_1_c10',
      from: { id: '79', name: 'Hal' },
      message: 'Nice',
      created_time: new Date().toISOString(),
    })
    expect(await c.ok('inbox.sync')).toEqual({ added: 1, failed: [], off: [] })
    const newest = (await call(writer, 'read_inbox', { limit: 1 })).structuredContent
    expect(newest.items).toMatchObject([{ author: 'Hal' }])
    // Older ones come after the last answer's next.
    expect(
      (await call(writer, 'read_inbox', { limit: 1, after: newest.next })).structuredContent,
    ).toEqual({ items: [expect.objectContaining({ thread_key: gus.thread_key })] })
    // Conversations marked done stay within reach, and one channel can be asked for.
    const finish = (last_read: string, more = {}) =>
      call(drafter, 'mark_done', { thread_key: gus.thread_key, last_read, ...more })
    expect((await finish('nope')).content[0].text).toBe(
      'last_read is not a message in this conversation. Read it again.',
    )
    expect((await finish(convo.last_read)).structuredContent).toEqual({ ok: true, done: true })
    const done = await call(writer, 'read_inbox', { show: 'done' })
    expect(done.structuredContent.items.map((t: any) => t.thread_key)).toEqual([gus.thread_key])
    const open = await call(writer, 'read_inbox', {})
    expect(open.structuredContent.items.map((t: any) => t.thread_key)).not.toContain(gus.thread_key)
    expect((await c.ok('audit.list', { action: 'inbox.done' }))[0]).toMatchObject({
      actor: 'Token “Drafter” (Draft)',
      summary: 'Marked the conversation with Gus on Facebook as done',
    })
    expect((await finish(convo.last_read, { done: false })).structuredContent).toEqual({
      ok: true,
      done: false,
    })
    const docs = await call(writer, 'read_inbox', { q: 'gus DOCS' })
    expect(docs.structuredContent.items.map((t: any) => t.thread_key)).toEqual([gus.thread_key])
    const fb = await call(writer, 'read_inbox', { channel: 'facebook' })
    expect(fb.structuredContent.items.every((t: any) => t.channel === 'facebook')).toBe(true)
    expect((await call(writer, 'read_inbox', { channel: 'twitter' })).content[0].text).toBe(
      'Unknown channel: twitter',
    )
    expect((await call(writer, 'get_analytics', { channel: 'twitter' })).content[0].text).toBe(
      'Unknown channel: twitter',
    )
    const bad = await call(writer, 'read_inbox', { limit: -1 })
    expect([bad.isError, bad.content[0].text]).toEqual([
      true,
      'Invalid arguments. limit: Too small: at least 1.',
    ])
    expect((await call(writer, 'get_analytics', { days: 14 })).content[0].text).toBe(
      'Invalid arguments. days: Use 7, 30, 90 or 365 days.',
    )
    const nowhere = await call(writer, 'create_draft', { text: 'Hi', channels: ['Bluesky'] })
    expect(nowhere.content[0].text).toMatch(
      /^There is no channel “Bluesky”\. Their ids: .*\bbluesky\b/,
    )
    // A misnamed argument is refused, not dropped: scheduled_at must not leave the post at the next slot.
    const misnamed = await call(writer, 'schedule_post', {
      text: 'Wrong name',
      channels: ['bluesky'],
      scheduled_at: '2030-06-07T09:00',
    })
    expect(misnamed.isError).toBe(true)
    // With the right ones, as an app may have shown the agent an old list.
    expect(misnamed.content[0].text).toMatch(
      /^Invalid arguments\. arguments: Unrecognized key: "scheduled_at"\. It takes .*\bat\b/,
    )
    const odd = await call(writer, 'update_post', { id: 'p', overrides: { 'x\nnext': 1 } })
    expect(odd.content[0].text).toStartWith('Invalid arguments. overrides.x next:')
    const huge = await call(writer, 'update_post', { id: 'p', overrides: { x: 'a'.repeat(70001) } })
    expect(huge.content[0].text).toBe(
      'Invalid arguments. overrides.x: Too long: at most 70000 characters.',
    )
    // What else can be wrong with an argument is said in plain words too.
    const wrong = async (name: string, args: object) =>
      (await call(writer, name, args)).content[0].text.replace('Invalid arguments. ', '')
    expect(await wrong('update_post', {})).toBe('id: This is missing.')
    expect(await wrong('show_posts', { ids: Array(21).fill('x') })).toBe(
      'ids: Too many: at most 20.',
    )
    expect(await wrong('list_posts', { limit: 201 })).toBe('limit: Too big: at most 200.')

    // A Write agent can post at once; a Read agent can see how posts did.
    const reader = await agent('read', 'Stats')
    const blueskyPosts = async () =>
      (await call(reader, 'get_analytics', { days: 7 })).structuredContent.byChannel.find(
        (x: any) => x.id === 'bluesky',
      ).posts
    const before = await blueskyPosts()
    const live = await call(writer, 'publish_now', { channels: ['bluesky'], text: 'Agent live' })
    expect((await waitForPost(c, live.structuredContent.id, 'published')).text).toBe('Agent live')
    expect(await blueskyPosts()).toBe(before + 1)
  })

  test("an agent's edit does not write over what you save while it runs", async () => {
    const writer = await agent('write', 'Slow')
    const post = { channels: ['bluesky'], text: 'Before' }
    const { id } = (await call(writer, 'create_draft', post)).structuredContent
    // Sent once with no answer: the edit asks Bluesky first, and that takes a second.
    const db = serverDb(s)
    db.run('UPDATE post_targets SET sending = 0 WHERE post_id = ?', [id])
    db.close()
    const asks = 'com.atproto.repo.getRecord'
    up.fail[asks] = { status: 503, body: {}, hangMs: 1000, times: 1 }
    up.clear()
    const slow = call(writer, 'update_post', { id, made_with_ai: true })
    await until(async () => up.find((x) => x.path.endsWith(asks)).length > 0)
    await c.ok('posts.save', { ...post, id, text: 'Yours', action: 'draft' })
    expect((await slow).content[0].text).toStartWith('This post changed since you read it.')
    expect((await c.ok('posts.get', { id })).text).toBe('Yours')
  })

  test("an agent's edit is refused when the post changed in the app since it read it, and a call sent again makes one post", async () => {
    const writer = await agent('write', 'Careful')
    const d = (await call(writer, 'create_draft', { channels: ['bluesky'], text: 'v1 agent' }))
      .structuredContent
    // You rewrite it in the app.
    const mine = await c.ok('posts.save', {
      id: d.id,
      channels: ['bluesky'],
      text: 'v2 written by you',
      action: 'draft',
      updatedAt: new Date(d.updated_at),
    })
    for (const [tool, args] of [
      ['update_post', { text: 'v1 agent (typo fixed)' }],
      ['publish_now', { text: 'v1 agent' }],
      ['schedule_post', { at: '2031-02-01T09:00Z' }],
    ] as const) {
      const r = await call(writer, tool, { id: d.id, updated_at: d.updated_at, ...args })
      expect(r.content[0].text).toBe(
        'This post changed since you read it. Read it again with list_posts, then make your change.',
      )
    }
    expect((await c.ok('posts.get', { id: d.id })).text).toBe('v2 written by you')
    // Read again, the change goes in.
    const ok = await call(writer, 'update_post', {
      id: d.id,
      updated_at: mine.updatedAt,
      text: 'v3 agent',
    })
    expect(ok.structuredContent.text).toBe('v3 agent')
    // updated_at without its milliseconds still matches; one that is not a time is said so.
    const plain = ok.structuredContent.updated_at.replace(/\.\d+Z$/, 'Z')
    const v4 = await call(writer, 'update_post', { id: d.id, updated_at: plain, text: 'v4 agent' })
    expect(v4.structuredContent.text).toBe('v4 agent')
    const junk = await call(writer, 'update_post', { id: d.id, updated_at: 'yesterday', text: 'x' })
    expect(junk.content[0].text).toBe('updated_at is not a time. Copy it from list_posts.')
    await call(writer, 'delete_post', { id: d.id })

    // The answer was lost and the call is sent again: one post.
    const key = 'retry-key-0123456789'
    const send = () =>
      call(writer, 'schedule_post', {
        channels: ['bluesky'],
        text: 'Once',
        at: '2031-02-01T09:00Z',
        key,
      })
    const [a, b] = [(await send()).structuredContent, (await send()).structuredContent]
    expect(b.id).toBe(a.id)
    // A repeat never changes the post, whatever it says: that is update_post, which can be off.
    await c.ok('mcp.setTool', { id: 'update_post', on: false })
    for (const [tool, args] of [
      ['schedule_post', { channels: ['x'], text: 'Rewritten', at: '2031-06-01T09:00Z' }],
      ['publish_now', { channels: ['bluesky'], text: 'Now' }],
      ['create_draft', { channels: ['bluesky'], text: 'Draft' }],
    ] as const)
      expect((await call(writer, tool, { ...args, key })).structuredContent).toMatchObject({
        id: a.id,
        status: 'scheduled',
        text: 'Once',
        channels: ['bluesky'],
        scheduled_at: '2031-02-01T09:00:00.000Z',
      })
    await c.ok('mcp.setTool', { id: 'update_post', on: true })
    // Another agent's same key is its own.
    const other = await agent('write', 'Other')
    const o = await call(other, 'create_draft', { channels: ['bluesky'], text: 'Mine', key })
    expect(o.structuredContent.id).not.toBe(a.id)
    for (const id of [a.id, o.structuredContent.id]) await call(writer, 'delete_post', { id })
  })

  test('a token needs a name, not just spaces', async () => {
    expect(await c.err('tokens.create', { name: '   ', scope: 'read' })).toMatch(/^400 /)
  })

  test('an agent that posts while the queue is paused is told the post waits', async () => {
    const writer = await agent('write', 'Paused writer')
    await c.ok('settings.setQueuePaused', { paused: true })
    const waits = await call(writer, 'publish_now', { channels: ['bluesky'], text: 'Paused' })
    expect(waits.structuredContent).toMatchObject({
      status: 'scheduled',
      note: 'The queue is paused: this post goes out when it is resumed in the app.',
    })
    await c.ok('posts.remove', { id: waits.structuredContent.id })
    await c.ok('settings.setQueuePaused', { paused: false })
  })

  test("an agent's time without a zone is in your time zone, and an agent can move a post", async () => {
    const writer = await agent('write', 'Clock')
    // Saigon is UTC+7.
    await c.ok('settings.saveGeneral', { timezone: 'Asia/Ho_Chi_Minh' })
    // The agent is told the time zone when it connects.
    const init = await writer('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
    expect(init.body.result.instructions).toContain("workspace's time zone, Asia/Ho_Chi_Minh")
    // One that writes learns how the person sounds; one that only reads is not told to.
    expect(init.body.result.instructions).toContain('read some published ones')
    const local = await call(writer, 'schedule_post', {
      channels: ['bluesky'],
      text: 'Nine in Saigon',
      at: '2030-03-01T09:00',
    })
    // It reads times on the person's clock, so it tells them the right hour.
    expect(local.structuredContent.scheduled_at).toBe('2030-03-01T09:00:00.000+07:00')
    const found = await call(writer, 'list_posts', { from: '2030-03-01', to: '2030-03-02' })
    expect(found.structuredContent.items.map((p: any) => p.text)).toEqual(['Nine in Saigon'])
    // An agent can move a post, keeping its text.
    const moved = await call(writer, 'update_post', {
      id: local.structuredContent.id,
      at: '2030-03-02T10:30',
    })
    expect(moved.structuredContent).toMatchObject({
      text: 'Nine in Saigon',
      status: 'scheduled',
      scheduled_at: '2030-03-02T10:30:00.000+07:00',
    })
    // Or move and change it in one call.
    const both = await call(writer, 'update_post', {
      id: local.structuredContent.id,
      at: '2030-03-02T11:30',
      text: 'Later in Saigon',
    })
    expect(both.structuredContent).toMatchObject({
      text: 'Later in Saigon',
      scheduled_at: '2030-03-02T11:30:00.000+07:00',
    })
    // Seconds count the same with a zone or without one.
    for (const [at, clock] of [
      ['2030-03-02T10:31:45', '2030-03-02T10:31:45.000+07:00'],
      ['2030-03-02T03:32:45Z', '2030-03-02T10:32:45.000+07:00'],
    ]) {
      const r = await call(writer, 'update_post', { id: local.structuredContent.id, at })
      expect(r.structuredContent.scheduled_at).toBe(clock)
    }
    // Half an hour off, west of London, and in summer time. The time it was read at still counts.
    for (const [timezone, clock] of [
      ['Asia/Kolkata', '2030-07-02T15:30:00.000+05:30'],
      ['America/St_Johns', '2030-07-02T07:30:00.000-02:30'],
    ]) {
      await c.ok('settings.saveGeneral', { timezone })
      const [seen] = (await call(writer, 'list_posts', { q: 'Later in Saigon' })).structuredContent
        .items
      const { id, updated_at } = seen
      const r = await call(writer, 'update_post', { id, updated_at, at: '2030-07-02T10:00:00Z' })
      expect(r.structuredContent.scheduled_at).toBe(clock)
    }
    await call(writer, 'delete_post', { id: local.structuredContent.id })
    await c.ok('settings.saveGeneral', { timezone: 'UTC' })
  })

  test('an agent is told when a time does not exist, and nothing is saved or moved', async () => {
    const writer = await agent('write', 'Bad clock')
    const at = '2030-04-01T09:00Z'
    const kept = await call(writer, 'schedule_post', { channels: ['bluesky'], text: 'Kept', at })
    const id = kept.structuredContent.id
    const before = (await c.ok('posts.list', {})).length
    for (const bad of ['2030-04-01T09:00:60Z', '2030-04-01T09:00+25:00']) {
      const made = await call(writer, 'schedule_post', {
        channels: ['bluesky'],
        text: 'Bad',
        at: bad,
      })
      expect(made.isError).toBe(true)
      expect(made.content[0].text).toContain('Use an ISO 8601 date-time')
      expect((await call(writer, 'update_post', { id, text: 'Moved', at: bad })).isError).toBe(true)
    }
    expect((await c.ok('posts.list', {})).length).toBe(before)
    expect(await c.ok('posts.get', { id })).toMatchObject({
      text: 'Kept',
      scheduledAt: new Date('2030-04-01T09:00Z'),
    })
    await call(writer, 'delete_post', { id })
  })

  test('an agent sees what is coming up first, soonest first, so a long history never hides what is next', async () => {
    const writer = await agent('write', 'Lister')
    const ids: string[] = []
    for (const at of ['2031-01-03T09:00Z', '2031-01-01T09:00Z', '2031-01-02T09:00Z'])
      ids.push(
        (await call(writer, 'schedule_post', { channels: ['bluesky'], text: at, at }))
          .structuredContent.id,
      )
    const found = (await call(writer, 'list_posts', { from: '2031-01-01', limit: 2 }))
      .structuredContent
    expect(found.items.map((p: any) => p.text)).toEqual(['2031-01-01T09:00Z', '2031-01-02T09:00Z'])
    expect(found.next).toBeString()
    // Then what is past, newest first.
    const past = (await call(writer, 'list_posts', { status: ['published'], limit: 1 }))
      .structuredContent.items
    expect(past.map((p: any) => p.id)).toEqual([
      (await c.ok('posts.list', { status: ['published'], order: 'newest', limit: 1 }))[0].id,
    ])
    for (const id of ids) await call(writer, 'delete_post', { id })
  })

  test('a call sent again with its key makes one post, also after the post was edited meanwhile', async () => {
    const writer = await agent('write', 'Key')
    const key = 'retry-key-abcdef0123'
    const a = (await call(writer, 'create_draft', { channels: ['bluesky'], text: 'Once', key }))
      .structuredContent
    // A typo is fixed in the app before the lost call is sent again.
    await c.ok('posts.save', { id: a.id, channels: ['bluesky'], text: 'Once!', action: 'draft' })
    const b = (await call(writer, 'create_draft', { channels: ['bluesky'], text: 'Once', key }))
      .structuredContent
    expect(b.id).toBe(a.id)
    await call(writer, 'delete_post', { id: a.id })
  })

  test('an agent upload is held to the same rules as the app: a name, and alt text up to 1500 characters', async () => {
    const drafter = await agent('draft', 'Uploader')
    const data = Buffer.from(PNG).toString('base64')
    const noName = await call(drafter, 'upload_media', { name: ' ', data_base64: data })
    expect(noName.content[0].text).toBe('Give the file a name.')
    const long = await call(drafter, 'upload_media', {
      name: 'long.png',
      data_base64: data,
      alt: 'a'.repeat(1501),
    })
    expect(long.content[0].text).toBe('Alt text takes at most 1500 characters.')
  })
})

test('an agent sees why a channel cannot post, before it schedules there', async () => {
  const reader = await agent('read', 'Channel checker')
  const lastError = async (appPassword: string) => {
    await c.ok('channels.saveKeys', { id: 'bluesky', keys: { appPassword } })
    await c.ok('channels.test', { id: 'bluesky' })
    const { items } = (await call(reader, 'list_channels', {})).structuredContent
    return items.find((x: any) => x.id === 'bluesky').last_error
  }
  expect(await lastError('wrong')).toBe('Bluesky rejected the handle or app password')
  expect(await lastError('app-pass-1234')).toBe(null)
})

test('an agent is told how a text shows on each channel that is here, and nothing of other places', async () => {
  const reader = await agent('read', 'Style reader')
  const shows = async (id: string) =>
    (await call(reader, 'list_channels', {})).structuredContent.items.find((x: any) => x.id === id)
      ?.text_as
  expect(await shows('bluesky')).toContain('shows as a quote')
  expect(await shows('x')).toBeUndefined()
  await connectTelegram(c)
  expect(await shows('telegram')).toMatch(/\*\*Bold\*\*.*is a button/)
  const writer = await agent('draft', 'Style writer')
  const { tools } = (await writer('tools/list')).body.result
  const draft = tools.find((x: any) => x.name === 'create_draft')
  expect(draft.inputSchema.properties.text.description).not.toContain('Tumblr')
  await c.ok('channels.remove', { id: 'telegram' })
})

test('an agent is told when a link it wrote leads nowhere, and the post is kept', async () => {
  const writer = await agent('draft', 'Link writer')
  const draft = async (text: string) => {
    const r = await call(writer, 'create_draft', { channels: ['bluesky'], text })
    await c.ok('posts.remove', { id: r.structuredContent.id })
    return r.structuredContent.notes
  }
  expect(await draft('Read https://files.example/made-up')).toEqual([
    'There is no page at https://files.example/made-up. Correct the link, unless the page is still to come.',
  ])
  expect(await draft('Read https://files.example/article')).toBeUndefined()
})

test('an agent is told when words that were to be replaced still stand in its post', async () => {
  const writer = await agent('draft', 'In a hurry')
  const { id, notes } = (
    await call(writer, 'create_draft', {
      channels: ['bluesky'],
      text: 'Fresh rye, every day',
      thread: ['Order at [insert link here]'],
    })
  ).structuredContent
  expect(notes).toEqual(['“[insert link here]” is still in it. Replace it or take it out.'])
  await c.ok('posts.remove', { id })
})

test('an agent makes drafts of a whole plan at once: of yours behind a link, or of its own', async () => {
  const writer = await agent('draft', 'Planner')
  const draft = async (args: object) => (await call(writer, 'draft_a_plan', args)).structuredContent
  const pic = await uploadPng(c, 'baker.png', 'Our baker')
  const own = [
    '| Date | Time | Channel | Text | X text | Image | First comment | Labels |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    '| 2031-03-01 | 14:30 | X, Facebook | Spring menu is here<br>Come by | Spring menu! | https://files.example/dot.png | Book a table | Menu |',
    `| 2031-03-02 | | | Meet our baker | | ${pic.id} | | |`,
    '| 2031-03-03 | | Instagram | Only there | | | | |',
    '| 2021-03-03 | | X | Long ago | | | | |',
  ].join('\n')
  const made = await draft({ plan: own, channels: ['bluesky'] })
  expect(made).toMatchObject({ past: 1, review_url: `${s.base}queue?filter=draft` })
  expect(made.drafts).toHaveLength(3)
  const [menu, baker, nowhere] = made.drafts
  expect(menu).toMatchObject({ channels: ['x', 'facebook'], files: 1 })
  expect(menu.notes).toBeUndefined()
  expect(await c.ok('posts.get', { id: menu.id })).toMatchObject({
    status: 'draft',
    text: 'Spring menu is here\nCome by',
    overrides: { x: 'Spring menu!' },
    firstComment: 'Book a table',
    labels: ['Menu'],
    createdBy: 'Planner',
  })
  expect(baker).toMatchObject({ channels: ['bluesky'], files: 1 })
  expect((await c.ok('posts.get', { id: baker.id })).media).toMatchObject([
    { id: pic.id, alt: 'Our baker' },
  ])
  expect(nowhere).toMatchObject({
    channels: [],
    notes: [
      'No channel here is called “Instagram”.',
      'This draft cannot go out as it is: Pick at least one channel.',
    ],
  })
  // Asked again, as after a lost answer, nothing is there twice.
  expect(await draft({ plan: own })).toMatchObject({ drafts: [], here_already: 3 })

  const rows = Array.from(
    { length: 102 },
    (_, i) => `Tip ${i} of the month,0${1 + (i % 9)}/04/2031`,
  )
  up.state.sheets['files.example/tips.csv'] = ['Text,Date', ...rows].join('\n')
  const plan = 'https://files.example/tips.csv'
  const first = await draft({ plan, channels: ['x'], day_first: true })
  expect(first.drafts).toHaveLength(100)
  expect(first.left).toBe(2)
  expect(new Date(first.drafts[1].at).toISOString()).toStartWith('2031-04-02')
  const rest = await draft({ plan, channels: ['x'], day_first: true })
  expect(rest).toMatchObject({ here_already: 100 })
  expect(rest.drafts).toHaveLength(2)
  const wrong = await call(writer, 'draft_a_plan', { plan, channels: ['tiktok'] })
  expect(wrong.content[0].text).toContain('No channel called tiktok.')

  // As a list in JSON, and told what went nowhere.
  const json = await draft({
    plan: JSON.stringify([
      {
        at: '2031-06-01T09:00',
        channels: ['bluesky'],
        thread: ['Our oven | a story', 'Built in 1921'],
        media: [{ url: 'https://files.example/dot.png', alt: 'The oven' }],
        audience: 'Neighbours of ours',
      },
    ]),
  })
  expect(json.columns_not_used).toEqual(['audience'])
  expect(json.notes).toBeUndefined()
  // What it would be told of one draft, it is told of each.
  const gone = 'https://files.example/not-there'
  // Each row is a post of its own, also with no words or with those of another: none comes twice.
  const pics = Array.from({ length: 101 }, (_, i) =>
    ['', '01/05/2031', i ? pic.id : 'https://files.example/dot.png', i].join(),
  )
  const order = `Order ${crypto.randomUUID()} is ready`
  const alike = {
    plan: ['Text,Date,Image,Labels', ...pics, `${order},02/05/2031`, `${order},03/05/2031`].join(
      '\n',
    ),
    channels: ['bluesky'],
    day_first: true,
  }
  const hundred = await draft(alike)
  expect(hundred).toMatchObject({ left: 3 })
  expect(hundred.drafts.every((d: { files: number }) => d.files === 1)).toBe(true)
  const others = await draft(alike)
  expect(others.drafts.map((d: { text: string }) => d.text)).toEqual(['', order, order])
  await c.ok('posts.remove', { id: hundred.drafts[1].id })
  const again = await draft(alike)
  expect(again).toMatchObject({ here_already: 102 })
  expect(again.drafts).toHaveLength(1)
  const faulty = await draft({ plan: `Text,Channel\n${'Long '.repeat(80)},X\nSee ${gone},Bluesky` })
  expect(faulty.drafts[0].notes).toEqual([
    expect.stringContaining('This draft cannot go out as it is'),
  ])
  expect(faulty.notes).toEqual([expect.stringContaining(`There is no page at ${gone}.`)])
  expect(await c.ok('posts.get', { id: json.drafts[0].id })).toMatchObject({
    text: 'Our oven | a story',
    thread: ['Built in 1921'],
    channels: ['bluesky'],
    media: [{ alt: 'The oven' }],
  })
  // The same words on another channel are another post.
  const words = `Both ${crypto.randomUUID()}`
  await c.ok('posts.save', { action: 'draft', channels: ['x'], text: words })
  const both = await draft({ plan: `Text,Channel\n${words},X\n${words},Facebook` })
  expect(both).toMatchObject({ here_already: 1, drafts: [{ channels: ['facebook'] }] })
  // As it is or as text, a list keeps the lines in its texts. A group goes before the channels.
  const onlyX = await c.ok('groups.save', { name: 'Only X', channels: ['x'] })
  const list = [{ text: `Two lines\n\nof ${words}` }]
  const lines = []
  for (const plan of [list, JSON.stringify([{ ...list[0], text: `${list[0].text}!` }])]) {
    const r = await draft({ plan, channels: ['bluesky', 'x'], group: onlyX.id })
    expect(r).toMatchObject({ drafts: [{ channels: ['x'] }] })
    expect((await c.ok('posts.get', { id: r.drafts[0].id })).text).toContain(list[0].text)
    lines.push(r)
  }
  await c.ok('groups.remove', { id: onlyX.id })
  const ids = [made, first, rest, json, hundred, others, again, faulty, both, ...lines].flatMap(
    (r) => r.drafts.map((d: { id: string }) => d.id),
  )
  await c.ok('posts.removeDrafts', { ids })
})

test('an agent schedules, moves and changes many posts in one call', async () => {
  const writer = await agent('write', 'Mover')
  const change = async (args: object) => {
    const r = await call(writer, 'change_posts', args)
    return r.isError ? r.content[0].text : r.structuredContent
  }
  const draft = (text: string, scheduledAt?: Date) =>
    c.ok('posts.save', { action: 'draft', channels: ['bluesky'], text, scheduledAt })
  const planned = await draft('Brunch at the Mill', new Date('2031-07-01T09:00:00Z'))
  const open = await draft('The mill is open: [link]')
  const nowhere = await c.ok('posts.save', { action: 'draft', channels: [], text: 'Mill news' })
  const ids = [planned.id, open.id, nowhere.id]

  const scheduled = await change({ ids, do: 'schedule' })
  expect(scheduled).toMatchObject({ changed: 2, not_changed: 1 })
  expect(scheduled.why).toHaveLength(1)
  expect(scheduled.posts.map((p: { status: string }) => p.status)).toEqual([
    'scheduled',
    'scheduled',
    'draft',
  ])
  expect(new Date(scheduled.posts[0].at).toISOString()).toBe('2031-07-01T09:00:00.000Z')
  expect(scheduled.posts[0].notes).toBeUndefined()
  expect(scheduled.posts[1].notes).toEqual([expect.stringContaining('“[link]” is still in it.')])
  const moved = await change({ ids: [planned.id], do: 'move', days: 7 })
  expect(new Date(moved.posts[0].at).toISOString()).toBe('2031-07-08T09:00:00.000Z')
  expect(await change({ ids, do: 'replace', find: 'mill', by: 'Old Mill' })).toMatchObject({
    changed: 3,
  })
  // The words of the person can be put back.
  expect(await c.ok('posts.get', { id: open.id })).toMatchObject({
    text: 'The Old Mill is open: [link]',
    before: { text: 'The mill is open: [link]', by: 'Mover' },
  })
  expect(await change({ ids, do: 'to_drafts' })).toMatchObject({ changed: 2, not_changed: 1 })
  expect(await c.ok('posts.get', { id: planned.id })).toMatchObject({ status: 'draft' })

  const still = await change({ ids: [nowhere.id], do: 'move', days: 1 })
  expect(still).toMatchObject({ changed: 0, not_changed: 1, why: ['It has no time yet.'] })
  expect(await change({ ids, do: 'move' })).toBe('Say in days how far to move them.')
  // With one that is not there, none is changed.
  expect(await change({ ids: [open.id, 'gone'], do: 'schedule' })).toContain('not found')
  expect((await c.ok('posts.get', { id: open.id })).status).toBe('draft')
  expect(JSON.stringify(await c.ok('audit.list', {}))).toContain('Moved a post 7 days later')

  // What you do not let it do to one post, it cannot do to many.
  for (const [id, args] of [
    ['schedule_post', { do: 'schedule' }],
    ['publish_now', { do: 'retry' }],
    ['update_post', { do: 'move', days: 1 }],
  ] as const) {
    await c.ok('mcp.setTool', { id, on: false })
    expect(await change({ ids, ...args })).toBe(`${id} is turned off in Wingpost settings.`)
    await c.ok('mcp.setTool', { id, on: true })
  }
  await c.ok('mcp.setTool', { id: 'create_draft', on: false })
  const plan = await call(writer, 'draft_a_plan', { plan: 'Text\nHi', channels: ['bluesky'] })
  expect(plan.content[0].text).toBe('create_draft is turned off in Wingpost settings.')
  await c.ok('mcp.setTool', { id: 'create_draft', on: true })

  // Those that failed go out once what was wrong is over.
  up.fail['repo.createRecord'] = { status: 400, body: { error: 'Nope' }, times: 9 }
  const failed = await c.ok('posts.save', { action: 'now', channels: ['bluesky'], text: 'Bread' })
  await until(async () => (await c.ok('posts.get', { id: failed.id })).status === 'failed')
  delete up.fail['repo.createRecord']
  const retried = await change({ ids: [failed.id, open.id], do: 'retry' })
  expect(retried).toMatchObject({ changed: 1, not_changed: 1 })
  await until(async () => (await c.ok('posts.get', { id: failed.id })).status === 'published')
  await c.ok('posts.removeDrafts', { ids })
})

test('an agent that makes the same post twice is told', async () => {
  const writer = await agent('draft', 'Forgetful')
  const args = { channels: ['bluesky'], text: 'Our winter menu is here' }
  const [one, two] = [
    await call(writer, 'create_draft', args),
    await call(writer, 'create_draft', args),
  ].map((r) => r.structuredContent)
  expect(one.notes).toBeUndefined()
  expect(two.notes).toEqual([
    'Another post (draft) says the same on bluesky. Change this one, unless both are meant.',
  ])
  for (const { id } of [one, two]) await c.ok('posts.remove', { id })
})

test('an agent is told what stops its draft from going out, so it can correct it at once', async () => {
  const writer = await agent('draft', 'Careful writer')
  const text = 'Fresh bread. '.repeat(24).trim()
  const { structuredContent: made } = await call(writer, 'create_draft', {
    channels: ['x', 'bluesky'],
    text,
  })
  expect(made.notes).toEqual([
    'This draft cannot go out as it is: The X version is 31 characters too long. The Bluesky version is 11 characters too long.',
  ])
  const { id, updated_at } = made
  const shorter = await call(writer, 'update_post', { id, updated_at, text: 'Fresh bread.' })
  expect(shorter.structuredContent.notes).toBeUndefined()
  await c.ok('posts.remove', { id })
})

test('an agent whose app sends lists and line breaks as text, or null for what it leaves out, is understood', async () => {
  const writer = await agent('draft', 'Loose app')
  const args = {
    channels: '["x", "bluesky"]',
    text: 'Rye is back.\\n\\nToday only:\\n- 2 loaves',
    overrides: '{"x": "Rye!\\\\n\\\\nToday."}',
    poll: 'null',
    first_comment: 'true',
    thread: 'null',
    story: null,
  }
  for (const sent of [args, JSON.stringify(args)]) {
    const { structuredContent: made } = await call(writer, 'create_draft', sent)
    const p = await c.ok('posts.get', { id: made.id })
    expect(p.text).toBe('Rye is back.\n\nToday only:\n- 2 loaves')
    expect(p.targets.map((t: any) => [t.channelId, t.textOverride])).toEqual([
      ['x', 'Rye!\n\nToday.'],
      ['bluesky', null],
    ])
    expect(p.thread).toEqual([])
    // Words that only look like a yes stay words.
    expect(p.firstComment).toBe('true')
    await c.ok('posts.remove', { id: made.id })
  }
  const listed = await call(writer, 'list_posts', { limit: '1', q: null, from: null })
  expect(listed.isError).toBeFalsy()
  // One thing where a list goes.
  const { structuredContent: one } = await call(writer, 'create_draft', {
    channels: 'bluesky',
    text: 'Only there',
  })
  const found = await call(writer, 'list_posts', { status: 'draft' })
  expect(found.structuredContent.items.map((p: any) => p.id)).toContain(one.id)
  await c.ok('posts.remove', { id: one.id })
  // A backslash and an n in a text with real lines, or on its own, was meant.
  const text = 'End a line with \\n in Python'
  const { structuredContent: made } = await call(writer, 'create_draft', { channels: ['x'], text })
  expect((await c.ok('posts.get', { id: made.id })).text).toBe(text)
  await c.ok('posts.remove', { id: made.id })
})

test('an agent asked to publish a scheduled post now does so, and the numbers it reads leave out empty days', async () => {
  const writer = await agent('write', 'Early bird')
  const planned = await call(writer, 'schedule_post', {
    channels: ['bluesky'],
    text: 'Out sooner than planned',
    at: new Date(Date.now() + 3 * 86400_000),
  })
  const { id } = planned.structuredContent
  const now = await call(writer, 'publish_now', { id })
  expect(now.isError).toBeFalsy()
  // It waits until the post is out, so it can give its link, or say what went wrong.
  expect(now.structuredContent).toMatchObject({
    status: 'published',
    links: { bluesky: expect.stringContaining('https://bsky.app/profile/') },
  })
  up.fail['/xrpc/com.atproto.repo.createRecord'] = {
    status: 400,
    body: { error: 'InvalidRequest', message: 'No such thing' },
  }
  const no = await call(writer, 'publish_now', { channels: ['bluesky'], text: 'Not taken' })
  delete up.fail['/xrpc/com.atproto.repo.createRecord']
  expect(no.structuredContent).toMatchObject({
    status: 'failed',
    fail_reason: expect.stringContaining('No such thing'),
  })
  await c.ok('posts.remove', { id: no.structuredContent.id })
  expect(await waitForPost(c, id, 'published')).toMatchObject({ text: 'Out sooner than planned' })
  const again = await call(writer, 'publish_now', { id })
  expect(again.content[0].text).toBe('This post is published: it cannot be sent again.')

  const { days, when, heat, kpis } = (await call(writer, 'get_analytics', { days: 30 }))
    .structuredContent
  expect(days.length).toBeLessThan(5)
  expect(days.filter((d: any) => !d.impressions && !d.engagements)).toEqual([])
  // When posts went out is said in words, not as a map to count rows and columns in.
  expect(when.went_out).toContainEqual({
    day: expect.any(String),
    hours: expect.stringMatching(/^\d+–\d+$/),
    posts: expect.any(Number),
    times: expect.any(Number),
  })
  const inAll = when.went_out.reduce((n: number, x: any) => n + x.posts, 0)
  expect(inAll).toBe(kpis.current.posts)
  expect(heat).toBeUndefined()
})

test('an agent can send the rest of a post whose other channel was removed since', async () => {
  // Its own platforms: removing a channel ends the sign-in there.
  const there = startUpstream()
  const one = await startServer({ upstream: there.url })
  try {
    const me = await signIn(one, 'full', 'Owner')
    await connectAll(me)
    const { token } = await me.ok('tokens.create', { name: 'Finisher', scope: 'write' })
    const ask = mcpClient(one.base, token)
    const send = async (args: object) =>
      (await ask('tools/call', { name: 'publish_now', arguments: args })).body.result
    there.fail['/xrpc/com.atproto.repo.createRecord'] = {
      status: 400,
      body: { error: 'InvalidRequest', message: 'No such thing' },
    }
    const post = (await send({ channels: ['x', 'bluesky'], text: 'Half of it is out' }))
      .structuredContent
    expect(post.status).toBe('failed')
    delete there.fail['/xrpc/com.atproto.repo.createRecord']
    await me.ok('channels.remove', { id: 'x' })
    expect((await send({ id: post.id })).structuredContent.status).toBe('published')
  } finally {
    await one.stop()
    await there.stop()
  }
})

test('an agent asked to hold a scheduled post back makes it a draft again', async () => {
  const writer = await agent('write', 'Careful')
  const planned = await call(writer, 'schedule_post', {
    channels: ['bluesky'],
    text: 'Not yet',
    at: new Date(Date.now() + 86400_000),
  })
  const { id } = planned.structuredContent
  const held = await call(writer, 'update_post', { id, at: null })
  expect(held.structuredContent).toMatchObject({ text: 'Not yet', status: 'draft' })
  expect(held.structuredContent.scheduled_at).toBeUndefined()
  expect(await c.ok('posts.get', { id })).toMatchObject({ status: 'draft', scheduledAt: null })
  // Draft access still leaves scheduled posts alone.
  const other = await call(writer, 'schedule_post', { id, at: new Date(Date.now() + 86400_000) })
  expect(other.structuredContent.status).toBe('scheduled')
  const drafter = await agent('draft', 'Drafter')
  const denied = await call(drafter, 'update_post', { id, at: null })
  expect(denied.content[0].text).toBe('Draft access can only change drafts.')
  await c.ok('posts.remove', { id })
})

test('an agent is told when its first comment cannot go out, and nothing is posted', async () => {
  await connectDiscord(c)
  const writer = await agent('write', 'Discord agent')
  const chans = (await call(writer, 'list_channels', {})).structuredContent.items
  expect(chans.find((x: any) => x.id === 'discord').first_comment).toBeUndefined()
  up.clear()
  const r = await call(writer, 'publish_now', {
    channels: ['discord'],
    text: 'New release',
    first_comment: 'Notes: https://example.com',
  })
  expect(r.isError).toBe(true)
  expect(r.content[0].text).toContain('Discord takes no first comment. Leave it empty.')
  expect(up.find((x) => x.host === 'discord.com')).toHaveLength(0)
  // With a channel that takes one, it goes there.
  const ok = await call(writer, 'publish_now', {
    channels: ['discord', 'x'],
    text: 'New release',
    first_comment: 'Notes: https://example.com',
  })
  expect(ok.isError).toBeFalsy()
})

test('an agent sends a draft at the time it planned, and a date without a time of day is refused', async () => {
  const drafter = await agent('draft', 'Planner')
  const writer = await agent('write', 'Sender')
  const d = await call(drafter, 'create_draft', {
    channels: ['bluesky'],
    text: 'Friday post',
    at: '2031-02-07T08:00Z',
  })
  const { id, status, scheduled_at, review_url } = d.structuredContent
  expect([status, scheduled_at]).toEqual(['draft', '2031-02-07T08:00:00.000Z'])
  // The person is sent straight to it.
  expect(review_url).toBe(`${s.base}?post=${id}`)
  await call(drafter, 'update_post', { id, at: '2031-02-07T09:00Z' })
  const sent = await call(writer, 'schedule_post', { id })
  expect(sent.structuredContent.status).toBe('scheduled')
  expect(sent.structuredContent.scheduled_at).toBe('2031-02-07T09:00:00.000Z')
  // Midnight is rarely meant: say so rather than post then.
  for (const [tool, args] of [
    ['schedule_post', { channels: ['bluesky'], text: 'Some day', at: '2031-02-09' }],
    ['update_post', { id, at: '2031-02-09' }],
  ] as const) {
    const r = await call(writer, tool, args)
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toContain('Add a time of day, like 2026-12-09T09:00')
  }
  expect((await c.ok('posts.get', { id })).scheduledAt.toISOString()).toBe(
    '2031-02-07T09:00:00.000Z',
  )
  await call(writer, 'delete_post', { id })
})

test('an agent reads every one of hundreds of drafts, a page at a time, also while it changes them', async () => {
  const accounts = startUpstream()
  const own = await startServer({ upstream: accounts.url })
  const c = await signIn(own, 'full', 'Desk')
  await connectAll(c)
  const posts = Array.from({ length: 230 }, (_, i) => ({ channels: ['x'], text: `Idea ${i}` }))
  await c.ok('posts.saveDrafts', { posts, key: 'ideas-from-the-sheet', from: 'rows' })
  for (const day of [3, 4]) {
    const scheduledAt = new Date(`2031-01-0${day}T09:00Z`)
    await c.ok('posts.save', {
      channels: ['x'],
      text: `Day ${day}`,
      action: 'schedule',
      scheduledAt,
    })
  }
  const { token } = await c.ok('tokens.create', { name: 'Reader', scope: 'write' })
  const reader = mcpClient(own.base, token)
  const read: string[] = []
  let after: string | undefined
  do {
    const page = (await call(reader, 'list_posts', { limit: 60, after })).structuredContent
    read.push(...page.items.map((p: any) => p.text))
    const { id } = page.items.at(-1)
    if (page.next)
      await call(reader, 'update_post', { id, text: `${page.items.at(-1).text} (seen)` })
    after = page.next
  } while (after)
  expect(read.slice(0, 2)).toEqual(['Day 3', 'Day 4'])
  expect(read.slice(2).toSorted()).toEqual(posts.map((p) => p.text).toSorted())
  await own.stop()
  void accounts.stop()
})

test('an agent sees the text written for each channel and the first comment, and is told when there are more posts than it asked for', async () => {
  const w = await agent('write', 'Editor')
  const p = await call(w, 'schedule_post', {
    channels: ['x', 'bluesky'],
    text: 'Our sale strats Monday',
    overrides: { x: 'Our sale strats Monday #sale' },
    first_comment: 'Details: strats at 9',
    at: '2031-03-03T09:00Z',
  })
  const id = p.structuredContent.id
  const ids = [id]
  for (let i = 4; i <= 7; i++)
    ids.push(
      (
        await call(w, 'schedule_post', {
          channels: ['bluesky'],
          text: `Day ${i}`,
          at: `2031-03-0${i}T09:00Z`,
        })
      ).structuredContent.id,
    )
  const week = { from: '2031-03-03', to: '2031-03-09' }
  const some = (await call(w, 'list_posts', { ...week, limit: 3 })).structuredContent
  expect(some.items).toHaveLength(3)
  const rest = await call(w, 'list_posts', { ...week, limit: 3, after: some.next })
  expect(rest.structuredContent.items.map((x: any) => x.id)).toEqual(ids.slice(3))
  const all = (await call(w, 'list_posts', week)).structuredContent
  expect(all.next).toBeUndefined()
  const sale = all.items.find((x: any) => x.id === id)
  expect(sale.overrides).toEqual({ x: 'Our sale strats Monday #sale' })
  const found = (await call(w, 'list_posts', { q: 'monday STRATS' })).structuredContent
  expect(found.items.map((x: any) => x.id)).toEqual([id])
  expect(sale.first_comment).toBe('Details: strats at 9')
  for (const x of ids) await call(w, 'delete_post', { id: x })
})

test('deleting a post out on some channels takes it down there, and a file sent as a data URL is added', async () => {
  const w = await agent('write', 'Cleaner')
  up.fail['api.x.com/2/tweets'] = {
    status: 403,
    body: { title: 'Forbidden', detail: 'You are not allowed' },
    times: 10,
    method: 'POST',
  }
  const p = await call(w, 'publish_now', { channels: ['x', 'bluesky'], text: 'Half out' })
  await waitForPost(c, p.structuredContent.id, 'failed', 30_000)
  delete up.fail['api.x.com/2/tweets']
  // The agent can say where the post is live, and where it is not.
  const { items } = (await call(w, 'list_posts', { status: ['failed'] })).structuredContent
  const half = items.find((x: any) => x.id === p.structuredContent.id)
  expect(half.links).toEqual({ bluesky: expect.stringContaining('bsky.app') })
  expect(half.fail_reason).toStartWith('X post failed')
  up.fail['com.atproto.repo.deleteRecord'] = { status: 503, body: {}, hangMs: 1000, times: 1 }
  const r = await call(w, 'delete_post', { id: p.structuredContent.id })
  expect(r.structuredContent.note).toStartWith('Being taken down on its channels')
  // Why it failed, with "use Retry", is no longer what to do.
  const deleting = (await call(w, 'list_posts', { status: ['deleting'] })).structuredContent.items
  expect(deleting.find((x: any) => x.id === p.structuredContent.id).fail_reason).toBeUndefined()
  // Nothing to take down where it never went out.
  expect(r.structuredContent.takedown).toEqual(
    expect.arrayContaining([
      { channel: 'x', takedown: 'done' },
      { channel: 'bluesky', takedown: 'pending', url: expect.stringContaining('bsky.app') },
    ]),
  )
  await until(
    async () => (await c.call('posts.get', { id: p.structuredContent.id })).status === 404,
  )
  const pic = await call(w, 'upload_media', {
    name: 'dot.png',
    data_base64: `data:image/png;base64,${PNG.toString('base64')}`,
  })
  expect(pic.isError).toBeFalsy()
  expect(pic.structuredContent.kind).toBe('image')
})

test('a big file added by link keeps downloading past the time limit while it keeps coming, and stops when it stalls', async () => {
  // A file host that sends a 3 MB video over 3 seconds, or stops after its first bytes.
  const video = mp4(5, undefined, 3_000_000)
  const host = Bun.serve({
    port: 0,
    fetch: (req) =>
      new Response(
        new ReadableStream({
          async start(out) {
            if (req.url.includes('stuck')) {
              out.enqueue(video.subarray(0, 1000))
              return await Bun.sleep(5000)
            }
            for (let i = 0; i < 30; i++) {
              await Bun.sleep(100)
              out.enqueue(video.subarray(i * 100_000, (i + 1) * 100_000))
            }
            out.close()
          },
        }),
        { headers: { 'content-type': 'video/mp4' } },
      ),
  })
  // Answers that take over 1.5 s are given up on.
  const s2 = await startServer({
    upstream: host.url.href,
    env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1500' },
  })
  try {
    const c2 = await signIn(s2, 'full')
    const { token } = await c2.ok('tokens.create', { name: 'Agent', scope: 'draft' })
    const m = mcpClient(s2.base, token)
    const add = async (url: string) =>
      (await m('tools/call', { name: 'upload_media', arguments: { name: 'launch.mp4', url } })).body
        .result
    const ok = await add('https://videos.example/launch.mp4')
    expect(ok.isError).toBeFalsy()
    expect(ok.structuredContent.size).toBe(3_000_000)
    const stuck = await add('https://videos.example/stuck.mp4')
    expect(stuck.isError).toBe(true)
    expect(stuck.content[0].text).toContain('stopped sending for 2 s')
  } finally {
    await s2.stop()
    void host.stop(true)
  }
})

test('a file or a plan an agent was adding by link when its token was revoked is not added, and the agent is told why', async () => {
  const video = mp4(5, undefined, 2_000_000)
  // A big video that takes a few seconds to come in.
  const host = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(
        new ReadableStream({
          async start(out) {
            for (let i = 0; i < 20; i++) {
              await Bun.sleep(100)
              out.enqueue(video.subarray(i * 100_000, (i + 1) * 100_000))
            }
            out.close()
          },
        }),
        { headers: { 'content-type': 'video/mp4' } },
      ),
  })
  const s2 = await startServer({ upstream: host.url.href })
  try {
    const owner = await signIn(s2, 'full', 'Owner')
    const { token, row } = await owner.ok('tokens.create', { name: 'Rogue', scope: 'draft' })
    const m = mcpClient(s2.base, token)
    const call = m('tools/call', {
      name: 'upload_media',
      arguments: { name: 'junk.mp4', url: 'https://videos.example/junk.mp4' },
    })
    const plan = m('tools/call', {
      name: 'draft_a_plan',
      arguments: { plan: 'Text,Image\nMine,https://videos.example/junk.mp4' },
    })
    await Bun.sleep(500)
    await owner.ok('tokens.revoke', { id: row.id })
    expect((await call).body.result.isError).toBe(true)
    expect((await plan).body.result.content[0].text).toContain('No draft was added.')
    expect(await owner.ok('posts.list', {})).toEqual([])
    expect((await owner.ok('media.list')).items).toEqual([])
    // The agent is told its token no longer works, not to send one.
    expect(await m('tools/list')).toEqual({
      status: 401,
      body: { error: 'This token is wrong or was revoked. Make a new one in Settings › MCP.' },
    })
  } finally {
    await s2.stop()
    void host.stop(true)
  }
})

describe('an agent and the queue', () => {
  test('an agent listing scheduled posts also sees one going out right now', async () => {
    const m = await agent('read', 'Lister')
    up.fail['com.atproto.repo.createRecord'] = { status: 500, body: {}, hangMs: 5000, times: 1 }
    const p = await c.ok('posts.save', { channels: ['bluesky'], text: 'Going out', action: 'now' })
    await until(async () => (await c.ok('posts.get', { id: p.id })).status === 'publishing')
    const r = await call(m, 'list_posts', { status: ['scheduled'] })
    expect(JSON.parse(r.content[0].text).items.map((x: any) => x.id)).toContain(p.id)
    await waitForPost(c, p.id, 'published')
  })

  test('an agent moving a post while the queue is paused is told it waits', async () => {
    const m = await agent('write', 'Mover')
    await c.ok('settings.setQueuePaused', { paused: true })
    try {
      const at = new Date(Date.now() + 2 * 3600_000).toISOString()
      const sent = JSON.parse(
        (await call(m, 'schedule_post', { channels: ['x'], text: 'Paused one', at })).content[0]
          .text,
      )
      const later = new Date(Date.now() + 3 * 3600_000).toISOString()
      const moved = JSON.parse(
        (await call(m, 'update_post', { id: sent.id, at: later })).content[0].text,
      )
      expect(moved.note).toBe(
        'The queue is paused: this post goes out when it is resumed in the app.',
      )
      await c.ok('posts.remove', { id: sent.id })
      // Held past its time: given its own minute again, it keeps its time (not "in the past").
      const soon = JSON.parse(
        (
          await call(m, 'schedule_post', {
            channels: ['x'],
            text: 'Held one',
            at: new Date(Date.now() + 1500).toISOString(),
          })
        ).content[0].text,
      )
      await Bun.sleep(2000)
      const minute = `${soon.scheduled_at.slice(0, 16)}Z`
      const kept = await call(m, 'update_post', { id: soon.id, at: minute })
      expect(kept.isError).toBeFalsy()
      expect(kept.structuredContent.scheduled_at).toBe(soon.scheduled_at)
      await c.ok('posts.remove', { id: soon.id })
    } finally {
      await c.ok('settings.setQueuePaused', { paused: false })
    }
  })
})

describe('a batch from an agent', () => {
  let up3: ReturnType<typeof startUpstream>
  let s3: Server
  let owner: ReturnType<typeof client>
  beforeAll(async () => {
    up3 = startUpstream()
    s3 = await startServer({ upstream: up3.url })
    owner = await signIn(s3)
    await connectAll(owner)
  })
  afterAll(async () => {
    await s3.stop()
    void up3.stop()
  })
  /** A slow file by link first, then `then`: the owner acts while the file comes. */
  const batch = async (
    slow: string,
    then: { name: string; arguments: unknown },
    meanwhile: () => Promise<unknown>,
  ) => {
    const { token } = await owner.ok('tokens.create', { name: 'Batcher', scope: 'write' })
    up3.fail[`files.example/${slow}`] = { status: 0, body: null, lost: true, hangMs: 2000 }
    const answer = fetch(new URL('mcp', s3.base), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'accept': 'application/json, text/event-stream',
        'authorization': `Bearer ${token}`,
      },
      body: JSON.stringify([
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'upload_media',
            arguments: { name: slow, url: `https://files.example/${slow}` },
          },
        },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: then },
      ]),
    }).then((x) => x.json())
    await Bun.sleep(500)
    await meanwhile()
    return ((await answer) as any[])[1].result.content[0].text
  }

  test('a token revoked while a batch runs publishes nothing more from it', async () => {
    const said = await batch(
      'slow.png',
      { name: 'publish_now', arguments: { channels: ['bluesky'], text: 'After the revoke' } },
      async () => {
        const row = (await owner.ok<any[]>('tokens.list')).find((t) => t.name === 'Batcher')
        await owner.ok('tokens.revoke', { id: row.id })
      },
    )
    expect(said).toBe('This token was revoked. Make a new one in Settings › MCP.')
    const posts = await owner.ok<any[]>('posts.list', {})
    expect(posts.filter((p) => p.text === 'After the revoke')).toHaveLength(0)
  })

  test('the MCP server turned off while a batch runs does nothing more from it', async () => {
    const said = await batch(
      'slow2.png',
      { name: 'create_draft', arguments: { channels: ['bluesky'], text: 'After turning off' } },
      () => owner.ok('mcp.setEnabled', { enabled: false }),
    )
    await owner.ok('mcp.setEnabled', { enabled: true })
    expect(said).toBe('The MCP server was turned off.')
    const posts = await owner.ok<any[]>('posts.list', {})
    expect(posts.filter((p) => p.text === 'After turning off')).toHaveLength(0)
  })
})

test('an agent giving a failed post only a new time moves it as the app does: one Discord may have is not sent again', async () => {
  await connectDiscord(c)
  const writer = await agent('write', 'Mover')
  const hook = 'discord.com/api/webhooks/111/dc-secret'
  up.fail[hook] = { status: 504, body: '<html>504</html>', method: 'POST', times: 1 }
  const p = await c.ok('posts.save', { channels: ['discord'], text: 'Maybe out', action: 'now' })
  expect((await waitForPost(c, p.id, 'failed')).targets[0].error).toContain(
    'Not sure Discord got the post',
  )
  up.clear()
  const r = await call(writer, 'update_post', {
    id: p.id,
    at: new Date(Date.now() + 1500).toISOString(),
  })
  expect(r.isError).toBeFalsy()
  // Only Retry (publish_now with its id) sends it there again.
  await waitForPost(c, p.id, 'failed')
  expect(up.find((x) => x.host === 'discord.com' && x.method === 'POST')).toHaveLength(0)
  await c.ok('posts.remove', { id: p.id })
})

describe('what an agent is told', () => {
  test('a date far off is refused in words, and no tool shows an engine error', async () => {
    const reader = await agent('read', 'Far dates')
    for (const args of [{ to: '9999-12-31' }, { from: '1000-01-01' }, { to: '9999-12-31T23:59' }]) {
      const r = await call(reader, 'list_posts', args)
      expect(r.content[0].text).toMatch(
        /^Invalid arguments\. (to|from): Use an ISO 8601 date-time from 1970 to 9998/,
      )
    }
    expect((await call(reader, 'list_posts', { to: '9998-12-31' })).isError).toBeFalsy()
    // A time that is not one is told once, not also to add a time of day.
    const w = await agent('write', 'Words')
    const r = await call(w, 'schedule_post', {
      channels: ['bluesky'],
      text: 'Soon',
      at: 'tomorrow',
    })
    expect(r.content[0].text).toBe(
      'Invalid arguments. at: Use an ISO 8601 date-time from 1970 to 9998, like 2026-12-01T09:00 or 2026-12-01T09:00:00Z',
    )
  })

  test('a file an agent is adding by link is not added once MCP is turned off or the tool blocked', async () => {
    const drafter = await agent('draft', 'Late uploader')
    // The file host answers after 2 seconds.
    up.fail['files.example/dot.png'] = { status: 0, body: null, lost: true, hangMs: 2000, times: 2 }
    try {
      const off = call(drafter, 'upload_media', {
        name: 'off.png',
        url: 'https://files.example/dot.png',
      })
      await Bun.sleep(500)
      await c.ok('mcp.setEnabled', { enabled: false })
      expect((await off).content[0].text).toBe(
        'The MCP server was turned off. The file was not added.',
      )
      await c.ok('mcp.setEnabled', { enabled: true })
      const blocked = call(drafter, 'upload_media', {
        name: 'blocked.png',
        url: 'https://files.example/dot.png',
      })
      await Bun.sleep(500)
      await c.ok('mcp.setTool', { id: 'upload_media', on: false })
      expect((await blocked).content[0].text).toBe(
        'upload_media is turned off in Wingpost settings. The file was not added.',
      )
      const names = (await c.ok('media.list')).items.map((x: any) => x.name)
      expect(names).not.toContain('off.png')
      expect(names).not.toContain('blocked.png')
    } finally {
      delete up.fail['files.example/dot.png']
      await c.ok('mcp.setEnabled', { enabled: true })
      await c.ok('mcp.setTool', { id: 'upload_media', on: true })
    }
  })

  test('a file sent as data that is not base64, or sent both ways, is refused in words', async () => {
    const d = await agent('draft', 'Not base64')
    expect(
      (await call(d, 'upload_media', { name: 'p.png', data_base64: '!!!!' })).content[0].text,
    ).toBe('data_base64 is not base64. Encode the file, or pass url')
    const both = await call(d, 'upload_media', {
      name: 'p.png',
      data_base64: PNG.toString('base64'),
      url: 'https://files.example/dot.png',
    })
    expect(both.content[0].text).toBe('Send either data_base64 or url')
  })

  test('a file on the computer of the agent, too large for its words, goes to a link that takes it once', async () => {
    const d = await agent('draft', 'Own files')
    const ask = async (more: object = {}) =>
      (await call(d, 'upload_media', { name: 'launch.mp4', alt: 'A rocket', ...more }))
        .structuredContent
    const { send_to: link, how } = await ask()
    expect(link).toStartWith(`${s.base}api/upload/`)
    expect(how).toContain(`curl -T <file> "${link}"`)
    // Sent with no sign-in, as curl does. What is no photo or video is refused, and can be mended.
    const send = async (to: string, body: BodyInit) => {
      const r = await fetch(to, { method: 'PUT', body })
      return [r.status, await r.json()] as [number, any]
    }
    expect((await send(link, 'hello'))[0]).toBe(400)
    const [ok, video] = await send(link, mp4(5, undefined, 20_000_000))
    expect(ok).toBe(200)
    expect(video).toMatchObject({ name: 'launch.mp4', kind: 'video', size: 20_000_000 })
    const draft = await call(d, 'create_draft', {
      channels: ['bluesky'],
      text: 'Lift-off',
      media_ids: [video.id],
    })
    expect(draft.isError).toBeFalsy()
    const { items } = await c.ok('media.list', {})
    expect(items.find((m: any) => m.id === video.id)).toMatchObject({ alt: 'A rocket' })
    expect(await send(link, PNG)).toEqual([
      400,
      { error: 'This upload link was used, or is over an hour old. Ask for a new one.' },
    ])
    // A link handed out before the tool was turned off adds nothing.
    const { send_to: late } = await ask()
    await c.ok('mcp.setTool', { id: 'upload_media', on: false })
    const [no, why] = await send(late, PNG)
    await c.ok('mcp.setTool', { id: 'upload_media', on: true })
    expect([no, why.error]).toEqual([
      400,
      'upload_media is turned off in Wingpost settings. The file was not added.',
    ])
    // The link is nowhere to be read later.
    expect(JSON.stringify(await c.ok('audit.list', {}))).not.toContain('api/upload')
  })

  test("an agent's reply answers the comment it read, and leaves a newer one unread", async () => {
    const root = post.targets.find((t: any) => t.channelId === 'bluesky').remoteId
    const reply = (n: number, text: string) => {
      const at = new Date(Date.now() + n).toISOString()
      return {
        uri: `at://did:plc:ann/app.bsky.feed.post/q${n}`,
        cid: `qc${n}`,
        reason: 'reply',
        indexedAt: at,
        author: { did: 'did:plc:ann', handle: 'ann.bsky.social', displayName: 'Ann' },
        record: {
          text,
          createdAt: at,
          reply: { root: { uri: root, cid: 'cid1' }, parent: { uri: root, cid: 'cid1' } },
        },
      }
    }
    up.state.bskyNotifications = [reply(1, 'When is it out?')]
    await c.ok('inbox.sync')
    const w = await agent('write', 'Answerer')
    const t = (await call(w, 'read_inbox', {})).structuredContent.items.find(
      (x: any) => x.author === 'Ann',
    )
    // Ann asks something else before the agent's answer goes.
    up.state.bskyNotifications = [reply(2, 'Is it free?')]
    await c.ok('inbox.sync')
    expect(
      (
        await call(w, 'reply_to_comment', {
          thread_key: t.thread_key,
          last_read: 'nope',
          text: 'Hi',
        })
      ).content[0].text,
    ).toBe('last_read is not a message in this conversation. Read it again.')
    up.clear()
    const r = await call(w, 'reply_to_comment', {
      thread_key: t.thread_key,
      last_read: t.messages.at(-1).id,
      text: 'It is out Monday.',
    })
    expect(r.isError).toBeFalsy()
    const sent = up.find((x) => x.path.endsWith('createRecord'))[0].body.record
    expect(sent.reply.parent.uri).toBe('at://did:plc:ann/app.bsky.feed.post/q1')
    const now = (await c.ok('inbox.threads', {})).threads.find((x: any) => x.key === t.thread_key)
    expect(now.unread).toBe(true)
  })

  test('an agent puts a typo right in a post that is out, where the platform allows it', async () => {
    const w = await agent('write', 'Typo fixer')
    const chans = (await call(w, 'list_channels', {})).structuredContent.items
    const can = (id: string) => chans.find((x: any) => x.id === id).can_edit_published
    expect([can('x'), can('facebook')]).toEqual([undefined, true])
    const p = await c.ok('posts.save', {
      channels: ['x', 'facebook'],
      text: 'Agnets welcome',
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    const fix = { id: p.id, channels: ['x', 'facebook'], text: 'Agents welcome' }
    const drafter = await agent('draft', 'Draft typo fixer')
    expect((await call(drafter, 'edit_published_post', fix)).content[0].text).toContain(
      'needs Write access',
    )
    const { structuredContent: r } = await call(w, 'edit_published_post', fix)
    expect(r).toMatchObject({
      status: 'published',
      text: 'Agents welcome',
      overrides: { x: 'Agnets welcome' },
      failed: [{ name: 'X', error: 'X does not let Wingpost change a post.' }],
    })
    expect(up.state.edits.at(-1)).toMatchObject({ on: 'facebook', text: 'Agents welcome' })
    const [log] = await c.ok<any[]>('audit.list', { action: 'post.reword' })
    expect(log.actor).toContain('Typo fixer')
  })

  test('update_post with nothing to change changes nothing, and says so', async () => {
    const w = await agent('write', 'No-op')
    const p = (
      await call(w, 'schedule_post', {
        channels: ['bluesky'],
        text: 'Same',
        at: '2032-01-05T09:00Z',
      })
    ).structuredContent
    const before = (await c.ok('audit.list', { q: 'Same' })).length
    expect((await call(w, 'update_post', { id: p.id })).content[0].text).toBe(
      'Nothing to change. Name what to change, or a new time with at.',
    )
    expect(await c.ok('audit.list', { q: 'Same' })).toHaveLength(before)
    await call(w, 'delete_post', { id: p.id })
  })
})

describe('what an agent client is told about its messages', () => {
  const token = async (scope: string, name: string) =>
    (await c.ok('tokens.create', { name, scope })).token as string
  /** A raw POST to the MCP endpoint, as an agent's client sends it. */
  const send = async (t: string, body: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(new URL('mcp', s.base), {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${t}`,
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
    })
    const text = await r.text()
    return { status: r.status, body: text ? JSON.parse(text) : null }
  }

  test('a client speaking a protocol version this server does not know is turned away', async () => {
    const t = await token('read', 'Future client')
    const r = await send(
      t,
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { 'mcp-protocol-version': '1999-01-01' },
    )
    // Said in the way a client can act on: the versions to use instead.
    expect([r.status, r.body.id, r.body.error.code]).toEqual([400, 1, -32022])
    expect(r.body.error.data).toEqual({
      supported: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'],
      requested: '1999-01-01',
    })
    // Sent empty is sent, and not one it knows.
    const empty = await send(
      t,
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { 'mcp-protocol-version': '' },
    )
    expect(empty.status).toBe(400)
    const ok = await send(
      t,
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { 'mcp-protocol-version': '2025-03-26' },
    )
    expect(ok.status).toBe(200)
  })

  test('a message with no id and no method is told so, not met with silence', async () => {
    const t = await token('read', 'Broken client')
    for (const body of [
      { jsonrpc: '2.0', method: 1, params: 'bar' },
      { jsonrpc: '2.0' },
      { jsonrpc: '2.0', params: { name: 'list_posts' } },
    ]) {
      const r = await send(t, body)
      expect([r.status, r.body?.id, r.body?.error?.code]).toEqual([200, null, -32600])
    }
  })

  test("a client's answer to the server is accepted without a reply", async () => {
    const t = await token('read', 'Answering client')
    const r = await send(t, { jsonrpc: '2.0', id: 7, result: {} })
    expect([r.status, r.body]).toEqual([202, null])
  })

  test('an agent using the official MCP client works with or without the 2026 protocol', async () => {
    const t = await token('read', 'Official client')
    for (const mode of ['auto', 'legacy', { pin: '2026-07-28' }] as const) {
      const sent: string[] = []
      const transport = new StreamableHTTPClientTransport(new URL('mcp', s.base), {
        requestInit: { headers: { authorization: `Bearer ${t}` } },
        fetch: async (url, init) => {
          if (typeof init?.body === 'string') sent.push(JSON.parse(init.body).method)
          return fetch(url, init)
        },
      })
      const m = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode } })
      await m.connect(transport)
      expect((await m.listTools()).tools.map((x) => x.name)).toContain('list_posts')
      const r = await m.callTool({ name: 'list_posts', arguments: { limit: 1 } })
      expect(r.isError).toBeFalsy()
      // Above Read access: refused as a tool result the agent can read.
      const no = await m.callTool({ name: 'create_draft', arguments: { text: 'x' } })
      expect(no.isError).toBe(true)
      await m.close()
      // The 2026 way has no handshake; the older one starts with it.
      expect(sent.includes('initialize')).toBe(mode === 'legacy')
    }
  })

  test('a 2026 client is told plainly what is wrong with a request', async () => {
    const t = await token('read', '2026 client')
    const meta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
    }
    const ask = (body: any, headers: Record<string, string> = {}) =>
      send(
        t,
        { jsonrpc: '2.0', id: 3, ...body },
        { 'mcp-protocol-version': '2026-07-28', 'mcp-method': body.method, ...headers },
      )
    const list = await ask({ method: 'tools/list', params: { _meta: meta } })
    expect(list.status).toBe(200)
    expect(list.body.result).toMatchObject({
      resultType: 'complete',
      ttlMs: 60_000,
      // The list depends on the token, so it is never shared between tokens.
      cacheScope: 'private',
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'wingpost' } },
    })
    const found = await ask({ method: 'server/discover', params: { _meta: meta } })
    expect(found.body.result.supportedVersions[0]).toBe('2026-07-28')
    expect(found.body.result.instructions).toEndWith('This token has read access.')

    const code = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]
    // The headers must say what the body says.
    const call = {
      method: 'tools/call',
      params: { name: 'list_posts', arguments: {}, _meta: meta },
    }
    expect(code(await ask(call, { 'mcp-name': 'delete_post' }))).toEqual([400, -32020])
    expect(code(await ask(call))).toEqual([400, -32020])
    expect(code(await ask(call, { 'mcp-name': 'list_posts' }))).toEqual([200, undefined])
    const prompt = { method: 'prompts/get', params: { name: 'what_worked', _meta: meta } }
    expect(code(await ask(prompt))).toEqual([400, -32020])
    expect(code(await ask(prompt, { 'mcp-name': 'what_worked' }))).toEqual([200, undefined])
    const page = {
      method: 'resources/read',
      params: { uri: 'ui://wingpost/post/old', _meta: meta },
    }
    expect(code(await ask(page, { 'mcp-name': 'ui://wingpost/other' }))).toEqual([400, -32020])
    expect(code(await ask(page, { 'mcp-name': page.params.uri }))).toEqual([200, undefined])
    // A name sent in base64, as clients do for one that is not plain ASCII.
    const b64 = `=?base64?${btoa('list_posts')}?=`
    expect(code(await ask(call, { 'mcp-name': b64 }))).toEqual([200, undefined])
    expect(code(await ask(call, { 'mcp-method': 'tools/list', 'mcp-name': 'list_posts' }))).toEqual(
      [400, -32020],
    )
    const older = { ...meta, 'io.modelcontextprotocol/protocolVersion': '2025-11-25' }
    expect(code(await ask({ method: 'tools/list', params: { _meta: older } }))).toEqual([
      400, -32020,
    ])
    // Its version and capabilities come with every request.
    expect(code(await ask({ method: 'tools/list' }))).toEqual([400, -32602])
    // Codex asks any server that has resources.
    const templates = { method: 'resources/templates/list', params: { _meta: meta } }
    expect((await ask(templates)).body.result.resourceTemplates).toEqual([])
    // Claude still asks whether the server is there.
    expect(code(await ask({ method: 'ping', params: { _meta: meta } }))).toEqual([200, undefined])
    // There is no handshake in the 2026 protocol.
    for (const method of ['initialize', 'resources/subscribe'])
      expect(code(await ask({ method, params: { _meta: meta } }))).toEqual([404, -32601])
    // One message per request.
    const many = await send(
      t,
      [{ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: meta } }],
      {
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/list',
      },
    )
    expect(code(many)).toEqual([400, -32600])
    const headers = { 'mcp-protocol-version': '2026-07-28' }
    for (const body of ['hello', null, { jsonrpc: '2.0' }])
      expect(code(await send(t, body, headers))).toEqual([400, -32600])
    // A notification needs no answer.
    const told = { jsonrpc: '2.0', method: 'notifications/cancelled' }
    expect(await send(t, told, headers)).toEqual({ status: 202, body: null })
  })

  test('an assistant lists ready-made asks, those its access is enough for', async () => {
    const reader = await agent('read', 'Reads the asks')
    const writer = await agent('draft', 'Writes from the asks')
    const titles = async (m: Agent) =>
      (await m('prompts/list')).body.result.prompts.map((p: any) => p.title)
    expect(await titles(reader)).toEqual(['What worked?', 'Connect an account'])
    expect(await titles(writer)).toEqual([
      'Plan my week',
      'Plan a launch',
      'Make drafts of my plan',
      'Turn this into a post',
      'A week of posts from one article',
      'Answer my inbox',
      'What worked?',
      'Describe my photos',
      'Sort my photos',
      'Connect an account',
    ])
    const get = async (m: Agent, name: string, args?: object) => {
      const { result, error } = (await m('prompts/get', { name, arguments: args })).body
      return result ? result.messages[0].content.text : error.message
    }
    // What the person adds comes at the end; what is needed is asked for.
    expect(await get(writer, 'plan_week')).toEndWith('(show_posts).')
    expect(await get(writer, 'plan_week', { news: 'A sale' })).toEndWith('New this week:\nA sale')
    expect(await get(writer, 'turn_into_posts')).toBe('Missing argument: source')
    expect(await get(reader, 'plan_week')).toBe('Unknown prompt: plan_week')
    // Every tool they name is one there is.
    const tools = (await writer('tools/list')).body.result.tools.map((t: any) => t.name)
    for (const p of (await writer('prompts/list')).body.result.prompts) {
      const text = await get(writer, p.name, { source: 'https://example.com' })
      const named = text.match(/\b[a-z]+_[a-z_]+\b/g)
      expect(named).not.toBeEmpty()
      expect(tools).toEqual(expect.arrayContaining(named))
    }
  })

  test('an assistant can take you through connecting an account, with the values to copy', async () => {
    const m = await agent('read', 'Helps to connect')
    const how = async (platform?: string) =>
      (await call(m, 'how_to_connect', { platform })).structuredContent
    const { at, platforms } = await how()
    expect(at).toBe(`${s.base}settings/channels`)
    const named = (id: string) => platforms.find((p: any) => p.platform === id)
    expect(named('instagram-fb')).toMatchObject({ needs: 'a developer app of their own' })
    expect(named('bluesky').needs).toBeUndefined()
    const sky = await how('bluesky')
    expect(sky.fields.slice(0, 2)).toEqual(['Handle', 'App password'])
    expect(sky.steps[0].link).toBe('https://bsky.app/settings/app-passwords')
    // This server is not on https, which X does not mind and Instagram does.
    const copied = (g: any) => g.steps.find((x: any) => x.copy?.label.includes('Redirect'))?.copy
    expect((await how('x')).without_https).toBeUndefined()
    const insta = await how('instagram-fb')
    expect(insta.without_https).toContain('its address is then pasted in Settings › Channels')
    expect(insta.instead_of_a_sign_in_it_says).toContain('“URL Blocked”')
    expect(insta.fields.at(-1)).toBe('Configuration ID (if your app has one)')
    await c.ok('settings.savePublicUrl', { url: 'https://wing.example' })
    const open = await how('instagram-fb')
    expect(open.without_https).toBeUndefined()
    expect(copied(open).value).toBe('https://wing.example/oauth/instagram-fb/callback')
    // The keys someone saved are not in it.
    const said = JSON.stringify(await how('x'))
    for (const key of Object.values(X_KEYS)) expect(said).not.toContain(key)
    await c.ok('settings.savePublicUrl', { url: s.base })
    const wrong = await call(m, 'how_to_connect', { platform: 'tiktok' })
    expect(wrong.content[0].text).toStartWith('Unknown platform.')
  })

  test('the recent activity in Settings › MCP never shows half an emoji', async () => {
    const m = await agent('draft', 'Emoji agent')
    // The 80th character of the text is the first half of 🎉.
    const d = await call(m, 'create_draft', {
      channels: ['bluesky'],
      text: `${'a'.repeat(79)}🎉 launch`,
    })
    expect(d.isError).toBeFalsy()
    const note = (await c.ok('mcp.state')).activity.find(
      (a: any) => a.tool === 'create_draft' && a.ok,
    ).note as string
    expect(note).toStartWith('bluesky: aaa')
    expect([note.isWellFormed(), note.includes('�')]).toEqual([true, false])
  })
})

describe('an agent with replies, files and a paused queue', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Awaited<ReturnType<typeof signIn>>
  let root: string

  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    const p = await c.ok('posts.save', { channels: ['bluesky'], text: 'Launch', action: 'now' })
    const post = await waitForPost(c, p.id, 'published')
    root = post.targets.find((t: any) => t.channelId === 'bluesky').remoteId
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  const agent = async (scope: string, name: string) =>
    mcpClient(s.base, (await c.ok('tokens.create', { name, scope })).token)
  type Agent = Awaited<ReturnType<typeof agent>>
  const call = async (m: Agent, name: string, args: unknown) =>
    (await m('tools/call', { name, arguments: args })).body.result

  let n = 0
  /** A Bluesky reply to the launch post from `who`, dated `offsetMs` from now. */
  const reply = (who: string, text: string, offsetMs = ++n * 1000) => {
    const at = new Date(Date.now() + offsetMs).toISOString()
    n++
    return {
      uri: `at://did:plc:${who}/app.bsky.feed.post/h${n}`,
      cid: `hc${n}`,
      reason: 'reply',
      indexedAt: at,
      author: { did: `did:plc:${who}`, handle: `${who}.bsky.social`, displayName: who },
      record: {
        text,
        createdAt: at,
        reply: { root: { uri: root, cid: 'cid1' }, parent: { uri: root, cid: 'cid1' } },
      },
    }
  }

  describe('an agent in the inbox', () => {
    test('an agent that answers a conversation it read in full leaves nothing in it unread, also a comment that came in late', async () => {
      up.state.bskyNotifications = [reply('ann', 'When is it out?', 0)]
      await c.ok('inbox.sync')
      // Ann's second comment reaches us later, dated a minute before her first.
      up.state.bskyNotifications = [reply('ann', 'Also, is it free?', -60_000)]
      await c.ok('inbox.sync')
      const w = await agent('write', 'Answerer')
      const t = (await call(w, 'read_inbox', {})).structuredContent.items.find(
        (x: any) => x.author === 'ann',
      )
      // The agent was shown both comments.
      expect(t.messages.map((m: any) => m.text)).toEqual(['Also, is it free?', 'When is it out?'])
      const r = await call(w, 'reply_to_comment', {
        thread_key: t.thread_key,
        last_read: t.last_read,
        text: 'Monday, and yes.',
      })
      expect(r.isError).toBeFalsy()
      // Nothing came in since the agent read it: the conversation is answered and read.
      const now = (await c.ok('inbox.threads', {})).threads.find((x: any) => x.key === t.thread_key)
      expect(now.unread).toBe(false)
    })

    test('an agent reading the inbox a page at a time sees each conversation once, also when an older one gets a new comment meanwhile', async () => {
      // Only these three conversations are open.
      for (const { key } of (await c.ok('inbox.threads', {})).threads)
        await c.ok('inbox.setDone', { key, done: true })
      up.state.bskyNotifications = [reply('bob', 'b1'), reply('cy', 'c1'), reply('dee', 'd1')]
      await c.ok('inbox.sync')
      const w = await agent('read', 'Inbox reader')
      const page = async (after?: string) =>
        (await call(w, 'read_inbox', { limit: 1, ...(after && { after }) })).structuredContent
      const seen: string[] = []
      let p = await page()
      seen.push(...p.items.map((x: any) => x.author))
      // Bob, the oldest, writes again while the agent pages through: his moves to the top.
      up.state.bskyNotifications = [reply('bob', 'again')]
      await c.ok('inbox.sync')
      while (p.next) {
        p = await page(p.next)
        seen.push(...p.items.map((x: any) => x.author))
      }
      // Each of the others once, none twice; Bob's is first when the agent reads from the top again.
      expect(seen).toEqual(['dee', 'cy'])
      expect((await page()).items[0].author).toBe('bob')
    })
  })

  describe('an agent adding files and sending posts', () => {
    test('an agent that sends an empty data_base64 next to a link gets the file from the link', async () => {
      const w = await agent('draft', 'Filler')
      const r = await call(w, 'upload_media', {
        name: 'dot.png',
        data_base64: '',
        url: 'https://files.example/dot.png',
      })
      expect(r.content[0].text).not.toBe('dot.png is empty.')
      expect(r.isError).toBeFalsy()
      expect(r.structuredContent.kind).toBe('image')
    })

    test('an agent sending a post again after it went out is not told it waits for the paused queue', async () => {
      const w = await agent('write', 'Retrier')
      const key = 'launch-post-0001-abcd'
      const p = await call(w, 'publish_now', { channels: ['bluesky'], text: 'Out now', key })
      await waitForPost(c, p.structuredContent.id, 'published')
      await c.ok('settings.setQueuePaused', { paused: true })
      try {
        // Its first answer was lost: the agent sends the same call again.
        const again = await call(w, 'publish_now', { channels: ['bluesky'], text: 'Out now', key })
        expect(again.structuredContent.status).toBe('published')
        expect(again.structuredContent.note).toBeUndefined()
      } finally {
        await c.ok('settings.setQueuePaused', { paused: false })
      }
    })
  })
})

test('your phone hears once what an AI assistant wrote for you to look over', async () => {
  const up2 = startUpstream()
  // How long it waits for the assistant to finish: 30 seconds for people.
  const s2 = await startServer({ upstream: up2.url, env: { WINGPOST_RETRY_BASE_MS: '1500' } })
  try {
    const c2 = await signIn(s2)
    await connectAll(c2)
    const p = await c2.ok('posts.save', { channels: ['x'], text: 'New menu', action: 'now' })
    up2.state.xMentions = [
      {
        id: '6001',
        text: 'Is there a vegan dish?',
        author_id: '7',
        conversation_id: (await waitForPost(c2, p.id, 'published')).targets[0].remoteId,
        created_at: new Date().toISOString(),
      },
    ]
    await c2.ok('inbox.sync')
    const { token } = await c2.ok('tokens.create', { name: 'Claude', scope: 'write' })
    const m = mcpClient(s2.base, token)
    const phone = phoneKeys()
    await c2.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
    const heard = async () => {
      up2.clear()
      const sent = await until(async () => {
        const x = up2.find((x) => x.path === '/phone')
        return x.length > 0 && x
      })
      await Bun.sleep(2000)
      expect(sent).toHaveLength(1)
      return phone.read(sent[0].body)
    }
    const write = async (text: string) =>
      (await call(m, 'create_draft', { channels: ['x'], text })).structuredContent

    const one = await write('Soup of the day')
    expect(await heard()).toMatchObject({
      title: 'Claude wrote a draft',
      body: 'Soup of the day',
      url: one.review_url,
    })
    // Several in a row are one notification. One it scheduled itself needs no look.
    await write('Monday')
    await write('Tuesday')
    const { id } = await write('Wednesday')
    await call(m, 'schedule_post', { id })
    const [t] = (await call(m, 'read_inbox', {})).structuredContent.items
    const reply = { thread_key: t.thread_key, last_read: t.last_read, text: 'Yes, three!' }
    expect((await call(m, 'draft_reply', reply)).isError).toBeFalsy()
    expect(await heard()).toMatchObject({
      title: 'Claude wrote 2 drafts and a reply',
      body: 'Look them over, then send them.',
      url: `${s2.base}queue?filter=draft`,
    })
    await call(m, 'draft_reply', { ...reply, text: 'Yes, four!' })
    expect(await heard()).toMatchObject({
      title: 'Claude wrote a reply',
      url: `${s2.base}inbox?c=${encodeURIComponent(t.thread_key)}`,
    })
  } finally {
    await s2.stop()
    void up2.stop()
  }
})
