// Someone else signs in for a channel, on their own device, with a link.
import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  client,
  phoneKeys,
  runCli,
  serverDb,
  signIn,
  startServer,
  tmp,
  until,
  X_KEYS,
} from './harness'

openBrowser()
let c: Client
const anyone = () => client(s.base)
const linkOf = (link: string) => new URL(link).pathname.split('/c/')[1]
const x = async () => (await c.ok<any[]>('channels.list')).find((ch) => ch.id === 'x')

describe('a client connects their own account', () => {
  test('they open a link on their own device and sign in on X; the link is used up', async () => {
    c = await signIn(s, 'full', 'Laptop')
    await c.ok('settings.finishSetup')
    await c.ok('settings.saveGeneral', { workspaceName: 'North Agency' })
    await c.ok('channels.add', { platform: 'x' })
    await c.ok('channels.saveKeys', { id: 'x', keys: X_KEYS })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Desk')
    await page.goto(s.base + 'settings/channels?ch=x')
    await page.getByRole('button', { name: 'Let someone else sign in' }).click()
    const box = page.getByLabel('Link to share')
    await see(box)
    await shot(page, 'sign-in-link')
    const link = await box.inputValue()

    const guest = track(
      await (await browser.newContext({ viewport: { width: 390, height: 800 } })).newPage(),
    )
    // X's own page: the person presses Cancel there, then Authorize.
    const answers = ['error=access_denied', 'code=good-code']
    await guest.route('https://x.com/**', (r) => {
      const state = new URL(r.request().url()).searchParams.get('state')
      const location = `${s.base}oauth/x/callback?${answers.shift()}&state=${state}`
      return r.fulfill({ status: 302, headers: { location } })
    })
    await guest.goto(link)
    await see(guest.getByRole('heading', { name: 'Connect your X account' }))
    // A chat the link is sent in shows this.
    expect(await (await fetch(link)).text()).toContain(
      '<meta property="og:title" content="Connect your X account"><meta property="og:description" content="North Agency asks to post for you.',
    )
    await see(guest.getByText('North Agency asks to post for you'))
    await shot(guest, 'sign-in-for')
    // The app's own keys are wrong: not theirs to fix.
    up.fail['api.x.com/2/oauth2/token'] = {
      status: 400,
      body: { error: 'invalid_client' },
      times: 1,
    }
    await guest.getByRole('button', { name: 'Go to X' }).click()
    await see(guest.getByText('North Agency has to fix something first: X refused the Client ID'))
    await guest.getByRole('button', { name: 'Go to X' }).click()
    await see(guest.getByRole('alert').filter({ hasNotText: 'has to fix' }))
    await shot(guest, 'sign-in-for-refused')
    expect((await x()).account).toBe(null)
    await guest.getByRole('button', { name: 'Go to X' }).click()
    await see(guest.getByRole('heading', { name: 'Your account is connected' }))
    await shot(guest, 'sign-in-for-done')

    expect((await x()).account.handle).toBe('@me_x')
    await guest.goto(link)
    await see(guest.getByText('This link does not work any more.'))
    const [last] = await c.ok('audit.list', { action: 'channel.connect' })
    expect(last.summary).toBe('Connected X as Me on X, through a link')
    // They got into nothing else.
    expect(await guest.evaluate(() => fetch('/api/rpc/state').then((r) => r.status))).not.toBe(200)
    await guest.context().close()
    await page.close()
    expect(errors).toEqual([])
  })

  test('a link that was stopped, is a day old, or is for another channel opens nothing', async () => {
    const make = async (id = 'x') => linkOf((await c.ok('channels.setLink', { id, on: true })).link)
    const open = (link: string) => anyone().err('channels.invited', { link })
    const link = await make()
    expect((await anyone().ok('channels.invited', { link })).account).toBe('@me_x')
    expect(await open(link.slice(0, -1))).toContain('any more')
    expect(await open('x')).toContain('any more')
    await c.ok('channels.add', { platform: 'x' })
    expect(await open(link.replace('x.', 'x-2.'))).toContain('any more')

    await c.ok('channels.setLink', { id: 'x', on: false })
    expect(await open(link)).toContain('any more')
    expect(await anyone().err('channels.connectInvited', { link })).toContain('any more')
    const next = await make()
    expect(next).not.toBe(link)
    using db = serverDb(s)
    db.run("UPDATE settings SET value = ? WHERE key = 'link:x'", [Date.now() - 86400_000])
    expect((await c.ok('channels.link', { id: 'x' })).link).toBe(null)

    // Connected here after all, nobody needs it.
    const unused = await make()
    const { url } = await c.ok('channels.connect', { id: 'x' })
    const state = new URL(url).searchParams.get('state')
    await c.fetch(`oauth/x/callback?code=good-code&state=${state}`, { redirect: 'manual' })
    expect(await open(unused)).toContain('any more')

    // A new channel can have the id of one removed.
    const second = await make('x-2')
    await c.ok('channels.remove', { id: 'x-2' })
    await c.ok('channels.add', { platform: 'x' })
    expect(await open(second)).toContain('any more')
  })

  test('two people with the link: only the first connects', async () => {
    await c.ok('channels.disconnect', { id: 'x' })
    const link = linkOf((await c.ok('channels.setLink', { id: 'x', on: true })).link)
    const start = async () =>
      new URL((await anyone().ok('channels.connectInvited', { link })).url).searchParams.get(
        'state',
      )
    const [a, b] = [await start(), await start()]
    // Not signed in: `passed` says they were sent on to the public address already.
    const back = async (state: string | null) => {
      const to = `oauth/x/callback?code=good-code&state=${state}&passed=1`
      return (await anyone().fetch(to, { redirect: 'manual' })).headers.get('location')
    }
    expect(await back(a)).toEndWith('?connected=1')
    up.clear()
    expect(await back(b)).toContain('any%20more')
    expect(up.seen.filter((r) => r.path.includes('token'))).toEqual([])
  })
  test('a link stopped while they are signing in connects nothing', async () => {
    await c.ok('channels.disconnect', { id: 'x' })
    const link = linkOf((await c.ok('channels.setLink', { id: 'x', on: true })).link)
    const { url } = await anyone().ok('channels.connectInvited', { link })
    const state = new URL(url).searchParams.get('state')
    const go = Promise.withResolvers<void>()
    up.clear()
    up.fail['/2/users/me'] = { status: 0, body: {}, lost: true, until: go.promise }
    const going = anyone().fetch(`oauth/x/callback?code=good-code&state=${state}&passed=1`, {
      redirect: 'manual',
    })
    await until(async () => up.seen.some((r) => r.path === '/2/users/me'))
    await c.ok('channels.setLink', { id: 'x', on: false })
    go.resolve()
    expect((await going).headers.get('location')).toContain('The%20channel%20changed%20while')
    expect((await x()).account).toBe(null)
  })

  test('each channel shows its own link, and one stopped on another device goes', async () => {
    await c.ok('channels.saveKeys', { id: 'x-2', keys: X_KEYS })
    const [one, two] = await Promise.all(
      ['x', 'x-2'].map(async (id) => (await c.ok('channels.setLink', { id, on: true })).link),
    )
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Two')
    await page.goto(s.base + 'settings/channels?ch=x')
    const box = page.getByLabel('Link to share')
    const shows = (link: string) => until(async () => (await box.inputValue()) === link)
    await shows(one)
    const rows = page.locator('.prow-main')
    await rows.nth(1).click()
    await shows(two)
    await rows.nth(0).click()
    await shows(one)
    await c.ok('channels.setLink', { id: 'x', on: false })
    // Coming back to the page asks again. (Once it no longer waits for an answer from before.)
    await until(async () => {
      await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
      return page.getByRole('button', { name: 'Let someone else sign in' }).isVisible()
    })
    await page.close()
    expect(errors).toEqual([])
  })

  test('with your own Meta app, you are told to add them to it, and they to accept', async () => {
    // Meta sends people back to an https address only.
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    await c.ok('channels.add', { platform: 'threads' })
    await c.ok('channels.saveKeys', { id: 'threads', keys: { appId: '55', appSecret: 'secret' } })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Meta')
    await page.goto(s.base + 'settings/channels?ch=threads')
    await page.getByRole('button', { name: 'Let someone else sign in' }).click()
    await see(page.locator('.share-link'), 'choose Threads Tester with their Threads username')
    const link = await page.getByLabel('Link to share').inputValue()
    await page.setViewportSize({ width: 390, height: 800 })
    await page.goto(`${s.base}c/${linkOf(link)}`)
    await see(page.getByText('First accept the invite to the app: in Threads, open Settings'))
    await shot(page, 'sign-in-for-threads')
    await page.close()
    expect(errors).toEqual([])
  })

  test('a client with several Pages: you are told to check which one it is', async () => {
    const phone = phoneKeys()
    await c.ok('push.subscribe', { endpoint: 'https://push.example/pages', keys: phone.keys })
    const told = () =>
      up.find((u) => u.path === '/pages').map((u) => phone.read(u.body).body as string)
    await c.ok('channels.add', { platform: 'facebook' })
    await c.ok('channels.saveKeys', { id: 'facebook', keys: { appId: '123', appSecret: 'sec' } })
    // As someone without a sign-in here: what the page they come back to says.
    const connect = async () => {
      const { link } = await c.ok('channels.setLink', { id: 'facebook', on: true })
      const { url } = await anyone().ok('channels.connectInvited', { link: linkOf(link) })
      const state = new URL(url).searchParams.get('state')
      const to = `oauth/facebook/callback?code=good-code&state=${state}&passed=1`
      const back = await anyone().fetch(to, { redirect: 'manual' })
      return new URL(back.headers.get('location')!).searchParams
    }
    expect((await connect()).has('connected')).toBe(true)
    await until(async () => told().length === 1)
    expect(told()[0]).toBe(
      'Someone used your link to sign in as @mypage. They gave 2 accounts: check that this is the right one',
    )
    // The one you picked stays when they sign in again, so there is nothing to check.
    await c.ok('channels.choose', { id: 'facebook', accountId: '777' })
    expect((await connect()).has('connected')).toBe(true)
    // The first may come twice: one whose answer is lost is sent again.
    await until(async () => told().includes('Someone used your link to sign in as @sidepage'))
  })

  test('for Bluesky they paste an app password on the page, never their own one', async () => {
    const PASS = 'abcd-efgh-ijkl-mnop'
    up.state.blueskyPassword = PASS
    await c.ok('channels.add', { platform: 'bluesky' })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Sky')
    await page.goto(s.base + 'settings/channels?ch=bluesky')
    await page.getByRole('button', { name: 'Let someone else sign in' }).click()
    await see(page.locator('.share-link'), 'They make an app password on Bluesky and paste it')
    const link = linkOf(await page.getByLabel('Link to share').inputValue())
    await page.close()

    const guest = track(
      await (await browser.newContext({ viewport: { width: 390, height: 800 } })).newPage(),
    )
    await guest.goto(`${s.base}c/${link}`)
    const paste = async (handle: string, password: string) => {
      await guest.getByLabel('Handle').fill(handle)
      await guest.getByLabel('App password').fill(password)
      await guest.getByRole('button', { name: 'Connect' }).click()
    }
    up.clear()
    await paste('me.bsky.social', 'my own password')
    await see(guest.getByRole('alert'), 'Never paste your own password here')
    expect(up.find((r) => r.path.endsWith('createSession'))).toEqual([])
    await shot(guest, 'sign-in-for-bluesky')
    await paste('me.bsky.social', 'aaaa-bbbb-cccc-dddd')
    await see(guest.getByRole('alert'), 'Bluesky rejected the handle or app password')
    const sky = async () => (await c.ok<any[]>('channels.list')).find((ch) => ch.id === 'bluesky')
    expect(await sky()).toMatchObject({ status: 'need', account: null })
    await paste('me.bsky.social', PASS)
    await see(guest.getByRole('heading', { name: 'Your account is connected' }))
    expect(await sky()).toMatchObject({ status: 'ok', account: { handle: '@me.bsky.social' } })
    expect(await anyone().err('channels.invited', { link })).toContain('any more')
    const [last] = await c.ok('audit.list', { action: 'channel.connect' })
    expect(last.summary).toBe('Connected Bluesky as Me on Bluesky, through a link')
    expect(JSON.stringify([await sky(), await c.ok('audit.list')])).not.toContain(PASS)

    // Again, as someone else: refused, and the sign-in that works stays.
    const { link: next } = await c.ok('channels.setLink', { id: 'bluesky', on: true })
    await guest.goto(`${s.base}c/${linkOf(next)}`)
    await see(guest.getByText('North Agency asks to post as @me.bsky.social with Wingpost.'))
    await paste('work.bsky.social', PASS)
    await see(guest.getByRole('alert'), 'This is @work.bsky.social. Use @me.bsky.social.')
    expect(await c.ok('channels.test', { id: 'bluesky' })).toMatchObject({ ok: true })
    expect((await sky()).account.handle).toBe('@me.bsky.social')
    // Only this way in: X has a page of its own to sign in on.
    const { link: forX } = await c.ok('channels.setLink', { id: 'x', on: true })
    const keys = { handle: 'a', appPassword: PASS }
    expect(await anyone().err('channels.pasteInvited', { link: linkOf(forX), keys })).toContain(
      'not connected this way',
    )
    await guest.context().close()
    expect(errors).toEqual([])
  })

  test('for WordPress a link leads to the page of their website that makes an app password', async () => {
    const { id } = await c.ok('channels.add', { platform: 'wordpress' })
    const { link } = await c.ok('channels.setLink', { id, on: true })
    const guest = track(await browser.newPage({ viewport: { width: 390, height: 800 } }))
    await guest.goto(`${s.base}c/${linkOf(link)}`)
    await see(guest.getByText('Type your website, then open its page for app passwords.'))
    const make = guest.getByRole('link', { name: 'Create an app password on blog.example' })
    expect(await make.count()).toBe(0)
    // A blog in a folder has its own.
    await guest.getByLabel('Website').fill('blog.example/bread')
    expect(await make.getAttribute('href')).toContain('https://blog.example/bread/wp-admin/')
    await guest.getByLabel('Website').fill('blog.example')
    expect(await make.getAttribute('href')).toBe(
      'https://blog.example/wp-admin/authorize-application.php?app_name=Wingpost',
    )
    await shot(guest, 'sign-in-for-wordpress')
    await guest.getByLabel('Username or email').fill('ana')
    await guest.getByLabel('App password').fill('my own password')
    await guest.getByRole('button', { name: 'Connect' }).click()
    await see(guest.getByRole('alert'), 'This is not an app password')
    await guest.getByLabel('App password').fill('abcd EFGH ijkl MNOP qrst UVWX')
    // Nor can they make this server call one on its own network.
    await guest.getByLabel('Website').fill('192.168.1.1')
    await guest.getByRole('button', { name: 'Connect' }).click()
    await see(guest.getByRole('alert'), 'This address is on a private network.')
    expect(up.find((x) => x.host === '192.168.1.1')).toEqual([])
    await guest.getByLabel('Website').fill('blog.example')
    await guest.getByRole('button', { name: 'Connect' }).click()
    await see(guest.getByRole('heading', { name: 'Your account is connected' }))
    await guest.close()
  })

  test('one on another Bluesky server is told who has to enter it, then connects', async () => {
    const { id } = await c.ok('channels.add', { platform: 'bluesky' })
    const link = linkOf((await c.ok('channels.setLink', { id, on: true })).link)
    const keys = { handle: 'mai.own.example', appPassword: up.state.blueskyPassword }
    expect(await anyone().err('channels.pasteInvited', { link, keys })).toBe(
      '400 Your account is on another server: https://pds.own.example. North Agency has to enter that as the server in Settings › Channels first. Then connect here again.',
    )
    // Their own word for it changes nothing.
    const own = { ...keys, pds: 'https://pds.own.example' }
    expect(await anyone().err('channels.pasteInvited', { link, keys: own })).toContain('has to')
    await c.ok('channels.saveKeys', { id, keys: { pds: 'https://pds.own.example' } })
    await anyone().ok('channels.pasteInvited', { link, keys })
    const sky = (await c.ok<any[]>('channels.list')).find((ch) => ch.id === id)
    expect(sky).toMatchObject({ status: 'ok', account: { handle: '@mai.own.example' } })
    await c.ok('channels.remove', { id })
  })

  test('one link for all accounts of a group: they connect one after the other', async () => {
    await c.ok('settings.savePublicUrl', { url: s.base })
    for (const ch of await c.ok<any[]>('channels.list'))
      await c.ok('channels.remove', { id: ch.id })
    for (const platform of ['x', 'bluesky', 'linkedin', 'telegram'])
      await c.ok('channels.add', { platform })
    await c.ok('channels.saveKeys', { id: 'x', keys: X_KEYS })
    await c.ok('groups.save', {
      name: 'Bakery',
      channels: ['x', 'bluesky', 'linkedin', 'telegram'],
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Group')
    await page.goto(s.base + 'settings/channels')
    const row = page.locator('.drow', { hasText: 'Bakery' })
    await row.getByRole('button', { name: 'Edit' }).click()
    await row.getByRole('button', { name: 'Let someone else sign in' }).click()
    // LinkedIn's app is not set up yet, and Telegram's bot is yours.
    await see(
      row.locator('.share-link'),
      'Not connected yet: X and Bluesky. Not in it, as you have to fill in their keys or server first: LinkedIn.',
    )
    await shot(page, 'group-sign-in-link')
    const link = await row.getByLabel('Link to share').inputValue()
    expect(await (await fetch(link)).text()).toContain('content="Connect your accounts"')

    const guest = track(
      await (await browser.newContext({ viewport: { width: 390, height: 800 } })).newPage(),
    )
    await guest.route('https://x.com/**', (r) => {
      const state = new URL(r.request().url()).searchParams.get('state')
      const location = `${s.base}oauth/x/callback?code=good-code&state=${state}`
      return r.fulfill({ status: 302, headers: { location } })
    })
    await guest.goto(link)
    await see(guest.getByRole('heading', { name: 'Connect your accounts' }))
    await see(guest.getByText('North Agency asks to post for you'))
    expect(await guest.locator('.guest-list li').allInnerTexts()).toHaveLength(2)
    await guest.getByRole('link', { name: 'Connect X' }).click()
    await guest.getByRole('button', { name: 'Go to X' }).click()
    await see(guest.getByRole('heading', { name: 'Your account is connected' }))
    await guest.getByRole('link', { name: 'Go on with the others' }).click()
    await see(guest.locator('.guest-list li').first(), /X\s+@me_x\s+Connected/)
    await shot(guest, 'sign-in-for-all')
    await guest.getByRole('link', { name: 'Connect Bluesky' }).click()
    await guest.getByLabel('Handle').fill('me.bsky.social')
    await guest.getByLabel('App password').fill(up.state.blueskyPassword)
    await guest.getByRole('button', { name: 'Connect' }).click()
    await guest.getByRole('link', { name: 'Go on with the others' }).click()
    await see(guest.getByRole('heading', { name: 'Your accounts are connected' }))
    await guest.context().close()

    // Stopped: neither the list nor the accounts in it can be opened.
    await c.ok('channels.saveKeys', { id: 'linkedin', keys: { clientId: 'a', clientSecret: 'b' } })
    const [{ id }] = (await c.ok('state')).groups
    await c.ok('groups.setLink', { id, on: false })
    const next = linkOf((await c.ok('groups.setLink', { id, on: true })).link)
    const { accounts } = await anyone().ok('channels.invitedAll', { link: next })
    expect(accounts).toMatchObject([{ platform: 'linkedin' }])
    await c.ok('groups.setLink', { id, on: false })
    expect(await anyone().err('channels.invitedAll', { link: next })).toContain('any more')
    expect(await anyone().err('channels.invited', { link: accounts[0].link })).toContain('any more')
    await page.goto(`${s.base}c/${next}`)
    await see(page.getByText('This link does not work any more.'))
    const said = (await c.ok<any[]>('audit.list', { action: 'group.link' })).map((e) => e.summary)
    expect(said).toContain('Made a link to connect the accounts of Bakery: X and Bluesky')
    expect(said[0]).toBe('Stopped the link to connect the accounts of Bakery')
    await page.close()
    expect(errors).toEqual([])
  })

  test('after a restore no link of the backup works', async () => {
    const link = linkOf((await c.ok('channels.setLink', { id: 'x', on: true })).link)
    expect((await anyone().ok('channels.invited', { link })).platform).toBe('x')
    const dir = tmp('wp-links')
    expect((await s.cli('backup', join(dir, 'b.tar'))).code).toBe(0)
    expect((await runCli(join(dir, 'new'), 'restore', join(dir, 'b.tar'))).code).toBe(0)
    const fresh = await startServer({ dataDir: join(dir, 'new') })
    try {
      expect(await client(fresh.base).err('channels.invited', { link })).toContain('any more')
    } finally {
      await fresh.stop()
    }
  })
})
