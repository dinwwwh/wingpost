// Browser end-to-end tests: the real server and the built web app, driven in Chromium.
// Set SHOTS=<dir> to save screenshots of each screen (desktop and phone).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createECDH } from 'node:crypto'

import { type Browser, chromium, devices, type Locator, type Page } from 'playwright'

import { type Scope, SCOPE_LABEL } from '../src/core/scopes'
import {
  type Client,
  connectAll,
  connectLinkedIn,
  connectMastodon,
  connectTelegram,
  connectZernio,
  cutOff,
  freePort,
  mp4,
  nextClockChange,
  PNG,
  type Server,
  serverDb,
  signIn,
  signInOn,
  startServer,
  until,
  upload,
  uploadPng,
  waitForPost,
  yearLike,
} from './harness'
import { startS3, startUpstream } from './upstream'

let s: Server, up: ReturnType<typeof startUpstream>, browser: Browser
const errors: string[] = []
const shot = async (page: Page, name: string) => {
  if (process.env.SHOTS)
    await page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true })
}
const track = (page: Page) => {
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text())
  })
  return page
}

// bun:test has no web-first assertions, so wait explicitly.
const T = 10_000
const see = (l: Locator, text?: string | RegExp) =>
  (text ? l.filter({ hasText: text }) : l).first().waitFor({ timeout: T })
// Hidden, and a closed dialog's Back step done (a page load during it is cut off).
const gone = async (l: Locator) => {
  await l.first().waitFor({ state: 'hidden', timeout: T })
  await l
    .page()
    .waitForFunction(
      () => !history.state?.dialog || document.querySelector('dialog[open], [role=dialog]'),
      null,
      { timeout: T },
    )
}

async function login(page: Page, scope: Scope, name: string) {
  await page.goto(s.base)
  await page
    .getByRole('button', {
      name: SCOPE_LABEL[scope],
      exact: true,
    })
    .click()
  // As copied from the terminal: the whole line the CLI prints, spaces and all.
  const code = await s.code(scope, name)
  await page.locator('#code-in').fill(`  ${code.slice(0, 3)} ${code.slice(3)}  `)
  await page.getByRole('button', { name: 'Unlock workspace' }).click()
  // Signed in once the code screen is gone; a page.goto before then would land signed out.
  await gone(page.locator('#code-in'))
}

beforeAll(async () => {
  up = startUpstream()
  s = await startServer({ upstream: up.url })
  browser = await chromium.launch()
})
afterAll(async () => {
  await browser?.close()
  await s.stop()
  void up.stop()
})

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

describe('web app', () => {
  test('the app page runs only its own scripts and cannot be framed', async () => {
    const csp = (await fetch(s.base)).headers.get('content-security-policy') ?? ''
    expect(csp).toMatch(/^default-src 'self';/)
    expect(csp).not.toContain('script-src') // so scripts fall back to default-src 'self'
    expect(csp).toContain("frame-ancestors 'none'")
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
    let down = true
    await ctx.route('**/*', (r) =>
      down
        ? r.fulfill({ status: 502, contentType: 'text/html', body: '<h1>502 Bad Gateway</h1>' })
        : r.continue(),
    )
    await page.reload()
    await see(away)
    down = false
    await see(page.getByRole('heading', { name: 'Where do you post?' }))
    await ctx.close()
  }, 30_000)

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
    }, 60_000)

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
    }, 60_000)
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
    await page.locator('.add-plats').getByRole('button', { name: 'Bluesky' }).click()
    await see(page.locator('.stp-t').first(), 'Create an app password')
    // Setup says what to allow and what to leave off.
    await see(page.locator('.perm'), 'An app password')
    await see(
      page.locator('.perm', { hasText: 'Allow access to your direct messages' }),
      'Leave off',
    )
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
    await see(
      page.locator('.cmdline code'),
      /^docker exec -it wingpost wingpost access-code --scope draft/,
    )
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
    await page.getByRole('button', { name: 'Click again to revoke' }).click()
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
  }, 30_000)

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
      .click()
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
  }, 30_000)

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
  }, 30_000)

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
  }, 40_000)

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
  }, 30_000)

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
  }, 30_000)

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
  }, 30_000)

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
  }, 30_000)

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
  }, 30_000)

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
  }, 30_000)

  test('inbox, media and analytics show real data', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const m = await uploadPng(c, 'cover.png', '')
    const p = await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Analytics day',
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
    await page.getByRole('button', { name: /^Inbox/ }).click()
    await see(page.locator('.th'), 'Xavier')
    await see(page.locator('.th', { hasText: 'Xavier' }).locator('.th-time'), /^1 hour ago$/)
    // A reply says when it is close to the channel's limit, and can't be sent past it.
    const box = page.locator('#reply-in')
    await box.fill('a'.repeat(281))
    await see(page.locator('.reply-left'), /^1 over$/)
    expect(await page.getByRole('button', { name: 'Send' }).isDisabled()).toBe(true)
    // Enter sends; Shift+Enter starts a new line.
    await box.fill('Thanks!')
    await box.press('Shift+Enter')
    await box.pressSequentially('See you')
    await box.press('Enter')
    await see(page.locator('.msg-me'), 'See you')
    expect(await page.locator('.msg-me .bubble').last().textContent()).toBe('Thanks!\nSee you')
    await shot(page, '07-inbox')
    await page.getByRole('button', { name: 'Media' }).click()
    await see(page.locator('.mtile'), 'cover.png')
    await page.locator('.mtile').first().click()
    await shot(page, '08-media')
    await page.getByRole('button', { name: 'Analytics' }).click()
    await see(page.locator('.kpi').nth(1), '500')
    await shot(page, '09-analytics')
    await page.setViewportSize({ width: 390, height: 844 })
    await see(page.locator('.kpi').nth(1), '500')
    await shot(page, '09b-phone-analytics')
    await page.close()
  }, 60_000)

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

  test('a new post starts in its text, and closing it puts focus back on New post', async () => {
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

  test('alt text typed in Media is saved when you go Back', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const m = await uploadPng(c, 'back.png', '')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Alt')
    await page.goto(s.base + 'calendar')
    await page.getByRole('button', { name: 'Media' }).click()
    await page.locator('.mtile', { hasText: 'back.png' }).click()
    await page.getByLabel('Alt text').fill('A blue square')
    await page.goBack()
    await until(
      async () =>
        (await c.ok('media.list')).items.find((x: any) => x.id === m.id).alt === 'A blue square',
    )
    await c.ok('media.remove', { id: m.id })
    await page.close()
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
  }, 30_000)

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
      await page.mouse.wheel(0, 5000)
      // Wait until the scroll reaches the end: the post on a computer, the whole sheet on a phone.
      await until(() =>
        page.evaluate(() =>
          [...document.querySelectorAll('.cm-dialog, .cm-body')].some(
            (e) => e.scrollTop > 0 && e.scrollTop + e.clientHeight >= e.scrollHeight - 1,
          ),
        ),
      )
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
  }, 30_000)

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
  }, 30_000)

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
  }, 30_000)

  test('between a phone and a laptop, the top bar fits, with New post in view', async () => {
    // A Draft session has the widest bar: its access label as well as New post.
    const page = track(await browser.newPage({ viewport: { width: 1024, height: 700 } }))
    await login(page, 'draft', 'Tablet')
    for (const width of [641, 700, 768, 834, 900, 1000]) {
      await page.setViewportSize({ width, height: 700 })
      await see(page.getByRole('button', { name: 'New post', exact: true }))
      expect({ width, cut: await cutOff(page, width) }).toEqual({ width, cut: [] })
    }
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
  }, 30_000)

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
    await page.getByRole('button', { name: /^Inbox/ }).click()
    await see(page.locator('.ib-pane'), 'First to reply')
    const box = page.locator('#reply-in')
    await box.fill('Thanks, first!')
    // A newer conversation comes in: the open one stays open, with its words.
    up.state.xMentions = [mention('961', '8', 'Second to reply')]
    await page.getByRole('button', { name: 'Check for replies' }).click()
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
  }, 30_000)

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
    await ctx.close()
  }, 30_000)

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
    await page.getByRole('button', { name: /^Inbox/ }).click()
    await see(page.locator('.ib-pane .bubble'), 'First question')
    // A background check brings the next message; the list's next look shows it in the pane too.
    up.state.xMentions = [mention('971', 'Second question'), mention('970', 'First question')]
    await c.ok('inbox.sync')
    await page.clock.fastForward(61_000)
    await see(page.locator('.ib-pane'), 'Second question')
    await gone(page.locator('.th .udot'))
    // Done just as a third comes in, not yet on screen: that one keeps it open, and it shows.
    up.state.xMentions = [mention('972', 'Third question'), ...up.state.xMentions]
    await c.ok('inbox.sync')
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
    await page.clock.fastForward(61_000)
    await see(page.locator('.ib-pane'), 'Late one')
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
    await page.getByRole('button', { name: 'Check for replies' }).click()
    await see(page.locator('.toast'), 'X could not be checked.')
    await see(page.locator('.ib-list .qpaused'), 'Replies on X could not be checked:')
    await page.getByRole('button', { name: 'Check for replies' }).click()
    await gone(page.locator('.ib-list .qpaused'))
    // Reply checks on X turned off: checking now says X was left out.
    await c.ok('channels.setInboxEvery', { id: 'x', minutes: 0 })
    await page.getByRole('button', { name: 'Check for replies' }).click()
    await see(page.locator('.toast'), /\. X was not checked: its reply checks are off\.$/)
    await c.ok('channels.setInboxEvery', { id: 'x', minutes: 30 })
    await page.close()
  }, 30_000)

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
    const unread = async () =>
      (await c.ok('inbox.threads', {})).threads.find((t: any) => t.snippet === 'Seen on my phone')
        .unread
    const ctx = await browser.newContext({ ...devices['iPhone 13'] })
    const page = track(await ctx.newPage())
    await login(page, 'full', 'iPhone')
    await page.getByRole('button', { name: /^Inbox/ }).click()
    const row = page.locator('.th', { hasText: 'Seen on my phone' })
    await see(row)
    // Listing it does not open it, so it stays unread, and no empty pane sits under the list.
    expect(await page.locator('.ib-head').count()).toBe(0)
    expect(await page.locator('.ib-pane').count()).toBe(0)
    expect(await unread()).toBe(true)
    await row.click()
    await see(page.locator('.ib-head'), 'Xavier')
    await until(async () => {
      const b = (await page.locator('.ib-head').boundingBox())!
      return b.y > 0 && b.y < page.viewportSize()!.height / 2
    })
    expect(await unread()).toBe(false)
    // An uploaded file's details open under the files, in view, to add its alt text.
    await page.getByRole('button', { name: 'Media' }).click()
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
    await page.getByRole('button', { name: 'Settings' }).click()
    await page.locator('.set-nav').getByRole('button', { name: 'Channels' }).click()
    await page.locator('.prow-main').last().click()
    await until(async () => {
      const b = (await page.locator('.cd-title').boundingBox())!
      return b.y > 0 && b.y < page.viewportSize()!.height / 2
    })
    await ctx.close()
  }, 30_000)

  test('on a phone, an account added during setup opens in view, ready for its keys', async () => {
    const fresh = await startServer({ upstream: up.url })
    const ctx = await browser.newContext({ ...devices['iPhone SE'] })
    try {
      const page = track(await ctx.newPage())
      await page.goto(fresh.base)
      await page.locator('#code-in').fill(await fresh.code('full', 'iPhone'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      // Discord is last in the list of platforms, far down the page.
      await page.getByRole('button', { name: 'Discord' }).click()
      await see(page.locator('.cd-title'), 'Discord')
      await until(async () => {
        const b = (await page.locator('.cd-title').boundingBox())!
        return b.y > 60 && b.y < page.viewportSize()!.height / 2
      })
    } finally {
      await ctx.close()
      await fresh.stop()
    }
  }, 30_000)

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
    await page.close()
  }, 30_000)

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
    // A picked PDF is refused; the photo picked with it is still added.
    await dialog.locator('input[type=file][multiple]').setInputFiles([
      { name: 'good.png', mimeType: 'image/png', buffer: PNG },
      { name: 'notes.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') },
    ])
    await see(page.locator('.toast'), 'notes.pdf')
    await see(dialog.locator('.mname'), 'good.png')
    await page.close()
  }, 30_000)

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
  }, 30_000)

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
    const fcSwitch = dialog.getByRole('switch', { name: 'Add a first comment' })
    await fcSwitch.click()
    await dialog.locator('#cm-fc').fill('Link: https://example.com')
    await fcSwitch.click()
    await page.keyboard.press('Escape')
    await gone(dialog)
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    await see(page.locator('.toast'), 'Restored your unsent post')
    expect(await fcSwitch.getAttribute('aria-checked')).toBe('false')
    // Too long for X, then X taken off: nothing is said about X any more.
    await dialog.getByLabel('Post text').fill('a'.repeat(300))
    await see(dialog.getByRole('alert'), 'The X version is')
    await only(null)
    await gone(dialog.getByRole('alert'))
    await page.close()
  }, 30_000)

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
  }, 30_000)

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
  }, 30_000)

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
    await waitForPost(c, p.id, 'publishing', 5000)
    await page.goto(`${s.base}?post=${p.id}`)
    await see(dialog.getByRole('heading', { name: 'Publishing post' }))
    await see(dialog, 'This post is going out now.')
    // Held to try again later: the composer and the queue say why.
    await waitForPost(c, p.id, 'scheduled', 15_000)
    // Paused, so the retry waits while we look.
    await c.ok('settings.setQueuePaused', { paused: true })
    const held = await c.ok('posts.get', { id: p.id })
    expect(held.failReason).toBeTruthy()
    await page.goto(`${s.base}?post=${p.id}`)
    await see(dialog.locator('.nochs'), held.failReason)
    await page.goto(s.base + 'queue')
    await see(page.locator('.qrow', { hasText: 'On its way' }), held.failReason)
    await c.ok('settings.setQueuePaused', { paused: false })
    await waitForPost(c, p.id, 'published', 15_000)
    await page.close()
  }, 40_000)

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
  }, 30_000)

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
  }, 30_000)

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
    await page.getByRole('dialog').getByRole('button', { name: 'Click again to delete' }).click()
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
    await waitForPost(c, soon.id, 'published', 20_000)
    await page.goto(`${s.base}?post=${soon.id}`)
    await see(page.getByRole('dialog').getByRole('heading', { name: 'Published post' }))
    expect(await page.locator('#cm-text').inputValue()).toBe('What went out')
    await ctx.close()
  }, 50_000)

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
  }, 30_000)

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
  }, 45_000)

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
  }, 30_000)

  test('a post waits for its video to finish uploading before it can be saved, and says so on a phone too', async () => {
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
    for (const viewport of [{ width: 1280, height: 860 }, devices['iPhone 13'].viewport])
      await uploadSlowly(viewport)
  }, 40_000)

  async function uploadSlowly(viewport: { width: number; height: number }) {
    const page = track(await browser.newPage({ viewport }))
    await login(page, 'full', 'Slow uplink')
    // A slow connection: the 2 MB video takes about two seconds to send.
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: 1_000_000,
    })
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('Our trip')
    const mp4 = new Uint8Array(2_000_000)
    mp4.set([0, 0, 0, 0x18, ...new TextEncoder().encode('ftypisom')])
    await dialog
      .locator('input[type=file][accept^="video"]')
      .setInputFiles({ name: 'trip.mp4', mimeType: 'video/mp4', buffer: Buffer.from(mp4) })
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
  }, 30_000)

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
  }, 30_000)

  test('a double-click adds one account, one token and one group, and Delete still asks first', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Quick fingers')
    await page.goto(s.base + 'settings/channels')
    const before = (await c.ok<any[]>('channels.list')).length
    // With no account yet the platforms are on the page; otherwise behind Add account.
    await see(page.locator('.add-plats, .chan-add'))
    if (await page.locator('.chan-add').count()) await page.locator('.chan-add').click()
    await page.locator('.add-plats').getByRole('button', { name: 'Mastodon' }).dblclick()
    await until(async () => (await c.ok<any[]>('channels.list')).length > before)
    await page.waitForTimeout(500)
    const added = (await c.ok<any[]>('channels.list')).slice(before)
    expect(added).toHaveLength(1)
    await page.goto(s.base + 'settings/channels')

    await page.getByRole('button', { name: 'New group' }).click()
    await page.locator('.grp-edit').getByLabel('Name').fill('Quick')
    await page.locator('.grp-edit input[type=checkbox]').first().check()
    await page.locator('.grp-edit').getByRole('button', { name: 'Done' }).dblclick()
    await see(page.locator('.toast'), 'Saved Quick')
    await page.waitForTimeout(500)
    expect(await page.locator('.toast', { hasText: 'already a group' }).count()).toBe(0)
    const quick = (await c.ok('state')).groups.filter((g: any) => g.name === 'Quick')
    expect(quick).toHaveLength(1)
    await c.ok('groups.remove', { id: quick[0].id })

    await page.goto(s.base + 'settings/mcp')
    // A Full token gets no tool a Write token lacks, and the help says so.
    await page.locator('.tok-scope select').selectOption('full')
    await see(page.locator('.mcp p', { hasText: 'The same tools as Write' }))
    await page.getByLabel('Token name').fill('Twice')
    await page.getByRole('button', { name: 'Create token' }).dblclick()
    await see(page.locator('.newtok code'), 'wpt_')
    await page.waitForTimeout(500)
    expect((await c.ok<any[]>('tokens.list')).filter((t) => t.name === 'Twice')).toHaveLength(1)

    // Delete arms on the first click; the second click of a double-click is not a yes.
    const p = await c.ok('posts.save', {
      channels: [],
      text: 'Kept on a double-click',
      action: 'draft',
    })
    await page.goto(`${s.base}?post=${p.id}`)
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Delete' }).dblclick()
    await see(dialog.getByRole('button', { name: /again/ }))
    expect((await c.call('posts.get', { id: p.id })).status).toBe(200)
    await dialog.getByRole('button', { name: /again/ }).click()
    await gone(dialog)
    expect((await c.call('posts.get', { id: p.id })).status).toBe(404)

    await c.ok('channels.remove', { id: added[0].id })
    await page.close()
  }, 30_000)

  test('saving General in a tab left open keeps a change made meanwhile in another', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const before = (await c.ok('state')).general
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    const a = track(await ctx.newPage())
    await login(a, 'full', 'Two tabs')
    const b = track(await ctx.newPage())
    await b.goto(s.base + 'settings/general')
    await a.goto(s.base + 'settings/general')
    await a.getByLabel('Time zone').selectOption('Asia/Tokyo')
    await a.getByRole('button', { name: 'Save changes' }).click()
    await see(a.locator('.toast'), 'Settings saved')
    await b.bringToFront()
    await b.getByLabel('Workspace name').fill('Acme')
    await b.getByRole('button', { name: 'Save changes' }).click()
    await see(b.locator('.toast'), 'Settings saved')
    expect((await c.ok('state')).general).toMatchObject({
      workspaceName: 'Acme',
      timezone: 'Asia/Tokyo',
    })
    await c.ok('settings.saveGeneral', {
      workspaceName: before.workspaceName,
      timezone: before.timezone,
    })
    await ctx.close()
  }, 30_000)

  test('saved General values stay on screen on a slow line, and closing the notification question keeps its switch', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const before = (await c.ok('state')).general
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    // The person closes the browser's question without answering.
    await ctx.addInitScript(() => {
      Object.defineProperty(Notification, 'permission', { get: () => 'default' })
      Notification.requestPermission = async () => 'default'
    })
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Slow line')
    await page.goto(s.base + 'settings/general')
    const sw = page.getByRole('switch', { name: 'Notifications on this device' })
    await sw.click()
    await Bun.sleep(300)
    expect(await sw.count()).toBe(1)
    expect(await page.getByText('Notifications are blocked').count()).toBe(0)
    // The app state comes back slowly: the new name shows all along, not the old one in between.
    await page.route('**/api/rpc/state', async (r) => {
      await Bun.sleep(1500)
      await r.continue()
    })
    await page.getByLabel('Workspace name').fill('Brand new name')
    await page.getByRole('button', { name: 'Save changes' }).click()
    await see(page.locator('.toast'), 'Settings saved')
    expect(await page.getByLabel('Workspace name').inputValue()).toBe('Brand new name')
    await Bun.sleep(2000)
    expect(await page.getByLabel('Workspace name').inputValue()).toBe('Brand new name')
    await c.ok('settings.saveGeneral', { workspaceName: before.workspaceName })
    await ctx.close()
  }, 30_000)

  test('the time zone can be UTC, and Enter saves General', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const before = (await c.ok('state')).general
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Laptop')
    await page.goto(s.base + 'settings/general')
    await page.getByLabel('Time zone').selectOption('UTC')
    await page.getByLabel('Workspace name').fill('Night shift')
    await page.getByLabel('Workspace name').press('Enter')
    await see(page.locator('.toast'), 'Settings saved')
    expect((await c.ok('state')).general).toMatchObject({
      workspaceName: 'Night shift',
      timezone: 'UTC',
    })
    await c.ok('settings.saveGeneral', {
      workspaceName: before.workspaceName,
      timezone: before.timezone,
    })
    await page.close()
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
  }, 30_000)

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
  }, 30_000)

  test('on a phone, Settings stays where you scrolled when something changes', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const before = (await c.ok('state')).general
    const ctx = await browser.newContext({ ...devices['iPhone 13'] })
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Phone settings')
    await page.goto(s.base + 'settings/channels?ch=facebook')
    await until(async () => (await page.evaluate(() => scrollY)) > 0)
    const y = await page.evaluate(() => scrollY)
    // Renamed on another device: the next look brings it, and the page does not jump.
    const fresh = page.waitForResponse('**/api/rpc/state')
    await c.ok('settings.saveGeneral', { workspaceName: 'Moved', timezone: before.timezone })
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
    await fresh
    await page.waitForTimeout(300)
    expect(await page.evaluate(() => scrollY)).toBe(y)
    await c.ok('settings.saveGeneral', {
      workspaceName: before.workspaceName,
      timezone: before.timezone,
    })
    await ctx.close()
  }, 30_000)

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
  }, 30_000)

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
  }, 30_000)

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
  }, 30_000)

  test('Setup saves a typed public URL once, when you leave the field, and another path only on Save', async () => {
    const fresh = await startServer({ upstream: up.url })
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    try {
      await page.goto(fresh.base)
      await page.locator('#code-in').fill(await fresh.code('full', 'Laptop'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      await see(page.getByRole('heading', { name: 'Where do you post?' }))
      const c = await signIn(fresh, 'full', 'Check')
      await until(async () => (await c.ok('state')).urlSource === 'saved')
      const field = page.locator('#public-url')
      await field.fill('')
      // A pause while typing saves nothing half typed.
      await field.pressSequentially('https://post', { delay: 20 })
      await Bun.sleep(1200)
      await field.pressSequentially('.example.com', { delay: 20 })
      await field.blur()
      const saved = async () =>
        (await c.ok('audit.list', { action: 'settings.url' })).map((e: any) => e.summary)
      await until(async () => (await saved()).at(0)?.includes('post.example.com'))
      await Bun.sleep(1500)
      // The typed address is saved once, after the one the server started with.
      expect(await saved()).toEqual([
        'Changed the public URL to https://post.example.com/',
        expect.stringContaining('Changed the public URL to http://'),
      ])
      // Another path would move the app away from this page, maybe half typed: it waits for Save.
      await page.locator('#public-url').fill('https://post.example.com/w')
      await see(page.getByRole('button', { name: 'Save' }))
      await Bun.sleep(1500)
      expect(await saved()).toHaveLength(2)
    } finally {
      await page.close()
      await fresh.stop()
    }
  }, 30_000)

  test('a public URL typed or saved on Setup while offline offers Save, and is saved once back online', async () => {
    const fresh = await startServer({ upstream: up.url })
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    try {
      const page = track(await ctx.newPage())
      await page.goto(fresh.base)
      await page.locator('#code-in').fill(await fresh.code('full', 'Laptop'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      await see(page.getByRole('heading', { name: 'Where do you post?' }))
      const c = await signIn(fresh, 'full', 'Check')
      await until(async () => (await c.ok('state')).urlSource === 'saved')
      await ctx.setOffline(true)
      await page.locator('#public-url').fill('https://post.example.com')
      await see(page.getByRole('button', { name: 'Save' }))
      // Save pressed while still offline says so, and keeps Save and the retry.
      await page.getByRole('button', { name: 'Save' }).click()
      await see(page.locator('.toast'), "Can't reach Wingpost")
      await see(page.getByRole('button', { name: 'Save' }))
      await ctx.setOffline(false)
      await until(async () => (await c.ok('state')).baseUrl === 'https://post.example.com/')
      await gone(page.getByRole('button', { name: 'Save' }))
    } finally {
      await ctx.close()
      await fresh.stop()
    }
  }, 30_000)

  test('Setup at the address the server assumes saves it, and a URL saved elsewhere meanwhile stays', async () => {
    const fresh = await startServer({ upstream: up.url, noUrl: true })
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    try {
      // The Docker default: the browser is at http://localhost:8080, as the server assumes.
      await page.goto(`http://localhost:${fresh.port}/`)
      await page.locator('#code-in').fill(await fresh.code('full', 'Laptop'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      await see(page.getByRole('heading', { name: 'Where do you post?' }))
      const c = await signIn(fresh, 'full', 'Other device')
      await until(async () => (await c.ok('state')).urlSource === 'saved')
      // Saved on another device (or with `wingpost url`) while Setup is still open here.
      await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
      // As when you come back to the tab.
      await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
      await until(
        async () =>
          (await page.locator('#public-url').inputValue()) === 'https://post.example.com/',
      )
      await Bun.sleep(1500)
      expect((await c.ok('state')).baseUrl).toBe('https://post.example.com/')
    } finally {
      await page.close()
      await fresh.stop()
    }
  }, 30_000)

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
  }, 45_000)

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
  }, 30_000)

  test('a key pasted here leaves a channel changed on another device meanwhile as it is', async () => {
    const fresh = await startServer({ upstream: up.url })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    try {
      const c = await signIn(fresh, 'full', 'API')
      await c.ok('settings.finishSetup')
      await connectTelegram(c)
      await page.goto(`${fresh.base}settings/channels?ch=telegram`)
      await page.locator('#code-in').fill(await fresh.code('full', 'Laptop'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      await see(page.getByLabel('Channel'))
      expect(await page.getByLabel('Channel').inputValue()).toBe('@mychannel')
      // Another device moves the channel; here a new bot token is pasted.
      await c.ok('channels.saveKeys', {
        id: 'telegram',
        keys: { chat: '@second', botToken: '42:tg-secret' },
      })
      await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
      await page.getByLabel('Bot token').fill('42:tg-secret')
      await page.getByRole('button', { name: 'Save and test' }).click()
      await see(page.locator('.tnote-ok'), 'Connected as')
      const tg = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'telegram')
      expect(tg.fields.find((f: any) => f.key === 'chat').value).toBe('@second')
      expect(await page.getByLabel('Channel').inputValue()).toBe('@second')
    } finally {
      await page.close()
      await fresh.stop()
    }
  }, 30_000)

  test('a Mastodon account saved with Enter and a stray space stays saved; a revoked token asks for a new one; removing it says where its posts went', async () => {
    const fresh = await startServer({ upstream: up.url })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    try {
      const c = await signIn(fresh, 'full', 'API')
      await c.ok('settings.finishSetup')
      await c.ok('channels.add', { platform: 'mastodon' })
      await page.goto(`${fresh.base}settings/channels?ch=mastodon`)
      await page.locator('#code-in').fill(await fresh.code('full', 'Laptop'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      await page.getByLabel('Server').fill('social.example ')
      // Enter saves and tests, as in every other form.
      await page.getByLabel('Access token').fill('masto-token')
      await page.getByLabel('Access token').press('Enter')
      await see(page.locator('.tnote-ok'), 'Connected as')
      // Saved as typed, less the space: nothing asks for the token again.
      await see(page.getByRole('button', { name: 'Test connection' }))
      expect(await page.getByLabel('Access token').getAttribute('placeholder')).not.toBe(
        'Paste it again',
      )

      // The token is revoked: no sign-in can fix that, a new token can.
      up.fail['social.example/api/v1/statuses'] = {
        status: 401,
        method: 'POST',
        body: { error: 'The access token was revoked' },
        times: 1,
      }
      const p = await c.ok('posts.save', { channels: ['mastodon'], text: 'Hi', action: 'now' })
      await waitForPost(c, p.id, 'failed')
      await page.reload()
      await see(page.locator('.fail-box'), 'Mastodon rejected the access token. Paste a new one.')
      await see(page.locator('.fail-box'), 'Posts will fail until you save new keys below.')
      expect(await page.locator('.fail-box').getByRole('button').count()).toBe(0)

      await page.getByRole('button', { name: 'Remove account' }).click()
      await page.getByRole('button', { name: 'Remove Mastodon' }).click()
      await see(
        page.locator('.toast'),
        'Removed Mastodon. 1 post with no other channel went back to drafts',
      )
    } finally {
      await page.close()
      await fresh.stop()
    }
  }, 30_000)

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
      await page.getByRole('button', { name: 'Send' }).click()
      await see(page.locator('.bubble'), 'Thanks, all')
      await until(() => inView('Thanks, all'))
      up.state.xMentions.push(mention('long30', 'One more', 'long', 0))
      await page.getByRole('button', { name: 'Check for replies' }).click()
      await see(page.locator('.bubble'), 'One more')
      await until(() => inView('One more'))
      await page.close()
    } finally {
      up.state.xMentions = []
      await fresh.stop()
    }
  }, 30_000)

  test('with no channel set up, the inbox says how to start getting replies', async () => {
    const fresh = await startServer({ upstream: up.url })
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    try {
      await (await signIn(fresh, 'full', 'API')).ok('settings.finishSetup')
      await page.goto(fresh.base)
      await page.locator('#code-in').fill(await fresh.code('full', 'Laptop'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      await page.getByRole('button', { name: /^Inbox/ }).click()
      await see(page.locator('.empty'), 'No channel gets replies yet.')
      await page.locator('.empty').getByRole('button', { name: 'Set up channels' }).click()
      await until(async () => page.url().endsWith('/settings/channels'))
    } finally {
      await page.close()
      await fresh.stop()
    }
  }, 30_000)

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
      await page.goto(fresh.base + 'inbox')
      await page.locator('.th', { hasText: 'Dee' }).click()
      // 498 letters fit Mastodon's 500, but "@dee@other.example " goes first (counted as "@dee ").
      await page.locator('#reply-in').fill('a'.repeat(498))
      await see(page.locator('.reply-left'), /^3 over$/)
      expect(await page.getByRole('button', { name: 'Send' }).isDisabled()).toBe(true)
      // Naming them yourself counts once.
      await page.locator('#reply-in').fill(`@dee@other.example ${'a'.repeat(490)}`)
      await see(page.locator('.reply-left'), /^5 left$/)
    } finally {
      up.state.mastoNotifications = []
      await page.close()
      await fresh.stop()
    }
  }, 30_000)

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
      // A laptop, where the list and the detail sit side by side, and a tablet, where the detail
      // wraps under the list.
      for (const width of [1280, 800]) {
        const page = track(await browser.newPage({ viewport: { width, height: 800 } }))
        await page.goto(fresh.base)
        await page.locator('#code-in').fill(await fresh.code('full', 'Laptop'))
        await page.getByRole('button', { name: 'Unlock workspace' }).click()
        await page.getByRole('button', { name: /^Inbox/ }).click()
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
        await page.getByRole('button', { name: 'Media' }).click()
        await page.locator('.mtile').last().click()
        await inView(page.locator('.med-side .med-name'))
        await page.close()
      }
    } finally {
      up.state.xMentions = []
      await fresh.stop()
    }
  }, 60_000)

  test('backup storage is tested as typed, then saved, and backs up from Settings', async () => {
    const s3 = startS3()
    const c = await signIn(s, 'full', 'Backups')
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Owner')
    await page.goto(s.base + 'settings/backup')
    const card = page.locator('.card', { hasText: 'Backup storage' })
    await see(card, 'Not set up')
    await page.getByLabel('Endpoint').fill(s3.endpoint)
    await page.getByLabel('Bucket').fill('wrong-bucket')
    await page.getByLabel('Access key ID').fill(s3.accessKeyId)
    await page.getByLabel('Secret access key').fill('s3-secret-value')
    const test = page.getByRole('button', { name: 'Test connection' })
    const note = card.locator('.tnote')
    // The test checks what is typed, even before it is saved.
    await test.click()
    await see(note, 'The bucket does not exist.')
    await page.getByLabel('Bucket').fill(s3.bucket)
    await gone(note)
    await test.click()
    await see(note, 'Connected. Wingpost can write to this bucket.')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await see(card.locator('.st'), 'Connected')
    await see(card.locator('.sec-st'), 'Saved')
    // Once saved, the secret is not typed again to test a change.
    await page.getByLabel('Bucket').fill('wrong-bucket')
    await test.click()
    await see(note, 'The bucket does not exist.')
    await page.getByLabel('Bucket').fill(s3.bucket)
    await page.getByRole('button', { name: 'Back up now' }).click()
    await see(page.locator('.bk-list .drow'), /^wingpost-\d{8}-\d{6}\.tar/)
    expect(await page.content()).not.toContain('s3-secret-value')
    // A tab left open keeps a schedule change made in another tab.
    const other = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(other, 'full', 'Other tab')
    await other.goto(s.base + 'settings/backup')
    await see(other.getByRole('combobox', { name: /^Keep/ }))
    await page.getByRole('combobox', { name: /^Back up/ }).selectOption({ label: 'Every week' })
    await see(page.locator('.toast'), 'Saved')
    await other.getByRole('combobox', { name: /^Keep/ }).selectOption({ label: 'The last 30' })
    await until(async () => (await c.ok('backup.state')).schedule.keep === 30)
    expect((await c.ok('backup.state')).schedule).toEqual({ every: 168, keep: 30 })
    await other.close()
    await page.close()
    await c.ok('backup.saveSchedule', { every: 24, keep: 14 })
    await c.ok('backup.removeStorage')
    void s3.stop()
  }, 30_000)

  test('after Restore the page waits for the restarted server, however long the old one takes to finish', async () => {
    const s3 = startS3()
    const fresh = await startServer({ upstream: up.url })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    let back: Awaited<ReturnType<typeof startServer>> | null = null
    try {
      const c = await signIn(fresh, 'full', 'API')
      await c.ok('settings.finishSetup')
      await connectAll(c)
      await c.ok('backup.saveStorage', {
        endpoint: s3.endpoint,
        bucket: s3.bucket,
        region: '',
        prefix: '',
        accessKeyId: s3.accessKeyId,
        secretAccessKey: 's3-secret-value',
      })
      const b = await c.ok('backup.now')
      await page.goto(`${fresh.base}settings/backup`)
      await page.locator('#code-in').fill(await fresh.code('full', 'Laptop'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      // A post is going out and Bluesky is slow to answer: the server finishes it before stopping.
      up.fail['com.atproto.repo.createRecord'] = {
        status: 200,
        body: { uri: 'at://did:plc:me/app.bsky.feed.post/slow', cid: 'c1' },
        hangMs: 18_000,
        times: 1,
      }
      await c.ok('posts.save', { channels: ['bluesky'], text: 'Slow', action: 'now' })
      await until(async () => up.seen.some((x) => x.path.endsWith('createRecord')))
      let loads = 0
      page.on('load', () => loads++)
      await page
        .locator('.bk-list .drow', { hasText: b.name })
        .getByRole('button', { name: 'Restore' })
        .click()
      await page.getByRole('button', { name: 'Restore this backup' }).click()
      await see(page.getByRole('status'), 'Restoring…')
      expect(await fresh.proc.exited).toBe(0)
      // The old server answered all along: the page did not reload onto it.
      expect(loads).toBe(0)
      back = await startServer({ upstream: up.url, dataDir: fresh.dataDir, port: fresh.port })
      await until(async () => loads > 0)
      await gone(page.getByRole('status').filter({ hasText: 'Restoring…' }))
    } finally {
      delete up.fail['com.atproto.repo.createRecord']
      await page.close()
      await (back ?? fresh).stop()
      void s3.stop()
    }
  }, 60_000)

  test('a channel whose test failed says so, and the calendar opens at the top after setup', async () => {
    const fresh = await startServer({ upstream: up.url })
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 600 } })
    const page = track(await ctx.newPage())
    try {
      await page.goto(fresh.base)
      await page.locator('#code-in').fill(await fresh.code('full', 'Laptop'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      await see(page.getByRole('heading', { name: 'Where do you post?' }))
      // A webhook Discord no longer knows: the account says its test failed, not "Not tested".
      await page.locator('.add-plats').getByRole('button', { name: 'Discord' }).click()
      await page
        .getByPlaceholder('https://discord.com/api/webhooks/...')
        .fill('https://discord.com/api/webhooks/111/old')
      await page.getByRole('button', { name: 'Save and test' }).click()
      await see(page.locator('.prow .st'), 'Test failed')
      await page.mouse.wheel(0, 2000)
      await until(() => page.evaluate(() => scrollY > 0))
      await page.getByRole('button', { name: 'Skip for now' }).click()
      await see(page.getByRole('heading', { name: 'Calendar' }))
      expect(await page.evaluate(() => scrollY)).toBe(0)
    } finally {
      await ctx.close()
      await fresh.stop()
    }
  }, 30_000)

  test('a Zernio channel whose account left Zernio can pick the one left under Post as', async () => {
    const zup = startUpstream()
    const fresh = await startServer({ upstream: zup.url })
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    const page = track(await ctx.newPage())
    try {
      const c = await signIn(fresh)
      await c.ok('settings.finishSetup')
      await connectZernio(c, 'zernio-x')
      // Its account is removed in Zernio: one other X account is left there.
      zup.state.zAccounts.splice(0, 1)
      expect((await c.ok('channels.test', { id: 'zernio-x' })).channel.choices).toEqual([
        { id: 'zx2', name: '@second_x' },
      ])
      await page.goto(fresh.base)
      await page.locator('#code-in').fill(await fresh.code('full', 'Laptop'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      await gone(page.locator('#code-in'))
      await page.goto(fresh.base + 'settings/channels?ch=zernio-x')
      const pick = page.getByLabel('Post as')
      await see(pick)
      expect(await pick.locator('option:checked').textContent()).toBe('Pick an account')
      await pick.selectOption('zx2')
      await see(page.locator('.toast, [role=status]'), 'posts as Second on X')
      expect((await c.ok<any[]>('channels.list'))[0].account.handle).toBe('@second_x')
    } finally {
      await ctx.close()
      await fresh.stop()
      void zup.stop()
    }
  }, 30_000)

  test('failing backups show a strip to Full sessions only', async () => {
    const s3 = startS3()
    const c = await signIn(s, 'full', 'Backups')
    await c.ok('settings.finishSetup')
    await c.ok('backup.saveStorage', {
      endpoint: s3.endpoint,
      bucket: s3.bucket,
      region: '',
      prefix: '',
      accessKeyId: s3.accessKeyId,
      secretAccessKey: 's3-secret-value',
    })
    await c.ok('backup.now')
    s3.state.fail = 100
    expect((await c.call('backup.now')).status).toBe(400)

    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Owner')
    const strip = page.locator('.fail-bar', { hasText: 'Backups are failing.' })
    await see(strip, /The last good one is from today, \d+:\d\d [AP]M\./)
    await page.getByRole('button', { name: /^Queue/ }).click()
    await see(strip)
    await strip.getByRole('button', { name: 'Open Backups' }).click()
    await see(page.getByRole('heading', { name: 'Settings' }))
    expect(new URL(page.url()).pathname).toEndWith('/settings/backup')
    await page.close()

    const viewer = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(viewer, 'read', 'Viewer')
    await see(viewer.getByRole('heading', { name: 'Calendar' }))
    expect(await viewer.locator('.fail-bar', { hasText: 'Backups are failing.' }).count()).toBe(0)
    await viewer.close()

    s3.state.fail = 0
    await c.ok('backup.removeStorage')
    void s3.stop()
  }, 30_000)

  test('a second X account can share the X app already set up, and be removed', async () => {
    const api = await signIn(s, 'full', 'API')
    await api.ok('settings.finishSetup')
    await connectAll(api)
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Owner')
    await page.goto(s.base + 'settings/channels')
    await page.getByRole('button', { name: 'Add account' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'X', exact: true }).click()
    expect(await dialog.getByLabel('X app').locator('option').allInnerTexts()).toEqual([
      'Same app as @me_x',
      'A new app, with its own keys',
    ])
    await shot(page, '03a-add-account-dialog')
    await dialog.getByRole('button', { name: 'Add X account' }).click()
    await gone(dialog)
    // The app keys are already there; this account only signs in.
    await see(page.locator('.cd-title'), 'X (account 2)')
    await see(page.locator('.chan-detail'), 'The app keys are shared with X (@me_x)')
    await see(page.getByRole('button', { name: 'Save and connect X' }))
    await shot(page, '03-add-account')
    // Next to the platform tile, lists show the account's own name on one line, and leave out
    // an account that was never connected.
    const inbox = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(inbox, 'full', 'Inbox')
    await inbox.goto(s.base + 'inbox')
    const names = inbox.locator('.fi .one-line')
    await see(names.first())
    expect(await names.allInnerTexts()).toContain('Me on X')
    expect(await names.allInnerTexts()).not.toContain('X (account 2)')
    for (const n of await names.all()) expect((await n.boundingBox())!.height).toBeLessThan(24)
    await inbox.close()
    await page.getByRole('button', { name: 'Remove account' }).click()
    // A double-click removes it once, with no error for the second click.
    await page.getByRole('button', { name: 'Remove X (account 2)' }).dblclick()
    await see(page.locator('.toast, [role=status]'), 'Removed X (account 2)')
    await see(page.locator('.cd-title'), /^X$/)
    await page.waitForTimeout(500)
    expect(await page.locator('.toast', { hasText: 'Unknown channel' }).count()).toBe(0)
    await page.close()
  }, 30_000)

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
  }, 30_000)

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
    await page.getByRole('button', { name: 'Click again to delete' }).click()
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
  }, 40_000)

  test('a post that failed because its account was disconnected offers to set it up', async () => {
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
    const page = track(await browser.newPage())
    await login(page, 'full', 'Laptop')
    // A link with an unknown list opens the scheduled posts.
    await page.goto(s.base + 'queue?filter=nonsense')
    await see(page.locator('.seg-on'), 'Scheduled')
    await page.goto(s.base + 'queue?filter=failed')
    await page.locator('.qrow', { hasText: 'Lost its account' }).click()
    await see(page.locator('.fail-box'), 'Connect your LinkedIn account first')
    await page.getByRole('button', { name: 'Set up LinkedIn' }).click()
    // Settings opens on that account.
    await see(page.locator('.cd-title'), /^LinkedIn$/)
    expect(new URL(page.url()).pathname).toEndWith('settings/channels')
    await api.ok('posts.remove', { id: p.id })
    await api.ok('channels.remove', { id: 'linkedin' })
    await page.close()
  }, 30_000)

  test('a failed post is reviewed from the strip, on the calendar or the queue, and retried; a paused queue says so until resumed', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    up.fail['api.x.com/2/tweets'] = {
      status: 403,
      body: { detail: 'You are not allowed to create a Tweet with duplicate content.' },
      times: 2,
    }
    const p = await api.ok('posts.save', { channels: ['x'], text: 'Try me again', action: 'now' })
    await waitForPost(api, p.id, 'failed')
    const p2 = await api.ok('posts.save', { channels: ['x'], text: 'Try me too', action: 'now' })
    await waitForPost(api, p2.id, 'failed')
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Laptop')
    await see(page.locator('.fail-bar'), 'posts failed to publish. Open each one to see why')
    await api.ok('posts.remove', { id: p2.id })
    // The strip on the calendar leads to the failed post, which says why: even while showing
    // another channel's posts, since it counts them all.
    await page.getByLabel('Show posts for').selectOption({ label: 'Bluesky' })
    await page.getByRole('button', { name: 'Review' }).click()
    const failed = page.locator('.qrow', { hasText: 'Try me again' })
    await see(failed)
    expect(await page.getByLabel('Show posts for').inputValue()).toBe('all')
    // And on another tab of the queue, it opens the Failed tab.
    await page.getByRole('button', { name: /^Scheduled/ }).click()
    await gone(failed)
    await page.getByRole('button', { name: 'Review' }).click()
    await failed.click()
    await see(page.locator('.fail-box'), 'duplicate content')
    // Reworded so X takes it: Retry sends the new words, not the ones X refused.
    await page.locator('#cm-text').fill('Try me again, reworded')
    await page.getByRole('button', { name: 'Retry now' }).click()
    await waitForPost(api, p.id, 'published')
    const sent = up.find((x) => x.path === '/2/tweets' && x.method === 'POST').at(-1)!
    expect(sent.body.text).toBe('Try me again, reworded')
    await gone(page.locator('.qrow', { hasText: 'Try me again' }))

    // Pausing from Posting times shows a strip; Resume says what goes out now.
    await page.getByRole('button', { name: 'Posting times' }).click()
    await page.getByRole('switch', { name: 'Queue is running' }).click()
    await see(page.locator('.qpaused'), 'The queue is paused')
    // Publish now says it waits for the queue.
    const held = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Held',
      action: 'draft',
    })
    await page.getByRole('button', { name: /^Drafts/ }).click()
    await page.locator('.qrow', { hasText: 'Held' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Publish now' }).click()
    await see(page.locator('.toast'), 'The queue is paused: this post goes out when you resume it')
    // The Calendar says so too, and resumes it.
    await page.getByRole('button', { name: /^Calendar/ }).click()
    await page.locator('.qpaused').getByRole('button', { name: 'Resume' }).click()
    await see(page.locator('.toast, [role="status"]'), '1 post that came due goes out now')
    await gone(page.locator('.qpaused'))
    await waitForPost(api, held.id, 'published')
    await page.close()
  }, 30_000)

  test('the queue shows open posting times for each day of the coming week, even days with no posts', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const before = (await api.ok('state')).channels.find(
      (c: any) => c.id === 'bluesky',
    ).postingTimes
    await api.ok('channels.setPostingTimes', { id: 'bluesky', times: ['15:47'] })
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Laptop')
    await page.getByRole('button', { name: /^Queue/ }).click()
    const days = page.locator('.qg', { has: page.locator('.qopen', { hasText: '3:47 PM' }) })
    await see(days)
    // Today's time may have passed already.
    expect(await days.count()).toBeGreaterThanOrEqual(6)
    // A time opens the composer on that day and time.
    // Each names its day, so a screen reader can tell them apart; the days are headings.
    await see(page.getByRole('heading', { name: 'Tomorrow' }))
    await days
      .last()
      .getByRole('button', { name: /^Write a post for .+ at 3:47 PM$/ })
      .click()
    expect(await page.getByRole('dialog').getByLabel('Time').inputValue()).toBe('15:47')
    await page.close()
    // A browser set to a 24-hour clock shows times that way, in the queue and the week.
    const vi = track(
      await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'vi-VN' }),
    )
    await login(vi, 'full', 'Laptop')
    await see(vi.locator('.hours .hl'), '14:00')
    await vi.getByRole('button', { name: /^Queue/ }).click()
    await see(vi.locator('.qopen'), '15:47')
    expect(await vi.locator('.qopen', { hasText: /[AP]M/ }).count()).toBe(0)
    await vi.close()
    await api.ok('channels.setPostingTimes', { id: 'bluesky', times: before })
  })

  test('posting times changed quickly on a slow connection keep every change, and a channel with none says it uses the default time', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const was = Object.fromEntries(
      (await api.ok<any[]>('channels.list')).map((x) => [x.id, x.postingTimes]),
    )
    await api.ok('channels.setPostingTimes', { id: 'x', times: ['07:30', '12:00', '18:00'] })
    await api.ok('channels.setPostingTimes', { id: 'bluesky', times: [] })
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Laptop')
    await page.getByRole('button', { name: /^Queue/ }).click()
    await page.getByRole('button', { name: 'Posting times' }).click()
    const bs = page.locator('.qs-row', { hasText: 'Bluesky' })
    await see(bs, 'Default time: 9:00 AM')
    // A server a few hundred milliseconds away.
    await page.route('**/api/rpc/**', async (r) => {
      await new Promise((res) => setTimeout(res, 300))
      await r.continue()
    })
    await page.getByRole('button', { name: /^Remove 7:30 AM/ }).click()
    await page.getByRole('button', { name: /^Remove 6:00 PM/ }).click()
    for (const t of ['08:00', '20:00']) {
      await bs.getByRole('button', { name: 'Add time' }).click()
      await bs.locator('input[type=time]').fill(t)
      await bs.locator('input[type=time]').press('Enter')
    }
    // Escape closes the form without adding.
    await bs.getByRole('button', { name: 'Add time' }).click()
    await bs.locator('input[type=time]').press('Escape')
    await see(bs.getByRole('button', { name: 'Add time' }))
    await until(async () => {
      const ch = await api.ok<any[]>('channels.list')
      const times = (id: string) => ch.find((c) => c.id === id).postingTimes.join()
      return times('x') === '12:00' && times('bluesky') === '08:00,20:00'
    })
    await see(bs, '8:00 AM')
    expect(await bs.innerText()).not.toContain('Default time')
    await page.close()
    for (const id of ['x', 'bluesky'])
      await api.ok('channels.setPostingTimes', { id, times: was[id] })
  }, 30_000)

  test('the activity log finds entries by kind and by words, and says when nothing matches', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const g = await api.ok('groups.save', { name: 'Findable group', channels: ['x'] })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 800 } }))
    await login(page, 'full', 'Laptop')
    await page.goto(new URL('settings/activity', s.base).toString())
    await page.getByLabel('Kind of activity').selectOption({ label: 'Groups' })
    // The last list stays while the filtered one loads: wait for it.
    await until(async () => (await page.locator('.drow', { hasNotText: /group/i }).count()) === 0)
    await see(page.locator('.drow'), 'Findable group')
    await page.getByLabel('Search activity').fill('no such words here')
    await see(page.locator('.empty'), 'Nothing matches.')
    await page.getByLabel('Search activity').fill('Findable')
    await see(page.locator('.drow'), 'Findable group')
    await page.close()
    await api.ok('groups.remove', { id: g.id })
  })

  test('a failed platform sign-in says why once, not again after a reload', async () => {
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
    const page = track(await browser.newPage())
    await login(page, 'full', 'Laptop')
    // An expired sign-in link comes back with no channel to open.
    await page.goto(s.base + 'oauth/facebook/callback?code=x&state=gone')
    await see(page.locator('.toast'), 'This sign-in link expired')
    expect(new URL(page.url()).search).toBe('')
    await page.reload()
    await see(page.locator('.chan'))
    expect(await page.locator('.toast').count()).toBe(0)
    await page.close()
  }, 30_000)

  test('a post dragged on the calendar moves to that hour, or to that day at the same time', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectLinkedIn(api)
    await api.ok('settings.finishSetup')
    const { timezone } = await api.ok('settings.saveGeneral', {})
    await api.ok('settings.saveGeneral', { timezone: 'UTC' })
    // Monday next week at 10:00 UTC: always in the future, and on the "Next week" page.
    const now = new Date()
    const ahead = (8 - now.getUTCDay()) % 7 || 7
    const day = (n: number, hour: number) =>
      new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + ahead + n, hour),
      )
    const p = await api.ok('posts.save', {
      channels: ['linkedin'],
      text: 'Drag me',
      action: 'schedule',
      scheduledAt: day(0, 10),
    })
    const movedTo = (d: Date) =>
      until(
        async () =>
          new Date((await api.ok('posts.get', { id: p.id })).scheduledAt).getTime() === d.getTime(),
      )

    // Another post already sits at Tuesday 2 PM, over that hour.
    const tue = day(1, 14)
    const there = await api.ok('posts.save', {
      channels: ['linkedin'],
      text: 'Already there',
      action: 'schedule',
      scheduledAt: tue,
    })

    // Tall enough for a month of six weeks: a drag that has to scroll the page is lost.
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
    await login(page, 'full', 'Laptop')
    await page.getByRole('button', { name: 'Next week' }).click()
    // Week view: drop it on Tuesday at 2 PM, onto the other post (force: no check of what is on top).
    await page.locator('.ev', { hasText: 'Drag me' }).dragTo(
      page.getByRole('button', {
        name: `New post on Tue ${tue.getUTCDate()} at 2 PM`,
        exact: true,
      }),
      { force: true },
    )
    await see(page.locator('.toast'), 'Moved to')
    await movedTo(tue)

    // Month view (the month of that week): drop it on Thursday, and it keeps 2 PM.
    const thu = day(3, 14)
    await page
      .getByRole('group', { name: 'Calendar view' })
      .getByRole('button', { name: 'Month' })
      .click()
    const mon = thu.toLocaleString('en', { month: 'short', timeZone: 'UTC' })
    await page.locator('.mev', { hasText: 'Drag me' }).dragTo(
      page.locator('.mday', {
        has: page.getByRole('button', {
          name: `New post on ${mon} ${thu.getUTCDate()}`,
          exact: true,
        }),
      }),
    )
    await movedTo(thu)
    // Let go on its own day: nothing moves, and Activity says nothing.
    await page.mouse.move(0, 0)
    await gone(page.locator('.toast'))
    const moves = async () => (await api.ok<any[]>('audit.list', { action: 'post.move' })).length
    const before = await moves()
    const card = page.locator('.mev', { hasText: 'Drag me' })
    await card.dragTo(page.locator('.mday', { has: card }), { targetPosition: { x: 10, y: 60 } })
    await page.waitForTimeout(500)
    expect(await page.locator('.toast').count()).toBe(0)
    expect(await moves()).toBe(before)
    // Nor when asked for the time it has already.
    await api.ok('posts.move', { id: p.id, at: thu })
    expect(await moves()).toBe(before)

    await page
      .getByRole('group', { name: 'Calendar view' })
      .getByRole('button', { name: 'Week' })
      .click()
    await api.ok('posts.remove', { id: p.id })
    await api.ok('posts.remove', { id: there.id })
    await api.ok('channels.remove', { id: 'linkedin' })
    await api.ok('settings.saveGeneral', { timezone })
    await page.close()
  }, 30_000)

  test('a busy day in the month view opens its week with every post in view, on a computer and on a phone', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const { timezone } = await api.ok('settings.saveGeneral', {})
    await api.ok('settings.saveGeneral', { timezone: 'UTC' })
    // Away from the hour now, where posts from other tests sit too.
    const now = new Date()
    const base = now.getUTCHours() < 12 ? 15 : 8
    const at = (h: number) =>
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), base + h))
    const ids = []
    for (const [h, text] of [
      [0, 'Busy A'],
      [1, 'Busy B'],
      [2, 'Busy C'],
      [3, 'Busy D'],
      [3, 'Also with D'],
    ] as const)
      ids.push(
        (
          await api.ok('posts.save', {
            channels: ['bluesky'],
            text,
            action: 'draft',
            scheduledAt: at(h),
          })
        ).id,
      )
    const month = async (page: Page) => {
      await page
        .getByRole('group', { name: 'Calendar view' })
        .getByRole('button', { name: 'Month' })
        .click()
    }
    // On a computer a day shows three posts and "+N more", which opens the week with all of them.
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Laptop')
    await month(page)
    // The grid shows the start of next month too; its posts count for next month only.
    const sum = page.locator('.cal-range + span')
    await see(sum.filter({ hasText: /\w/ }))
    const before = await sum.textContent()
    const next = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Next month',
      action: 'draft',
      scheduledAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 12)),
    })
    ids.push(next.id)
    await page.reload()
    await month(page)
    await see(sum.filter({ hasText: /\w/ }))
    expect(await sum.textContent()).toBe(before)
    await page.getByRole('button', { name: 'Next month', exact: true }).click()
    await see(sum.filter({ hasText: /draft/ }))
    await page.getByRole('button', { name: 'Previous month', exact: true }).click()
    await page
      .locator('.mday-today')
      .getByRole('button', { name: /^\d+ more on [A-Z][a-z]{2} \d+$/ })
      .click()
    await see(page.locator('.ev', { hasText: 'Busy D' }))
    // Two posts at the same time sit side by side, so neither hides the other.
    const [a, b] = await Promise.all(
      ['Busy D', 'Also with D'].map(
        async (t) => (await page.locator('.ev', { hasText: t }).boundingBox())!,
      ),
    )
    expect(a.x + a.width <= b.x || b.x + b.width <= a.x).toBe(true)
    await page.close()
    // On a phone the day shows dots: tapping it opens the week.
    const ctx = await browser.newContext({ ...devices['iPhone 13'] })
    const phone = track(await ctx.newPage())
    await login(phone, 'full', 'iPhone')
    await month(phone)
    await phone
      .locator('.mday-today')
      .getByRole('button', { name: /posts\. Show its week$/ })
      .click()
    await see(phone.locator('.ag-row', { hasText: 'Busy D' }))
    await ctx.close()
    for (const id of ids) await api.ok('posts.remove', { id })
    await api.ok('settings.saveGeneral', { timezone })
  }, 30_000)

  test('a post early in the morning or late at night shows at its own hour in the week', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const { timezone } = await api.ok('settings.saveGeneral', {})
    await api.ok('settings.saveGeneral', { timezone: 'UTC' })
    // A day no other test posts on (52 weeks ahead): their posts near now would crowd the hour
    // when the test runs between 5 and 7 AM UTC, folding these into "+N more".
    const day = new Date(Date.now() + 364 * 86400_000)
    const at = (h: number, m: number) =>
      new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h, m))
    const ids = []
    for (const [h, m, text] of [
      [6, 30, 'Early bird'],
      [22, 30, 'Night owl'],
    ] as const)
      ids.push(
        (
          await api.ok('posts.save', {
            channels: ['bluesky'],
            text,
            action: 'draft',
            scheduledAt: at(h, m),
          })
        ).id,
      )
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Laptop')
    await page.goto(`${s.base}?d=${day.toISOString().slice(0, 10)}`)
    for (const [text, hour] of [
      ['Early bird', '6 AM'],
      ['Night owl', '10 PM'],
    ]) {
      const card = page.locator('.ev', { hasText: text })
      await card.scrollIntoViewIfNeeded()
      const slot = (await page
        .getByRole('button', { name: new RegExp(` ${day.getUTCDate()} at ${hour}$`) })
        .boundingBox())!
      const box = (await card.boundingBox())!
      expect(box.y).toBeGreaterThan(slot.y)
      expect(box.y).toBeLessThan(slot.y + slot.height)
    }
    await page.close()
    for (const id of ids) await api.ok('posts.remove', { id })
    await api.ok('settings.saveGeneral', { timezone })
  })

  test('a file uploaded on the Media page gets alt text, and can be deleted; an iPhone photo goes as a JPEG', async () => {
    const api = await signIn(s, 'full', 'API')
    await api.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Laptop')
    await page.getByRole('button', { name: 'Media' }).click()
    // The picker offers only the types Wingpost takes, so an iPhone sends HEIC photos as JPEG.
    expect(await page.locator('.med input[type=file]').getAttribute('accept')).toBe(
      'image/jpeg,image/png,image/gif,image/webp,video/mp4,video/quicktime,video/webm',
    )
    await page
      .locator('.med input[type=file]')
      .setInputFiles({ name: 'sunrise.png', mimeType: 'image/png', buffer: PNG })
    await see(page.locator('.toast'), 'Uploaded sunrise.png')
    const tile = page.locator('.mtile', { hasText: 'sunrise.png' })
    await see(tile, 'No alt text')
    // The new file opens on the side, where its alt text is saved on leaving the box.
    const side = page.getByRole('complementary', { name: 'File details' })
    await see(side.locator('.med-name'), 'sunrise.png')
    await side.getByLabel('Alt text').fill('The sun over the sea')
    await side.getByLabel('Alt text').blur()
    await see(page.locator('.toast'), 'Alt text saved')
    await gone(tile.locator('.mtile-warn'))
    const { items } = await api.ok('media.list')
    expect(items.find((m: any) => m.name === 'sunrise.png').alt).toBe('The sun over the sea')

    // Deleting asks once: the first click only arms the button.
    await side.getByRole('button', { name: 'Delete' }).click()
    expect(await tile.count()).toBe(1)
    await side.getByRole('button', { name: 'Click again to delete' }).click()
    await see(page.locator('.toast'), 'Deleted sunrise.png')
    await gone(tile)

    // An iPhone photo (HEIC) goes as a JPEG where the browser can read it (Safari; here a photo
    // Chromium can read stands in), and the server says what to do where it cannot.
    const file = page.locator('.med input[type=file]')
    await file.setInputFiles({ name: 'IMG_7.HEIC', mimeType: 'image/heic', buffer: PNG })
    await see(page.locator('.toast'), 'Uploaded IMG_7.jpg')
    const heic = Buffer.from('\0\0\0\x18ftypheic\0\0\0\0mif1heic')
    await file.setInputFiles({ name: 'IMG_8.HEIC', mimeType: 'image/heic', buffer: heic })
    await see(page.locator('.toast'), 'IMG_8.HEIC is an iPhone photo (HEIC).')
    const after = (await api.ok('media.list')).items.map((m: any) => [m.name, m.mime])
    expect(after).toContainEqual(['IMG_7.jpg', 'image/jpeg'])
    expect(after.map((m: any) => m[0])).not.toContain('IMG_8.HEIC')
    // A file picked while another still goes up goes up too.
    await file.setInputFiles({ name: 'one.png', mimeType: 'image/png', buffer: PNG })
    await file.setInputFiles({ name: 'two.png', mimeType: 'image/png', buffer: PNG })
    await until(async () => {
      const names = (await api.ok('media.list')).items.map((m: any) => m.name)
      return names.includes('one.png') && names.includes('two.png')
    })
    await gone(page.getByRole('button', { name: 'Uploading…' }))
    // A video shows how long it is.
    const clip = { name: 'walk.mp4', mimeType: 'video/mp4', buffer: Buffer.from(mp4(75)) }
    await file.setInputFiles(clip)
    await see(side.locator('.med-name'), 'walk.mp4')
    await see(side.locator('dd', { hasText: '1:15' }))
    await page.close()
  }, 30_000)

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
  }, 60_000)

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
  }, 30_000)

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
  }, 30_000)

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
  }, 30_000)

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
  }, 30_000)

  test('a long list in the queue shows 100 posts, and more on request', async () => {
    const api = await signIn(s, 'full', 'API')
    await api.ok('settings.finishSetup')
    const before = (await api.ok('state')).counts.draft
    const ids: string[] = []
    for (let i = 0; i < 105 - before; i++)
      ids.push(
        (await api.ok('posts.save', { channels: [], text: `Idea ${i}`, action: 'draft' })).id,
      )
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Long list')
    await page.goto(s.base + 'queue?filter=draft')
    await see(page.locator('.qmore'), '100 of 105')
    expect(await page.locator('.qrow').count()).toBe(100)
    await page.getByRole('button', { name: 'Show more' }).click()
    await gone(page.locator('.qmore'))
    expect(await page.locator('.qrow').count()).toBe(105)
    await page.close()
    for (const id of ids) await api.ok('posts.remove', { id })
  }, 30_000)

  test('drafts are listed newest first, and a day in another year shows its year', async () => {
    const api = await signIn(s, 'full', 'API')
    await api.ok('settings.finishSetup')
    const year = new Date().getFullYear() + 2
    const draft = async (text: string, at: string) =>
      (
        await api.ok('posts.save', {
          channels: [],
          text,
          action: 'draft',
          scheduledAt: new Date(`${year}-${at}Z`),
        })
      ).id
    const ids = [
      await draft('Far off, early', '03-10T08:00:00'),
      await draft('Far off', '03-10T12:00:00'),
      await draft('Further off', '03-12T12:00:00'),
    ]
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Far ahead')
    await page.goto(s.base + 'queue?filter=draft')
    const day = page.locator('.qg', { hasText: 'Far off' }).locator('.qg-label')
    await see(day, `Mar 10, ${year}`)
    const texts = await page.locator('.qrow .qr-text').allInnerTexts()
    expect(texts.filter((t) => t.includes(' off'))).toEqual([
      'Further off',
      'Far off',
      'Far off, early',
    ])
    await page.close()
    for (const id of ids) await api.ok('posts.remove', { id })
  })

  test('with a keyboard and a screen reader: posts say their status, focus stays in place, and results are said', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const { timezone } = await api.ok('settings.saveGeneral', {})
    await api.ok('settings.saveGeneral', { timezone: 'UTC' })
    const now = new Date()
    const ahead = (8 - now.getUTCDay()) % 7 || 7
    // Sunday next week: the last day, behind every hour of the week before it.
    const sunday = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + ahead + 6, 18),
    )
    const p = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Say my status',
      action: 'schedule',
      scheduledAt: sunday,
    })
    await uploadPng(api, 'keyboard.png')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 860 } }))
    await login(page, 'full', 'Keyboard')
    const lost = () => page.evaluate(() => document.activeElement === document.body)
    await page.getByRole('button', { name: 'Next week' }).click()
    // A card says what the colour shows, and its day.
    await see(
      page.getByRole('button', {
        name: new RegExp(`Say my status Scheduled, Sun ${sunday.getUTCDate()}$`),
      }),
    )
    // Tab reaches it without stopping at every empty hour of the week.
    await page.getByRole('button', { name: 'Today' }).focus()
    let tabs = 0
    while (tabs < 40) {
      await page.keyboard.press('Tab')
      tabs++
      if (await page.evaluate(() => document.activeElement?.textContent?.includes('Say my status')))
        break
    }
    expect(tabs).toBeLessThan(40)

    // The composer: a file picked from the library leaves focus on its alt text; a file removed,
    // on the text.
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Library' }).click()
    const lib = dialog.getByRole('group', { name: 'Media library' })
    await lib.locator('.lib-item', { hasText: 'keyboard.png' }).first().press('Enter')
    await see(dialog.getByLabel('Alt text for keyboard.png'))
    await until(async () => !(await lost()))
    expect(await page.evaluate(() => document.activeElement?.id)).toStartWith('alt-')
    await dialog.getByRole('button', { name: 'Remove keyboard.png' }).press('Enter')
    await gone(dialog.getByLabel('Alt text for keyboard.png'))
    await until(async () => (await page.evaluate(() => document.activeElement?.id)) === 'cm-text')
    await page.keyboard.press('Escape')
    await gone(dialog)

    // Testing a channel keeps focus on the button, and says how it went.
    await page.goto(s.base + 'settings/channels?ch=bluesky')
    const testIt = page.getByRole('button', { name: 'Test connection' })
    await testIt.press('Enter')
    await see(page.getByRole('status').filter({ hasText: 'Connected as' }))
    expect(await lost()).toBe(false)
    // Each step of a guide is read out: focus moves to its title, also going Back.
    await page.getByRole('button', { name: 'Step-by-step guide' }).click()
    const guide = page.getByRole('dialog')
    await guide.getByRole('button', { name: 'Next' }).press('Enter')
    await until(async () => page.evaluate(() => document.activeElement?.classList.contains('gd-t')))
    await guide.getByRole('button', { name: 'Back' }).press('Enter')
    await until(async () => page.evaluate(() => document.activeElement?.classList.contains('gd-t')))
    await page.keyboard.press('Escape')
    await api.ok('posts.remove', { id: p.id })
    await api.ok('settings.saveGeneral', { timezone })
    await page.close()
  }, 40_000)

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
  }, 60_000)

  test('no errors in the browser console', () => {
    expect(errors).toEqual([])
  })
})

describe('the calendar and queue over time', () => {
  let s2: Server
  let up2: ReturnType<typeof startUpstream>
  beforeAll(async () => {
    up2 = startUpstream()
    s2 = await startServer({ upstream: up2.url })
  })
  afterAll(async () => {
    await s2.stop()
    void up2.stop()
  })
  /** A signed-in page in a new browser, its clock faked from `time` on (null: the real clock). */
  async function open(time?: Date | null) {
    const page = await (
      await browser.newContext({ viewport: { width: 1440, height: 900 }, timezoneId: 'UTC' })
    ).newPage()
    if (time !== null) await page.clock.install(time ? { time } : {})
    await page.goto(s2.base)
    await page.getByRole('button', { name: SCOPE_LABEL.full, exact: true }).click()
    await page.locator('#code-in').fill(await s2.code('full', 'Laptop'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await gone(page.locator('#code-in'))
    return page
  }
  async function setUp(timezone: string) {
    const api = await signIn(s2, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    await api.ok('settings.saveGeneral', { timezone })
    return api
  }

  test('a calendar left open past midnight moves on to the new day, and Today shows this week', async () => {
    await setUp('UTC')
    const page = await open(new Date('2026-12-06T23:57:00Z'))
    await see(page.locator('.cal-range'), 'Nov 30 – Dec 6, 2026')
    await page.clock.fastForward('05:00')
    await page.getByRole('button', { name: 'Today', exact: true }).click()
    await see(page.locator('.cal-range'), 'Dec 7 – 13, 2026')
    await page.context().close()
  }, 30_000)

  test('late in the evening the now line still moves with the clock, and Week in the queue opens the week', async () => {
    await setUp('UTC')
    const page = await open(new Date('2026-12-02T21:45:00Z'))
    const today = page.locator('.dcol-today')
    await see(today.locator('.now'))
    const nine = (await today.getByRole('button', { name: / at 9 PM$/ }).boundingBox())!
    const line = (await today.locator('.now').boundingBox())!
    // 9:45 PM is three quarters down the 9 PM row.
    expect(line.y).toBeGreaterThan(nine.y + nine.height / 2)
    // The Calendar opens in the view it had last, but Week in the queue asks for the week.
    const views = page.getByRole('group', { name: 'Calendar view' })
    await views.getByRole('button', { name: 'Month' }).click()
    await see(page.locator('.calm'))
    await views.getByRole('button', { name: 'List' }).click()
    await see(page.locator('.queue'))
    await page.getByRole('group', { name: 'View' }).getByRole('button', { name: 'Week' }).click()
    await see(page.locator('.calw'))
    await page.context().close()
  }, 30_000)

  test('a post moved by someone else while you drag it ends the drag, and other posts still open', async () => {
    const api = await setUp('UTC')
    const now = new Date()
    const ahead = (8 - now.getUTCDay()) % 7 || 7 // next Monday
    const day = (n: number, hour: number) =>
      new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + ahead + n, hour),
      )
    const p = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Drag me',
      action: 'schedule',
      scheduledAt: day(1, 10),
    })
    await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Other post',
      action: 'schedule',
      scheduledAt: day(3, 11),
    })
    const page = await open()
    await page.getByRole('button', { name: 'Next week' }).click()
    const card = page.locator('.ev', { hasText: 'Drag me' })
    const b = (await card.boundingBox())!
    await page.mouse.move(b.x + 10, b.y + 10)
    await page.mouse.down()
    await page.mouse.move(b.x + 30, b.y + 30, { steps: 5 })
    // An agent moves it two weeks on; the calendar hears of it on its next refresh.
    await api.ok('posts.move', { id: p.id, at: day(15, 10) })
    await page.clock.fastForward('00:31')
    await card.waitFor({ state: 'detached' })
    await page.mouse.move(5, 5, { steps: 10 })
    await page.mouse.up()
    await page.locator('.ev', { hasText: 'Other post' }).click()
    expect(await page.locator('#cm-text').inputValue()).toBe('Other post')
    await page.context().close()
  }, 30_000)

  test('an open time in the queue taken meanwhile is offered no more', async () => {
    const api = await setUp('UTC')
    for (const id of ['bluesky', 'x', 'facebook'])
      await api.ok('channels.setPostingTimes', { id, times: ['15:47'] })
    const page = await open()
    await page.getByRole('button', { name: /^Queue/ }).click()
    const tomorrow = page.locator('.qg', { hasText: 'Tomorrow' })
    await see(tomorrow.locator('.qopen'))
    const d = new Date()
    await api.ok('posts.save', {
      channels: ['bluesky', 'x', 'facebook'],
      text: 'Agent took it',
      action: 'schedule',
      scheduledAt: new Date(
        Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 15, 47),
      ),
    })
    await page.clock.fastForward('00:31')
    await see(tomorrow.locator('.qrow', { hasText: 'Agent took it' }))
    await gone(tomorrow.locator('.qopen'))
    for (const id of ['bluesky', 'x', 'facebook'])
      await api.ok('channels.setPostingTimes', { id, times: [] })
    await page.context().close()
  }, 30_000)

  test('editing the words of a post at the second 1:30 AM, the night clocks go back, keeps its time', async () => {
    const api = await setUp('America/New_York')
    // 1:30 AM EST, after 1:30 AM EDT: half an hour after the clocks go back.
    const at = new Date(+nextClockChange('America/New_York', false) + 30 * 60_000)
    const p = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Second half hour',
      action: 'schedule',
      scheduledAt: at,
    })
    const page = await open()
    await page.goto(s2.base + `?post=${p.id}`)
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('Second half hour, typo fixed')
    await dialog.getByRole('button', { name: 'Schedule' }).click()
    await gone(dialog)
    expect(new Date((await api.ok('posts.get', { id: p.id })).scheduledAt)).toEqual(at)
    await api.ok('posts.remove', { id: p.id })
    await page.context().close()
  }, 30_000)

  test('a time zone changed in Settings while a post is open does not move the post', async () => {
    const api = await setUp('Asia/Ho_Chi_Minh')
    const at = new Date(`${new Date().getUTCFullYear() + 1}-01-05T02:00:00Z`) // 9:00 AM in Saigon
    const p = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Typo heer',
      action: 'schedule',
      scheduledAt: at,
    })
    const page = await open()
    await page.goto(s2.base + `?post=${p.id}`)
    const dialog = page.getByRole('dialog')
    await see(dialog.getByLabel('Post text'))
    // Changed in another tab; this one learns of it at its next look at the server.
    await api.ok('settings.saveGeneral', { timezone: 'UTC' })
    await page.clock.fastForward('00:31')
    await dialog.getByLabel('Post text').fill('Typo here')
    await dialog.getByRole('button', { name: 'Schedule' }).click()
    await gone(dialog)
    expect(new Date((await api.ok('posts.get', { id: p.id })).scheduledAt)).toEqual(at)
    await api.ok('posts.remove', { id: p.id })
    await page.context().close()
  }, 30_000)

  test('a week over New Year names both years, and a new post on today after the default time starts at the next hour', async () => {
    await setUp('UTC')
    const page = await open(new Date('2026-12-30T15:20:00Z'))
    await see(page.locator('.cal-range'), 'Dec 28, 2026 – Jan 3, 2027')
    await page.getByRole('button', { name: 'Month', exact: true }).click()
    await page.getByRole('button', { name: 'New post on Dec 30', exact: true }).click()
    const dialog = page.getByRole('dialog')
    expect(await dialog.getByLabel('Date').inputValue()).toBe('2026-12-30')
    expect(await dialog.getByLabel('Time').inputValue()).toBe('16:00')
    await page.context().close()
  }, 30_000)

  test('a scheduled post with its date cleared asks for a date instead of keeping the old one', async () => {
    const api = await setUp('UTC')
    const at = new Date(Date.now() + 3 * 86400_000)
    at.setUTCHours(10, 0, 0, 0)
    const p = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Clear my date',
      action: 'schedule',
      scheduledAt: at,
    })
    const page = await open()
    await page.goto(s2.base + `?post=${p.id}`)
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Date', { exact: true }).click()
    await page.keyboard.press('Backspace')
    await dialog.getByRole('button', { name: 'Schedule' }).click()
    await see(dialog.getByText('Pick a date and time.'))
    await api.ok('posts.remove', { id: p.id })
    await page.context().close()
  }, 30_000)
  test('the queue counts and badge follow a post as it goes out, and another tab never shows this one’s posts', async () => {
    const api = await setUp('UTC')
    const soon = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Going out soon',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 8_000),
    })
    const page = await open(null)
    await page.goto(s2.base + 'queue')
    const tabs = page.getByRole('group', { name: 'Filter posts' })
    const tab = async (name: string) =>
      (await tabs.getByRole('button', { name: new RegExp(`^${name}`) }).innerText()).replace(
        /\s+/g,
        ' ',
      )
    await see(page.locator('.qrow'), 'Going out soon')
    const scheduled = Number((await tab('Scheduled')).split(' ')[1])
    // It goes out: the count and the badge drop with the list, not half a minute later.
    await waitForPost(api, soon.id, 'published', 20_000)
    await page
      .locator('.qrow', { hasText: 'Going out soon' })
      .waitFor({ state: 'hidden', timeout: 8_000 })
    await until(async () => (await tab('Scheduled')) === `Scheduled ${scheduled - 1}`, 6_000)
    await api.ok('posts.remove', { id: soon.id })
    // On a slow line, the Failed tab starts empty while it loads, not with the scheduled posts.
    const later = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Next week',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 7 * 86400_000),
    })
    await page.reload()
    await see(page.locator('.qrow'), 'Next week')
    await page.route('**/api/rpc/posts/list', async (r) => {
      await new Promise((ok) => setTimeout(ok, 2000))
      await r.continue()
    })
    await tabs.getByRole('button', { name: /^Failed/ }).click()
    await page.waitForTimeout(500)
    expect(await page.locator('.qrow').count()).toBe(0)
    await api.ok('posts.remove', { id: later.id })
    await page.context().close()
  }, 60_000)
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
  }, 30_000)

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
  }, 30_000)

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
  }, 30_000)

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
    await waitForPost(c, soon.id, 'published', 20_000)
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
    await see(dialog.getByRole('heading', { name: 'Published post' }))
    expect(await page.locator('#cm-text').inputValue()).toBe('What went out')
    await page.close()
  }, 40_000)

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
    await c.ok('posts.move', { id: p.id, at: new Date(+at + 3600_000) })
    await page.goto(`${s.base}?post=${p.id}`)
    await see(page.locator('.toast'), 'Restored your unsaved changes')
    expect(await page.locator('#cm-text').inputValue()).toBe('Launch, with the long text I wrote')
    await c.ok('posts.remove', { id: p.id })
    await page.close()
  }, 30_000)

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
  }, 30_000)

  test('a double-click on Retry now tries again once, with no error', async () => {
    up.fail['api.x.com/2/tweets'] = { status: 403, body: { detail: 'Nope, not now.' }, times: 4 }
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Retry me twice', action: 'now' })
    await waitForPost(c, p.id, 'failed', 20_000)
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
    } finally {
      await c.ok('settings.setQueuePaused', { paused: false })
      await page.close()
    }
  }, 40_000)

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
  }, 30_000)
})

describe('settings saved from a page left open', () => {
  let s8: Server
  const up8 = startUpstream()
  beforeAll(async () => {
    s8 = await startServer({ upstream: up8.url })
    await (await signIn(s8)).ok('settings.finishSetup')
  })
  afterAll(async () => {
    await s8.stop()
    void up8.stop()
  })
  const open = async (path: string) => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await page.goto(s8.base)
    await page.getByRole('button', { name: 'Full', exact: true }).click()
    await page.locator('#code-in').fill(await s8.code('full', 'Laptop'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await gone(page.locator('#code-in'))
    await page.goto(s8.base + path)
    return page
  }

  test('a backup password set in a tab left open keeps the folder changed elsewhere, and a double-click saves once', async () => {
    const s3 = startS3()
    const c = await signIn(s8, 'full', 'API')
    const storage = {
      endpoint: s3.endpoint,
      bucket: s3.bucket,
      region: '',
      prefix: 'old/',
      accessKeyId: s3.accessKeyId,
    }
    try {
      await c.ok('backup.saveStorage', { ...storage, secretAccessKey: 's3-secret-value' })
      const page = await open('settings/backup')
      await see(page.getByLabel('Folder'))
      // Meanwhile, on another device, backups move to another folder.
      await c.ok('backup.saveStorage', { ...storage, prefix: 'new/' })
      const since = (await c.ok<any[]>('audit.list', { limit: 1 }))[0].id
      // Here only a password is added, with a double-click on a slow line.
      await page.locator('[aria-labelledby=s3-password]').fill('a-long-backup-password')
      s3.state.slowMs = 300
      await page.getByRole('button', { name: 'Save', exact: true }).dblclick()
      await see(page.locator('.toast'), 'Backup storage saved')
      await see(page.getByRole('button', { name: 'Save', exact: true }))
      s3.state.slowMs = 0
      const after = await c.ok('backup.state')
      expect(after.storage.prefix).toBe('new/')
      expect(after.passwordUpdatedAt).not.toBeNull()
      const log = (await c.ok<any[]>('audit.list', { action: 'backup.*' }))
        .filter((e) => e.id > since)
        .map((e) => e.summary)
      expect(log.toReversed()).toEqual([
        `Saved the backup storage: ${s3.bucket} at ${s3.endpoint}`,
        'Set a backup password',
      ])
      await page.close()
    } finally {
      await c.ok('backup.removeStorage')
      void s3.stop()
    }
  }, 30_000)

  test('backup storage removed and typed in again the same saves', async () => {
    const s3 = startS3()
    const c = await signIn(s8, 'full', 'API')
    try {
      const page = await open('settings/backup')
      const fill = async () => {
        await page.getByLabel('Endpoint').fill(s3.endpoint)
        await page.getByLabel('Bucket').fill(s3.bucket)
        await page.getByLabel('Access key ID').fill(s3.accessKeyId)
        await page.locator('[aria-labelledby=s3-secretAccessKey]').fill('s3-secret-value')
        await page.getByRole('button', { name: 'Save', exact: true }).click()
        await see(page.locator('.toast'), 'Backup storage saved')
      }
      await fill()
      await page.getByRole('button', { name: 'Remove storage' }).click()
      await page.getByRole('button', { name: 'Click again to remove' }).click()
      await see(page.locator('.toast'), 'Storage removed')
      await page.locator('.toast').first().waitFor({ state: 'detached', timeout: 15_000 })
      await fill()
      expect((await c.ok('backup.state')).storage.bucket).toBe(s3.bucket)
      await page.close()
    } finally {
      await c.ok('backup.removeStorage')
      void s3.stop()
    }
  }, 40_000)

  test('a key being pasted for one account stays when another account is turned on', async () => {
    const c = await signIn(s8, 'full', 'API')
    await connectAll(c)
    const m = await c.ok('channels.add', { platform: 'mastodon' })
    await c.ok('channels.setEnabled', { id: 'bluesky', enabled: false })
    const page = await open(`settings/channels?ch=${m.id}`)
    await see(page.locator('.cd-title'), 'Mastodon')
    await page.getByLabel('Server').fill('social.example')
    await page.getByRole('switch', { name: 'Use Bluesky' }).click()
    await until(
      async () => (await c.ok<any[]>('channels.list')).find((x) => x.id === 'bluesky').enabled,
    )
    await page.waitForTimeout(500)
    expect(await page.locator('.chan-detail .cd-title').innerText()).toBe('Mastodon')
    expect(await page.getByLabel('Server').inputValue()).toBe('social.example')
    await page.close()
  }, 30_000)
})

describe('a file opened in a tab of its own', () => {
  /** A real WebM video: 32 x 24 pixels, red, 0.4 seconds. */
  const WEBM = Buffer.from(
    'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAIUEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggEeTbuMU6uEHFO7a1OsggH+7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjAuMTYuMTAwV0GNTGF2ZjYwLjE2LjEwMESJiEB5AAAAAAAAFlSua8GuAQAAAAAAADjXgQFzxYgIvorIioVTdJyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAvrwgDgibCBILqBGJqBAhJUw2f8c3OgY8CAZ8iaRaOHRU5DT0RFUkSHjUxhdmY2MC4xNi4xMDBzc9ZjwItjxYgIvorIioVTdGfIoUWjh0VOQ09ERVJEh5RMYXZjNjAuMzEuMTAyIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDAuNDAwMDAwMDAwAB9DtnXa54EAo76BAACAEAMAnQEqIAAYAABHCIWFiIWEiAICAnWqA/gD+gIIWQy9AP79bvP/45k3MMT/jm3/8WE8DijI//FRAKOVgQDIALEBAAEQEAAYABhYL/QACHAAHFO7a5G7j7OBALeK94EB8YIBn/CBAw==',
    'base64',
  )

  test('a video from the library plays, with nothing blocked', async () => {
    const c = await signIn(s, 'full', 'API')
    const v = await upload(c, WEBM, 'clip.webm')
    const ctx = await browser.newContext()
    const [name, value] = c.cookie.split('=')
    await ctx.addCookies([{ name, value, url: s.base }])
    const page = await ctx.newPage()
    const blocked: string[] = []
    page.on('console', (m) => {
      if (m.text().includes('Content Security Policy')) blocked.push(m.text())
    })
    // As "Open video in new tab", or a pasted "Copy video address".
    await page.goto(s.base + v.path)
    await page.waitForFunction(() => document.querySelector('video')?.videoWidth, null, {
      timeout: T,
    })
    expect(blocked).toEqual([])
    await ctx.close()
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
  }, 30_000)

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
  }, 30_000)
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

  test('deleting the post you are editing says Post deleted, and New post opens empty', async () => {
    const p = await api.ok('posts.save', { channels: ['x'], text: 'Old plan', action: 'draft' })
    const { page, dialog } = await open('Desk', `?post=${p.id}`)
    try {
      await see(dialog.getByRole('heading', { name: 'Edit draft' }))
      await dialog.getByLabel('Post text').fill('Old plan, half rewritten')
      await dialog.getByRole('button', { name: 'Delete' }).click()
      await dialog.getByRole('button', { name: 'Click again to delete' }).click()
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
  }, 30_000)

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
      await dialog.getByRole('button', { name: 'Click again to take it down everywhere' }).click()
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
  }, 30_000)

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
  }, 30_000)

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
      await waitForPost(api, p.id, 'published', 20_000)
      // Not sure it went, the person rewrites it as a draft: told it went out, the words stay.
      await dialog.getByLabel('Post text').fill('Flash sale v2')
      await dialog.getByRole('button', { name: 'Save draft' }).click()
      await see(dialog.getByRole('alert'), 'This post went out meanwhile')
      expect(await dialog.getByLabel('Post text').inputValue()).toBe('Flash sale v2')
    } finally {
      await page.close()
    }
  }, 40_000)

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
  }, 40_000)
})

describe('the Calendar and Queue screens', () => {
  const up2 = startUpstream()
  let s2: Server
  let browser2: Browser
  const T = 10_000
  const shows = (l: Locator, text?: string | RegExp) =>
    (text ? l.filter({ hasText: text }) : l).first().waitFor({ timeout: T })
  beforeAll(async () => {
    s2 = await startServer({ upstream: up2.url })
    browser2 = await chromium.launch()
    const api = await signIn(s2, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    await api.ok('settings.saveGeneral', { timezone: 'UTC' })
  })
  afterAll(async () => {
    await browser2?.close()
    await s2.stop()
    void up2.stop()
  })
  /** A signed-in page, the browser in UTC, its clock faked from `time` when given. */
  async function open(opts: { time?: Date; scope?: Scope } = {}) {
    const ctx = await browser2.newContext({
      viewport: { width: 1440, height: 900 },
      timezoneId: 'UTC',
    })
    const page = await ctx.newPage()
    if (opts.time) await page.clock.install({ time: opts.time })
    await page.goto(s2.base)
    const scope = opts.scope ?? 'full'
    await page.getByRole('button', { name: SCOPE_LABEL[scope], exact: true }).click()
    await page.locator('#code-in').fill(await s2.code(scope, 'Laptop'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await page.locator('#code-in').waitFor({ state: 'hidden', timeout: T })
    return page
  }
  const failOnX = async (text: string) => {
    const api = await signIn(s2, 'full', 'API')
    up2.fail['api.x.com/2/tweets'] = {
      status: 403,
      body: { detail: 'Duplicate content.' },
      times: 1,
    }
    const p = await api.ok('posts.save', { channels: ['x'], text, action: 'now' })
    await waitForPost(api, p.id, 'failed')
    return { api, id: p.id }
  }

  test('the Failed tab showing other channels says a post failed on another one, and shows all', async () => {
    const { api, id } = await failOnX('Failed on X')
    const page = await open()
    await page.goto(s2.base + 'queue')
    await page.getByLabel('Show posts for').selectOption({ label: 'Bluesky' })
    await page
      .getByRole('group', { name: 'Filter posts' })
      .getByRole('button', { name: /^Failed/ })
      .click()
    await shows(page.locator('.empty'), '1 post failed on other channels.')
    await page.getByRole('button', { name: 'Show all channels' }).click()
    await shows(page.locator('.qrow', { hasText: 'Failed on X' }))
    await api.ok('posts.remove', { id })
    await page.context().close()
  }, 30_000)

  test('a calendar link with a mistyped date opens this week', async () => {
    const page = await open({ time: new Date('2027-03-03T12:00:00Z') })
    await page.goto(s2.base + '?d=2027-13-01')
    await shows(page.locator('.cal-range'), 'Mar 1 – 7, 2027')
    await page.context().close()
  }, 30_000)

  test('tapping Calendar or Queue again keeps the week or tab, in the address too, with no step for Back', async () => {
    const page = await open({ time: new Date('2027-03-03T12:00:00Z') })
    const nav = page.getByRole('navigation', { name: 'Main' })
    const range = page.locator('.cal-range')
    await page.getByRole('button', { name: 'Next week' }).click()
    await shows(range, 'Mar 8 – 14, 2027')
    const steps = await page.evaluate(() => history.length)
    await nav.getByRole('button', { name: /^Calendar/ }).click()
    expect(new URL(page.url()).search).toBe('?d=2027-03-10')
    expect(await page.evaluate(() => history.length)).toBe(steps)
    await page.reload()
    await shows(range, 'Mar 8 – 14, 2027')
    await nav.getByRole('button', { name: /^Queue/ }).click()
    const tabs = page.getByRole('group', { name: 'Filter posts' })
    await tabs.getByRole('button', { name: /^Failed/ }).click()
    await nav.getByRole('button', { name: /^Queue/ }).click()
    expect(new URL(page.url()).search).toBe('?filter=failed')
    await page.reload()
    await shows(tabs.getByRole('button', { name: /^Failed/, pressed: true }))
    await page.context().close()
  }, 30_000)

  test('a screen reader hears a post’s channel by name, and its day in the month view', async () => {
    const api = await signIn(s2, 'full', 'API')
    // A year to come with March 10 on a Wednesday.
    const y = yearLike(2027)
    const p = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Name my day',
      action: 'schedule',
      scheduledAt: new Date(`${y}-03-10T14:00:00Z`),
    })
    const page = await open({ time: new Date(`${y}-03-03T12:00:00Z`) })
    await page.getByRole('button', { name: 'Next week' }).click()
    await shows(
      page.getByRole('button', {
        name: '2:00 PM Bluesky Name my day Scheduled, Wed 10',
        exact: true,
      }),
    )
    await page
      .getByRole('group', { name: 'Calendar view' })
      .getByRole('button', { name: 'Month' })
      .click()
    await shows(
      page.getByRole('button', { name: '2:00 PM Name my day Scheduled, Wed Mar 10', exact: true }),
    )
    await api.ok('posts.remove', { id: p.id })
    await page.context().close()
  }, 30_000)

  test('a Draft session is not told to try a failed post again or to resume the queue', async () => {
    const { api, id } = await failOnX('Failed, seen by Draft')
    await api.ok('settings.setQueuePaused', { paused: true })
    const page = await open({ scope: 'draft' })
    await shows(page.locator('.fail-bar'), '1 post failed to publish. Open it to see why.')
    await shows(page.locator('.qpaused'), 'Nothing will be published until it is resumed.')
    await api.ok('settings.setQueuePaused', { paused: false })
    await api.ok('posts.remove', { id })
    await page.context().close()
  }, 30_000)
})

describe('the Inbox screen', () => {
  let browser2: Browser
  const live: { s: Server; up: ReturnType<typeof startUpstream> }[] = []
  beforeAll(async () => {
    browser2 = await chromium.launch()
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
    await page.clock.fastForward(61_000)
    await see(page.locator('.ib-pane .bubble'), 'Where can I buy it?')
    await page.close()
  }, 45_000)

  test('a conversation whose channel was removed on another device closes', async () => {
    const { up2, api, remote, open, base } = await fresh(['x'])
    up2.state.xMentions = [xMention(remote('x'), '920', 'Old account question')]
    await api.ok('inbox.sync')
    const page = await open()
    await page.goto(base + 'inbox')
    await see(page.locator('.ib-pane .bubble'), 'Old account question')
    await api.ok('channels.remove', { id: 'x' })
    await page.clock.fastForward(61_000)
    await see(page.locator('.ib-list .empty'), 'All caught up.')
    await gone(page.locator('.ib-pane .bubble'))
    expect(await page.locator('#reply-in').count()).toBe(0)
    await page.close()
  }, 45_000)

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
      '- button "Inbox 2 unread"',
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
    await page.close()
  }, 45_000)
})

describe('the Channels settings screen', () => {
  const up2 = startUpstream()
  let browser2: Browser
  const servers: Server[] = []
  beforeAll(async () => {
    browser2 = await chromium.launch()
  })
  afterAll(async () => {
    await browser2?.close()
    for (const x of servers) await x.stop()
    void up2.stop()
  })
  /** A server of its own, set up, and an API client on it. */
  async function fresh() {
    const srv = await startServer({ upstream: up2.url })
    servers.push(srv)
    const api = await signIn(srv, 'full', 'Phone')
    await api.ok('settings.finishSetup')
    return { srv, api }
  }
  async function open(srv: Server, path: string, scope: Scope = 'full') {
    const page = await browser2.newPage({ viewport: { width: 1280, height: 900 } })
    await page.goto(srv.base + path)
    await page.getByRole('button', { name: SCOPE_LABEL[scope], exact: true }).click()
    await page.locator('#code-in').fill(await srv.code(scope, 'Laptop'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await gone(page.locator('#code-in'))
    return page
  }

  test('an account with its keys saved but not signed in says "Not set up", not that keys are missing', async () => {
    const { srv, api } = await fresh()
    await api.ok('channels.add', { platform: 'facebook' })
    await api.ok('channels.saveKeys', { id: 'facebook', keys: { appId: '123', appSecret: 'sec' } })
    const page = await open(srv, 'settings/channels?ch=facebook')
    await see(page.getByRole('button', { name: 'Save and connect Facebook' }))
    expect(await page.locator('.chan-list .st').innerText()).toBe('Not set up')
    expect(await page.locator('.cd-head .st').innerText()).toBe('Not set up')
    await signInOn(api, 'facebook')
    await page.reload()
    await see(page.locator('.cd-head .st'), 'Connected')
    await page.close()
  }, 45_000)

  test('two accounts on one platform not connected yet are told apart by name', async () => {
    const { srv, api } = await fresh()
    await api.ok('channels.add', { platform: 'mastodon' })
    await api.ok('channels.add', { platform: 'mastodon' })
    const page = await open(srv, 'settings/channels')
    const rows = page.locator('.chan-list .prow-main')
    await see(rows)
    const names = (await api.ok<any[]>('channels.list')).map((x) => x.name)
    expect(new Set(names).size).toBe(2)
    for (const [i, n] of names.entries()) expect(await rows.nth(i).innerText()).toContain(n)
    await page.close()
  }, 45_000)

  test('a page left open shows an account removed on another device gone', async () => {
    const { srv, api } = await fresh()
    await connectTelegram(api)
    await connectMastodon(api)
    const page = await open(srv, 'settings/channels?ch=telegram')
    await see(page.getByRole('switch', { name: 'Use Mastodon' }))
    await api.ok('channels.remove', { id: 'mastodon' })
    // The page looks every 30 seconds.
    await page
      .getByRole('switch', { name: 'Use Mastodon' })
      .waitFor({ state: 'hidden', timeout: 35_000 })
    await page.close()
  }, 58_000)

  test('a Read session with no accounts is told only a Full session can add one', async () => {
    const { srv } = await fresh()
    const page = await open(srv, 'settings/channels', 'read')
    await see(page.getByRole('heading', { name: 'No accounts yet' }))
    await see(page.locator('.add-acc'), 'Only a Full session can add accounts.')
    await page.close()
  }, 45_000)

  test('with a keyboard, Remove account, its Cancel and Turn on keep focus where the person is', async () => {
    const { srv, api } = await fresh()
    await connectTelegram(api)
    const page = await open(srv, 'settings/channels?ch=telegram')
    const focused = () => page.evaluate(() => document.activeElement?.className ?? '')
    await page.getByRole('button', { name: 'Remove account' }).press('Enter')
    await see(page.getByRole('button', { name: 'Remove Telegram' }))
    // On the warning, so it is read out.
    expect(await focused()).toBe('bk-restore')
    await page.getByRole('button', { name: 'Cancel' }).press('Enter')
    await see(page.getByRole('button', { name: 'Remove account' }))
    expect(await focused()).toBe('ghost danger')
    await api.ok('channels.setEnabled', { id: 'telegram', enabled: false })
    await page.reload()
    await page.getByRole('button', { name: 'Turn on Telegram' }).press('Enter')
    await see(page.getByRole('button', { name: 'Test connection' }))
    expect(await focused()).toBe('cd-title')
    await page.close()
  }, 45_000)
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
  }, 40_000)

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
  }, 40_000)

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
  }, 40_000)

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
  }, 40_000)
})

describe('the Backups screen', () => {
  const s3 = startS3()
  let s2: Server
  let browser2: Browser
  const where = (extra: object = {}) => ({
    endpoint: s3.endpoint,
    bucket: s3.bucket,
    region: '',
    prefix: '',
    accessKeyId: s3.accessKeyId,
    ...extra,
  })
  beforeAll(async () => {
    s2 = await startServer()
    browser2 = await chromium.launch()
    const api = await signIn(s2, 'full', 'API')
    await api.ok('settings.finishSetup')
    await api.ok(
      'backup.saveStorage',
      where({ secretAccessKey: 's3-secret-value', password: 'correct horse battery' }),
    )
    await api.ok('backup.now')
    await Bun.sleep(1100) // names carry the second
    await api.ok('backup.now')
  })
  afterAll(async () => {
    await browser2?.close()
    await s2?.stop()
    void s3.stop()
  })
  async function open(scope: Scope = 'full', srv = s2) {
    const page = await browser2.newPage({ viewport: { width: 1280, height: 900 } })
    await page.goto(srv.base)
    await page.getByRole('button', { name: SCOPE_LABEL[scope], exact: true }).click()
    await page.locator('#code-in').fill(await srv.code(scope, 'Laptop'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await gone(page.locator('#code-in'))
    await page.goto(srv.base + 'settings/backup')
    return page
  }

  test('a screen reader hears the Test connection result, and which backup each Restore restores', async () => {
    const page = await open()
    const card = page.locator('.card', { hasText: 'Backup storage' })
    await page.getByRole('button', { name: 'Test connection' }).click()
    await see(card.getByRole('status'), 'Connected.')
    const names = [...s3.objects.keys()].map((k) => k.replace(/^.*\//, ''))
    for (const n of names) await see(page.getByRole('button', { name: `Restore ${n}` }))
    await page.close()
  })

  test('Replace pressed with the keyboard puts the cursor in the new field', async () => {
    const page = await open()
    await page.getByRole('button', { name: 'Replace Secret access key' }).press('Enter')
    await see(page.getByLabel('Secret access key'))
    expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-labelledby'))).toBe(
      's3-secretAccessKey',
    )
    await page.close()
  })

  test('a Read session is not told about a Download it does not have', async () => {
    const page = await open('read')
    await see(page.getByText('Only a Full session can change backups.'))
    expect(await page.getByText('Download works without storage.').count()).toBe(0)
    await page.close()
  })

  test('a backup the storage refuses says so in a sentence of its own', async () => {
    const api = await signIn(s2, 'full', 'API')
    s3.state.fail = 100
    try {
      await api.err('backup.now')
    } finally {
      s3.state.fail = 0
    }
    const page = await open()
    const strip = page.locator('.bk-failbar', { hasText: 'The last backup failed' })
    await see(strip)
    expect(await strip.innerText()).toBe(
      'The last backup failed just now: The storage answered InternalError. Check the storage above, then back up now.',
    )
    await page.close()
    await Bun.sleep(1100)
    await api.ok('backup.now')
  })

  test('Restore this backup says it is getting the backup, and a second click restores once', async () => {
    const slow = startS3()
    const fresh = await startServer()
    let back: Server | null = null
    try {
      const c = await signIn(fresh, 'full', 'API')
      await c.ok('settings.finishSetup')
      await c.ok('backup.saveStorage', {
        endpoint: slow.endpoint,
        bucket: slow.bucket,
        region: '',
        prefix: '',
        accessKeyId: slow.accessKeyId,
        secretAccessKey: 's3-secret-value',
      })
      const b = await c.ok('backup.now')
      const page = await open('full', fresh)
      await page.getByRole('button', { name: `Restore ${b.name}` }).click()
      // A large backup on a slow line.
      slow.state.slowMs = 1500
      const go = page.getByRole('button', { name: 'Restore this backup' })
      await go.click()
      await see(page.getByRole('button', { name: 'Getting the backup…' }))
      expect(await page.getByRole('button', { name: 'Getting the backup…' }).isDisabled()).toBe(
        true,
      )
      expect(await fresh.proc.exited).toBe(0)
      await page.close()
      slow.state.slowMs = 0
      back = await startServer({ dataDir: fresh.dataDir })
      const c2 = signIn(back, 'full', 'API')
      const started = await until(async () => {
        const t = (await (await c2).ok<any[]>('audit.list', { action: 'backup.restore' })).map(
          (e) => e.summary,
        )
        return t.some((x) => x.startsWith('Restored')) && t
      })
      expect(started.filter((x) => x.startsWith('Started restoring'))).toHaveLength(1)
    } finally {
      await (back ?? fresh).stop()
      void slow.stop()
    }
  }, 60_000)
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
    browser = await chromium.launch()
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
  }, 30_000)

  test('a time of week with one engagement is read out as "1 engagement"', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await login(page, s, 'full', 'Reader')
    await page.goto(new URL('analytics', s.base).toString())
    await page.locator('.hm').first().waitFor({ timeout: T })
    const busy = (await page.locator('.hmap .hm .sr').allInnerTexts()).filter(
      (t) => !t.endsWith(': 0 engagements'),
    )
    expect(busy).toHaveLength(1)
    expect(busy[0]).toMatch(/^\w{3} \d+–\d+h: 1 engagement$/)
    expect(await page.locator('.hmap .hm[title$=": 1 engagement"]').count()).toBe(1)
    await page.close()
  }, 30_000)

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
  }, 30_000)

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
    await page.getByRole('button', { name: 'Analytics' }).first().waitFor({ timeout: T })
    await Bun.sleep(2000)
    await see(page.getByRole('status'), 'Loading the numbers…')
    await page.locator('.an').waitFor({ timeout: T })
    await page.close()
    await s2.stop()
    void up2.stop()
  }, 40_000)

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
  }, 40_000)
})

describe('the Queue and Calendar with a keyboard and on a phone', () => {
  let s: Server, up: ReturnType<typeof startUpstream>, browser: Browser
  let c: Awaited<ReturnType<typeof signIn>>
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    await c.ok('settings.saveGeneral', { timezone: 'UTC' })
    browser = await chromium.launch()
  })
  afterAll(async () => {
    await browser?.close()
    await s.stop()
    void up.stop()
  })
  /** A signed-in page, the browser in UTC like the workspace. */
  async function open(scope: Scope = 'full', viewport = { width: 1440, height: 900 }) {
    const page = await (await browser.newContext({ viewport, timezoneId: 'UTC' })).newPage()
    await page.goto(s.base)
    await page.getByRole('button', { name: SCOPE_LABEL[scope], exact: true }).click()
    await page.locator('#code-in').fill(await s.code(scope, 'Laptop'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await gone(page.locator('#code-in'))
    return page
  }
  /** Focus fell to the page itself: a keyboard user starts again from the top. */
  const lost = (page: Page) => page.evaluate(() => document.activeElement === document.body)

  test('Add to queue while the queue is paused says the post waits', async () => {
    await c.ok('settings.setQueuePaused', { paused: true })
    const page = await open()
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.locator('#cm-text').fill('Queued while paused')
    const add = dialog.getByRole('button', { name: 'Add to queue' })
    await until(async () => add.isEnabled())
    await add.click()
    const toast = page.locator('.toast').first()
    await toast.waitFor({ timeout: T })
    const said = await toast.innerText()
    await page.context().close()
    await c.ok('settings.setQueuePaused', { paused: false })
    for (const x of await c.ok<any[]>('posts.list', { status: ['scheduled'] }))
      if (x.text === 'Queued while paused') await c.ok('posts.remove', { id: x.id })
    // As Publish now does, and as an agent is told: nothing goes out until it is resumed.
    expect(said).toMatch(/paused/i)
  })

  test('Resume pressed with the keyboard keeps focus on the page', async () => {
    await c.ok('settings.setQueuePaused', { paused: true })
    const page = await open()
    await page.goto(s.base + 'queue')
    await page.locator('.qpaused').getByRole('button', { name: 'Resume' }).press('Enter')
    await page.locator('.qpaused').waitFor({ state: 'hidden', timeout: T })
    await Bun.sleep(300)
    const gone = await lost(page)
    await page.context().close()
    await c.ok('settings.setQueuePaused', { paused: false })
    expect(gone).toBe(false)
  })

  test('removing a posting time keeps focus in the posting times', async () => {
    await c.ok('channels.setPostingTimes', { id: 'x', times: ['07:30', '12:00'] })
    const page = await open()
    await page.goto(s.base + 'queue')
    await page.getByRole('button', { name: 'Posting times' }).click()
    await page.getByRole('button', { name: /^Remove 7:30 AM/ }).press('Enter')
    await page.getByRole('button', { name: /^Remove 7:30 AM/ }).waitFor({ state: 'hidden' })
    await Bun.sleep(300)
    const gone = await lost(page)
    await page.context().close()
    await c.ok('channels.setPostingTimes', { id: 'x', times: [] })
    expect(gone).toBe(false)
  })

  for (const how of ['Escape', 'Cancel', 'Add'] as const)
    test(`closing a new posting time with ${how} puts focus back on Add time`, async () => {
      const page = await open()
      await page.goto(s.base + 'queue')
      await page.getByRole('button', { name: 'Posting times' }).click()
      const row = page.locator('.qs-row', { hasText: 'Bluesky' })
      await row.getByRole('button', { name: 'Add time' }).press('Enter')
      const input = row.locator('input[type=time]')
      if (how === 'Escape') await input.press('Escape')
      else {
        await input.fill('21:15')
        await row.getByRole('button', { name: how, exact: true }).press('Enter')
      }
      await row.getByRole('button', { name: 'Add time' }).waitFor({ timeout: T })
      await Bun.sleep(300)
      const gone = await lost(page)
      await page.context().close()
      await c.ok('channels.setPostingTimes', { id: 'bluesky', times: [] })
      expect(gone).toBe(false)
    })

  test('a day in the month view says a post on it failed', async () => {
    up.fail['api.x.com/2/tweets'] = {
      status: 403,
      body: { detail: 'Duplicate content.' },
      times: 1,
    }
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Failed on X', action: 'now' })
    await waitForPost(c, p.id, 'failed')
    const page = await open('full', { width: 390, height: 844 })
    await page
      .getByRole('group', { name: 'Calendar view' })
      .getByRole('button', { name: 'Month' })
      .click()
    // The red dot is the only sign: a screen reader hears "1 post", not that it failed. (Waits
    // for the post: before the month loads the day says "0 posts".)
    const day = page.locator('.mday-today').getByRole('button', { name: /^\w+ \d+: 1 post\b/ })
    await day.waitFor({ timeout: T })
    const name = await day.getAttribute('aria-label')
    await page.context().close()
    await c.ok('posts.remove', { id: p.id })
    expect(name).toMatch(/failed/i)
  })
})

describe('the Access screen', () => {
  let s: Server, browser: Browser
  beforeAll(async () => {
    s = await startServer()
    browser = await chromium.launch()
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
  })
  afterAll(async () => {
    await browser?.close()
    await s.stop()
  })
  async function login(page: Page, name: string) {
    await page.goto(s.base)
    await page.locator('#code-in').fill(await s.code('full', name))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await gone(page.locator('#code-in'))
  }

  test('each Revoke button says which device it signs out', async () => {
    await signIn(s, 'read', 'Kitchen iPad')
    await signIn(s, 'draft', 'Work phone')
    const page = await browser.newPage()
    try {
      await login(page, 'Desk')
      await page.goto(s.base + 'settings/access')
      await page.locator('.sess-row', { hasText: 'Work phone' }).waitFor()
      // A screen reader lists the buttons: "Revoke, Revoke, Revoke" does not say which is which.
      expect(await page.getByRole('button', { name: /Revoke.*Kitchen iPad/ }).count()).toBe(1)
      expect(await page.getByRole('button', { name: /Revoke.*Work phone/ }).count()).toBe(1)
    } finally {
      await page.close()
    }
  }, 30_000)

  test('after revoking a device with the keyboard, focus stays in the Sessions card', async () => {
    await signIn(s, 'read', 'Lost laptop')
    const page = await browser.newPage()
    try {
      await login(page, 'Keyboard desk')
      await page.goto(s.base + 'settings/access')
      const row = page.locator('.sess-row', { hasText: 'Lost laptop' })
      await row.getByRole('button').first().focus()
      await page.keyboard.press('Enter')
      await page.keyboard.press('Enter')
      await row.waitFor({ state: 'hidden', timeout: 10_000 })
      // The button pressed is gone: focus must not fall back to the top of the page.
      expect(await page.evaluate(() => document.activeElement === document.body)).toBe(false)
    } finally {
      await page.close()
    }
  }, 30_000)

  test('the "Click again" confirmations fit the smallest phone', async () => {
    await signIn(s, 'read', 'Old tablet')
    const phone = devices['iPhone SE']
    const ctx = await browser.newContext({ ...phone })
    try {
      const page = await ctx.newPage()
      await login(page, 'Small phone')
      await page.goto(s.base + 'settings/access')
      await page
        .locator('.sess-row', { hasText: 'Old tablet' })
        .getByRole('button', { name: /Revoke/ })
        .click()
      expect(await cutOff(page, phone.viewport.width)).toEqual([])
      await page.getByRole('button', { name: 'Sign out other devices' }).click()
      expect(await cutOff(page, phone.viewport.width)).toEqual([])
    } finally {
      await ctx.close()
    }
  }, 30_000)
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
    }, 30_000)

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
      // Headless Chromium has no push service: a stand-in, as in web-app.test.ts.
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
    }, 40_000)

    test('the strip that says Wingpost cannot be reached goes away by itself once the server answers again', async () => {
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
        await page.unroute('**/api/rpc/**')
        // It is back, and the app state loads again, but the strip stays, saying the page may be
        // empty or out of date, until Try again or leaving the tab.
        await hidden(bar, 40_000)
      } finally {
        await ctx.close()
      }
    }, 60_000)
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
  }, 40_000)

  test('opened at a .localhost address, notifications can be turned on', async () => {
    const s = await startServer()
    const ctx = await browser.newContext()
    // Headless Chromium has no push service: a stand-in, as in web-app.test.ts.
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
  }, 40_000)
})

describe('many posts at one time, and Back after a closed post', () => {
  let s: Server, up: ReturnType<typeof startUpstream>, browser: Browser, api: Client
  const T = 10_000

  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    browser = await chromium.launch()
    api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    await api.ok('settings.saveGeneral', { timezone: 'UTC' })
  })
  afterAll(async () => {
    await browser?.close()
    await s.stop()
    void up.stop()
  })

  async function open(name: string): Promise<Page> {
    const ctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      timezoneId: 'UTC',
    })
    const page = await ctx.newPage()
    await page.goto(s.base)
    await page.getByRole('button', { name: SCOPE_LABEL.full, exact: true }).click()
    await page.locator('#code-in').fill(await s.code('full', name))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await page.locator('#code-in').waitFor({ state: 'hidden', timeout: T })
    return page
  }

  /** Monday next week, at this hour (UTC): always in the future, on the "Next week" page. */
  function nextWeek(n: number, hour: number) {
    const now = new Date()
    const ahead = (8 - now.getUTCDay()) % 7 || 7
    return new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + ahead + n, hour),
    )
  }

  describe('calendar and queue', () => {
    test('six posts at the same time in the week show two with their whole time, and list the rest', async () => {
      const at = nextWeek(2, 10)
      const ids: string[] = []
      const save = async (ch: string, text: string, scheduledAt: Date) =>
        ids.push(
          (await api.ok('posts.save', { channels: [ch], text, action: 'schedule', scheduledAt }))
            .id,
        )
      for (const ch of ['bluesky', 'x', 'facebook', 'bluesky', 'x', 'facebook'])
        await save(ch, `Launch on ${ch}`, at)
      // The hour after is crowded too.
      for (const ch of ['bluesky', 'x', 'facebook'])
        await save(ch, `Recap on ${ch}`, nextWeek(2, 11))
      const page = await open('Laptop')
      await page.getByRole('button', { name: 'Next week' }).click()
      const cards = page.locator('.ev', { hasText: 'Launch on' })
      await cards.nth(1).waitFor({ timeout: T })
      // Each card's time ("10:00 AM") fits inside the card, not cut off at its edge.
      const cut = await cards.evaluateAll((els) =>
        els.map((ev) => {
          const t = ev.querySelector('.ev-time')!
          const r = document.createRange()
          r.selectNodeContents(t)
          return r.getBoundingClientRect().right > ev.getBoundingClientRect().right
        }),
      )
      expect(cut).toEqual([false, false])
      // The other four are a tap away, each opening its post.
      const more = page.getByRole('button', { name: /^4 more posts from 10:00 AM/ })
      await more.click()
      const items = page.locator('.ev-more-item')
      expect(await items.count()).toBe(4)
      // The open list sits over the next hour's "+1 more", and each post in it can be dragged.
      const onTop = await items.evaluateAll((els) =>
        els.map((el) => {
          const r = el.getBoundingClientRect()
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
          return el.contains(hit) && el.getAttribute('draggable') === 'true'
        }),
      )
      expect(onTop).toEqual([true, true, true, true])
      await items.first().click()
      await page.getByRole('dialog').waitFor({ timeout: T })
      await page.context().close()
      for (const id of ids) await api.ok('posts.remove', { id })
    }, 30_000)

    test('after closing a post in the queue and picking another tab, Back leaves the queue in one press', async () => {
      const p = await api.ok('posts.save', {
        channels: ['bluesky'],
        text: 'Open and close me',
        action: 'schedule',
        scheduledAt: nextWeek(1, 11),
      })
      const page = await open('Laptop')
      const nav = page.getByRole('navigation', { name: 'Main' })
      await nav.getByRole('button', { name: /^Queue/ }).click()
      await page.locator('.qrow', { hasText: 'Open and close me' }).click()
      const dialog = page.getByRole('dialog')
      await dialog.waitFor({ timeout: T })
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden', timeout: T })
      const tabs = page.getByRole('group', { name: 'Filter posts' })
      await tabs.getByRole('button', { name: /^Drafts/ }).click()
      await nav.getByRole('button', { name: /^Calendar/ }).click()
      await page.locator('.cal-range').waitFor({ timeout: T })
      // Back: the queue, on the Drafts tab it was left on.
      await page.goBack()
      await tabs.getByRole('button', { name: /^Drafts/, pressed: true }).waitFor({ timeout: T })
      // Back again: the calendar the queue was opened from, not the queue a second time.
      await page.goBack()
      await page.waitForTimeout(300)
      expect(new URL(page.url()).pathname).toBe(new URL(s.base).pathname)
      expect(await page.locator('.cal-range').count()).toBe(1)
      await page.context().close()
      await api.ok('posts.remove', { id: p.id })
    }, 30_000)
    test('Back from the queue returns to the week looked at, also after a post was opened and closed there', async () => {
      const p = await api.ok('posts.save', {
        channels: ['bluesky'],
        text: 'Peek at me',
        action: 'schedule',
        scheduledAt: nextWeek(1, 12),
      })
      const page = await open('Laptop')
      const range = page.locator('.cal-range')
      await page.getByRole('button', { name: 'Next week' }).click()
      await page.locator('.ev', { hasText: 'Peek at me' }).click()
      const dialog = page.getByRole('dialog')
      await dialog.waitFor({ timeout: T })
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden', timeout: T })
      await page.getByRole('button', { name: 'Next week' }).click()
      const looked = await range.textContent()
      await page
        .getByRole('navigation', { name: 'Main' })
        .getByRole('button', { name: /^Queue/ })
        .click()
      await page.locator('.queue').waitFor({ timeout: T })
      await page.goBack()
      await range.waitFor({ timeout: T })
      await page.waitForTimeout(300)
      expect(await range.textContent()).toBe(looked)
      await page.context().close()
      await api.ok('posts.remove', { id: p.id })
    }, 30_000)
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
    }, 30_000)

    test('a post already out on X does not count new words against X, which never gets them', async () => {
      up.fail['com.atproto.repo.createRecord'] = { status: 400, body: {}, times: 4 }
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
    }, 30_000)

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
    }, 30_000)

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
    }, 30_000)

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
        await page.waitForTimeout(1500)
        const before = (await dialog.locator('.err').allTextContents()).join(' ')
        // Saving says so; the list of problems should have said so first.
        await dialog.getByRole('button', { name: 'Save draft' }).click()
        await see(dialog.locator('.err'), 'not in the media library')
        expect(before).toContain('not in the media library')
      } finally {
        await page.close()
      }
    }, 30_000)
  })
})

// Media library: what a person sees on the Media page.
describe('the Media page, from the keyboard and when it cannot load', () => {
  let s: Server, browser: Browser
  const up = startUpstream()

  async function login(page: Page, name: string) {
    await page.goto(s.base)
    await page.getByRole('button', { name: 'Full', exact: true }).click()
    await page.locator('#code-in').fill(await s.code('full', name))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await page.locator('#code-in').waitFor({ state: 'hidden', timeout: T })
  }

  /** What has the keyboard focus: a button's text, or BODY when focus fell to the top of the page. */
  const focused = (page: Page) =>
    page.evaluate(() =>
      document.activeElement === document.body || !document.activeElement
        ? 'BODY'
        : (document.activeElement.textContent ?? '').trim(),
    )

  beforeAll(async () => {
    s = await startServer({ upstream: up.url })
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
    browser = await chromium.launch()
  })
  afterAll(async () => {
    await browser?.close()
    await s.stop()
    void up.stop()
  })

  describe('the Media page', () => {
    test('alt text written in Media goes into a new post that already had the file', async () => {
      const c = await signIn(s, 'full', 'API')
      await uploadPng(c, 'kept.png', '')
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await login(page, 'Alt writer')
        // A new post with the file, left unsent.
        await page.getByRole('button', { name: 'New post', exact: true }).click()
        await page.locator('#cm-text').fill('Half an idea')
        await page.getByRole('button', { name: 'Library' }).click()
        await page.locator('.lib-item', { hasText: 'kept.png' }).click()
        await see(page.getByLabel('Alt text for kept.png'))
        await page.keyboard.press('Escape')
        await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: T })
        // The alt text is written in Media, then the file is used in a new post.
        await page.goto(s.base + 'media')
        await page.locator('.mtile', { hasText: 'kept.png' }).click()
        await page.locator('.med-alt').fill('A green leaf')
        await page.getByRole('button', { name: 'Use in new post' }).click()
        const alt = page.getByRole('dialog').getByLabel('Alt text for kept.png')
        await see(alt)
        expect(await alt.inputValue()).toBe('A green leaf')
      } finally {
        await page.close()
      }
    }, 30_000)

    test('with a keyboard, uploading a file keeps focus on the Upload button', async () => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await login(page, 'Keyboard uploader')
        await page.goto(s.base + 'media')
        // Loaded, so nothing takes the focus after it is put on Upload.
        await see(page.getByText(/ used$/))
        const button = page.getByRole('button', { name: 'Upload' })
        // The upload takes a moment, as on a real connection.
        await page.route('**/api/media?*', async (r) => {
          await new Promise((ok) => setTimeout(ok, 500))
          await r.continue()
        })
        await button.focus()
        // The file picked in the window Upload opens.
        await page
          .locator('.med-tool input[type=file]')
          .setInputFiles({ name: 'keys.png', mimeType: 'image/png', buffer: PNG })
        await see(page.locator('.toast'), 'Uploaded keys.png')
        expect(await focused(page)).toBe('Upload')
      } finally {
        await page.close()
      }
    }, 30_000)

    test('with a keyboard, deleting a file leaves focus in the library, not at the top of the page', async () => {
      const c = await signIn(s, 'full', 'API')
      await upload(c, PNG, 'gone-soon.png', 'A dot')
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await login(page, 'Keyboard deleter')
        await page.goto(s.base + 'media')
        await page.locator('.mtile', { hasText: 'gone-soon.png' }).focus()
        await page.keyboard.press('Enter')
        const side = page.getByRole('complementary', { name: 'File details' })
        await see(side.locator('.med-name'), 'gone-soon.png')
        await side.getByRole('button', { name: 'Delete' }).focus()
        await page.keyboard.press('Enter')
        await page.keyboard.press('Enter')
        await see(page.locator('.toast'), 'Deleted gone-soon.png')
        await side.waitFor({ state: 'hidden', timeout: T })
        expect(await focused(page)).not.toBe('BODY')
      } finally {
        await page.close()
      }
    }, 30_000)

    test('a file added while another uploads is uploaded too', async () => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await login(page, 'Two at once')
        await page.goto(s.base + 'media')
        await see(page.getByText(/ used$/))
        await page.route('**/api/media?*', async (r) => {
          await new Promise((ok) => setTimeout(ok, 800))
          await r.continue()
        })
        const input = page.locator('.med-tool input[type=file]')
        await input.setInputFiles({ name: 'first.png', mimeType: 'image/png', buffer: PNG })
        await see(page.getByRole('button', { name: 'Uploading…' }))
        await input.setInputFiles({ name: 'second.png', mimeType: 'image/png', buffer: PNG })
        await see(page.locator('.mtile', { hasText: 'first.png' }))
        await see(page.locator('.mtile', { hasText: 'second.png' }))
        await see(page.getByRole('button', { name: 'Upload', exact: true }))
      } finally {
        await page.close()
      }
    }, 30_000)

    test('a library that cannot load says so, rather than showing no files and 0 B used', async () => {
      const c = await signIn(s, 'full', 'API')
      await uploadPng(c, 'there.png')
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await login(page, 'Patchy')
        await page.route('**/api/rpc/media/list*', (r) => r.abort('internetdisconnected'))
        await page.goto(s.base + 'media')
        await see(page.locator('.med-tool'))
        // Asked three times (two retries), then given up.
        await page.waitForTimeout(5000)
        const text = await page.locator('.med').innerText()
        expect(text).not.toContain('0 B used')
        expect(text).toContain('Could not load the files. Try again in a moment.')
      } finally {
        await page.close()
      }
    }, 30_000)
  })
})

// On a phone: what a person needs next is on screen, not under the tab bar, the composer's
// buttons or a message.
describe('what is next stays in view on a phone', () => {
  let s: Server, up: ReturnType<typeof startUpstream>, browser: Browser
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    browser = await chromium.launch()
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    await api.ok('settings.saveGeneral', { timezone: 'UTC' })
  })
  afterAll(async () => {
    await browser?.close()
    await s.stop()
    void up.stop()
  })

  async function phone(device = 'iPhone 13') {
    const ctx = await browser.newContext({ ...devices[device] })
    const page = await ctx.newPage()
    await page.goto(s.base)
    await page.locator('#code-in').fill(await s.code('full', 'Phone'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await page.locator('#code-in').waitFor({ state: 'hidden', timeout: T })
    return { ctx, page }
  }
  /** What a tap in the middle of the element lands on: true when it is the element itself. */
  const tappable = (page: Page, selector: string) =>
    page.evaluate((sel) => {
      const e = document.querySelector(sel)!
      const r = e.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return !!hit && (hit === e || e.contains(hit))
    }, selector)

  describe('on a phone', () => {
    test('a long conversation opens with its reply box and Send above the tab bar', async () => {
      const api = await signIn(s, 'full', 'API')
      const p = await api.ok('posts.save', { channels: ['x'], text: 'Long talk', action: 'now' })
      const conv = (await waitForPost(api, p.id, 'published')).targets[0].remoteId
      up.state.xMentions = Array.from({ length: 12 }, (_, i) => ({
        id: String(500 + i),
        text: `Message ${i}, long enough to take two lines on a phone screen like this one`,
        author_id: '7',
        conversation_id: conv,
        created_at: new Date(Date.now() - (20 - i) * 60_000).toISOString(),
      }))
      await api.ok('inbox.sync')
      const { ctx, page } = await phone()
      await page.goto(s.base + 'inbox')
      await page.locator('.th', { hasText: 'Message 11' }).click()
      await page.locator('#reply-in').waitFor({ timeout: T })
      await page.waitForTimeout(500)
      // Tapping the reply box or Send reaches them, not the tab bar over them.
      expect(await tappable(page, '#reply-in')).toBe(true)
      expect(await tappable(page, '.replybox button[type=submit]')).toBe(true)
      await ctx.close()
    }, 30_000)

    test('a post that cannot be saved says why where it can be seen, not under the buttons', async () => {
      const { ctx, page } = await phone()
      await page.getByRole('button', { name: 'New post' }).first().click()
      await page.locator('#cm-text').fill('Written on the train')
      await page.waitForTimeout(600)
      await ctx.setOffline(true)
      await page.getByRole('button', { name: 'Save draft' }).click()
      const err = page.locator('.cm-dialog .err', { hasText: "Can't reach Wingpost" })
      await err.waitFor({ timeout: T })
      await page.waitForTimeout(1000) // the smooth scroll to it
      expect(await tappable(page, '.cm-dialog .err')).toBe(true)
      await ctx.setOffline(false)
      await ctx.close()
    }, 30_000)

    test('a long message over the composer leaves its Close button free to tap', async () => {
      const { ctx, page } = await phone()
      await page.getByRole('button', { name: 'New post' }).first().click()
      await page
        .locator('.cm-dialog input[type=file]')
        .first()
        .setInputFiles({
          name: 'IMG_0001 from the holiday at the beach.HEIC',
          mimeType: 'image/heic',
          buffer: Buffer.from('not a photo a browser can read'),
        })
      await page.locator('.toast').waitFor({ timeout: T })
      await page.waitForTimeout(300)
      expect(await tappable(page, '.cm-head button[aria-label=Close]')).toBe(true)
      await ctx.close()
    }, 30_000)

    test('a day tapped in the month view opens its week at that day', async () => {
      const api = await signIn(s, 'full', 'API')
      // A post on each day of a week ahead, so the week is longer than the screen.
      const now = new Date()
      const toMonday = (8 - now.getUTCDay()) % 7 || 7
      const d = now.getUTCDate() + toMonday + 7
      const monday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), d, 10)
      for (let i = 0; i < 7; i++)
        await api.ok('posts.save', {
          channels: ['bluesky'],
          text: `Day ${i} of the week`,
          action: 'draft',
          scheduledAt: new Date(monday + i * 86_400_000),
        })
      const sunday = new Date(monday + 6 * 86_400_000)
      const { ctx, page } = await phone()
      await page
        .getByRole('group', { name: 'Calendar view' })
        .getByRole('button', { name: 'Month' })
        .click()
      if (sunday.getUTCMonth() !== now.getUTCMonth())
        await page.getByRole('button', { name: 'Next month', exact: true }).click()
      const mon = sunday.toLocaleString('en', { month: 'short', timeZone: 'UTC' })
      await page
        .getByRole('button', { name: new RegExp(`^${mon} ${sunday.getUTCDate()}: 1 post`) })
        .click()
      const row = page.locator('.ag-row', { hasText: 'Day 6 of the week' })
      await row.waitFor({ timeout: T })
      await page.waitForTimeout(500)
      // The day tapped is on screen, under the top bar and above the tab bar.
      const r = (await row.boundingBox())!
      const top = (await page.locator('.e-top').boundingBox())!
      const nav = (await page.locator('.e-nav').boundingBox())!
      expect({
        belowTopBar: r.y >= top.y + top.height,
        aboveTabBar: r.y + r.height <= nav.y,
      }).toEqual({
        belowTopBar: true,
        aboveTabBar: true,
      })
      await ctx.close()
    }, 30_000)
  })
})

// The Inbox on a computer: keyboard use, replies being written, and counts that agree.
describe('the Inbox on a computer', () => {
  let browser: Browser
  const live: { s: Server; up: ReturnType<typeof startUpstream> }[] = []
  beforeAll(async () => {
    browser = await chromium.launch()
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
    }, 45_000)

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
    }, 45_000)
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
    }, 45_000)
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
    }, 45_000)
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
    }, 45_000)
  })

  describe('the Inbox with a mouse', () => {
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
    }, 45_000)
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
    }, 45_000)

    test('a screen reader hears a new message in the open conversation', async () => {
      const { up, s, api, mention, open } = await fresh()
      up.state.xMentions = [mention('871', '7', 'First message')]
      await api.ok('inbox.sync')
      const page = await open(true)
      await page.goto(s.base + 'inbox')
      await see(page.locator('.ib-pane .bubble'), 'First message')
      up.state.xMentions = [mention('872', '7', 'Second message'), ...up.state.xMentions]
      await api.ok('inbox.sync')
      await page.clock.fastForward(61_000)
      await see(page.locator('.ib-pane .bubble'), 'Second message')
      const live = await page
        .locator('.ib-pane .bubble', { hasText: 'Second message' })
        .evaluate((el) => !!el.closest('[aria-live], [role=log], [role=status], [role=alert]'))
      expect(live).toBe(true)
      await page.close()
    }, 45_000)
  })
})

describe('Settings from the keyboard', () => {
  const T = 10_000
  let s: Server, browser: Browser
  const s3 = startS3()

  beforeAll(async () => {
    s = await startServer()
    browser = await chromium.launch()
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
  })
  afterAll(async () => {
    await browser?.close()
    await s.stop()
    void s3.stop()
  })

  async function open(path: string, scope: Scope = 'full', name = 'Laptop') {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await page.goto(s.base)
    await page.getByRole('button', { name: SCOPE_LABEL[scope], exact: true }).click()
    await page.locator('#code-in').fill(await s.code(scope, name))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await page.locator('#code-in').waitFor({ state: 'hidden', timeout: T })
    await page.goto(s.base + path)
    return page
  }
  const onBody = (page: Page) => page.evaluate(() => document.activeElement === document.body)

  describe('MCP tokens', () => {
    test('each token’s Revoke button says which token it revokes', async () => {
      const api = await signIn(s, 'full', 'API')
      await api.ok('tokens.create', { name: 'Claude Desktop', scope: 'draft' })
      await api.ok('tokens.create', { name: 'Cursor', scope: 'read' })
      const page = await open('settings/mcp')
      try {
        await page.locator('.tok', { hasText: 'Cursor' }).waitFor({ timeout: T })
        // A screen reader lists the buttons: "Revoke, Revoke" does not say which is which.
        expect(await page.getByRole('button', { name: /Revoke.*Claude Desktop/ }).count()).toBe(1)
        expect(await page.getByRole('button', { name: /Revoke.*Cursor/ }).count()).toBe(1)
      } finally {
        await page.close()
      }
    }, 30_000)

    test('after revoking a token with the keyboard, focus stays in the token list', async () => {
      const api = await signIn(s, 'full', 'API')
      await api.ok('tokens.create', { name: 'Old agent', scope: 'read' })
      const page = await open('settings/mcp')
      try {
        const row = page.locator('.tok', { hasText: 'Old agent' })
        await row.getByRole('button').first().focus()
        await page.keyboard.press('Enter')
        await page.keyboard.press('Enter')
        await row.waitFor({ state: 'hidden', timeout: T })
        expect(await onBody(page)).toBe(false)
      } finally {
        await page.close()
      }
    }, 30_000)

    test('after Done on a new token with the keyboard, focus stays in Access tokens', async () => {
      const page = await open('settings/mcp')
      try {
        await page.getByLabel('Token name').fill('Keyboard agent')
        await page.keyboard.press('Enter')
        const done = page.locator('.newtok').getByRole('button', { name: 'Done' })
        await done.waitFor({ timeout: T })
        await done.focus()
        await page.keyboard.press('Enter')
        await page.locator('.newtok').waitFor({ state: 'hidden', timeout: T })
        expect(await onBody(page)).toBe(false)
      } finally {
        await page.close()
      }
    }, 30_000)
  })

  describe('Backup storage', () => {
    test('Enter in the backup storage form saves it', async () => {
      const page = await open('settings/backup')
      try {
        const card = page.locator('.card', { hasText: 'Backup storage' })
        const field = (n: string) => card.locator('.field', { hasText: n }).locator('input')
        await field('Endpoint').fill(s3.endpoint)
        await field('Bucket').fill(s3.bucket)
        await field('Access key ID').fill(s3.accessKeyId)
        await card.getByLabel('Secret access key').fill('s3-secret-value')
        await page.keyboard.press('Enter')
        // As in General, a new post or a Mastodon account: Enter in a field saves the form.
        const api = await signIn(s, 'full', 'API')
        await until(async () => (await api.ok('backup.state')).storage, 5000)
      } finally {
        await page.close()
      }
    }, 30_000)
  })

  describe('Activity', () => {
    test('after Show older loads the last entries with the keyboard, focus stays in the log', async () => {
      const api = await signIn(s, 'full', 'API')
      // More than one page of the log (50): each token made is an entry.
      for (let i = 0; i < 55; i++)
        await api.ok('tokens.create', { name: `Agent ${i}`, scope: 'read' })
      const page = await open('settings/activity')
      try {
        const more = page.getByRole('button', { name: 'Show older' })
        await more.waitFor({ timeout: T })
        await more.focus()
        await page.keyboard.press('Enter')
        await more.waitFor({ state: 'hidden', timeout: T })
        expect(await onBody(page)).toBe(false)
      } finally {
        await page.close()
      }
    }, 30_000)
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

    test('a Bluesky name or hashtag with a hyphen shows linked whole in the preview, as the post gets it', async () => {
      const text = 'We thank @jay-graber.bsky.social for #open-source work'
      up.clear()
      const p = await c.ok('posts.save', { channels: ['bluesky'], text, action: 'now' })
      await waitForPost(c, p.id, 'published')
      const { record } = up.find((x) => x.path.endsWith('createRecord'))[0].body
      const bytes = new TextEncoder().encode(record.text)
      const sent = record.facets.map((f: any) =>
        new TextDecoder().decode(bytes.slice(f.index.byteStart, f.index.byteEnd)),
      )
      expect(sent).toEqual(['@jay-graber.bsky.social', '#open-source'])
      const draft = await c.ok('posts.save', { channels: ['bluesky'], text, action: 'draft' })
      expect(await shownLinked(page, draft.id, 'Bluesky')).toEqual(sent)
      await page.keyboard.press('Escape')
    }, 40_000)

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
    }, 40_000)

    test('on X, a hashtag in brackets shows linked in the preview, as X links it', async () => {
      const draft = await c.ok('posts.save', {
        channels: ['x'],
        text: 'We shipped it (#launch) today',
        action: 'draft',
      })
      expect(await shownLinked(page, draft.id, 'X')).toEqual(['#launch'])
      await page.keyboard.press('Escape')
    }, 40_000)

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
    }, 40_000)
  })
})

describe('the Calendar and Queue from the keyboard and when dropping', () => {
  const T = 10_000
  const up = startUpstream()
  let s: Server
  let browser: Browser
  const see = (l: Locator, text?: string | RegExp) =>
    (text ? l.filter({ hasText: text }) : l).first().waitFor({ timeout: T })
  const onBody = (page: Page) => page.evaluate(() => document.activeElement === document.body)

  beforeAll(async () => {
    s = await startServer({ upstream: up.url })
    browser = await chromium.launch()
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    await api.ok('settings.saveGeneral', { timezone: 'UTC' })
  })
  afterAll(async () => {
    await browser?.close()
    await s.stop()
    void up.stop()
  })

  async function open(path = '') {
    const ctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      timezoneId: 'UTC',
    })
    const page = await ctx.newPage()
    await page.goto(s.base)
    await page.getByRole('button', { name: SCOPE_LABEL.full, exact: true }).click()
    await page.locator('#code-in').fill(await s.code('full', 'Laptop'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await page.locator('#code-in').waitFor({ state: 'hidden', timeout: T })
    if (path) await page.goto(s.base + path)
    return page
  }

  /** Monday next week (UTC) at `hour`, plus `n` days: always ahead, and on the "Next week" page. */
  const nextWeek = (n: number, hour: number, min = 0) => {
    const now = new Date()
    const ahead = (8 - now.getUTCDay()) % 7 || 7
    return new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + ahead + n, hour, min),
    )
  }

  test('after Show more loads the last posts with the keyboard, focus stays in the queue', async () => {
    const api = await signIn(s, 'full', 'API')
    const before = (await api.ok('state')).counts.draft
    const ids: string[] = []
    for (let i = 0; i < 101 - before; i++)
      ids.push(
        (await api.ok('posts.save', { channels: [], text: `Paged idea ${i}`, action: 'draft' })).id,
      )
    const page = await open('queue?filter=draft')
    try {
      await see(page.locator('.qmore'), '100 of 101')
      await page.getByRole('button', { name: 'Show more' }).focus()
      await page.keyboard.press('Enter')
      await page.locator('.qmore').waitFor({ state: 'hidden', timeout: T })
      expect(await page.locator('.qrow').count()).toBe(101)
      await page.waitForTimeout(300)
      expect(await onBody(page)).toBe(false)
    } finally {
      await page.context().close()
      for (const id of ids) await api.ok('posts.remove', { id })
    }
  }, 40_000)

  test('after deleting a post opened from the queue with the keyboard, focus stays in the queue', async () => {
    const api = await signIn(s, 'full', 'API')
    const keep = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Stays in the queue',
      action: 'schedule',
      scheduledAt: nextWeek(1, 11),
    })
    const p = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Delete me from the queue',
      action: 'schedule',
      scheduledAt: nextWeek(1, 12),
    })
    const page = await open('queue')
    try {
      const row = page.locator('.qrow', { hasText: 'Delete me from the queue' })
      await see(row)
      await row.focus()
      await page.keyboard.press('Enter')
      const dialog = page.getByRole('dialog')
      await see(dialog)
      const del = dialog.getByRole('button', { name: /Delete/ })
      await del.waitFor({ timeout: T })
      await del.focus()
      await page.keyboard.press('Enter')
      await dialog.getByRole('button', { name: /Click again/ }).press('Enter')
      await see(page.locator('.toast'), 'Post deleted')
      await row.waitFor({ state: 'hidden', timeout: T })
      await page.waitForTimeout(300)
      expect(await onBody(page)).toBe(false)
    } finally {
      await page.context().close()
      await api.ok('posts.remove', { id: keep.id })
      await api.call('posts.remove', { id: p.id })
    }
  }, 40_000)

  test('a post dropped on the "+2 more" of a busy hour in the week moves to that hour', async () => {
    const api = await signIn(s, 'full', 'API')
    const busy = nextWeek(0, 10)
    const ids: string[] = []
    for (const t of ['Busy one', 'Busy two', 'Busy three', 'Busy four']) {
      ids.push(
        (
          await api.ok('posts.save', {
            channels: ['bluesky'],
            text: t,
            action: 'schedule',
            scheduledAt: busy,
          })
        ).id,
      )
    }
    const mover = await api.ok('posts.save', {
      channels: ['x'],
      text: 'Move me to the busy hour',
      action: 'schedule',
      scheduledAt: nextWeek(1, 15),
    })
    ids.push(mover.id)
    const page = await open()
    try {
      await page.getByRole('button', { name: 'Next week' }).click()
      const more = page.locator('.ev-more-btn', { hasText: '+2 more' })
      await see(more)
      await page.locator('.ev', { hasText: 'Move me to the busy hour' }).dragTo(more)
      await see(page.locator('.toast'), 'Moved to')
      await until(
        async () => +new Date((await api.ok('posts.get', { id: mover.id })).scheduledAt) === +busy,
      )
    } finally {
      await page.context().close()
      for (const id of ids) await api.ok('posts.remove', { id })
    }
  }, 40_000)

  test('a post at 10:30 let go in its own hour of the week stays at 10:30', async () => {
    const api = await signIn(s, 'full', 'API')
    const at = nextWeek(2, 10, 30)
    const p = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Half past',
      action: 'schedule',
      scheduledAt: at,
    })
    const page = await open()
    try {
      await page.getByRole('button', { name: 'Next week' }).click()
      const card = page.locator('.ev', { hasText: 'Half past' })
      await see(card)
      const slot = page.getByRole('button', {
        name: `New post on Wed ${at.getUTCDate()} at 10 AM`,
        exact: true,
      })
      await card.dragTo(slot, { force: true, targetPosition: { x: 10, y: 5 } })
      await page.waitForTimeout(800)
      expect(+new Date((await api.ok('posts.get', { id: p.id })).scheduledAt)).toBe(+at)
    } finally {
      await page.context().close()
      await api.ok('posts.remove', { id: p.id })
    }
  }, 40_000)

  test('after opening a post from "+2 more" with the keyboard and closing it, focus is back in the week', async () => {
    const api = await signIn(s, 'full', 'API')
    const busy = nextWeek(3, 16)
    const ids: string[] = []
    for (const t of ['Crowd one', 'Crowd two', 'Crowd three', 'Crowd four'])
      ids.push(
        (
          await api.ok('posts.save', {
            channels: ['bluesky'],
            text: t,
            action: 'schedule',
            scheduledAt: busy,
          })
        ).id,
      )
    const page = await open()
    try {
      await page.getByRole('button', { name: 'Next week' }).click()
      const more = page.locator('.ev-more-btn', { hasText: '+2 more' })
      await see(more)
      await more.focus()
      await page.keyboard.press('Enter')
      const item = page.locator('.ev-more-item').first()
      await see(item)
      await item.focus()
      await page.keyboard.press('Enter')
      const dialog = page.getByRole('dialog')
      await see(dialog)
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden', timeout: T })
      await page.waitForTimeout(300)
      expect(await onBody(page)).toBe(false)
    } finally {
      await page.context().close()
      for (const id of ids) await api.ok('posts.remove', { id })
    }
  }, 40_000)
})
