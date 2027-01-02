// Connecting an app that is given only the address, like Claude and ChatGPT on the web and phone:
// it sends the person to Wingpost to allow it. Driven with the official MCP client.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import {
  auth,
  Client,
  type OAuthClientProvider,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from '@modelcontextprotocol/client'
import { devices } from 'playwright'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client as Session,
  connectTelegram,
  cutOff,
  mcpClient,
  type Server,
  signIn,
  startServer,
  until,
} from './harness'

openBrowser()

const CLAUDE = 'https://claude.ai/api/mcp/auth_callback'

/** An app that keeps what it is given in memory, and says where it sent the person. */
function app(name: string, redirectUrl = CLAUDE) {
  const kept: { info?: any; tokens?: any; verifier?: string; found?: any } = {}
  let sentTo: URL | undefined
  const provider: OAuthClientProvider = {
    redirectUrl,
    clientMetadata: { client_name: name, redirect_uris: [redirectUrl] },
    state: () => 'st&te=1',
    clientInformation: () => kept.info,
    saveClientInformation: (i) => void (kept.info = i),
    tokens: () => kept.tokens,
    saveTokens: (t) => void (kept.tokens = t),
    redirectToAuthorization: (u) => void (sentTo = u),
    saveCodeVerifier: (v) => void (kept.verifier = v),
    codeVerifier: () => kept.verifier!,
    saveDiscoveryState: (d) => void (kept.found = d),
    discoveryState: () => kept.found,
  }
  return {
    kept,
    provider,
    /** Asks to connect, and gives the Wingpost page the person is sent to. */
    async start(base = s.base) {
      const url = new URL('mcp', base)
      const client = new Client({ name, version: '1' })
      const err = await client
        .connect(new StreamableHTTPClientTransport(url, { authProvider: provider }))
        .catch((e) => e)
      expect(err).toBeInstanceOf(UnauthorizedError)
      return sentTo!.href
    },
    /** The person came back to the app: it swaps the code for its token and connects. */
    async finish(back: string, base = s.base) {
      const url = new URL('mcp', base)
      const q = new URL(back).searchParams
      expect(q.get('state')).toBe('st&te=1')
      await auth(provider, {
        serverUrl: url,
        authorizationCode: q.get('code')!,
        iss: q.get('iss') ?? undefined,
      })
      const client = new Client({ name, version: '1' })
      await client.connect(new StreamableHTTPClientTransport(url, { authProvider: provider }))
      return client
    },
  }
}

/** Swaps a code for a token, as an app does. */
const swap = (base: string, q: Record<string, string>) =>
  fetch(new URL('oauth/token', base), {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'authorization_code', ...q }),
  })

describe('connecting Claude by the address alone', () => {
  test('you are asked first, pick what it can do, and can take it back in Settings', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    const page = track(await context.newPage())
    await page.route('https://claude.ai/**', (r) => r.fulfill({ body: 'Back in Claude' }))
    const c = await signIn(s, 'full', 'Setup')
    await c.ok('settings.finishSetup')
    const channel = await c.ok('channels.add', { platform: 'telegram' })
    await c.ok('groups.save', { name: 'Bakery', channels: [channel.id] })
    await login(page, 'full', 'Laptop')
    const claude = app('Claude')
    await page.goto(await claude.start())
    await see(page.getByRole('heading', { name: 'Let Claude use Wingpost?' }))
    // What the app calls itself proves nothing: the site it goes back to is shown.
    await see(page.locator('strong'), 'claude.ai')
    await see(page.locator('main'), 'They cannot publish, schedule or send a reply.')
    await shot(page, 'connect-app')
    await page.getByRole('button', { name: 'Write' }).click()
    await see(page.locator('main'), 'Agents can also schedule, publish, reply')
    await page.getByLabel('Channels it sees').selectOption({ label: 'Only Bakery' })
    await page.getByRole('button', { name: 'Allow' }).click()
    await page.waitForURL('https://claude.ai/**')

    const client = await claude.finish(page.url())
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('schedule_post')
    // An ordinary token of its own, with the access picked.
    await page.goto(new URL('settings/mcp', s.base).href)
    const row = page.locator('.tok', { hasText: 'Claude' })
    await shot(page, 'mcp')
    await see(row, 'Write')
    expect(await row.getByRole('combobox').locator('option:checked').innerText()).toBe(
      'Only Bakery',
    )
    await page.goto(new URL('settings/activity', s.base).href)
    await see(
      page.locator('main'),
      'Connected the app “Claude” to MCP (Write, only the group Bakery)',
    )
    await page.goto(new URL('settings/mcp', s.base).href)
    await row.getByRole('button', { name: 'Revoke Claude' }).click()
    await row.getByRole('button', { name: 'Click again to revoke' }).click({ delay: 500 })
    await see(page.locator('.empty'), 'No tokens yet.')
    expect(await client.listTools().catch((e) => e)).toBeInstanceOf(Error)
    await c.ok('channels.remove', { id: channel.id })
    await context.close()
  })

  test('an app with an address of its own, as Cursor has, is opened again once you allow it', async () => {
    const context = await browser.newContext(devices['iPhone 15'])
    const page = track(await context.newPage())
    await login(page, 'full', 'Phone with Cursor')
    const cursor = app('Cursor', 'cursor://anysphere.cursor-mcp/oauth/callback')
    await page.goto(await cursor.start())
    await see(
      page.locator('main'),
      'Allow it only if you just asked for this in an app on this device',
    )
    await page.getByRole('button', { name: 'Allow' }).tap()
    await see(page.getByRole('heading', { name: 'Go back to Cursor' }))
    await shot(page, 'connect-cursor')
    const open = page.getByRole('link', { name: 'Open Cursor' })
    const client = await cursor.finish((await open.getAttribute('href'))!)
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('create_draft')
    await context.close()
  })

  test('on a phone that is signed out, you sign in first and are then asked', async () => {
    const context = await browser.newContext({ viewport: { width: 360, height: 740 } })
    const page = track(await context.newPage())
    await page.route('https://claude.ai/**', (r) => r.fulfill({ body: 'Back in Claude' }))
    await page.goto(await app('Claude').start())
    await see(page.getByRole('heading', { name: 'Sign in to Wingpost' }))
    await page.locator('#code-in').fill(await s.code('draft', 'Phone'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await see(page.getByRole('heading', { name: 'Let Claude use Wingpost?' }))
    // No more than this session may do itself.
    expect(
      await page.getByRole('group', { name: 'Access' }).getByRole('button').allInnerTexts(),
    ).toEqual(['Read', 'Draft'])
    expect(await cutOff(page, 360)).toEqual([])
    await shot(page, 'connect-app-phone')
    // Cancel goes back to the app, which is told no.
    await page.getByRole('link', { name: 'Cancel' }).click()
    await page.waitForURL('https://claude.ai/**')
    const q = new URL(page.url()).searchParams
    expect([q.get('error'), q.get('code'), q.get('state')]).toEqual([
      'access_denied',
      null,
      'st&te=1',
    ])
    await context.close()
  })

  test('an app with a long or disguised name or address is shown as it is, on a phone too', async () => {
    const context = await browser.newContext({ viewport: { width: 360, height: 740 } })
    const page = track(await context.newPage())
    await login(page, 'full', 'Phone 2')
    const link = new URL(await app('Claude').start())
    const site = `https://claude.ai.${'long'.repeat(12)}.evil.example/cb`
    // An app can write its own id: this one hides a character that turns the text around.
    const id = JSON.stringify({ name: `Cla\u202eude${'W'.repeat(60)}`, redirects: [site] })
    link.searchParams.set('client_id', Buffer.from(id).toString('base64url'))
    link.searchParams.set('redirect_uri', site)
    await page.goto(link.href)
    await see(page.getByRole('heading'), `Let Claude${'W'.repeat(60)} use Wingpost?`)
    await see(page.locator('strong'), '.evil.example')
    expect(await cutOff(page, 360)).toEqual([])
    await context.close()
  })

  test('a device with Read access is told it cannot let an app in', async () => {
    const context = await browser.newContext()
    const page = track(await context.newPage())
    await login(page, 'read', 'Tablet')
    await page.goto(await app('Claude').start())
    await see(page.locator('main'), 'Connecting an app needs Draft or more.')
    expect(await page.getByRole('button', { name: 'Allow' }).count()).toBe(0)
    await context.close()
  })

  test('a link that was changed, or an MCP server that is off, says so and lets nothing in', async () => {
    const context = await browser.newContext()
    const page = track(await context.newPage())
    await login(page, 'full', 'Laptop 2')
    const link = new URL(await app('Claude').start())
    const elsewhere = new URL(link)
    elsewhere.searchParams.set('redirect_uri', 'https://evil.example/cb')
    let refused = 0
    page.on('response', (r) => (refused += Number(r.status() === 400)))
    await page.goto(elsewhere.href)
    await see(page.locator('main'), 'Start again from the app you are connecting.')
    expect(refused).toBe(1) // not asked again and again behind an empty page
    expect(await page.getByRole('button', { name: 'Allow' }).count()).toBe(0)
    const c = await signIn(s, 'full', 'API')
    await c.ok('mcp.setEnabled', { enabled: false })
    await page.goto(link.href)
    await see(page.locator('main'), 'The MCP server is off.')
    await c.ok('mcp.setEnabled', { enabled: true })
    await context.close()
  })

  test('Settings › MCP shows how to connect Claude Code and Codex, with a token only where one is needed', async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Phone')
    const shown = async (app: string) => {
      await page.goto(s.base + 'settings/mcp')
      await page.getByRole('button', { name: app, exact: true }).click()
      return page.locator('.snip-code').innerText()
    }
    const at = `${s.base}mcp`
    expect(await shown('Codex')).toBe(`codex mcp add wingpost --url ${at}`)
    await see(page.getByText('No token needed: it opens Wingpost, where you pick what it can do.'))
    await shot(page, 'connect-codex-phone')
    expect(await shown('Claude Code')).toBe(
      `claude mcp add --transport http wingpost ${at}\nclaude mcp login wingpost`,
    )
    // Claude Code signs in only over https, or on the same computer.
    const c = await signIn(s, 'full', 'Laptop')
    await c.ok('settings.savePublicUrl', { url: 'http://192.168.1.20:8080' })
    try {
      expect(await shown('Claude Code')).toContain('--header "Authorization: Bearer <your-token>"')
      // The servers of Claude and ChatGPT come from the internet, which an https name does not mean.
      const why = page.locator('.err')
      const reach = async (url: string) => {
        await c.ok('settings.savePublicUrl', { url })
        expect(await shown('Claude')).toBe(`${url}/mcp`)
      }
      await reach('https://box.tail1234.ts.net')
      await see(why.getByText('leads to 100.101.102.103, which only your own network can open.'))
      await see(why.getByText('tailscale funnel opens it to the internet'))
      await shot(page, 'claude-out-of-reach')
      await reach('https://ipv6.example.com')
      await see(why.getByText('This server finds no IPv4 address for ipv6.example.com.'))
      await reach('https://post.example.com')
      await page.waitForLoadState('networkidle')
      expect(await why.count()).toBe(0)
      await shown('ChatGPT')
      await see(page.getByText('On a personal plan it may be missing, or only read your posts.'))
      await shot(page, 'connect-chatgpt-phone')
    } finally {
      await c.ok('settings.savePublicUrl', { url: s.base })
      await ctx.close()
    }
  })

  test('the command shown for a script writes a draft', async () => {
    const c = await signIn(s, 'full', 'Laptop')
    await connectTelegram(c)
    const ctx = await browser.newContext()
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Desk')
    await page.goto(s.base + 'settings/mcp')
    await page.getByRole('button', { name: 'A script', exact: true }).click()
    await see(page.getByText('It needs a token: create one below'))
    await page.getByLabel('Token name').fill('Cron')
    await page.getByRole('button', { name: 'Create token' }).click()
    await see(page.getByText('The token for Cron is filled in.'))
    const code = page.locator('.snip-code')
    await see(code, 'Bearer wpt_')
    await shot(page, 'connect-script')
    const run = Bun.spawn(['sh', '-c', await code.innerText()], {
      env: { ...process.env, NO_PROXY: '*' },
      stderr: 'ignore',
    })
    expect(await new Response(run.stdout).text()).toContain('review_url')
    const [draft] = await c.ok('posts.list', { status: ['draft'] })
    expect(draft.text).toBe('Hello')
    await ctx.close()
  })

  test('nothing went wrong on any page', () => expect(errors).toEqual([]))
})

describe('what an app is given', () => {
  let c: Session
  beforeAll(async () => void (c = await signIn(s, 'write', 'Desk')))

  /** Allows an app, and gives what it needs to swap the code. */
  async function allowed(scope = 'draft', from = c) {
    const a = app('Claude')
    const query = Object.fromEntries(new URL(await a.start()).searchParams)
    const { url } = await from.ok('mcp.allow', { query, scope })
    return {
      code: new URL(url).searchParams.get('code')!,
      client_id: a.kept.info.client_id as string,
      redirect_uri: CLAUDE,
      code_verifier: a.kept.verifier!,
    }
  }

  test('its code works once, only for that app, and is never the token itself', async () => {
    const good = await allowed()
    const r = await swap(s.base, good)
    expect(r.status).toBe(200)
    const { access_token, scope } = await r.json()
    expect(scope).toBe('draft')
    expect(access_token).not.toBe(good.code)
    const again = await swap(s.base, good)
    expect([again.status, (await again.json()).error]).toEqual([400, 'invalid_grant'])
    for (const wrong of [
      { code_verifier: 'x'.repeat(43) },
      { client_id: 'other' },
      { redirect_uri: 'https://evil.example/cb' },
      { code: 'wpc_guess' },
    ]) {
      const res = await swap(s.base, { ...(await allowed()), ...wrong })
      expect([wrong, res.status]).toEqual([wrong, 400])
    }
    // An app that follows OAuth 2.1 leaves out the address it was sent back to.
    const { redirect_uri: _, ...newer } = await allowed()
    expect((await swap(s.base, newer)).status).toBe(200)
    // Two allowed one after the other, before either came for its token.
    const both = [await allowed(), await allowed()]
    for (const one of both) expect((await swap(s.base, one)).status).toBe(200)
  })

  test('an app stays connected: it is told that its access lasts for years', async () => {
    const { expires_in } = await (await swap(s.base, await allowed())).json()
    // Claude Code takes an answer without it as one hour, then asks the person to sign in again.
    expect(expires_in).toBeGreaterThan(5 * 365 * 86_400)
  })

  test('no more access than the device that allows it, and nothing once that device is signed out', async () => {
    const query = Object.fromEntries(new URL(await app('Claude').start()).searchParams)
    const over = await c.call('mcp.allow', { query, scope: 'full' })
    expect([over.status, over.error.message]).toEqual([400, 'Full access needs a Full session.'])
    const phone = await signIn(s, 'draft', 'Lost phone')
    const code = await allowed('draft', phone)
    await phone.ok('auth.signOut')
    expect((await swap(s.base, code)).status).toBe(400)
  })

  test('Gemini connects, with the six addresses it may come back to', async () => {
    const id = 'user_bound_custom-mcp-1a2b3c-wingpost'
    const all = ['', '-sandbox', '-test'].flatMap((kind) =>
      ['r', 'a'].map((x) => `https://oauth-redirect${kind}.googleusercontent.com/${x}/${id}`),
    )
    const res = await fetch(new URL('oauth/register', s.base), {
      method: 'POST',
      body: JSON.stringify({
        client_name: 'Google',
        redirect_uris: all,
        response_types: ['code'],
        grant_types: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_method: 'client_secret_post',
      }),
    })
    expect(res.status).toBe(201)
    const { client_id } = await res.json()
    const verifier = 'v'.repeat(50)
    const query = {
      client_id,
      redirect_uri: all[0],
      response_type: 'code',
      code_challenge: new Bun.CryptoHasher('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state: 'abc',
    }
    expect(await c.ok('mcp.asking', { query })).toMatchObject({
      name: 'Google',
      host: 'oauth-redirect.googleusercontent.com',
    })
    // Another port of a site can be someone else's.
    const redirect_uri = all[0].replace('.com/', '.com:8443/')
    const port = { ...query, redirect_uri }
    expect((await c.call('mcp.asking', { query: port })).status).toBe(400)
    const { url } = await c.ok('mcp.allow', { query, scope: 'draft' })
    const code = new URL(url).searchParams.get('code')!
    // Sent without its id, as an app that names itself in a header may.
    const got = await swap(s.base, {
      code,
      code_verifier: verifier,
      redirect_uri: all[0],
    })
    const { access_token } = await got.json()
    const list = await mcpClient(s.base, access_token)('tools/list')
    expect(list.body.result.tools.length).toBeGreaterThan(10)
  })

  test('an app may only go back to an https address, or to an app on this device', async () => {
    const register = async (...redirect_uris: unknown[]) =>
      (
        await fetch(new URL('oauth/register', s.base), {
          method: 'POST',
          body: JSON.stringify({ client_name: 'A', redirect_uris }),
        })
      ).status
    expect(await register('http://claude.ai/cb')).toBe(400)
    for (const bad of [
      'javascript:alert(1)',
      'java\nscript://x/%0aalert(1)',
      ' JavaScript:alert(1)',
      'data:text/html,hi',
      'file:///etc/passwd',
      'no address',
    ])
      expect(await register(bad)).toBe(400)
    // As Cursor sends them.
    expect(
      await register(
        'cursor://anysphere.cursor-mcp/oauth/callback',
        'http://localhost:8787/callback',
      ),
    ).toBe(201)
    expect(await register(7)).toBe(400)
    expect(await register()).toBe(400)
    expect(await register('http://localhost:3118/callback')).toBe(201)
    // The app's next start listens on another port.
    const a = app('Terminal', 'http://localhost:3118/callback')
    const query = Object.fromEntries(new URL(await a.start()).searchParams)
    query.redirect_uri = 'http://localhost:4000/callback'
    expect((await c.ok('mcp.asking', { query })).host).toBeNull()
    query.redirect_uri = 'http://localhost:4000/other'
    expect((await c.call('mcp.asking', { query })).status).toBe(400)
  })

  test('an app that says who it is on its own site is asked about by that name', async () => {
    const id = 'https://files.example/oauth/client.json'
    const says = (more = {}) => {
      const doc = { client_id: id, client_name: 'Claude', redirect_uris: [CLAUDE, 'claude://cb'] }
      up.state.feeds['/oauth/client.json'] = JSON.stringify({ ...doc, ...more })
    }
    says()
    const claude = app('Not this name')
    claude.provider.clientMetadataUrl = id
    const query = Object.fromEntries(new URL(await claude.start()).searchParams)
    expect(query.client_id).toBe(id)
    expect(await c.ok('mcp.asking', { query })).toMatchObject({ name: 'Claude', host: 'claude.ai' })
    const { url } = await c.ok('mcp.allow', { query, scope: 'read' })
    const client = await claude.finish(url)
    expect((await client.listTools()).tools.length).toBeGreaterThan(0)

    const refused = 'This link is not complete. Start again from the app you are connecting.'
    const why = () => c.err('mcp.asking', { query })
    // Another page's words, or a place to go back to that the app does not name.
    says({ client_id: 'https://claude.ai/oauth/mcp-oauth-client-metadata' })
    expect(await why()).toContain(refused)
    says({ redirect_uris: ['https://claude.ai/other'] })
    expect(await why()).toContain(refused)
    // Its site is down, says something else, or leads to another page.
    const unread =
      'Wingpost could not read who this app is at files.example. Try again in a minute.'
    up.state.feeds['/oauth/client.json'] = '<html>'
    expect(await why()).toContain(unread)
    says()
    up.state.feeds['/moved.json'] = up.state.feeds['/oauth/client.json']
    for (const answer of [
      { status: 503, body: {} },
      { status: 302, body: {}, headers: { location: 'https://files.example/moved.json' } },
    ]) {
      up.fail['files.example/oauth/client.json'] = { ...answer, times: 1 }
      expect(await why()).toContain(unread)
    }
    expect((await c.ok('mcp.asking', { query })).name).toBe('Claude')
  })
})

describe('Wingpost under a path (/wp/)', () => {
  let sub: Server
  beforeAll(async () => void (sub = await startServer({ path: '/wp' })))
  afterAll(() => sub.stop())

  test('an app finds the sign-in there too', async () => {
    const c = await signIn(sub, 'full', 'Laptop')
    const claude = app('Claude')
    const link = await claude.start(sub.base)
    expect(link).toStartWith(`${sub.base}oauth/authorize?`)
    const query = Object.fromEntries(new URL(link).searchParams)
    const { url } = await c.ok('mcp.allow', { query, scope: 'read' })
    const client = await claude.finish(url, sub.base)
    expect((await client.listTools()).tools.length).toBeGreaterThan(0)
  })
})

test('what you write in Settings about how to write for you reaches every assistant', async () => {
  const c = await signIn(s, 'full', 'API')
  await c.ok('settings.finishSetup')
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const page = track(await context.newPage())
  await login(page, 'full', 'Desk')
  await page.goto(new URL('settings/mcp', s.base).href)
  const box = page.getByLabel('How to write for you')
  const save = page.getByRole('button', { name: 'Save', exact: true })
  expect(await save.isDisabled()).toBe(true)
  const saved = 'Short and friendly.\nNever promise a delivery date.'
  await box.fill(`${saved}  `)
  await shot(page, 'how-to-write')
  // On a slow line it never goes back to the words from before, and more can be typed meanwhile.
  await page.route('**/rpc/mcp/state', async (r) => (await Bun.sleep(300), r.continue()))
  await save.click()
  await see(page.locator('.toast'), 'Saved')
  expect(await box.inputValue()).toStartWith(saved)
  await until(async () => (await box.inputValue()) === saved)

  const { token } = await c.ok('tokens.create', { name: 'Reader', scope: 'read' })
  const ask = mcpClient(s.base, token)
  const told = async () => {
    const start = await ask('initialize', { protocolVersion: '2025-06-18' })
    const list = await ask('tools/call', { name: 'list_channels', arguments: {} })
    return [start.body.result.instructions, list.body.result.structuredContent]
  }
  const [said, channels] = await told()
  expect(said).toEndWith(':\nShort and friendly.\nNever promise a delivery date.')
  // Some apps leave out what a server says at the start: it comes with the channels too.
  expect(channels.how_to_write).toStartWith('Short and friendly.')
  expect(channels.items).toBeArray()
  const log = await c.ok('audit.list', { action: 'mcp.notes' })
  expect(log[0].summary).toBe('Changed the notes for AI assistants')

  // Less than Full access reads it, and cannot change what assistants are told.
  const other = await browser.newPage()
  await login(track(other), 'write', 'Helper')
  await other.goto(new URL('settings/mcp', s.base).href)
  expect(await other.getByLabel('How to write for you').getAttribute('readonly')).not.toBeNull()
  await other.close()

  await box.fill('')
  await save.click()
  await until(async () => !(await c.ok('mcp.state')).notes)
  const [quiet, plain] = await told()
  expect(quiet).not.toContain('What the person wants')
  expect(plain).not.toHaveProperty('how_to_write')
  await context.close()
})
