// What a person wrote is not lost: a composer closed by accident, a lost answer, another device, a post deleted.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { devices, type Locator, type Page } from 'playwright'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  connectAll,
  connectMastodon,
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

describe('the composer keeps what was written and picked', () => {
  let c: Awaited<ReturnType<typeof signIn>>
  beforeAll(async () => {
    c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
  })
  const open = async (name = 'Desk') => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', name)
    return { page, dialog: page.getByRole('dialog') }
  }
  /** Only X picked in a new post. */
  const onlyX = async (dialog: Locator) => {
    for (const b of await dialog.locator('.chp').all())
      if (
        (await b.getAttribute('aria-label')) !== 'X' &&
        (await b.getAttribute('aria-pressed')) === 'true'
      )
        await b.click()
  }
  const picked = (dialog: Locator) =>
    dialog
      .locator('.chp[aria-pressed=true]')
      .evaluateAll((bs) => bs.map((b) => b.getAttribute('aria-label')))

  test('Back while a post is being saved leaves it open, and Back after that closes it', async () => {
    const { page, dialog } = await open('Back while saving')
    let answer = () => {}
    let asked = false
    await page.route('**/api/rpc/posts/save', async (r) => {
      asked = true
      await new Promise<void>((res) => (answer = res))
      await r.abort()
    })
    await page
      .getByRole('link', { name: /^Queue/ })
      .first()
      .click()
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    await page.locator('#cm-text').fill('Saved on a slow connection')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await until(async () => asked)
    await page.goBack()
    expect(await page.locator('#cm-text').inputValue()).toBe('Saved on a slow connection')
    answer()
    await until(() => dialog.getByRole('button', { name: 'Save draft' }).isEnabled())
    // It closes the post, not the page under it.
    await page.goBack()
    await gone(dialog)
    expect(new URL(page.url()).pathname).toEndWith('queue')
    await page.close()
  })

  test('a new post closed by accident comes back with its channels, date and time', async () => {
    const { page, dialog } = await open()
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    await see(page.locator('#cm-text'))
    await onlyX(dialog)
    const day = `${new Date().getFullYear() + 1}-03-14`
    await dialog.getByLabel('Date').fill(day)
    await dialog.getByLabel('Time').fill('15:45')
    await page.locator('#cm-text').fill('Pi day, for X followers')
    await page.keyboard.press('Escape')
    await gone(dialog)
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    await see(page.locator('.toast'), 'Restored your unsent post')
    // Again right away: said once, not stacked.
    await page.keyboard.press('Escape')
    await gone(dialog)
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    await see(page.locator('#cm-text'))
    expect(await page.locator('.toast').count()).toBe(1)
    expect(await page.locator('#cm-text').inputValue()).toBe('Pi day, for X followers')
    expect(await picked(dialog)).toEqual(['X'])
    expect([
      await dialog.getByLabel('Date').inputValue(),
      await dialog.getByLabel('Time').inputValue(),
    ]).toEqual([day, '15:45'])
    await page.close()
  })

  test('on a phone, what you were writing is still there after the phone ended the app', async () => {
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Bus timetable', action: 'now' })
    const conversation_id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    const created_at = new Date().toISOString()
    up.state.xMentions = [
      { id: '990', text: 'Which bus?', author_id: '7', conversation_id, created_at },
    ]
    await c.ok('inbox.sync')
    const ctx = await browser.newContext(devices['iPhone 15'])
    const inbox = async (page: Page) => {
      await page.getByRole('link', { name: /^Inbox/ }).tap()
      await page.locator('.th', { hasText: 'Which bus?' }).tap()
      return page.locator('#reply-in')
    }
    const first = track(await ctx.newPage())
    await login(first, 'full', 'Ended phone')
    await first.getByRole('button', { name: 'New post', exact: true }).tap()
    await first.locator('#cm-text').fill('Written on the bus')
    await first.getByRole('dialog').getByLabel('Date').fill('2026-12-01')
    await first.keyboard.press('Escape')
    await gone(first.getByRole('dialog'))
    await (await inbox(first)).fill('The one at')
    // Its tab, and all that was kept with it, is gone.
    await first.close()
    const again = track(await ctx.newPage())
    await again.goto(s.base)
    await again.getByRole('button', { name: 'New post', exact: true }).tap()
    await see(again.locator('.toast'), 'Restored your unsent post')
    expect(await again.locator('#cm-text').inputValue()).toBe('Written on the bus')
    // The day it was meant for has passed: it is a time to come again.
    const date = again.getByRole('dialog').getByLabel('Date')
    expect(Date.parse(await date.inputValue())).toBeGreaterThan(Date.now() - 86_400_000)
    await again.keyboard.press('Escape')
    await gone(again.getByRole('dialog'))
    expect(await (await inbox(again)).inputValue()).toBe('The one at')
    await ctx.close()
  })

  test('a post you are writing opens again after a reload, or after the phone ended the app', async () => {
    const draft = await c.ok('posts.save', { channels: ['x'], text: 'A plan', action: 'draft' })
    for (const device of [{ viewport: { width: 1280, height: 900 } }, devices['iPhone 15']]) {
      const ctx = await browser.newContext(device)
      const page = track(await ctx.newPage())
      await login(page, 'full', 'Reloads')
      const phone = 'isMobile' in device
      /** The page as it comes back: loaded again, or on a phone opened anew. */
      const back = async (page: Page) => {
        if (!phone) return (await page.reload(), page)
        await page.close()
        const next = track(await ctx.newPage())
        await next.goto(s.base)
        return next
      }
      const words = (page: Page) => page.locator('#cm-text')
      // A new post.
      await page.getByRole('button', { name: 'New post', exact: true }).click()
      await words(page).fill('Half a thought')
      const again = await back(page)
      await see(again.locator('.toast'), 'Restored your unsent post')
      expect(await words(again).inputValue()).toBe('Half a thought')
      // Closed by the person: it stays closed, and New post still has the words.
      await again.keyboard.press('Escape')
      await gone(again.getByRole('dialog'))
      const closed = await back(again)
      await see(closed.locator('.e-pt', { hasText: 'Calendar' }))
      await closed.waitForLoadState('networkidle')
      expect(await closed.getByRole('dialog').isVisible()).toBe(false)
      // A saved one.
      await closed.goto(`${s.base}?post=${draft.id}`)
      await words(closed).fill('A better plan')
      const saved = await back(closed)
      await see(saved.locator('.toast'), 'Restored your unsaved changes')
      expect(await words(saved).inputValue()).toBe('A better plan')
      // Another page, asked for by its address, is that page.
      if (!phone) {
        await saved.goto(s.base + 'media')
        await see(saved.locator('.e-pt', { hasText: 'Media' }))
        await saved.waitForLoadState('networkidle')
        expect(await saved.getByRole('dialog').isVisible()).toBe(false)
      }
      await ctx.close()
    }
    await c.ok('posts.remove', { id: draft.id })
  })

  test('a video still going up when the phone ended the app is asked for again', async () => {
    const draft = await c.ok('posts.save', { channels: ['x'], text: 'A film', action: 'draft' })
    const ctx = await browser.newContext(devices['iPhone 15'])
    const page = async () => {
      const page = track(await ctx.newPage())
      await page.route('**/api/media?*', () => {}) // a slow line: it never ends
      await page.goto(`${s.base}?post=${draft.id}`)
      return page
    }
    const first = track(await ctx.newPage())
    await login(first, 'full', 'Slow phone')
    await first.close()
    const uploading = await page()
    await uploading.locator('#cm-text').waitFor()
    const film = { name: 'film.png', mimeType: 'image/png', buffer: Buffer.from(PNG) }
    await uploading.getByRole('dialog').locator('input[type=file]').first().setInputFiles(film)
    await see(uploading.getByRole('button', { name: 'Cancel', exact: true }))
    await uploading.close()
    const again = await page()
    await see(
      again.locator('.toast'),
      'Restored your unsaved changes. A file was still uploading: add it again',
    )
    await ctx.close()
    await c.ok('posts.remove', { id: draft.id })
  })

  test('a draft with no channel yet keeps its first comment for the channel picked later', async () => {
    const { page, dialog } = await open()
    const firstComment = 'The recipe is on my site'
    const draft = await c.ok('posts.save', {
      channels: ['facebook'],
      text: 'New bread',
      firstComment,
      action: 'draft',
    })
    await page.goto(`${s.base}?post=${draft.id}`)
    await dialog.getByRole('button', { name: 'Facebook', exact: true }).click()
    await page.locator('#cm-text').fill('Newest bread')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    expect(await c.ok('posts.get', { id: draft.id })).toMatchObject({ channels: [], firstComment })
    await c.ok('posts.remove', { id: draft.id })
    await page.close()
  })

  test('a new post in a duplicated tab is a post of its own, not saved over the first', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    const a = await ctx.newPage()
    await login(a, 'full', 'Two tabs')
    const da = a.getByRole('dialog')
    await a.getByRole('button', { name: 'New post', exact: true }).click()
    await a.locator('#cm-text').fill('Words from tab one')
    // The browser's "Duplicate tab": a new tab with a copy of this tab's sessionStorage.
    const store = await a.evaluate(() => JSON.stringify(Object.entries(sessionStorage)))
    const b = await ctx.newPage()
    await b.addInitScript((s: string) => {
      if (sessionStorage.length) return
      for (const [k, v] of JSON.parse(s)) sessionStorage.setItem(k, v)
    }, store)
    await b.goto(a.url())
    const db = b.getByRole('dialog')
    await b.getByRole('button', { name: 'New post', exact: true }).click()
    await see(b.locator('.toast'), 'Restored your unsent post')
    await b.locator('#cm-text').fill('Words from tab two')
    await da.getByRole('button', { name: 'Save draft' }).click()
    await gone(da)
    await db.getByRole('button', { name: 'Save draft' }).click()
    await gone(db)
    const texts = (await c.ok<any[]>('posts.list', {})).map((p) => p.text)
    expect(texts).toContain('Words from tab one')
    expect(texts).toContain('Words from tab two')
    await ctx.close()
  })

  test('a post that went out, though its answer was lost, is not sent twice', async () => {
    const { page, dialog } = await open('Train wifi')
    let lose = true
    await page.route('**/api/rpc/posts/save', async (r) => {
      if (!lose) return r.continue()
      lose = false
      await r.fetch()
      await r.abort('internetdisconnected')
    })
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    await see(page.locator('#cm-text'))
    await onlyX(dialog)
    await page.locator('#cm-text').fill('Sale starts now, once')
    await dialog.getByRole('button', { name: 'Publish now' }).click()
    await see(dialog.getByRole('alert'), "Can't reach Wingpost")
    await page.keyboard.press('Escape')
    await gone(dialog)
    // Later: offered back as unsent, and sent again.
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    await see(page.locator('.toast'), 'Restored your unsent post')
    await dialog.getByRole('button', { name: 'Publish now' }).click()
    await gone(dialog)
    const same = (await c.ok<any[]>('posts.list', {})).filter(
      (p) => p.text === 'Sale starts now, once',
    )
    expect(same).toHaveLength(1)
    await page.close()
  })

  test('a post that goes out while it is open shows the words that went out', async () => {
    const soon = await c.ok('posts.save', {
      channels: ['x'],
      text: 'What went out',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 6000),
    })
    const { page, dialog } = await open()
    await page.goto(`${s.base}?post=${soon.id}`)
    await see(dialog.getByRole('heading', { name: 'Edit post' }))
    await page.locator('#cm-text').fill('Words I never sent')
    await waitForPost(c, soon.id, 'published')
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
    await see(dialog.getByRole('heading', { name: 'Published post' }))
    expect(await page.locator('#cm-text').inputValue()).toBe('What went out')
    await page.close()
  })

  test('unsaved words come back after the post was only moved on the calendar', async () => {
    const at = new Date(Date.now() + 3 * 86400_000)
    const p = await c.ok('posts.save', {
      channels: ['x'],
      text: 'Launch',
      action: 'schedule',
      scheduledAt: at,
    })
    const { page, dialog } = await open()
    await page.goto(`${s.base}?post=${p.id}`)
    await see(dialog.getByRole('heading', { name: 'Edit post' }))
    await page.locator('#cm-text').fill('Launch, with the long text I wrote')
    await page.keyboard.press('Escape')
    await gone(dialog)
    // Kept before an update brought this option.
    const key = await page.evaluate((id) => {
      const key = Object.keys(localStorage).find((k) => k.endsWith(id))!
      const { storyToo, saved, ...kept } = JSON.parse(localStorage.getItem(key)!)
      const { storyToo: _, ...was } = saved
      localStorage.setItem(key, JSON.stringify({ ...kept, saved: was }))
      return storyToo === false && key
    }, p.id)
    expect(key).toContain(p.id)
    await c.ok('posts.move', { id: p.id, at: new Date(+at + 3600_000) })
    await page.goto(`${s.base}?post=${p.id}`)
    await see(page.locator('.toast'), 'Restored your unsaved changes')
    expect(await page.locator('#cm-text').inputValue()).toBe('Launch, with the long text I wrote')
    await c.ok('posts.remove', { id: p.id })
    await page.close()
  })

  test('another time picked for a post comes back with its unsaved words', async () => {
    const at = new Date(Date.now() + 3 * 86400_000)
    at.setHours(9, 0, 0, 0)
    const p = await c.ok('posts.save', {
      channels: ['x'],
      text: 'Opening hours',
      action: 'schedule',
      scheduledAt: at,
    })
    const { page, dialog } = await open()
    await page.goto(`${s.base}?post=${p.id}`)
    const time = dialog.locator('input[type=time]')
    await see(time)
    await page.locator('#cm-text').fill('Opening hours this week')
    await time.fill('11:45')
    await page.keyboard.press('Escape')
    await gone(dialog)
    await page.goto(`${s.base}?post=${p.id}`)
    await see(page.locator('.toast'), 'Restored your unsaved changes')
    expect(await time.inputValue()).toBe('11:45')
    await page.keyboard.press('Escape')
    await gone(dialog)
    // Moved on the calendar since, it is where it was put last.
    await c.ok('posts.move', { id: p.id, at: new Date(+at + 3600_000) })
    await page.goto(`${s.base}?post=${p.id}`)
    await see(page.locator('.toast'), 'Restored your unsaved changes')
    expect(await page.locator('#cm-text').inputValue()).toBe('Opening hours this week')
    expect(await time.inputValue()).not.toBe('11:45')
    await c.ok('posts.remove', { id: p.id })
    await page.close()
  })

  test('a time picked for a draft without one comes back each time, the same moment in another time zone', async () => {
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Some day', action: 'draft' })
    const zone = (timezone: string) => c.ok('settings.saveGeneral', { timezone })
    await zone('UTC')
    const { page, dialog } = await open()
    const time = dialog.locator('input[type=time]')
    const day = dialog.locator('input[type=date]')
    const shows = async (at: string) => {
      await page.goto(`${s.base}?post=${p.id}`)
      await see(page.locator('.toast'), 'Restored your unsaved changes')
      expect(await time.inputValue()).toBe(at)
    }
    const close = async () => {
      await page.keyboard.press('Escape')
      await gone(dialog)
    }
    await page.goto(`${s.base}?post=${p.id}`)
    await see(time)
    await day.fill('2031-03-04')
    await time.fill('11:45')
    await close()
    await shows('11:45')
    await close()
    await zone('Asia/Saigon')
    await shows('18:45')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    const now = await c.ok('posts.get', { id: p.id })
    expect(now.scheduledAt).toEqual(new Date('2031-03-04T11:45:00Z'))
    await zone('UTC')
    await c.ok('posts.remove', { id: p.id })
    await page.close()
  })

  test('words being typed into a post someone deletes are kept in New post', async () => {
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Team plan', action: 'draft' })
    const { page, dialog } = await open()
    await page.goto(`${s.base}?post=${p.id}`)
    await see(dialog.getByRole('heading', { name: 'Edit draft' }))
    const mine = 'Team plan, with my three long paragraphs of careful edits'
    await page.locator('#cm-text').fill(mine)
    await c.ok('posts.remove', { id: p.id })
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
    await see(page.locator('.toast'), 'This post was deleted. Your words are in New post.')
    await gone(dialog)
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    await see(page.locator('#cm-text'))
    expect(await page.locator('#cm-text').inputValue()).toBe(mine)

    // Deleted as well, the next one does not take the place of what is there.
    const next = await c.ok('posts.save', { channels: ['x'], text: 'Lunch', action: 'draft' })
    await page.goto(`${s.base}?post=${next.id}`)
    await see(dialog.getByRole('heading', { name: 'Edit draft' }))
    await page.locator('#cm-text').fill('Lunch at noon')
    await c.ok('posts.remove', { id: next.id })
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
    await see(page.locator('.toast').getByText('This post was deleted.', { exact: true }))
    await gone(dialog)
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    await see(page.locator('#cm-text'))
    expect(await page.locator('#cm-text').inputValue()).toBe(mine)
    await page.close()
  })

  test('a double-click on Retry now tries again once, with no error', async () => {
    up.fail['api.x.com/2/tweets'] = { status: 403, body: { detail: 'Nope, not now.' }, times: 4 }
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Retry me twice', action: 'now' })
    await waitForPost(c, p.id, 'failed')
    delete up.fail['api.x.com/2/tweets']
    await c.ok('settings.setQueuePaused', { paused: true })
    const { page, dialog } = await open()
    try {
      // A slow line: the second click lands before the first answer.
      await page.route('**/api/rpc/posts/retry', async (r) => {
        await Bun.sleep(800)
        await r.continue()
      })
      await page.goto(`${s.base}?post=${p.id}`)
      await see(dialog.getByRole('heading', { name: 'Failed post' }))
      await dialog.getByRole('button', { name: 'Retry now' }).dblclick()
      await see(page.locator('.toast'), 'The queue is paused')
      await page.waitForTimeout(1500)
      expect((await page.locator('.toast').allTextContents()).join()).not.toMatch(/failed posts/i)
      // Nothing was changed: it is tried again as it was, not saved as an edit.
      const [last] = await c.ok('audit.list', {})
      expect(last.summary).toStartWith('Retried “Retry me twice”')
    } finally {
      await c.ok('settings.setQueuePaused', { paused: false })
      await page.close()
    }
  })

  test('Duplicate waits for a photo still uploading and for a save on its way', async () => {
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Evergreen tip', action: 'draft' })
    const { page, dialog } = await open()
    await page.route(
      (u) => u.pathname.endsWith('/api/media') || u.pathname.endsWith('/api/rpc/posts/save'),
      async (r) => {
        await Bun.sleep(1500)
        await r.continue()
      },
    )
    await page.goto(`${s.base}?post=${p.id}`)
    await see(dialog.getByRole('heading', { name: 'Edit draft' }))
    const dup = dialog.getByRole('button', { name: 'Duplicate' })
    await dialog
      .locator('input[type=file][multiple]')
      .setInputFiles({ name: 'tip.png', mimeType: 'image/png', buffer: PNG })
    await see(dialog.getByText('Uploading…', { exact: true }))
    expect(await dup.isDisabled()).toBe(true)
    await see(dialog.locator('.mname'), 'tip.png')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    expect(await dup.isDisabled()).toBe(true)
    await gone(dialog)
    await c.ok('posts.remove', { id: p.id })
    await page.close()
  })
})

describe('a composer left open while another device changes things', () => {
  let s9: Server
  const up9 = startUpstream()
  let phone: Awaited<ReturnType<typeof signIn>>
  beforeAll(async () => {
    s9 = await startServer({ upstream: up9.url })
    phone = await signIn(s9, 'full', 'Phone')
    await connectAll(phone)
    await connectMastodon(phone)
    await phone.ok('settings.finishSetup', { timezone: 'UTC' })
  })
  afterAll(async () => {
    await s9.stop()
    void up9.stop()
  })
  const compose = async (text: string) => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await page.goto(s9.base)
    await page.getByRole('button', { name: 'Full', exact: true }).click()
    await page.locator('#code-in').fill(await s9.code('full', 'Laptop'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await gone(page.locator('#code-in'))
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill(text)
    return { page, dialog }
  }

  test('Publish now says the queue is paused when another device paused it a moment ago', async () => {
    const { page, dialog } = await compose('Paused elsewhere')
    await phone.ok('settings.setQueuePaused', { paused: true })
    try {
      await dialog.getByRole('button', { name: 'Publish now' }).click()
      await see(
        page.locator('.toast'),
        'The queue is paused: this post goes out when you resume it',
      )
    } finally {
      await phone.ok('settings.setQueuePaused', { paused: false })
      await page.close()
    }
  })

  test('a channel removed on another device says so, and the next try saves without it', async () => {
    const { page, dialog } = await compose('Picked everywhere')
    await phone.ok('channels.remove', { id: 'mastodon' })
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await see(page.locator('.toast'), 'There is no channel “mastodon”: it was removed')
    // Looked at again, the composer no longer offers Mastodon.
    await gone(dialog.getByRole('button', { name: /Mastodon/ }))
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await see(page.locator('.toast'), 'Draft saved')
    const saved = (await phone.ok<any[]>('posts.list', {})).find(
      (p) => p.text === 'Picked everywhere',
    )
    expect(saved.channels).not.toContain('mastodon')
    expect(saved.channels).toContain('bluesky')
    await page.close()
  })
})

describe('the composer when an answer is lost or the post is deleted', () => {
  let s10: Server
  const up10 = startUpstream()
  let api: Awaited<ReturnType<typeof signIn>>
  beforeAll(async () => {
    s10 = await startServer({ upstream: up10.url })
    api = await signIn(s10, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup', { timezone: 'UTC' })
  })
  afterAll(async () => {
    await s10.stop()
    void up10.stop()
  })
  const open = async (name: string, path = '') => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await page.goto(s10.base)
    await page.getByRole('button', { name: 'Full', exact: true }).click()
    await page.locator('#code-in').fill(await s10.code('full', name))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await gone(page.locator('#code-in'))
    if (path) await page.goto(`${s10.base}${path}`)
    return { page, dialog: page.getByRole('dialog') }
  }
  // The save reaches Wingpost, but its answer never comes back.
  const loseFirstSave = async (page: Page) => {
    let lose = true
    await page.route('**/api/rpc/posts/save', async (r) => {
      if (!lose) return r.continue()
      lose = false
      await r.fetch()
      await r.abort('internetdisconnected')
    })
  }

  test('a post deleted by mistake comes back whole with Undo', async () => {
    const photo = await uploadPng(api, 'undo.png', 'A red door')
    const all = async () =>
      (await api.ok<any[]>('posts.list', { status: ['draft', 'scheduled'] })).filter(
        (x) => x.text === 'Mistake',
      )
    const save = {
      channels: ['x', 'bluesky'],
      text: 'Mistake',
      overrides: { bluesky: 'Mistake, for Bluesky' },
      thread: ['And more'],
      media: [{ id: photo.id, alt: 'A door' }],
      labels: ['Tips'],
    }
    const scheduledAt = new Date(Date.now() + 5 * 86_400_000)
    for (const action of ['draft', 'schedule']) {
      const { id } = await api.ok('posts.save', { ...save, action, scheduledAt })
      const [was] = await all()
      const { page, dialog } = await open('Desk', `?post=${id}`)
      try {
        await dialog.getByRole('button', { name: 'Delete' }).click()
        await dialog.getByRole('button', { name: 'Click again to delete' }).click({ delay: 500 })
        await see(page.locator('.toast'), 'Post deleted')
        expect(await all()).toEqual([])
        await page.locator('.toast').getByRole('button', { name: 'Undo' }).click()
        await see(page.locator('.toast'), /The post is back( as a draft)?$/)
        const [now] = await all()
        const same = ({ id, key, createdAt, createdBy, updatedAt, targets, ...p }: any) => ({
          ...p,
          on: targets.map((t: any) => [t.channelId, t.status]).toSorted(),
        })
        expect(same(now)).toEqual(same(was))
        await api.ok('posts.remove', { id: now.id })
      } finally {
        await page.close()
      }
    }
  })

  test('Undo brings back what was being written, as a draft when it cannot go out', async () => {
    const { id } = await api.ok('posts.save', {
      channels: ['x'],
      text: 'Short',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 86_400_000),
    })
    const { page, dialog } = await open('Desk', `?post=${id}`)
    try {
      const long = 'Too long for X. '.repeat(20).trim()
      await dialog.getByLabel('Post text').fill(long)
      await see(dialog.getByRole('alert'), 'X')
      await dialog.getByRole('button', { name: 'Delete' }).click()
      await dialog.getByRole('button', { name: 'Click again to delete' }).click({ delay: 500 })
      await page.locator('.toast').getByRole('button', { name: 'Undo' }).click()
      await see(page.locator('.toast'), 'The post is back as a draft')
      const drafts = await api.ok<any[]>('posts.list', { status: ['draft'] })
      expect(drafts.map((x) => x.text)).toContain(long)
    } finally {
      await page.close()
    }
  })

  test('a post written twice says where it already is, until its words or files differ', async () => {
    const photo = await uploadPng(api, 'twice.png', 'A cake')
    const scheduledAt = new Date(Date.now() + 86_400_000)
    const cake = { text: 'Cake day', media: [{ id: photo.id }] }
    const first = await api.ok('posts.save', {
      ...cake,
      channels: ['x', 'bluesky', 'facebook'],
      overrides: { facebook: 'Cake day, on Facebook' },
      action: 'schedule',
      scheduledAt,
    })
    const draft = { ...cake, channels: ['x', 'facebook'], action: 'draft' }
    const { id } = await api.ok('posts.save', draft)
    const { page, dialog } = await open('Desk', `?post=${id}`)
    try {
      const note = dialog.getByText(/The same post/)
      await see(note, /The same post is scheduled for tomorrow, .+ on X\.$/)
      await shot(page, 'the-same-post')
      await dialog.getByLabel('Post text').fill('Cake day, again')
      await gone(note)
      await dialog.getByLabel('Post text').fill('Cake day')
      await see(note)
      await dialog.getByRole('button', { name: 'Remove twice.png' }).click()
      await gone(note)
      await dialog.getByRole('button', { name: 'Close' }).click()
      await gone(dialog)
      // Out in the last week, or only a draft: it says so.
      await api.ok('posts.save', { ...first, media: cake.media, action: 'now' })
      await waitForPost(api, first.id, 'published')
      const twin = async (more = {}) => (await api.ok('posts.check', { ...draft, ...more })).twin
      expect(await twin({ id })).toMatchObject({ id: first.id, status: 'published', on: ['x'] })
      serverDb(s10).run(
        `UPDATE posts SET published_at = published_at - 691200000 WHERE id = '${first.id}'`,
      )
      expect(await twin({ id })).toBeNull()
      const weekly = await api.ok('posts.save', {
        ...cake,
        channels: ['x'],
        action: 'schedule',
        repeat: 'week',
        scheduledAt,
      })
      expect(await twin({ id })).toBeNull()
      await api.ok('posts.remove', { id: weekly.id })
      expect(await twin()).toMatchObject({ id, status: 'draft', on: ['x', 'facebook'] })
      // One that repeats is the same each time.
      expect(await twin({ repeat: 'week' })).toBeNull()
      // Only what a channel gets counts: another thread, or a file it is left out of.
      expect(await twin({ thread: ['And tea'] })).toBeNull()
      expect(await twin({ thread: ['And tea'], noThread: ['x'] })).toMatchObject({ on: ['x'] })
      const [photo] = draft.media
      expect(await twin({ media: [{ ...photo, skip: ['x'] }] })).toMatchObject({ on: ['facebook'] })
    } finally {
      await page.close()
      for (const x of [first.id, id]) await api.ok('posts.remove', { id: x })
    }
  })

  test('deleting the post you are editing says Post deleted, and New post opens empty', async () => {
    const p = await api.ok('posts.save', { channels: ['x'], text: 'Old plan', action: 'draft' })
    const { page, dialog } = await open('Desk', `?post=${p.id}`)
    try {
      await see(dialog.getByRole('heading', { name: 'Edit draft' }))
      await dialog.getByLabel('Post text').fill('Old plan, half rewritten')
      await dialog.getByRole('button', { name: 'Delete' }).click()
      await dialog.getByRole('button', { name: 'Click again to delete' }).click({ delay: 500 })
      await gone(dialog)
      await see(page.locator('.toast'), 'Post deleted')
      await page.waitForTimeout(500)
      expect((await page.locator('.toast').allTextContents()).join()).not.toContain(
        'This post was deleted',
      )
      await page.getByRole('button', { name: 'New post', exact: true }).click()
      expect(await dialog.getByLabel('Post text').inputValue()).toBe('')
    } finally {
      await page.close()
    }
  })

  test('a typo in a published post is put right in place, and it says which channels cannot', async () => {
    await connectMastodon(api)
    const p = await api.ok('posts.save', {
      channels: ['x', 'facebook', 'mastodon'],
      overrides: { mastodon: 'Big nwes, fediverse' },
      text: 'Big nwes',
      action: 'now',
    })
    await waitForPost(api, p.id, 'published')
    const { page, dialog } = await open('Fixer', `?post=${p.id}`)
    try {
      await dialog.getByRole('button', { name: 'Edit text' }).click()
      const box = dialog.getByRole('group', { name: 'Edit text' })
      await see(box, 'X does not let an app change a post')
      const change = box.getByRole('button', { name: 'Change', exact: true })
      expect(await change.isDisabled()).toBe(true)
      const facebook = box.getByLabel('New text on Facebook')
      expect(await facebook.evaluate((el) => el === document.activeElement)).toBe(true)
      // Words that Wingpost itself refuses say why, too.
      await facebook.fill(' ')
      await change.click()
      await see(box.getByRole('alert'), 'Write the post first.')
      await facebook.fill('Big news')
      await box.getByLabel('New text on Mastodon').fill('Big news, fediverse')
      await shot(page, 'reword')
      up10.fail['graph.facebook.com/v25.0/555_'] = {
        status: 400,
        body: { error: { code: 200, message: '(#200) Permissions error' } },
        method: 'POST',
      }
      await change.click()
      // Mastodon has its new words; Facebook said no, and what was typed is still there.
      await see(box.getByRole('alert'), 'Facebook: ')
      expect(await box.getByLabel('New text on Facebook').inputValue()).toBe('Big news')
      await change.click()
      await see(page.locator('.toast'), 'Text changed')
      await gone(dialog)
      const now = await api.ok('posts.get', { id: p.id })
      expect(now.text).toBe('Big news')
      expect(now.overrides).toEqual({ x: 'Big nwes', mastodon: 'Big news, fediverse' })
    } finally {
      await page.close()
      await api.ok('posts.remove', { id: p.id })
    }
  })

  test('a post on Bluesky can be changed for 5 minutes, and the rules are said before', async () => {
    const p = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Quick nwes',
      action: 'now',
    })
    await waitForPost(api, p.id, 'published')
    const { page, dialog } = await open('Quick', `?post=${p.id}`)
    try {
      await dialog.getByRole('button', { name: 'Edit text' }).click()
      const box = dialog.getByRole('group', { name: 'Edit text' })
      await see(box, 'Bluesky takes one change, in the first 5 minutes.')
      await shot(page, 'reword-bluesky')
      await box.getByLabel('New text on Bluesky').fill('Quick news')
      await see(dialog.locator('.cm-prev'), 'Quick news')
      await box.getByRole('button', { name: 'Change', exact: true }).click()
      await see(page.locator('.toast'), 'Text changed')
      using db = serverDb(s10)
      db.run('UPDATE posts SET published_at = published_at - 300000 WHERE id = ?', [p.id])
      await page.goto(`${s10.base}?post=${p.id}`)
      await see(dialog.getByRole('heading', { name: 'Published post' }))
      await see(dialog.getByRole('button', { name: 'Delete' }))
      expect(await dialog.getByRole('button', { name: 'Edit text' }).count()).toBe(0)
    } finally {
      await page.close()
      await api.ok('posts.remove', { id: p.id })
    }
  })

  test('deleting a post that may be out says that it is taken down then', async () => {
    up10.state.behind = true // X does not list the post yet
    up10.fail['api.x.com/2/tweets'] = {
      status: 200,
      body: '',
      method: 'POST',
      times: 1,
      done: true,
    }
    const p = await api.ok('posts.save', { channels: ['x'], text: 'Out or not?', action: 'now' })
    expect((await waitForPost(api, p.id, 'failed')).failReason).toContain('Not sure X got the post')
    up10.state.behind = false
    const { page, dialog } = await open('Unsure', `?post=${p.id}`)
    try {
      await dialog.getByRole('button', { name: 'Delete' }).click()
      await dialog
        .getByRole('button', { name: 'Click again. If it is out, it is taken down.' })
        .press('Enter')
      await waitForGone(p.id)
    } finally {
      await page.close()
    }
  })

  test('a post that may be out is marked as published by someone who sees it there', async () => {
    up10.state.behind = true // X does not list the post yet
    up10.clear()
    up10.fail['api.x.com/2/tweets'] = {
      status: 200,
      body: '',
      method: 'POST',
      times: 1,
      done: true,
    }
    const words = { text: 'I can see it', repeat: 'day', action: 'now' }
    const p = await api.ok('posts.save', { channels: ['x'], ...words })
    expect((await waitForPost(api, p.id, 'failed')).failReason).toEndWith(
      'Not sure X got the post. If you see it on X, mark it as published. If not, use Retry.',
    )
    const { page, dialog } = await open('Seen', `?post=${p.id}`)
    try {
      await dialog.getByRole('button', { name: 'Mark as published' }).click()
      await see(page.locator('.toast'), 'Marked as published')
      await gone(dialog)
      expect(await api.ok('posts.get', { id: p.id })).toMatchObject({
        status: 'published',
        failReason: null,
      })
      // It repeats, as one that went out without trouble.
      const [next] = (await api.ok('posts.list', { status: ['scheduled'] })).filter(
        (x: any) => x.text === words.text,
      )
      expect(next.repeat).toBe('day')
      await api.ok('posts.remove', { id: next.id })
      expect(up10.find((r) => r.path === '/2/tweets' && r.method === 'POST')).toHaveLength(1)
      // Its address on X is not known, so only a person can take it down.
      await page.goto(`${s10.base}?post=${p.id}`)
      await see(dialog.getByRole('heading', { name: 'Published post' }))
      await dialog.getByRole('button', { name: 'Delete' }).click()
      await dialog.getByRole('button', { name: 'Click again' }).press('Enter')
      const left = await until(async () => {
        const [t] = (await api.ok('posts.get', { id: p.id })).targets
        return t.takedown === 'manual' && t
      })
      expect(left.error).toBe(
        'Wingpost cannot tell whether the post is out. If you see it on X, delete it there.',
      )
      await api.ok('posts.remove', { id: p.id, byHand: true })
    } finally {
      up10.state.behind = false
      await page.close()
    }
  })

  test('a thread whose second part X refuses can be left as it is', async () => {
    const thread = { text: 'One is enough', thread: ['Refused part'] }
    up10.fail['api.x.com/2/tweets'] = {
      status: 403,
      body: { detail: 'No' },
      method: 'POST',
      after: 1,
      times: 1,
    }
    const p = await api.ok('posts.save', { channels: ['x'], ...thread, action: 'now' })
    await waitForPost(api, p.id, 'failed')
    const { page, dialog } = await open('Enough', `?post=${p.id}`)
    try {
      await see(dialog.locator('.fail-acts'), 'Retry now')
      await see(dialog, 'What is out on X stays as it is.')
      await shot(page, 'stop-trying')
      await dialog.getByRole('button', { name: 'Stop trying' }).click()
      await gone(dialog)
      expect((await api.ok('posts.get', { id: p.id })).status).toBe('published')
      await page.goto(`${s10.base}?post=${p.id}`)
      await see(dialog.getByRole('heading', { name: 'Published post' }))
      await see(dialog, 'Part 2 of 2 failed (part 1 is out)')
      await shot(page, 'stopped')
    } finally {
      await page.close()
      await api.ok('posts.remove', { id: p.id })
    }
  })

  test('deleting a published post takes it down, says where it failed, and Try again finishes it', async () => {
    const p = await api.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Posted by mistake',
      action: 'now',
    })
    await waitForPost(api, p.id, 'published')
    await noneGoing()
    up10.fail['api.x.com/2/tweets/'] = {
      status: 403,
      body: { title: 'Forbidden', detail: 'You are not allowed to delete this Tweet.' },
      method: 'DELETE',
    }
    const { page, dialog } = await open('Cleaner', `?post=${p.id}`)
    try {
      await see(dialog.getByRole('heading', { name: 'Published post' }))
      await dialog.getByRole('button', { name: 'Delete' }).click()
      await dialog
        .getByRole('button', { name: 'Click again to take it down everywhere' })
        .click({ delay: 500 })
      await gone(dialog)
      await see(page.locator('.toast'), 'Taking the post down')
      // Opened again, it says where it is down and where it is still up.
      await page.goto(`${s10.base}?post=${p.id}`)
      await see(dialog.getByRole('heading', { name: 'Deleting post' }))
      const box = dialog.getByRole('status').filter({ hasText: 'still up' })
      await see(box, 'Bluesky: Taken down')
      await see(box, 'X: Failed')
      await see(box, 'You are not allowed to delete this Tweet.')
      await see(box.getByRole('link', { name: 'Open on X' }))
      // Nothing can change it now, whoever looks: not said as if this session were the reason.
      expect(await dialog.getByText('This session cannot change this post.').count()).toBe(0)
      // Nor a thread or first comment it never had.
      expect(await dialog.getByText(/The thread goes to|First comment/).count()).toBe(0)
      await box.getByRole('button', { name: 'Try again' }).click()
      await gone(dialog)
      await waitForGone(p.id)
    } finally {
      await page.close()
    }
  })

  /** The posts of the tests before are gone: X refuses only what comes now. */
  const noneGoing = () =>
    until(async () => !(await api.ok('posts.list', { status: ['deleting'] })).length)
  const waitForGone = (id: string) =>
    until(async () => (await api.call('posts.get', { id })).status === 404)

  test('a post being taken down shows each channel finishing while it stays open', async () => {
    const p = await api.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Watch it go',
      action: 'now',
    })
    await waitForPost(api, p.id, 'published')
    // X refuses; Bluesky answers once the post is seen open.
    up10.fail['api.x.com/2/tweets/'] = {
      status: 403,
      body: { title: 'Forbidden', detail: 'You are not allowed to delete this Tweet.' },
      method: 'DELETE',
    }
    const bluesky = Promise.withResolvers()
    up10.fail['com.atproto.repo.deleteRecord'] = {
      status: 200,
      body: {},
      lost: true,
      until: bluesky.promise,
    }
    await api.ok('posts.remove', { id: p.id })
    const { page, dialog } = await open('Watcher', `?post=${p.id}`)
    try {
      const box = dialog.getByRole('status').filter({ hasText: 'Bluesky' })
      await see(box, 'Bluesky: Taking down…')
      bluesky.resolve(null)
      // Without opening it again.
      await see(box, 'Bluesky: Taken down')
      await see(box, 'X: Failed')
      delete up10.fail['api.x.com/2/tweets/']
      await box.getByRole('button', { name: 'Try again' }).click()
      await gone(dialog)
      await waitForGone(p.id)
    } finally {
      bluesky.resolve(null)
      await page.close()
    }
  })

  test('a post a channel would not take down is done with once you deleted it there', async () => {
    const p = await api.ok('posts.save', { channels: ['x'], text: 'By hand', action: 'now' })
    await waitForPost(api, p.id, 'published')
    up10.fail['api.x.com/2/tweets/'] = { status: 403, body: {}, method: 'DELETE' }
    await api.ok('posts.remove', { id: p.id })
    const { page, dialog } = await open('By hand', `?post=${p.id}`)
    await see(dialog.getByRole('status'), 'X: Failed')
    await dialog.getByRole('button', { name: 'I deleted it there' }).click()
    await see(page.locator('.toast'), 'Post deleted')
    await gone(dialog)
    await waitForGone(p.id)
    delete up10.fail['api.x.com/2/tweets/']
    await page.close()
  })

  test('a post that may be out on one channel says which, and what stays as it is', async () => {
    up10.fail['repo.createRecord'] = { status: 502, body: {}, done: true }
    up10.fail['repo.getRecord'] = { status: 503, body: {}, times: 1000 }
    up10.clear()
    const p = await api.ok('posts.save', {
      channels: ['bluesky', 'x'],
      text: 'We open at 9 tomorow',
      action: 'now',
    })
    await until(async () => up10.find((r) => r.path.endsWith('getRecord')).length > 0)
    await api.ok('settings.setQueuePaused', { paused: true })
    await waitForPost(api, p.id, 'scheduled')
    const { page, dialog } = await open('Baker', `?post=${p.id}`)
    try {
      await see(dialog, 'It may be out on Bluesky already')
      await see(dialog, 'What is out on X stays as it is.')
      await dialog.getByLabel('Post text').fill('We open at 9 tomorrow')
      await dialog.getByRole('button', { name: 'Save', exact: true }).click()
      await see(dialog, 'This post may already be on Bluesky. Wingpost is still checking')
    } finally {
      delete up10.fail['repo.getRecord']
      await api.ok('settings.setQueuePaused', { paused: false })
      await page.close()
    }
    await waitForPost(api, p.id, 'published')
  })

  test('words changed after Publish now lost its answer are not said saved when the post went out', async () => {
    const { page, dialog } = await open('Train')
    try {
      await loseFirstSave(page)
      await page.getByRole('button', { name: 'New post', exact: true }).click()
      for (const b of await dialog.locator('.chp').all())
        if (
          (await b.getAttribute('aria-label')) !== 'X' &&
          (await b.getAttribute('aria-pressed')) === 'true'
        )
          await b.click()
      await dialog.getByLabel('Post text').fill('Flash sale v1')
      await dialog.getByRole('button', { name: 'Publish now' }).click()
      await see(dialog.getByRole('alert'), "Can't reach Wingpost")
      const p = (await api.ok<any[]>('posts.list', {})).find((x) => x.text === 'Flash sale v1')
      await waitForPost(api, p.id, 'published')
      // Not sure it went, the person rewrites it as a draft: told it went out, the words stay.
      await dialog.getByLabel('Post text').fill('Flash sale v2')
      await dialog.getByRole('button', { name: 'Save draft' }).click()
      await see(dialog.getByRole('alert'), 'This post went out meanwhile')
      expect(await dialog.getByLabel('Post text').inputValue()).toBe('Flash sale v2')
    } finally {
      await page.close()
    }
  })

  test('an edit sent again after its answer was lost does not write over an agent change made meanwhile', async () => {
    const p = await api.ok('posts.save', { channels: ['x'], text: 'Shared plan', action: 'draft' })
    const { page, dialog } = await open('Laptop')
    try {
      await loseFirstSave(page)
      await page.goto(`${s10.base}?post=${p.id}`)
      await see(dialog.getByRole('heading', { name: 'Edit draft' }))
      await dialog.getByLabel('Post text').fill('Shared plan, my edit')
      await dialog.getByRole('button', { name: 'Save draft' }).click()
      await see(dialog.getByRole('alert'), "Can't reach Wingpost")
      // An agent changes the post after that save.
      const mine = await api.ok('posts.get', { id: p.id })
      await api.ok('posts.save', {
        id: p.id,
        channels: ['x'],
        text: 'Shared plan, agent rewrite',
        action: 'draft',
        updatedAt: mine.updatedAt,
      })
      await dialog.getByRole('button', { name: 'Save draft' }).click()
      await see(dialog.getByText('This post was changed meanwhile.', { exact: false }))
      expect(await dialog.getByLabel('Post text').inputValue()).toBe('Shared plan, my edit')
      expect((await api.ok('posts.get', { id: p.id })).text).toBe('Shared plan, agent rewrite')
    } finally {
      await page.close()
    }
  })

  test('no errors in the browser console', () => {
    expect(errors).toEqual([])
  })
})
