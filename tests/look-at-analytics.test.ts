// The Analytics page: numbers, charts and the best hours, on a computer and a phone.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { type Browser, devices, type Page } from 'playwright'

import { type Scope, SCOPE_LABEL } from '../src/core/scopes'
import {
  browser,
  errors,
  gone,
  launch,
  login,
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
  connectTelegram,
  mcpClient,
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

describe('the Analytics page', () => {
  test('inbox, media and analytics show real data', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const m = await uploadPng(c, 'cover.png', '')
    const p = await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Analytics day',
      overrides: { bluesky: 'Analytics day in the sky' },
      media: [{ id: m.id, alt: 'A cover' }],
      action: 'now',
    })
    const hourAgo = new Date(Date.now() - 61 * 60_000).toISOString()
    const got = await waitForPost(c, p.id, 'published')
    up.state.xMentions = [
      {
        id: '901',
        text: 'Nice one',
        author_id: '7',
        conversation_id: got.targets.find((t: any) => t.channelId === 'x').remoteId,
        created_at: hourAgo,
      },
    ]
    await c.ok('inbox.sync')

    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Desk')
    await page.getByRole('link', { name: /^Inbox/ }).click()
    await see(page.locator('.th'), 'Xavier')
    await see(page.locator('.th', { hasText: 'Xavier' }).locator('.th-time'), /^1 hour ago$/)
    // A reply says when it is close to the channel's limit, and can't be sent past it.
    const box = page.locator('#reply-in')
    await box.fill('a'.repeat(281))
    await see(page.locator('.reply-left'), /^1 over$/)
    expect(await page.getByRole('button', { name: 'Send', exact: true }).isDisabled()).toBe(true)
    // Enter sends; Shift+Enter starts a new line.
    await box.fill('Thanks!')
    await box.press('Shift+Enter')
    await box.pressSequentially('See you')
    // The Enter that ends a word typed with a Vietnamese or Japanese keyboard, as Safari sends it.
    await box.evaluate((el) =>
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true })),
    )
    await Bun.sleep(500)
    expect(await page.locator('.msg-me').count()).toBe(0)
    await box.press('Enter')
    await see(page.locator('.msg-me'), 'See you')
    expect(await page.locator('.msg-me .bubble').last().textContent()).toBe('Thanks!\nSee you')
    await shot(page, '07-inbox')
    await page.getByRole('link', { name: 'Media' }).click()
    await see(page.locator('.mtile'), 'cover.png')
    await page.locator('.mtile').first().click()
    await shot(page, '08-media')
    await page.getByRole('link', { name: 'Analytics', exact: true }).click()
    await see(page.locator('.kpi').nth(1), '500')
    // Its photo tells it from others, also without words.
    await see(page.locator('.tops .trow img.thumb'))
    await shot(page, '09-analytics')
    // By channel, Bluesky has no views to show, but its engagements count like X's.
    const sky = page.locator('.chrow').filter({ has: page.locator('.t-bluesky') })
    await see(sky.locator('.cheng'), '13')
    expect(await sky.locator('.share > span').boundingBox()).toMatchObject({
      width: expect.toSatisfy((w: number) => w > 5),
    })
    // One post on several channels is one top post. With a channel picked, it opens as that
    // channel got it, to read it whole or use it again.
    await see(page.getByRole('button', { name: /^Analytics day/ }))
    expect(await page.getByRole('button', { name: /^Analytics day/ }).count()).toBe(1)
    await page.locator('.anch', { hasText: 'Me on Bluesky' }).click()
    await page.getByRole('button', { name: 'Analytics day in the sky' }).click()
    await see(page.getByRole('dialog'), 'Duplicate')
    expect(await page.getByLabel('Post text').inputValue()).toBe('Analytics day in the sky')
    await page.keyboard.press('Escape')
    await gone(page.getByRole('dialog'))
    await page.locator('.anch', { hasText: 'All channels' }).click()
    await page.setViewportSize({ width: 390, height: 844 })
    await see(page.locator('.kpi').nth(1), '500')
    await see(sky.locator('.cheng'), '13')
    await shot(page, '09b-phone-analytics')
    await page.close()
  })

  test('analytics offers only channels with numbers, and shows all channels again when the one picked is removed', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    await connectTelegram(c)
    await connectMastodon(c)
    const name = async (id: string) => {
      const ch = (await c.ok<any[]>('channels.list')).find((x) => x.id === id)
      return ch.account?.name ?? ch.name
    }
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Numbers')
    await page.goto(s.base + 'analytics')
    const chips = page.locator('.an-chs .anch')
    await see(chips, await name('mastodon'))
    // Telegram reports no numbers, so there is nothing to pick it for.
    expect(await chips.allInnerTexts()).not.toContain(await name('telegram'))
    await chips.filter({ hasText: await name('mastodon') }).click()
    await see(page.locator('.anch-on'), await name('mastodon'))
    await c.ok('channels.remove', { id: 'mastodon' })
    // The app checks again when its window comes back into focus.
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
    await see(page.locator('.anch-on'), 'All channels')
    await page.close()
  })

  test('no errors in the browser console', () => {
    expect(errors).toEqual([])
  })
})

describe('the Analytics screen', () => {
  let s: Server, up: ReturnType<typeof startUpstream>, browser: Browser
  async function login(page: Page, srv: Server, scope: Scope, name: string) {
    await page.goto(srv.base)
    await page.getByRole('button', { name: SCOPE_LABEL[scope], exact: true }).click()
    await page.locator('#code-in').fill(await srv.code(scope, name))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await gone(page.locator('#code-in'))
  }
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    browser = await launch()
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const p = await c.ok('posts.save', {
      channels: ['x', 'facebook'],
      text: 'Numbers',
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    // X counted 9,960 views and one like; the numbers are fresh, so opening Analytics asks no one.
    const db = serverDb(s)
    db.run(
      `INSERT OR REPLACE INTO metrics (post_id, channel_id, impressions, likes, reposts, replies, clicks, fetched_at)
       VALUES (?, 'x', 9960, 1, 0, 0, 0, ?), (?, 'facebook', 0, 0, 0, 0, 0, ?)`,
      [p.id, Date.now(), p.id, Date.now()],
    )
    db.close()
  })
  afterAll(async () => {
    await browser?.close()
    await s.stop()
    void up.stop()
  })

  test('9,960 views show as 10K everywhere, as the chart scale says', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await login(page, s, 'full', 'Desk')
    await page.goto(new URL('analytics', s.base).toString())
    const impressions = page.locator('.kpi').nth(1).locator('.kpi-v')
    await impressions.waitFor({ timeout: T })
    expect(await impressions.innerText()).toBe('10K')
    expect(await page.locator('.yax span').first().innerText()).toBe('10K')
    const xRow = page.locator('.chrow').filter({ hasText: 'Me on X' })
    expect(await xRow.locator(':scope > span').nth(2).innerText()).toBe('10K')
    await page.close()
  })

  test('a time of the week is read out with how its posts did', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await login(page, s, 'full', 'Reader')
    await page.goto(new URL('analytics', s.base).toString())
    await page.locator('.hm').first().waitFor({ timeout: T })
    const busy = (await page.locator('.hmap .hm .sr').allInnerTexts()).filter(
      (t) => !t.endsWith(': no posts'),
    )
    expect(busy).toHaveLength(1)
    expect(busy[0]).toMatch(/^\w{3} \d+–\d+h: typically 1\.0× the usual \(1 post\)$/)
    expect(await page.locator('.hmap .hm[title*=": typically 1.0× the usual ("]').count()).toBe(1)
    await page.close()
  })

  test('on a 320px phone the heat map’s hours each stay on one line', async () => {
    const ctx = await browser.newContext({ ...devices['iPhone SE'], locale: 'en-US' })
    const page = await ctx.newPage()
    await login(page, s, 'full', 'Small phone')
    await page.goto(new URL('analytics', s.base).toString())
    await page.locator('.hm-head span').nth(1).waitFor({ timeout: T })
    const lines = await page.evaluate(() =>
      Object.fromEntries(
        [...document.querySelectorAll('.hm-head span')]
          .filter((e) => e.textContent.trim())
          .map((e) => {
            const r = document.createRange()
            r.selectNodeContents(e)
            return [e.textContent, r.getClientRects().length]
          }),
      ),
    )
    expect(Object.values(lines).every((n) => n === 1)).toBe(true)
    expect(Object.keys(lines)).toHaveLength(8)
    await ctx.close()
  })

  test('Analytics says which hours your posts do best at, not when most went out, and leads to your posting times', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    const c2 = await signIn(s2, 'full', 'API')
    await c2.ok('settings.finishSetup')
    await connectAll(c2)
    const db = serverDb(s2)
    // Ten posts at 10 AM with 4 likes each, three at 7 PM with 9.
    const put = (id: string, day: number, hour: number, likes: number, on = 'bluesky') => {
      const at = new Date()
      at.setUTCDate(at.getUTCDate() - day)
      at.setUTCHours(hour, 0, 0, 0)
      const t = +at
      db.run(
        "INSERT INTO posts (id, status, text, thread, attempts, published_at, created_at, updated_at) VALUES (?, 'published', ?, '[]', 0, ?, ?, ?)",
        [id, id, t, t, t],
      )
      db.run(
        "INSERT INTO post_targets (post_id, channel_id, status, published_at, remote_id) VALUES (?, ?, 'published', ?, ?)",
        [id, on, t, id],
      )
      db.run('INSERT INTO metrics (post_id, channel_id, likes, fetched_at) VALUES (?, ?, ?, ?)', [
        id,
        on,
        likes,
        Date.now(),
      ])
    }
    for (let i = 1; i <= 10; i++) put(`morning${i}`, i, 10, 4)
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await login(page, s2, 'full', 'Desk')
    await page.goto(new URL('analytics', s2.base).toString())
    const best = page.locator('.an-sec', { hasText: 'When your posts do best' })
    // All at one time of day: nothing to compare it with.
    await see(best, 'No best hours yet')
    const each = page.locator('.an-sec', { hasText: 'each post went out' })
    await see(each, 'by the day each post went out. Bluesky does not report impressions.')
    // Nor are the same numbers at another time.
    for (let i = 1; i <= 3; i++) put(`noon${i}`, i, 13, 4)
    await page.reload()
    await see(best.locator('.hm'), '12–15h: typically 1.0× the usual (1 post)')
    await see(best, 'No best hours yet')
    for (let i = 1; i <= 3; i++) put(`evening${i}`, i, 19, 9)
    await page.reload()
    await see(best, 'Best: 18–21h')
    await see(best.locator('.hm'), '18–21h: typically 1.8× the usual (1 post)')
    // An account with more followers, posting in the morning, does not make mornings the best.
    for (let i = 1; i <= 4; i++) put(`large${i}`, i, 10, 90, 'x')
    await connectTelegram(c2)
    put('told', 1, 10, 0, 'telegram')
    await page.reload()
    await see(page.locator('.kpis'), '439')
    await see(
      each,
      '. Bluesky does not report impressions. Telegram has no numbers, so it is left out.',
    )
    await see(best, 'Best: 18–21h')
    await best.scrollIntoViewIfNeeded()
    await shot(page, '09e-best-hours')
    // An old post that did well is found again in the year.
    put('classic', 200, 10, 99)
    const top = page.locator('.tops .trow').nth(1)
    expect(await top.innerText()).toContain('large')
    await page.getByRole('button', { name: '1 year' }).click()
    await see(top, 'classic')
    // One hit in the morning does not make mornings the best.
    await see(best, 'Best: 18–21h')
    const weeks = page.locator('.bar')
    expect(await weeks.count()).toBe(52)
    const labels = await weeks.evaluateAll((all) => all.map((b) => b.ariaLabel!))
    expect(labels.filter((l) => !l.endsWith(': 0 engagements'))).toHaveLength(3)
    expect(labels.filter((l) => /^Week from \w+ \d+: 99 engagements$/.test(l))).toHaveLength(1)
    await shot(page, '09f-year')
    await best.getByRole('button', { name: 'Posting times' }).click()
    // There it says so for each channel: X has posts at one time of day only.
    const slots = page.getByRole('region', { name: 'Posting times' }).locator('.qs-row')
    await see(
      slots.filter({ hasText: 'Me on Bluesky' }),
      'Its posts did best from 6:00 PM to 9:00 PM',
    )
    expect(await slots.filter({ hasText: 'did best' }).count()).toBe(1)
    await shot(page, '09h-posting-times')
    // And where a post gets its time.
    await page.getByRole('button', { name: 'New post' }).first().click()
    const when = page.locator('.when')
    await see(when, 'Posts did best on Bluesky from 6:00 PM to 9:00 PM.')
    await when.scrollIntoViewIfNeeded()
    await shot(page, '09i-best-hours-in-a-post')
    await page.close()
    await s2.stop()
    void up2.stop()
  })

  test('a whole month can be looked at and printed, for the report a client gets each month', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    const c2 = await signIn(s2, 'full', 'API')
    await c2.ok('settings.finishSetup')
    await connectAll(c2)
    const { token } = await c2.ok('tokens.create', { name: 'Agent', scope: 'read' })
    const db = serverDb(s2)
    const now = new Date()
    /** So many months back, on that day; day 0 is the last of the month before. */
    const day = (months: number, date: number, time = '00:00') =>
      new Date(
        +new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, date)) +
          +new Date(`1970-01-01T${time}Z`),
      )
    const put = (id: string, at: Date, likes: number) => {
      const t = +at
      db.run(
        "INSERT INTO posts (id, status, text, thread, attempts, published_at, created_at, updated_at) VALUES (?, 'published', ?, '[]', 0, ?, ?, ?)",
        [id, id, t, t, t],
      )
      db.run(
        "INSERT INTO post_targets (post_id, channel_id, status, published_at, remote_id) VALUES (?, 'bluesky', 'published', ?, ?)",
        [id, t, id],
      )
      db.run(
        "INSERT INTO metrics (post_id, channel_id, likes, fetched_at) VALUES (?, 'bluesky', ?, ?)",
        [id, likes, Date.now()],
      )
    }
    put('The month before', day(1, 0, '23:50'), 4)
    put('First day', day(1, 1, '00:10'), 5)
    put('Last day', day(0, 0, '23:50'), 7)
    put('This month', day(0, 1), 50)
    const { accountId } = db
      .query("SELECT account_id AS accountId FROM channels WHERE id = 'bluesky'")
      .get() as { accountId: string }
    for (const [at, count] of [
      [day(1, 1), 100],
      [day(0, 0), 130],
      [day(0, 1), 900],
    ] as const)
      db.run(
        'INSERT OR REPLACE INTO followers (channel_id, account_id, day, count) VALUES (?, ?, ?, ?)',
        ['bluesky', accountId, at.toISOString().slice(0, 10), count],
      )

    const page = track(await browser.newPage({ ...devices['iPhone SE'] }))
    await login(page, s2, 'full', 'Phone')
    await page.goto(new URL('analytics', s2.base).toString())
    await page.getByRole('button', { name: 'Month', exact: true }).click()
    const tops = page.locator('.tops')
    await gone(tops.getByText('This month'))
    await see(tops, 'Last day')
    expect(await tops.locator('.tpost-text').allInnerTexts()).toEqual(['Last day', 'First day'])
    const lastDay = day(0, 0)
    expect(await page.locator('.bar').count()).toBe(lastDay.getUTCDate())
    await see(page.locator('.kpi', { hasText: 'Engagements' }), '+200%')
    const fan = page.locator('.fan', { hasText: 'Me on Bluesky' })
    await see(fan, '130')
    await see(fan, '+30')
    // Every choice of time is in view, on the smallest phone too.
    const range = page.getByRole('group', { name: 'Time range' })
    expect(await range.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - screen.width)).toBe(0)
    await shot(page, '09g-last-month')
    // And any month before it: a client may ask for the numbers of an older one.
    const name = (d: Date) =>
      d.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
    await see(page.locator('.an-month'), name(lastDay))
    const [before, next] = ['Previous month', 'Next month'].map((name) =>
      page.getByRole('button', { name }),
    )
    expect(await next.isDisabled()).toBe(true)
    await before.click()
    await see(page.locator('.an-month'), name(day(1, 0)))
    await gone(tops.getByText('Last day'))
    await see(tops, 'The month before')
    expect(await tops.locator('.tpost-text').allInnerTexts()).toEqual(['The month before'])
    // It is there again after a reload, and forward leads back to last month.
    await page.reload()
    await see(tops, 'The month before')
    await next.click()
    await see(tops, 'Last day')
    await page.emulateMedia({ media: 'print' })
    const mon = (d: Date) =>
      d.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        timeZone: 'UTC',
      })
    await see(
      page.locator('.print-only').first(),
      `All channels, ${mon(day(1, 1))} to ${mon(lastDay)}, compared with the month before`,
    )
    // How the numbers are read is for you, not for the client.
    expect(await page.getByText('Counted once a day').isVisible()).toBe(false)
    await page.emulateMedia({ media: 'screen' })

    // Or any days: here the last of one month and the first of the next.
    await range.getByRole('button', { name: 'Dates' }).click()
    const iso = (d: Date) => d.toISOString().slice(0, 10)
    const span = { from: iso(day(1, 0)), to: iso(day(1, 1)) }
    await page.getByLabel('Last day').fill(span.to)
    await see(page.getByText('The first day comes after the last.'))
    await page.getByLabel('First day').fill(span.from)
    await gone(page.getByText('The first day comes after the last.'))
    await gone(tops.getByText('Last day'))
    await see(tops, 'The month before')
    expect((await tops.locator('.tpost-text').allInnerTexts()).toSorted()).toEqual([
      'First day',
      'The month before',
    ])
    expect(await page.locator('.bar').count()).toBe(2)
    expect(await range.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - screen.width)).toBe(0)
    await shot(page, '09h-any-days')
    await page.reload()
    await see(tops, 'The month before')
    expect(await page.getByLabel('First day').inputValue()).toBe(span.from)
    // A whole year in one press: that of the post of the month before.
    const which = span.from.slice(0, 4)
    await page.locator('.an-dates').getByRole('button', { name: which }).click()
    expect(await page.getByLabel('First day').inputValue()).toBe(`${which}-01-01`)
    const today = iso(now)
    expect(await page.getByLabel('Last day').inputValue()).toBe(
      today.startsWith(which) ? today : `${which}-12-31`,
    )
    await until(async () => (await page.locator('.bar').count()) > 2)
    await shot(page, '09h-last-year')
    await page.close()

    const ask = async (period: object) => {
      const { body } = await mcpClient(s2.base, token)('tools/call', {
        name: 'get_analytics',
        arguments: period,
      })
      return body.result
    }
    const told = (await ask({ month: iso(lastDay).slice(0, 7) })).structuredContent
    expect(told.kpis.current).toMatchObject({ posts: 2, engagements: 12 })
    expect(told.kpis.previous).toMatchObject({ posts: 1, engagements: 4 })
    expect((await ask({ month: iso(now).slice(0, 7) })).content[0].text).toBe(
      'Pick a month that is over. For this one, use the last 30 days.',
    )
    expect((await ask(span)).structuredContent.kpis.current).toMatchObject({ posts: 2 })
    for (const [period, wrong] of [
      [{ from: span.from }, 'Give both days, like 2026-11-30.'],
      [{ from: '2024-01-01', to: '2025-06-01' }, 'Pick a year at most.'],
      [{ ...span, to: '2999-01-01' }, 'The last day is still to come.'],
    ] as const)
      expect((await ask(period)).content[0].text).toBe(wrong)
    await s2.stop()
    void up2.stop()
  })

  test('Analytics says which kind of post does best, for what each channel usually gets', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    const c2 = await signIn(s2, 'full', 'API')
    await c2.ok('settings.finishSetup')
    await connectAll(c2)
    const db = serverDb(s2)
    const out = async (channel: string, n: number, likes: number, more: object = {}) => {
      const { id } = await c2.ok('posts.save', {
        channels: [channel],
        text: `Post ${n}`,
        action: 'now',
        ...more,
      })
      await waitForPost(c2, id, 'published')
      db.run(
        'INSERT OR REPLACE INTO metrics (post_id, channel_id, likes, fetched_at) VALUES (?, ?, ?, ?)',
        [id, channel, likes, Date.now()],
      )
      return id as string
    }
    const photo = await uploadPng(c2, 'sea.png', 'The sea')
    // Nobody reacts on Facebook yet, which says nothing about links.
    for (let n = 1; n <= 3; n++)
      await out('facebook', n, 0, { text: `Go to https://a.example/${n}` })
    // X has the larger audience, and its posts are words only. On Bluesky photos get three times as much.
    for (let n = 1; n <= 3; n++) await out('x', n, 100)
    for (let n = 1; n <= 3; n++) await out('bluesky', n, 5)
    let last = ''
    for (let n = 1; n <= 3; n++) last = await out('bluesky', n, 15, { media: [{ id: photo.id }] })
    for (let n = 1; n <= 2; n++)
      await out('bluesky', n, 10, { text: `See https://example.com/${n}` })

    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await login(page, s2, 'full', 'Desk')
    await page.goto(new URL('analytics', s2.base).toString())
    const kinds = page.locator('.kinds li')
    await see(kinds.nth(1))
    // Two posts with a link are too few to say.
    const rows = async () => (await kinds.allInnerTexts()).map((t) => t.replace(/\s+/g, ' '))
    expect(await rows()).toEqual(['One photo 3 posts 1.5×', 'Words only 6 posts 0.8×'])
    await page.locator('.kinds').scrollIntoViewIfNeeded()
    await shot(page, '09g-kinds')
    // Once its photo is deleted here, it still counts as a photo, and the post says what it had.
    await c2.ok('media.remove', { id: photo.id })
    await page.reload()
    await see(kinds.nth(1))
    expect((await rows())[0]).toBe('One photo 3 posts 1.5×')
    await page.goto(`${s2.base}?post=${last}`)
    await see(page.getByRole('dialog'), 'Its photo was deleted here. It is still on the channel.')
    await page.close()
    db.close()
    await s2.stop()
    void up2.stop()
  })

  test('on a phone, a finger sliding along the chart reads each day, and no label leaves the screen', async () => {
    const ctx = await browser.newContext({ ...devices['iPhone 13'], locale: 'en-US' })
    const page = await ctx.newPage()
    await login(page, s, 'full', 'Finger')
    await page.goto(new URL('analytics', s.base).toString())
    const bars = page.locator('.bars')
    await bars.waitFor({ timeout: T })
    await bars.evaluate((el) => el.scrollIntoView({ block: 'center' }))
    const { x, y, width } = (await bars.boundingBox())!
    const cdp = await ctx.newCDPSession(page)
    const touch = (type: 'touchStart' | 'touchMove', at: number) =>
      cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: [{ x: x + at * (width - 1), y: y + 90 }],
      })
    const labels = await page.locator('.bar .tip').allTextContents()
    const read = page.locator('.tip:visible')
    await touch('touchStart', 0)
    expect(await read.allTextContents()).toEqual([labels[0]])
    for (let i = 1; i <= 10; i++) await touch('touchMove', i / 20)
    await until(async () => (await read.textContent()) === labels[14])
    for (let i = 11; i <= 20; i++) await touch('touchMove', i / 20)
    await until(async () => (await read.textContent()) === labels[29])
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - screen.width),
    ).toBeLessThanOrEqual(0)
    await ctx.close()
  })

  test('Analytics says it is loading while the numbers are fetched', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    const c2 = await signIn(s2, 'full', 'API')
    await c2.ok('settings.finishSetup')
    await connectAll(c2)
    const p = await c2.ok('posts.save', { channels: ['bluesky'], text: 'Slow', action: 'now' })
    await waitForPost(c2, p.id, 'published')
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await login(page, s2, 'full', 'Desk')
    // Bluesky takes 5 seconds to give the numbers (a few hundred Facebook posts take as long).
    up2.fail['app.bsky.feed.getPosts'] = { status: 200, body: null, lost: true, hangMs: 5000 }
    await page.goto(new URL('analytics', s2.base).toString())
    await page.getByRole('link', { name: 'Analytics' }).first().waitFor({ timeout: T })
    await Bun.sleep(2000)
    await see(page.getByRole('status'), 'Loading the numbers…')
    await page.locator('.an').waitFor({ timeout: T })
    await page.close()
    await s2.stop()
    void up2.stop()
  })

  test('a week of Telegram posts does not say that nothing went out', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    const c2 = await signIn(s2, 'full', 'API')
    await c2.ok('settings.finishSetup')
    await connectTelegram(c2)
    for (const text of ['Monday news', 'Tuesday news']) {
      const p = await c2.ok('posts.save', { channels: ['telegram'], text, action: 'now' })
      await waitForPost(c2, p.id, 'published')
    }
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await login(page, s2, 'full', 'Desk')
    await page.goto(new URL('analytics', s2.base).toString())
    await page.locator('.tops .empty').waitFor({ timeout: T })
    expect(await page.locator('.tops .empty').innerText()).toBe(
      'No posts with numbers in this range.',
    )
    await page.close()
    await s2.stop()
    void up2.stop()
  })

  test('every post can be downloaded with its link and numbers, for a spreadsheet', async () => {
    const c = await signIn(s, 'full', 'API')
    const text = '=1+1 is\n"two", với dấu'
    const p = await c.ok('posts.save', { channels: ['x'], text, action: 'now' })
    const { publishedAt } = await waitForPost(c, p.id, 'published')
    const { url } = (await c.ok('analytics.report', { days: 7, all: true })).each.find(
      (t: any) => t.postId === p.id,
    )
    expect(url).toStartWith('https://x.com/')
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await login(page, s, 'read', 'Accountant')
    await page.goto(new URL('analytics', s.base).toString())
    await see(page.locator('.trow', { hasText: 'với dấu' }))
    const [file] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Download all as CSV' }).click(),
    ])
    expect(file.suggestedFilename()).toMatch(/^posts-\d{4}-\d\d-\d\d\.csv$/)
    const csv = await Bun.file(await file.path()).text()
    const [head, ...rows] = csv.split('\r\n')
    expect(head).toEndWith(
      'Date,Channel,Account,Post,Link,Labels,Impressions,Engagements,Likes,Reposts,Replies,Saves,Clicks,Watched (seconds),Skipped (%)',
    )
    expect(rows).toHaveLength(3)
    expect(rows.find((r) => r.includes('9960'))).toMatch(
      /,X,Me on X,Numbers,https:.*,9960,1,1,0,0,0,0,,$/,
    )
    // Text that starts with "=" is no formula to a spreadsheet.
    const at = new Date(publishedAt).toISOString().slice(0, 16).replace('T', ' ')
    expect(rows.find((r) => r.includes('two'))).toStartWith(
      `${at},X,Me on X,"'=1+1 is\n""two"", với dấu",${url},`,
    )
    await page.close()
  })

  test('it says how long people usually wait for your answer, against the time before', async () => {
    const c = await signIn(s, 'full', 'Answers')
    const MIN = 60_000
    const db = serverDb(s)
    const add = db.prepare(
      `INSERT INTO inbox (id, channel_id, remote_id, thread_key, author_name, text, mine, created_at)
       VALUES (?1, 'x', ?1, ?2, 'Ann', 'Hm', ?3, ?4)`,
    )
    let n = 0
    /** They write twice, and you answer this many minutes after the first. */
    const talk = (daysAgo: number, wait: number | null) => {
      const at = Date.now() - daysAgo * 86400_000
      const thread = `x:wait${n}`
      add.run(`w${n++}`, thread, 0, at)
      add.run(`w${n++}`, thread, 0, at + MIN)
      if (wait) add.run(`w${n++}`, thread, 1, at + wait * MIN)
      return thread
    }
    const answers = async () => (await c.ok('analytics.report', { days: 7 })).answers
    talk(2, 30)
    talk(2, null) // not answered: that is not a wait yet
    const thread = talk(3, 45)
    expect(await answers()).toBeNull()
    talk(3, 60 * 24 * 2)
    expect(await answers()).toEqual({ minutes: 45, before: null })
    for (const wait of [300, 310, 320]) talk(10, wait)
    expect(await answers()).toEqual({ minutes: 45, before: 310 })
    // They write once more, and wait again.
    add.run('more', thread, 0, Date.now() - 86400_000)
    add.run('again', thread, 1, Date.now() - 86400_000 + 20 * MIN)
    expect(await answers()).toEqual({ minutes: 45, before: 310 })
    const page = await browser.newPage()
    await login(page, s, 'read', 'Waits')
    await page.goto(new URL('analytics?days=7', s.base).toString())
    const tile = page.locator('.kpi', { hasText: 'Time to answer' })
    await see(tile.locator('.kpi-v'), '45 min')
    await see(tile.locator('.kpi-up'), 'was 5 h')
    await shot(page, 'time-to-answer')
    await page.setViewportSize({ width: 390, height: 844 })
    await shot(page, 'time-to-answer-phone')
    await page.close()
    db.close()
  })

  test('it says who writes to you most, and opens your conversation with them', async () => {
    const db = serverDb(s)
    const add = db.prepare(
      `INSERT INTO inbox (id, channel_id, remote_id, thread_key, author_name, author_handle, text, mine, created_at, found_by, hidden)
       VALUES (?1, 'x', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
    )
    let n = 0
    type Said = {
      handle?: string | null
      daysAgo?: number
      mine?: 0 | 1
      foundBy?: string
      hidden?: 1
    }
    const say = (name: string, times: number, { daysAgo = 1, mine = 0, ...more }: Said = {}) => {
      const handle = more.handle === undefined ? `@${name.toLowerCase()}` : more.handle
      for (let i = 0; i < times; i++) {
        const at = Date.now() - daysAgo * 86400_000 - i * 60_000
        add.run(
          `r${n++}`,
          `x:r:${name}:${i}`,
          name,
          handle,
          `Hi ${i}`,
          mine,
          at,
          more.foundBy ?? null,
          more.hidden ?? 0,
        )
      }
    }
    say('Mai', 5)
    // Under a new name, still the same person: the newest is shown.
    say('Mai', 2, { daysAgo: 3, handle: '@mai' })
    say('Mai Le', 1, { daysAgo: 0, handle: '@mai' })
    say('Tom', 4)
    // None of these write to you often: too few, long ago, nobody known, found by a word, hidden, yourself.
    say('Few', 2)
    say('Old', 9, { daysAgo: 20 })
    say('Someone', 9, { handle: null })
    say('Found', 9, { foundBy: 'rye' })
    say('Spam', 9, { hidden: 1 })
    say('Me', 9, { mine: 1 })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, s, 'read', 'Regulars')
    await page.goto(new URL('analytics?days=7', s.base).toString())
    const part = page.getByRole('region', { name: 'Who writes to you most' })
    await see(part)
    const rows = part.getByRole('button')
    const all = (await rows.allInnerTexts()).map((x) => x.replace(/\s+/g, ' ').trim())
    expect(all.filter((x) => !x.includes('Ann'))).toEqual(['X X Mai Le 8', 'X X Tom 4'])
    await part.scrollIntoViewIfNeeded()
    await shot(page, 'who-writes-most')
    await rows.filter({ hasText: 'Mai Le' }).click()
    await see(page.locator('.ib-thread'), 'Hi 0')
    await see(page.locator('.th-author').last(), 'Mai Le')
    db.run("DELETE FROM inbox WHERE id LIKE 'r%'")
    db.close()
    await page.close()
  })

  test('the page prints as a report: its days, its charts in colour, and nothing to press', async () => {
    const page = await browser.newPage({ colorScheme: 'dark' })
    await page.addInitScript(() => {
      window.print = () => document.body.setAttribute('data-printed', '')
    })
    await login(page, s, 'read', 'Boss')
    await page.goto(new URL('analytics', s.base).toString())
    await page.getByRole('button', { name: 'Print or save as PDF' }).click()
    await page.locator('body[data-printed]').waitFor()
    const report = page.getByText(
      /^All channels, \w+ \d+, \d{4} to \w+ \d+, \d{4}, compared with the 30 days before$/,
    )
    expect(await report.isVisible()).toBe(false)

    await page.emulateMedia({ media: 'print' })
    await see(report)
    expect(await page.getByRole('navigation').isVisible()).toBe(false)
    expect(await page.getByRole('button', { name: /PDF|CSV|7 days|New post/ }).count()).toBe(0)
    const look = (css: string) =>
      page
        .locator('.bar-fill')
        .first()
        .evaluate((el, name) => getComputedStyle(el).getPropertyValue(name), css)
    expect(await look('print-color-adjust')).toBe('exact')
    // White paper, also from a device set to dark.
    expect((await look('--bg')).trim()).toBe('#fff')
    expect((await look('--text')).trim()).toBe('#1f1b16')
    await page.close()
  })
})
