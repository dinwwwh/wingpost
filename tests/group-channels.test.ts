import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, connectAll, mcpClient, signIn, until, waitForPost } from './harness'

openBrowser()
let c: Client

beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
})

const draft = (channels: string[], text: string) =>
  c.ok('posts.save', { channels, text, action: 'draft' })

describe('channel groups', () => {
  test('a group lists its channels, and Calendar and Queue can show only its posts', async () => {
    const g = await c.ok('groups.save', { name: 'Clients', channels: ['facebook', 'x', 'x'] })
    // Channels come in the order Settings › Channels lists them, once each.
    expect(g).toMatchObject({ name: 'Clients', channels: ['x', 'facebook'] })
    expect((await c.ok('state')).groups).toEqual([g])

    await draft(['x'], 'For clients on X')
    await draft(['bluesky'], 'Only on Bluesky')
    await draft(['facebook', 'bluesky'], 'Facebook and Bluesky')
    // Show posts for a group sends its channels.
    const texts = async (channels?: string[]) =>
      (await c.ok<any[]>('posts.list', { channels }))
        .map((p) => p.text)
        .toSorted((a: string, b: string) => a.localeCompare(b))
    expect(await texts(g.channels)).toEqual(['Facebook and Bluesky', 'For clients on X'])
    expect(await texts(['x'])).toEqual(['For clients on X'])
    expect(await texts()).toHaveLength(3)
    expect((await c.ok('posts.counts', { channels: g.channels })).draft).toBe(2)
    expect((await c.ok('state')).counts.draft).toBe(3)

    // Rename and change channels.
    const g2 = await c.ok('groups.save', { id: g.id, name: 'Clients A', channels: ['bluesky'] })
    expect(g2).toMatchObject({ id: g.id, name: 'Clients A', channels: ['bluesky'] })
    // A form left open on another device sends only what it changed: the rest stays.
    expect(await c.ok('groups.save', { id: g.id, name: 'Clients A' })).toEqual(g2)
    expect(await c.ok('groups.save', { id: g.id, channels: ['bluesky'] })).toEqual(g2)
    expect(await texts(g2.channels)).toEqual(['Facebook and Bluesky', 'Only on Bluesky'])

    const log = (await c.ok<any[]>('audit.list', { q: 'group' })).map((e) => e.summary)
    expect(log).toEqual([
      'Renamed the group Clients to Clients A. Set the group Clients A to Bluesky',
      'Made the group Clients: X and Facebook',
    ])

    await c.ok('groups.remove', { id: g.id })
    expect((await c.ok('state')).groups).toEqual([])
    expect((await c.ok<any[]>('audit.list', { q: 'group' }))[0].summary).toBe(
      'Deleted the group Clients A',
    )
    // A deleted group cannot be changed or deleted again.
    expect(await c.err('groups.save', { id: g.id, name: 'Back', channels: ['x'] })).toBe(
      '404 Group not found',
    )
    expect(await c.err('groups.remove', { id: g.id })).toBe('404 Group not found')
    // The posts stay.
    expect(await texts()).toHaveLength(3)
  })

  test('a group needs a name of its own and at least one real channel', async () => {
    await c.ok('groups.save', { name: 'Shop', channels: ['x'] })
    expect(await c.err('groups.save', { name: '  ', channels: ['x'] })).toBe(
      '400 Give the group a name.',
    )
    // A group may hold as many channels as a post may go to; limits read plainly.
    expect(await c.err('groups.save', { name: 'All', channels: Array(101).fill('x') })).toBe(
      '400 A group holds at most 100 channels.',
    )
    expect(await c.err('groups.save', { name: 'a'.repeat(41), channels: ['x'] })).toBe(
      '400 Too long: at most 40 characters.',
    )
    expect(await c.err('groups.save', { name: 'shop', channels: ['x'] })).toBe(
      '409 There is already a group called shop.',
    )
    expect(await c.err('groups.save', { name: 'Empty', channels: [] })).toBe(
      '400 Pick at least one channel.',
    )
    expect(await c.err('groups.save', { name: 'Ghost', channels: ['myspace'] })).toBe(
      '404 No channel called myspace.',
    )
  })

  test('a removed account leaves its groups, and a group left empty goes too', async () => {
    const ch = await c.ok('channels.add', { platform: 'bluesky' })
    const g = await c.ok('groups.save', { name: 'Two Blueskies', channels: ['bluesky', ch.id] })
    const only = await c.ok('groups.save', { name: 'Just the new one', channels: [ch.id] })
    expect(g.channels).toEqual(['bluesky', ch.id])
    await c.ok('channels.remove', { id: ch.id })
    const left = (await c.ok('state')).groups
    expect(left.find((x: any) => x.id === g.id).channels).toEqual(['bluesky'])
    expect(left.some((x: any) => x.id === only.id)).toBe(false)
    const said = (await c.ok('audit.list', { q: 'no accounts' })).map((e: any) => e.summary)
    expect(said).toContain('Deleted the group Just the new one: no accounts were left in it')
  })

  test('every session sees groups, and only a Full session changes them', async () => {
    const g = (await c.ok('state')).groups[0]
    for (const scope of ['read', 'draft', 'write'] as const) {
      const other = await signIn(s, scope)
      expect((await other.ok('state')).groups.length).toBeGreaterThan(0)
      expect(await other.err('groups.save', { name: 'Mine', channels: ['x'] })).toBe(
        '403 This needs Full access',
      )
      expect(await other.err('groups.remove', { id: g.id })).toBe('403 This needs Full access')
    }
  })

  test('an agent can list groups and read only their posts, or those of one channel', async () => {
    // An account not set up yet can be in a group, but a post can't go there: the agent is not
    // told to send it there, or the post would be refused.
    const extra = await c.ok('channels.add', { platform: 'mastodon' })
    const g = await c.ok('groups.save', { name: 'Agents', channels: ['facebook', extra.id] })
    const m = mcpClient(s.base, (await c.ok('tokens.create', { name: 'Bot', scope: 'read' })).token)
    const call = async (name: string, args: unknown) =>
      (await m('tools/call', { name, arguments: args })).body.result.structuredContent.items
    expect(await call('list_groups', {})).toContainEqual({
      id: g.id,
      name: 'Agents',
      channels: ['facebook'],
    })
    await c.ok('channels.remove', { id: extra.id })
    expect((await call('list_posts', { group: g.id })).map((p: any) => p.text)).toEqual([
      'Facebook and Bluesky',
    ])
    // Or those of one channel.
    const on = async (channel: string) => (await call('list_posts', { channel })).length
    expect(await on('facebook')).toBe(1)
  })

  test('an assistant writes for each group the way you say there', async () => {
    await c.ok('settings.finishSetup')
    const [{ id: channel }] = (await c.ok('state')).channels
    const { id } = await c.ok('groups.save', { name: 'Bakery', channels: [channel] })
    const page = track(await browser.newPage())
    await login(page, 'full', 'Desk')
    await page.goto(new URL('settings/channels', s.base).href)
    const row = page.locator('.drow', { hasText: 'Bakery' })
    await row.getByRole('button', { name: 'Edit' }).click()
    const form = page.locator('.grp-edit')
    const how = form.getByLabel('How AI assistants write for it')
    await how.fill('Warm and playful.\nEnd with the address. ')
    await shot(page, 'how-to-write-for-a-group')
    await form.getByRole('button', { name: 'Done' }).click()
    await see(page.locator('.toast'), 'Saved Bakery')

    const { token } = await c.ok('tokens.create', { name: 'Writer', scope: 'read' })
    const ask = mcpClient(s.base, token)
    const tool = async (name: string) =>
      (await ask('tools/call', { name, arguments: {} })).body.result.structuredContent
    const start = async () =>
      (await ask('initialize', { protocolVersion: '2025-06-18' })).body.result.instructions
    const said = 'Warm and playful.\nEnd with the address.'
    expect((await tool('list_channels')).how_to_write_by_group).toEqual([
      { group: 'Bakery', channels: [channel], how_to_write: said },
    ])
    expect((await tool('list_groups')).items).toContainEqual({
      id,
      name: 'Bakery',
      channels: [channel],
      how_to_write: said,
    })
    const notes = async () => (await c.ok('state')).groups.find((g: any) => g.id === id).notes
    expect(await start()).toContain('how_to_write_by_group')

    // A new name leaves it as it is, and it can be taken away again.
    await c.ok('groups.save', { id, name: 'Bakery Ann' })
    expect(await notes()).toBe(said)
    await row.getByRole('button', { name: 'Edit' }).click()
    expect(await how.inputValue()).toBe(said)
    await how.fill('')
    await form.getByRole('button', { name: 'Done' }).click()
    await until(async () => !(await notes()))
    expect(await tool('list_channels')).not.toHaveProperty('how_to_write_by_group')
    expect(await start()).not.toContain('how_to_write_by_group')
    expect((await c.ok('audit.list', { q: 'how to write' }))[0].summary).toBe(
      'Changed how to write for the group Bakery Ann',
    )
    await c.ok('groups.remove', { id })
    await page.close()
  })

  test("a group name that looks blank, or looks like another group's, is refused", async () => {
    expect(await c.err('groups.save', { name: '\u200b ', channels: ['x'] })).toBe(
      '400 Give the group a name.',
    )
    const g = await c.ok('groups.save', { name: 'Café', channels: ['x'] })
    // The same name pasted from a Mac file name (é as e and an accent).
    expect(await c.err('groups.save', { name: 'Cafe\u0301', channels: ['bluesky'] })).toBe(
      '409 There is already a group called Café.',
    )
    // Hidden characters around or inside it change nothing either.
    for (const look of ['Café \u200b', 'Cafe\u200b\u0301'])
      expect(await c.err('groups.save', { name: look, channels: ['bluesky'] })).toStartWith('409 ')
    await c.ok('groups.remove', { id: g.id })
  })

  test("an agent can't make a post on no channel, as a group with none that can post would give", async () => {
    const m = mcpClient(
      s.base,
      (await c.ok('tokens.create', { name: 'Bot', scope: 'draft' })).token,
    )
    const r = await m('tools/call', {
      name: 'create_draft',
      arguments: { channels: [], text: 'For the group' },
    })
    expect(JSON.stringify(r.body)).toContain(
      'Name at least one channel (list_channels). A group lists only the ones a post can go to.',
    )
    expect((await c.ok<any[]>('posts.list', {})).map((p) => p.text)).not.toContain('For the group')
  })
})

const drop = async (name: string) => {
  const g = (await c.ok('state')).groups.find((x: any) => x.name === name)
  if (g) await c.ok('groups.remove', { id: g.id })
}

describe('group names', () => {
  test('groups for Scotland and Wales fans can both be made', async () => {
    const scotland = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F} Fans'
    const wales = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F} Fans'
    await c.ok('groups.save', { name: scotland, channels: ['x'] })
    try {
      // Two different flags: the names do not look alike at all.
      expect((await c.call('groups.save', { name: wales, channels: ['bluesky'] })).status).toBe(200)
    } finally {
      await drop(scotland)
      await drop(wales)
    }
  })

  test('two Persian group names that read differently can both be made', async () => {
    // "Mi-khaham" with a zero-width non-joiner shows as two words; without it, as one.
    const apart = 'می‌خواهم'
    const joined = 'میخواهم'
    await c.ok('groups.save', { name: apart, channels: ['x'] })
    try {
      expect((await c.call('groups.save', { name: joined, channels: ['bluesky'] })).status).toBe(
        200,
      )
    } finally {
      await drop(apart)
      await drop(joined)
    }
  })

  test("a group name that only differs from another's by spacing is refused", async () => {
    await c.ok('groups.save', { name: 'Client A', channels: ['x'] })
    try {
      // Both show as "Client A" in Show posts for and in the composer.
      for (const look of ['Client  A', 'Client A'])
        expect(await c.err('groups.save', { name: look, channels: ['bluesky'] })).toStartWith(
          '409 ',
        )
    } finally {
      await drop('Client A')
      await drop('Client  A')
      await drop('Client A')
    }
  })

  test('a 40-letter group name pasted with accents from a Mac is not too long', async () => {
    // "Café" ten times is 40 letters; a Mac file name writes each é as e and an accent.
    const name = 'Café'.repeat(10)
    const g = await c.call('groups.save', { name: name.normalize('NFD'), channels: ['x'] })
    try {
      expect(`${g.status} ${g.error?.message ?? ''}`).toBe('200 ')
      expect(g.data.name).toBe(name)
    } finally {
      await drop(name)
    }
  })

  test('a hidden right-to-left mark in a group name does not turn the activity log backwards', async () => {
    // Pasted from a chat app: invisible, but it flips the rest of the line it is shown in.
    const g = await c.ok('groups.save', { name: '‮Corner shop', channels: ['x', 'facebook'] })
    try {
      expect(g.name).toBe('Corner shop')
      const said = (await c.ok<any[]>('audit.list', { q: 'made the group' }))[0].summary
      expect(said).toBe('Made the group Corner shop: X and Facebook')
    } finally {
      await c.ok('groups.remove', { id: g.id })
    }
  })
})

describe('a client with a group of channels', () => {
  test('Analytics and the Inbox can show the channels of one group', async () => {
    await c.ok('settings.finishSetup')
    const g = await c.ok('groups.save', { name: 'Clients B', channels: ['facebook', 'bluesky'] })
    for (const channel of ['x', 'facebook', 'bluesky']) {
      const p = await c.ok('posts.save', {
        channels: [channel],
        text: `On ${channel}`,
        action: 'now',
      })
      await waitForPost(c, p.id, 'published')
    }
    const created_time = new Date().toISOString()
    const comment = { id: 'g1', message: 'Lovely', from: { id: '71', name: 'Ann' }, created_time }
    up.state.fbComments = [comment]
    const { targets } = (await c.ok('posts.list', { q: 'On x' }))[0]
    const { remoteId: conversation_id } = targets[0]
    up.state.xMentions = [
      { id: '9100', text: 'Nice', author_id: '7', conversation_id, created_at: created_time },
    ]
    await c.ok('inbox.sync')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Reports')
    await page.goto(s.base + 'analytics')
    await page.getByRole('button', { name: 'Clients B' }).click()
    const by = page.locator('main')
    await see(by, 'On facebook')
    await gone(page.getByText('On x', { exact: true }))
    await see(by, 'On bluesky')
    await shot(page, 'group-analytics')
    await page.emulateMedia({ media: 'print' })
    await see(page.locator('.print-only'), 'Clients B, ')
    await page.emulateMedia({ media: 'screen' })

    const { threads } = await c.ok('inbox.threads', {})
    const theirs = threads.filter((t: any) => g.channels.includes(t.channelId))
    expect(theirs.length).toBeGreaterThan(0)
    expect(theirs.length).toBeLessThan(threads.length)
    await page.goto(s.base + 'inbox')
    await page.getByRole('button', { name: /^Clients B/ }).click()
    await until(async () => (await page.locator('.th').count()) === theirs.length)
    await shot(page, 'group-inbox')
    // Deleted on another device: every conversation is back.
    await c.ok('groups.remove', { id: g.id })
    await page.reload()
    await until(async () => (await page.locator('.th').count()) === threads.length)
    await page.close()
  })

  test('an assistant hears when its draft goes to the channels of two clients', async () => {
    const bakery = await c.ok('groups.save', { name: 'Bakery two', channels: ['x', 'facebook'] })
    const florist = await c.ok('groups.save', { name: 'Florist two', channels: ['bluesky'] })
    for (const g of (await c.ok('state')).groups)
      if (![bakery.id, florist.id].includes(g.id)) await c.ok('groups.remove', { id: g.id })
    const { token } = await c.ok('tokens.create', { name: 'Drafter', scope: 'draft' })
    const m = mcpClient(s.base, token)
    const notes = async (channels: string[]) =>
      (await m('tools/call', { name: 'create_draft', arguments: { channels, text: 'Open late' } }))
        .body.result.structuredContent.notes ?? []
    expect(await notes(['x', 'bluesky'])).toContain(
      'It goes to channels of different groups: Bakery two and Florist two. Take the others off, unless all are meant.',
    )
    expect((await notes(['x', 'facebook'])).join()).not.toContain('different groups')
  })

  test('the composer says when a post goes to the channels of two clients', async () => {
    for (const g of (await c.ok('state')).groups) await c.ok('groups.remove', { id: g.id })
    const bakery = await c.ok('groups.save', { name: 'Bakery', channels: ['x', 'facebook'] })
    const florist = await c.ok('groups.save', { name: 'Florist', channels: ['bluesky'] })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'draft', 'Two clients')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const box = page.getByRole('dialog')
    const note = box.getByText('Goes to different groups')
    await box.getByRole('button', { name: 'Bakery' }).click()
    await gone(note)
    await box.getByRole('button', { name: 'Bluesky', exact: true }).click()
    await see(note, 'Goes to different groups: Bakery and Florist.')
    await shot(page, 'two-groups')
    // A group of its own holds them all: meant to go together.
    const all = await c.ok('groups.save', { name: 'All', channels: ['x', 'facebook', 'bluesky'] })
    await page.reload()
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    await box.getByRole('button', { name: 'All', exact: true }).click()
    await see(box.getByRole('button', { name: 'All', exact: true, pressed: true }))
    await gone(note)
    // The next one starts where the last one went, not with the channels of both clients.
    await c.ok('groups.remove', { id: all.id })
    await box.getByRole('button', { name: 'Bakery' }).click()
    await box.getByRole('textbox').first().fill('Fresh bread')
    await box.getByRole('button', { name: 'Save draft' }).click()
    await gone(box)
    const starts = async (count: string) => {
      await page.reload()
      await page.getByRole('button', { name: 'New post', exact: true }).click()
      await see(box, count)
    }
    await starts('2 of 3 selected')
    await see(box.getByRole('button', { name: 'Bakery', pressed: true }))
    // On a phone, with many clients before it, it is in view.
    const others = await Promise.all(
      ['Aa', 'Ab', 'Ac', 'Ad', 'Ae'].map((n) =>
        c.ok('groups.save', { name: `${n} and sons`, channels: ['x'] }),
      ),
    )
    await page.setViewportSize({ width: 390, height: 844 })
    await starts('2 of 3 selected')
    const seen = (el: Element) => {
      const row = el.parentElement!.getBoundingClientRect()
      const own = el.getBoundingClientRect()
      return own.left >= row.left && own.right <= row.right
    }
    expect(await box.getByRole('button', { name: 'Bakery', pressed: true }).evaluate(seen)).toBe(
      true,
    )
    await page.setViewportSize({ width: 1280, height: 900 })
    for (const g of others) await c.ok('groups.remove', { id: g.id })
    await c.ok('groups.remove', { id: florist.id })
    // Nobody else's among them now: with every channel.
    await starts('3 of 3 selected')
    await c.ok('groups.remove', { id: bakery.id })
    await page.close()
  })
})
