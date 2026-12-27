// Writing a post in the browser: the composer, its channels, files, threads and preview.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { type Browser, chromium, devices, type Locator, type Page } from 'playwright'

import { type Scope, SCOPE_LABEL } from '../src/core/scopes'
import { browser, errors, gone, login, openBrowser, s, see, shot, T, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectLinkedIn,
  connectMastodon,
  connectTelegram,
  mp4,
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

describe('the composer', () => {
  test('a draft session can open a scheduled post but not change it', async () => {
    const c = await signIn(s, 'full', 'Scheduler')
    await connectAll(c)
    const post = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Scheduled by someone with Write',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 2 * 86_400_000),
    })
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'draft', 'Notebook')
    await page.getByRole('button', { name: /^Queue/ }).click()
    await page.locator('.qrow', { hasText: 'Scheduled by someone with Write' }).click()
    const dialog = page.getByRole('dialog')
    await see(dialog, 'This session cannot change this post.')
    expect(await dialog.getByLabel('Post text').getAttribute('readonly')).not.toBeNull()
    for (const name of ['Save draft', 'Delete'])
      expect(await dialog.getByRole('button', { name }).count()).toBe(0)
    await page.keyboard.press('Escape')
    await page.close()
    await c.ok('posts.remove', { id: post.id })
  })

  test('a new post starts in its text, and closing it puts focus back on New post', async () => {
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Keys')
    const open = page.getByRole('button', { name: 'New post', exact: true })
    await open.focus()
    await page.keyboard.press('Enter')
    await see(page.getByRole('dialog'))
    await until(async () => page.evaluate(() => document.activeElement?.id === 'cm-text'))
    await page.keyboard.press('Escape')
    await gone(page.getByRole('dialog'))
    await until(async () =>
      page.evaluate(() => document.activeElement?.textContent?.includes('New post') ?? false),
    )
    await page.close()
  })

  test('Ctrl+Enter schedules the post from the keyboard; with Draft access it saves a draft', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    for (const [scope, status, said] of [
      ['write', 'scheduled', 'Scheduled for'],
      ['draft', 'draft', 'Draft saved'],
    ] as const) {
      const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
      await login(page, scope, `Keyboard ${scope}`)
      await page.getByRole('button', { name: 'New post', exact: true }).click()
      const dialog = page.getByRole('dialog')
      const text = dialog.getByLabel('Post text')
      await text.fill(`Typed with ${scope}`)
      await text.press('Control+Enter')
      await see(page.locator('.toast'), said)
      await gone(dialog)
      const posts = await c.ok('posts.list', { status: [status] })
      const mine = posts.filter((p: { text: string }) => p.text === `Typed with ${scope}`)
      expect(mine).toHaveLength(1)
      await c.ok('posts.remove', { id: mine[0].id })
      await page.close()
    }
  })

  test('a long post scrolls inside the composer, and its buttons stay in view, even on the smallest phone', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const long = await api.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'A long thread',
      thread: ['Two', 'Three', 'Four', 'Five'],
      action: 'draft',
    })
    const visible = async (l: Locator, h: number) => {
      const b = (await l.boundingBox())!
      return b.y >= 0 && b.y + b.height <= h
    }
    const viewports = [{ width: 1280, height: 720 }, devices['iPhone 13'].viewport]
    for (const viewport of [...viewports, devices['iPhone SE'].viewport]) {
      const ctx = await browser.newContext({ viewport })
      const page = track(await ctx.newPage())
      await login(page, 'full', 'Owner')
      await page.goto(`${s.base}?post=${long.id}`)
      const dialog = page.getByRole('dialog')
      await see(dialog.getByText('5/5'))
      await page.mouse.move(viewport.width / 3, viewport.height / 2)
      // Until the end is reached: the post on a computer, the whole sheet on a phone. A scroll in the
      // very moment the composer opens can be lost, as it brings its text into view.
      await until(async () => {
        await page.mouse.wheel(0, 5000)
        return page.evaluate(() =>
          [...document.querySelectorAll('.cm-dialog, .cm-body')].some(
            (e) => e.scrollTop > 0 && e.scrollTop + e.clientHeight >= e.scrollHeight - 1,
          ),
        )
      })
      // Save draft is still on screen.
      expect(
        await visible(dialog.getByRole('button', { name: 'Save draft' }), viewport.height),
      ).toBe(true)
      // The file buttons and the character count fit on their line, also with a channel's own
      // version (and its Use main text).
      const fits = () => dialog.locator('.ed-bar').evaluate((e) => e.scrollWidth <= e.clientWidth)
      expect(await fits()).toBe(true)
      await dialog.locator('.ctabs .ctab').nth(1).click()
      await page.locator('#cm-text').fill('Only on X')
      await see(dialog.getByRole('button', { name: 'Use main text' }))
      expect(await fits()).toBe(true)
      await ctx.close()
    }
  })

  test('a screenshot pasted into the composer, or a photo dropped on it, is added to the post', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 860 } }))
    await login(page, 'full', 'Desk')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const text = page.locator('#cm-text')
    await see(text)
    // What the browser hands over: a paste (Cmd+V after a screenshot), then a drop from Finder.
    const files = (name: string) =>
      page.evaluateHandle(
        ([name, bytes]) => {
          const dt = new DataTransfer()
          dt.items.add(new File([new Uint8Array(bytes)], name, { type: 'image/png' }))
          return dt
        },
        [name, [...PNG]] as const,
      )
    // The first upload is slow (a big photo): a file dropped meanwhile is added too.
    let slow = true
    await page.context().route(
      (u) => u.pathname.endsWith('/api/media'),
      async (route) => {
        if (slow) {
          slow = false
          await Bun.sleep(1500)
        }
        await route.continue()
      },
    )
    const pasted = await files('image.png')
    await text.evaluate(
      (el, dt) =>
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true })),
      pasted,
    )
    await see(page.getByText('Uploading…'))
    // Closed by accident meanwhile: it stays open, so the file is not lost to the post.
    await page.keyboard.press('Escape')
    await page.locator('.editor').dispatchEvent('drop', { dataTransfer: await files('beach.png') })
    await see(page.locator('.mname'), 'image.png')
    await see(page.locator('.mname', { hasText: 'beach.png' }))
    await see(page.getByRole('dialog'))
    // A pasted file adds no text.
    expect(await text.inputValue()).toBe('')
    const { items } = await c.ok('media.list')
    expect(items.map((m: any) => m.name)).toEqual(
      expect.arrayContaining(['beach.png', 'image.png']),
    )
    // Once a photo is in, the post can be saved: nobody waits for the lists to load again.
    const held = Promise.withResolvers<void>()
    await page.route('**/api/rpc/state', async (r) => (await held.promise, r.continue()))
    await page.locator('.editor').dispatchEvent('drop', { dataTransfer: await files('sea.png') })
    await see(page.locator('.mname', { hasText: 'sea.png' }))
    const save = page.getByRole('button', { name: 'Save draft' })
    await until(() => save.isEnabled())
    held.resolve()
    // A picture that is here already, dragged a little by accident, is not added again. Some browsers
    // hand over a file of it.
    const own = await files('own.png')
    await own.evaluate((dt) => {
      const { src } = document.querySelector<HTMLImageElement>('[role=dialog] img[src*="media/"]')!
      dt.setData('text/uri-list', src)
      dt.setData('text/html', `<img src="${src}">`)
    })
    await page.locator('.cm-prev').dispatchEvent('drop', { dataTransfer: own })
    // Dropped beside the text, on the preview, it is added too.
    await page.locator('.cm-prev').dispatchEvent('drop', { dataTransfer: await files('sand.png') })
    await see(page.locator('.mname', { hasText: 'sand.png' }))
    // Outside the composer nothing takes it: the browser does not open it in place of the app.
    const kept = await page
      .locator('body')
      .evaluate(
        (el, dataTransfer) =>
          ['dragover', 'drop'].map(
            (kind) =>
              !el.dispatchEvent(
                new DragEvent(kind, { dataTransfer, bubbles: true, cancelable: true }),
              ),
          ),
        await files('stray.png'),
      )
    expect(kept).toEqual([true, true])
    expect(await page.locator('.mname', { hasText: /stray|own/ }).count()).toBe(0)
    await page.close()
  })

  test('a picture dragged from another page is added to the post, and a link dragged there stays a link', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } })
    await login(page, 'full', 'Desk')
    // As on the other page: a picture that is a link too.
    const drag = async (html: string, onto: string) => {
      await page.evaluate((html) => {
        const from = document.createElement('div')
        from.id = 'other-page'
        from.style.cssText = 'position:fixed;top:0;left:0;z-index:9999;background:#fff'
        from.innerHTML = html
        // An open dialog lets nothing beside it be touched.
        const over = document.querySelector('[role=dialog]') ?? document.body
        over.append(from)
      }, html)
      // A hand moves in steps: the page answers whether it takes it before it is let go.
      await page.locator('#other-page a').dragTo(page.locator(onto), { steps: 10 })
      await page.locator('#other-page').evaluate((el) => el.remove())
    }
    const picture =
      '<a href="https://files.example/article"><img src="https://files.example/dot.png" width="90" height="60"></a>'
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const text = page.locator('#cm-text')
    await see(text)
    await drag(picture, '#cm-text')
    await see(page.locator('.mname'), 'dot.png')
    expect(await text.inputValue()).toBe('')
    // Two at once, the first slow: the post waits for both.
    const slow = Promise.withResolvers<void>()
    await page.route('**/api/rpc/media/fromLink', async (r) => (await slow.promise, r.continue()), {
      times: 1,
    })
    await drag(picture.replace('dot.png', 'avatars/slow.png'), '#cm-text')
    await drag(picture.replace('dot.png', 'avatars/quick.png'), '#cm-text')
    await see(page.locator('.mname', { hasText: 'quick.png' }))
    const save = page.getByRole('button', { name: 'Save draft' })
    expect(await save.isEnabled()).toBe(false)
    slow.resolve()
    await see(page.locator('.mname', { hasText: 'slow.png' }))
    await until(() => save.isEnabled())
    await drag('<a href="https://files.example/article">An article</a>', '#cm-text')
    await until(async () => (await text.inputValue()) === 'https://files.example/article')
    await page.goto(s.base + 'media')
    await see(page.locator('.med-main'))
    await drag(picture.replace('dot.png', 'avatars/one.png'), '.med-main')
    await see(page.locator('.toast'), 'Added one.png')
    await page.close()
  })

  test('clearing the date or time keeps the composer open; a bad file among several still adds the others', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } })
    const crashed: string[] = []
    page.on('pageerror', (e) => crashed.push(String(e)))
    await login(page, 'full', 'Desk')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('No time yet')
    // One Backspace in a date or time field empties it.
    for (const field of ['Time', 'Date']) {
      await dialog.getByLabel(field, { exact: true }).click()
      await page.keyboard.press('Backspace')
    }
    await page.waitForTimeout(300)
    await dialog.getByRole('button', { name: 'Schedule' }).click()
    await see(dialog.getByRole('alert'))
    expect(crashed).toEqual([])
    // A PDF that cannot be read is refused; the photo picked with it is still added.
    await dialog.locator('input[type=file][multiple]').setInputFiles([
      { name: 'good.png', mimeType: 'image/png', buffer: PNG },
      { name: 'notes.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') },
    ])
    await see(page.locator('.toast'), 'notes.pdf')
    await see(dialog.locator('.mname'), 'good.png')
    await page.close()
  })

  test('photos in a post can be put in another order, and are saved in it', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage())
    await login(page, 'full', 'Holiday')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('Three days by the sea')
    await dialog.locator('input[type=file][multiple]').setInputFiles(
      ['one', 'two', 'three'].map((n) => ({
        name: `${n}.png`,
        mimeType: 'image/png',
        buffer: PNG,
      })),
    )
    await see(dialog, 'three.png')
    await dialog.getByLabel('Alt text for three.png').fill('Sunset')
    const move = dialog.getByRole('button', { name: 'Move three.png earlier' })
    await move.click()
    expect(await dialog.locator('.mname').allTextContents()).toEqual([
      'one.png',
      'three.png',
      'two.png',
    ])
    // With a keyboard, the same button moves it again. At the front it has nowhere to go.
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    expect(await move.evaluate((el) => el === document.activeElement)).toBe(true)
    expect(await move.isDisabled()).toBe(true)
    expect(await dialog.locator('.mname').allTextContents()).toEqual([
      'three.png',
      'one.png',
      'two.png',
    ])
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    const [post] = await c.ok('posts.list', { q: 'by the sea' })
    expect(post.media.map((m: any) => [m.name, m.alt])).toEqual([
      ['three.png', 'Sunset'],
      ['one.png', ''],
      ['two.png', ''],
    ])
    await page.close()
  })

  test('a thread on a channel without threads is shown and kept, and a post with only channel versions shows their words', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await connectTelegram(c)
    await c.ok('settings.finishSetup')
    // As an agent saves it: Telegram gets every part in one message.
    const d = await c.ok('posts.save', {
      channels: ['telegram'],
      text: 'Part one',
      thread: ['Part two'],
      action: 'draft',
    })
    // Each channel its own version, and nothing in All channels.
    const when = new Date(Date.now() + 3 * 86400_000)
    await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: '',
      overrides: { x: 'Launch day on X', bluesky: 'Launch day on Bluesky' },
      action: 'schedule',
      scheduledAt: when,
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}?post=${d.id}`)
    const dialog = page.getByRole('dialog')
    await see(dialog.getByLabel('Thread post 2'))
    await see(dialog, 'Telegram gets one post with all parts.')
    await see(dialog.locator('.cm-prev'), 'Part two')
    await dialog.getByLabel('Post text').fill('Part one!')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    expect((await c.ok('posts.get', { id: d.id })).thread).toEqual(['Part two'])
    await page.getByRole('button', { name: 'Queue' }).first().click()
    await see(page.locator('.qr-text'), /^Launch day on/)
    await page.close()
    await c.ok('channels.remove', { id: 'telegram' }) // later tests list the channels
  })

  test('a first comment switched off stays off after closing by accident, and an emptied channel list lists no problems', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Desk')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const only = async (name: string | null) => {
      for (const b of await dialog.locator('.chp').all())
        if (
          ((await b.getAttribute('aria-pressed')) === 'true') !==
          ((await b.getAttribute('aria-label')) === name)
        )
          await b.click()
    }
    await only('X')
    await dialog.getByLabel('Post text').fill('Read our post')
    // The keyboard goes where the comment is written, and back to the button.
    const addFc = dialog.getByRole('button', { name: 'First comment' })
    await addFc.press('Enter')
    await page.waitForFunction(() => document.activeElement?.id === 'cm-fc')
    await page.keyboard.type('Link: https://example.com')
    // Only the post scrolls: a screen reader going to a label below never moves the buttons away.
    await page.setViewportSize({ width: 1000, height: 500 })
    expect(await dialog.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0)
    // Switched off by mistake: what was typed comes back with it.
    const poll = dialog.getByRole('button', { name: 'Poll' })
    await poll.click()
    await dialog.getByLabel('Answer 1').fill('Tea')
    await dialog.getByRole('switch', { name: 'Poll' }).click()
    await gone(dialog.getByLabel('Answer 1'))
    await poll.click()
    expect(await dialog.getByLabel('Answer 1').inputValue()).toBe('Tea')
    await dialog.getByRole('switch', { name: 'Poll' }).click()
    await dialog.getByRole('switch', { name: 'First comment' }).press('Space')
    await page.waitForFunction(() => document.activeElement?.id === 'add-fc')
    await page.keyboard.press('Escape')
    await gone(dialog)
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    await see(page.locator('.toast'), 'Restored your unsent post')
    // In no button's way: Save draft can be pressed at once.
    const box = async (l: Locator) => (await l.boundingBox())!
    const note = await box(page.locator('.toast'))
    expect(note.y + note.height).toBeLessThan(
      (await box(dialog.getByRole('button', { name: 'Save draft' }))).y,
    )
    // On a phone there is no room beside the title and Close: it is under them.
    await page.setViewportSize({ width: 390, height: 700 })
    // Once it has slid in.
    await until(async () => {
      const head = await box(dialog.locator('.cm-head'))
      return (await box(page.locator('.toast'))).y >= head.y + head.height
    })
    await page.setViewportSize({ width: 1000, height: 500 })
    await see(addFc)
    expect(await dialog.locator('#cm-fc').count()).toBe(0)
    // Too long for X, then X taken off: nothing is said about X any more.
    await dialog.getByLabel('Post text').fill('a'.repeat(300))
    await see(dialog.getByRole('alert'), 'The X version is')
    await only(null)
    await gone(dialog.getByRole('alert'))
    await page.close()
  })

  test('a new post written in one tab stays there: another tab starts empty and cannot overwrite it', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    try {
      const a = track(await ctx.newPage())
      await login(a, 'full', 'Desk')
      const b = track(await ctx.newPage())
      await b.goto(s.base)
      const open = async (page: Page) => {
        await page.getByRole('button', { name: 'New post', exact: true }).click()
        await see(page.locator('#cm-text'))
      }
      await open(a)
      await a.locator('#cm-text').fill('Long careful announcement written in tab A')
      await open(b)
      expect(await b.locator('#cm-text').inputValue()).toBe('')
      await b.locator('#cm-text').fill('Quick note from tab B')
      // Tab A's composer closed by accident comes back with tab A's words.
      await a.keyboard.press('Escape')
      await gone(a.getByRole('dialog'))
      await open(a)
      expect(await a.locator('#cm-text').inputValue()).toBe(
        'Long careful announcement written in tab A',
      )
    } finally {
      await ctx.close()
    }
  })

  test('a page being read starts a post with its title and link, from a bookmark or an iPhone shortcut', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const site = Bun.serve({
      port: 0,
      fetch: () =>
        new Response('<title>Bánh mì & more: 100%</title><p id=q>Crisp outside. 🥖</p>', {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    })
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    try {
      const page = track(await ctx.newPage())
      await login(page, 'draft', 'Reader')
      await page.goto(s.base + 'settings')
      const bookmark = page.getByRole('link', { name: 'Post with Wingpost' })
      await see(bookmark)
      await shot(page, '14g-settings-any-page')
      const code = (await bookmark.getAttribute('href'))!.replace('javascript:', '')
      await bookmark.click()
      await see(page.locator('.toast'), 'Drag it to your bookmarks bar')

      const from = `${site.url}menu?day=1#today`
      await page.goto(from)
      const press = async () => {
        const [tab] = await Promise.all([ctx.waitForEvent('page'), page.evaluate(code)])
        await see(track(tab).locator('#cm-text'))
        return tab
      }
      const tab = await press()
      const words = tab.locator('#cm-text')
      expect(await words.inputValue()).toBe(`Bánh mì & more: 100%\n\n${from}`)
      // The address is clean again. A reload brings the words back once, not twice.
      expect(tab.url()).toBe(s.base)
      await tab.reload()
      await tab.getByRole('button', { name: 'New post', exact: true }).click()
      expect(await words.inputValue()).toBe(`Bánh mì & more: 100%\n\n${from}`)
      // Another page's words go after the ones already there.
      await tab.goto('about:blank')
      await tab.goto(`${s.base}#new=https://example.com/a%20b?c=100%`)
      await until(async () => (await words.inputValue()).endsWith('a%20b?c=100%'))
      expect(await words.inputValue()).toBe(
        `Bánh mì & more: 100%\n\n${from}\n\nhttps://example.com/a%20b?c=100%`,
      )

      // The words selected on the page, when there are some.
      await page.evaluate(() => getSelection()!.selectAllChildren(document.querySelector('#q')!))
      expect(await (await press()).locator('#cm-text').inputValue()).toBe(
        `Crisp outside. 🥖\n\n${from}`,
      )
    } finally {
      await ctx.close()
      await site.stop(true)
    }

    // On an iPhone: what to put in a shortcut. Signed out, the words wait for the sign-in.
    const phone = await browser.newContext(devices['iPhone 13'])
    try {
      const page = track(await phone.newPage())
      await page.goto(`${s.base}#new=${encodeURIComponent('Kept until I sign in')}`)
      await page.getByRole('button', { name: 'Draft', exact: true }).click()
      await page.locator('#code-in').fill(await s.code('draft', 'Phone'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      await until(
        async () => (await page.locator('#cm-text').inputValue()) === 'Kept until I sign in',
      )
      await page.goto(s.base + 'settings')
      await see(page.locator('.cb-row code', { hasText: `${s.base}#new=` }))
      await shot(page, '14h-phone-settings-any-page')
    } finally {
      await phone.close()
    }
  })

  test('a right-to-left post reads right to left in the preview', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const text = 'שלום עולם!'
    const d = await c.ok('posts.save', { channels: ['bluesky'], text, action: 'draft' })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}?post=${d.id}`)
    await see(page.locator('.cm-prev'), text)
    // The "!" ends the sentence, so it sits at the left, after the first letter.
    const { bang, first } = await page.evaluate((t) => {
      const w = document.createTreeWalker(document.querySelector('.cm-prev')!, NodeFilter.SHOW_TEXT)
      let n: Node | null
      while ((n = w.nextNode())) if (n.textContent === t) break
      const x = (a: number) => {
        const r = document.createRange()
        r.setStart(n!, a)
        r.setEnd(n!, a + 1)
        return r.getBoundingClientRect().x
      }
      return { bang: x(t.length - 1), first: x(0) }
    }, text)
    expect(bang).toBeLessThan(first)
    await page.close()
  })

  test('the composer stays open until a slow save answers, and says when a post is going out or waiting to try again', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Desk')
    // A save that takes 2 s, as on a poor phone line: Escape does not close the composer meanwhile.
    await page.route('**/api/rpc/posts/save', async (r) => {
      await Bun.sleep(2000)
      await r.continue()
    })
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('Slow line draft')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await page.waitForTimeout(300)
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)
    expect(await dialog.isVisible()).toBe(true)
    await see(page.locator('.toast'), 'Draft saved')
    await gone(dialog)
    await page.unroute('**/api/rpc/posts/save')
    // A post still going out says so, not that it went out.
    up.fail['com.atproto.repo.createRecord'] = { status: 503, body: {}, hangMs: 4000, times: 1 }
    const p = await c.ok('posts.save', { channels: ['bluesky'], text: 'On its way', action: 'now' })
    await waitForPost(c, p.id, 'publishing')
    await page.goto(`${s.base}?post=${p.id}`)
    await see(dialog.getByRole('heading', { name: 'Publishing post' }))
    await see(dialog, 'This post is going out now.')
    // Away before its status changes: the open composer would draw again, and its Back step can
    // undo a page load made just then.
    await page.goto(s.base + 'queue')
    // Held to try again later: the composer and the queue say why.
    // Paused before the first try ends, so the retry waits while we look.
    await c.ok('settings.setQueuePaused', { paused: true })
    await waitForPost(c, p.id, 'scheduled')
    const held = await c.ok('posts.get', { id: p.id })
    expect(held.failReason).toBeTruthy()
    await see(page.locator('.qrow', { hasText: 'On its way' }), held.failReason)
    await page.goto(`${s.base}?post=${p.id}`)
    await see(dialog.locator('.nochs'), held.failReason)
    await c.ok('settings.setQueuePaused', { paused: false })
    await waitForPost(c, p.id, 'published')
    await page.close()
  })

  test('words copied from a spreadsheet or Word, which bring a picture of them too, paste as words', async () => {
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
    const ctx = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      permissions: ['clipboard-read', 'clipboard-write'],
    })
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Desk')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const text = page.locator('#cm-text')
    await see(text)
    await page.evaluate(
      async (bytes) => {
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/plain': new Blob(['Q3 sign-ups: 1,204'], { type: 'text/plain' }),
            'image/png': new Blob([new Uint8Array(bytes)], { type: 'image/png' }),
          }),
        ])
      },
      [...PNG],
    )
    await text.focus()
    await page.keyboard.press('ControlOrMeta+V')
    await until(async () => (await text.inputValue()) === 'Q3 sign-ups: 1,204')
    await page.waitForTimeout(500)
    expect(await page.locator('.mname').count()).toBe(0)
    await ctx.close()
  })

  test('a post can be duplicated into a new post, with its thread, first comment and files, keeping words left in a new post', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const photo = await uploadPng(api, 'evergreen.png')
    const first = await api.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Our best tip, again',
      overrides: { bluesky: 'Our best tip, for Bluesky' },
      thread: ['And one more thing'],
      firstComment: 'Read more: example.com',
      media: [{ id: photo.id }],
      action: 'draft',
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 860 } }))
    await login(page, 'full', 'Desk')
    // Words left in a new post are not lost to the copy.
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    await page.locator('#cm-text').fill('My half-written idea')
    await page.keyboard.press('Escape')
    await gone(page.getByRole('dialog'))
    await page.goto(`${s.base}?post=${first.id}`)
    const dialog = page.getByRole('dialog')
    await see(dialog.getByRole('heading', { name: 'Edit draft' }))
    await dialog.getByRole('button', { name: 'Duplicate' }).click()
    await see(dialog.getByRole('heading', { name: 'New post' }))
    await see(page.locator('.toast'), 'A copy of the post, as a new post')
    expect(await page.locator('#cm-text').inputValue()).toBe('Our best tip, again')
    await see(dialog.locator('.mname'), 'evergreen.png')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    const all = await api.ok('posts.list', {})
    const copy = all.find((p: any) => p.text === 'Our best tip, again' && p.id !== first.id)
    expect(copy).toMatchObject({
      status: 'draft',
      channels: ['bluesky', 'x'],
      overrides: { bluesky: 'Our best tip, for Bluesky' },
      thread: ['And one more thing'],
      firstComment: 'Read more: example.com',
      media: [{ id: photo.id }],
    })
    // The first post is as it was.
    expect((await api.ok('posts.get', { id: first.id })).text).toBe('Our best tip, again')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    expect(await page.locator('#cm-text').inputValue()).toBe('My half-written idea')
    await page.keyboard.press('Escape')

    // A copy made after a channel was turned off goes only where a post can go now.
    await api.ok('channels.setEnabled', { id: 'bluesky', enabled: false })
    try {
      await page.goto(`${s.base}?post=${first.id}`)
      await see(dialog.getByRole('heading', { name: 'Edit draft' }))
      // The copy is of the post as shown, with a change not saved yet.
      await page.locator('#cm-text').fill('Our best tip, once more')
      await dialog.getByRole('button', { name: 'Duplicate' }).click()
      await see(dialog.getByRole('heading', { name: 'New post' }))
      expect(await page.locator('#cm-text').inputValue()).toBe('Our best tip, once more')
      await dialog.getByRole('button', { name: 'Save draft' }).click()
      await gone(dialog)
      const copies = (await api.ok('posts.list', {})).filter(
        (p: any) => p.text === 'Our best tip, once more',
      )
      expect(copies.map((p: any) => p.channels)).toContainEqual(['x'])
    } finally {
      await api.ok('channels.setEnabled', { id: 'bluesky', enabled: true })
    }
    await page.close()
  })

  test('saving a post someone else changed after you opened it never writes over their change', async () => {
    const c = await signIn(s, 'full', 'Agent')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const d = await c.ok('posts.save', { channels: ['x'], text: 'Launch notes', action: 'draft' })
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } })
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Desk')
    await page.getByRole('button', { name: /^Queue/ }).click()
    await page.getByRole('button', { name: /^Drafts/ }).click()
    await page.locator('.qrow', { hasText: 'Launch notes' }).click()
    await page.locator('#cm-text').fill('Launch notes, my version')
    // An AI agent saves the same draft while it is open here.
    await c.ok('posts.save', {
      id: d.id,
      channels: ['x'],
      text: 'Launch notes, agent version',
      action: 'draft',
    })
    await page.getByRole('dialog').getByRole('button', { name: 'Save draft' }).click()
    await see(page.getByText('This post changed since you opened it.', { exact: false }))
    expect((await c.ok('posts.get', { id: d.id })).text).toBe('Launch notes, agent version')
    await ctx.close()
  })

  test('a post saved again after its answer was lost on a bad connection is saved once', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const ctx = await browser.newContext({ ...devices['iPhone 13'], deviceScaleFactor: 1 })
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Phone')
    // Each first save reaches the server, then the line drops before its answer comes back.
    let lose = true
    await page.route('**/api/rpc/posts/save', async (r) => {
      if (!lose) return r.continue()
      lose = false
      await r.fetch()
      await r.abort('internetdisconnected')
    })
    const dialog = page.getByRole('dialog')
    const tryAgain = async (button: string, done: string) => {
      await dialog.getByRole('button', { name: button }).click()
      await see(dialog.getByRole('alert'), "Can't reach Wingpost")
      await dialog.getByRole('button', { name: button }).click()
      await see(page.locator('.toast'), done)
    }
    const mine = async (text: string) =>
      (await c.ok<{ text: string; status: string }[]>('posts.list', {})).filter(
        (p) => p.text === text,
      )
    // A new post published again goes out once.
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    await dialog.getByLabel('Post text').fill('Big news, once')
    await tryAgain('Publish now', 'Publishing now')
    await until(async () => {
      const l = await mine('Big news, once')
      return l.length > 0 && l.every((x) => x.status === 'published')
    })
    expect(await mine('Big news, once')).toHaveLength(1)
    // A draft edited and saved again is saved, not refused as changed by someone else.
    const d = await c.ok('posts.save', { channels: ['x'], text: 'Plan A', action: 'draft' })
    lose = true
    await page
      .getByRole('button', { name: /^Queue/ })
      .first()
      .click()
    await page.getByRole('button', { name: /^Drafts/ }).click()
    await page.locator('.qrow', { hasText: 'Plan A' }).click()
    await dialog.getByLabel('Post text').fill('Plan B')
    await tryAgain('Save draft', 'Draft saved')
    expect((await c.ok('posts.get', { id: d.id })).text).toBe('Plan B')
    expect(await mine('Plan B')).toHaveLength(1)
    await ctx.close()
  })

  test('a big video shows how much of it is up, and Cancel stops it', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage())
    await login(page, 'full', 'Wrong video')
    await slowUplink(page)
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.locator('input[type=file][accept^="video"]').setInputFiles({
      name: 'wrong-one.mp4',
      mimeType: 'video/mp4',
      buffer: Buffer.from(mp4(5, undefined, 4_000_000)),
    })
    await see(dialog.getByText(/^[1-9]\d?%$/))
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    // Ready to go on at once: nothing was added, and another file can be.
    await dialog
      .locator('input[type=file][multiple]')
      .setInputFiles({ name: 'right-one.png', mimeType: 'image/png', buffer: PNG })
    await see(dialog.locator('.mname'), 'right-one.png')
    await gone(dialog.getByText('Uploading…'))
    const names = (await c.ok('media.list')).items.map((m: any) => m.name)
    expect(names).toContain('right-one.png')
    expect(names).not.toContain('wrong-one.mp4')
    await page.close()
  })

  test('a post waits for its video to finish uploading before it can be saved, and says so on a phone too', async () => {
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
    for (const viewport of [{ width: 1280, height: 860 }, devices['iPhone 13'].viewport])
      await uploadSlowly(viewport)
  })

  /** A slow connection: 1 MB a second. */
  async function slowUplink(page: Page) {
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: 1_000_000,
    })
  }

  async function uploadSlowly(viewport: { width: number; height: number }) {
    const page = track(await browser.newPage({ viewport }))
    await login(page, 'full', 'Slow uplink')
    // The 2 MB video takes about two seconds to send.
    await slowUplink(page)
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('Our trip')
    await dialog.locator('input[type=file][accept^="video"]').setInputFiles({
      name: 'trip.mp4',
      mimeType: 'video/mp4',
      buffer: Buffer.from(mp4(5, undefined, 2_000_000)),
    })
    await see(dialog.getByText('Uploading…', { exact: true }))
    for (const name of ['Save draft', 'Publish now', 'Schedule', 'Video'])
      expect([name, await dialog.getByRole('button', { name }).isDisabled()]).toEqual([name, true])
    await gone(dialog.getByText('Uploading…'))
    expect(await dialog.getByRole('button', { name: 'Save draft' }).isEnabled()).toBe(true)
    await see(dialog, 'trip.mp4')
    await page.close()
  }

  test('the main text counts only against the channels it goes to, and taking a channel off keeps what was typed', async () => {
    const c = await signIn(s, 'full', 'API')
    if (!(await c.ok<any[]>('channels.list')).some((x) => x.id === 'bluesky'))
      await c.ok('channels.add', { platform: 'bluesky' })
    await c.ok('channels.saveKeys', {
      id: 'bluesky',
      keys: { handle: 'me.bsky.social', appPassword: 'app-pass-1234' },
    })
    await c.ok('channels.test', { id: 'bluesky' })
    await connectMastodon(c)
    await c.ok('settings.finishSetup')
    // Only Bluesky (300 characters) and Mastodon (500) are on.
    const others = (await c.ok<any[]>('channels.list'))
      .filter((x) => x.enabled && !['bluesky', 'mastodon'].includes(x.id))
      .map((x) => x.id as string)
    for (const id of others) await c.ok('channels.setEnabled', { id, enabled: false })
    try {
      const page = track(await browser.newPage({ viewport: { width: 1280, height: 860 } }))
      await login(page, 'full', 'Desk')
      await page.getByRole('button', { name: 'New post', exact: true }).click()
      const dialog = page.getByRole('dialog')
      await dialog.getByLabel('Post text').fill('a'.repeat(400))
      await see(dialog.locator('.ed-bar'), 'Bluesky limit')
      await see(dialog.locator('.ring'), '-100')
      // Bluesky gets its own version: now only Mastodon gets the main text.
      const bsky = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'bluesky')
      await dialog.locator('.ctab', { hasText: bsky.account.name }).click()
      await dialog.getByLabel('Post text').fill('Short for Bluesky')
      await dialog.getByRole('button', { name: 'All channels' }).click()
      await see(dialog.locator('.ed-bar'), 'Mastodon limit')
      await see(dialog.locator('.ring'), /^100$/)
      await see(dialog.locator('p'), /^Goes to Mastodon\. The others have their own version\.$/)
      // Taking off the channel whose version is open goes back to the main text: nothing typed is lost.
      await dialog.locator('.ctab', { hasText: bsky.account.name }).click()
      await dialog.locator(`.chp[aria-label="${bsky.name}"]`).click()
      await dialog.getByLabel('Post text').fill('Only for Mastodon')
      // Put back, it does not take the typing again: All channels stays open.
      await dialog.locator(`.chp[aria-label="${bsky.name}"]`).click()
      await see(dialog.locator('.ctab-on'), 'All channels')
      expect(await dialog.getByLabel('Post text').inputValue()).toBe('Only for Mastodon')
      // With only Bluesky left, its own version is still in reach on its tab.
      const mast = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'mastodon')
      await dialog.locator(`.chp[aria-label="${mast.name}"]`).click()
      await dialog.locator('.ctab', { hasText: bsky.account.name }).click()
      expect(await dialog.getByLabel('Post text').inputValue()).toBe('Short for Bluesky')
      await dialog.locator(`.chp[aria-label="${mast.name}"]`).click()
      await dialog.locator(`.chp[aria-label="${bsky.name}"]`).click()
      await dialog.getByRole('button', { name: 'Save draft' }).click()
      await gone(dialog)
      const saved = (await c.ok<any[]>('posts.list', { status: ['draft'] })).find(
        (p) => p.text === 'Only for Mastodon',
      )
      expect(saved).toMatchObject({ channels: ['mastodon'], overrides: {} })
      await c.ok('posts.remove', { id: saved.id })
      await page.close()
    } finally {
      for (const id of others) await c.ok('channels.setEnabled', { id, enabled: true })
      await c.ok('channels.remove', { id: 'mastodon' })
    }
  })

  test('a post with a link says what it costs on X, and X can get its own version without it', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 860 } }))
    await login(page, 'full', 'Saver')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const cost = dialog.locator('.link-cost')
    const words = dialog.getByLabel('Post text')
    await words.fill('No link here, only 3.5 stars')
    expect(await cost.count()).toBe(0)
    await words.fill('Read it on example.com/menu')
    await see(cost, 'X charges $0.20')
    await shot(page, 'link-cost')
    await cost.getByRole('button', { name: 'Write X without it' }).click()
    // Ready to type in X's own version, which starts as the main text.
    expect(await words.inputValue()).toBe('Read it on example.com/menu')
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.type('Read it on our site')
    await gone(cost)
    await dialog.getByRole('button', { name: 'All channels' }).click()
    expect(await words.inputValue()).toBe('Read it on example.com/menu')
    expect(await cost.count()).toBe(0)
    // A first comment is a post of its own on X.
    await dialog.getByRole('button', { name: 'First comment' }).click()
    await dialog.locator('#cm-fc').fill('https://example.com/menu')
    await see(cost, 'X charges $0.20')
    expect(await cost.getByRole('button').count()).toBe(0)
    // Not said when the post does not go to X.
    await dialog.getByRole('button', { name: 'X', exact: true }).click()
    await gone(cost)
    await page.close()
  })

  test('a post too long for X becomes a thread in one click, cut between sentences', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 860 } }))
    await login(page, 'full', 'Long writer')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const words = dialog.getByLabel('Post text')
    const split = dialog.getByRole('button', { name: 'Split into a thread' })
    const story = 'We opened our bakery ten years ago with one oven. Nobody came the first week! '
    const link = 'https://example.com/story?Page=1&Next=2'
    await words.fill(`${story.repeat(4)}Read on: ${link}. Thanks!\n\nSee you soon.`)
    // Facebook would get the rest as comments: a long text stays whole there.
    await see(dialog.locator('.ring'), /^-/)
    expect(await split.count()).toBe(0)
    await dialog.getByRole('button', { name: 'Facebook', exact: true }).click()
    await split.click()
    expect(await words.inputValue()).toBe(story.repeat(3).trim())
    const second = dialog.getByLabel('Thread post 2')
    expect(await second.inputValue()).toBe(`${story}Read on: ${link}. Thanks!\n\nSee you soon.`)
    expect(await split.count()).toBe(0)
    await shot(page, 'split-thread')
    // The link is in the thread, which X's own version of the post would not change.
    await see(dialog.locator('.link-cost'), 'X charges $0.20')
    expect(await dialog.locator('.link-cost button').count()).toBe(0)
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    const [saved] = await c.ok<any[]>('posts.list', { status: ['draft'], q: 'our bakery' })
    expect(saved.thread).toHaveLength(1)
    await c.ok('posts.remove', { id: saved.id })
    await page.close()
  })

  test('a thread post fits when it fits every channel, and a post on a channel turned off since can be taken off it', async () => {
    const c = await signIn(s, 'full', 'API')
    if (!(await c.ok<any[]>('channels.list')).some((x) => x.id === 'bluesky'))
      await c.ok('channels.add', { platform: 'bluesky' })
    await c.ok('channels.saveKeys', {
      id: 'bluesky',
      keys: { handle: 'me.bsky.social', appPassword: 'app-pass-1234' },
    })
    await c.ok('channels.test', { id: 'bluesky' })
    await connectMastodon(c)
    await c.ok('settings.finishSetup')
    const others = (await c.ok<any[]>('channels.list'))
      .filter((x) => x.enabled && !['bluesky', 'mastodon'].includes(x.id))
      .map((x) => x.id as string)
    for (const id of others) await c.ok('channels.setEnabled', { id, enabled: false })
    try {
      const page = track(await browser.newPage({ viewport: { width: 1280, height: 860 } }))
      await login(page, 'full', 'Desk')
      await page.getByRole('button', { name: 'New post', exact: true }).click()
      const dialog = page.getByRole('dialog')
      // Mastodon counts each link as 23, Bluesky as a.co: with many links Mastodon, with the
      // higher limit, is the one over.
      await dialog.getByLabel('Post text').fill('x'.repeat(150) + ' https://a.co'.repeat(15))
      await see(dialog.getByText('Mastodon limit'))
      await dialog.getByLabel('Post text').fill('Thread start')
      await dialog.getByRole('button', { name: 'Add to thread' }).click()
      // Bluesky shows the link as a.co (295 of 300), Mastodon counts it as 23 (314 of 500): 5 left.
      await dialog.getByLabel('Thread post 2').fill('a'.repeat(290) + ' https://a.co')
      await see(dialog.locator('.tpart .ring'), /^5$/)
      await page.keyboard.press('Escape')
      await gone(dialog)

      // Saved for both, then Bluesky is turned off: its chip stays, so it can be taken off.
      const d = await c.ok('posts.save', {
        channels: ['bluesky', 'mastodon'],
        text: 'Both',
        action: 'draft',
      })
      await c.ok('channels.setEnabled', { id: 'bluesky', enabled: false })
      await page.goto(`${s.base}?post=${d.id}`)
      await see(dialog, '2 of 2 selected')
      expect(await dialog.locator('.chp[aria-pressed=true]').count()).toBe(2)
      const name = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'bluesky').name
      await dialog.locator(`.chp[aria-label="${name}"]`).click()
      await see(dialog, '1 of 2 selected')
      await dialog.getByRole('button', { name: 'Save draft' }).click()
      await gone(dialog)
      expect((await c.ok('posts.get', { id: d.id })).channels).toEqual(['mastodon'])
      await c.ok('posts.remove', { id: d.id })
      await page.close()
    } finally {
      for (const id of [...others, 'bluesky'])
        await c.ok('channels.setEnabled', { id, enabled: true })
      await c.ok('channels.remove', { id: 'mastodon' })
    }
  })

  test('a channel removed elsewhere while the composer is open drops out, and the post still saves', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const b2 = await c.ok('channels.add', { platform: 'bluesky' })
    await c.ok('channels.saveKeys', {
      id: b2.id,
      keys: { handle: 'work.bsky.social', appPassword: 'app-pass-1234' },
    })
    await c.ok('channels.test', { id: b2.id })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Open composer')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const chip = dialog.locator('.chps').getByRole('button', { name: /work\.bsky\.social/ })
    await see(chip)
    expect(await chip.getAttribute('aria-pressed')).toBe('true')
    await dialog.getByLabel('Post text').fill('Saved anyway')
    // Removed in another tab or by an agent; the app hears of it on its next refresh.
    await c.ok('channels.remove', { id: b2.id })
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
    await gone(chip)
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    const saved = (await c.ok<any[]>('posts.list', { status: ['draft'] })).find(
      (x: any) => x.text === 'Saved anyway',
    )
    expect(saved.channels).not.toContain(b2.id)
    expect(saved.channels.length).toBeGreaterThan(0)
    await page.close()
  })

  test('a post for a channel that is not connected says so while you write, on a phone too', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const id = 'bluesky'
    if (!(await c.ok<any[]>('channels.list')).some((x) => x.id === id))
      await c.ok('channels.add', { platform: id })
    const setPassword = (appPassword: string) =>
      c.ok('channels.saveKeys', { id, keys: { handle: 'me.bsky.social', appPassword } })
    await setPassword('wrong')
    expect((await c.ok('channels.test', { id })).ok).toBe(false)
    const name = (await c.ok<any[]>('channels.list')).find((x) => x.id === id).name
    const p = await c.ok('posts.save', { channels: [id], text: 'Soon', action: 'draft' })
    try {
      for (const scope of ['write', 'full'] as const) {
        const page = track(await browser.newPage({ viewport: { width: 390, height: 844 } }))
        await login(page, scope, 'Phone')
        await page.goto(`${s.base}?post=${p.id}`)
        const dialog = page.getByRole('dialog')
        await see(dialog, `${name} is not connected. Connect it before this post goes out.`)
        const fix = dialog.getByRole('button', { name: `Set up ${name}` })
        // Only a Full session can set a channel up.
        expect(await fix.count()).toBe(scope === 'full' ? 1 : 0)
        if (scope === 'full') {
          await fix.click()
          await see(page.locator('.cd-title'), name)
          await setPassword('app-pass-1234')
          expect((await c.ok('channels.test', { id })).ok).toBe(true)
          await page.goto(`${s.base}?post=${p.id}`)
          await see(dialog, '1 of ')
          expect(await dialog.getByText('is not connected').count()).toBe(0)
        }
        await page.close()
      }
    } finally {
      await setPassword('app-pass-1234')
      await c.ok('channels.test', { id })
      await c.ok('posts.remove', { id: p.id })
    }
  })

  test('with no channel that can post yet, the composer says what to connect', async () => {
    const own = await startServer()
    const api = await signIn(own, 'full', 'API')
    await api.ok('settings.finishSetup')
    await api.ok('channels.add', { platform: 'bluesky' })
    const page = track(await browser.newPage())
    await page.goto(own.base)
    await page.locator('#code-in').fill(await own.code('full', 'New here'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await see(dialog, 'Bluesky is not connected.')
    await dialog.getByRole('button', { name: 'Set up Bluesky' }).click()
    await see(page.locator('.cd-title'), 'Bluesky')
    await page.close()
    await own.stop()
  })

  test('a post deleted elsewhere says so when opened, and leaves the list', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const p = await c.ok('posts.save', { channels: [], text: 'Deleted elsewhere', action: 'draft' })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Late tab')
    await page.goto(s.base + 'queue')
    await page.getByRole('button', { name: 'Drafts' }).click()
    const row = page.locator('.qrow', { hasText: 'Deleted elsewhere' })
    await see(row)
    await c.ok('posts.remove', { id: p.id })
    await row.click()
    await see(page.locator('.toast'), 'This post was deleted.')
    await gone(row)
    expect(await page.getByRole('dialog').count()).toBe(0)
    await page.close()
  })

  test('an open post stays open when a check in the background fails', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const p = await c.ok('posts.save', { channels: [], text: 'Kept open', action: 'draft' })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await page.clock.install()
    await login(page, 'full', 'Flaky wifi')
    await page.goto(`${s.base}?post=${p.id}`)
    const dialog = page.getByRole('dialog')
    await page.locator('#cm-text').fill('Kept open, edited')
    let fails = 0
    await page.route('**/api/rpc/posts/get', (r) => {
      fails++
      return r.fulfill({ status: 502, body: 'Bad Gateway' })
    })
    await page.clock.fastForward(30_000)
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
    // The check and its two tries again all fail.
    await until(async () => {
      await page.clock.fastForward(5_000)
      return fails >= 3
    })
    await page.waitForTimeout(500)
    await see(dialog)
    expect(await page.locator('#cm-text').inputValue()).toBe('Kept open, edited')
    await page.close()
  })

  test('alt text typed in Media goes with the file into a new post', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await uploadPng(c, 'square.png', '')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Alt writer')
    // A new post left unsent: the file picked next joins it.
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    await page.locator('#cm-text').fill('Half an idea')
    await page.keyboard.press('Escape')
    await gone(page.getByRole('dialog'))
    await page.goto(s.base + 'media')
    await page.locator('.mtile', { hasText: 'square.png' }).click()
    await page.locator('.med-alt').fill('A red square')
    await page.getByRole('button', { name: 'Use in new post' }).click()
    const dialog = page.getByRole('dialog')
    expect(await dialog.getByLabel('Alt text for square.png').inputValue()).toBe('A red square')
    expect(await page.locator('#cm-text').inputValue()).toBe('Half an idea')
    await page.close()
  })

  test('a group none of whose channels can post is never shown as chosen in the composer', async () => {
    const fresh = await startServer({ upstream: up.url })
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    try {
      const c = await signIn(fresh, 'full', 'API')
      await c.ok('settings.finishSetup')
      await connectAll(c)
      await c.ok('groups.save', { name: 'Clients', channels: ['x', 'facebook'] })
      await c.ok('groups.save', { name: 'Bluesky only', channels: ['bluesky'] })
      await c.ok('channels.setEnabled', { id: 'bluesky', enabled: false })
      const page = track(await ctx.newPage())
      await page.goto(fresh.base)
      await page.locator('#code-in').fill(await fresh.code('full', 'Laptop'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      // A new post started while the calendar shows that group starts with none of its channels.
      await page.locator('.showfor select').selectOption({ label: 'Bluesky only' })
      await page.getByRole('button', { name: 'New post' }).first().click()
      const groups = page.getByRole('group', { name: 'Groups' })
      await see(groups)
      const off = groups.getByRole('button', { name: 'Bluesky only' })
      expect(await off.isDisabled()).toBe(true)
      expect(await off.getAttribute('aria-pressed')).toBe('false')
      expect(
        await groups.getByRole('button', { name: 'Clients' }).getAttribute('aria-pressed'),
      ).toBe('false')
    } finally {
      await ctx.close()
      await fresh.stop()
    }
  })

  test('a group is made in Settings, picked in the composer, and filters the queue', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    // A channel still to be set up can be in a group, but a post never goes to it.
    await api.ok('channels.add', { platform: 'mastodon' })
    await api.ok('posts.save', {
      channels: ['facebook'],
      text: 'Only on Facebook',
      action: 'draft',
    })
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Owner')
    await page.goto(s.base + 'settings/channels')
    await page.getByRole('button', { name: 'New group' }).click()
    const form = page.locator('.grp-edit')
    await form.getByLabel('Name').fill('Clients')
    await form.getByLabel('X', { exact: true }).check()
    await form.getByLabel('Bluesky', { exact: true }).check()
    await form.getByLabel('Mastodon', { exact: true }).check()
    await form.getByRole('button', { name: 'Done' }).click()
    await see(page.locator('.grp-card .drow'), 'Clients')
    await gone(form)
    // Edit opens the same editor; Delete group asks nothing and keeps the posts.
    await page.getByRole('button', { name: 'Edit' }).click()
    expect(await form.getByLabel('Bluesky', { exact: true }).isChecked()).toBe(true)
    await shot(page, '06a-settings-groups')
    await page.getByRole('button', { name: 'Edit' }).click()
    await gone(form)
    // Saving here sends only what was changed here: a change made on another device while the
    // editor was open stays.
    const id = (await api.ok('state')).groups[0].id
    const elsewhere = async (change: object, shows: Locator) => {
      await page.getByRole('button', { name: 'Edit' }).click()
      await api.ok('groups.save', { id, ...change })
      await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
      await shows.waitFor({ timeout: T })
    }
    const group = async () => (await api.ok('state')).groups[0]
    await elsewhere(
      { channels: ['x', 'bluesky', 'mastodon', 'facebook'] },
      page.locator('.grp-tiles [title="Facebook"]'),
    )
    await form.getByLabel('Name').fill('Customers')
    await form.getByRole('button', { name: 'Done' }).click()
    await gone(form)
    expect(await group()).toMatchObject({
      name: 'Customers',
      channels: ['x', 'facebook', 'bluesky', 'mastodon'],
    })
    await elsewhere(
      { name: 'Clients' },
      page.locator('.grp-card .drow strong', { hasText: /^Clients$/ }),
    )
    await form.getByLabel('Facebook', { exact: true }).uncheck()
    await form.getByRole('button', { name: 'Done' }).click()
    await gone(form)
    expect(await group()).toMatchObject({ name: 'Clients', channels: ['x', 'bluesky', 'mastodon'] })

    // One click picks the group's channels.
    await page.getByRole('button', { name: 'New post' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.locator('.chps').getByRole('button', { name: 'Facebook' }).waitFor({ timeout: T })
    await dialog.getByRole('button', { name: 'Clients' }).click()
    const pressed = async (name: string) =>
      await dialog
        .locator('.chps')
        .getByRole('button', { name, exact: true })
        .getAttribute('aria-pressed')
    expect([
      await pressed('X'),
      await pressed('Bluesky'),
      await pressed('Facebook'),
      await pressed('Mastodon'),
    ]).toEqual(['true', 'true', 'false', 'false'])
    expect(await dialog.getByRole('button', { name: 'Clients' }).getAttribute('aria-pressed')).toBe(
      'true',
    )
    await dialog.getByLabel('Post text').fill('For the clients')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)

    // The queue shows only the group's posts, and remembers the pick.
    await page.goto(s.base + 'queue?filter=draft')
    await see(page.locator('.qrow'), 'Only on Facebook')
    // It lists every channel, each group, then each channel.
    expect(await page.getByLabel('Show posts for').locator('option').allInnerTexts()).toEqual([
      'All channels',
      'Clients',
      'X',
      'Facebook',
      'Bluesky',
      'Mastodon',
    ])
    await page.getByLabel('Show posts for').selectOption({ label: 'Facebook' })
    await see(page.locator('.qrow'), 'Only on Facebook')
    await gone(page.locator('.qrow', { hasText: 'For the clients' }))
    await page.getByLabel('Show posts for').selectOption({ label: 'Clients' })
    await see(page.locator('.qrow'), 'For the clients')
    await gone(page.locator('.qrow', { hasText: 'Only on Facebook' }))
    await page.reload()
    await see(page.locator('.qrow'), 'For the clients')
    await gone(page.locator('.qrow', { hasText: 'Only on Facebook' }))
    // A new post starts with the group's channels.
    await page.getByRole('button', { name: 'New post' }).click()
    await dialog.locator('.chps').getByRole('button', { name: 'Facebook' }).waitFor({ timeout: T })
    expect([await pressed('X'), await pressed('Bluesky'), await pressed('Facebook')]).toEqual([
      'true',
      'true',
      'false',
    ])
    await shot(page, '06b-composer-group')
    await dialog.getByRole('button', { name: 'Close' }).click()
    await gone(dialog)
    // Elsewhere, with no "Show posts for" in sight, a new post starts with every channel.
    await page.goto(s.base + 'inbox')
    await page.getByRole('button', { name: 'New post' }).first().click()
    await dialog.locator('.chps').getByRole('button', { name: 'Facebook' }).waitFor({ timeout: T })
    expect([await pressed('X'), await pressed('Bluesky'), await pressed('Facebook')]).toEqual([
      'true',
      'true',
      'true',
    ])
    await dialog.getByRole('button', { name: 'Close' }).click()
    await gone(dialog)
    // Deleting the group shows every channel again.
    await page.goto(s.base + 'settings/channels')
    await page.getByRole('button', { name: 'Edit' }).click()
    await page.getByRole('button', { name: 'Delete group' }).click()
    await page.getByRole('button', { name: 'Click again to delete' }).click({ delay: 500 })
    await see(page.locator('.toast, [role=status]'), 'Group deleted')
    await see(page.locator('.grp-card'), 'No groups yet.')
    await page.goto(s.base + 'queue?filter=draft')
    await see(page.locator('.qrow'), 'Only on Facebook')
    // An account shown, then removed, is forgotten: a new one added later (which may get the
    // same id back) does not quietly hide every other post.
    const extra = await api.ok('channels.add', { platform: 'bluesky' })
    await page.reload()
    await page.getByLabel('Show posts for').selectOption(`ch:${extra.id}`)
    await gone(page.locator('.qrow', { hasText: 'Only on Facebook' }))
    await api.ok('channels.remove', { id: extra.id })
    await page.reload()
    await see(page.locator('.qrow'), 'Only on Facebook')
    expect((await api.ok('channels.add', { platform: 'bluesky' })).id).toBe(extra.id)
    await page.reload()
    await see(page.locator('.qrow'), 'Only on Facebook')
    expect(await page.getByLabel('Show posts for').inputValue()).toBe('all')
    await api.ok('channels.remove', { id: extra.id })
    await page.close()
  })

  test('no errors in the browser console', () => {
    expect(errors).toEqual([])
  })
})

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
    expect(await page.locator('#cm-text').inputValue()).toBe('Pi day, for X followers')
    expect(await picked(dialog)).toEqual(['X'])
    expect([
      await dialog.getByLabel('Date').inputValue(),
      await dialog.getByLabel('Time').inputValue(),
    ]).toEqual([day, '15:45'])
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
        await see(page.locator('.toast'), 'The post is back')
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

  test('a post that may be out on one channel says which, and what stays as it is', async () => {
    up10.fail['repo.createRecord'] = { status: 502, body: {}, done: true }
    up10.fail['repo.getRecord'] = { status: 503, body: {}, times: 1000 }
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
      await dialog.getByRole('button', { name: 'Schedule', exact: true }).click()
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
      await see(dialog.getByRole('alert'), 'This post changed since you opened it')
      expect((await api.ok('posts.get', { id: p.id })).text).toBe('Shared plan, agent rewrite')
    } finally {
      await page.close()
    }
  })
})

describe('the composer with groups, threads and a keyboard', () => {
  const up2 = startUpstream()
  let s2: Server
  let browser2: Browser
  let api: Awaited<ReturnType<typeof signIn>>
  beforeAll(async () => {
    s2 = await startServer({ upstream: up2.url })
    browser2 = await chromium.launch()
    api = await signIn(s2, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
  })
  afterAll(async () => {
    await browser2?.close()
    await s2.stop()
    void up2.stop()
  })
  async function open(path = '') {
    const page = await browser2.newPage({ viewport: { width: 1280, height: 900 } })
    await page.goto(s2.base + path)
    await page.locator('#code-in').fill(await s2.code('full', 'Laptop'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await gone(page.locator('#code-in'))
    if (!path) await page.getByRole('button', { name: 'New post', exact: true }).click()
    await see(page.locator('#cm-text'))
    return { page, dialog: page.getByRole('dialog') }
  }
  /** Picks exactly these channels with the chips. */
  async function only(dialog: Locator, names: string[]) {
    for (const b of await dialog.locator('.chp').all())
      if (
        ((await b.getAttribute('aria-pressed')) === 'true') !==
        names.includes((await b.getAttribute('aria-label'))!)
      )
        await b.click()
  }
  const focused = (page: Page) =>
    page.evaluate(() => (document.activeElement === document.body ? 'body' : 'elsewhere'))
  const xName = async () =>
    (await api.ok<any[]>('channels.list')).find((c) => c.id === 'x').account.name

  test('a channel put back after picking a group does not take the typing meant for all', async () => {
    await api.ok('groups.save', { name: 'Not X', channels: ['bluesky', 'facebook'] })
    const x = await xName()
    const { page, dialog } = await open()
    await only(dialog, ['X', 'Bluesky', 'Facebook'])
    await page.locator('#cm-text').fill('Hello everyone')
    await dialog.locator('.ctab', { hasText: x }).click()
    await dialog
      .getByRole('group', { name: 'Groups' })
      .getByRole('button', { name: 'Not X' })
      .click()
    await dialog.getByRole('button', { name: 'X', exact: true }).click()
    await page.locator('#cm-text').fill('Hello everyone, and welcome')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    const post = (await api.ok<any[]>('posts.list', {})).find((p) =>
      p.text.startsWith('Hello everyone'),
    )
    expect(post.text).toBe('Hello everyone, and welcome')
    expect(post.overrides).toEqual({})
    await page.close()
  })

  test('a saved post closed by accident comes back with the channels it had when closed', async () => {
    const at = new Date(Date.now() + 3 * 86400_000)
    at.setSeconds(0, 0)
    const p = await api.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Spring sale',
      action: 'schedule',
      scheduledAt: at,
    })
    const { page, dialog } = await open(`?post=${p.id}`)
    await only(dialog, ['Bluesky'])
    await page.locator('#cm-text').fill('Spring sale, Bluesky only')
    await page.keyboard.press('Escape')
    await gone(dialog)
    await page.goto(`${s2.base}?post=${p.id}`)
    await see(page.locator('.toast'), 'Restored your unsaved changes')
    expect(
      await dialog.getByRole('button', { name: 'X', exact: true }).getAttribute('aria-pressed'),
    ).toBe('false')
    await dialog.getByRole('button', { name: 'Schedule' }).click()
    await gone(dialog)
    expect((await api.ok('posts.get', { id: p.id })).channels).toEqual(['bluesky'])
    // Opened again with nothing changed, nothing is said to be restored.
    await page.goto(`${s2.base}?post=${p.id}`)
    await see(page.locator('#cm-text'))
    await page.waitForTimeout(500)
    expect(await page.locator('.toast').count()).toBe(0)
    await page.close()
  })

  test('with a keyboard, removing a thread post or using the main text keeps focus in the composer', async () => {
    const x = await xName()
    const { page, dialog } = await open()
    await only(dialog, ['X', 'Bluesky'])
    await page.locator('#cm-text').fill('Keyboard thread')
    await dialog.getByRole('button', { name: 'Add to thread' }).click()
    await dialog.getByLabel('Thread post 2').fill('Second')
    await dialog.getByRole('button', { name: 'Remove post 2' }).press('Enter')
    await gone(dialog.getByLabel('Thread post 2'))
    expect(await focused(page)).toBe('elsewhere')
    await dialog.locator('.ctab', { hasText: x }).click()
    await page.locator('#cm-text').fill('X words')
    await dialog.getByRole('button', { name: 'Use main text' }).press('Enter')
    await gone(dialog.getByRole('button', { name: 'Use main text' }))
    expect(await focused(page)).toBe('elsewhere')
    await page.close()
  })

  test('a draft with no time keeps none when only its words are changed', async () => {
    const d = await api.ok('posts.save', { channels: ['x'], text: 'Agent idea', action: 'draft' })
    expect(d.scheduledAt).toBeNull()
    const { page, dialog } = await open(`?post=${d.id}`)
    await page.locator('#cm-text').fill('Agent idea, fixed')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    const after = await api.ok('posts.get', { id: d.id })
    expect(after.text).toBe('Agent idea, fixed')
    expect(after.scheduledAt).toBeNull()
    await page.close()
  })
})

// The composer: what it shows, against what the server takes and sends.
describe('composer against the server', () => {
  let s: Server, up: ReturnType<typeof startUpstream>, browser: Browser, c: Client

  async function login(page: Page, scope: Scope, name: string) {
    await page.goto(s.base)
    await page.getByRole('button', { name: SCOPE_LABEL[scope], exact: true }).click()
    await page.locator('#code-in').fill(await s.code(scope, name))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await gone(page.locator('#code-in'))
  }

  /** Picks exactly these channels with the chips. */
  async function only(dialog: Locator, names: string[]) {
    for (const b of await dialog.locator('.chp').all())
      if (
        ((await b.getAttribute('aria-pressed')) === 'true') !==
        names.includes((await b.getAttribute('aria-label'))!)
      )
        await b.click()
  }
  const xName = async () =>
    (await c.ok<any[]>('channels.list')).find((ch) => ch.id === 'x').account.name

  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    browser = await chromium.launch()
    c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
  })
  afterAll(async () => {
    await browser?.close()
    await s.stop()
    void up.stop()
  })

  describe('the composer', () => {
    test('a channel turned off elsewhere while a new post is open can be left out, and the post still schedules', async () => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await login(page, 'full', 'Turned off meanwhile')
        await page.getByRole('button', { name: 'New post', exact: true }).click()
        const dialog = page.getByRole('dialog')
        await dialog.getByLabel('Post text').fill('Goes where it can')
        await see(dialog, '3 of 3 selected')
        // Turned off on another device; the app hears of it on its next look.
        await c.ok('channels.setEnabled', { id: 'x', enabled: false })
        const fresh = page.waitForResponse('**/api/rpc/state')
        await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
        await fresh
        await page.waitForTimeout(800)
        // Either X still shows, so it can be taken off, or it is left out of the post.
        const name = (await c.ok<any[]>('channels.list')).find((ch) => ch.id === 'x').name
        const chip = dialog.locator(`.chp[aria-label="${name}"]`)
        if (await chip.count()) await chip.click()
        await dialog.getByRole('button', { name: 'Schedule' }).click()
        await gone(dialog)
        const saved = (await c.ok<any[]>('posts.list', { status: ['scheduled'] })).find(
          (p) => p.text === 'Goes where it can',
        )
        expect(saved.channels).not.toContain('x')
        await c.ok('posts.remove', { id: saved.id })
      } finally {
        await c.ok('channels.setEnabled', { id: 'x', enabled: true })
        await page.close()
      }
    })

    test('a post already out on X does not count new words against X, which never gets them', async () => {
      up.fail['com.atproto.repo.createRecord'] = {
        status: 400,
        body: { error: 'InvalidRequest', message: 'Refused (see https://docs.bsky.app/why).' },
        times: 4,
      }
      const p = await c.ok('posts.save', {
        channels: ['x', 'bluesky'],
        text: 'Out on X only',
        action: 'now',
      })
      await waitForPost(c, p.id, 'failed')
      delete up.fail['com.atproto.repo.createRecord']
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await login(page, 'full', 'Partly out')
        await page.goto(`${s.base}?post=${p.id}`)
        const dialog = page.getByRole('dialog')
        await see(dialog, 'This post failed to publish')
        // A link in what the platform said can be opened.
        const why = dialog.locator('.fail-box').getByRole('link')
        expect(await why.getAttribute('href')).toBe('https://docs.bsky.app/why')
        // 290 characters: too long for X (280), but X has its post already; Bluesky takes 300.
        await page.locator('#cm-text').fill('a'.repeat(290))
        await page.waitForTimeout(1000)
        // The server finds nothing wrong.
        expect(await dialog.locator('.err').count()).toBe(0)
        const left = await dialog.locator('.ed-bar .ring > span').textContent()
        expect(Number(left)).toBeGreaterThanOrEqual(0)
        await dialog.getByRole('button', { name: 'Publish now' }).click()
        await gone(dialog)
        await waitForPost(c, p.id, 'published')
      } finally {
        await page.close()
      }
    })

    test('the first words of a new post show no error, not even for a moment', async () => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await login(page, 'full', 'First words')
        await page.getByRole('button', { name: 'New post', exact: true }).click()
        await only(page.getByRole('dialog'), ['X', 'Bluesky'])
        await page.waitForTimeout(600) // the empty post would have been checked by now
        await page.evaluate(() => {
          const said: string[] = ((window as any).said = [])
          new MutationObserver(() => {
            for (const e of document.querySelectorAll('.err')) said.push(e.textContent)
          }).observe(document.body, { childList: true, subtree: true, characterData: true })
        })
        await page.locator('#cm-text').pressSequentially('Hi', { delay: 100 })
        await page.waitForTimeout(1000)
        expect(await page.evaluate(() => (window as any).said)).toEqual([])
      } finally {
        await page.close()
      }
    })

    test('a channel picked again brings back the main text, not the tab of a channel left picked', async () => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await login(page, 'full', 'Tabs')
        await page.getByRole('button', { name: 'New post', exact: true }).click()
        const dialog = page.getByRole('dialog')
        await only(dialog, ['X', 'Bluesky'])
        await dialog.locator('.ctab', { hasText: await xName() }).click()
        // Bluesky taken off: only X is left, so the tabs go and typing is for all.
        await dialog.getByRole('button', { name: 'Bluesky', exact: true }).click()
        await gone(dialog.locator('.ctabs'))
        await page.locator('#cm-text').fill('Hello')
        // Put back: what is typed next is still the main text, for both.
        await dialog.getByRole('button', { name: 'Bluesky', exact: true }).click()
        await see(dialog.locator('.ctabs'))
        await page.locator('#cm-text').fill('Hello, both of you')
        await dialog.getByRole('button', { name: 'Save draft' }).click()
        await gone(dialog)
        const post = (await c.ok<any[]>('posts.list', {})).find((p) => p.text.startsWith('Hello'))
        expect({ text: post.text, overrides: post.overrides }).toEqual({
          text: 'Hello, both of you',
          overrides: {},
        })
        await c.ok('posts.remove', { id: post.id })
      } finally {
        await page.close()
      }
    })

    test('with a keyboard, removing a thread post keeps focus in the text, not on the alt text of a photo added before', async () => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await login(page, 'full', 'Keyboard')
        await page.getByRole('button', { name: 'New post', exact: true }).click()
        const dialog = page.getByRole('dialog')
        await only(dialog, ['X', 'Bluesky'])
        await page.locator('#cm-text').fill('A photo and a thread')
        await dialog.locator('input[type=file][accept^="image"]').setInputFiles({
          name: 'photo.png',
          mimeType: 'image/png',
          buffer: PNG,
        })
        await see(dialog.getByLabel('Alt text for photo.png'))
        await dialog.getByLabel('Alt text for photo.png').fill('A tiny square')
        await page.locator('#cm-text').focus()
        await dialog.getByRole('button', { name: 'Add to thread' }).click()
        await dialog.getByLabel('Thread post 2').fill('Second')
        await dialog.getByRole('button', { name: 'Remove post 2' }).press('Enter')
        await gone(dialog.getByLabel('Thread post 2'))
        const at = await page.evaluate(() => document.activeElement?.id ?? '')
        expect(at).not.toStartWith('alt-')
      } finally {
        await page.close()
      }
    })

    test('a file deleted from the library while a post is open is named as a problem before saving', async () => {
      const file = await uploadPng(c, 'gone-soon.png', 'Soon gone')
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await login(page, 'full', 'Deleted file')
        await page.getByRole('button', { name: 'New post', exact: true }).click()
        const dialog = page.getByRole('dialog')
        await only(dialog, ['Bluesky'])
        await page.locator('#cm-text').fill('With a photo')
        await dialog.getByRole('button', { name: 'Library' }).click()
        await dialog.getByRole('button', { name: 'gone-soon.png' }).click()
        await see(dialog.getByLabel('Alt text for gone-soon.png'))
        // Deleted on another device, or by an agent.
        await c.ok('media.remove', { id: file.id })
        await page.locator('#cm-text').fill('With a photo, deleted meanwhile')
        await see(dialog.locator('.err'), 'not in the media library')
      } finally {
        await page.close()
      }
    })
  })
})

describe('previews as each platform links, and an unchanged save', () => {
  let s: Server, up: ReturnType<typeof startUpstream>, browser: Browser, c: Client
  const T = 10_000
  const see = (l: Locator, text?: string | RegExp) =>
    (text ? l.filter({ hasText: text }) : l).first().waitFor({ timeout: T })

  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await connectLinkedIn(c)
    await c.ok('settings.finishSetup')
    browser = await chromium.launch()
  })
  afterAll(async () => {
    await browser?.close()
    await s.stop()
    void up.stop()
  })

  async function signedIn(name: string) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1200 } })
    await page.goto(s.base)
    await page.locator('#code-in').fill(await s.code('full', name))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await page.locator('#code-in').waitFor({ state: 'hidden', timeout: T })
    return page
  }
  /** The post opened in the composer of `page`. */
  async function openPost(page: Page, id: string) {
    await page.goto(`${s.base}?post=${id}`)
    const dialog = page.getByRole('dialog')
    await see(dialog.locator('#cm-text'))
    return dialog
  }
  /** The words the preview of `channel` shows as links, tags or names. */
  async function shownLinked(page: Page, id: string, channel: string) {
    const dialog = await openPost(page, id)
    await dialog.getByRole('button', { name: `Preview on ${channel}` }).click()
    const pv = dialog.locator('.pv')
    await see(pv, 'We')
    return pv.locator('.pv-link').allInnerTexts()
  }

  describe('composer versions and previews', () => {
    let page: Page
    beforeAll(async () => {
      page = await signedIn('Desk')
    })

    test.each([
      [
        'a Bluesky name or hashtag with a hyphen shows linked whole',
        'We thank @jay-graber.bsky.social for #open-source work',
        ['@jay-graber.bsky.social', '#open-source'],
      ],
      [
        // Text copied from a chat or a document may hold spaces that do not show (U+200B).
        'a stock ($AAPL) shows linked, and a link or hashtag ends at a space that does not show',
        'We hold $AAPL for $5: https://a.example/b\u200b and #news\u200b',
        ['$AAPL', 'a.example/b', '#news'],
      ],
    ])('%s in the Bluesky preview, as the post gets it', async (_, text, linked) => {
      up.clear()
      const p = await c.ok('posts.save', { channels: ['bluesky'], text, action: 'now' })
      await waitForPost(c, p.id, 'published')
      const { record } = up.find((x) => x.path.endsWith('createRecord'))[0].body
      const bytes = new TextEncoder().encode(record.text)
      const sent = record.facets.map((f: any) =>
        new TextDecoder().decode(bytes.slice(f.index.byteStart, f.index.byteEnd)),
      )
      expect(sent).toEqual(linked)
      const draft = await c.ok('posts.save', { channels: ['bluesky'], text, action: 'draft' })
      expect(await shownLinked(page, draft.id, 'Bluesky')).toEqual(sent)
      await page.keyboard.press('Escape')
    })

    test('a LinkedIn hashtag of only numbers shows as a hashtag in the preview, as LinkedIn gets it', async () => {
      const text = 'We turn #2026 into #launch'
      up.clear()
      const p = await c.ok('posts.save', { channels: ['linkedin'], text, action: 'now' })
      await waitForPost(c, p.id, 'published')
      const [post] = up
        .find((x) => x.host === 'api.linkedin.com' && x.path === '/rest/posts')
        .map((x) => x.body)
      expect(post.commentary).toBe('We turn {hashtag|\\#|2026} into {hashtag|\\#|launch}')
      const draft = await c.ok('posts.save', { channels: ['linkedin'], text, action: 'draft' })
      expect(await shownLinked(page, draft.id, 'LinkedIn')).toEqual(['#2026', '#launch'])
      await page.keyboard.press('Escape')
    })

    test('on X, a hashtag in brackets shows linked in the preview, as X links it', async () => {
      const draft = await c.ok('posts.save', {
        channels: ['x'],
        text: 'We shipped it (#launch) today',
        action: 'draft',
      })
      expect(await shownLinked(page, draft.id, 'X')).toEqual(['#launch'])
      await page.keyboard.press('Escape')
    })

    test('a post saved unchanged in one tab does not stop another tab from saving its change', async () => {
      const p = await c.ok('posts.save', {
        channels: ['x', 'bluesky'],
        text: 'Shared words',
        overrides: { x: 'Words for X' },
        action: 'draft',
      })
      const a = await signedIn('Tab A')
      const b = await signedIn('Tab B')
      const da = await openPost(a, p.id)
      const db = await openPost(b, p.id)
      // Tab B opens the post and saves it as it is.
      await db.getByRole('button', { name: 'Save draft' }).click()
      await db.waitFor({ state: 'hidden', timeout: T })
      // Tab A changes the main text and saves.
      await da.locator('#cm-text').fill('Shared words, edited')
      await da.getByRole('button', { name: 'Save draft' }).click()
      // Saved: the composer closes, with no "changed since you opened it".
      await da.waitFor({ state: 'hidden', timeout: T })
      expect((await c.ok('posts.get', { id: p.id })).text).toBe('Shared words, edited')
      await a.close()
      await b.close()
    })
  })
})

describe('options few posts need', () => {
  test('wait behind More options, and stay in sight on a device that asked once', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await connectMastodon(c)
    await connectLinkedIn(c)
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Options')
    const open = async () => {
      await page.getByRole('button', { name: 'New post', exact: true }).click()
      const dialog = page.getByRole('dialog')
      return {
        dialog,
        usual: dialog.getByRole('button', { name: 'First comment' }),
        rare: dialog.getByRole('button', { name: 'Content warning' }),
        more: dialog.getByRole('button', { name: 'More options' }),
      }
    }
    const a = await open()
    await see(a.usual)
    expect(await a.rare.count()).toBe(0)
    await a.more.focus()
    await page.keyboard.press('Enter')
    await see(a.rare)
    expect(await a.more.count()).toBe(0)
    // The keyboard goes on with the first of them.
    expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).toBe(
      'Who can reply',
    )
    await page.keyboard.press('Escape')
    await gone(a.dialog)
    const b = await open()
    await see(b.rare)
    expect(await b.more.count()).toBe(0)
    await b.dialog.getByRole('button', { name: 'Close' }).click()
    await page.evaluate(() => localStorage.removeItem('composer:more'))
    const d = await open()
    await see(d.more)
    // One left over needs no button in front of it.
    for (const name of ['Mastodon', 'X', 'Bluesky', 'Facebook'])
      await d.dialog.getByRole('button', { name, exact: true }).click()
    await see(d.dialog.getByRole('button', { name: 'Labels', exact: true }))
    expect(await d.more.count()).toBe(0)
    await page.close()
    expect(errors).toEqual([])
  })
})
