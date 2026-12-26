// The web app itself in Chromium: signing in, offline, notifications, phones and accessibility.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createECDH } from 'node:crypto'

import { type Browser, chromium, devices, type Locator, type Page, type Route } from 'playwright'
import { renderSVG } from 'uqr'

import type { Scope } from '../src/core/scopes'
import { browser, errors, gone, login, openBrowser, s, see, shot, T, track, up } from './browser'
import {
  connectAll,
  connectLinkedIn,
  cutOff,
  freePort,
  proxyTo,
  type Server,
  serverDb,
  signIn,
  startServer,
  until,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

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

describe('the web app', () => {
  test('the app page runs only its own scripts and cannot be framed', async () => {
    const csp = (await fetch(s.base)).headers.get('content-security-policy') ?? ''
    expect(csp).toMatch(/^default-src 'self';/)
    expect(csp).not.toContain('script-src') // so scripts fall back to default-src 'self'
    expect(csp).toContain("frame-ancestors 'none'")
  })

  test('the browser does not translate the app, which would break it', async () => {
    const html = await (await fetch(s.base)).text()
    expect(html).toContain('translate="no"')
    expect(html).toContain('content="notranslate"')
  })

  test('opening the app asks no other server for anything: its fonts come with it, Vietnamese too', async () => {
    const page = track(await browser.newPage())
    const elsewhere: string[] = []
    page.on('request', (r) => {
      if (!/^(data|blob):/.test(r.url()) && !r.url().startsWith(s.base)) elsewhere.push(r.url())
    })
    await login(page, 'full', 'No Google')
    await see(page.getByRole('heading', { name: 'Where do you post?' }))
    const loaded = await page.evaluate(async () => {
      const all = await Promise.all(
        ['Inter Variable', 'JetBrains Mono Variable', 'Instrument Serif'].map((f) =>
          document.fonts.load(`16px "${f}"`, 'Cà phê sữa đá'),
        ),
      )
      return all.map((faces) => faces.length > 0 && faces.every((f) => f.status === 'loaded'))
    })
    expect(loaded).toEqual([true, true, true])
    expect(elsewhere).toEqual([])
    await page.close()
  })

  test('can be installed behind a proxy that asks for its own sign-in (Cloudflare Access, Authelia)', async () => {
    const gate = Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url)
        if (!req.headers.get('cookie')?.includes('gate=open'))
          return new Response('Sign in to the proxy first', { status: 401 })
        return fetch(new URL(u.pathname + u.search, s.base), {
          method: req.method,
          headers: req.headers,
          body: req.body,
        })
      },
    })
    const ctx = await browser.newContext()
    try {
      await ctx.addCookies([{ name: 'gate', value: 'open', url: gate.url.href }])
      const page = await ctx.newPage()
      await page.goto(gate.url.href)
      const { data } = await (await ctx.newCDPSession(page)).send('Page.getAppManifest')
      expect(JSON.parse(data!).name).toBe('Wingpost')
    } finally {
      await ctx.close()
      await gate.stop(true)
    }
  })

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

  test('sign in, set up Bluesky, write and schedule a post, see it on the calendar', async () => {
    const page = track(
      await browser.newPage({ viewport: { width: 1440, height: 900 }, timezoneId: 'Asia/Saigon' }),
    )
    await page.goto(s.base)
    await shot(page, '01-unlock')
    const term = page.locator('.term-body code')
    expect(await term.innerText()).toBe(
      'docker exec -it wingpost wingpost access-code --scope full',
    )
    await page.locator('#code-in').fill('ZZZZZZ')
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await see(page.getByRole('alert'), 'wrong or has expired')
    await login(page, 'full', 'Laptop')

    // Setup: add a Bluesky account, paste keys, test.
    await see(page.getByRole('heading', { name: 'Where do you post?' }))
    // Which platforms are quick, which need a developer app, and the way without one.
    const way = (text: string) =>
      page.locator('.add-way', { hasText: text }).locator('.prow-name').allInnerTexts()
    await see(page.locator('.add-way').first(), 'Quick to connect')
    expect(await way('Quick to connect')).toEqual(['Bluesky', 'Mastodon', 'Telegram', 'Discord'])
    expect(await way('With a developer app of your own')).toContain('LinkedIn')
    expect(await way('Without a developer app')).toContain('LinkedIn via Zernio')
    await page.locator('.add-plats').getByRole('button', { name: 'Bluesky' }).click()
    await see(page.locator('.stp-t').first(), 'Create an app password')
    // Setup says what to allow and what to leave off.
    await see(page.locator('.perm'), 'An app password')
    await see(
      page.locator('.perm', { hasText: 'Allow access to your direct messages' }),
      'Leave off',
    )
    // The page where the password is made is one click away.
    expect(
      await page.getByRole('link', { name: 'Open Bluesky app passwords' }).getAttribute('href'),
    ).toBe('https://bsky.app/settings/app-passwords')
    // A step-by-step guide opens in a popup.
    await page.getByRole('button', { name: 'Step-by-step guide' }).click()
    await see(page.getByRole('dialog'), 'Set up Bluesky')
    const guide = page.getByRole('dialog')
    await see(guide, 'Step 1 of 2')
    await see(guide.locator('.gd-t'), 'Create an app password')
    await see(
      guide.locator('.perm', { hasText: 'Allow access to your direct messages' }),
      'Leave off',
    )
    await shot(page, '02a-guide')
    await guide.getByRole('button', { name: 'Next' }).click()
    await see(guide.locator('.gd-t'), 'Copy it once')
    await guide.getByRole('button', { name: 'Back' }).click()
    await see(guide, 'Step 1 of 2')
    await guide.getByRole('button', { name: 'Next' }).click()
    await guide.getByRole('button', { name: 'Done' }).click()
    await gone(page.getByRole('dialog'))
    await page.getByLabel('Handle').fill('me.bsky.social')
    await page.getByLabel('App password').fill('app-pass-1234')
    await page.getByRole('button', { name: 'Save and test' }).click()
    await see(page.locator('.tnote-ok'), 'Connected as')
    // The saved password is shown as "Saved" once the channel reloads, never as its value.
    await page
      .getByLabel('App password')
      .and(page.locator('[placeholder^="Saved"]'))
      .waitFor({ timeout: T })
    expect(await page.getByLabel('App password').inputValue()).toBe('')
    // How often to check for replies, saved from the channel page.
    await page.getByLabel('Check for replies').selectOption('60')
    await see(page.locator('.toast, [role=status]'), 'Saved')
    const api = await signIn(s, 'read', 'Checker')
    expect((await api.ok<any[]>('channels.list')).find((x) => x.id === 'bluesky').inbox.every).toBe(
      60,
    )
    await shot(page, '02-setup')
    // Back from a platform's sign-in page, the address is Settings: Setup still ends on the calendar.
    await page.goto(s.base + 'settings/channels?ch=bluesky&connected=1')
    await page.getByRole('button', { name: 'Open the calendar' }).click()
    // Posts are planned in the browser's time zone, not the server's.
    await until(async () => (await api.ok('state')).general.timezone === 'Asia/Saigon')

    // Calendar, then compose.
    await see(page.getByRole('heading', { name: 'Calendar' }))
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await see(dialog)
    await dialog
      .getByLabel('Post text')
      .fill('Hello from the browser test #wingpost https://example.com/notes/2026/release-notes')
    // Tomorrow, 9 AM.
    await dialog
      .getByLabel('Date')
      .fill(new Date(Date.now() + 86_400_000).toISOString().slice(0, 10))
    await dialog.getByLabel('Time').fill('09:00')
    // The preview shows the link the way Bluesky will: short.
    await see(
      dialog.locator('.pv-text'),
      'Hello from the browser test #wingpost example.com/notes/2026/r...',
    )
    await shot(page, '03-composer')
    await dialog.getByRole('button', { name: 'Schedule' }).click()
    await gone(dialog)
    await see(page.locator('.toast'), 'Scheduled for')
    await page
      .getByRole('button', { name: 'Next week' })
      .click()
      .catch(() => {})
    await page.getByRole('button', { name: 'Today' }).click()

    // Queue lists it; open and save as draft.
    await page.getByRole('button', { name: /^Queue/ }).click()
    await see(page.locator('.qrow'), 'Hello from the browser test')
    await shot(page, '04-queue')
    // A posting time for Bluesky shows under tomorrow as an open time.
    await page.getByRole('button', { name: 'Posting times' }).click()
    await page.getByRole('button', { name: 'Add time' }).click()
    await page.getByLabel(/^New time for/).fill('15:00')
    await page.getByRole('button', { name: 'Add', exact: true }).click()
    await see(page.locator('.qopen'), '3:00 PM')
    await page.getByRole('button', { name: 'Posting times' }).click()
    await page.locator('.qrow').first().click()
    await see(page.getByRole('dialog').getByRole('button', { name: 'Save draft' }))
    expect(await page.getByRole('dialog').getByLabel('Post text').inputValue()).toBe(
      'Hello from the browser test #wingpost https://example.com/notes/2026/release-notes',
    )
    await page.getByRole('dialog').getByRole('button', { name: 'Save draft' }).click()
    await page.getByRole('button', { name: /^Drafts/ }).click()
    await see(page.locator('.qrow'), 'Hello from the browser test')

    // Publish now from the composer, and it shows as published.
    await page.locator('.qrow').first().click()
    await page.getByRole('dialog').getByRole('button', { name: 'Publish now' }).click()
    await page.getByRole('button', { name: /^Published/ }).click()
    await see(page.locator('.qrow .ps-published'))
    expect(up.find((x) => x.path.endsWith('createRecord')).length).toBeGreaterThan(0)

    // Settings tabs render.
    await page.getByRole('button', { name: 'Settings' }).click()
    await shot(page, '05-settings-general')
    for (const tab of ['Channels', 'MCP', 'Access', 'Activity', 'Backup']) {
      await page.locator('.set-nav').getByRole('button', { name: tab }).click()
      await shot(page, `06-settings-${tab.toLowerCase()}`)
    }
    await page.locator('.set-nav').getByRole('button', { name: 'Access' }).click()
    await see(page.getByRole('button', { name: 'Make a code' }))
    await page.locator('.set-nav').getByRole('button', { name: 'Activity' }).click()
    await see(page.locator('.drow'), 'Laptop (Full)')
    await page.locator('.set-nav').getByRole('button', { name: 'MCP' }).click()
    await page.getByLabel('Token name').fill('Claude Desktop')
    await page.getByRole('button', { name: 'Create token' }).click()
    await see(page.locator('.newtok code'), 'wpt_')
    // Claude Desktop gets the token through env, so the config works on Windows too.
    await page.getByRole('button', { name: 'Claude Desktop', exact: true }).click()
    await see(page.locator('.snip-code'), '"Authorization:${AUTH_HEADER}"')
    await see(page.locator('.snip-code'), /"AUTH_HEADER": "Bearer wpt_/)
    await page.close()
  }, 90_000)

  test('a write session publishes but changes no settings', async () => {
    const page = track(await browser.newPage())
    await login(page, 'write', 'Desk')
    await see(page.locator('.scope-chip'), 'Write')
    await page.getByRole('button', { name: 'New post' }).first().click()
    await see(page.getByRole('button', { name: 'Publish now' }))
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Settings' }).click()
    await page.locator('.set-nav').getByRole('button', { name: 'MCP' }).click()
    await see(page.locator('.scope-note'), 'manage tokens up to Write')
    const opt = (scope: string) =>
      page.locator(`option[value="${scope}"]`).evaluate((o: HTMLOptionElement) => o.disabled)
    expect(await opt('write')).toBe(false)
    expect(await opt('full')).toBe(true)
    expect(await page.getByRole('switch', { name: 'Allow publish_now' }).isDisabled()).toBe(false)
    expect(await page.getByRole('switch', { name: 'Turn on the MCP server' }).isDisabled()).toBe(
      true,
    )
    await page.close()
  }, 90_000)

  test('a draft session manages MCP up to its own access', async () => {
    const page = track(await browser.newPage())
    await login(page, 'draft', 'Tablet')
    await page.getByRole('button', { name: 'Settings' }).click()
    await page.locator('.set-nav').getByRole('button', { name: 'MCP' }).click()
    await see(page.locator('.scope-note'), 'manage tokens up to Draft')
    expect(
      await page.locator('option[value="full"]').evaluate((o: HTMLOptionElement) => o.disabled),
    ).toBe(true)
    expect(await page.getByRole('switch', { name: 'Allow publish_now' }).isDisabled()).toBe(true)
    expect(await page.getByRole('switch', { name: 'Allow create_draft' }).isDisabled()).toBe(false)
    await page.getByLabel('Token name').fill('Notes app')
    await page.getByRole('button', { name: 'Create token' }).click()
    await see(page.locator('.newtok code'), 'wpt_')
    await shot(page, '06b-settings-mcp-draft')
    // Revoking the new token takes away the box that offers to copy it.
    await page
      .locator('.tok', { hasText: 'Notes app' })
      .getByRole('button', { name: 'Revoke' })
      .click()
    await page.getByRole('button', { name: 'Click again to revoke' }).click({ delay: 500 })
    await gone(page.locator('.newtok'))
    expect(await page.getByText(/wpt_/).count()).toBe(0)
    await page.close()
  })

  test('Copy says Copied only when it copied, even where the browser has no clipboard API', async () => {
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
    const ctx = await browser.newContext()
    // As on a plain-http address on a home network: no navigator.clipboard.
    await ctx.addInitScript(() =>
      Object.defineProperty(navigator, 'clipboard', { value: undefined }),
    )
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Home network')
    await page.goto(s.base + 'settings/mcp')
    const copy = page.locator('.mcp').getByRole('button', { name: 'Copy' }).first()
    await copy.click()
    await see(page.getByRole('button', { name: 'Copied' }))
    // When the old way fails too, it says so instead.
    await page.evaluate(() => {
      document.execCommand = () => false
    })
    await page.waitForTimeout(2600)
    await copy.click()
    await see(page.getByRole('button', { name: /Couldn’t copy/ }))
    await ctx.close()
  })

  test('a name that starts with an emoji shows the whole emoji as its picture', async () => {
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
    const page = track(await browser.newPage())
    await login(page, 'full', '🌿 Garden tablet')
    await page.goto(s.base + 'settings/access')
    const row = page.locator('.sess-row', { hasText: 'Garden tablet' })
    await see(row)
    expect(await row.locator('.av').textContent()).toBe('🌿')
    await page.close()
  })

  test('a phone signs in by scanning the code a computer shows, and the computer says so', async () => {
    const own = await startServer()
    try {
      const admin = await signIn(own, 'full', 'API')
      await admin.ok('settings.finishSetup')
      const desk = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
      const signedIn = async (code: string, page: Page) => {
        await page.goto(`${own.base}#code=${code}`)
        // Filled in from the link, and gone from the address.
        await see(page.getByText('Your one-time code is filled in.'))
        expect(await page.locator('#code-in').inputValue()).toBe(code)
        expect(page.url()).toBe(own.base)
        expect(await page.getByText('Run this on your server').count()).toBe(0)
        // An iPhone keeps a sign-in of its own for the Home Screen: said before the code is used.
        expect(await page.getByText('Want Wingpost on your Home Screen').count()).toBe(
          page === desk ? 0 : 1,
        )
        if (page !== desk) await shot(page, 'scanned')
        await page.getByRole('button', { name: 'Unlock workspace' }).click()
        await see(page.getByRole('heading', { name: 'Calendar' }))
      }
      await signedIn(await own.code('full', 'Desk'), desk)
      await desk.goto(`${own.base}settings/access`)
      const make = desk.getByRole('button', { name: 'Make a code' })
      await make.click()
      const shown = desk.locator('.new-code')
      // The server is only known by an address that opens nothing on a phone: no QR code then.
      await see(shown, 'Open this server on the device and enter the code.')
      expect(await shown.getByRole('img').count()).toBe(0)

      await admin.ok('settings.savePublicUrl', { url: 'https://post.example.com/' })
      // Asked for before the page knows the devices: those already here are not taken for a new one.
      const list = Promise.withResolvers<void>()
      await desk.route('**/access/sessions*', async (r) => {
        await list.promise
        await r.continue()
      })
      await desk.reload()
      await desk.getByRole('button', { name: 'Draft', exact: true }).click()
      await make.click()
      await see(shown, 'It gives Draft access and works once, for 10 minutes.')
      // The buttons under the list come with it, so it cannot push them away from under a click.
      expect(await desk.getByRole('button', { name: /^Sign out/ }).count()).toBe(0)
      list.resolve()
      await see(desk.locator('.sess-row', { hasText: 'Desk' }))
      const code = (await shown.locator('.new-code-n').textContent())!.replace(/\s/g, '')
      const qr = renderSVG(`https://post.example.com/#code=${code}`, { border: 2 })
      const drawn = (svg: string) => /<path[^>]* d="([^"]+)"/.exec(svg)?.[1]
      expect(drawn(await shown.locator('.qr').innerHTML())).toBe(drawn(qr))
      await shot(desk, 'new-code')

      const ctx = await browser.newContext({ ...devices['iPhone 13'] })
      const phone = await ctx.newPage()
      await signedIn(code, phone)
      await see(
        desk.locator('.card', { hasText: 'Sign in on another device' }),
        'on iPhone signed in.',
      )
      await gone(shown)
      await see(desk.locator('.sess-row', { hasText: 'on iPhone' }), 'Draft')
      // A phone signed in already is asked first, then has the new code's access.
      const more = await own.code('write', 'My phone')
      const again = await ctx.newPage()
      await again.goto(`${own.base}#code=${more}`)
      await see(again.getByText('This device is signed in already.'))
      await shot(again, 'signed-in-already')
      await again.getByRole('button', { name: 'Stay signed in as now' }).click()
      await see(again.getByRole('heading', { name: 'Calendar' }))
      await phone.goto('about:blank')
      await phone.goto(`${own.base}#code=${more}`)
      await phone.getByRole('button', { name: 'Unlock workspace' }).click()
      await see(phone.getByRole('heading', { name: 'Calendar' }))
      await desk.reload()
      await see(desk.locator('.sess-row', { hasText: 'My phone' }), 'Write')
      await gone(desk.locator('.sess-row', { hasText: 'on iPhone' }))
      // Scanned again, the code no longer works: it says so, and how to get another.
      const late = await (await browser.newContext({ ...devices['iPhone 13'] })).newPage()
      // Only Full access makes codes: any other session is shown the server's command.
      await signedIn(await own.code('write', 'Writer'), late)
      await late.goto(`${own.base}settings/access`)
      await see(late.locator('.cmdline code'), 'wingpost access-code --scope draft')
      expect(await late.getByRole('button', { name: 'Make a code' }).count()).toBe(0)
      await late.getByRole('button', { name: 'Sign out here' }).click()
      await see(late.locator('#code-in'))
      await late.goto(`${own.base}#code=${code}`)
      await late.getByRole('button', { name: 'Unlock workspace' }).click()
      await see(late.getByRole('alert'), 'That code is wrong or has expired.')
      await see(late.getByText('Run this on your server'))
      await late.context().close()
      await ctx.close()
    } finally {
      await own.stop()
    }
  })

  test('signing out, here or from another device, goes back to the sign-in screen', async () => {
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'read', 'Old phone')
    await see(page.getByRole('heading', { name: 'Calendar' }))
    // From another device, Revoke asks for a second click first.
    const desk = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(desk, 'full', 'Desk')
    await desk.goto(s.base + 'settings/access')
    const row = desk.locator('.sess-row', { hasText: 'Old phone' })
    await row.getByRole('button', { name: 'Revoke' }).click()
    // Its MCP tokens end with it, and the button says so.
    await row
      .getByRole('button', { name: 'Click again to sign it out and end its MCP tokens' })
      .click({ delay: 500 })
    await see(desk.locator('.toast, [role=status]'), 'Signed out Old phone')
    await page.getByRole('button', { name: /^Queue/ }).click()
    await see(page.locator('#code-in'))
    // With no connection it says so, and stays signed in rather than seeming signed out.
    await desk.context().setOffline(true)
    await desk.getByRole('button', { name: 'Sign out here' }).click()
    await see(desk.locator('.toast'), "Can't reach Wingpost")
    await desk.context().setOffline(false)
    // Signing out here does the same, and stays so after a reload.
    await desk.getByRole('button', { name: 'Sign out here' }).click()
    await see(desk.locator('#code-in'))
    await desk.reload()
    await see(desk.locator('#code-in'))
    await desk.close()
    await page.close()
  })

  test('notifications on a device follow its sign-in: off after signing out, back on after a sign-out elsewhere, and a subscription the browser replaces follows', async () => {
    const { ctx, sub } = await pushBrowser()
    const c = await signIn(s, 'full', 'Desk')
    await c.ok('settings.finishSetup')
    const page = track(await ctx.newPage())
    const sw = page.getByRole('switch', { name: 'Notifications on this device' })
    // Something every device hears (a failed post), seen first on the API's own device.
    await connectAll(c)
    await c.ok('push.subscribe', { endpoint: 'https://push.example/desk', keys: sub.keys })
    const pushed = async () => {
      up.fail['api.x.com/2/tweets'] = { status: 403, body: {}, method: 'POST', times: 1 }
      up.clear()
      const p = await c.ok('posts.save', { channels: ['x'], text: 'Fails', action: 'now' })
      await waitForPost(c, p.id, 'failed')
      await until(async () => up.find((x) => x.path === '/desk').length > 0)
      await c.ok('posts.remove', { id: p.id })
      return up.find((x) => x.path === '/this-browser').length
    }
    await login(page, 'full', 'Push laptop')
    await page.goto(s.base + 'settings/general')
    await sw.click()
    await see(page.locator('.card-h p'), 'This device gets a notification')
    expect(await pushed()).toBe(1)
    // Turned off with the switch, and on again.
    await sw.click()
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
    await page.goto(s.base + 'settings/general')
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
    await until(async () => (await pushed()) === 1)
    await page.goto(s.base + 'settings/general')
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
    expect(await pushed()).toBe(0)
    expect(up.find((x) => x.path === '/renewed')).toHaveLength(1)
    await c.ok('push.unsubscribe', { endpoint: 'https://push.example/renewed' })
    await c.ok('push.unsubscribe', { endpoint: 'https://push.example/desk' })
    await ctx.close()
  })

  test('on a slow line, a device signed in before opens without waiting for one answer after another', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const ctx = await browser.newContext()
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Slow phone')
    // Who you are is not answered until the workspace is asked for too.
    const asked = Promise.withResolvers<void>()
    await page.route('**/api/rpc/state', (r) => (asked.resolve(), r.continue()))
    await page.route('**/api/rpc/auth/me', async (r) => (await asked.promise, r.continue()))
    await page.goto(s.base)
    await see(page.getByRole('heading', { name: 'Calendar' }))
    // Signed out from another device meanwhile, it still goes to the sign-in screen.
    const { id } = (await c.ok<any[]>('access.sessions')).find((x) => x.name === 'Slow phone')
    await c.ok('access.revoke', { id })
    await page.reload()
    await see(page.locator('#code-in'))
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
      await page.goto(own.base + 'settings/general')
      await enter()
      const only = page.getByRole('switch', { name: 'Only when something goes wrong' })
      await see(page.getByRole('switch', { name: 'Notifications on this device' }))
      expect(await only.count()).toBe(0)
      await page.getByRole('switch', { name: 'Notifications on this device' }).click()
      await see(page.locator('.card-h p'), 'This device gets a notification for new replies')
      await only.click()
      await see(page.locator('.card-h p'), 'only when something goes wrong')
      const log = async () => (await c.ok<any[]>('audit.list')).map((x) => x.summary)
      await until(async () =>
        (await log()).includes('Set notifications to only when something goes wrong'),
      )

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
      await until(async () => (await only.getAttribute('aria-checked')) === 'true')
      expect(await lastPost()).toBe(0)
      up.fail['api.x.com/2/tweets'] = { status: 403, body: {}, method: 'POST', times: 1 }
      up.clear()
      await c.ok('posts.save', { channels: ['x'], text: 'Fails', action: 'now' })
      await until(async () => heard('/desk') === 1 && heard('/this-browser') === 1)
      // Everything again.
      await only.click()
      await see(page.locator('.card-h p'), 'This device gets a notification for new replies')
      await until(async () => (await log()).includes('Set notifications to everything'))
      expect(await lastPost()).toBe(1)
    } finally {
      await ctx.close()
      await own.stop()
    }
  })

  test('a failed post offers to set up its channel only to Full access, who can', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectLinkedIn(api)
    await api.ok('settings.finishSetup')
    const p = await api.ok('posts.save', {
      channels: ['linkedin'],
      text: 'Lost its account',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 1500),
    })
    await api.ok('channels.disconnect', { id: 'linkedin' })
    await waitForPost(api, p.id, 'failed')
    const offered = async (scope: Scope) => {
      const page = track(await browser.newPage())
      await login(page, scope, `Setup ${scope}`)
      await page.goto(s.base + 'queue?filter=failed')
      await page.locator('.qrow', { hasText: 'Lost its account' }).click()
      await see(page.locator('.fail-box'))
      const n = await page.getByRole('button', { name: 'Set up LinkedIn' }).count()
      await page.close()
      return n
    }
    expect(await offered('write')).toBe(0)
    expect(await offered('full')).toBe(1)
    await api.ok('channels.remove', { id: 'linkedin' })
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
        const e = new (self as any).PushEvent('push', { data: JSON.stringify({ title, tag }) })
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

  test('a device subscribed for an old server key (before a restore) is subscribed again, and a test that reaches nothing says so', async () => {
    const { ctx } = await pushBrowser()
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Restored laptop')
    // This browser holds a subscription made for another key.
    await page.evaluate(() => localStorage.setItem('fake-push', JSON.stringify([4, 1, 2, 3])))
    await page.goto(s.base + 'settings/general')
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
    await page.goto(s.base + 'settings/general')
    await see(page.getByText('add Wingpost to your Home Screen', { exact: false }))
    await ctx.close()
    // At a plain-http address on the home network, notifications need https, whatever the browser.
    const lan = await chromium.launch({
      args: ['--host-resolver-rules=MAP wingpost.lan 127.0.0.1'],
    })
    try {
      const at = track(await lan.newPage())
      const base = `http://wingpost.lan:${s.port}/`
      await at.goto(base)
      await at.locator('#code-in').fill(await s.code('full', 'Home network'))
      await at.getByRole('button', { name: 'Unlock workspace' }).click()
      await gone(at.locator('#code-in'))
      await at.goto(base + 'settings/general')
      await see(at.getByText('Notifications need this server’s https address.'))
    } finally {
      await lan.close()
    }
  })

  test('a tab left on the sign-in screen opens the app once signed in in another tab', async () => {
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
    const ctx = await browser.newContext()
    const a = track(await ctx.newPage())
    await a.goto(s.base)
    await see(a.locator('#code-in'))
    const b = track(await ctx.newPage())
    await login(b, 'full', 'Tab B')
    await a.bringToFront()
    await a.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
    await see(a.getByRole('heading', { name: 'Calendar' }))
    await ctx.close()
  })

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

  test('a read-only session sees everything but cannot change it', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Seen by a reader', action: 'now' })
    await waitForPost(c, p.id, 'published')
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'read', 'Viewer')
    await see(page.locator('.scope-chip'), 'Read')
    await see(page.getByRole('heading', { name: 'Calendar' }))
    expect(await page.getByRole('button', { name: 'New post', exact: true }).count()).toBe(0)
    await page.getByRole('button', { name: /^Queue/ }).click()
    await page.getByRole('button', { name: /^Published/ }).click()
    await page.locator('.qrow', { hasText: 'Seen by a reader' }).click()
    await see(page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }))
    expect(
      await page.getByRole('dialog').getByRole('button', { name: 'Publish now' }).count(),
    ).toBe(0)
    await page.keyboard.press('Escape')
    await page.close()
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
      ...['general', 'channels', 'mcp', 'access', 'activity', 'backup'].map((t) => `settings/${t}`),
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
    await see(page.getByRole('alert'), 'is not set up yet')
    expect(await cut()).toEqual([])
    await page.goto(new URL('settings/channels', s.base).toString())
    await see(page.locator('.prow-name'))
    expect(await cut()).toEqual([])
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

  test('an address with a slash too many still opens the app', async () => {
    const page = track(await browser.newPage())
    await login(page, 'read', 'Typed')
    await see(page.locator('.e-nav'))
    await page.goto(`${s.base}//queue?filter=failed`)
    await see(page.locator('.e-nav'))
    expect(page.url()).toBe(`${s.base}queue?filter=failed`)
    await page.close()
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
    await page.getByRole('button', { name: /^Inbox/ }).click()
    await page.locator('.th', { hasText: 'Hello from the side' }).click()
    await until(async () => (await inView(page.locator('.ib-head'))) > 40)
    await page.getByRole('button', { name: 'Media' }).click()
    const file = page.locator('.mtile', { hasText: 'side.png' })
    await file.click()
    await until(async () => (await inView(page.locator('.med-prev'))) > 100)
    await file.click()
    await until(async () => (await inView(page.locator('.med-prev'))) > 100)
    // On a tablet the Settings tabs sit in one row, not a column over the page.
    await page.setViewportSize({ width: 768, height: 1024 })
    await page.getByRole('button', { name: 'Settings' }).click()
    await see(page.locator('.set-body .card'))
    expect((await page.locator('.set-nav').boundingBox())!.height).toBeLessThan(60)
    await page.close()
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
    const tab = page.locator('.set-nav').getByRole('button', { name: 'Backup' })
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

  test("a post's unsaved words survive closing the composer by accident", async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } })
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Desk')
    const open = async () => {
      await page.getByRole('button', { name: 'New post', exact: true }).click()
      await see(page.locator('#cm-text'))
    }
    await uploadPng(c, 'kept.png')
    await open()
    await page.locator('#cm-text').fill('Half a thought about release notes')
    // A file from the library comes back with the words.
    await page.getByRole('dialog').getByRole('button', { name: 'Library' }).click()
    // Named for a screen reader.
    const lib = page.getByRole('dialog').getByRole('group', { name: 'Media library' })
    await lib.locator('.lib-item', { hasText: 'kept.png' }).first().click()
    await see(page.locator('.mname'), 'kept.png')
    await page.keyboard.press('Escape')
    await gone(page.getByRole('dialog'))
    await page.reload()
    await open()
    expect(await page.locator('#cm-text').inputValue()).toBe('Half a thought about release notes')
    await see(page.getByText('Restored your unsent post'))
    await see(page.locator('.mname'), 'kept.png')
    await page.getByRole('dialog').getByRole('button', { name: 'Save draft' }).click()
    await gone(page.getByRole('dialog'))
    await open()
    expect(await page.locator('#cm-text').inputValue()).toBe('')
    // Text written for one channel only comes back too.
    const tab = page.getByRole('dialog').locator('.ctabs .ctab').nth(1)
    await tab.click()
    await page.locator('#cm-text').fill('Only for this channel')
    await page.keyboard.press('Escape')
    await gone(page.getByRole('dialog'))
    await page.reload()
    await open()
    await page.getByRole('dialog').locator('.ctabs .ctab').nth(1).click()
    expect(await page.locator('#cm-text').inputValue()).toBe('Only for this channel')
    await page.keyboard.press('Escape')
    await gone(page.getByRole('dialog'))
    await page.evaluate(() => localStorage.clear())
    await page.reload()
    // Changes to a saved draft come back too, until they are saved.
    await page.getByRole('button', { name: /^Queue/ }).click()
    await page.getByRole('button', { name: /^Drafts/ }).click()
    const draft = page.locator('.qrow', { hasText: 'Half a thought' })
    await draft.click()
    await page.locator('#cm-text').fill('A whole thought about release notes')
    await page.keyboard.press('Escape')
    await gone(page.getByRole('dialog'))
    await page.reload()
    await draft.click()
    expect(await page.locator('#cm-text').inputValue()).toBe('A whole thought about release notes')
    await see(page.getByText('Restored your unsaved changes'))
    await page.getByRole('dialog').getByRole('button', { name: 'Save draft' }).click()
    await gone(page.getByRole('dialog'))
    // Toasts wait while the pointer is on them.
    await page.mouse.move(0, 0)
    await gone(page.getByText('Restored your unsaved changes'))
    await page.locator('.qrow', { hasText: 'A whole thought' }).click()
    await see(page.locator('#cm-text'))
    expect(await page.getByText('Restored your unsaved changes').count()).toBe(0)
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click()
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Click again to delete' })
      .click({ delay: 500 })
    await gone(page.getByRole('dialog'))
    // A post that goes out meanwhile shows the words that went out, not the ones left unsaved.
    const soon = await c.ok('posts.save', {
      channels: ['x'],
      text: 'What went out',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 6000),
    })
    await page.goto(`${s.base}?post=${soon.id}`)
    await see(page.getByRole('dialog').getByRole('heading', { name: 'Edit post' }))
    await page.locator('#cm-text').fill('Words I never sent')
    await page.keyboard.press('Escape')
    await gone(page.getByRole('dialog'))
    await waitForPost(c, soon.id, 'published')
    await page.goto(`${s.base}?post=${soon.id}`)
    await see(page.getByRole('dialog').getByRole('heading', { name: 'Published post' }))
    expect(await page.locator('#cm-text').inputValue()).toBe('What went out')
    await ctx.close()
  })

  test("the composer opens clean, lists every problem with a post, and drops a failed save's reason once it is fixed", async () => {
    const c = await signIn(s, 'full', 'API')
    // The first test set up Bluesky in the browser; on its own this test adds it.
    if (!(await c.ok<any[]>('channels.list')).some((x) => x.id === 'bluesky'))
      await c.ok('channels.add', { platform: 'bluesky' })
    await c.ok('channels.saveKeys', {
      id: 'bluesky',
      keys: { handle: 'me.bsky.social', appPassword: 'app-pass-1234' },
    })
    await c.ok('channels.test', { id: 'bluesky' })
    await c.ok('settings.finishSetup')
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } })
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Desk')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    // A new post opens without a list of what is missing.
    await page.waitForTimeout(1000)
    expect(await dialog.getByRole('alert').count()).toBe(0)
    await dialog.getByLabel('Post text').fill('a'.repeat(310))
    await dialog.getByRole('button', { name: 'Add to thread' }).click()
    await dialog.getByLabel('Thread post 2').fill('b'.repeat(320))
    const alert = dialog.getByRole('alert')
    await see(alert, 'The Bluesky version is 10 characters too long.')
    await see(alert, 'Thread post 2 is 20 characters too long for Bluesky.')
    // A failed save says why until the post or its time is changed.
    await dialog.getByLabel('Post text').fill('Short')
    await dialog.getByLabel('Thread post 2').fill('Fine')
    await gone(alert)
    await dialog.getByLabel('Date').fill('2025-01-01')
    await dialog.getByRole('button', { name: 'Schedule' }).click()
    await see(alert, 'That time is in the past.')
    await dialog.getByLabel('Date').fill(`${new Date().getFullYear() + 1}-06-01`)
    await gone(alert)
    // An empty part is left out, so the parts are numbered as they will go out.
    await dialog.getByRole('button', { name: 'Add to thread' }).click()
    // A new part is numbered as the next one.
    expect(await dialog.locator('.tnum').last().textContent()).toBe('3/3')
    await dialog.getByLabel('Thread post 2').fill('')
    await dialog.locator('.tp-text').nth(1).fill('b'.repeat(320))
    await see(alert, 'Thread post 2 is 20 characters too long for Bluesky.')
    expect(await dialog.locator('.tnum').last().textContent()).toBe('2/2')
    // The part named in the problem is the one labelled with that number, and the empty one says so.
    const long = dialog.getByLabel('Thread post 2', { exact: true })
    expect(await long.inputValue()).toBe('b'.repeat(320))
    await see(dialog.getByRole('button', { name: 'Remove post 2 (empty)' }))
    await ctx.close()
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
      const p = await c.ok('posts.save', { channels: [], text: 'From long ago', action: 'draft' })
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
      expect(wrong).toEqual([])
    } finally {
      await page.close()
    }
  })

  test('when a sign-in page in front of Wingpost ends its session, the open app offers to sign in there again', async () => {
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

  test('an app or sign-in screen left open while the public URL moves elsewhere goes to the new address', async () => {
    const fresh = await startServer({ upstream: up.url })
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    try {
      await (await signIn(fresh)).ok('settings.finishSetup')
      const app = track(await ctx.newPage())
      await app.goto(fresh.base + 'settings/general')
      await app.locator('#code-in').fill(await fresh.code('full', 'Phone'))
      await app.getByRole('button', { name: 'Unlock workspace' }).click()
      await see(app.getByRole('button', { name: 'Save changes' }))
      const signing = track(await browser.newPage())
      await signing.goto(fresh.base)
      await see(signing.locator('#code-in'))
      // As behind a proxy at a sub-path: docker exec wingpost wingpost url …/wp
      expect((await fresh.cli('url', fresh.base + 'wp')).code).toBe(0)
      await app.getByRole('button', { name: 'Save changes' }).click()
      await app.waitForURL(`${fresh.base}wp/`)
      await see(app.getByRole('heading', { name: 'Calendar' }))
      await signing.locator('#code-in').fill(await fresh.code('full', 'Tablet'))
      await signing.getByRole('button', { name: 'Unlock workspace' }).click()
      await signing.waitForURL(`${fresh.base}wp/`)
      await signing.locator('#code-in').fill(await fresh.code('full', 'Tablet'))
      await signing.getByRole('button', { name: 'Unlock workspace' }).click()
      await see(signing.getByRole('heading', { name: 'Calendar' }))
      await signing.close()
      // And back to the root: the app open at /wp/ follows too.
      expect((await fresh.cli('url', fresh.base)).code).toBe(0)
      await app
        .getByRole('button', { name: /^Queue/ })
        .first()
        .click()
      await app.waitForURL(fresh.base)
      await see(app.getByRole('heading', { name: 'Calendar' }))
    } finally {
      await ctx.close()
      await fresh.stop()
    }
  })

  test('moving the app from a sub-path to the root keeps this device signed in', async () => {
    const fresh = await startServer({ upstream: up.url })
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    try {
      const c = await signIn(fresh, 'full', 'API')
      await c.ok('settings.finishSetup')
      await c.ok('settings.savePublicUrl', { url: `${fresh.base}wp/` })
      await page.goto(`${fresh.base}wp/settings/general`)
      await page.locator('#code-in').fill(await fresh.code('full', 'Laptop'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      await page.locator('#public-url').fill(fresh.base)
      await see(page.locator('.fhelp'), 'At another path, your other devices sign in again.')
      await page.getByRole('button', { name: 'Save', exact: true }).click()
      await page.waitForURL(fresh.base)
      await see(page.getByRole('heading', { name: 'Calendar' }))
    } finally {
      await page.close()
      await fresh.stop()
    }
  })

  test('after the server restarts (an upgrade, a restore), the next tab you open loads the app again', async () => {
    const one = await startServer({ upstream: up.url })
    const page = track(await browser.newPage())
    let two: Server | undefined
    try {
      await (await signIn(one, 'full', 'API')).ok('settings.finishSetup')
      await page.goto(one.base)
      await page.locator('#code-in').fill(await one.code('full', 'Open tab'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      await see(page.getByRole('heading', { name: 'Calendar' }))
      // Did the page stay as it was through two moves (true), or load again (false)? Either move
      // may be the one that loads it, depending on when the server's answer arrives.
      const stays = async () => {
        await page.evaluate(() => ((window as any).still = true))
        await page
          .getByRole('button', { name: /^Queue/ })
          .first()
          .click()
        await see(page.getByRole('heading', { name: 'Queue' }))
        await page.getByRole('button', { name: 'Calendar' }).first().click()
        await see(page.getByRole('heading', { name: 'Calendar' }))
        return page.evaluate(() => (window as any).still === true)
      }
      expect(await stays()).toBe(true)
      await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined))
      await one.stop()
      two = await startServer({ upstream: up.url, dataDir: one.dataDir, port: one.port })
      // Coming back to the tab asks the server again; then a tab loads the page from it.
      await until(async () => {
        await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
        return !(await stays())
      })
      expect(await stays()).toBe(true)
      // Opened while the server is down for an upgrade, the app is the copy kept for offline use:
      // once the new server answers, a tab loads the page from it too.
      await two.stop()
      await page.reload()
      await see(page.getByRole('heading', { name: 'Can’t reach Wingpost' }))
      two = await startServer({ upstream: up.url, dataDir: one.dataDir, port: one.port })
      await page.getByRole('heading', { name: 'Calendar' }).waitFor({ timeout: 20_000 })
      expect(await stays()).toBe(false)
    } finally {
      await page.close()
      await (two ?? one).stop()
    }
  })

  test('an action with no connection says the server cannot be reached', async () => {
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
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
    await ctx.close()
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
        .getByRole('button', { name: /^Queue/ })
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
        .getByRole('button', { name: /^Inbox/ })
        .first()
        .click()
      await page.locator('.th', { hasText: 'Back question' }).click()
      await page.locator('#reply-in').fill('A long answer')
      await page
        .getByRole('button', { name: /^Queue/ })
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
    for (const tab of ['general', 'channels', 'mcp', 'access', 'activity', 'backup'])
      screens.push(`settings/${tab}`)
    const found: string[] = []
    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
    ]) {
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
    await c.ok('channels.remove', { id: fresh.id })
    delete up.fail['api.x.com/2/tweets/']
    await c.ok('posts.remove', { id: stuck.id })
    expect(found).toEqual([])
  })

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
    // Off, it keeps an edge to be seen by.
    expect(await on.evaluate((e) => getComputedStyle(e).borderTopWidth)).toBe('1px')
    await on.click()
    await until(async () => (await back(on)) === lit)
    await ctx.close()
  })

  test('no errors in the browser console', () => {
    expect(errors).toEqual([])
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
})

describe('first-run setup, signing in and the installed app', () => {
  const hidden = (l: Locator, ms = T) => l.first().waitFor({ state: 'hidden', timeout: ms })

  async function unlock(page: Page, server: Server, at = server.base) {
    await page.goto(at)
    await page.locator('#code-in').fill(await server.code('full', 'Laptop'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await hidden(page.locator('#code-in'))
  }

  let s: Server, browser: Browser
  beforeAll(async () => {
    s = await startServer()
    browser = await chromium.launch()
  })
  afterAll(async () => {
    await browser?.close()
    await s.stop()
  })

  describe('first-run setup', () => {
    test('on Setup, an account list that cannot load says Wingpost cannot be reached', async () => {
      const fresh = await startServer()
      const page = await browser.newPage()
      try {
        // The connection drops just after signing in: the app state arrives, the account list does not.
        await page.route('**/api/rpc/channels/**', (r) => r.abort('connectionrefused'))
        await unlock(page, fresh)
        await see(page.getByRole('heading', { name: 'Where do you post?' }))
        // Elsewhere in the app the strip says so; here the page just stays empty.
        await see(page.getByRole('status').filter({ hasText: "Can't reach Wingpost" }))
      } finally {
        await page.close()
        await fresh.stop()
      }
    })

    test('Setup finished on a second device that still showed it is not logged as finished twice', async () => {
      const fresh = await startServer()
      try {
        const laptop = await signIn(fresh, 'full', 'Laptop')
        const phone = await signIn(fresh, 'full', 'Phone')
        await laptop.ok('settings.finishSetup', { timezone: 'Europe/Paris' })
        // The phone still shows Setup; Skip for now there changes nothing.
        await phone.ok('settings.finishSetup', { timezone: 'Europe/Paris' })
        const log = await laptop.ok<any[]>('audit.list', { action: 'settings.setup' })
        expect(log.map((e) => e.summary)).toEqual(['Finished setup (time zone Europe/Paris)'])
      } finally {
        await fresh.stop()
      }
    })

    test('Setup finished first without a time zone still takes the browser’s from a second device', async () => {
      const fresh = await startServer()
      try {
        const agent = await signIn(fresh, 'full', 'Agent')
        const phone = await signIn(fresh, 'full', 'Phone')
        await agent.ok('settings.finishSetup')
        await phone.ok('settings.finishSetup', { timezone: 'Asia/Saigon' })
        expect((await phone.ok('state')).general.timezone).toBe('Asia/Saigon')
        const log = await phone.ok<any[]>('audit.list', { q: 'time zone' })
        expect(log.map((e) => e.summary)).toContain('Time zone set to Asia/Saigon')
      } finally {
        await fresh.stop()
      }
    })
  })

  test('in Safari, which does not focus a clicked button: Save on Setup says it saved, "Click again" goes when you click elsewhere, and after Send you can type on', async () => {
    const fresh = await startServer({ upstream: up.url })
    const page = await browser.newPage()
    await page.addInitScript(() =>
      addEventListener('mousedown', (e) => {
        if (e.defaultPrevented || !(e.target as Element).closest('button')) return
        e.preventDefault()
        ;(document.activeElement as HTMLElement).blur()
      }),
    )
    try {
      await unlock(page, fresh)
      await see(page.getByRole('heading', { name: 'Where do you post?' }))
      await page.locator('#public-url').fill('https://post.example.com')
      await page.getByRole('button', { name: 'Save' }).click()
      await see(page.locator('.toast'), 'Public URL saved')

      const c = await signIn(fresh, 'full', 'API')
      await c.ok('settings.finishSetup')
      await connectAll(c)
      const p = await c.ok('posts.save', { channels: ['x'], text: 'Out now', action: 'now' })
      const conv = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
      up.state.xMentions = [
        {
          id: '985',
          text: 'Is it out?',
          author_id: '7',
          conversation_id: conv,
          created_at: new Date().toISOString(),
        },
      ]
      await c.ok('inbox.sync')
      await page.goto(fresh.base + 'inbox')
      await see(page.locator('.ib-pane .bubble'), 'Is it out?')
      await page.locator('#reply-in').fill('Yes')
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      await see(page.locator('.toast'), 'Reply sent')
      await page.keyboard.type('And more')
      await until(async () => (await page.locator('#reply-in').inputValue()) === 'And more')

      await page.goto(fresh.base + 'settings/mcp')
      await page.getByLabel('Token name').fill('Notes app')
      await page.getByRole('button', { name: 'Create token' }).click()
      await page.getByRole('button', { name: 'Revoke' }).click()
      await see(page.getByRole('button', { name: 'Click again to revoke' }))
      await page.getByLabel('Token name').click()
      await page
        .getByRole('button', { name: 'Click again to revoke' })
        .waitFor({ state: 'hidden', timeout: 2000 })
    } finally {
      await page.close()
      await fresh.stop()
    }
  })

  describe('signing in', () => {
    test('after a wrong code sent with the keyboard, focus stays on the sign-in form', async () => {
      const page = await browser.newPage()
      try {
        await page.goto(s.base)
        await page.locator('#code-in').fill('ZZZZZZ')
        await page.keyboard.press('Tab')
        await page.keyboard.press('Enter')
        await see(page.locator('.err'), 'That code is wrong')
        // Focus fell to the page: a keyboard or screen reader user starts over from the top.
        const inForm = await page.evaluate(() => !!document.activeElement?.closest('.codeform'))
        expect(inForm).toBe(true)
      } finally {
        await page.close()
      }
    })
  })

  describe('the installed app', () => {
    test('opened at its sub-path typed without the last slash, notifications can be turned on', async () => {
      const sub = await startServer({ path: '/wp' })
      const ctx = await browser.newContext()
      // Headless Chromium has no push service: a stand-in.
      const keys = {
        p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
        auth: 'YWJjZGVmZ2hpamtsbW5vcA',
      }
      await ctx.addInitScript((k) => {
        const sub = {
          endpoint: 'https://push.example/this-browser',
          options: {},
          toJSON: () => ({ endpoint: 'https://push.example/this-browser', keys: k }),
          unsubscribe: async () => true,
        }
        let made = false
        Object.defineProperty(Notification, 'permission', { get: () => 'granted' })
        Notification.requestPermission = async () => 'granted'
        PushManager.prototype.getSubscription = async () => (made ? (sub as any) : null)
        PushManager.prototype.subscribe = async () => ((made = true), sub as any)
      }, keys)
      try {
        await (await signIn(sub)).ok('settings.finishSetup')
        const page = await ctx.newPage()
        // http://host/wp, as people type it.
        await unlock(page, sub, sub.base.replace(/\/$/, ''))
        await see(page.getByRole('heading', { name: 'Calendar' }))
        await page
          .getByRole('button', { name: /^Settings/ })
          .first()
          .click()
        await page.getByRole('switch', { name: 'Notifications on this device' }).click()
        // The page at /wp is outside the service worker's scope (/wp/): it waits for ever.
        await see(page.locator('.card-h p'), 'This device gets a notification')
      } finally {
        await ctx.close()
        await sub.stop()
      }
    })

    test('the strip that says Wingpost cannot be reached stays while it tries again, and goes away by itself once the server answers', async () => {
      await (await signIn(s)).ok('settings.finishSetup')
      const ctx = await browser.newContext()
      const page = await ctx.newPage()
      try {
        await unlock(page, s, s.base + 'settings/general')
        await see(page.getByRole('heading', { name: 'Settings' }))
        // The server restarts (an upgrade) while the phone stays online.
        await page.route('**/api/rpc/**', (r) => r.abort('connectionrefused'))
        await page.getByRole('button', { name: 'MCP', exact: true }).click()
        const bar = page.locator('.fail-bar', { hasText: "Can't reach Wingpost" })
        await see(bar)
        await page.waitForRequest('**/api/rpc/**')
        await Bun.sleep(500)
        expect(await bar.count()).toBe(1)
        await page.unroute('**/api/rpc/**')
        await hidden(bar, 40_000)
      } finally {
        await ctx.close()
      }
    })
  })
})

describe('the app at an unusual address', () => {
  async function unlock(page: Page, server: Server, at: string) {
    await page.goto(at)
    await page.locator('#code-in').fill(await server.code('full', 'Laptop'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await page.locator('#code-in').waitFor({ state: 'hidden', timeout: T })
  }

  test('at a sub-path with an & in it, the app still opens offline after the first visit', async () => {
    const s = await startServer({ path: '/r&d' })
    const ctx = await browser.newContext()
    try {
      await (await signIn(s)).ok('settings.finishSetup')
      const page = await ctx.newPage()
      await unlock(page, s, s.base)
      await page.getByRole('heading', { name: 'Calendar' }).first().waitFor({ timeout: T })
      await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined))
      await Bun.sleep(1000)
      await (await ctx.newCDPSession(page)).send('Network.clearBrowserCache')
      await ctx.setOffline(true)
      await page.reload().catch(() => {})
      await page
        .getByRole('heading', { name: 'Can’t reach Wingpost' })
        .first()
        .waitFor({ timeout: T })
    } finally {
      await ctx.close()
      await s.stop()
    }
  })

  test('opened at a .localhost address, notifications can be turned on', async () => {
    const s = await startServer()
    const ctx = await browser.newContext()
    // Headless Chromium has no push service: a stand-in.
    const keys = {
      p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
      auth: 'YWJjZGVmZ2hpamtsbW5vcA',
    }
    await ctx.addInitScript((k) => {
      const sub = {
        endpoint: 'https://push.example/this-browser',
        options: {},
        toJSON: () => ({ endpoint: 'https://push.example/this-browser', keys: k }),
        unsubscribe: async () => true,
      }
      let made = false
      Object.defineProperty(Notification, 'permission', { get: () => 'granted' })
      Notification.requestPermission = async () => 'granted'
      PushManager.prototype.getSubscription = async () => (made ? (sub as any) : null)
      PushManager.prototype.subscribe = async () => ((made = true), sub as any)
    }, keys)
    try {
      // A secure address to the browser, like localhost: it may show notifications.
      const at = `http://wingpost.localhost:${s.port}/`
      const c = await signIn(s)
      await c.ok('settings.finishSetup')
      await c.ok('settings.savePublicUrl', { url: at })
      const page = await ctx.newPage()
      await unlock(page, s, at + 'settings/general')
      expect(await page.evaluate(() => isSecureContext)).toBe(true)
      await page.getByRole('switch', { name: 'Notifications on this device' }).click()
      await page
        .locator('.card-h p', { hasText: 'This device gets a notification' })
        .first()
        .waitFor({ timeout: T })
    } finally {
      await ctx.close()
      await s.stop()
    }
  })
})
