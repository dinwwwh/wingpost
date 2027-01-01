// The web app on phones, tablets and big screens, in light and dark, and for people who see or type otherwise.
import { describe, expect, test } from 'bun:test'

import { devices, type Locator, type Page } from 'playwright'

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
  track,
  up,
} from './browser'
import {
  connectAll,
  connectInstagramFb,
  connectMastodon,
  connectPixelfed,
  connectThreads,
  connectYouTube,
  connectZernio,
  cutOff,
  serverDb,
  signIn,
  startServer,
  until,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

describe('the app on any screen', () => {
  test('on an iPhone, text fields are big enough that Safari does not zoom in on them', async () => {
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
    const ctx = await browser.newContext({ ...devices['iPhone 13'] })
    const page = track(await ctx.newPage())
    await login(page, 'full', 'iPhone')
    const sizes = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('input:not([type=checkbox]), select, textarea')].map((e) =>
          parseFloat(getComputedStyle(e).fontSize),
        ),
      )
    await page.goto(s.base + 'settings/general')
    await see(page.locator('input.input'))
    expect(Math.min(...(await sizes()))).toBe(16)
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    await see(page.locator('#cm-text'))
    expect(Math.min(...(await sizes()))).toBe(16)
    await ctx.close()
  })

  test('every screen fits the smallest phone, with nothing cut off at the side', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    // Every screen has something on it, with a long word (as in a link): a published post with a
    // reply, a scheduled post, and a file with a long name.
    const word = 'y'.repeat(80)
    const p = await api.ok('posts.save', { channels: ['x'], text: `Long ${word}`, action: 'now' })
    const got = await waitForPost(api, p.id, 'published')
    up.state.xMentions = [
      {
        id: '990',
        text: `Reply ${word}\nOn a second line`,
        author_id: '7',
        conversation_id: got.targets[0].remoteId,
        created_at: new Date().toISOString(),
      },
    ]
    await api.ok('inbox.sync')
    await api.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: `Later ${word}`,
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 3600_000),
    })
    await uploadPng(api, `${word}.png`, '')
    // Names people type, as one long word: a group, a token and this session.
    const group = await api.ok('groups.save', { name: 'g'.repeat(40), channels: ['x', 'bluesky'] })
    await api.ok('tokens.create', { name: 't'.repeat(80), scope: 'draft' })
    const phone = devices['iPhone SE']
    const ctx = await browser.newContext({ ...phone })
    const page = track(await ctx.newPage())
    await login(page, 'full', 's'.repeat(80))
    const cut = () => cutOff(page, phone.viewport.width)
    const screens = ['queue', 'media', 'inbox', 'analytics']
    screens.push(
      ...['general', 'channels', 'inbox', 'mcp', 'access', 'activity', 'backup'].map(
        (t) => `settings/${t}`,
      ),
    )
    for (const path of ['', ...screens]) {
      await page.goto(new URL(path, s.base).toString())
      await see(page.locator('h1'))
      await page.waitForTimeout(300)
      expect({ path, cut: await cut() }).toEqual({ path, cut: [] })
    }
    // Adding an account, and each step of a setup guide (with its long callback URL).
    await page.goto(new URL('settings/channels', s.base).toString())
    await page.getByRole('button', { name: 'Add account' }).click()
    await page.waitForTimeout(300)
    expect({ path: 'add account', cut: await cut() }).toEqual({ path: 'add account', cut: [] })
    await page.keyboard.press('Escape')
    await page.locator('.prow-main', { hasText: 'Facebook' }).click()
    await page.locator('summary', { hasText: 'Setup' }).click()
    await page.getByRole('button', { name: 'Step-by-step guide' }).click()
    const next = page.getByRole('dialog').getByRole('button', { name: /^(Next|Done)$/ })
    for (let step = 1; await next.isVisible(); step++) {
      await page.waitForTimeout(300)
      expect({ path: `guide ${step}`, cut: await cut() }).toEqual({
        path: `guide ${step}`,
        cut: [],
      })
      await next.click()
    }
    // The composer, with a long post on many channels.
    await page.goto(s.base)
    await page.getByRole('button', { name: 'New post' }).first().click()
    await page
      .getByRole('dialog')
      .locator('textarea')
      .first()
      .fill('A long word: ' + 'x'.repeat(80))
    await page.waitForTimeout(300)
    expect({ path: 'composer', cut: await cut() }).toEqual({ path: 'composer', cut: [] })
    await page.keyboard.press('Escape')
    await gone(page.getByRole('dialog'))
    // A file's details, and a conversation.
    await page.goto(new URL('media', s.base).toString())
    await page.locator('.mtile').first().click()
    await see(page.locator('.med-name'), word)
    expect({ path: 'file', cut: await cut() }).toEqual({ path: 'file', cut: [] })
    await page.goto(new URL('inbox', s.base).toString())
    await page.locator('.th', { hasText: 'Reply' }).click()
    await see(page.locator('.ib-thread'), 'Reply')
    await page.waitForTimeout(300)
    expect({ path: 'conversation', cut: await cut() }).toEqual({ path: 'conversation', cut: [] })
    // A reply keeps its line breaks.
    expect(await page.locator('.bubble').first().innerText()).toEndWith('\nOn a second line')
    await ctx.close()
    await api.ok('groups.remove', { id: group.id })
  })

  test('on a phone, many accounts with long names fit, and a post shows every channel it goes to', async () => {
    const s = await startServer({ upstream: up.url })
    const api = await signIn(s, 'full', 'API')
    await api.ok('settings.finishSetup')
    for (let i = 0; i < 15; i++) await api.ok('channels.add', { platform: 'bluesky' })
    const db = serverDb(s)
    db.run(
      `UPDATE channels SET account_name = 'Me', account_handle = '@' || replace(hex(zeroblob(20)), '0', 'y')
       WHERE platform = 'bluesky'`,
    )
    db.close()
    const ids = (await api.ok('state')).channels.map((c: { id: string }) => c.id)
    await api.ok('groups.save', { name: 'Everyone', channels: ids })
    await api.ok('posts.save', { channels: ids, text: 'To everyone', action: 'draft' })
    const phone = devices['iPhone SE']
    const ctx = await browser.newContext({ ...phone })
    const page = track(await ctx.newPage())
    await page.goto(s.base)
    await page.locator('#code-in').fill(await s.code('full', 'Phone'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await gone(page.locator('#code-in'))
    const cut = () => cutOff(page, phone.viewport.width)
    await page.goto(new URL('queue', s.base).toString())
    await page.getByRole('button', { name: /^Drafts/ }).click()
    await see(page.locator('.qr-meta .tile'))
    expect(await cut()).toEqual([])
    // The composer, and why the post cannot go out yet.
    await page.locator('.qrow').click()
    await page.getByRole('dialog').getByRole('button', { name: 'Schedule' }).click()
    await see(page.getByRole('alert'), 'are not set up yet')
    expect(await cut()).toEqual([])
    await page.goto(new URL('settings/channels', s.base).toString())
    await see(page.locator('.prow-name'))
    expect(await cut()).toEqual([])
    // A button that mends a problem names every channel that has it.
    await connectInstagramFb(api)
    await connectPixelfed(api)
    await connectYouTube(api)
    await connectZernio(api, 'zernio-instagram')
    const four = ['instagram-fb', 'pixelfed', 'youtube', 'zernio-instagram']
    const words = await api.ok('posts.save', {
      channels: four,
      text: 'Words',
      overrides: { 'zernio-instagram': 'Its own' },
      action: 'draft',
    })
    await page.goto(new URL(`?post=${words.id}`, s.base).toString())
    await page.getByRole('dialog').getByRole('button', { name: 'Schedule' }).click()
    await see(page.getByRole('button', { name: /^Make a picture of the text for / }))
    expect(await cut()).toEqual([])
    // Nor does the composer slide sideways.
    await see(page.getByRole('dialog').locator('.cdot'))
    expect(await page.getByRole('dialog').evaluate((e) => e.scrollWidth - e.clientWidth)).toBe(0)
    await ctx.close()
    await s.stop()
  })

  test('with the page zoomed in four times, the buttons scroll away, so there is room to write', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    // What a window of 1280 by 1024 holds at 400%.
    const ctx = await browser.newContext({ viewport: { width: 320, height: 256 } })
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Zoomed in')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const text = page.locator('#cm-text')
    await text.fill('Hello')
    await text.evaluate((e) => e.scrollIntoView({ block: 'center' }))
    const seen = await text.evaluate((e) => {
      const r = e.getBoundingClientRect()
      return [r.top + 5, r.bottom - 5].map((y) => document.elementFromPoint(r.left + 20, y) === e)
    })
    expect(seen).toEqual([true, true])
    await page.getByRole('button', { name: 'Save draft' }).click()
    await see(page.locator('.toast'), 'Draft saved')
    await ctx.close()
  })

  test('on a phone, a posting time being added shows whole, and a week of dates in Analytics never run together', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const ctx = await browser.newContext({ ...devices['iPhone SE'], locale: 'en-US' })
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Small phone')
    // 11:45 shows as 11:45 AM, not cut to "1:45 AM": the field is as wide as what it holds.
    await page.goto(new URL('queue', s.base).toString())
    await page.getByRole('button', { name: 'Posting times' }).click()
    await page.getByRole('button', { name: 'Add time' }).first().click()
    const field = page.getByLabel(/^New time for/)
    await field.fill('11:45')
    const short = await field.evaluate((e: HTMLInputElement) => {
      const c = e.cloneNode() as HTMLInputElement
      c.style.width = ''
      c.value = e.value
      e.after(c)
      const need = c.offsetWidth - e.offsetWidth
      c.remove()
      return need
    })
    expect(short).toBeLessThanOrEqual(0)
    await page.keyboard.press('Escape')
    await gone(page.getByRole('dialog'))
    // Each date shown under the week's chart ends before the next one starts.
    await page.goto(new URL('analytics', s.base).toString())
    await page.getByRole('button', { name: '7 days' }).click()
    await see(page.locator('.xax span'))
    const overlaps = await page.evaluate(() => {
      const r = document.createRange()
      const boxes = [...document.querySelectorAll('.xax span')]
        .filter((e) => e.textContent.trim() && getComputedStyle(e).visibility !== 'hidden')
        .map((e) => {
          r.selectNodeContents(e)
          const b = r.getBoundingClientRect()
          return { t: e.textContent, left: b.left, right: b.right }
        })
      return boxes.filter((b, i) => i && boxes[i - 1].right + 2 > b.left).map((b) => b.t)
    })
    expect(overlaps).toEqual([])
    await ctx.close()
  })

  test('between a phone and a laptop, the top bar fits, with New post in view', async () => {
    // A Draft session has the widest bar: its access label as well as New post.
    const page = track(await browser.newPage({ viewport: { width: 1024, height: 700 } }))
    // Just before the last hour the calendar shows ends: the line for now stays inside it.
    await page.clock.setFixedTime(new Date(new Date().toISOString().slice(0, 10) + 'T21:54+07:00'))
    await login(page, 'draft', 'Tablet')
    await see(page.locator('.now'))
    for (const width of [641, 700, 768, 834, 900, 1000]) {
      await page.setViewportSize({ width, height: 700 })
      await see(page.getByRole('button', { name: 'New post', exact: true }))
      expect({ width, cut: await cutOff(page, width) }).toEqual({ width, cut: [] })
    }
    await page.close()
  })

  test('on a phone held sideways or a tablet, there is room to write and what you open comes into view', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Hello', action: 'now' })
    up.state.xMentions = [
      {
        id: '975',
        text: 'Hello from the side',
        author_id: '7',
        conversation_id: (await waitForPost(c, p.id, 'published')).targets[0].remoteId,
        created_at: new Date().toISOString(),
      },
    ]
    await c.ok('inbox.sync')
    await uploadPng(c, 'side.png', '')
    const page = track(await browser.newPage({ viewport: { width: 740, height: 330 } }))
    await login(page, 'full', 'Sideways')
    // How much of it is on screen, not counting what a box that scrolls hides.
    const inView = (l: Locator) =>
      l.evaluate(
        (el) =>
          new Promise<number>((ok) =>
            new IntersectionObserver(([x], o) => {
              o.disconnect()
              ok(x.intersectionRect.height)
            }).observe(el),
          ),
      )
    await page.getByRole('button', { name: 'New post' }).first().click()
    await page.locator('#cm-text').click()
    await until(async () => (await inView(page.locator('#cm-text'))) > 150)
    const send = page.getByRole('dialog').getByRole('button', { name: 'Publish now' })
    await send.scrollIntoViewIfNeeded()
    expect(await inView(send)).toBeGreaterThan(20)
    await page.keyboard.press('Escape')
    // The newest conversation is open already, under the list: a tap on it brings it into view.
    await page.getByRole('link', { name: /^Inbox/ }).click()
    await page.locator('.th', { hasText: 'Hello from the side' }).click()
    await until(async () => (await inView(page.locator('.ib-head'))) > 40)
    await page.getByRole('link', { name: 'Media' }).click()
    const file = page.locator('.mtile', { hasText: 'side.png' })
    await file.click()
    await until(async () => (await inView(page.locator('.med-prev'))) > 100)
    await file.click()
    await until(async () => (await inView(page.locator('.med-prev'))) > 100)
    // On a tablet the Settings tabs sit in one row, not a column over the page.
    await page.setViewportSize({ width: 768, height: 1024 })
    await page.getByRole('link', { name: 'Settings' }).click()
    await see(page.locator('.set-body .card'))
    expect((await page.locator('.set-nav').boundingBox())!.height).toBeLessThan(60)
    await page.close()
  })

  test('a page with little on it does not scroll, on a laptop and on a phone', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    for (const viewport of [
      { width: 1280, height: 650 },
      { width: 390, height: 664 },
    ]) {
      const page = track(await browser.newPage({ viewport }))
      await login(page, 'full', 'Small window')
      await page.goto(`${s.base}media`)
      await page.getByRole('searchbox').fill('nothing like this')
      await see(page.getByText(/^No file/))
      expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(viewport.height)
      await page.close()
    }
  })

  test('phone layout uses the bottom tab bar', async () => {
    const ctx = await browser.newContext({ ...devices['iPhone 13'] })
    const page = track(await ctx.newPage())
    await login(page, 'draft', 'iPhone')
    const nav = page.locator('.e-nav')
    await see(nav)
    const box = (await nav.boundingBox())!
    expect(box.y + box.height).toBeGreaterThan(page.viewportSize()!.height - 2)
    await shot(page, '10-phone-calendar')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    await see(page.getByRole('dialog').getByRole('button', { name: 'Save draft' }))
    expect(await page.getByRole('dialog').getByRole('button', { name: 'Schedule' }).count()).toBe(0)
    await see(page.getByRole('dialog'), 'This session can save drafts only.')
    await shot(page, '11-phone-composer')
    // Settings: the open tab scrolls into view, and only one line sits under the tabs.
    await page.goto(new URL('settings/backup', s.base).toString())
    const tab = page.locator('.set-nav').getByRole('link', { name: 'Backup' })
    await see(tab)
    await until(async () => {
      const b = (await tab.boundingBox())!
      return b.x >= 0 && b.x + b.width <= page.viewportSize()!.width + 1
    })
    expect(
      await page.locator('.set-nav').evaluate((el) => getComputedStyle(el).borderBottomWidth),
    ).toBe('0px')
    await ctx.close()
  })

  test('on an iPhone that stops at iOS 16, the app opens and every screen shows', async () => {
    const page = await browser.newPage(devices['iPhone X'])
    // What Safari got after 16.4, as far as an app may use it.
    await page.addInitScript(() => {
      const newer: [any, string[]][] = [
        [URL, ['parse', 'canParse']],
        [Map, ['groupBy']],
        [Object, ['groupBy']],
        [Promise, ['withResolvers', 'try']],
        [AbortSignal, ['any']],
        [RegExp, ['escape']],
        [Set.prototype, ['union', 'intersection', 'difference', 'isSubsetOf']],
        [Object.getPrototypeOf(Object.getPrototypeOf([].values())), ['map', 'filter', 'toArray']],
        [Uint8Array.prototype, ['toHex', 'toBase64']],
        [Uint8Array, ['fromHex', 'fromBase64']],
        [Response.prototype, ['bytes']],
        [Blob.prototype, ['bytes']],
        [ReadableStream.prototype, ['values', Symbol.asyncIterator as any]],
        [URLSearchParams.prototype, ['size']],
        [Element.prototype, ['checkVisibility']],
        [HTMLElement.prototype, ['showPopover', 'hidePopover', 'togglePopover', 'popover']],
        [HTMLDialogElement.prototype, ['requestClose']],
        [Document.prototype, ['startViewTransition']],
        [window, ['Iterator', 'CloseWatcher', 'navigation', 'scheduler', 'requestIdleCallback']],
      ]
      for (const [on, names] of newer) for (const n of names) delete on[n]
    })
    const wrong: string[] = []
    page.on('pageerror', (e) => wrong.push(String(e)))
    try {
      const c = await signIn(s)
      await c.ok('settings.finishSetup')
      const p = await c.ok('posts.save', {
        channels: [],
        text: 'From long ago',
        media: [await uploadPng(c, 'old.png')],
        action: 'draft',
      })
      await login(page, 'full', 'Old iPhone')
      for (const [path, shows] of [
        ['calendar', '.cal-agenda'],
        ['queue', '.queue'],
        ['inbox', '.ib'],
        ['analytics', '.an'],
        ['media', '.med'],
        ['settings/general', '.set'],
        ['settings/mcp', '.set'],
      ]) {
        await page.goto(s.base + path)
        await see(page.locator(shows))
      }
      // A post's link opens it, and the rest of the address stays.
      await page.goto(`${s.base}calendar?d=2030-06-16&post=${p.id}`)
      await see(page.getByRole('dialog'), 'From long ago')
      expect(new URL(page.url()).search).toBe('?d=2030-06-16')
      // A note shows above the open post, not under it.
      const photo = page.getByRole('button', { name: 'Remove old.png' })
      await photo.click()
      await page.locator('.toast').getByRole('button', { name: 'Undo' }).click()
      await see(photo)
      expect(wrong).toEqual([])
    } finally {
      await page.close()
    }
  })

  test('on a phone, toasts show their whole message one above the other, above the tab bar, and an error has no check mark', async () => {
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
    const ctx = await browser.newContext({
      ...devices['iPhone 13'],
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 1,
    })
    const page = track(await ctx.newPage())
    // An iPhone with a home bar.
    const cdp = await ctx.newCDPSession(page)
    await cdp.send('Emulation.setSafeAreaInsetsOverride' as any, { insets: { bottom: 34 } })
    await login(page, 'full', 'Phone')
    await page.goto(s.base + 'settings/general')
    await page.getByRole('button', { name: 'Save changes' }).click()
    const ok = page.locator('.toast', { hasText: 'Settings saved' })
    await see(ok)
    await ctx.setOffline(true)
    await page.getByRole('button', { name: 'Save changes' }).click()
    const err = page.locator('.toast', { hasText: "Can't reach Wingpost" })
    await see(err)
    await page.waitForTimeout(300)
    const a = (await ok.boundingBox())!
    const b = (await err.boundingBox())!
    const bar = (await page.locator('.e-nav').boundingBox())!
    // Wrapped, not cut off.
    expect(await err.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true)
    expect(b.x).toBeGreaterThanOrEqual(0)
    expect(b.x + b.width).toBeLessThanOrEqual(375)
    // One above the other.
    expect(a.y + a.height <= b.y || b.y + b.height <= a.y).toBe(true)
    // Above the tab bar.
    expect(Math.max(a.y + a.height, b.y + b.height)).toBeLessThanOrEqual(bar.y)
    // The error has its own mark.
    expect(await err.locator('svg').innerHTML()).not.toBe(await ok.locator('svg').innerHTML())
    await ctx.setOffline(false)
    // One that quotes a long word breaks it.
    await page.getByLabel('Your website').fill('a'.repeat(200))
    await page.getByRole('button', { name: 'Save changes' }).click()
    const quoted = page.locator('.toast', { hasText: 'Enter your website like shop.com' })
    await see(quoted)
    expect(await quoted.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true)
    await ctx.close()
  })

  test('on a phone, Back closes an open post, toasts clear its buttons, and the week looked at and a reply being written are kept', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Back reply', action: 'now' })
    const conv = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    up.state.xMentions = [
      {
        id: '980',
        text: 'Back question',
        author_id: '7',
        conversation_id: conv,
        created_at: new Date().toISOString(),
      },
    ]
    await c.ok('inbox.sync')
    const draft = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Back draft',
      action: 'draft',
    })
    const ctx = await browser.newContext({ ...devices['iPhone 13'], deviceScaleFactor: 1 })
    const page = track(await ctx.newPage())
    // An iPhone with a home bar.
    const cdp = await ctx.newCDPSession(page)
    await cdp.send('Emulation.setSafeAreaInsetsOverride' as any, { insets: { bottom: 34 } })
    try {
      await login(page, 'full', 'Phone')
      const range = page.locator('.cal-range')
      await see(range)
      const first = await range.textContent()
      await page.getByRole('button', { name: 'Next week' }).click()
      await until(async () => (await range.textContent()) !== first)
      const later = await range.textContent()
      // Back with a new post open closes it, and stays on the calendar.
      await page.getByRole('button', { name: 'New post', exact: true }).click()
      await page.getByLabel('Post text').fill('Half a thought')
      await page.goBack()
      await gone(page.getByRole('dialog'))
      expect(await range.textContent()).toBe(later)
      // Another tab and Back: the same week.
      await page
        .getByRole('link', { name: /^Queue/ })
        .first()
        .click()
      await see(page.locator('.e-pt', { hasText: 'Queue' }))
      await page.goBack()
      await see(range)
      expect(await range.textContent()).toBe(later)
      // A draft opened again after closing it by accident says so in a toast at the top, clear of
      // its buttons at the bottom.
      await page.goto(s.base + 'queue?filter=draft')
      const row = page.locator('.qrow', { hasText: 'Back draft' })
      await row.click()
      await page.getByLabel('Post text').fill('Changed words')
      await page.keyboard.press('Escape')
      await gone(page.getByRole('dialog'))
      await row.click()
      await see(page.locator('.toast'), 'Restored your unsaved changes')
      await page.waitForTimeout(400)
      const covered = await page.evaluate(
        () =>
          [...document.querySelectorAll('.cm-foot button')].filter((b) => {
            const r = b.getBoundingClientRect()
            return !b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
          }).length,
      )
      expect(covered).toBe(0)
      await page.keyboard.press('Escape')
      await gone(page.getByRole('dialog'))
      // A reply being written survives a look at another tab.
      await page
        .getByRole('link', { name: /^Inbox/ })
        .first()
        .click()
      await page.locator('.th', { hasText: 'Back question' }).click()
      await page.locator('#reply-in').fill('A long answer')
      await page
        .getByRole('link', { name: /^Queue/ })
        .first()
        .click()
      await see(page.locator('.e-pt', { hasText: 'Queue' }))
      await page.goBack()
      await page.locator('.th', { hasText: 'Back question' }).click()
      expect(await page.locator('#reply-in').inputValue()).toBe('A long answer')
    } finally {
      await c.ok('posts.remove', { id: draft.id })
      await ctx.close()
    }
  })

  test('what you searched for and picked on a page is still there when you come Back to it', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    await c.ok('posts.save', { channels: ['x'], text: 'Rye bread', action: 'draft' })
    await uploadPng(c, 'bread.png', '')
    const page = track(await browser.newPage())
    await login(page, 'full', 'Comes back')
    const away = async () => {
      await page.getByRole('link', { name: 'Settings', exact: true }).click()
      await see(page.getByRole('heading', { name: 'Settings', level: 1 }))
      await page.goBack()
    }
    const on = (name: string | RegExp) =>
      page.getByRole('button', { name, pressed: true }).waitFor({ timeout: 10_000 })
    await page.goto(`${s.base}queue`)
    const find = page.getByRole('searchbox')
    await find.fill('bread')
    await page.getByRole('button', { name: /^Drafts/ }).click()
    await away()
    await on(/^Drafts/)
    expect(await find.inputValue()).toBe('bread')
    await page.goto(`${s.base}analytics`)
    await page.getByRole('button', { name: '90 days' }).click()
    await away()
    await on('90 days')
    await page.goto(`${s.base}inbox`)
    await page.getByRole('button', { name: /^Done \d/ }).click()
    await away()
    await on(/^Done/)
    await page.goto(`${s.base}media`)
    await page.getByRole('button', { name: /^Images/ }).click()
    await away()
    await on(/^Images/)
    // Opened from the top bar, a page starts afresh.
    await page.getByRole('link', { name: /^Queue/ }).click()
    await see(page.getByRole('heading', { name: 'Queue', level: 1 }))
    await page.getByRole('link', { name: 'Media', exact: true }).click()
    await on(/^All/)
    await page.close()
  })

  test('a page loaded again while a post was open keeps what you picked, and Back leaves it', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const media = [{ id: (await uploadPng(c, 'rye.png', '')).id }]
    await c.ok('posts.save', { channels: ['x'], text: 'Rye bread', media, action: 'draft' })
    const page = track(await browser.newPage())
    await login(page, 'full', 'Loads again')
    const drafts = page.getByRole('button', { name: /^Drafts/, pressed: true })
    await page.getByRole('link', { name: /^Queue/ }).click()
    await page.getByRole('button', { name: /^Drafts/ }).click()
    await page.getByRole('button', { name: 'Rye bread' }).first().click()
    // One dialog over another.
    await page.getByRole('button', { name: 'Crop rye.png' }).click()
    await page.getByRole('dialog', { name: 'Crop photo' }).waitFor()
    await page.reload()
    await drafts.waitFor()
    await page.goBack()
    await see(page.getByRole('heading', { name: 'Calendar', level: 1 }))
    await page.close()
  })

  test('the box you write in grows with a long text, up to half the screen', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    for (const device of [{ viewport: { width: 1280, height: 900 } }, devices['iPhone 13']]) {
      const page = track(await browser.newPage(device))
      await login(page, 'full', 'Writes long posts')
      await page.getByRole('button', { name: 'New post', exact: true }).click()
      const box = page.getByLabel('Post text')
      const tall = async () => (await box.boundingBox())!.height
      await box.fill('Short')
      const short = await tall()
      await box.fill('One more line of a long story.\n'.repeat(80))
      expect(await tall()).toBeGreaterThan(short + 80)
      expect(await tall()).toBeLessThan(page.viewportSize()!.height / 2)
      await box.fill('Short again')
      expect(await tall()).toBeLessThan(short + 2)
      await page.close()
    }
  })

  test('on a phone, a published post is only as tall as its text, with its preview in sight', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const text = 'Short and published'
    const p = await c.ok('posts.save', { channels: ['x', 'bluesky'], text, action: 'now' })
    await waitForPost(c, p.id, 'published')
    const page = track(await browser.newPage(devices['iPhone 13']))
    await login(page, 'full', 'Reads what went out')
    await page.goto(`${s.base}queue?filter=published`)
    await page.locator('.qrow', { hasText: text }).tap()
    const box = page.getByLabel('Post text')
    await see(box)
    expect((await box.boundingBox())!.height).toBeLessThan(70)
    await page.close()
  })

  test('every screen passes an accessibility check, on a computer and on a phone', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const axe = await Bun.file(require.resolve('axe-core/axe.min.js')).text()
    // A channel still waiting for its keys, picked: its chip sits on the picked row's colour.
    const fresh = await c.ok('channels.add', { platform: 'discord' })
    // A post X will not take down: its Delete stays open with Try again.
    const stuck = await c.ok('posts.save', { channels: ['x'], text: 'Still up', action: 'now' })
    await waitForPost(c, stuck.id, 'published')
    up.fail['api.x.com/2/tweets/'] = { status: 403, body: { title: 'Forbidden' }, method: 'DELETE' }
    await c.ok('posts.remove', { id: stuck.id })
    await until(
      async () => (await c.ok('posts.get', { id: stuck.id })).targets[0].takedown === 'failed',
    )
    const screens = [
      '',
      'queue',
      'inbox',
      'analytics',
      'media',
      `settings/channels?ch=${fresh.id}`,
      `?post=${stuck.id}`,
    ]
    for (const tab of ['general', 'channels', 'inbox', 'mcp', 'access', 'activity', 'backup'])
      screens.push(`settings/${tab}`)
    const found: string[] = []
    const check = async (viewport: { width: number; height: number }) => {
      // The app lets only its own scripts run, so the checker needs that lifted.
      const page = track(await browser.newPage({ viewport, bypassCSP: true }))
      await login(page, 'full', 'Checker')
      for (const screen of [...screens, 'month', 'new post']) {
        if (screen === 'month') {
          await page.goto(s.base)
          await page
            .getByRole('group', { name: 'Calendar view' })
            .getByRole('button', { name: 'Month' })
            .click()
          await see(page.locator('.mday-out'))
        } else if (screen === 'new post') {
          await page.goto(s.base + 'queue')
          await page
            .getByRole('button', { name: /New post/ })
            .first()
            .click()
          await see(page.locator('.cm-prev'))
        } else await page.goto(s.base + screen)
        if (screen.startsWith('?post=')) await see(page.getByRole('button', { name: 'Try again' }))
        await page.waitForLoadState('networkidle')
        // Half faded in, words are too pale.
        await page.waitForFunction(() =>
          document
            .getAnimations()
            .every((a) => a.playState !== 'running' || a.effect!.getTiming().iterations !== 1),
        )
        await page.addScriptTag({ content: axe })
        // WCAG A and AA. Platform logos (.tile) are exempt from contrast, like any logo.
        const problems: { id: string; nodes: { target: string[] }[] }[] = await page.evaluate(
          async () =>
            (
              await (window as any).axe.run(
                { exclude: [['.tile']] },
                { runOnly: ['wcag2a', 'wcag2aa'] },
              )
            ).violations,
        )
        for (const v of problems)
          found.push(
            `${viewport.width}px /${screen}: ${v.id} at ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`,
          )
      }
      await page.close()
    }
    await Promise.all(
      [
        { width: 1280, height: 800 },
        { width: 390, height: 844 },
      ].map(check),
    )
    await c.ok('channels.remove', { id: fresh.id })
    delete up.fail['api.x.com/2/tweets/']
    await c.ok('posts.remove', { id: stuck.id })
    expect(found).toEqual([])
  }, 120_000)

  test('in Windows high contrast, the open tab, what is picked and what is on still stand out', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const ctx = await browser.newContext({ forcedColors: 'active' })
    const page = track(await ctx.newPage())
    await login(page, 'full', 'High contrast')
    const back = (l: Locator) => l.first().evaluate((e) => getComputedStyle(e).backgroundColor)
    const tab = (name: RegExp) => page.locator('.nav').filter({ hasText: name })
    await see(tab(/Calendar/))
    expect(await back(tab(/Calendar/))).not.toBe(await back(tab(/Media/)))
    const view = (name: string) => page.locator('.seg-btn', { hasText: name })
    expect(await back(view('Week'))).not.toBe(await back(view('Month')))
    // Its words show, not only the plate Chrome puts behind words: a line across it meets many strokes.
    const strokes = await page.evaluate(
      async (png) => {
        const img = await createImageBitmap(
          new Blob([Uint8Array.from(atob(png), (x) => x.charCodeAt(0))]),
        )
        const g = new OffscreenCanvas(img.width, 1).getContext('2d')!
        g.drawImage(img, 0, -Math.round(img.height / 2))
        const line = new Uint32Array(g.getImageData(0, 0, img.width, 1).data.buffer)
        return line.filter((x, i) => i && x !== line[i - 1]).length
      },
      (await view('Week').screenshot()).toString('base64'),
    )
    expect(strokes).toBeGreaterThan(10)
    await page.goto(s.base + 'settings/channels')
    const on = page.getByRole('switch', { name: 'Use Bluesky' })
    await see(on)
    // The open account's letters stand out from their tile.
    const tile = page.locator('.prow-main[aria-pressed=true] .tile')
    expect(await tile.evaluate((e) => getComputedStyle(e.children[0]).color)).not.toBe(
      await back(tile),
    )
    const lit = await back(on)
    await on.click()
    await until(async () => (await back(on)) !== lit)
    await gone(page.locator('.waiting'))
    // Off, it keeps an edge to be seen by.
    expect(await on.evaluate((e) => getComputedStyle(e).borderTopWidth)).toBe('1px')
    await on.click()
    await until(async () => (await back(on)) === lit)
    await gone(page.locator('.waiting'))
    await ctx.close()
  })

  test('a page that cannot be shown says so, and the others still open', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const page = await browser.newPage()
    await login(page, 'full', 'Broken')
    // An answer no page can make sense of.
    await page.route('**/api/rpc/posts/list*', (r) => r.fulfill({ json: { json: [{}] } }))
    const open = (name: string) => page.getByRole('navigation').getByRole('link', { name }).click()
    await open('Queue')
    await see(page.getByText('This page cannot be shown'))
    await shot(page, 'page-broken')
    await open('Media')
    await see(page.getByRole('button', { name: 'Upload', exact: true }))
    await page.unroute('**/api/rpc/posts/list*')
    await open('Queue')
    await page.getByRole('button', { name: 'Reload' }).click()
    await see(page.getByLabel(/Find posts/))
    await page.close()
  })

  test('on a device set to dark the app is dark too, and every word stays readable', async () => {
    const c = await signIn(s, 'full', 'Night')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const post = { channels: ['x', 'bluesky'], text: 'Good night', thread: ['Sleep well'] }
    await c.ok('posts.save', {
      ...post,
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 864e5),
    })
    const page = track(
      await (
        await browser.newContext({ colorScheme: 'dark', viewport: { width: 1280, height: 900 } })
      ).newPage(),
    )
    await login(page, 'full', 'Night desk')
    /** Words seen whose colour is too close to what is behind them (under 3:1), and how light the page is. */
    const look = () =>
      page.evaluate(() => {
        const at = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!
        const light = (color: string) => {
          at.clearRect(0, 0, 1, 1)
          at.fillStyle = color
          at.fillRect(0, 0, 1, 1)
          const [r, g, b, a] = at.getImageData(0, 0, 1, 1).data
          const lin = [r, g, b].map((x) => ((x / 255 + 0.055) / 1.055) ** 2.4)
          return { a, l: 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2] }
        }
        const behind = (el: Element | null): number => {
          if (!el) return 1
          const { a, l } = light(getComputedStyle(el).backgroundColor)
          return a > 200 ? l : behind(el.parentElement)
        }
        const faint = [...document.querySelectorAll('body *')].flatMap((el) => {
          const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim())
          if (!own || !el.checkVisibility() || el.closest('.tile, .sr')) return []
          const [a, b] = [light(getComputedStyle(el).color).l, behind(el)].toSorted((x, y) => y - x)
          return (a + 0.05) / (b + 0.05) < 3 ? [el.outerHTML.slice(0, 120)] : []
        })
        return { faint, page: light(getComputedStyle(document.body).backgroundColor).l }
      })
    for (const path of [
      '',
      'queue',
      'media',
      'inbox',
      'analytics',
      'settings/channels',
      'settings/mcp',
    ]) {
      await page.goto(s.base + path)
      await page.locator('#page-title').waitFor()
      const { faint, page: paper } = await look()
      expect({ path, faint, dark: paper < 0.05 }).toEqual({ path, faint: [], dark: true })
    }
    await page.goto(`${s.base}queue`)
    await page.locator('.qrow', { hasText: 'Good night' }).first().click()
    await see(page.getByRole('dialog'), 'Sleep well')
    expect((await look()).faint).toEqual([])
    await shot(page, 'dark')
    // Set to light, it is light again.
    await page.emulateMedia({ colorScheme: 'light' })
    expect((await look()).page).toBeGreaterThan(0.8)
    await page.context().close()
  })

  test('many channel groups leave room for the text on a phone', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const ids: string[] = []
    for (let i = 1; i <= 12; i++)
      ids.push((await c.ok('groups.save', { name: `Client ${i}`, channels: ['x'] })).id)
    const page = track(await browser.newPage({ ...devices['iPhone 13'] }))
    await login(page, 'full', 'Agency phone')
    await page.getByRole('button', { name: 'New post' }).first().tap()
    const dialog = page.getByRole('dialog')
    const groups = dialog.getByRole('group', { name: 'Groups' })
    await shot(page, 'phone-many-groups')
    expect((await groups.getByRole('button').allTextContents()).map((x) => x.trim())).toEqual(
      ids.map((_, i) => `Client ${i + 1}`),
    )
    expect((await groups.boundingBox())!.height).toBeLessThan(50)
    // The last one is a swipe away.
    await groups.getByRole('button', { name: 'Client 12' }).tap()
    await see(dialog.getByText('1 of 3 selected'))
    await shot(page, 'phone-many-groups-end')
    await page.close()
    for (const id of ids) await c.ok('groups.remove', { id })
  })

  test('on Windows, which shows scrollbars, the composer has none beside its channel tabs', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const windows = await launch('block', { ignoreDefaultArgs: ['--hide-scrollbars'] })
    const page = track(await windows.newPage({ viewport: { width: 1280, height: 720 } }))
    await login(page, 'full', 'Windows')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const tabs = page.locator('.ctabs')
    await see(tabs)
    expect(await tabs.evaluate((e) => (e as HTMLElement).offsetWidth - e.clientWidth)).toBe(0)
    await windows.close()
  })

  describe('on a phone, what you open takes the place of its list', () => {
    const phone = async (name: string) => {
      const page = track(await browser.newPage({ ...devices['iPhone 13'] }))
      await login(page, 'full', name)
      return page
    }
    const y = (page: Page) => page.evaluate(() => scrollY)

    test('replies can be checked for without a swipe, however many channels there are', async () => {
      const c = await signIn(s, 'full', 'API')
      await connectAll(c)
      await connectMastodon(c)
      await connectThreads(c)
      await c.ok('settings.finishSetup')
      const page = await phone('Many channels')
      await page.goto(s.base + 'inbox')
      const check = page.getByRole('button', { name: 'Check for replies' })
      await see(check)
      const mastodon = (await page.getByRole('button', { name: /Mastodon/ }).boundingBox())!
      const { x } = (await check.boundingBox())!
      expect(x).toBeLessThan(300)
      expect(mastodon.x).toBeGreaterThan(x)
      await check.tap()
      await see(page.locator('.toast'), 'No new replies')
      await page.close()
    })

    test('after a conversation, the Inbox is where you left it', async () => {
      const c = await signIn(s, 'full', 'API')
      await connectAll(c)
      await c.ok('settings.finishSetup')
      const p = await c.ok('posts.save', { channels: ['x'], text: 'New bread', action: 'now' })
      await waitForPost(c, p.id, 'published')
      const db = serverDb(s)
      const add = db.prepare(
        `INSERT INTO inbox (id, channel_id, remote_id, thread_key, post_id, post_text, author_name, text, mine, reply_ref, created_at, read, done)
         VALUES (?1, 'x', ?1, 'x:' || ?1, ?2, 'New bread', ?1, 'Is it rye?', 0, '"1"', ?3, 0, 0)`,
      )
      for (let i = 1; i <= 25; i++) add.run(`Guest ${i}`, p.id, Date.now() - i * 60_000)
      db.close()
      const page = await phone('Inbox phone')
      await page.goto(s.base + 'inbox')
      const row = (n: number) =>
        page.locator('.th', { has: page.getByText(`Guest ${n}`, { exact: true }) })
      const list = page.getByLabel('Find conversations')
      await row(12).scrollIntoViewIfNeeded()
      const at = await y(page)
      expect(at).toBeGreaterThan(300)
      await row(12).tap()
      await see(page.locator('.bubble'), 'Is it rye?')
      await list.waitFor({ state: 'hidden' })
      expect(await y(page)).toBeLessThan(120)
      await shot(page, 'phone-conversation')
      // The phone's own Back, the button, and Done all lead there.
      await page.goBack()
      await see(row(12))
      expect(await y(page)).toBe(at)
      await row(13).tap()
      await page.getByRole('button', { name: 'All conversations' }).tap()
      await see(row(13))
      await until(async () => (await y(page)) === at)
      await row(13).tap()
      await page.locator('.ib-head').getByRole('button', { name: 'Done' }).tap()
      await gone(row(13))
      await see(row(12))
      await until(async () => (await y(page)) === at)
      // The tab of the page itself leads to the list too, and one Back from another page.
      await row(14).tap()
      await see(page.locator('.bubble'), 'Is it rye?')
      await page.getByRole('link', { name: /^Inbox/ }).tap()
      await see(list)
      await row(14).tap()
      await page.getByRole('link', { name: /^Queue/ }).tap()
      await gone(page.locator('.ib'))
      await page.goBack()
      await see(list)
      // All about the same post: a list again, from its top.
      await row(14).tap()
      await page.getByRole('button', { name: 'All its replies' }).tap()
      await see(page.getByText('Replies to “New bread”'))
      await until(async () => (await y(page)) === 0)
      await page.close()
    })

    test('after a post far down the Queue, the Queue stays there', async () => {
      const c = await signIn(s, 'full', 'API')
      await connectAll(c)
      await c.ok('settings.finishSetup')
      for (let i = 1; i <= 20; i++)
        await c.ok('posts.save', { channels: ['x'], text: `Idea ${i}.`, action: 'draft' })
      const page = await phone('Queue phone')
      await page.goto(`${s.base}queue?filter=draft`)
      const row = (n: number) => page.locator('.qrow', { hasText: `Idea ${n}.` })
      const dialog = page.getByRole('dialog')
      // The next one is still in sight, not far below the top of the page.
      const stays = async (n: number) => {
        await gone(dialog)
        await gone(row(n))
        await page.waitForTimeout(300)
        expect(await y(page)).toBeGreaterThan(300)
        expect(await row(n - 1).evaluate((e) => e.getBoundingClientRect().top)).toBeLessThan(700)
      }
      await row(6).scrollIntoViewIfNeeded()
      await row(6).tap()
      await dialog.getByRole('button', { name: 'Delete' }).tap()
      await page.waitForTimeout(600)
      await dialog.getByRole('button', { name: 'Click again to delete' }).tap()
      await stays(6)
      await row(5).tap()
      await dialog.getByRole('button', { name: 'Add to queue' }).tap()
      await stays(5)
      // Safari gives a tapped button no focus.
      await page.evaluate(() => addEventListener('mousedown', (e) => e.preventDefault()))
      await page.evaluate(() => (document.activeElement as HTMLElement).blur())
      const at = await y(page)
      await row(4).tap()
      await see(dialog)
      await page.goBack()
      await gone(dialog)
      await page.waitForTimeout(300)
      expect(await y(page)).toBe(at)
      await page.close()
    })

    test('an account in Settings opens alone, with a way back to the others', async () => {
      const c = await signIn(s, 'full', 'API')
      await connectAll(c)
      await c.ok('settings.finishSetup')
      const page = await phone('Accounts phone')
      await page.goto(s.base + 'settings/channels')
      const row = page.locator('.prow', { hasText: 'Bluesky' })
      // None is open until it is tapped.
      await see(row)
      expect(await page.locator('.cd-title').count()).toBe(0)
      await row.getByRole('button').first().tap()
      await see(page.locator('.cd-title'), 'Bluesky')
      await row.waitFor({ state: 'hidden' })
      await page.getByRole('button', { name: 'All accounts' }).tap()
      await see(row)
      // Opened by a link, as of a notification: Back leads to the list too.
      await page.goto(s.base + 'settings/channels?ch=facebook')
      await see(page.locator('.cd-title'), 'Facebook')
      await page.goBack()
      await see(row)
      expect(page.url()).toBe(`${s.base}settings/channels`)
      await page.close()
    })

    test('after a file, Media is where you left it', async () => {
      const c = await signIn(s, 'full', 'API')
      await c.ok('settings.finishSetup')
      for (let i = 1; i <= 20; i++) await uploadPng(c, `shelf-${i}.png`)
      const page = await phone('Media phone')
      await page.goto(s.base + 'media')
      const file = (n: number) => page.locator('.mtile', { hasText: `shelf-${n}.png` })
      await file(5).scrollIntoViewIfNeeded()
      const at = await y(page)
      expect(at).toBeGreaterThan(300)
      await file(5).tap()
      await see(page.locator('.med-name'), 'shelf-5.png')
      await page.getByLabel('Find files').waitFor({ state: 'hidden' })
      await shot(page, 'phone-file')
      await page.getByRole('button', { name: 'All files' }).tap()
      await see(file(5))
      await until(async () => (await y(page)) === at)
      // Deleted: the files again, with the keyboard on the next one.
      await file(5).tap()
      await page.getByRole('button', { name: 'Delete' }).tap()
      await page.waitForTimeout(600)
      await page.getByRole('button', { name: 'Click again to delete' }).tap()
      await gone(file(5))
      await see(file(4))
      expect(await page.evaluate(() => document.activeElement?.textContent)).toContain('shelf-4')
      await page.close()
    })
  })

  test('no errors in the browser console', () => {
    expect(errors).toEqual([])
  })
})
