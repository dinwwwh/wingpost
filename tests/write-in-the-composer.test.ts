// Writing a post in the browser: the composer, its channels, files, threads and preview.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { type Browser, devices, type Locator, type Page } from 'playwright'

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
  type Client,
  connectAll,
  connectLinkedIn,
  connectMastodon,
  connectTelegram,
  mcpClient,
  mp4,
  PNG,
  type Server,
  signIn,
  signInOn,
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
    await page.getByRole('link', { name: /^Queue/ }).click()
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

  test('Publish now pressed too soon can be undone for a few seconds, and the post opens again', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Too soon')
    const dialog = page.getByRole('dialog')
    const words = dialog.getByLabel('Post text')
    const undo = page.locator('.toast').getByRole('button', { name: 'Undo' })
    const sent = (text: string) => up.find((x) => JSON.stringify(x.body ?? '').includes(text))
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    await words.fill('Not ready ye')
    await dialog.getByRole('button', { name: 'Publish now' }).click()
    // Where it goes, as the channels may be out of sight.
    await see(page.locator('.toast'), 'Publishing now on X, Facebook, and Bluesky')
    await shot(page, '06h-undo-publish-now')
    await undo.click()
    await see(page.locator('.toast'), 'Not published. It is a draft')
    // It is there to go on with.
    await see(dialog)
    expect(await words.inputValue()).toBe('Not ready ye')

    // One that was planned is planned again, for its time.
    const at = new Date(Date.now() + 2 * 86_400_000)
    const planned = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'For the day after tomorrow',
      action: 'schedule',
      scheduledAt: at,
    })
    await page.goto(`${s.base}?post=${planned.id}`)
    await see(dialog)
    await dialog.getByRole('button', { name: 'Publish now' }).click()
    await undo.click()
    await see(page.locator('.toast'), 'Not published. It is back at its time')
    const now = await c.ok('posts.get', { id: planned.id })
    expect([now.status, now.scheduledAt]).toEqual(['scheduled', at])

    // Left alone, it goes out.
    await page.goto(`${s.base}?post=${planned.id}`)
    await see(dialog)
    await dialog.getByRole('button', { name: 'Publish now' }).click()
    await see(undo)
    expect(sent('For the day after tomorrow')).toEqual([])
    await waitForPost(c, planned.id, 'published')
    await gone(undo)
    // Longer ago than the wait: the first one never went anywhere.
    expect(sent('Not ready ye')).toEqual([])
    await page.close()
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
        addEventListener('drop', () => from.classList.add('let-go'), { capture: true, once: true })
      }, html)
      // A hand moves in steps: the page answers whether it takes it before it is let go. On a busy
      // machine the browser may not begin the drag at all, and a hand would try again.
      await until(async () => {
        await page.locator('#other-page a').dragTo(page.locator(onto), { steps: 10 })
        return (await page.locator('#other-page.let-go').count()) > 0
      })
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

  test('the Schedule button says when the post goes out; clearing the date or time keeps the composer open; a bad file among several still adds the others', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } })
    const crashed: string[] = []
    page.on('pageerror', (e) => crashed.push(String(e)))
    await login(page, 'full', 'Desk')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('No time yet')
    await dialog.getByLabel('Date', { exact: true }).fill('2031-02-04')
    await dialog.getByLabel('Time', { exact: true }).fill('17:30')
    const schedule = dialog.getByRole('button', { name: 'Schedule' })
    await see(schedule, 'Schedule for Tue, Feb 4, 2031, 5:30 PM')
    // One Backspace in a date or time field empties it.
    for (const field of ['Time', 'Date']) {
      await dialog.getByLabel(field, { exact: true }).click()
      await page.keyboard.press('Backspace')
    }
    await see(schedule.filter({ hasNotText: 'for' }))
    await schedule.click()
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
    await page.getByRole('link', { name: 'Queue' }).first().click()
    await see(page.locator('.qr-text'), /^Launch day on/)
    await page.close()
    await c.ok('channels.remove', { id: 'telegram' }) // later tests list the channels
  })

  test('a post with a version for each channel shows the words that went out, or those that failed', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Desk')
    const dialog = page.getByRole('dialog')
    const own = async (overrides: Record<string, string>) => {
      const { id } = await c.ok('posts.save', {
        channels: Object.keys(overrides),
        text: 'Never sent',
        overrides,
        action: 'now',
      })
      await waitForPost(c, id, 'published')
      await page.goto(`${s.base}?post=${id}`)
      await see(dialog, 'Published post')
    }
    await own({ x: 'Out on X', bluesky: 'Out on Bluesky' })
    const words = dialog.getByLabel('Post text')
    expect(await words.inputValue()).toBe('Out on X')
    expect(await dialog.locator('.ctab').allInnerTexts()).toHaveLength(2)
    await dialog.locator('.ctab').last().click()
    expect(await words.inputValue()).toBe('Out on Bluesky')
    await own({ x: 'Out on X alone' })
    expect(await words.inputValue()).toBe('Out on X alone')
    expect(await dialog.locator('.ctab').count()).toBe(0)
    // Lists and the activity log name it by those words too.
    await page.goto(s.base + 'queue?filter=published')
    await see(page.locator('.qr-text'), 'Out on X alone')
    expect(await page.getByText('Never sent').count()).toBe(0)
    const log = (await c.ok('audit.list', {})).map((x: any) => x.summary).join()
    expect(log).toContain('Published “Out on X alone”')
    expect(log).not.toContain('Never sent')
    // One that failed opens on the words of the channel it failed on.
    up.fail['com.atproto.repo.createRecord'] = {
      status: 400,
      body: { error: 'InvalidRequest', message: 'Not these words' },
    }
    const half = await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Out on X as written',
      overrides: { bluesky: 'Refused on Bluesky' },
      action: 'now',
    })
    await waitForPost(c, half.id, 'failed')
    await page.goto(`${s.base}?post=${half.id}`)
    await see(dialog, 'Not these words')
    expect(await words.inputValue()).toBe('Refused on Bluesky')
    await see(dialog.locator('.cm-prev'), 'Refused on Bluesky')
    await dialog.getByRole('button', { name: 'All channels' }).click()
    await see(dialog, 'This text is out already. Bluesky has its own version.')
    await page.close()
  })

  test('a first comment switched off stays off after closing by accident, and an emptied channel list lists no problems', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await connectTelegram(c)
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
    // It says where the comment goes, and where there is none.
    await dialog.getByRole('button', { name: 'Telegram', exact: true }).click()
    await see(
      dialog.getByText(
        'Goes under the post on X as soon as it is out. Telegram takes no first comment.',
      ),
    )
    await only('X')
    await c.ok('channels.remove', { id: 'telegram' })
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
      await page.goto(s.base + 'settings/planning')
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
      await see(tab.locator('.toast'), 'Restored your unsent post')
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
      await page.goto(s.base + 'settings/planning')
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
      channels: ['x', 'bluesky'],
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
    await gone(dialog)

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
    await page.getByRole('link', { name: /^Queue/ }).click()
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
    await see(page.getByText('This post was changed meanwhile.', { exact: false }))
    expect((await c.ok('posts.get', { id: d.id })).text).toBe('Launch notes, agent version')
    // Both can be looked at, and the one shown is saved.
    const text = page.locator('#cm-text')
    expect(await text.inputValue()).toBe('Launch notes, my version')
    await page.getByRole('button', { name: 'Show the saved one' }).click()
    expect(await text.inputValue()).toBe('Launch notes, agent version')
    await page.getByRole('button', { name: 'Show yours' }).click()
    expect(await text.inputValue()).toBe('Launch notes, my version')
    await page.getByRole('dialog').getByRole('button', { name: 'Save draft' }).click()
    await gone(page.getByRole('dialog'))
    expect((await c.ok('posts.get', { id: d.id })).text).toBe('Launch notes, my version')
    await ctx.close()
  })

  test('two people change a thread at once: what is typed during a save stays, and each photo in its part', async () => {
    const c = await signIn(s, 'full', 'Agent')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const was = { channels: ['bluesky'], text: 'Tour', action: 'draft' }
    const p = await c.ok('posts.save', { ...was, thread: ['Day one'] })
    const { id: photo } = await uploadPng(c)
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 860 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}?post=${p.id}`)
    const dialog = page.getByRole('dialog')
    const part = (n: number) => dialog.getByLabel(new RegExp(`^Thread post ${n}`))
    await part(2).fill('Day one, my words')
    await c.ok('posts.save', {
      ...was,
      id: p.id,
      thread: ['Day one', 'Day two'],
      media: [{ id: photo, part: 2 }],
    })
    const saved = Promise.withResolvers<void>()
    await page.route('**/api/rpc/posts/save', async (r) => {
      await saved.promise
      await r.continue()
    })
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await page.locator('#cm-text').fill('Tour, typed meanwhile')
    saved.resolve()
    await see(page.getByText('This post was changed meanwhile.', { exact: false }))
    expect(await page.locator('#cm-text').inputValue()).toBe('Tour, typed meanwhile')
    expect(await part(2).inputValue()).toBe('Day one, my words')
    expect(await part(3).inputValue()).toBe('Day two')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    expect(await c.ok('posts.get', { id: p.id })).toMatchObject({
      text: 'Tour, typed meanwhile',
      thread: ['Day one, my words', 'Day two'],
      media: [{ id: photo, part: 2 }],
    })
    await c.ok('posts.remove', { id: p.id })
    await page.close()
  })

  test('two people change different parts of a post at once, and both changes are kept', async () => {
    const c = await signIn(s, 'full', 'Agent')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const at = new Date(Date.now() + 3 * 86400_000)
    at.setUTCMinutes(0, 0, 0)
    const was = {
      channels: ['x', 'bluesky'],
      text: 'Market day',
      overrides: { x: 'Market day on X' },
      action: 'schedule',
      scheduledAt: at,
    }
    const p = await c.ok('posts.save', was)
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } })
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}?post=${p.id}`)
    const dialog = page.getByRole('dialog')
    await see(dialog.getByRole('heading', { name: 'Edit post' }))
    await page.locator('#cm-text').fill('Market day, from 9 to 5')
    await dialog.locator('input[type=time]').fill('06:30')
    // Meanwhile a colleague changes the text for X and adds a label.
    await c.ok('posts.save', {
      ...was,
      id: p.id,
      overrides: { x: 'Market day, see you there' },
      labels: ['market'],
    })
    await dialog
      .getByRole('button', { name: /^(Save|Schedule)/ })
      .last()
      .click()
    await see(page.getByText('This post was changed meanwhile.', { exact: false }))
    expect(await page.locator('#cm-text').inputValue()).toBe('Market day, from 9 to 5')
    await shot(page, 'changed-meanwhile')
    await dialog
      .getByRole('button', { name: /^(Save|Schedule)/ })
      .last()
      .click()
    await gone(dialog)
    const now = await c.ok('posts.get', { id: p.id })
    expect(now).toMatchObject({
      text: 'Market day, from 9 to 5',
      overrides: { x: 'Market day, see you there' },
      labels: ['market'],
    })
    expect(new Date(now.scheduledAt).getMinutes()).toBe(30)

    // The same for words left unsaved.
    await page.goto(`${s.base}?post=${p.id}`)
    await see(dialog.getByRole('heading', { name: 'Edit post' }))
    await page.locator('#cm-text').fill('Market day, rain or shine')
    await page.keyboard.press('Escape')
    await gone(dialog)
    await c.ok('posts.save', {
      ...was,
      id: p.id,
      text: 'Market day, from 9 to 6',
      overrides: { x: 'See you at 9' },
    })
    await page.goto(`${s.base}?post=${p.id}`)
    await see(page.locator('.toast'), 'Restored your unsaved changes')
    expect(await page.locator('#cm-text').inputValue()).toBe('Market day, rain or shine')
    await page.getByRole('button', { name: 'Show the saved one' }).click()
    expect(await page.locator('#cm-text').inputValue()).toBe('Market day, from 9 to 6')
    await c.ok('posts.remove', { id: p.id })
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
      .getByRole('link', { name: /^Queue/ })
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
    // Nothing went wrong, so the log does not say so, also once the server has cleared it away.
    await until(
      async () =>
        (await Array.fromAsync(new Bun.Glob('media/*.part').scan(s.dataDir))).length === 0,
    )
    const log = await Bun.file(join(s.dataDir, 'logs', 'wingpost.log')).text()
    expect(log).not.toContain('upload failed')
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

  test('the same post for two accounts on X says that X forbids it, until one gets its own words', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const { id } = await c.ok('channels.add', { platform: 'x', app: 'x' })
    await signInOn(c, id, 'x', 'code-2')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 860 } }))
    await login(page, 'full', 'Two on X')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const rule = dialog.getByText('X does not allow the same post on several accounts')
    const words = dialog.getByLabel('Post text')
    await see(words)
    expect(await rule.count()).toBe(0)
    await words.fill('We open at 8')
    await see(rule)
    await shot(page, 'same-on-x')
    await dialog.getByRole('button', { name: 'Write other words for' }).click()
    await page.keyboard.press('End')
    await page.keyboard.type(' sharp')
    await gone(rule)
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    const [saved] = await c.ok<any[]>('posts.list', { status: ['draft'], q: 'We open at 8' })
    expect(saved.overrides).toEqual({ [id]: 'We open at 8 sharp' })
    await c.ok('posts.remove', { id: saved.id })

    // An AI assistant is told too.
    const { token } = await c.ok('tokens.create', { name: 'Two on X', scope: 'write' })
    const call = mcpClient(s.base, token)
    const save = async (args: object) => {
      const input = { channels: ['x', id], text: 'Fresh bread', ...args }
      const r = await call('tools/call', { name: 'create_draft', arguments: input })
      const { id: made, notes } = JSON.parse(r.body.result.content[0].text)
      await c.ok('posts.remove', { id: made })
      return notes
    }
    expect(await save({})).toEqual([
      `X does not allow the same post on several accounts, and may suspend them. Give ${id} other words in overrides.`,
    ])
    expect(await save({ overrides: { [id]: 'Warm bread' } })).toBeUndefined()
    await c.ok('channels.remove', { id })
    await page.close()
  })

  test('a photo dropped on or pasted into a post of a thread goes with it, and comes back with it', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 860 } }))
    await login(page, 'full', 'Thread photos')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    await page.locator('#cm-text').fill('One')
    for (const [i, words] of ['Two', 'Three'].entries()) {
      await page.getByRole('button', { name: 'Add to thread' }).click()
      await page.locator(`#post-${i + 1}`).fill(words)
    }
    const photo = (name: string) =>
      page.evaluateHandle(
        ([name, bytes]) => {
          const dt = new DataTransfer()
          dt.items.add(new File([new Uint8Array(bytes)], name, { type: 'image/png' }))
          return dt
        },
        [name, [...PNG]] as const,
      )
    const [two, three] = [0, 1].map((i) => page.locator('.tpart').nth(i))
    await two.dispatchEvent('drop', { dataTransfer: await photo('dropped.png') })
    await see(two.locator('.mname'), 'dropped.png')
    await three
      .locator('textarea')
      .evaluate(
        (el, clipboardData) =>
          el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true })),
        await photo('pasted.png'),
      )
    await see(three.locator('.mname'), 'pasted.png')
    await page.getByRole('button', { name: 'Remove post 2' }).click()
    await see(two.locator('.mname'), 'pasted.png')
    await page.locator('.toast').getByRole('button', { name: 'Undo' }).click()
    await see(two.locator('.mname'), 'dropped.png')
    await see(three.locator('.mname'), 'pasted.png')
    expect(await three.locator('textarea').inputValue()).toBe('Three')
    await page.close()
  })

  test('a thread written with a number before each post becomes one in one click', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 860 } }))
    await login(page, 'full', 'Thread writer')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const words = dialog.getByLabel('Post text')
    const make = dialog.getByRole('button', { name: 'Make it a thread' })
    const second = dialog.getByLabel('Thread post 2')
    for (const [text, ...posts] of [
      [
        'Why rye? 🧵\n\n1/ It lasts.\nReally.\n\n2/ It is good.',
        'Why rye? 🧵',
        '1/ It lasts.\nReally.',
      ],
      [
        'Here’s a 2-tweet thread:\n\n**Tweet 1:**\nWhy rye?\n\n---\n\n**Tweet 2 (the end):**\nIt lasts.',
        'Why rye?',
        'It lasts.',
      ],
      ['1/2 Why rye?\n2/2 It lasts.', '1/2 Why rye?', '2/2 It lasts.'],
      [
        'Why rye? (1/2)\n\nIt lasts.\nReally. 2/2\n\nWould you like me to add emojis?',
        'Why rye? (1/2)',
        'It lasts.\nReally. 2/2',
      ],
    ]) {
      await words.fill(text)
      await make.click()
      expect([await words.inputValue(), await second.inputValue()]).toEqual(posts)
      await page.locator('.toast').getByRole('button', { name: 'Undo' }).last().click()
      await gone(second)
      expect(await words.inputValue()).toBe(text)
    }
    await shot(page, 'written-thread')
    // A recipe is none.
    await words.fill('1/2 cup of milk\n2/3 cup of flour\n{{salt}}')
    await see(dialog, '“{{salt}}” is still in it.')
    expect(await make.count()).toBe(0)
    await page.close()
  })

  test('of several versions that ChatGPT wrote, one is kept in one click', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 860 } }))
    await login(page, 'full', 'Version reader')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const words = dialog.getByLabel('Post text')
    const text = `Here are 3 options:

**Option 1 (playful):**
"Rye is back! 🍞"

**Option 2: Professional**
Rye returns.

#rye

---

**Option 3**
Rye!

Would you like me to adjust the tone?`
    for (const [n, post] of ['Rye is back! 🍞', 'Rye returns.\n\n#rye', 'Rye!'].entries()) {
      await words.fill(text)
      await see(dialog, 'These look like 3 versions to pick from.')
      if (!n) await shot(page, 'versions')
      await dialog.getByRole('button', { name: `Keep only ${n + 1}: Rye` }).click()
      expect(await words.inputValue()).toBe(post)
      await page.locator('.toast').getByRole('button', { name: 'Undo' }).last().click()
      await until(async () => (await words.inputValue()) === text)
    }
    // The first line is not always a name.
    await words.fill('Caption 1: Rye is back!\n#rye\n\nCaption 2: Oats!\n#oats')
    await dialog.getByRole('button', { name: 'Keep only 2: Oats!' }).click()
    expect(await words.inputValue()).toBe('Oats!\n#oats')
    // By a letter, by a name, or in a list.
    for (const many of [
      '**Version A (short)**\n\nRye.\n\n**Version B**\n\nRye is back.\n\nWhich one fits your brand best?',
      'Instagram Caption Ideas 🍞\n\nShort & Sweet:\n"Rye."\n\nFunny:\n"Rye is back."',
      'Here are 2 options:\n\n* **Short:** Rye.\n* **Funny:** Rye is back.',
      'Here are some caption ideas:\n\n- Rye.\n- Rye is back.',
      'Here are two takes:\n\n**Warm**\n\nRye.\n\n**Playful**\n\nRye is back.\n\nHappy to adjust the tone of any of these.',
      '### Option 1: The Hook\n\n> Rye.\n\n**Best for:** X\n\n### Option 2: The Story\n\n> Rye is back.\n\n**Best for:** Facebook\n\n---\n\n**Pro-tip:** Post it at 7.\n\nWhich of these do you prefer?',
    ]) {
      await words.fill(many)
      await dialog.getByRole('button', { name: 'Keep only 2: Rye is back.' }).click()
      expect(await words.inputValue()).toBe('Rye is back.')
    }
    await page.close()
  })

  test('of an answer with one post, only the post is kept in one click', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 860 } }))
    await login(page, 'full', 'Answer reader')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const words = page.getByLabel('Post text')
    const keep = page.getByRole('button', { name: 'Keep only the post' })
    for (const answer of [
      'Here’s a polished version of your post:\n\n"Rye is back!\n\n#rye"\n\nI tightened the wording.',
      'Sure! Here’s a post for your bakery:\n\n---\n\nRye is back!\n\n#rye\n\n---\n\n**Why this works:** It is short.',
      'Here’s a post for your bakery:\n\n"Rye is back!"\n\n#rye\n\nI tightened the wording.',
      'Here’s a draft:\n\n---\n\nRye is back!\n\n#rye\n\n---\n\nA few notes: I kept it short.',
      'Chắc chắn rồi! Đây là một bài đăng cho tiệm của bạn:\n\nRye is back!\n\n#rye\n\nBạn có muốn mình viết ngắn hơn không?',
    ]) {
      await words.fill(answer)
      await see(keep)
      // Not said twice.
      expect(await page.getByText('is still in it').count()).toBe(0)
      await keep.click()
      expect(await words.inputValue()).toBe('Rye is back!\n\n#rye')
      await gone(keep)
    }
    // As messages, or a post of LinkedIn, come out of the clipboard.
    for (const copied of [
      '[10:32, 1/2/2027] Anna (Bakery): Rye is back!\n\n#rye',
      '1/2/27, 10:32 AM - Anna: <Media omitted>\n1/2/27, 10:33 AM - Anna: Rye is back!\n\n#rye',
      'Anna, [1/2/2027 10:32 AM]\nRye is back!\n\nAnna, [1/2/2027 10:33 AM]\n#rye',
      'Anna  [10:32 AM]\nRye is back!\n\n#rye',
      'Rye is back!\n\nhashtag#rye',
      'Here’s a polished version of your post:\n\nRye is back!\n\nhashtag#rye',
      '"Rye is back!\n\n#rye"',
    ]) {
      await words.fill(copied)
      await keep.click()
      expect(await words.inputValue()).toBe('Rye is back!\n\n#rye')
    }
    await words.fill('[10:32, 1/2/2027] Anna: Our menu:\n<https://bakery.example/menu>')
    await keep.click()
    expect(await words.inputValue()).toBe('Our menu:\n<https://bakery.example/menu>')
    // And lines of a PDF, which end where its page does.
    await words.fill(
      'Rye & Co. opens its second bakery in Da Nang on March 3. The new shop will\nbake rye, oat and spelt bread every morning from 6 AM, and will be the first bak-\nery in the city to grind its own flour. “We have wanted to do this for years,” said\nAnna Smith, who founded it with her brother and\ntwo friends.\n\n1. Order your bread online before noon to fetch it tomorrow.\n2. Fetch your order at our bakery before the shop closes.\n\nCome by:\n- from 6 AM\n- on Sundays too',
    )
    await page.getByRole('button', { name: 'Join them' }).click()
    expect(await words.inputValue()).toBe(
      'Rye & Co. opens its second bakery in Da Nang on March 3. The new shop will bake rye, oat and spelt bread every morning from 6 AM, and will be the first bakery in the city to grind its own flour. “We have wanted to do this for years,” said Anna Smith, who founded it with her brother and two friends.\n\n1. Order your bread online before noon to fetch it tomorrow.\n2. Fetch your order at our bakery before the shop closes.\n\nCome by:\n- from 6 AM\n- on Sundays too',
    )
    // How a post ends is not for anyone to take off.
    await words.fill(
      'Here’s a post for your event:\n\nCome by!\n\nI made the buns.\n\nAll are welcome!',
    )
    await keep.click()
    expect(await words.inputValue()).toBe('Come by!\n\nI made the buns.\n\nAll are welcome!')
    // What a video is called is the first line of its post.
    await words.fill('**Title:** How we bake\n**Description:** From starter to crust.')
    await keep.click()
    expect(await words.inputValue()).toBe('How we bake\n\nFrom starter to crust.')
    await page.close()
  })

  test('the slides of a carousel that ChatGPT wrote become its pictures', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 860 } }))
    await login(page, 'full', 'Carousel writer')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const composer = page.getByRole('dialog').first()
    const words = composer.getByLabel('Post text')
    const pictures = page.getByRole('dialog', { name: 'Picture of the text' })
    // In a table.
    await words.fill(
      '| Slide | Headline | Visual |\n|---|---|---|\n| 1 | **Why rye?** | a loaf |\n| 2 | It lasts | a knife |',
    )
    await composer.getByRole('button', { name: 'Make a picture of each' }).click()
    expect(await pictures.getByLabel('Text on the pictures').inputValue()).toBe(
      'Why rye?\n\nIt lasts',
    )
    await pictures.getByRole('button', { name: 'Cancel' }).click()
    await gone(pictures)
    // Two carousels are two posts.
    const week = 'Slide 1: Rye\nSlide 2: Oats\nCaption: One'
    await words.fill(`${week}\n\n${week}\n{{name}}`)
    await see(composer, '“{{name}}” is still in it.')
    expect(await composer.getByRole('button', { name: 'Make a picture of each' }).count()).toBe(0)
    await words.fill(`Here's a 3-slide carousel on rye:

**Slide 1: Why rye? 🍞**

**Slide 2 (It lasts)**
Headline: Rye keeps for a week
Visual: a loaf on wood

---

**Slide 3 – CTA**
Save this post! https://example.com/menu

**Caption:** Rye is back.

#rye #bread

Would you like me to design these in Canva?`)
    await composer.getByRole('button', { name: 'Make a picture of each' }).click()
    expect(await pictures.getByLabel('Text on the pictures').inputValue()).toBe(
      'Why rye? 🍞\n\nRye keeps for a week\n\nSave this post!',
    )
    await shot(page, 'slides')
    // Nothing is changed before they are there.
    await pictures.getByRole('button', { name: 'Cancel' }).click()
    await gone(pictures)
    expect(await words.inputValue()).toContain('Slide 3')
    await composer.getByRole('button', { name: 'Make a picture of each' }).click()
    await pictures.getByRole('button', { name: 'Add 3 pictures' }).click()
    await gone(pictures)
    expect(await words.inputValue()).toBe('Rye is back.\n\n#rye #bread\n\nhttps://example.com/menu')
    expect(await composer.locator('.mname').count()).toBe(3)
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
    await see(dialog.locator('.ring'), /^-/)
    await split.click()
    expect(await words.inputValue()).toBe(story.repeat(3).trim())
    const second = dialog.getByLabel('Thread post 2')
    expect(await second.inputValue()).toBe(`${story}Read on: ${link}. Thanks!\n\nSee you soon.`)
    expect(await split.count()).toBe(0)
    // Facebook would get the rest as a comment: it keeps the long text whole.
    await see(
      dialog,
      'The thread goes to X and Bluesky as replies; Facebook gets one post with text of its own.',
    )
    await shot(page, 'split-thread')
    // The link is in the thread, which X's own version of the post would not change.
    await see(dialog.locator('.link-cost'), 'X charges $0.20')
    expect(await dialog.locator('.link-cost button').count()).toBe(0)
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    const [saved] = await c.ok<any[]>('posts.list', { status: ['draft'], q: 'our bakery' })
    expect(saved.thread).toHaveLength(1)
    expect(saved.overrides.facebook).toStartWith(story.repeat(4))
    expect(saved.noThread).toEqual(['facebook'])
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
    await page.getByRole('textbox', { name: /^Alt text/ }).fill('A red square')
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

describe('the composer with groups, threads and a keyboard', () => {
  const up2 = startUpstream()
  let s2: Server
  let browser2: Browser
  let api: Awaited<ReturnType<typeof signIn>>
  beforeAll(async () => {
    s2 = await startServer({ upstream: up2.url })
    browser2 = await launch()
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
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await gone(dialog)
    expect((await api.ok('posts.get', { id: p.id })).channels).toEqual(['bluesky'])
    // Opened again with nothing changed, nothing is said to be restored.
    await page.goto(`${s2.base}?post=${p.id}`)
    await see(page.locator('#cm-text'))
    await page.waitForTimeout(500)
    expect(await page.locator('.toast').count()).toBe(0)
    await page.close()
  })

  test('a text copied from an AI chat goes out without its marks, and the preview shows it so', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Pasted')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const text = dialog.locator('#cm-text')
    const hint = dialog.getByText('get the words without the marks.')
    await text.fill(
      '## Our **new** bread\n\n* **Rye:** baked *slowly*\n* See [the shop](https://shop.example/rye)\n* [shop.example](https://shop.example/) and [art](https://shop.example/cart?q=*x*)\n#bakery',
    )
    await see(hint)
    await dialog.getByRole('button', { name: 'Preview on Facebook' }).click()
    const preview = dialog.locator('.cm-prev')
    await see(preview, 'Our new bread')
    await see(preview, '- Rye: baked slowly')
    await see(preview, '- See the shop https://shop.example/rye')
    await see(preview, '- https://shop.example/ and art https://shop.example/cart?q=*x*')
    await shot(page, 'marks')
    // Stars and hashtags people type themselves are left alone.
    await text.fill('What the f**k, 2**3 is 8? *sighs* #bread # 1 [draft]')
    await gone(hint)
    await see(preview, 'What the f**k, 2**3 is 8? *sighs* #bread # 1 [draft]')
    await page.close()
    expect(errors).toEqual([])
  })

  test('with a keyboard, removing a thread post or using the main text keeps focus in the composer', async () => {
    const x = await xName()
    const { page, dialog } = await open()
    await only(dialog, ['X', 'Bluesky'])
    await page.locator('#cm-text').fill('Keyboard thread')
    await dialog.getByRole('button', { name: 'Add to thread' }).click()
    // The new post takes the words typed next.
    await page.keyboard.type('Second')
    expect(await dialog.getByLabel('Thread post 2').inputValue()).toBe('Second')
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
    browser = await launch()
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
    browser = await launch()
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

    test('on X, a hashtag in brackets, or with the wide sign of a Japanese keyboard, shows linked in the preview, as X links it', async () => {
      const draft = await c.ok('posts.save', {
        channels: ['x'],
        text: 'We shipped it (#launch) in Tokyo ＃東京',
        action: 'draft',
      })
      expect(await shownLinked(page, draft.id, 'X')).toEqual(['#launch', '＃東京'])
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
  test('wait behind More options in named rows, and those used last stay in sight', async () => {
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
      'Long articleXbs',
    )
    // They stand in rows, each named for what it is about.
    const later = a.dialog.getByRole('group', { name: 'Afterwards' })
    expect((await later.getByRole('button').allTextContents()).map((x) => x.trim())).toEqual([
      // One for a few of the channels picked shows which: Bluesky and Mastodon.
      'Pin itbsM',
      'Repost',
      'Comment once it is liked',
      'Auto-answerfbsM',
      'Delete it later',
    ])
    const pin = later.getByRole('button', { name: 'Pin it', exact: true })
    expect(await pin.getAttribute('title')).toBe('Only for Bluesky and Mastodon')
    await a.rare.click()
    await see(a.dialog.getByRole('switch', { name: 'Content warning' }))
    await a.dialog.getByRole('button', { name: 'Close' }).click()
    await gone(a.dialog)
    // The one used is at hand in the next post, the others are where they were.
    const b = await open()
    await see(b.rare)
    await see(b.more)
    expect(await b.dialog.getByRole('button', { name: 'Repost' }).count()).toBe(0)
    await page.close()
    expect(errors).toEqual([])
  })

  test('what was to be replaced, or what an assistant said to you, is noticed before it goes out', async () => {
    const page = track(await browser.newPage())
    await login(page, 'write', 'Leftovers')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const words = page.locator('#cm-text')
    const note = dialog.getByText('is still in it.')
    for (const [text, left] of [
      ['{{name}}, your rye is ready', '{{name}}'],
      ['Order at [link]', '[link]'],
      ['{Hi|Hello} {first_name}!', '{first_name}'],
      ['{Hi|Hello} there', '{Hi|Hello}'],
      ['Save XX% today', 'XX%'],
      ['Salt &amp; rye', '&amp;'],
      ['It’s a cafÃ©', 'Ã©'],
      ['Fresh rye.\\nEvery day', '\\n'],
      ['TBD', 'TBD'],
      ['Rye is back, and… See more', '… See more'],
      ['Mua tại [chèn link]', '[chèn link]'],
      ['Meet [PRODUCT NAME]', '[PRODUCT NAME]'],
      ['Rye for #REF! today', '#REF!'],
    ]) {
      await words.fill(text)
      await see(note, `“${left}” is still in it.`)
    }
    // Where a button takes it out, that says enough.
    for (const [text, button] of [
      ['Sure! Here’s a caption for Instagram:\n\nFresh rye', 'Keep only the post'],
      ['¡Claro! Aquí tienes un texto para Instagram:\n\nPan nuevo', 'Keep only the post'],
      ['**Option 1:**\nRye is back\n\n**Option 2:**\nIt is back!', 'Keep only 1'],
    ]) {
      await words.fill(text)
      await see(dialog.getByRole('button', { name: button }))
      await gone(note)
    }
    await words.fill('TBD')
    await see(note, 'still in it')
    await shot(page, 'still-stands-in-it')
    await words.fill(
      '[SAVE THE DATE] Order at [our shop](https://files.example/article). [Link in bio]',
    )
    await gone(note)
    await words.fill('TBD')
    await see(note, 'still in it')
    await words.fill(
      '¡Claro! Aquí tienes 5 consejos para ahorrar:\n\n1. Pan #NUEVO! #NAMES\n\nOption 1: pan\nOption 2: té',
    )
    await gone(note)
    await dialog.getByRole('button', { name: 'Close' }).click()
    await page.close()
    expect(errors).toEqual([])
  })
})
