// The Inbox page: conversations read, found, answered and finished, on a computer and a phone.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { type Browser, devices, type Locator, type Route } from 'playwright'

import { SCOPE_LABEL } from '../src/core/scopes'
import {
  browser,
  errors,
  gone,
  launch,
  login,
  nextLook,
  openBrowser,
  s,
  see,
  shot,
  T,
  track,
  up,
} from './browser'
import {
  connectAll,
  connectMastodon,
  mcpClient,
  PNG,
  type Server,
  serverDb,
  signIn,
  startServer,
  until,
  uploadPng,
  waitForPost,
} from './harness'
import { startUpstream } from './upstream'

openBrowser()

describe('the Inbox page', () => {
  test('a reply being written stays with its conversation', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Two replies', action: 'now' })
    const conv = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    const mention = (id: string, author: string, text: string) => ({
      id,
      text,
      author_id: author,
      conversation_id: conv,
      created_at: new Date().toISOString(),
    })
    up.state.xMentions = [mention('960', '7', 'First to reply')]
    await c.ok('inbox.sync')
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Desk')
    await page.getByRole('link', { name: /^Inbox/ }).click()
    await see(page.locator('.ib-pane'), 'First to reply')
    const box = page.locator('#reply-in')
    await box.fill('Thanks, first!')
    // A newer conversation comes in: the open one stays open, with its words.
    up.state.xMentions = [mention('961', '8', 'Second to reply')]
    await page.getByRole('button', { name: 'Check now' }).click()
    await see(page.locator('.th').first(), 'Second to reply')
    await see(page.locator('.ib-pane'), 'First to reply')
    expect(await box.inputValue()).toBe('Thanks, first!')
    // Another filter: the newer conversation, never opened, stays unread.
    await page.locator('.ib-filters .fi', { hasText: 'Bluesky' }).click()
    await gone(page.locator('.th', { hasText: 'Second to reply' }))
    await page.waitForLoadState('networkidle')
    const second = (await c.ok('inbox.threads', {})).threads.find(
      (t: any) => t.snippet === 'Second to reply',
    )
    expect(second.unread).toBe(true)
    await page.locator('.ib-filters .fi').first().click()
    await see(page.locator('.th').first(), 'Second to reply')
    // Each conversation keeps its own unsent reply.
    await page.locator('.th', { hasText: 'Second to reply' }).click()
    await see(page.locator('.ib-pane'), 'Second to reply')
    expect(await box.inputValue()).toBe('')
    await page.locator('.th', { hasText: 'First to reply' }).click()
    expect(await box.inputValue()).toBe('Thanks, first!')
    // Done on the open conversation opens the next one.
    await page.locator('.th', { hasText: 'Second to reply' }).click()
    await see(page.locator('.ib-pane .bubble'), 'Second to reply')
    await page.locator('.ib-head').getByRole('button', { name: 'Done' }).click()
    await see(page.locator('.ib-pane .bubble'), 'First to reply')
    await see(page.locator('.ib-head').getByRole('button', { name: 'Done' }))
    await page.close()
  })

  test('a comment shows the photo it is about, and a link to the post', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const png = await uploadPng(c, 'harbour.png')
    const p = await c.ok('posts.save', {
      channels: ['x'],
      text: '',
      media: [{ id: png.id }],
      action: 'now',
    })
    const { remoteId, remoteUrl } = (await waitForPost(c, p.id, 'published')).targets[0]
    up.state.xMentions = [
      {
        id: '6201',
        text: 'Where was this taken?',
        author_id: '701',
        conversation_id: remoteId,
        created_at: new Date().toISOString(),
      },
    ]
    await c.ok('inbox.sync')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'read', 'Reader')
    await page.goto(s.base + 'inbox')
    await page.locator('.th', { hasText: 'Where was this taken?' }).click()
    const about = page.locator('.ib-pane .ctx')
    await see(about, 'Your post on X')
    await until(() =>
      about.locator('img').evaluate((el) => (el as HTMLImageElement).naturalWidth > 0),
    )
    expect(await about.getByRole('link', { name: 'Open it there' }).getAttribute('href')).toBe(
      remoteUrl,
    )
    await shot(page, '07b-inbox-photo')
    await page.setViewportSize({ width: 390, height: 844 })
    // The opened one's colour goes from one side of the phone to the other.
    await until(async () => {
      const box = await page.locator('.th-on').boundingBox()
      return box?.x === 0 && box.width === 390
    })
    await shot(page, '07c-inbox-photo-phone')
    // An AI assistant can look at the photo too, before it answers.
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'read' })
    const agent = mcpClient(s.base, token)
    const call = async (name: string, args: object) =>
      (await agent('tools/call', { name, arguments: args })).body.result
    const read = async () =>
      (await call('read_inbox', { q: 'taken' })).structuredContent.items[0].post_media
    expect(await read()).toEqual([{ id: png.id, alt: 'A tiny test image' }])
    const look = await call('view_media', { media_id: png.id })
    expect(look.content.some((x: any) => x.type === 'image')).toBe(true)
    // Deleted here since: the comment stays, without them.
    await c.ok('posts.remove', { id: p.id })
    await until(async () => (await c.call('posts.get', { id: p.id })).status === 404)
    await page.reload()
    await page.locator('.th', { hasText: 'Where was this taken?' }).click()
    await see(page.locator('.ib-pane .bubble'), 'Where was this taken?')
    expect(await about.count()).toBe(0)
    expect(await read()).toBeUndefined()
    await page.close()
  })

  test('a published post opens its conversations in the Inbox, and one of them brings up the others', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const out = async (text: string) => {
      const p = await c.ok('posts.save', { channels: ['x'], text, action: 'now' })
      return waitForPost(c, p.id, 'published')
    }
    const [asked, other, quiet] = [await out('What next?'), await out('Lunch'), await out('Hush')]
    const on = (p: any, id: string, author_id: string, text: string) => ({
      id,
      text,
      author_id,
      conversation_id: p.targets[0].remoteId,
      created_at: new Date().toISOString(),
    })
    up.state.xMentions = [
      on(asked, '9601', '7', 'Dark mode'),
      on(asked, '9602', '8', 'More platforms'),
      on(other, '9603', '7', 'Looks tasty'),
    ]
    await c.ok('inbox.sync')
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Asker')
    await page.goto(`${s.base}?post=${asked.id}`)
    await page.getByRole('button', { name: 'See its 2 conversations' }).click()
    const said = page.locator('.th-snip')
    await see(page.getByText('Replies to “What next?”'))
    expect((await said.allTextContents()).toSorted()).toEqual(['Dark mode', 'More platforms'])
    await shot(page, 'inbox-about')
    // All of them again, and back to those of the post one is about.
    await page.getByRole('button', { name: 'Show all' }).click()
    await page.locator('.th', { hasText: 'Looks tasty' }).click()
    // Right away, also while the server is slow to answer.
    const answer = Promise.withResolvers<void>()
    await page.route('**/api/rpc/inbox/threads*', (r) => answer.promise.then(() => r.continue()))
    await page.getByRole('button', { name: 'All its replies' }).click()
    await see(page.getByText('Replies to “Lunch”'))
    expect(await said.allTextContents()).toEqual(['Looks tasty'])
    answer.resolve()
    expect(await page.getByRole('button', { name: 'All its replies' }).count()).toBe(0)
    // A post nobody answered says nothing of it.
    await page.goto(`${s.base}?post=${quiet.id}`)
    await see(page.getByRole('link', { name: 'Open on X' }))
    expect(await page.getByRole('button', { name: /^See its/ }).count()).toBe(0)
    // An AI assistant reads them the same way.
    const { token } = await c.ok('tokens.create', { name: 'Reader', scope: 'read' })
    const read = await mcpClient(s.base, token)('tools/call', {
      name: 'read_inbox',
      arguments: { post: asked.id },
    })
    expect(
      read.body.result.structuredContent.items.map((x: any) => x.messages.at(-1).text).toSorted(),
    ).toEqual(['Dark mode', 'More platforms'])
    await page.close()
  })

  test('"Send and done" answers one comment and opens the next', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Ask me', action: 'now' })
    const conv = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    up.state.xMentions = ['Which one?', 'How much?'].map((text, i) => ({
      id: String(6100 + i),
      text,
      author_id: String(710 + i),
      conversation_id: conv,
      created_at: new Date(Date.now() + i).toISOString(),
    }))
    await c.ok('inbox.sync')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Answering')
    await page.goto(s.base + 'inbox')
    const pane = page.locator('.ib-pane')
    await see(pane.locator('.bubble'), 'How much?')
    const both = pane.getByRole('button', { name: 'Send and done' })
    expect(await both.isDisabled()).toBe(true)
    await page.locator('#reply-in').fill('Ten euros')
    await shot(page, '07d-inbox-send-and-done')
    // Not sent: it stays open, with the words.
    up.fail['api.x.com/2/tweets'] = { status: 403, body: {}, method: 'POST', times: 1 }
    await both.click()
    await see(page.locator('.toast'), 'X')
    await see(pane.locator('.bubble'), 'How much?')
    expect(await page.locator('#reply-in').inputValue()).toBe('Ten euros')
    await both.click()
    await see(page.locator('.toast'), 'Marked as done')
    // It says both, one above the other with space between, once they stand still.
    await until(async () => {
      const [done, sent] = await Promise.all(
        ['Marked as done', 'Reply sent'].map((t) =>
          page.locator('.toast', { hasText: t }).boundingBox(),
        ),
      )
      return !!done && !!sent && sent.y - done.y - done.height > 4
    })
    await see(pane.locator('.bubble'), 'Which one?')
    expect(await page.locator('#reply-in').inputValue()).toBe('')
    const { threads } = await c.ok('inbox.threads', { filter: 'done' })
    expect(threads.find((t: any) => t.snippet === 'Ten euros')).toMatchObject({ count: 2 })
    // One that is done already has nothing left to finish.
    await page.getByRole('button', { name: /^Done \d/ }).click()
    await page.locator('.th', { hasText: 'Ten euros' }).click()
    await see(pane.getByRole('button', { name: 'Reopen' }))
    expect(await both.count()).toBe(0)
    await page.getByRole('button', { name: /^Open \d/ }).click()
    await page.setViewportSize({ width: 360, height: 780 })
    await page.goto(s.base + 'inbox')
    await page.locator('.th', { hasText: 'Which one?' }).click()
    await see(both)
    await shot(page, '07e-inbox-send-and-done-phone')
    await page.close()
  })

  test('answering from the middle of the list, each stays in its place and the next one down opens', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Ask us', action: 'now' })
    await waitForPost(c, p.id, 'published')
    const db = serverDb(s)
    const add = db.prepare(
      `INSERT INTO inbox (id, channel_id, remote_id, thread_key, post_id, post_text, author_name, text, reply_ref, created_at)
       VALUES (?1, 'x', ?1, 'x:' || ?1, ?2, 'Ask us', ?1, 'Is it ' || ?1 || '?', '"1"', ?3)`,
    )
    for (let i = 1; i <= 12; i++) add.run(`Asker ${i}`, p.id, Date.now() - i * 60_000)
    try {
      const page = track(await browser.newPage({ viewport: { width: 1280, height: 700 } }))
      await login(page, 'write', 'From the middle')
      await page.goto(`${s.base}inbox?about=${p.id}`)
      const row = (n: number) =>
        page.locator('.th', { has: page.getByText(`Asker ${n}`, { exact: true }) })
      const place = async (n: number) => Math.round((await row(n).boundingBox())!.y)
      const opened = page.locator('.ib-pane .bubble').first()
      const done = page.locator('.ib-head').getByRole('button', { name: 'Done' })
      await row(8).click()
      await see(opened, 'Is it Asker 8?')
      const was = await place(8)
      await page.locator('#reply-in').fill('It is.')
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      await see(row(8), 'You: It is.')
      expect(await place(8)).toBe(was)
      await done.click()
      await see(opened, 'Is it Asker 9?')
      await until(async () => (await place(9)) === was)
      // The last one: the one above it.
      await row(12).click()
      await see(opened, 'Is it Asker 12?')
      await done.click()
      await see(opened, 'Is it Asker 11?')
      // Read, it leaves the unread ones: its neighbour still opens next.
      await page.getByRole('button', { name: /^Unread/ }).click()
      await row(4).click()
      await see(opened, 'Is it Asker 4?')
      await gone(row(4))
      await done.click()
      await see(opened, 'Is it Asker 5?')
      await page.close()
    } finally {
      db.run(`DELETE FROM inbox WHERE author_name LIKE 'Asker %' OR thread_key LIKE 'x:Asker %'`)
      db.close()
    }
  })

  test('many unread conversations can be marked as read at once, and one that came in meanwhile stays unread', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const p = await c.ok('posts.save', { channels: ['x'], text: 'A busy day', action: 'now' })
    const conv = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    const since = Date.now()
    const mention = (n: number) => ({
      id: String(5000 + n),
      text: `Busy comment ${n}`,
      author_id: String(700 + n),
      conversation_id: conv,
      created_at: new Date(since + n).toISOString(),
    })
    const unread = async () => (await c.ok('inbox.threads', { filter: 'unread' })).threads
    // Whatever the tests above left.
    const { newest } = await c.ok('inbox.threads', {})
    if (newest) await c.ok('inbox.markAllRead', { newest })
    up.state.xMentions = [4, 3, 2, 1].map(mention)
    await c.ok('inbox.sync')
    expect(await unread()).toHaveLength(4)

    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Busy')
    await page.goto(s.base + 'inbox')
    // The newest one opens by itself, which reads it.
    await see(page.locator('.ib-pane .bubble'), 'Busy comment 4')
    const all = page.getByRole('button', { name: 'Mark all as read' })
    expect(await all.count()).toBe(0)
    await page.getByRole('button', { name: /^Unread/ }).click()
    await see(all)
    await shot(page, '08f-inbox-unread')
    // Another comes in just after the click.
    let left: any[] = []
    await page.route('**/api/rpc/inbox/markAllRead', async (r) => {
      up.state.xMentions = [mention(5)]
      await c.ok('inbox.sync')
      const response = await r.fetch()
      // Before the page hears of it, as it opens the newest one, which reads it.
      left = await unread()
      await r.fulfill({ response })
    })
    await all.click()
    await see(page.locator('.toast'), 'Marked as read')
    expect(left.map((t) => t.snippet)).toEqual(['Busy comment 5'])
    await page.reload()
    await page.getByRole('button', { name: /^Open/ }).click()
    await see(page.locator('.th').first(), 'Busy comment 5')
    expect((await c.ok<any[]>('audit.list', {}))[0].summary).toBe(
      'Marked every conversation as read',
    )

    // Only the replies to one post, or on one channel.
    const other = await c.ok('posts.save', { channels: ['x'], text: 'A calm day', action: 'now' })
    const calm = (await waitForPost(c, other.id, 'published')).targets[0].remoteId
    up.state.xMentions = [
      { ...mention(9), conversation_id: calm, text: 'Calm comment' },
      ...[8, 7, 6].map(mention),
    ]
    await c.ok('inbox.sync')
    await page.goto(`${s.base}inbox?about=${p.id}`)
    await see(page.locator('.ib-pane .bubble'), 'Busy comment 8')
    await page.getByRole('button', { name: 'Mark these as read' }).click()
    await see(page.locator('.toast'), 'Marked as read')
    await gone(page.getByRole('button', { name: 'Mark these as read' }))
    await shot(page, '08g-inbox-about')
    expect((await unread()).map((t: any) => t.snippet)).toEqual(['Calm comment'])
    await c.ok('inbox.markAllRead', {
      newest: (await c.ok('inbox.threads', {})).newest,
      channels: ['x'],
    })
    expect(await unread()).toHaveLength(0)
    expect((await c.ok<any[]>('audit.list', {})).slice(0, 2).map((e) => e.summary)).toEqual([
      'Marked every conversation on X as read',
      'Marked every conversation about “A busy day” as read',
    ])
    await page.close()
  })

  test('on a phone, Return in a reply starts a new line, and Send sends it', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Where to buy', action: 'now' })
    const conv = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    up.state.xMentions = [
      {
        id: '962',
        text: 'Where can I buy it?',
        author_id: '7',
        conversation_id: conv,
        created_at: new Date().toISOString(),
      },
    ]
    await c.ok('inbox.sync')
    const ctx = await browser.newContext({ ...devices['iPhone 13'], deviceScaleFactor: 1 })
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Phone')
    await page.goto(s.base + 'inbox')
    await page.locator('.th', { hasText: 'Where can I buy it?' }).click()
    const box = page.locator('#reply-in')
    await box.tap()
    await box.pressSequentially('Two ways:')
    await page.keyboard.press('Enter')
    await box.pressSequentially('the shop or the site.')
    const sent = () => up.seen.filter((x) => JSON.stringify(x.body ?? '').includes('Two ways'))
    expect(sent()).toHaveLength(0)
    expect(await box.inputValue()).toBe('Two ways:\nthe shop or the site.')
    await page.getByRole('button', { name: 'Send', exact: true }).tap()
    await see(page.locator('.toast'), 'Reply sent')
    expect(JSON.stringify(sent()[0].body)).toContain('Two ways:\\nthe shop or the site.')
    // In the list, the last words are not taken for theirs.
    await page.getByRole('button', { name: 'All conversations' }).tap()
    await see(page.locator('.th-snip'), /^You: Two ways:/)
    await ctx.close()
  })

  test('the Inbox shows no counts until it has loaded, rather than 0', async () => {
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
    const page = track(await browser.newPage())
    await login(page, 'full', 'Slow line')
    const list = Promise.withResolvers<void>()
    await page.route('**/api/rpc/inbox/threads', async (r) => {
      await list.promise
      await r.continue()
    })
    await page.goto(s.base + 'inbox')
    await see(page.locator('.ib-filters'), 'Unread')
    const counts = () => page.locator('.ib-filters .fcount').allInnerTexts()
    expect((await counts()).join('')).toBe('')
    list.resolve()
    await until(async () => (await counts()).every((n) => /^\d+$/.test(n)))
    await page.close()
  })

  test('after Show older with the keyboard, focus goes to the first conversation it adds, unless a reply is being written', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const x = (await c.ok('state')).channels.find((ch: any) => ch.platform === 'x').id
    const db = serverDb(s)
    const add = db.prepare(
      "insert into inbox (id, channel_id, remote_id, thread_key, author_name, text, created_at, read) values (?1, ?2, ?1, ?1, 'Old Friend', ?1, ?3, 1)",
    )
    for (let i = 100; i < 305; i++) add.run(`older${i}`, x, Date.UTC(2026, 0, 1) - i * 60_000)
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    try {
      await login(page, 'full', 'Desk')
      await page.goto(s.base + 'inbox')
      await page.locator('.ib-list').getByRole('searchbox').fill('older')
      const rows = page.locator('.th')
      // The search is in once other tests' conversations are gone.
      await until(async () => (await rows.first().innerText()).includes('older100'))
      expect(await rows.count()).toBe(100)
      const more = page.getByRole('button', { name: 'Show older' })
      await more.press('Enter')
      await see(page.locator('.th:focus'), 'older200')
      expect(await rows.count()).toBe(200)
      // Gone on to write a reply while the last ones load: the keyboard stays there.
      const held = Promise.withResolvers<void>()
      await page.route('**/api/rpc/inbox/threads', async (route) => {
        await held.promise
        await route.continue()
      })
      await more.press('Enter')
      await page.locator('#reply-in').focus()
      held.resolve()
      await gone(more)
      expect(await rows.count()).toBe(205)
      expect(await page.evaluate(() => document.activeElement?.id)).toBe('reply-in')
    } finally {
      await page.close()
      db.run("delete from inbox where id like 'older%'")
    }
  })

  test('someone with Draft access writes a reply, which waits for you to send', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    up.state.xMentions = [
      {
        id: '6100',
        text: 'Is the bakery open today?',
        author_id: '7',
        conversation_id: '6100',
        created_at: new Date().toISOString(),
      },
    ]
    await c.ok('inbox.sync')
    const open = async (scope: 'draft' | 'write', name: string) => {
      const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
      await login(page, scope, name)
      await page.goto(s.base + 'inbox')
      await page.locator('.th', { hasText: 'bakery open' }).click()
      return page
    }
    const theirs = await open('draft', 'Lan')
    const box = theirs.getByRole('textbox', { name: 'Reply' })
    await box.fill('Yes, until 5')
    // Sending is not theirs to do.
    await gone(theirs.getByRole('button', { name: 'Send and done' }))
    await theirs.getByRole('button', { name: 'Save reply' }).click()
    await see(theirs.locator('.toast'), 'Saved for someone with Write access to send')
    await see(theirs.locator('.sug'), 'Yes, until 5')
    expect(await box.inputValue()).toBe('')
    await theirs.getByRole('button', { name: 'Change it' }).click()
    await box.fill('Yes, until 6!')
    await box.press('Enter')
    await see(theirs.locator('.sug'), 'Yes, until 6!')
    await shot(theirs, '08h-inbox-reply-saved')

    const yours = await open('write', 'Desk')
    await see(yours.locator('.sug'), 'Lan wrote a reply')
    await yours.getByRole('button', { name: 'Send this reply' }).click()
    await see(yours.locator('.ib-pane .bubble'), 'Yes, until 6!')
    // Answered: nothing is left for them to write to.
    await theirs.reload()
    await theirs.locator('.th', { hasText: 'until 6!' }).click()
    await see(theirs.locator('.ib-pane .bubble'), 'Yes, until 6!')
    await gone(box)
    await theirs.close()
    await yours.close()
    up.state.xMentions = []
    expect(errors).toEqual([])
  })

  test('a reply an AI agent wrote waits in the Inbox, for you to look over and send', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const p = await c.ok('posts.save', { channels: ['x'], text: 'New menu', action: 'now' })
    const conv = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    const mention = (id: string, text: string) => ({
      id,
      text,
      author_id: '7',
      conversation_id: conv,
      created_at: new Date().toISOString(),
    })
    up.state.xMentions = [
      mention('6001', 'Is there a vegan dish?'),
      { ...mention('6000', 'Do you deliver?'), conversation_id: '6000' },
    ]
    await c.ok('inbox.sync')
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const call = async (name: string, args: object) =>
      (await agent('tools/call', { name, arguments: args })).body.result
    const read = async () => (await call('read_inbox', { q: 'vegan' })).structuredContent.items[0]
    const t = await read()
    const draft = (text: string, last_read = t.last_read) =>
      call('draft_reply', { thread_key: t.thread_key, last_read, text })
    // One the channel would not take is refused while the agent can still change it.
    expect((await draft('a'.repeat(300))).content[0].text).toContain('The reply is')
    const d = (await draft('Yes, three of them!')).structuredContent
    expect(d.drafted_reply).toBe('Yes, three of them!')
    expect(d.review_url).toBe(`${s.base}inbox`)
    // Nothing went out.
    expect((await read()).messages).toHaveLength(1)

    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await page.clock.install()
    await login(page, 'write', 'Desk')
    await page.goto(s.base + 'inbox')
    await see(page.locator('.th', { hasText: 'vegan dish' }), 'Claude wrote a reply')
    // Only there.
    expect(await page.locator('.th', { hasText: 'Claude wrote a reply' }).count()).toBe(1)
    await page.locator('.th', { hasText: 'vegan dish' }).click()
    await see(page.locator('.sug'), 'Yes, three of them!')
    await shot(page, '08g-inbox-drafted-reply')
    // Written anew while it is open here.
    await draft('Yes, four of them!')
    await nextLook(page.locator('.sug'), 'Yes, four of them!')
    await draft('Yes, three of them!')
    await nextLook(page.locator('.sug'), 'Yes, three of them!')
    await page.getByRole('button', { name: 'Change it' }).click()
    const box = page.getByRole('textbox', { name: 'Reply' })
    expect(await box.inputValue()).toBe('Yes, three of them!')
    await box.fill('Yes, three of them! See you soon.')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await see(page.locator('.ib-pane .bubble'), 'See you soon.')
    await gone(page.locator('.sug'))
    expect((await c.ok<any[]>('audit.list', { action: 'inbox.*' })).map((e) => e.summary)).toEqual(
      expect.arrayContaining([
        'Drafted a reply to Xavier on X: “Yes, three of them!”',
        'Replied to Xavier on X: “Yes, three of them! See you soon.”',
      ]),
    )
    // Answered: there is nothing left to write to, until they write again.
    expect((await draft('Again', (await read()).last_read)).content[0].text).toBe(
      'This conversation is answered already.',
    )
    up.state.xMentions = [mention('6002', 'Which vegan one is best?'), ...up.state.xMentions]
    await c.ok('inbox.sync')
    expect((await draft('Late')).content[0].text).toContain('A new message came in')
    // One that needs no change is sent as it is.
    await draft('The lentil pie.', (await read()).last_read)
    await nextLook(page.locator('.sug'), 'The lentil pie.')
    await page.getByRole('button', { name: 'Send this reply' }).click()
    await see(page.locator('.ib-pane .bubble'), 'The lentil pie.')
    await gone(page.locator('.sug'))
    // The keyboard stays in the conversation, not at the top of the page.
    expect(await page.evaluate(() => document.activeElement?.className)).toBe('ib-pane')
    // Or sent, and done with, in one press: the next conversation opens.
    const more = { ...mention('6003', 'Is the vegan soup hot?'), author_id: '8' }
    up.state.xMentions = [more, ...up.state.xMentions]
    await c.ok('inbox.sync')
    const soup = (await call('read_inbox', { q: 'soup' })).structuredContent.items[0]
    await call('draft_reply', {
      thread_key: soup.thread_key,
      last_read: soup.last_read,
      text: 'Very!',
    })
    await page.reload()
    await page.locator('.th', { hasText: 'soup' }).click()
    await page.locator('.sug').getByRole('button', { name: 'Send and done' }).click()
    await see(page.locator('.toast'), 'Marked as done')
    await gone(page.locator('.th', { hasText: 'soup' }))
    expect(up.find((x) => JSON.stringify(x.body ?? '').includes('Very!'))).toHaveLength(1)
    await c.ok('inbox.setDone', { key: t.thread_key, done: true })
    await page.close()
    await c.ok('posts.remove', { id: p.id })
  })

  test('a new reply in the open conversation shows there, and a channel that could not be checked or was left out says so', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Open one', action: 'now' })
    const conv = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    const mention = (id: string, text: string) => ({
      id,
      text,
      author_id: '7',
      conversation_id: conv,
      created_at: new Date().toISOString(),
    })
    up.state.xMentions = [mention('970', 'First question')]
    await c.ok('inbox.sync')
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await page.clock.install()
    await login(page, 'full', 'Desk')
    await page.getByRole('link', { name: /^Inbox/ }).click()
    await see(page.locator('.ib-pane .bubble'), 'First question')
    // A background check brings the next message; the list's next look shows it in the pane too.
    up.state.xMentions = [mention('971', 'Second question'), mention('970', 'First question')]
    await c.ok('inbox.sync')
    await nextLook(page.locator('.ib-pane'), 'Second question')
    await gone(page.locator('.th', { hasText: 'Second question' }).locator('.udot'))
    // A third comes in while Done is on its way: that one keeps it open, and it shows.
    const third = async (r: Route) => {
      up.state.xMentions = [mention('972', 'Third question'), ...up.state.xMentions]
      await c.ok('inbox.sync')
      await r.continue()
    }
    await page.route('**/api/rpc/inbox/setDone', third, { times: 1 })
    await page.locator('.ib-head').getByRole('button', { name: 'Done' }).click()
    await see(page.locator('.toast'), 'A new message came in, so it stays open')
    await see(page.locator('.ib-pane .bubble'), 'Third question')
    expect((await c.ok('inbox.threads', {})).threads.map((t: any) => t.snippet)).toContain(
      'Third question',
    )
    // Answered from another device, and a message written just before that comes in late: both
    // show here, so Done finishes it.
    const key = (await c.ok('inbox.threads', {})).threads.find(
      (t: any) => t.snippet === 'Third question',
    ).key
    await c.ok('inbox.reply', { key, text: 'Answering all' })
    up.state.xMentions = [
      { ...mention('973', 'Late one'), created_at: new Date(Date.now() - 30_000).toISOString() },
      ...up.state.xMentions,
    ]
    await c.ok('inbox.sync')
    await nextLook(page.locator('.ib-pane'), 'Late one')
    await see(page.locator('.ib-pane'), 'Answering all')
    await page.locator('.ib-head').getByRole('button', { name: 'Done' }).click()
    await see(page.locator('.toast'), 'Marked as done')
    await until(async () => (await c.ok('inbox.thread', { key })).done)

    // A check that fails says so, and why, until one works.
    up.fail['api.x.com/2/users/42/mentions'] = {
      status: 500,
      body: { title: 'Server down' },
      times: 1,
    }
    // What other channels brought is said too.
    const at = new Date().toISOString()
    up.state.bskyNotifications = [
      {
        uri: 'at://did:plc:ann/app.bsky.feed.post/n9',
        cid: 'nc9',
        reason: 'reply',
        indexedAt: at,
        author: { did: 'did:plc:ann', handle: 'ann.bsky.social', displayName: 'Ann' },
        record: { text: 'From Bluesky', createdAt: at },
      },
    ]
    await page.getByRole('button', { name: 'Check now' }).click()
    await see(page.locator('.toast'), '1 new reply. X could not be checked.')
    up.state.bskyNotifications = []
    await see(page.locator('.ib-list .qpaused'), 'Replies on X could not be checked:')
    await page.getByRole('button', { name: 'Check now' }).click()
    await gone(page.locator('.ib-list .qpaused'))
    // Reply checks on X turned off: checking now says X was left out.
    await c.ok('channels.setInboxEvery', { id: 'x', minutes: 0 })
    await page.getByRole('button', { name: 'Check now' }).click()
    await see(page.locator('.toast'), /\. X was not checked: its reply checks are off\.$/)
    await c.ok('channels.setInboxEvery', { id: 'x', minutes: 30 })
    await page.close()
  })

  test('on a phone, what you open comes into view, and a listed conversation stays unread', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Phone day', action: 'now' })
    const got = await waitForPost(c, p.id, 'published')
    up.state.xMentions = [
      {
        id: '950',
        text: 'Seen on my phone',
        author_id: '7',
        conversation_id: got.targets[0].remoteId,
        created_at: new Date().toISOString(),
      },
    ]
    await c.ok('inbox.sync')
    const seen = async () =>
      (await c.ok('inbox.threads', {})).threads.find((t: any) => t.snippet === 'Seen on my phone')
    const unread = async () => (await seen()).unread
    const ctx = await browser.newContext({ ...devices['iPhone 13'] })
    const page = track(await ctx.newPage())
    await login(page, 'full', 'iPhone')
    await page.getByRole('link', { name: /^Inbox/ }).click()
    const row = page.locator('.th', { hasText: 'Seen on my phone' })
    await see(row)
    // Listing it does not open it, so it stays unread, and no empty pane sits under the list.
    expect(await page.locator('.ib-head').count()).toBe(0)
    expect(await page.locator('.ib-pane').count()).toBe(0)
    expect(await unread()).toBe(true)
    const opened = async () => {
      await see(page.locator('.ib-head'), 'Xavier')
      await until(async () => {
        const b = (await page.locator('.ib-head').boundingBox())!
        return b.y > 0 && b.y < page.viewportSize()!.height / 2
      })
    }
    await row.click()
    await opened()
    expect(await unread()).toBe(false)
    // The notification of a new reply opens that conversation, once: a reload shows the list.
    // The list is long, and comes in a moment after it.
    const add = serverDb(s).prepare(
      "insert into inbox (id, channel_id, remote_id, thread_key, author_name, text, created_at, read) values (?1, 'x', ?1, ?1, 'Ann', 'Hi', ?2, 1)",
    )
    for (let i = 0; i < 6; i++) add.run(`more${i}`, Date.now() - i * 60_000)
    await page.route('**/api/rpc/inbox/threads*', async (r) => {
      await Bun.sleep(700)
      await r.continue().catch(() => {})
    })
    await page.goto(`${s.base}inbox?c=${encodeURIComponent((await seen()).key)}`)
    await opened()
    expect(page.url()).toBe(`${s.base}inbox`)
    await page.goBack()
    await see(row)
    expect(page.url()).toBe(`${s.base}inbox`)
    await page.reload()
    await see(row)
    expect(await page.locator('.ib-pane').count()).toBe(0)
    serverDb(s).run("delete from inbox where id like 'more%'")
    // An uploaded file's details open at once, to add its alt text.
    await page.getByRole('link', { name: 'Media' }).click()
    await page
      .locator('.med input[type=file]')
      .setInputFiles({ name: 'pocket.png', mimeType: 'image/png', buffer: PNG })
    const side = page.getByRole('complementary', { name: 'File details' })
    await see(side.locator('.med-name'), 'pocket.png')
    await until(async () => {
      const b = (await side.boundingBox())!
      return b.y > 0 && b.y < page.viewportSize()!.height / 2
    })
    // An account tapped in Settings › Channels opens under the list, in view.
    await page.getByRole('link', { name: 'Settings' }).click()
    await page.locator('.set-nav').getByRole('link', { name: 'Channels' }).click()
    await page.locator('.prow-main').last().click()
    await until(async () => {
      const b = (await page.locator('.cd-title').boundingBox())!
      return b.y > 0 && b.y < page.viewportSize()!.height / 2
    })
    await ctx.close()
  })

  test('on a tablet the inbox opens at the top of its list, and a long conversation keeps its newest message in view', async () => {
    const fresh = await startServer({ upstream: up.url })
    const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
    const mention = (id: string, text: string, convo: string, min: number) => ({
      id,
      text,
      author_id: '7',
      conversation_id: convo,
      created_at: at(min),
    })
    try {
      const c = await signIn(fresh, 'full', 'API')
      await c.ok('settings.finishSetup')
      await connectAll(c)
      // The newest conversation is a long one; 30 more people wrote before it.
      up.state.xMentions = [
        ...Array.from({ length: 30 }, (_, i) =>
          mention(`long${i}`, `Message ${i}`, 'long', 30 - i),
        ),
        ...Array.from({ length: 30 }, (_, i) => mention(`m${i}`, `hi ${i}`, `c${i}`, 40 + i)),
      ]
      await c.ok('inbox.sync')
      const open = async (viewport: { width: number; height: number }) => {
        const page = track(await browser.newPage({ viewport }))
        await page.goto(`${fresh.base}inbox`)
        await page.locator('#code-in').fill(await fresh.code('full', 'Laptop'))
        await page.getByRole('button', { name: 'Unlock workspace' }).click()
        await see(page.locator('.bubble'), 'Message 29')
        return page
      }
      // On a tablet the conversation sits under the list: the one opened by itself leaves the
      // page where it is.
      const tablet = await open({ width: 820, height: 1180 })
      await Bun.sleep(300)
      expect(await tablet.evaluate(() => scrollY)).toBe(0)
      await tablet.close()
      // Side by side, a reply sent and one that comes in both show at the bottom of the pane.
      const page = await open({ width: 1280, height: 800 })
      const inView = async (text: string) => {
        const pane = (await page.locator('.ib-thread').boundingBox())!
        const b = (await page.locator('.bubble', { hasText: text }).boundingBox())!
        return b.y + b.height <= pane.y + pane.height + 1
      }
      expect(await inView('Message 29')).toBe(true)
      await page.getByLabel('Reply').fill('Thanks, all')
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      await see(page.locator('.bubble'), 'Thanks, all')
      await until(() => inView('Thanks, all'))
      up.state.xMentions.push(mention('long30', 'One more', 'long', 0))
      await page.getByRole('button', { name: 'Check now' }).click()
      await see(page.locator('.bubble'), 'One more')
      await until(() => inView('One more'))
      await page.close()
    } finally {
      up.state.xMentions = []
      await fresh.stop()
    }
  })

  test('Check now says it is checking until every channel answered, and a second click does not check twice', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Desk')
    await page.goto(s.base + 'inbox')
    let checks = 0
    let answer = () => {}
    const held = new Promise<void>((r) => (answer = r))
    await page.route('**/api/rpc/inbox/sync', async (r) => {
      checks++
      await held
      await r.continue()
    })
    await page.getByRole('button', { name: 'Check now' }).click()
    const busy = page.getByRole('button', { name: 'Checking…' })
    await see(busy)
    await busy.click({ force: true })
    answer()
    await see(page.getByRole('button', { name: 'Check now' }))
    expect(checks).toBe(1)
    await page.close()
  })

  test('with no channel set up, the inbox says how to start getting replies', async () => {
    const fresh = await startServer({ upstream: up.url })
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    try {
      await (await signIn(fresh, 'full', 'API')).ok('settings.finishSetup')
      await page.goto(fresh.base)
      await page.locator('#code-in').fill(await fresh.code('full', 'Laptop'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      await page.getByRole('link', { name: /^Inbox/ }).click()
      await see(page.locator('.empty'), 'No channel gets replies yet.')
      await page.locator('.empty').getByRole('button', { name: 'Set up channels' }).click()
      await until(async () => page.url().endsWith('/settings/channels'))
    } finally {
      await page.close()
      await fresh.stop()
    }
  })

  test('a Mastodon reply counts the name it starts with, so Send is off when that makes it too long', async () => {
    // Its own server: the tests after this one need Mastodon not set up.
    const fresh = await startServer({ upstream: up.url })
    const page = track(await browser.newPage({ ...devices['iPhone 13'] }))
    try {
      const c = await signIn(fresh, 'full', 'API')
      await c.ok('settings.finishSetup')
      await connectMastodon(c)
      const p = await c.ok('posts.save', { channels: ['mastodon'], text: 'Name me', action: 'now' })
      const id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
      up.state.mastoNotifications = [
        {
          id: 'dee1',
          type: 'mention',
          created_at: new Date().toISOString(),
          account: { id: '14', username: 'dee', acct: 'dee@other.example', display_name: 'Dee' },
          status: { id: 'dee-s1', in_reply_to_id: id, content: '<p>Hi</p>', visibility: 'public' },
        },
      ]
      await c.ok('inbox.sync')
      await page.goto(fresh.base)
      await page.locator('#code-in').fill(await fresh.code('full', 'Phone'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      await page.getByRole('link', { name: /^Inbox/ }).click()
      await page.locator('.th', { hasText: 'Dee' }).click()
      // 498 letters fit Mastodon's 500, but "@dee@other.example " goes first (counted as "@dee ").
      await page.locator('#reply-in').fill('a'.repeat(498))
      await see(page.locator('.reply-left'), /^3 over$/)
      expect(await page.getByRole('button', { name: 'Send', exact: true }).isDisabled()).toBe(true)
      // Naming them yourself counts once.
      await page.locator('#reply-in').fill(`@dee@other.example ${'a'.repeat(490)}`)
      await see(page.locator('.reply-left'), /^5 left$/)
    } finally {
      up.state.mastoNotifications = []
      await page.close()
      await fresh.stop()
    }
  })

  test('a private question about a post on Mastodon comes in, and the reply says it stays private', async () => {
    const fresh = await startServer({ upstream: up.url })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    try {
      const c = await signIn(fresh, 'full', 'API')
      await c.ok('settings.finishSetup')
      await connectMastodon(c)
      const p = await c.ok('posts.save', { channels: ['mastodon'], text: 'Fresh', action: 'now' })
      const id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
      // Mastodon sets aside what strangers write to you alone, and whoever else you tell it to.
      const aside = (name: string, visibility: string, about?: string) => ({
        id: `n-${name}`,
        type: 'mention',
        filtered: true,
        created_at: new Date().toISOString(),
        account: { id: name, username: name, acct: name, display_name: name },
        status: {
          id: `s-${name}`,
          in_reply_to_id: about,
          in_reply_to_account_id: about && '101',
          content: `<p>From ${name}</p>`,
          visibility,
        },
      })
      up.state.mastoNotifications = [
        aside('Eve', 'direct', id),
        aside('Spam', 'direct'),
        aside('Unwanted', 'public', id),
      ]
      expect(await c.ok('inbox.sync')).toMatchObject({ added: 1, failed: [] })
      await page.goto(fresh.base)
      await page.locator('#code-in').fill(await fresh.code('full', 'Desk'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      await page.getByRole('link', { name: /^Inbox/ }).click()
      await page.locator('.th', { hasText: 'From Eve' }).click()
      await see(page.locator('.replybar'), /^Replies privately as /)
      await shot(page, 'private-reply')
      await page.locator('#reply-in').fill('Just for you')
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      await see(page.locator('body'), 'Just for you')
      await until(
        async () =>
          up.find((x) => x.path === '/api/v1/statuses' && x.body?.in_reply_to_id === 's-Eve')[0]
            ?.body.visibility === 'direct',
      )
    } finally {
      up.state.mastoNotifications = []
      await page.close()
      await fresh.stop()
    }
  })

  test('with long lists, what you open is in view: a conversation with its reply box, a file with its details', async () => {
    const fresh = await startServer({ upstream: up.url })
    try {
      const api = await signIn(fresh, 'full', 'API')
      await connectAll(api)
      await api.ok('settings.finishSetup')
      up.state.xMentions = Array.from({ length: 30 }, (_, i) => ({
        id: String(7000 + i),
        text: `@me question ${i}`,
        author_id: '7',
        conversation_id: String(7500 + i),
        created_at: new Date(Date.now() - i * 60_000).toISOString(),
      }))
      // One long conversation: it opens at its newest message.
      for (let i = 1; i <= 40; i++)
        up.state.xMentions.push({
          id: String(8000 + i),
          text: `@me and another thing, number ${i}`,
          author_id: '7',
          conversation_id: '7525',
          created_at: new Date(Date.now() - 25 * 60_000 + i * 1000).toISOString(),
        })
      await api.ok('inbox.sync')
      for (let i = 0; i < 40; i++) await uploadPng(api, `file-${i}.png`)
      const inView = async (l: Locator) => {
        await until(async () => {
          const b = (await l.boundingBox())!
          return b.y >= 0 && b.y + b.height <= 800
        })
      }
      // A laptop, and a tablet, where the inbox's filters go above.
      for (const width of [1280, 800]) {
        const page = track(await browser.newPage({ viewport: { width, height: 800 } }))
        await page.goto(fresh.base)
        await page.locator('#code-in').fill(await fresh.code('full', 'Laptop'))
        await page.getByRole('button', { name: 'Unlock workspace' }).click()
        await page.getByRole('link', { name: /^Inbox/ }).click()
        await page.locator('.th', { hasText: 'number 40' }).click()
        await see(page.locator('.bubble'), 'question 25')
        await inView(page.locator('.bubble', { hasText: 'number 40' }))
        await inView(page.locator('.replybox'))
        if (width === 1280) {
          // The list scrolls by itself, so the page is no longer than the window and its margins.
          expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThan(
            1000,
          )
        }
        await page.getByRole('link', { name: 'Media' }).click()
        await page.locator('.mtile').last().click()
        await inView(page.locator('.med-side .med-name'))
        // Beside its files, with the one picked still in view.
        await inView(page.locator('.mtile').last())
        await page.close()
      }
    } finally {
      up.state.xMentions = []
      await fresh.stop()
    }
  })

  test('with a very long account name, the conversation stays beside the list', async () => {
    const fresh = await startServer({ upstream: up.url })
    try {
      const api = await signIn(fresh, 'full', 'API')
      await connectAll(api)
      await api.ok('settings.finishSetup')
      const name = 'The Very Small Garden, Tea and Honey Company of Upper Lusatia and Beyond'
      serverDb(fresh).query('UPDATE channels SET account_name = ?').run(name)
      up.state.xMentions = [
        {
          id: '7900',
          text: '@me do you ship?',
          author_id: '7',
          conversation_id: '7900',
          created_at: new Date().toISOString(),
        },
      ]
      await api.ok('inbox.sync')
      for (const width of [1280, 768]) {
        const page = track(await browser.newPage({ viewport: { width, height: 800 } }))
        await page.goto(fresh.base)
        await page.locator('#code-in').fill(await fresh.code('full', 'Laptop'))
        await page.getByRole('button', { name: 'Unlock workspace' }).click()
        await page.getByRole('link', { name: /^Inbox/ }).click()
        await page.locator('.th', { hasText: 'do you ship' }).click()
        const box = async (s: string) => (await page.locator(s).boundingBox())!
        await until(async () => {
          const [list, pane] = [await box('.ib-list'), await box('.ib-pane')]
          return pane.y === list.y && pane.x >= list.x + list.width - 1
        })
        await page.close()
      }
    } finally {
      up.state.xMentions = []
      await fresh.stop()
    }
  })

  test('a conversation is found by what was said or who said it, and the filters say where it is', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Findable', action: 'now' })
    const { remoteId } = (await waitForPost(c, p.id, 'published')).targets[0]
    up.state.xMentions = ['Quán mở cửa lúc mấy giờ?', 'Is parking free?'].map((text, i) => ({
      id: `find${i}`,
      text,
      author_id: `7${i}`,
      conversation_id: remoteId,
      created_at: new Date(Date.now() - i * 1000).toISOString(),
    }))
    await c.ok('inbox.sync')
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await page.clock.install()
    await login(page, 'write', 'Finder')
    await page.goto(s.base + 'inbox')
    const rows = page.locator('.th')
    const box = page.getByRole('searchbox', { name: 'Find conversations' })
    await box.fill('mo cua')
    await see(page.getByRole('button', { name: 'Open 1', exact: true }))
    await see(rows, 'Quán mở cửa')
    expect(await rows.count()).toBe(1)
    // Left out of the list by other words, the open conversation still gets what comes in.
    await rows.click()
    await see(page.locator('.msg'), 'Quán mở cửa')
    await box.fill('parking')
    await see(rows, 'Is parking free?')
    up.state.xMentions.unshift({
      ...up.state.xMentions[0],
      id: 'find2',
      text: 'Hello again',
      created_at: new Date().toISOString(),
    })
    await c.ok('inbox.sync')
    await nextLook(page.locator('.msg'), 'Hello again')
    await box.fill('mo cua')
    await see(rows, 'Hello again')
    // Marked done, it is under Done: the counts say so.
    await rows.click()
    await see(page.locator('.msg'), 'Quán mở cửa')
    await page.locator('.ib-head').getByRole('button', { name: 'Done' }).click()
    await see(page.locator('.empty'), 'No conversation here has these words.')
    await page.getByRole('button', { name: 'Done 1', exact: true }).click()
    await see(rows, 'Hello again')
    await shot(page, '07b-inbox-find')
    await page.setViewportSize({ width: 390, height: 844 })
    await shot(page, '07c-phone-inbox-find')
    await page.close()
  })

  test('no errors in the browser console', () => {
    expect(errors).toEqual([])
  })
})

describe('the Inbox screen', () => {
  let browser2: Browser
  const live: { s: Server; up: ReturnType<typeof startUpstream> }[] = []
  beforeAll(async () => {
    browser2 = await launch()
  })
  afterAll(async () => {
    await browser2?.close()
    for (const x of live) {
      await x.s.stop()
      void x.up.stop()
    }
  })
  /** A server of its own with a post out on `channels`, and a page signed in, its clock faked. */
  async function fresh(channels: string[]) {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    live.push({ s: s2, up: up2 })
    const api = await signIn(s2, 'full', 'API')
    await api.ok('settings.finishSetup')
    await connectAll(api)
    const p = await api.ok('posts.save', { channels, text: 'Launch day', action: 'now' })
    const post = await waitForPost(api, p.id, 'published')
    const remote = (ch: string) => post.targets.find((t: any) => t.channelId === ch).remoteId
    const open = async () => {
      const page = await browser2.newPage({ viewport: { width: 1440, height: 900 } })
      await page.clock.install()
      await page.goto(s2.base)
      await page.getByRole('button', { name: SCOPE_LABEL.full, exact: true }).click()
      await page.locator('#code-in').fill(await s2.code('full', 'Desk'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      await gone(page.locator('#code-in'))
      return page
    }
    return { up2, api, remote, open, base: s2.base }
  }
  const xMention = (conv: string, id: string, text: string, at = new Date()) => ({
    id,
    text,
    author_id: '7',
    conversation_id: conv,
    created_at: at.toISOString(),
  })

  test('a message dated before your answer that comes in late shows in the open conversation', async () => {
    const { up2, api, remote, open, base } = await fresh(['x'])
    up2.state.xMentions = [xMention(remote('x'), '910', 'Is it out?')]
    await api.ok('inbox.sync')
    const page = await open()
    await page.goto(base + 'inbox')
    await see(page.locator('.ib-pane .bubble'), 'Is it out?')
    await page.locator('#reply-in').fill('Yes, today!')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await see(page.locator('.ib-pane .bubble'), 'Yes, today!')
    // Written just before the answer, it comes with X's next check.
    up2.state.xMentions = [
      xMention(remote('x'), '911', 'Where can I buy it?', new Date(Date.now() - 20_000)),
      ...up2.state.xMentions,
    ]
    expect((await api.ok('inbox.sync')).added).toBe(1)
    await nextLook(page.locator('.ib-pane .bubble'), 'Where can I buy it?')
    await page.close()
  })

  test('a conversation opened while the list is still loading does not go back to unread', async () => {
    const { up2, api, open, base } = await fresh(['x'])
    up2.state.xMentions = [
      xMention('701', '931', 'The newest one'),
      xMention('702', '932', 'An older one', new Date(Date.now() - 60_000)),
    ]
    await api.ok('inbox.sync')
    const page = await open()
    await page.goto(base + 'inbox')
    const older = page.locator('.th', { hasText: 'An older one' })
    const tag = older.locator('.udot')
    await see(tag)
    // Picking a channel loads its list. It is read before the conversation opens, and comes after.
    const [read, opened, answered] = [0, 0, 0].map(() => Promise.withResolvers<void>())
    await page.route(
      '**/api/rpc/inbox/threads*',
      async (r) => {
        const before = await r.fetch()
        read.resolve()
        await opened.promise
        await r.fulfill({ response: before }).catch(() => {})
        answered.resolve()
      },
      { times: 1 },
    )
    await page.getByRole('button', { name: /Me on X/ }).click()
    await read.promise
    await older.click()
    await see(page.locator('.ib-pane .bubble'), 'An older one')
    await page.waitForTimeout(500)
    opened.resolve()
    await answered.promise
    await page.waitForTimeout(300)
    await gone(tag)
    await page.close()
  })

  test('a conversation whose channel was removed on another device closes', async () => {
    const { up2, api, remote, open, base } = await fresh(['x'])
    up2.state.xMentions = [xMention(remote('x'), '920', 'Old account question')]
    await api.ok('inbox.sync')
    const page = await open()
    await page.goto(base + 'inbox')
    await see(page.locator('.ib-pane .bubble'), 'Old account question')
    await api.ok('channels.remove', { id: 'x' })
    await nextLook(page.locator('.ib-list .empty'), 'All caught up.')
    await gone(page.locator('.ib-pane .bubble'))
    expect(await page.locator('#reply-in').count()).toBe(0)
    await page.close()
  })

  test('a screen reader hears which channel each conversation is on, and the Inbox count as unread', async () => {
    const { up2, api, remote, open, base } = await fresh(['bluesky', 'facebook'])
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
          reply: {
            root: { uri: remote('bluesky'), cid: 'cid1' },
            parent: { uri: remote('bluesky'), cid: 'cid1' },
          },
        },
      },
    ]
    up2.state.fbComments = [
      { id: '555_1_c1', from: { id: '77', name: 'Fiona' }, message: 'Love it', created_time: now },
    ]
    await api.ok('inbox.sync')
    const page = await open()
    expect(await page.locator('.e-nav .nav', { hasText: 'Inbox' }).ariaSnapshot()).toStartWith(
      '- link "Inbox 2 unread"',
    )
    await page.goto(base + 'inbox')
    await see(page.locator('.th'), 'Love it')
    const names = await Promise.all(
      ['Congrats!', 'Love it'].map((t) => page.locator('.th', { hasText: t }).ariaSnapshot()),
    )
    const channels = await api.ok<any[]>('channels.list')
    const name = (id: string) => channels.find((x) => x.id === id).name
    expect(names[0]).toStartWith(`- button "${name('bluesky')} Ann`)
    expect(names[1]).toStartWith(`- button "${name('facebook')} Fiona`)
    // The filters by channel say it too, not the letters of its mark.
    await see(page.getByRole('button', { name: `${name('facebook')} My Page 1`, exact: true }))
    await page.close()
  })
})

// The Inbox on a computer: keyboard use, replies being written, and counts that agree.
describe('the Inbox on a computer', () => {
  let browser: Browser
  const live: { s: Server; up: ReturnType<typeof startUpstream> }[] = []
  beforeAll(async () => {
    browser = await launch()
  })
  afterAll(async () => {
    await browser?.close()
    for (const x of live) {
      await x.s.stop()
      void x.up.stop()
    }
  })

  /** A server of its own with a post out on X, and a way to open a signed-in page on a computer. */
  async function fresh() {
    const up = startUpstream()
    const s = await startServer({ upstream: up.url })
    live.push({ s, up })
    const api = await signIn(s, 'full', 'API')
    await api.ok('settings.finishSetup')
    await connectAll(api)
    const p = await api.ok('posts.save', { channels: ['x'], text: 'Launch day', action: 'now' })
    const conv = (await waitForPost(api, p.id, 'published')).targets[0].remoteId
    /** A reply on X from `author`, the newest one when `ago` is 0. */
    const mention = (id: string, author: string, text: string, ago = 0) => ({
      id,
      text,
      author_id: author,
      conversation_id: conv,
      created_at: new Date(Date.now() - ago).toISOString(),
    })
    const open = async (clock = false) => {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
      if (clock) await page.clock.install()
      await page.goto(s.base)
      await page.getByRole('button', { name: SCOPE_LABEL.full, exact: true }).click()
      await page.locator('#code-in').fill(await s.code('full', 'Desk'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      await page.locator('#code-in').waitFor({ state: 'hidden', timeout: T })
      return page
    }
    return { up, s, api, mention, open }
  }

  const onBody = (l: Locator) => l.page().evaluate(() => document.activeElement === document.body)

  describe('the Inbox with a keyboard', () => {
    test('after Send pressed with the keyboard, focus stays in the reply box', async () => {
      const { up, s, api, mention, open } = await fresh()
      up.state.xMentions = [mention('801', '7', 'Is it out yet?')]
      await api.ok('inbox.sync')
      const page = await open()
      await page.goto(s.base + 'inbox')
      await see(page.locator('.ib-pane .bubble'), 'Is it out yet?')
      await page.locator('#reply-in').fill('Yes, since this morning.')
      // Tab from the reply to Send, and press it.
      await page.locator('#reply-in').focus()
      await page.keyboard.press('Tab')
      expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).toBe('Send')
      await page.keyboard.press('Enter')
      await see(page.locator('.toast'), 'Reply sent')
      await see(page.locator('.ib-pane .bubble'), 'Yes, since this morning.')
      // The person can go on from where they were, not from the top of the page.
      expect(await onBody(page.locator('body'))).toBe(false)
      await page.close()
    })

    test('after Done pressed with the keyboard, focus stays in the conversation that opens next', async () => {
      const { up, s, api, mention, open } = await fresh()
      up.state.xMentions = [
        mention('811', '8', 'Second person asks', 0),
        mention('810', '7', 'First person asks', 60_000),
      ]
      await api.ok('inbox.sync')
      const page = await open()
      await page.goto(s.base + 'inbox')
      await see(page.locator('.ib-pane .bubble'), 'Second person asks')
      await page.locator('.ib-head').getByRole('button', { name: 'Done' }).focus()
      await page.keyboard.press('Enter')
      await see(page.locator('.toast'), 'Marked as done')
      await see(page.locator('.ib-pane .bubble'), 'First person asks')
      expect(await onBody(page.locator('body'))).toBe(false)
      await page.close()
    })
  })

  describe('the Inbox while a reply is on its way', () => {
    test('words written while a reply is on its way are kept', async () => {
      const { up, s, api, mention, open } = await fresh()
      up.state.xMentions = [mention('821', '7', 'Two questions: price and date?')]
      await api.ok('inbox.sync')
      const page = await open()
      await page.goto(s.base + 'inbox')
      await see(page.locator('.ib-pane .bubble'), 'Two questions')
      // X takes a while to answer.
      up.fail['api.x.com/2/tweets'] = {
        status: 200,
        body: null,
        lost: true,
        hangMs: 2000,
        method: 'POST',
      }
      const box = page.locator('#reply-in')
      await box.fill('It is 20 euros.')
      await box.press('Enter')
      // Meanwhile the person starts on the second answer.
      await box.press('End')
      await box.pressSequentially(' Out on Friday.')
      expect(await box.inputValue()).toBe('It is 20 euros. Out on Friday.')
      await see(page.locator('.toast'), 'Reply sent')
      await see(page.locator('.ib-pane .bubble'), 'It is 20 euros.')
      expect(await box.inputValue()).toContain('Out on Friday.')
      await page.close()
    })

    test('a comment that someone else answered meanwhile is not answered twice by accident', async () => {
      const { up, s, api, mention, open } = await fresh()
      up.state.xMentions = [mention('825', '7', 'Do you open on Sunday?')]
      await api.ok('inbox.sync')
      const page = await open()
      await page.goto(s.base + 'inbox')
      await see(page.locator('.ib-pane .bubble'), 'Do you open on Sunday?')
      const box = page.locator('#reply-in')
      await box.fill('Yes, from 9.')
      const [{ key, latest }] = (await api.ok('inbox.threads')).threads
      // Just before yours, so it is not on your screen yet.
      await page.route(
        '**/api/rpc/inbox/reply',
        async (r) => {
          await api.ok('inbox.reply', { key, text: 'We do, 9 to 5.', seen: latest })
          await r.continue()
        },
        { times: 1 },
      )
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      await see(page.locator('.toast'), 'It was answered meanwhile: “We do, 9 to 5.”')
      const mine = async () =>
        (await api.ok('inbox.thread', { key })).messages.flatMap((m: any) => (m.mine ? m.text : []))
      expect(await mine()).toEqual(['We do, 9 to 5.'])
      // It is on screen now, with your words still there: you may add to it.
      await see(page.locator('.ib-pane .bubble').nth(1), 'We do, 9 to 5.')
      expect(await box.inputValue()).toBe('Yes, from 9.')
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      await see(page.locator('.toast'), 'Reply sent')
      expect(await mine()).toEqual(['We do, 9 to 5.', 'Yes, from 9.'])
      await page.close()
    })

    test('another person can be answered while a reply is on its way', async () => {
      const { up, s, api, mention, open } = await fresh()
      up.state.xMentions = [
        mention('826', '8', 'Second person asks', 0),
        mention('825', '7', 'First person asks', 60_000),
      ]
      await api.ok('inbox.sync')
      const page = await open()
      await page.goto(s.base + 'inbox')
      await see(page.locator('.ib-pane .bubble'), 'Second person asks')
      // X takes a while to answer the first of the two.
      up.fail['api.x.com/2/tweets'] = {
        status: 200,
        body: null,
        lost: true,
        hangMs: 5000,
        method: 'POST',
      }
      const box = page.locator('#reply-in')
      await box.fill('To the second')
      await box.press('Enter')
      await page.locator('.th', { hasText: 'First person asks' }).click()
      await see(page.locator('.ib-pane .bubble'), 'First person asks')
      await box.fill('To the first')
      await page.getByRole('button', { name: 'Send', exact: true }).click({ timeout: 2000 })
      await see(page.locator('.ib-pane .bubble').last(), 'To the first')
      await page.locator('.th', { hasText: /Second person asks|To the second/ }).click()
      await see(page.locator('.ib-pane .bubble').last(), 'To the second')
      await until(async () => (await box.inputValue()) === '')
      await page.close()
    })
  })

  describe('the Inbox counts', () => {
    test('a new conversation the Inbox badge counts is also in the Inbox list', async () => {
      const { up, s, api, mention, open } = await fresh()
      up.state.xMentions = [mention('831', '7', 'Already read')]
      await api.ok('inbox.sync')
      const page = await open(true)
      await page.goto(s.base + 'inbox')
      await see(page.locator('.ib-pane .bubble'), 'Already read')
      const badge = page.locator('.e-nav .nav', { hasText: 'Inbox' }).locator('.nav-b')
      await badge.waitFor({ state: 'hidden', timeout: T })
      // The background check brings a new conversation.
      up.state.xMentions = [mention('832', '8', 'Brand new question'), ...up.state.xMentions]
      expect((await api.ok('inbox.sync')).added).toBe(1)
      for (let i = 0; i < 40 && !(await badge.isVisible()); i++) await page.clock.fastForward(1000)
      expect(await badge.textContent()).toBe('1')
      // The badge says one is unread: the list says so too (it looks again as soon as the badge
      // changes), and shows it.
      const unread = page.locator('.ib-filters .fi', { hasText: 'Unread' }).locator('.fcount')
      await see(unread, /^1$/)
      await see(page.locator('.th', { hasText: 'Brand new question' }))
      await page.close()
    })
  })

  describe('the Inbox while a reply is on its way', () => {
    test('a conversation marked done while its reply was still on its way stays done', async () => {
      const { up, s, api, mention, open } = await fresh()
      up.state.xMentions = [
        mention('841', '7', 'Thanks for the launch!', 0),
        mention('840', '8', 'Older question', 60_000),
      ]
      await api.ok('inbox.sync')
      const page = await open()
      await page.goto(s.base + 'inbox')
      await see(page.locator('.ib-pane .bubble'), 'Thanks for the launch!')
      const key = (await api.ok('inbox.threads', {})).threads.find(
        (t: any) => t.snippet === 'Thanks for the launch!',
      ).key
      // X takes a while to answer; the person answers, then marks it done.
      up.fail['api.x.com/2/tweets'] = {
        status: 200,
        body: null,
        lost: true,
        hangMs: 1500,
        method: 'POST',
      }
      await page.locator('#reply-in').fill('You are welcome!')
      await page.locator('#reply-in').press('Enter')
      await page.locator('.ib-head').getByRole('button', { name: 'Done' }).click()
      await see(page.locator('.toast'), 'Marked as done')
      await see(page.locator('.toast'), 'Reply sent')
      await page.waitForLoadState('networkidle')
      // Finished, as the person asked: not back in the list.
      expect((await api.ok('inbox.threads', {})).threads.map((t: any) => t.key)).not.toContain(key)
      expect(await page.locator('.th', { hasText: 'You are welcome!' }).count()).toBe(0)
      await page.close()
    })
  })

  describe('the Inbox with a mouse', () => {
    test('a conversation opened just after Done on another one stays open', async () => {
      const { up, s, api, mention, open } = await fresh()
      up.state.xMentions = [
        mention('881', '7', 'Newest question', 0),
        mention('882', '8', 'Middle question', 60_000),
        mention('883', '9', 'Oldest question', 120_000),
      ]
      await api.ok('inbox.sync')
      const page = await open()
      await page.route('**/api/rpc/inbox/setDone', async (r) => {
        await Bun.sleep(700)
        await r.continue()
      })
      await page.goto(s.base + 'inbox')
      await see(page.locator('.ib-pane .bubble'), 'Newest question')
      await page.locator('.ib-head').getByRole('button', { name: 'Done' }).click()
      await page.locator('.th', { hasText: 'Oldest question' }).click()
      await see(page.locator('.toast'), 'Marked as done')
      await gone(page.locator('.th', { hasText: 'Newest question' }))
      await page.waitForLoadState('networkidle')
      await see(page.locator('.ib-pane .bubble'), 'Oldest question')
      await page.close()
    })

    test('a double-click on Done finishes one conversation, not the next one too', async () => {
      const { up, s, api, mention, open } = await fresh()
      up.state.xMentions = [
        mention('851', '7', 'Newest question', 0),
        mention('850', '8', 'Older question', 60_000),
      ]
      await api.ok('inbox.sync')
      const page = await open()
      await page.goto(s.base + 'inbox')
      // Both looked at, the newest open again.
      await page.locator('.th', { hasText: 'Older question' }).click()
      await see(page.locator('.ib-pane .bubble'), 'Older question')
      await page.locator('.th', { hasText: 'Newest question' }).click()
      await see(page.locator('.ib-pane .bubble'), 'Newest question')
      // A double-click as a person makes one.
      const b = (await page
        .locator('.ib-head')
        .getByRole('button', { name: 'Done' })
        .boundingBox())!
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
      await page.mouse.down()
      await page.waitForTimeout(60)
      await page.mouse.up()
      await page.waitForTimeout(150)
      await page.mouse.down({ clickCount: 2 })
      await page.waitForTimeout(60)
      await page.mouse.up({ clickCount: 2 })
      await page.waitForTimeout(1000)
      await page.waitForLoadState('networkidle')
      const open2 = (await api.ok('inbox.threads', {})).threads.map((t: any) => t.snippet)
      expect(open2).toEqual(['Older question'])
      await page.close()
    })
  })

  describe('the Inbox with a screen reader', () => {
    test('a screen reader hears that a reply is too long', async () => {
      const { up, s, api, mention, open } = await fresh()
      up.state.xMentions = [mention('861', '7', 'Tell me everything')]
      await api.ok('inbox.sync')
      const page = await open()
      await page.goto(s.base + 'inbox')
      await see(page.locator('.ib-pane .bubble'), 'Tell me everything')
      await page.locator('#reply-in').fill('a'.repeat(290))
      await see(page.locator('.reply-left'), '10 over')
      // What the reply box is described by, or a live region, says it.
      const heard = await page.evaluate(() => {
        const box = document.getElementById('reply-in')!
        const ids = (box.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean)
        const described = ids.map((id) => document.getElementById(id)?.textContent ?? '')
        const live = [
          ...document.querySelectorAll('[aria-live], [role=status], [role=alert], [role=log]'),
        ].map((e) => e.textContent ?? '')
        return [...described, ...live].join(' | ')
      })
      expect(heard).toContain('10 over')
      await page.close()
    })

    test('a screen reader hears a new message in the open conversation', async () => {
      const { up, s, api, mention, open } = await fresh()
      up.state.xMentions = [mention('871', '7', 'First message')]
      await api.ok('inbox.sync')
      const page = await open(true)
      await page.goto(s.base + 'inbox')
      await see(page.locator('.ib-pane .bubble'), 'First message')
      up.state.xMentions = [mention('872', '7', 'Second message'), ...up.state.xMentions]
      await api.ok('inbox.sync')
      await nextLook(page.locator('.ib-pane .bubble'), 'Second message')
      const live = await page
        .locator('.ib-pane .bubble', { hasText: 'Second message' })
        .evaluate((el) => !!el.closest('[aria-live], [role=log], [role=status], [role=alert]'))
      expect(live).toBe(true)
      await page.close()
    })
  })
})
