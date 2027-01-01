// The web app itself in Chromium: signing in, offline, notifications, phones and accessibility.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createECDH } from 'node:crypto'

import { type Browser, devices, type Locator, type Page } from 'playwright'
import { renderSVG } from 'uqr'

import type { Scope } from '../src/core/scopes'
import {
  alsoAt,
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
  connectLinkedIn,
  type Server,
  signIn,
  startServer,
  until,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

describe('the web app', () => {
  test('the app page runs only its own scripts and cannot be framed', async () => {
    const csp = (await fetch(s.base)).headers.get('content-security-policy') ?? ''
    expect(csp).toMatch(/^default-src 'self';/)
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval';")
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
    expect(await way('Quick to connect')).toEqual([
      'Bluesky',
      'Mastodon',
      'Misskey',
      'Pixelfed',
      'PeerTube',
      'Telegram',
      'Discord',
      'Slack',
      'Matrix',
      'LINE',
      'Zalo',
      'Viber',
      'Nostr',
    ])
    expect(await way('Articles and email')).toEqual([
      'WordPress',
      'Ghost',
      'Micropub',
      'dev.to',
      'listmonk',
      'Buttondown',
    ])
    expect(await way('With a developer app of your own')).toContain('LinkedIn')
    expect(await way('Through Buffer')).toContain('Substack Notes')
    expect(await way('Through Zernio')).toContain('LinkedIn')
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
    // Dots, but no password field: the browser would keep the key and put the old one back later.
    const key = page.getByLabel('App password')
    expect(await key.getAttribute('type')).toBeNull()
    expect(
      await key.evaluate((e) => getComputedStyle(e).getPropertyValue('-webkit-text-security')),
    ).toBe('disc')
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
    await page.getByRole('button', { name: 'Today', exact: true }).click()

    // Queue lists it. Planned already, it is saved, or taken off the plan in so many words.
    await page.getByRole('link', { name: /^Queue/ }).click()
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
    await see(page.getByRole('dialog').getByRole('button', { name: 'To drafts' }))
    expect(await page.getByRole('dialog').getByLabel('Post text').inputValue()).toBe(
      'Hello from the browser test #wingpost https://example.com/notes/2026/release-notes',
    )
    await see(page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }))
    await page.getByRole('dialog').getByRole('button', { name: 'To drafts' }).click()
    await see(page.locator('.toast', { hasText: 'Moved to drafts' }))
    await page.getByRole('button', { name: /^Drafts/ }).click()
    await see(page.locator('.qrow'), 'Hello from the browser test')

    // Publish now from the composer, and it shows as published.
    await page.locator('.qrow').first().click()
    await page.getByRole('dialog').getByRole('button', { name: 'Publish now' }).click()
    await page.getByRole('button', { name: /^Published/ }).click()
    await see(page.locator('.qrow'), 'Hello from the browser test')
    // Only another state than the tab's is said.
    await gone(page.locator('.qrow .ps'))
    expect(up.find((x) => x.path.endsWith('createRecord')).length).toBeGreaterThan(0)

    // Settings tabs render.
    await page.getByRole('link', { name: 'Settings' }).click()
    await shot(page, '05-settings-general')
    for (const tab of ['Channels', 'MCP', 'Access', 'Activity', 'Backup']) {
      await page.locator('.set-nav').getByRole('link', { name: tab }).click()
      await shot(page, `06-settings-${tab.toLowerCase()}`)
    }
    await page.locator('.set-nav').getByRole('link', { name: 'Access' }).click()
    await see(page.getByRole('button', { name: 'Make a code' }))
    await page.locator('.set-nav').getByRole('link', { name: 'Activity' }).click()
    await see(page.locator('.drow'), 'Laptop (Full)')
    await page.locator('.set-nav').getByRole('link', { name: 'MCP' }).click()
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
    await page.getByRole('link', { name: 'Settings' }).click()
    await page.locator('.set-nav').getByRole('link', { name: 'MCP' }).click()
    await see(page.locator('.scope-note'), 'manage tokens up to Write')
    const opt = (scope: string) =>
      page.locator(`option[value="${scope}"]`).evaluate((o: HTMLOptionElement) => o.disabled)
    expect(await opt('write')).toBe(false)
    expect(await opt('full')).toBe(true)
    await page.locator('summary', { hasText: 'Tools' }).click()
    expect(await page.getByRole('switch', { name: 'Allow publish_now' }).isDisabled()).toBe(false)
    expect(await page.getByRole('switch', { name: 'Turn on the MCP server' }).isDisabled()).toBe(
      true,
    )
    await page.close()
  }, 90_000)

  test('a draft session manages MCP up to its own access', async () => {
    const page = track(await browser.newPage())
    await login(page, 'draft', 'Tablet')
    await page.getByRole('link', { name: 'Settings' }).click()
    await page.locator('.set-nav').getByRole('link', { name: 'MCP' }).click()
    await see(page.locator('.scope-note'), 'manage tokens up to Draft')
    expect(
      await page.locator('option[value="full"]').evaluate((o: HTMLOptionElement) => o.disabled),
    ).toBe(true)
    await page.locator('summary', { hasText: 'Tools' }).click()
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

  test('with JavaScript off, the page says that it needs it', async () => {
    const page = await browser.newPage({ javaScriptEnabled: false })
    await page.goto(s.base)
    expect(await page.locator('body').innerText()).toBe(
      'Wingpost needs JavaScript. Turn it on for this site.',
    )
    await shot(page, 'no-javascript')
    await page.close()
  })

  test('when the app cannot start, the page says what to do instead of staying empty', async () => {
    const page = await browser.newPage()
    await page.route('**/*.js', (r) => r.abort())
    await page.goto(s.base)
    const said = page.getByText(
      'Still opening. If this stays, reload the page or update your browser.',
    )
    expect(await said.isVisible()).toBe(false)
    await see(said)
    await page.close()
  })

  test('a code can be typed on a Vietnamese or a Japanese keyboard', async () => {
    // A Vietnamese keyboard makes other letters of vowels, D and W ("AS" is "Á"): no code has them.
    const made = await Promise.all(Array.from({ length: 5 }, () => s.code('read')))
    expect(made.join('')).not.toMatch(/[AEIOUYDW]/)
    // A Japanese one types wide letters, and puts them together before they are the page's.
    const code = await s.code('full', 'Tokyo')
    const wide = code.replace(/./g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0))
    const page = track(await browser.newPage())
    await page.goto(s.base)
    const box = page.locator('#code-in')
    await box.focus()
    const keys = await page.context().newCDPSession(page)
    for (let n = 1; n <= wide.length; n++) {
      const text = wide.slice(0, n).toLowerCase()
      await keys.send('Input.imeSetComposition', { text, selectionStart: n, selectionEnd: n })
      expect(await box.inputValue()).toBe(text)
    }
    expect((await page.locator('.cbox').allInnerTexts()).join('')).toBe(code)
    await keys.send('Input.insertText', { text: wide })
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await gone(box)
    await page.close()
  })

  test('signing in with cookies blocked says what to allow', async () => {
    const page = await browser.newPage()
    await page.route('**/api/rpc/auth/redeem', async (r) => {
      const answer = await r.fetch()
      expect(answer.ok()).toBe(true)
      const { 'set-cookie': _, ...headers } = answer.headers()
      await page.context().clearCookies()
      await r.fulfill({ response: answer, headers })
    })
    await page.goto(s.base)
    await page.locator('#code-in').fill(await s.code('full', 'No cookies'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await see(page.getByRole('alert'), 'Allow cookies for this site')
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
      await see(shown, 'On the device, open this computer’s address in your network, such as')
      expect(await shown.locator('.mono').last().textContent()).toMatch(
        /^http:\/\/192\.168\.1\.5:\d+\/$/,
      )
      expect(await shown.getByRole('img').count()).toBe(0)
      // Opened at such an address, the QR code leads there.
      const home = 'http://192.168.1.7:8080/'
      const other = await browser.newPage()
      await alsoAt(other, home, own.base)
      await other.goto(`${home}#code=${await own.code('full', 'Kitchen')}`)
      await other.getByRole('button', { name: 'Unlock workspace' }).click()
      await see(other.getByRole('heading', { name: 'Calendar' }))
      await other.goto(`${home}settings/access`)
      await other.getByRole('button', { name: 'Make a code' }).click()
      await see(other.getByText(`Scan this with the device’s camera, or open ${home}`))
      await see(other.getByRole('img', { name: 'QR code that opens the sign-in page' }))
      // The network gave this computer another address since: the new one is offered.
      await admin.ok('settings.savePublicUrl', { url: 'http://192.168.1.5:8080' })
      await other.goto(`${home}settings/general`)
      await see(other.getByText(`You opened this page at ${home}.`))
      await other.close()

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
    await page.getByRole('link', { name: /^Queue/ }).click()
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
    await page.getByRole('link', { name: /^Queue/ }).click()
    await page.getByRole('button', { name: /^Published/ }).click()
    await page.locator('.qrow', { hasText: 'Seen by a reader' }).click()
    await see(page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }))
    expect(
      await page.getByRole('dialog').getByRole('button', { name: 'Publish now' }).count(),
    ).toBe(0)
    await page.keyboard.press('Escape')
    await page.close()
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

  test('a page of the menu can be opened in a new tab', async () => {
    const page = track(await browser.newPage())
    await login(page, 'read', 'Two tabs')
    // Asked of the browser itself: now and then Playwright never tells of a tab opened by a click.
    const cdp = await browser.newBrowserCDPSession()
    const tabs = async () => (await cdp.send('Target.getTargets')).targetInfos.map((t) => t.url)
    for (const name of ['Queue', 'Settings']) {
      await page
        .getByRole('navigation', { name: 'Main' })
        .getByRole('link', { name })
        .click({ modifiers: ['ControlOrMeta'] })
      await until(async () => (await tabs()).includes(`${s.base}${name.toLowerCase()}`))
      // The first tab stays where it is.
      await see(page.locator('.e-pt', { hasText: 'Calendar' }))
    }
    await page.context().close()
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
    await page.getByRole('link', { name: /^Queue/ }).click()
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
    // Toasts wait while the pointer is on them. (What a screen reader was told last stays in the page.)
    const toast = page.locator('.toast', { hasText: 'Restored your unsaved changes' })
    await page.mouse.move(0, 0)
    await gone(toast)
    await page.locator('.qrow', { hasText: 'A whole thought' }).click()
    await see(page.locator('#cm-text'))
    expect(await toast.count()).toBe(0)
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
        .getByRole('link', { name: /^Queue/ })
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
    const page = track(await browser.newPage({ serviceWorkers: 'allow' }))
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
          .getByRole('link', { name: /^Queue/ })
          .first()
          .click()
        await see(page.getByRole('heading', { name: 'Queue' }))
        await page.getByRole('link', { name: 'Calendar' }).first().click()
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

  test('no errors in the browser console', () => {
    expect(errors).toEqual([])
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
    browser = await launch()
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
      const ctx = await browser.newContext({ serviceWorkers: 'allow' })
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
          .getByRole('link', { name: /^Settings/ })
          .first()
          .click()
        await page.getByRole('link', { name: 'Notifications', exact: true }).click()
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
        await page.getByRole('link', { name: 'MCP', exact: true }).click()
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
    const ctx = await browser.newContext({ serviceWorkers: 'allow' })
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
    const ctx = await browser.newContext({ serviceWorkers: 'allow' })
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
      await unlock(page, s, at + 'settings/notifications')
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
