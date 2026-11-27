import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import {
  connectAll,
  mcpClient,
  type Server,
  signIn,
  startServer,
  until,
  waitForPost,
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

const remote = (ch: string) => post.targets.find((t: any) => t.channelId === ch).remoteId
describe('AI agents over MCP', () => {
  test('an agent can add media by link, from public addresses only', async () => {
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
    // Agents see which files no post uses yet.
    const files = await agent('tools/call', { name: 'list_media', arguments: {} })
    expect(
      files.body.result.structuredContent.items.find(
        (m: any) => m.id === gif.body.result.structuredContent.id,
      ).used,
    ).toBe(0)
    // Nothing private was ever asked for.
    expect(up.find((x) => x.host !== 'files.example').map((x) => x.host)).toEqual([])
    // Each request went to the address that was checked, not a fresh lookup of the name.
    expect(new Set(up.find((x) => x.host === 'files.example').map((x) => x.addr))).toEqual(
      new Set(['203.0.113.10']),
    )
  })

  test('an agent gets only the tools its access and your switches allow', async () => {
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
    expect(denied.content[0].text).toBe('Draft access can only change drafts.')
    const edited = await call(writer, 'update_post', { id, text: 'Agent edited' })
    expect(edited.structuredContent).toMatchObject({
      text: 'Agent edited',
      status: 'scheduled',
      scheduled_at: at.toISOString(),
    })
    // An edit keeps what it does not name, like the text written for one channel.
    const d = await call(drafter, 'create_draft', {
      channels: ['x', 'bluesky'],
      text: 'Draft one',
      overrides: { bluesky: 'Draft for Bluesky' },
    })
    const d2 = await call(drafter, 'update_post', { id: d.structuredContent.id, text: 'Draft two' })
    expect(d2.structuredContent).toMatchObject({ text: 'Draft two', status: 'draft' })
    expect((await c.ok('posts.get', { id: d2.structuredContent.id })).overrides).toEqual({
      bluesky: 'Draft for Bluesky',
    })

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
    const said = (await c.ok('audit.list', { q: 'Soon!' }))[0]
    expect(said.actor).toBe('Token “Writer” (Write)')
    expect(said.summary).toBe('Replied to Gus on Facebook: “Soon!”')
    // Agents read each conversation whole.
    const read = await call(writer, 'read_inbox', {})
    const convo = read.structuredContent.items.find((t: any) => t.key === gus.key)
    expect(convo.messages.map((m: any) => m.text)).toEqual(['Any docs?', 'Soon!'])
  })
})
