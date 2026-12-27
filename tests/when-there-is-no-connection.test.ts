// The app with no connection, on a bad one, or with its server down.
import { describe, expect, test } from 'bun:test'

import { devices, type Page, type Route } from 'playwright'

import { browser, errors, gone, login, openBrowser, s, see, track } from './browser'
import {
  connectMastodon,
  freePort,
  proxyTo,
  type Server,
  signIn,
  startServer,
  until,
  uploadPng,
} from './harness'

openBrowser('allow')

describe('the app with no connection', () => {
  test('opens offline after the first visit, says the server cannot be reached rather than asking to sign in, and comes back by itself', async () => {
    const ctx = await browser.newContext()
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Train laptop')
    await see(page.getByRole('heading', { name: 'Where do you post?' }))
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined))
    // Only the service worker may help: empty the browser's HTTP cache first.
    await (await ctx.newCDPSession(page)).send('Network.clearBrowserCache')
    await ctx.setOffline(true)
    await page.reload()
    const away = page.getByRole('heading', { name: 'Can’t reach Wingpost' })
    await see(away)
    await page.goto(s.base + 'calendar')
    await see(away)
    expect(await page.locator('#code-in').count()).toBe(0)
    await page.getByRole('button', { name: 'Try again' }).click()
    await see(away)
    // Back online, it finds the server on its own, still signed in.
    await ctx.setOffline(false)
    await see(page.getByRole('heading', { name: 'Where do you post?' }))
    // A proxy in front answers 502 while the server restarts: the app opens and says so, not the
    // proxy's error page.
    let down = 530
    await ctx.route('**/*', (r) =>
      down
        ? r.fulfill({ status: down, contentType: 'text/html', body: '<h1>Bad gateway</h1>' })
        : r.continue(),
    )
    // Cloudflare's own number for a tunnel that is down.
    await page.reload()
    await see(away)
    down = 502
    await page.reload()
    await see(away)
    // It stays on the screen while it tries again, which takes a few seconds.
    await page.getByRole('button', { name: 'Try again' }).click()
    await Bun.sleep(500)
    expect(await away.count()).toBe(1)
    down = 0
    await see(page.getByRole('heading', { name: 'Where do you post?' }))
    await ctx.close()
  })

  describe('offline, with more than one address on a domain', () => {
    async function openHere(page: Page, server: Server, at: string) {
      await page.goto(at)
      await page.locator('#code-in').fill(await server.code('full', 'Laptop'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      await see(page.getByRole('heading', { name: 'Calendar' }))
      await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined))
      await Bun.sleep(500)
    }
    const away = (page: Page) => see(page.getByRole('heading', { name: 'Can’t reach Wingpost' }))

    test('two Wingposts behind one proxy, at /a/ and /b/: each still opens offline', async () => {
      const port = freePort()
      const at = `http://127.0.0.1:${port}`
      const a = await startServer()
      const b = await startServer()
      await a.cli('url', `${at}/a/`)
      await b.cli('url', `${at}/b/`)
      const proxy = Bun.serve({
        port,
        hostname: '127.0.0.1',
        async fetch(req) {
          const u = new URL(req.url)
          const to = u.pathname.startsWith('/b') ? b.port : a.port
          const headers = new Headers(req.headers)
          headers.set('accept-encoding', 'identity')
          const r = await fetch(`http://127.0.0.1:${to}${u.pathname}${u.search}`, {
            method: req.method,
            headers,
            body: req.body,
            redirect: 'manual',
          })
          return new Response(r.body, { status: r.status, headers: r.headers })
        },
      })
      const ctx = await browser.newContext()
      try {
        await (await signIn({ ...a, base: `${at}/a/` })).ok('settings.finishSetup')
        await (await signIn({ ...b, base: `${at}/b/` })).ok('settings.finishSetup')
        const page = track(await ctx.newPage())
        await openHere(page, a, `${at}/a/`)
        await openHere(page, b, `${at}/b/`)
        await (await ctx.newCDPSession(page)).send('Network.clearBrowserCache')
        await ctx.setOffline(true)
        await page.goto(`${at}/a/`).catch(() => {})
        await away(page)
      } finally {
        await ctx.close()
        void proxy.stop(true)
        await a.stop()
        await b.stop()
      }
    })

    test('the old address of an app moved to a sub-path says it cannot reach Wingpost when offline', async () => {
      const fresh = await startServer()
      const ctx = await browser.newContext()
      try {
        const c = await signIn(fresh)
        await c.ok('settings.finishSetup')
        const page = track(await ctx.newPage())
        await openHere(page, fresh, fresh.base)
        await c.ok('settings.savePublicUrl', { url: fresh.base + 'wp/' })
        // The home-screen icon still opens the old address; online it goes on to /wp/.
        await page.goto(fresh.base)
        await see(page.getByRole('heading', { name: 'Calendar' }))
        await Bun.sleep(1000)
        await (await ctx.newCDPSession(page)).send('Network.clearBrowserCache')
        await ctx.setOffline(true)
        await page.goto(fresh.base).catch(() => {})
        await away(page)
      } finally {
        await ctx.close()
        await fresh.stop()
      }
    })
  })

  test('when the app cannot load just after signing in, it says it cannot reach Wingpost, then opens by itself', async () => {
    const page = track(await browser.newPage())
    try {
      await page.goto(s.base)
      // The small "who am I" answer gets through; the app's own data does not (the connection drops).
      let down = true
      await page.route('**/api/rpc/state', (r) =>
        down ? r.abort('internetdisconnected') : r.continue(),
      )
      await page.locator('#code-in').fill(await s.code('full', 'Patchy phone'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      await see(page.getByRole('heading', { name: 'Can’t reach Wingpost' }))
      down = false
      await gone(page.getByRole('heading', { name: 'Can’t reach Wingpost' }))
    } finally {
      await page.close()
    }
  })

  test('when a sign-in page in front of Wingpost ends its session, the open app offers to sign in there again', async () => {
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
    // As Cloudflare Access does: every request is sent to its own site.
    let ended = false
    const access = Bun.serve({
      port: 0,
      fetch: () =>
        new Response('<h1>Sign in to your team</h1>', { headers: { 'content-type': 'text/html' } }),
    })
    const front = proxyTo(s.base, () =>
      ended ? Response.redirect(`http://127.0.0.1:${access.port}/login`, 302) : undefined,
    )
    const page = await browser.newPage()
    try {
      await login(page, 'full', 'Behind Access')
      await page.goto(front.base + 'queue')
      await see(page.getByRole('button', { name: /^Inbox/ }))
      ended = true
      await page.getByRole('button', { name: /^Inbox/ }).click()
      const bar = page.locator('.fail-bar', { hasText: 'asks you to sign in again' })
      await see(bar, 'The sign-in page in front of Wingpost asks you to sign in again.')
      await bar.getByRole('button', { name: 'Sign in' }).click()
      await see(page.getByRole('heading', { name: 'Sign in to your team' }))
    } finally {
      await page.close()
      void front.stop()
      void access.stop(true)
    }
  })

  test('opened while the server is down, the app says so at the first failure, not after a blank wait', async () => {
    const page = track(await browser.newPage())
    try {
      // The first ask fails; the next one hangs.
      let asked = 0
      await page.route('**/api/rpc/auth/me', (r) => (asked++ ? undefined : r.abort()))
      await page.goto(s.base)
      await see(page.getByRole('heading', { name: 'Can’t reach Wingpost' }))
      await page.unrouteAll({ behavior: 'ignoreErrors' })
    } finally {
      await page.close()
    }
  })

  test('opened on a connection that hangs, the app says so after 15 seconds and opens once it works', async () => {
    const page = track(await browser.newPage())
    try {
      let asked = 0
      await page.route('**/api/rpc/auth/me', () => {
        asked++
      })
      await page.clock.install()
      await page.goto(s.base)
      await until(async () => asked > 0)
      await page.clock.fastForward(15_000)
      await see(page.getByRole('heading', { name: 'Can’t reach Wingpost' }))
      await page.unrouteAll({ behavior: 'ignoreErrors' })
      await page.clock.fastForward(15_000)
      await see(page.getByLabel('Access code'))
    } finally {
      await page.close()
    }
  })

  test('an action with no connection says the server cannot be reached', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectMastodon(c)
    const page = track(await browser.newPage())
    await login(page, 'full', 'Offline laptop')
    await page.goto(s.base + 'inbox')
    await see(page.getByRole('button', { name: 'Check for replies' }))
    await page.context().setOffline(true)
    await page.getByRole('button', { name: 'Check for replies' }).click()
    await see(
      page.locator('.toast'),
      "Can't reach Wingpost. Check your connection, then try again.",
    )
    // A post that cannot be saved says so where you can read it, above the buttons, even on
    // a short screen where the message is below the fold.
    await page.setViewportSize({ width: 1280, height: 560 })
    await page.getByRole('button', { name: 'New post' }).first().click()
    await page.getByRole('dialog').locator('textarea').first().fill('Written offline')
    await page.getByRole('button', { name: 'Save draft' }).click()
    const alert = page.getByRole('dialog').getByRole('alert')
    await see(alert, "Can't reach Wingpost. Check your connection, then try again.")
    await until(async () => {
      const box = await alert.boundingBox()
      const foot = await page.locator('.cm-foot').boundingBox()
      return !!box && !!foot && box.y + box.height <= foot.y + 1
    })
    await page.context().setOffline(false)
    await page.close()
  })

  test('with no connection, a page that cannot load says so instead of looking empty', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await uploadPng(c, 'offline.png')
    const ctx = await browser.newContext({ ...devices['iPhone 13'], deviceScaleFactor: 1 })
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Phone')
    const strip = page.locator('.fail-bar', { hasText: "Can't reach Wingpost" })
    await see(page.locator('.e-pt', { hasText: 'Calendar' }))
    expect(await strip.count()).toBe(0)
    // The phone knows it is offline.
    await ctx.setOffline(true)
    await page
      .getByRole('button', { name: /^Media/ })
      .first()
      .click()
    await see(strip)
    await ctx.setOffline(false)
    await see(page.locator('.mtile-name', { hasText: 'offline.png' }))
    await gone(strip)
    // The phone thinks it is online, but the server does not answer.
    await page.route('**/api/rpc/inbox/**', (r) => r.abort('internetdisconnected'))
    await page
      .getByRole('button', { name: /^Inbox/ })
      .first()
      .click()
    await see(strip)
    await page.unroute('**/api/rpc/inbox/**')
    await strip.getByRole('button', { name: 'Try again' }).click()
    await gone(strip)
    await ctx.close()
  })

  test('when a Wi-Fi sign-in page answers instead of Wingpost, the app says it can’t reach it, and goes on once it can', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const ctx = await browser.newContext()
    const page = track(await ctx.newPage())
    try {
      await login(page, 'full', 'Cafe')
      const wifi = (r: Route) =>
        r.fulfill({ contentType: 'text/html', body: '<html>Sign in to Wi-Fi</html>' })
      await page.route('**/api/**', wifi)
      await page.getByRole('button', { name: /^Media/ }).click()
      await see(page.locator('.fail-bar', { hasText: "Can't reach Wingpost" }))
      await page
        .locator('input[type=file]')
        .first()
        .setInputFiles({
          name: 'cafe.png',
          mimeType: 'image/png',
          buffer: Buffer.from('x'),
        })
      await see(page.locator('.toast'), "Can't reach Wingpost")
      // A proxy that cuts an answer short sends an empty one: a save is not taken for done.
      await page.unroute('**/api/**', wifi)
      const empty = (r: Route) => r.fulfill({ status: 200, body: '' })
      await page.route('**/api/rpc/posts/save', empty)
      await page.getByRole('button', { name: 'New post' }).first().click()
      await page.getByRole('textbox', { name: 'Post text' }).fill('Kept')
      await page.getByRole('button', { name: 'Save draft' }).click()
      await see(page.locator('.cm'), "Can't reach Wingpost")
      await page.unroute('**/api/rpc/posts/save', empty)
      await page.getByRole('button', { name: 'Save draft' }).click()
      await gone(page.locator('.cm'))
      await page.route('**/api/**', wifi)
      // Opened again: not the sign-in screen, as this browser is still signed in.
      await page.reload()
      await see(page.getByRole('heading', { name: 'Can’t reach Wingpost' }))
      await page.unroute('**/api/**', wifi)
      await see(page.getByRole('heading', { name: 'Media' }))
    } finally {
      await ctx.close()
    }
  })

  test('on a phone, a post tapped offline says so, a server down behind a proxy shows the strip, and tapping the open tab again adds no Back step', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const draft = await c.ok('posts.save', {
      channels: [],
      text: 'Tapped offline',
      action: 'draft',
    })
    const ctx = await browser.newContext({ ...devices['iPhone 13'], deviceScaleFactor: 1 })
    const page = track(await ctx.newPage())
    try {
      await login(page, 'full', 'Phone')
      await page.goto(s.base + 'queue?filter=draft')
      const row = page.locator('.qrow', { hasText: 'Tapped offline' })
      await see(row)
      // Opened once, so the app has a copy of it, which is not shown offline: it may be old.
      await row.click()
      await see(page.getByRole('dialog').getByLabel('Post text'))
      await page.keyboard.press('Escape')
      await gone(page.getByRole('dialog'))
      await ctx.setOffline(true)
      await row.click()
      await see(page.locator('.toast'), "Can't reach Wingpost")
      expect(await page.getByRole('dialog').count()).toBe(0)
      await ctx.setOffline(false)
      await Bun.sleep(1000)
      // It does not open by itself later.
      expect(await page.getByRole('dialog').count()).toBe(0)
      // The server is down behind a proxy, which answers for it.
      await page.route('**/api/rpc/**', (r) =>
        r.fulfill({ status: 502, contentType: 'text/html', body: '<html>Bad Gateway</html>' }),
      )
      await page
        .getByRole('button', { name: /^Media/ })
        .first()
        .click()
      await see(page.locator('.fail-bar', { hasText: "Can't reach Wingpost" }))
      await page.unroute('**/api/rpc/**')
      // Tapping Queue again and again: one Back leaves it.
      for (let i = 0; i < 3; i++)
        await page
          .getByRole('button', { name: /^Queue/ })
          .first()
          .click()
      await page.goBack()
      await until(async () => !page.url().includes('/queue'))
    } finally {
      await c.ok('posts.remove', { id: draft.id })
      await ctx.close()
    }
  })

  test('no errors in the browser console', () => {
    expect(errors).toEqual([])
  })
})
