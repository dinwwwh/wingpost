// Notifications on a phone or computer: turned on, about what, and opened.
import { describe, expect, test } from 'bun:test'
import { createECDH } from 'node:crypto'

import type { Page } from 'playwright'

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
  connectMastodon,
  mcpClient,
  phoneKeys,
  serverDb,
  signIn,
  startServer,
  until,
  waitForPost,
} from './harness'
import { startUpstream } from './upstream'

openBrowser('allow')

/**
 * Headless Chromium has no push service and blocks notifications: a browser with a stand-in push
 * service that keeps the subscription (the server key it was made for) in localStorage.
 */
async function pushBrowser() {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const sub = {
    endpoint: 'https://push.example/this-browser',
    keys: {
      p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
      auth: 'YWJjZGVmZ2hpamtsbW5vcA',
    },
  }
  await ctx.addInitScript((j) => {
    const make = () => {
      const key = localStorage.getItem('fake-push')
      return (
        key && {
          endpoint: j.endpoint,
          options: { applicationServerKey: Uint8Array.from(JSON.parse(key)).buffer },
          toJSON: () => j,
          unsubscribe: async () => (localStorage.removeItem('fake-push'), true),
        }
      )
    }
    Object.defineProperty(Notification, 'permission', { get: () => 'granted' })
    Notification.requestPermission = async () => 'granted'
    PushManager.prototype.getSubscription = async () => make() as any
    PushManager.prototype.subscribe = async (o?: PushSubscriptionOptionsInit) => (
      localStorage.setItem(
        'fake-push',
        JSON.stringify([...new Uint8Array(o!.applicationServerKey as ArrayBuffer)]),
      ),
      make() as any
    )
  }, sub)
  return { ctx, sub }
}
describe('notifications on your devices', () => {
  test('notifications on a device follow its sign-in: off after signing out, back on after a sign-out elsewhere, and a subscription the browser replaces follows', async () => {
    const { ctx, sub } = await pushBrowser()
    const c = await signIn(s, 'full', 'Desk')
    await c.ok('settings.finishSetup')
    const page = track(await ctx.newPage())
    const sw = page.getByRole('switch', { name: 'Notifications on this device' })
    // Something every device hears (a failed post), seen first on the API's own device.
    await connectAll(c)
    await c.ok('push.subscribe', { endpoint: 'https://push.example/desk', keys: sub.keys })
    // Devices are told at the same moment, so one can hear of it just after `desk`: wait for `also`.
    // One that turns them on by itself does so a moment later: wait for `turnedOn` first.
    const pushed = async (also = '/desk') => {
      up.fail['api.x.com/2/tweets'] = { status: 403, body: {}, method: 'POST', times: 1 }
      up.clear()
      const p = await c.ok('posts.save', { channels: ['x'], text: 'Fails', action: 'now' })
      await waitForPost(c, p.id, 'failed')
      for (const to of ['/desk', also])
        await until(async () => up.find((x) => x.path === to).length > 0)
      await c.ok('posts.remove', { id: p.id })
      return up.find((x) => x.path === '/this-browser').length
    }
    const turnedOn = () =>
      until(async () => {
        using db = serverDb(s)
        return !!db.query("SELECT 1 FROM push_subs WHERE endpoint LIKE '%/this-browser'").get()
      })
    await login(page, 'full', 'Push laptop')
    await page.goto(s.base + 'settings/notifications')
    await sw.click()
    await see(page.locator('.card-h p'), 'This device gets a notification')
    expect(await pushed('/this-browser')).toBe(1)
    // Turned off with the switch, and on again.
    await sw.click()
    await see(page.locator('.card-h p'), 'Get a notification when someone replies')
    expect(await pushed()).toBe(0)
    await sw.click()
    await see(page.locator('.card-h p'), 'This device gets a notification')

    // The browser ends the subscription without a word, as an iPhone may: opening the app is enough.
    await page.evaluate(() => localStorage.removeItem('fake-push'))
    await c.ok('push.unsubscribe', { endpoint: 'https://push.example/this-browser' })
    expect(await pushed()).toBe(0)
    await page.reload()
    await until(async () => (await sw.getAttribute('aria-checked')) === 'true')
    await turnedOn()
    expect(await pushed('/this-browser')).toBe(1)
    // Turned off by the person, they stay off.
    await sw.click()
    await see(page.locator('.card-h p'), 'Get a notification when someone replies')
    await page.reload()
    await see(page.locator('.card-h p'), 'Get a notification when someone replies')
    expect(await pushed()).toBe(0)
    await sw.click()
    await see(page.locator('.card-h p'), 'This device gets a notification')

    // Signing out here turns them off on this device, and they show as off after signing in again.
    await page.goto(s.base + 'settings/access')
    await page.getByRole('button', { name: 'Sign out here' }).click()
    await see(page.locator('#code-in'))
    expect(await pushed()).toBe(0)
    await login(page, 'full', 'Push laptop')
    await page.goto(s.base + 'settings/notifications')
    await see(page.locator('.card-h p'), 'Get a notification when someone replies')
    expect(await sw.getAttribute('aria-checked')).toBe('false')

    // Signed out from another device: once signed in again, the device that shows On gets them.
    await sw.click()
    await see(page.locator('.card-h p'), 'This device gets a notification')
    const id = (await c.ok<any[]>('access.sessions')).find((x) => x.name === 'Push laptop')?.id
    await c.ok('access.revoke', { id })
    expect(await pushed()).toBe(0)
    // Signing in again is enough, on the page that went to the sign-in screen: Settings need not
    // be opened, nor the page reloaded.
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
    await page.locator('#code-in').fill(await s.code('full', 'Push laptop'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await gone(page.locator('#code-in'))
    await turnedOn()
    expect(await pushed('/this-browser')).toBe(1)
    await page.goto(s.base + 'settings/notifications')
    await see(page.locator('.card-h p'), 'This device gets a notification')

    // The browser replaces the subscription (a new key): the server sends to the new one.
    const worker = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'))
    await worker.evaluate(async (keys) => {
      const fake = (endpoint: string) => ({ endpoint, toJSON: () => ({ endpoint, keys }) })
      const e: any = new (self as any).ExtendableEvent('pushsubscriptionchange')
      let done: Promise<unknown> = Promise.resolve()
      e.waitUntil = (p: Promise<unknown>) => (done = p)
      e.oldSubscription = fake('https://push.example/this-browser')
      e.newSubscription = fake('https://push.example/renewed')
      self.dispatchEvent(e)
      await done
    }, sub.keys)
    expect(await pushed('/renewed')).toBe(0)
    expect(up.find((x) => x.path === '/renewed')).toHaveLength(1)
    await c.ok('push.unsubscribe', { endpoint: 'https://push.example/renewed' })
    await c.ok('push.unsubscribe', { endpoint: 'https://push.example/desk' })
    await ctx.close()
  })

  test('once a post is scheduled and no device gets notifications, the Queue asks once to turn them on', async () => {
    const own = await startServer({ upstream: up.url })
    try {
      const c = await signIn(own)
      await c.ok('settings.finishSetup')
      await connectAll(c)
      /** A browser that was never asked, whose person answers `says`. */
      const enter = async (says: string) => {
        const { ctx } = await pushBrowser()
        await ctx.addInitScript((says) => {
          let now = 'default'
          Object.defineProperty(Notification, 'permission', { get: () => now })
          Notification.requestPermission = async () => (now = says) as any
        }, says)
        const page = track(await ctx.newPage())
        await page.goto(own.base + 'queue')
        await page.locator('#code-in').fill(await own.code('full', `Says ${says}`))
        await page.getByRole('button', { name: 'Unlock workspace' }).click()
        await see(page.getByRole('heading', { name: 'Queue' }))
        return page
      }
      const ask = (p: Page) => p.getByText('Get a notification on this device when a post fails?')
      // Nothing scheduled: nothing to ask about.
      const page = await enter('default')
      await see(page.getByText('Nothing here yet.'))
      expect(await ask(page).count()).toBe(0)
      const scheduledAt = new Date(Date.now() + 864e5)
      await c.ok('posts.save', {
        channels: ['x'],
        text: 'Tomorrow',
        action: 'schedule',
        scheduledAt,
      })
      await page.reload()
      await see(ask(page))
      await shot(page, 'ask-notifications')
      await page.setViewportSize({ width: 390, height: 844 })
      await shot(page, 'ask-notifications-phone')
      // Closing the browser's question is no answer. "No thanks" is, also after a reload.
      await page.getByRole('button', { name: 'Turn on' }).click()
      await see(ask(page))
      await page.getByRole('button', { name: 'No thanks' }).click()
      await gone(ask(page))
      await page.reload()
      await see(page.getByText('Tomorrow'))
      expect(await ask(page).count()).toBe(0)
      await page.context().close()

      // Blocked in the browser: asking could do nothing.
      const blocked = await enter('denied')
      await blocked.getByRole('button', { name: 'Turn on' }).click()
      await gone(ask(blocked))
      await blocked.addInitScript(() =>
        Object.defineProperty(Notification, 'permission', { get: () => 'denied' }),
      )
      await blocked.reload()
      await see(blocked.getByText('Tomorrow'))
      expect(await ask(blocked).count()).toBe(0)
      await blocked.context().close()

      const yes = await enter('granted')
      await yes.getByRole('button', { name: 'Turn on' }).click()
      await see(yes.locator('.toast'), 'Notifications are on')
      await gone(ask(yes))
      expect((await c.ok('state')).notified).toBe(true)
      await yes.context().close()
      // One device hears of it: no other is asked.
      const other = await enter('granted')
      await see(other.getByText('Tomorrow'))
      expect(await ask(other).count()).toBe(0)
      await other.context().close()
    } finally {
      await own.stop()
    }
  })

  test('a device can hear only of what goes wrong, also after signing in again', async () => {
    const own = await startServer({ upstream: up.url })
    const { ctx, sub } = await pushBrowser()
    try {
      const c = await signIn(own)
      await c.ok('settings.finishSetup')
      await connectAll(c)
      await c.ok('channels.setPostingTimes', { id: 'x', times: ['09:00'] })
      await c.ok('push.subscribe', { endpoint: 'https://push.example/desk', keys: sub.keys })
      const page = track(await ctx.newPage())
      const enter = async () => {
        await page.locator('#code-in').fill(await own.code('full', 'My phone'))
        await page.getByRole('button', { name: 'Unlock workspace' }).click()
        await gone(page.locator('#code-in'))
      }
      await page.goto(own.base + 'settings/notifications')
      await enter()
      const gets = page.getByRole('combobox', { name: 'What it gets' })
      await see(page.getByRole('switch', { name: 'Notifications on this device' }))
      expect(await gets.count()).toBe(0)
      await page.getByRole('switch', { name: 'Notifications on this device' }).click()
      await see(page.locator('.card-h p'), 'This device gets a notification for new replies')
      await gets.selectOption('Only what goes wrong')
      await see(page.locator('.card-h p'), 'only when something goes wrong')
      const log = async () => (await c.ok<any[]>('audit.list')).map((x) => x.summary)
      await until(async () => (await log()).includes('Set notifications to “Only what goes wrong”'))

      // The last post of the queue goes out: news, which only the other device hears.
      const heard = (path: string) => up.find((x) => x.path === path).length
      const lastPost = async () => {
        up.clear()
        const p = { channels: ['x'], text: 'The last one', action: 'schedule' }
        await c.ok('posts.save', { ...p, scheduledAt: new Date(Date.now() + 1000) })
        await until(async () => heard('/desk') === 1)
        await Bun.sleep(300)
        return heard('/this-browser')
      }
      expect(await lastPost()).toBe(0)
      // Signed out from another device, and in again: still only problems.
      const { id } = (await c.ok<any[]>('access.sessions')).find((x) => x.name === 'My phone')
      await c.ok('access.revoke', { id })
      await page.reload()
      await enter()
      await until(async () => (await gets.inputValue()) === 'problems')
      expect(await lastPost()).toBe(0)
      up.fail['api.x.com/2/tweets'] = { status: 403, body: {}, method: 'POST', times: 1 }
      up.clear()
      await c.ok('posts.save', { channels: ['x'], text: 'Fails', action: 'now' })
      await until(async () => heard('/desk') === 1 && heard('/this-browser') === 1)
      // News again.
      await gets.selectOption('Problems, replies and news')
      await see(page.locator('.card-h p'), 'This device gets a notification for new replies')
      await until(async () =>
        (await log()).includes('Set notifications to “Problems, replies and news”'),
      )
      expect(await lastPost()).toBe(1)
      // And each published post: this one is also the last of the queue.
      await gets.selectOption('Everything, also each published post')
      await see(page.locator('.card-h p'), 'for each published post, new replies')
      await until(async () => (await log())[0].includes('also each published post'))
      expect(await lastPost()).toBe(2)
    } finally {
      await ctx.close()
      await own.stop()
    }
  })

  test('tapping a notification opens its post, also after the open window was hard-reloaded', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const post = await c.ok('posts.save', { channels: [], text: 'Tapped open', action: 'draft' })
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    const page = await ctx.newPage()
    await login(page, 'full', 'Tapped')
    await page.goto(s.base + 'inbox')
    await page.waitForFunction(() => !!navigator.serviceWorker.controller)
    const worker = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'))
    // Shift-reload: the window is open, but its worker no longer controls it.
    const cdp = await ctx.newCDPSession(page)
    await Promise.all([page.waitForEvent('load'), cdp.send('Page.reload', { ignoreCache: true })])
    expect(await page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(false)
    await worker.evaluate(async (url) => {
      const e: any = new (self as any).ExtendableEvent('notificationclick')
      let done: Promise<unknown> = Promise.resolve()
      e.waitUntil = (p: Promise<unknown>) => (done = p)
      e.notification = { data: { url }, close() {} }
      self.dispatchEvent(e)
      await done.catch(() => {}) // a test has no tap to bring the window to the front with
    }, `${s.base}?post=${post.id}`)
    await see(page.locator('#cm-text'))
    expect(await page.locator('#cm-text').inputValue()).toBe('Tapped open')
    await ctx.close()
  })

  test('a newer notification about the same thing takes the place of the older one on an iPhone too', async () => {
    const ctx = await browser.newContext()
    const page = await ctx.newPage()
    await login(page, 'full', 'Notified phone')
    const worker = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'))
    const shown = await worker.evaluate(async () => {
      // As on an iPhone: a notification stays until it is closed, whatever its tag.
      const list: any[] = []
      const reg = (self as any).registration
      reg.getNotifications = async ({ tag }: any) => list.filter((n) => n.tag === tag)
      reg.showNotification = async (title: string, { tag }: any) => {
        const n = { title, tag, close: () => list.splice(list.indexOf(n), 1) }
        list.push(n)
      }
      for (const [title, tag] of [
        ['1 new reply', 'inbox'],
        ['A post failed', 'post-1'],
        ['A test', undefined],
        ['3 new replies', 'inbox'],
      ]) {
        const e = new (self as any).PushEvent('push', {
          data: JSON.stringify({ notification: { title, tag, navigate: self.location.origin } }),
        })
        let done: Promise<unknown> = Promise.resolve()
        e.waitUntil = (p: Promise<unknown>) => (done = p)
        self.dispatchEvent(e)
        await done
      }
      return list.map((n) => n.title)
    })
    expect(shown).toEqual(['A post failed', 'A test', '3 new replies'])
    await ctx.close()
  })

  test('a notification says the time as the phone does: 21:05, or 9:05 PM', async () => {
    for (const [locale, time] of [
      ['de-DE', '21:05'],
      ['en-US', '9:05 PM'],
    ]) {
      const ctx = await browser.newContext({ locale })
      const page = await ctx.newPage()
      await login(page, 'full', 'Clock phone')
      const worker = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'))
      const said = await worker.evaluate(async () => {
        let body = ''
        ;(self as any).registration.showNotification = async (_: string, o: any) => (body = o.body)
        const notification = {
          title: 'A post waits',
          body: '“Live at 8:00 PM” goes out at 9:05 PM.',
          navigate: self.location.origin,
        }
        const said: string[] = []
        // Safari hands over the notification it read, other browsers the message.
        for (const data of [JSON.stringify({ notification }), undefined]) {
          const e = new (self as any).PushEvent('push', { data })
          if (!data) Object.defineProperty(e, 'notification', { value: notification })
          let done: Promise<unknown> = Promise.resolve()
          e.waitUntil = (p: Promise<unknown>) => (done = p)
          self.dispatchEvent(e)
          await done
          said.push(body)
          body = ''
        }
        return said
      })
      // What the post itself says stays as it was written.
      const words = `“Live at 8:00 PM” goes out at ${time}.`
      expect(said).toEqual([words, words])
      await ctx.close()
    }
  })

  test('once every message is read, opening the app clears the notification about them', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    expect((await c.ok('state')).unread).toBe(0)
    const ctx = await browser.newContext()
    // The test browser shows no notifications: a list stands in for them.
    await ctx.addInitScript(() => {
      const w = window as any
      w.shown = ['inbox', 'post-1']
      ServiceWorkerRegistration.prototype.getNotifications = async (o) =>
        w.shown
          .filter((tag: string) => !o?.tag || o.tag === tag)
          .map((tag: string) => ({
            tag,
            close: () => (w.shown = w.shown.filter((t: string) => t !== tag)),
          }))
    })
    const page = await ctx.newPage()
    await login(page, 'full', 'Read phone')
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined))
    await page.reload()
    await until(async () => (await page.evaluate(() => (window as any).shown.join())) === 'post-1')
    await ctx.close()
  })

  test('a post you are to post by hand counts on the app icon until you posted it, and its notification goes', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const phone = phoneKeys()
    await c.ok('push.subscribe', { endpoint: 'https://push.example/hand', keys: phone.keys })
    const { id: channel } = await c.ok('channels.add', { platform: 'reminder' })
    await c.ok('channels.saveKeys', { id: channel, keys: { name: 'TikTok' } })
    await c.ok('channels.test', { id: channel })
    const { id } = await c.ok('posts.save', { channels: [channel], text: 'Dance', action: 'now' })
    const [due] = await until(async () => {
      const x = up.find((x) => x.path === '/hand')
      return x.length > 0 && x
    })
    const notice = phone.read(due.body)
    expect(notice).toMatchObject({ title: 'Time to post on TikTok', badge: 1 })
    // Now, not once the phone wakes by itself.
    expect(due.headers.urgency).toBe('high')

    const ctx = await browser.newContext()
    await ctx.addInitScript((tag) => {
      const w = window as any
      w.shown = [tag, 'post-1']
      ServiceWorkerRegistration.prototype.getNotifications = async () =>
        w.shown.map((tag: string) => ({
          tag,
          close: () => (w.shown = w.shown.filter((t: string) => t !== tag)),
        }))
      ;(navigator as any).setAppBadge = async (n: number) => void (w.icon = n)
      ;(navigator as any).clearAppBadge = async () => void (w.icon = 0)
    }, notice.tag)
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Hand phone')
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined))
    await page.goto(`${s.base}?post=${id}`)
    const now = () => page.evaluate(() => [(window as any).icon, ...(window as any).shown])
    await until(async () => (await now())[0] === 1)
    expect(await now()).toEqual([1, notice.tag, 'post-1'])
    await page.getByRole('button', { name: 'I posted it' }).click()
    await until(async () => (await now()).join() === '0,post-1')
    await ctx.close()
    await c.ok('channels.remove', { id: channel })
  })

  test('a phone that was offline hears of every place where a post waits for you', async () => {
    const c = await signIn(s, 'full', 'API')
    const phone = phoneKeys()
    await c.ok('push.subscribe', { endpoint: 'https://push.example/away', keys: phone.keys })
    const places: string[] = []
    for (const name of ['TikTok', 'Pinterest']) {
      const { id } = await c.ok('channels.add', { platform: 'reminder' })
      await c.ok('channels.saveKeys', { id, keys: { name } })
      await c.ok('channels.test', { id })
      places.push(id)
    }
    await c.ok('posts.save', { channels: places, text: 'Jump', action: 'now' })
    const sent = await until(async () => {
      const x = up.find((x) => x.path === '/away')
      return x.length > 1 && x
    })
    // The push service keeps the newest of each topic.
    const kept = new Map(sent.map((x) => [x.headers.topic, phone.read(x.body).title]))
    expect(new Set(kept.values())).toEqual(
      new Set(['Time to post on TikTok', 'Time to post on Pinterest']),
    )
    expect([...kept.keys()].every((t) => /^[\w-]{1,32}$/.test(t))).toBe(true)
    for (const id of places) await c.ok('channels.remove', { id })
    await c.ok('push.unsubscribe', { endpoint: 'https://push.example/away' })
  })

  test('a device subscribed for an old server key (before a restore) is subscribed again, and a test that reaches nothing says so', async () => {
    const { ctx } = await pushBrowser()
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Restored laptop')
    // This browser holds a subscription made for another key.
    await page.evaluate(() => localStorage.setItem('fake-push', JSON.stringify([4, 1, 2, 3])))
    await page.goto(s.base + 'settings/notifications')
    await see(page.locator('.card-h p'), 'This device gets a notification')
    const { key } = await c.ok('push.publicKey')
    await until(
      async () =>
        (await page.evaluate(() => localStorage.getItem('fake-push'))) ===
        JSON.stringify([...Buffer.from(key, 'base64url')]),
    )
    await page.getByRole('button', { name: 'Send a test' }).click()
    await see(page.locator('.toast'), 'Test sent')
    // The push service no longer knows this device: the test says it did not arrive.
    up.fail['push.example/this-browser'] = { status: 410, body: {}, times: 1 }
    await page.getByRole('button', { name: 'Send a test' }).click()
    await see(page.locator('.toast'), 'The test did not reach this device.')
    await ctx.close()
  })

  test('notifications on an iPad in Safari say to add the app to the Home Screen first', async () => {
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
    // Safari on an iPad says it is a Mac (with a touch screen), and a tab has no Push API.
    const ctx = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
      viewport: { width: 820, height: 1180 },
      hasTouch: true,
    })
    await ctx.addInitScript(() => {
      delete (window as any).PushManager
      delete (window as any).Notification
      Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { get: () => 5 })
    })
    const page = track(await ctx.newPage())
    await login(page, 'full', 'iPad')
    await page.goto(s.base + 'settings/notifications')
    await see(page.getByText('add Wingpost to your Home Screen', { exact: false }))
    await ctx.close()
    // At a plain-http address on the home network, notifications need https, whatever the browser.
    const lan = await launch('allow', {
      args: ['--host-resolver-rules=MAP wingpost.lan 127.0.0.1'],
    })
    try {
      const at = track(await lan.newPage())
      const base = `http://wingpost.lan:${s.port}/`
      await at.goto(base)
      await at.locator('#code-in').fill(await s.code('full', 'Home network'))
      await at.getByRole('button', { name: 'Unlock workspace' }).click()
      await gone(at.locator('#code-in'))
      await at.goto(base + 'settings/notifications')
      await see(at.getByText('Notifications need this server’s https address.'))
    } finally {
      await lan.close()
    }
  })

  test('no errors in the browser console', () => {
    expect(errors).toEqual([])
  })
})

test('your phone hears once what someone with Draft access wrote, and theirs does not', async () => {
  const up2 = startUpstream()
  // How long it waits for them to finish: 30 seconds for people.
  const s2 = await startServer({ upstream: up2.url, env: { WINGPOST_RETRY_BASE_MS: '1500' } })
  try {
    const you = await signIn(s2)
    await connectAll(you)
    const helper = await signIn(s2, 'draft', 'Lan')
    const [phone, theirs] = [phoneKeys(), phoneKeys()]
    await you.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
    await helper.ok('push.subscribe', { endpoint: 'https://push.example/lan', keys: theirs.keys })
    const heard = async () => {
      const sent = await until(async () => {
        const x = up2.find((x) => x.path === '/phone')
        return x.length > 0 && x
      })
      await Bun.sleep(2000)
      expect(sent).toHaveLength(1)
      expect(up2.find((x) => x.path === '/lan')).toEqual([])
      up2.clear()
      return phone.read(sent[0].body)
    }
    const post = { channels: ['x'], action: 'draft' }
    const one = await helper.ok('posts.save', { ...post, text: 'Soup of the day' })
    expect(await heard()).toMatchObject({
      title: 'Lan wrote a draft',
      body: 'Soup of the day',
      url: `${s2.base}?post=${one.id}`,
    })
    // A plan from a spreadsheet too. Your own drafts are no news to you.
    await helper.ok('posts.saveDrafts', {
      posts: ['Monday', 'Tuesday'].map((text) => ({ channels: ['x'], text })),
      key: 'the-plan-of-next-week',
    })
    await you.ok('posts.save', { ...post, text: 'Mine' })
    expect(await heard()).toMatchObject({
      title: 'Lan wrote 2 drafts',
      body: 'Look them over, then send them.',
      url: `${s2.base}queue?filter=draft`,
    })
  } finally {
    await s2.stop()
    void up2.stop()
  }
})

test('you hear it when Bluesky or your Mastodon server shows an account’s posts to fewer people, or a Facebook Page is not published', async () => {
  const up2 = startUpstream()
  const s2 = await startServer({ upstream: up2.url })
  try {
    const you = await signIn(s2)
    await you.ok('settings.finishSetup')
    await connectAll(you)
    await connectMastodon(you)
    const phone = phoneKeys()
    await you.ok('push.subscribe', { endpoint: 'https://push.example/held', keys: phone.keys })
    const db = serverDb(s2)
    // Once the look before it is over.
    const lookAgain = () =>
      until(
        async () =>
          db.run(`UPDATE jobs SET run_at = 0 WHERE kind = 'channels.renew' AND status = 'pending'`)
            .changes,
      )
    const heard = () => up2.find((x) => x.path === '/held').map((x) => phone.read(x.body))
    const held = async () =>
      (await you.ok<any[]>('channels.list')).filter((c) => c.held).map((c) => c.id)
    const label = { src: 'did:plc:moderators', uri: 'did:plc:me', val: 'spam' }
    // One you gave yourself, and one on your picture, hide no posts.
    up2.state.bskyLabels = [
      { ...label, src: 'did:plc:me', val: '!no-unauthenticated' },
      { ...label, uri: 'at://did:plc:me/app.bsky.actor.profile/self', val: 'sexual' },
    ]
    await you.ok('channels.test', { id: 'bluesky' })
    expect(await held()).toEqual([])
    up2.state.bskyLabels.push(label)
    up2.state.mastoLimited = true
    up2.state.fbUnpublished = true
    await lookAgain()
    await until(async () => heard().length === 3)
    expect(heard().find((m) => m.title.includes('Facebook'))!.body).toStartWith(
      'The Page is not published, so only people who manage it see its posts.',
    )
    expect(heard().find((m) => m.title.includes('Bluesky'))).toMatchObject({
      title: 'Fewer people see your posts on Bluesky',
      body: expect.stringContaining('put the label “spam” on this account'),
      url: `${s2.base}settings/channels?ch=bluesky`,
    })
    expect(heard().find((m) => m.title.includes('Mastodon'))!.body).toStartWith(
      'The moderators of social.example limited this account',
    )
    // An assistant asked why so few people like the posts can tell, too.
    const { token } = await you.ok('tokens.create', { name: 'Agent', scope: 'read' })
    const { body } = await mcpClient(s2.base, token)('tools/call', { name: 'list_channels' })
    expect(JSON.parse(body.result.content[0].text)).toContainEqual(
      expect.objectContaining({
        id: 'bluesky',
        fewer_people_see_it: expect.stringContaining('“spam”'),
      }),
    )
    // Not known for once: nothing changes.
    up2.fail['/v25.0/555'] = { status: 500, body: {}, after: 1, times: 1 }
    await you.ok('channels.test', { id: 'facebook' })
    expect(await held()).toContain('facebook')
    const page = await browser.newPage()
    await page.goto(s2.base)
    await page.getByRole('button', { name: 'Full', exact: true }).click()
    await page.locator('#code-in').fill(await s2.code('full', 'Laptop'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await gone(page.locator('#code-in'))
    await page.goto(`${s2.base}settings/channels?ch=bluesky`)
    await see(page.locator('.fail-box'), 'Fewer people see what you post here')
    await shot(page, '31-held-back')
    // Said once, and gone when the moderators take it back.
    up2.state.bskyLabels = []
    up2.state.fbUnpublished = false
    await lookAgain()
    await until(async () => (await held()).join() === 'mastodon')
    expect(heard()).toHaveLength(3)
    // Nor do people see an account that moved to another server.
    up2.state.mastoLimited = false
    up2.state.mastoMoved = 'me@new.example'
    await lookAgain()
    await until(async () => heard().length === 4)
    expect(heard().map((m) => m.body)).toContain(
      'This account moved to @me@new.example, and its followers with it. Connect that one instead.',
    )
    db.close()
    await page.close()
  } finally {
    await s2.stop()
    void up2.stop()
  }
})
