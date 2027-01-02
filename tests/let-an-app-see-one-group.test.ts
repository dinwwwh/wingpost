// An AI app for one client: it sees the channels of one group, and cannot touch the others.
import { beforeAll, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  cutOff,
  mcpClient,
  runCli,
  signIn,
  startServer,
  tmp,
  waitForPost,
} from './harness'

openBrowser()
let c: Client
let token: { token: string; row: { id: string } }

/** A tool's answer, or the words it was refused with. */
const asking =
  (base: string, key: string) =>
  async (name: string, args: object = {}) => {
    const { result } = (await mcpClient(base, key)('tools/call', { name, arguments: args })).body
    return result.isError ? (result.content[0].text as string) : result.structuredContent
  }
const ONLY = 'This app is only for the channels of the group Bakery.'

beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
  await connectAll(c)
  await c.ok('groups.save', { name: 'Bakery', channels: ['x'], notes: 'Warm.' })
  await c.ok('groups.save', { name: 'Florist', channels: ['bluesky'], notes: 'Calm.' })
})

test('you pick the group in Settings › MCP, on a phone too', async () => {
  token = await c.ok('tokens.create', { name: 'Bakery’s Claude', scope: 'full' })
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'full', 'Desk')
  await page.goto(new URL('settings/mcp', s.base).href)
  const pick = page.getByLabel('Channels Bakery’s Claude sees')
  await pick.selectOption({ label: 'Only Bakery' })
  await see(page.locator('.toast'), 'Saved')
  await shot(page, 'app-for-one-group')
  await page.setViewportSize({ width: 390, height: 844 })
  expect(await cutOff(page, 390)).toEqual([])
  await shot(page, 'app-for-one-group-phone')
  expect((await c.ok('audit.list', { action: 'token.group' }))[0].summary).toBe(
    'Set the MCP token “Bakery’s Claude” to see only the group Bakery',
  )
  await page.close()
  // Not from a device with less access than the app has.
  const write = await signIn(s, 'write', 'Phone')
  expect(await write.err('mcp.limit', { id: token.row.id })).toContain('needs a Full session')
})

test('it sees that group, its channels, its posts and its replies, and nothing of the others', async () => {
  const say = (channels: string[], text: string) =>
    c.ok('posts.save', { channels, text, action: 'now' })
  const mine = await say(['x'], 'Fresh bread')
  const theirs = await say(['bluesky'], 'Fresh tulips')
  const { targets } = await waitForPost(c, mine.id, 'published')
  await waitForPost(c, theirs.id, 'published')
  up.state.xMentions = [
    {
      id: '960',
      text: 'Yum',
      author_id: '7',
      conversation_id: targets[0].remoteId,
      created_at: new Date().toISOString(),
    },
  ]
  await c.ok('inbox.sync')

  const ask = asking(s.base, token.token)
  const channels = await ask('list_channels')
  expect(channels.items.map((x: any) => x.id)).toEqual(['x'])
  expect(channels.how_to_write_by_group).toEqual([
    { group: 'Bakery', channels: ['x'], how_to_write: 'Warm.' },
  ])
  expect((await ask('list_groups')).items.map((g: any) => g.name)).toEqual(['Bakery'])
  expect((await ask('list_posts')).items.map((p: any) => p.text)).toEqual(['Fresh bread'])
  expect(JSON.stringify(await ask('get_analytics'))).not.toContain('bluesky')
  expect(JSON.stringify(await ask('read_inbox'))).toContain('Yum')
  const start = await mcpClient(s.base, token.token)('initialize', {
    protocolVersion: '2025-06-18',
  })
  expect(start.body.result.instructions).toContain('You see the channels of one group only')

  const florist = (await c.ok('state')).groups.find((g: any) => g.name === 'Florist').id
  for (const [tool, args] of [
    ['list_posts', { channel: 'bluesky' }],
    ['list_posts', { group: florist }],
    ['read_inbox', { post: theirs.id }],
    ['get_analytics', { post_id: theirs.id }],
    ['show_posts', { ids: [mine.id, theirs.id] }],
    ['share_preview', { group: florist }],
    ['create_draft', { channels: ['x', 'bluesky'], text: 'Both' }],
    ['publish_now', { channels: ['bluesky'], text: 'Wrong client' }],
    ['delete_post', { id: theirs.id }],
    ['label_posts', { ids: [theirs.id], add: ['Mine'] }],
    ['change_posts', { ids: [theirs.id], do: 'to_drafts' }],
  ] as const)
    expect([tool, await ask(tool, args)]).toEqual([tool, ONLY])

  // A plan that also names the other client: nothing of it goes there.
  const plan = (await ask('draft_a_plan', {
    plan: 'Date,Channel,Text\n2031-03-01,"X, Bluesky",Spring rolls\n2031-03-02,Bluesky,Spring tulips',
  })) as { drafts: { id: string; channels: string[] }[] }
  expect(plan.drafts.map((d) => d.channels)).toEqual([['x'], []])
  expect(await ask('draft_a_plan', { plan: 'Text\nHi', channels: ['bluesky'] })).toBe(ONLY)
  for (const { id } of plan.drafts) await c.ok('posts.remove', { id })

  // Its own it writes, changes and deletes.
  const draft = await ask('create_draft', { channels: ['x'], text: 'Rolls' })
  expect(await ask('update_post', { id: draft.id, channels: ['bluesky'] })).toBe(ONLY)
  expect((await ask('update_post', { id: draft.id, text: 'Warm rolls' })).text).toBe('Warm rolls')
  // One that also goes to the other client it reads, and leaves alone.
  const both = await c.ok('posts.save', {
    channels: ['x', 'bluesky'],
    text: 'Happy new year',
    action: 'draft',
  })
  expect(JSON.stringify(await ask('list_posts'))).toContain('Happy new year')
  expect(await ask('update_post', { id: both.id, text: 'Hi' })).toBe(ONLY)
  expect((await ask('delete_post', { id: draft.id })).was.text).toBe('Warm rolls')
})

test('it hears nothing of your own calendar', async () => {
  const today = new Date().toISOString().slice(0, 10)
  up.state.feeds['/me.ics'] =
    `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART;VALUE=DATE:${today.replaceAll('-', '')}\r\nSUMMARY:Dentist\r\nEND:VEVENT\r\nEND:VCALENDAR`
  await c.ok('otherCalendars.add', { url: 'https://files.example/me.ics' })
  const mine = await c.ok('tokens.create', { name: 'My Claude', scope: 'read' })
  for (const more of [{}, { channel: 'x' }]) {
    const days = { from: today, to: today, ...more }
    expect((await asking(s.base, mine.token)('list_posts', days)).also_on).toHaveLength(1)
    const said = await asking(s.base, token.token)('list_posts', days)
    expect(said.items).toBeArray()
    expect(said).not.toHaveProperty('also_on')
  }
})

test('it never sees more by itself: not after a restore, nor once its group is deleted', async () => {
  const other = await startServer({ upstream: up.url })
  const o = await signIn(other, 'full', 'Laptop')
  await connectAll(o)
  const g = await o.ok('groups.save', { name: 'Bakery', channels: ['x'] })
  const made = await o.ok('tokens.create', { name: 'Claude', scope: 'read' })
  const file = `${tmp('wp-one-group')}/before.tar`
  expect((await runCli(other.dataDir, 'backup', file)).code).toBe(0)
  await o.ok('mcp.limit', { id: made.row.id, group: g.id })
  await other.stop()
  expect((await runCli(other.dataDir, 'restore', file)).code).toBe(0)
  const again = await startServer({ dataDir: other.dataDir, upstream: up.url })
  try {
    const ask = asking(again.base, made.token)
    expect((await ask('list_channels')).items.map((x: any) => x.id)).toEqual(['x'])
    const now = await signIn(again, 'full', 'Laptop')
    await now.ok('groups.remove', { id: g.id })
    expect(await ask('list_channels')).toContain('was deleted')
    await now.ok('mcp.limit', { id: made.row.id })
    expect((await ask('list_channels')).items.length).toBeGreaterThan(1)
    expect((await now.ok('audit.list', { action: 'token.group' }))[0].summary).toBe(
      'Set the MCP token “Claude” to see every channel',
    )
  } finally {
    await again.stop()
  }
})
