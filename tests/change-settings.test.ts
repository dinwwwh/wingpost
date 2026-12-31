// Setup and Settings in the browser: channels, groups, backups, access and activity.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { type Browser, devices, type Page } from 'playwright'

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
  track,
  up,
} from './browser'
import {
  connectAll,
  connectLinkedIn,
  connectMastodon,
  connectTelegram,
  connectZernio,
  cutOff,
  type Server,
  serverDb,
  signIn,
  signInOn,
  startServer,
  until,
  waitForPost,
} from './harness'
import { startS3, startUpstream } from './upstream'

openBrowser()

describe('settings and setup', () => {
  test('on a phone, an account added during setup opens in view, ready for its keys', async () => {
    const fresh = await startServer({ upstream: up.url })
    const ctx = await browser.newContext({ ...devices['iPhone SE'] })
    try {
      const page = track(await ctx.newPage())
      await page.goto(fresh.base)
      await page.locator('#code-in').fill(await fresh.code('full', 'iPhone'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      // The last in the list of platforms, far down the page.
      await page.getByRole('button', { name: 'LinkedIn via Zernio' }).click()
      await see(page.locator('.cd-title'), 'LinkedIn via Zernio')
      await until(async () => {
        const b = (await page.locator('.cd-title').boundingBox())!
        return b.y > 60 && b.y < page.viewportSize()!.height / 2
      })
    } finally {
      await ctx.close()
      await fresh.stop()
    }
  })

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
    // Groups are for two accounts or more.
    await c.ok('channels.add', { platform: 'telegram' })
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
    // Something to ask an assistant, to paste there.
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await page.getByRole('button', { name: 'Copy Turn this into a post' }).click()
    await see(page.locator('.tool', { hasText: 'Turn this into a post' }), 'Copied')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toEndWith(
      'Make it from this:\n',
    )
    await shot(page, 'what-to-ask')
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
    // Nor is a double tap on an iPhone (two single clicks), or Enter held down.
    await gone(dialog.getByRole('button', { name: /again/ }))
    await dialog.getByRole('button', { name: 'Delete' }).click()
    await dialog.getByRole('button', { name: /again/ }).click()
    await gone(dialog.getByRole('button', { name: /again/ }))
    await dialog.getByRole('button', { name: 'Delete' }).focus()
    for (let i = 0; i < 3; i++) await page.keyboard.down('Enter')
    await page.keyboard.up('Enter')
    await see(dialog.getByRole('button', { name: /again/ }))
    expect((await c.call('posts.get', { id: p.id })).status).toBe(200)
    await dialog.getByRole('button', { name: /again/ }).click({ delay: 500 })
    await gone(dialog)
    expect((await c.call('posts.get', { id: p.id })).status).toBe(404)

    await c.ok('channels.remove', { id: added[0].id })
    await page.close()
  })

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
  })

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
    await page.goto(s.base + 'settings/notifications')
    const sw = page.getByRole('switch', { name: 'Notifications on this device' })
    await sw.click()
    await Bun.sleep(300)
    expect(await sw.count()).toBe(1)
    expect(await page.getByText('Notifications are blocked').count()).toBe(0)
    await page.getByRole('link', { name: 'General', exact: true }).click()
    // The app state comes back slowly: the new name shows all along, not the old one in between.
    await page.route('**/api/rpc/state', async (r) => {
      await Bun.sleep(1500)
      await r.continue()
    })
    await page.getByLabel('Workspace name').fill('Brand new name')
    await page.getByRole('button', { name: 'Save changes' }).click()
    await see(page.locator('.toast'), 'Settings saved')
    expect(await page.getByLabel('Workspace name').inputValue()).toBe('Brand new name')
    // Something else changed meanwhile stays changed, to save next.
    await page.getByLabel('Time zone').selectOption('Asia/Tokyo')
    await Bun.sleep(2000)
    expect(await page.getByLabel('Workspace name').inputValue()).toBe('Brand new name')
    expect(await page.getByLabel('Time zone').inputValue()).toBe('Asia/Tokyo')
    await c.ok('settings.saveGeneral', { workspaceName: before.workspaceName })
    await ctx.close()
  })

  test('on a slow line a switch moves when you press it, and goes back when the change is refused', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Slow switch')
    await page.goto(s.base + 'settings/mcp')
    await page.locator('summary', { hasText: 'Tools' }).click()
    const sw = page.getByRole('switch', { name: 'Allow create_draft' })
    const is = (on: boolean) =>
      page.getByRole('switch', { name: 'Allow create_draft', checked: on })
    await is(true).waitFor()
    // The answer waits: the switch does not.
    const answer = Promise.withResolvers<void>()
    await page.route('**/api/rpc/mcp/setTool', (r) => answer.promise.then(() => r.continue()), {
      times: 2,
    })
    await sw.click()
    await is(false).waitFor({ timeout: 2000 })
    await sw.click()
    await is(true).waitFor({ timeout: 2000 })
    const saved = page.waitForResponse('**/api/rpc/state')
    answer.resolve()
    await saved
    await page.route('**/api/rpc/mcp/setTool', (r) => r.abort())
    await sw.click()
    await see(page.locator('.toast'), 'Check your connection')
    await is(true).waitFor()
    await page.close()
  })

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

  test('on a phone, Settings stays where you scrolled when something changes', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const before = (await c.ok('state')).general
    const ctx = await browser.newContext({ ...devices['iPhone 13'] })
    const page = track(await ctx.newPage())
    await login(page, 'full', 'Phone settings')
    await page.goto(s.base + 'settings/channels?ch=facebook')
    // Once everything above has loaded and the page rests.
    let y = 0
    await until(
      async () => {
        const was = y
        y = await page.evaluate(() => scrollY)
        return y > 0 && y === was
      },
      10_000,
      500,
    )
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
  })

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
  })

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
  })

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
      await until(async () => {
        // As when you come back to the tab. A look at the server already on its way is shared.
        await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
        return (await page.locator('#public-url').inputValue()) === 'https://post.example.com/'
      })
      await Bun.sleep(1500)
      expect((await c.ok('state')).baseUrl).toBe('https://post.example.com/')
    } finally {
      await page.close()
      await fresh.stop()
    }
  })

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
      await page.locator('summary', { hasText: 'Setup' }).click()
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
  })

  test('a Mastodon account connects with Enter; an ended sign-in asks to reconnect; removing it says where its posts went', async () => {
    const fresh = await startServer({ upstream: up.url })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    try {
      const c = await signIn(fresh, 'full', 'API')
      await c.ok('settings.finishSetup')
      await c.ok('channels.add', { platform: 'mastodon' })
      await page.goto(`${fresh.base}settings/channels?ch=mastodon`)
      await page.locator('#code-in').fill(await fresh.code('full', 'Laptop'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      // Mastodon's own page, where the person lets Wingpost in.
      await page.route('https://social.example/oauth/authorize?*', (r) => {
        const q = new URL(r.request().url()).searchParams
        const to = `${q.get('redirect_uri')}?code=good-code&state=${q.get('state')}`
        return r.fulfill({ status: 302, headers: { location: to } })
      })
      const shown = page.getByRole('button', { name: 'Connect Mastodon' })
      expect(await shown.isDisabled()).toBe(true)
      await page.getByLabel('Server').fill('social.example ')
      await shot(page, 'mastodon-new')
      // Enter connects, as it saves every other form.
      await page.getByLabel('Server').press('Enter')
      await see(page.locator('.cd-head'), 'Connected as')
      await page.locator('summary', { hasText: 'Setup' }).click()
      await see(page.getByRole('button', { name: 'Test connection' }))
      await shot(page, 'mastodon-connected')
      // Another server needs its own sign-in.
      await page.getByLabel('Server').fill('other.example')
      await see(shown)
      await page.reload()

      up.fail['social.example/api/v1/statuses'] = {
        status: 401,
        method: 'POST',
        body: { error: 'The access token was revoked' },
        times: 1,
      }
      const p = await c.ok('posts.save', { channels: ['mastodon'], text: 'Hi', action: 'now' })
      await waitForPost(c, p.id, 'failed')
      await page.reload()
      await see(page.locator('.fail-box'), 'Mastodon ended this sign-in. Reconnect the channel.')
      await page.locator('.fail-box').getByRole('button', { name: 'Reconnect Mastodon' }).click()
      await see(page.locator('.cd-head'), 'Connected as')
      // What failed meanwhile is one press away.
      await see(page.locator('.fail-box'), '1 post failed here')
      await shot(page, 'failed-here')
      await page.locator('.fail-box').getByRole('button', { name: 'Review' }).click()
      await see(page.locator('.qg'), 'Hi')
      await page.goBack()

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
  })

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
    // What the test said still holds once the same is saved.
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await see(card.locator('.st'), 'Connected')
    await see(card.locator('.sec-st'), 'Saved')
    await see(note, 'Connected. Wingpost can write to this bucket.')
    // Once saved, the secret is not typed again to test a change.
    await page.getByLabel('Bucket').fill('wrong-bucket')
    await test.click()
    await see(note, 'The bucket does not exist.')
    // A slow answer about what was typed before is not shown for what is typed now, nor taken for
    // the answer to a test of that.
    const answers = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    let asked = 0
    await page.route('**/api/rpc/backup/test', (r) =>
      answers[asked++].promise.then(() => r.continue()),
    )
    await test.click()
    await see(page.getByRole('button', { name: 'Testing…' }))
    await page.getByLabel('Bucket').fill(s3.bucket)
    await test.click()
    await until(async () => asked === 2)
    const answered = page.waitForResponse('**/api/rpc/backup/test')
    answers[0].resolve()
    await answered
    await Bun.sleep(200)
    expect(await note.count()).toBe(0)
    answers[1].resolve()
    await see(note, 'Connected. Wingpost can write to this bucket.')
    await page.unroute('**/api/rpc/backup/test')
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
  })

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
  })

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
      await until(() => page.evaluate(() => scrollY === 0))
    } finally {
      await ctx.close()
      await fresh.stop()
    }
  })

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
  })

  test('one Zernio key: every account there is added with one press, also on other networks', async () => {
    const zup = startUpstream()
    const fresh = await startServer({ upstream: zup.url })
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    const page = track(await ctx.newPage())
    try {
      const c = await signIn(fresh)
      await c.ok('settings.finishSetup')
      await connectZernio(c, 'zernio-x')
      await page.goto(fresh.base)
      await page.locator('#code-in').fill(await fresh.code('full', 'Laptop'))
      await page.getByRole('button', { name: 'Unlock workspace' }).click()
      await gone(page.locator('#code-in'))
      await page.goto(fresh.base + 'settings/channels?ch=zernio-x')
      const others = page.locator('.cd-others')
      await see(others)
      expect(await others.getByRole('button').allInnerTexts()).toEqual([
        '@second_x',
        'Me on LinkedIn on LinkedIn',
        '@me.insta on Instagram',
      ])
      await shot(page, 'also-in-your-zernio')
      // The new ones keep what was chosen here: no Inbox.
      await c.ok('channels.setFeature', { id: 'zernio-x', feature: 'inbox', on: false })
      for (const name of ['@me.insta on Instagram', '@second_x']) {
        await others.getByRole('button', { name, exact: true }).click()
        await gone(others.getByRole('button', { name, exact: true }))
      }
      expect(
        (await c.ok<any[]>('channels.list')).map((x) => [
          x.platform,
          x.status,
          x.account.handle,
          x.features.inbox,
        ]),
      ).toEqual([
        ['zernio-x', 'ok', '@me_x', false],
        ['zernio-x', 'ok', '@second_x', false],
        ['zernio-instagram', 'ok', '@me.insta', false],
      ])
      // From the new one the rest is a press away too. Not what is there already.
      const insta = (await c.ok<any[]>('channels.list'))[2]
      expect(insta.others.map((x: any) => x.id)).toEqual(['zl1'])
      expect(
        await c.err('channels.addOther', { id: insta.id, platform: 'zernio-x', accountId: 'zx1' }),
      ).toContain('has no such account to add')
      expect(await c.ok('channels.list')).toHaveLength(3)
    } finally {
      await ctx.close()
      await fresh.stop()
      void zup.stop()
    }
  })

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
    await page.getByRole('link', { name: /^Queue/ }).click()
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
  })

  test('a LinkedIn sign-in about to run out says so on the Calendar, and can be renewed in one click', async () => {
    const c = await signIn(s, 'full', 'LinkedIn')
    await c.ok('settings.finishSetup')
    await connectLinkedIn(c)
    const signInEnds = (days: number) => {
      const db = serverDb(s)
      const q = "SELECT value FROM secrets WHERE name = 'channel:linkedin:token'"
      const t = JSON.parse((db.query(q).get() as any).value)
      db.query("UPDATE secrets SET value = ? WHERE name = 'channel:linkedin:token'").run(
        JSON.stringify({ ...t, exp: Date.now() + days * 86400_000 }),
      )
      db.close()
    }
    const page = track(await browser.newPage())
    await login(page, 'full', 'Desk')
    // Nothing to say until its last week.
    await see(page.getByRole('heading', { name: 'Calendar' }))
    const strip = page.locator('.fail-bar', { hasText: 'LinkedIn' })
    expect(await strip.count()).toBe(0)
    // Over on this device's clock only: the server would sign it out at its next check.
    signInEnds(0.5)
    await page.clock.setFixedTime(Date.now() + 86400_000)
    await page.reload()
    await see(strip, 'LinkedIn signs Wingpost out any moment now.')
    signInEnds(5.5)
    await page.reload()
    await see(strip, 'LinkedIn signs Wingpost out in 5 days. Reconnect it before then')
    await strip.getByRole('button', { name: 'Reconnect' }).click()
    // Its page has the button that signs in again: without it, only Disconnect was there.
    const box = page.locator('.fail-box', { hasText: 'LinkedIn signs Wingpost out in 5 days' })
    const [ask] = await Promise.all([
      page.waitForRequest((r) => r.url().startsWith('https://www.linkedin.com/oauth/')),
      box.getByRole('button', { name: 'Reconnect LinkedIn' }).click(),
    ])
    expect(ask.url()).toContain('client_id=')
    await page.close()
    // Signed in again: nothing left to say.
    await signInOn(c, 'linkedin')
    const li = (await c.ok('state')).channels.find((x: any) => x.id === 'linkedin')
    expect(+new Date(li.signInEnds) - Date.now()).toBeGreaterThan(50 * 86400_000)
    await c.ok('channels.remove', { id: 'linkedin' })
  })

  test('X Premium bought later: the X page says how to write longer posts', async () => {
    const api = await signIn(s, 'full', 'API')
    await api.ok('settings.finishSetup')
    await connectAll(api)
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Owner')
    await page.goto(s.base + 'settings/channels?ch=x')
    await page.locator('summary', { hasText: 'Setup' }).click()
    const how = page.getByText('Posts here have up to 280 characters.')
    await see(how)
    await shot(page, '03a-x-premium-later')
    up.state.xSubscription = 'Premium'
    try {
      await page.getByRole('button', { name: 'Test connection' }).click()
      await gone(how)
    } finally {
      up.state.xSubscription = 'None'
      await api.ok('channels.test', { id: 'x' })
      await page.close()
    }
  })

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
    expect(
      await dialog.getByRole('combobox', { name: 'App' }).locator('option').allInnerTexts(),
    ).toEqual(['Same app as @me_x', 'A new app, with its own keys'])
    // In a small window that is below the others: choosing X brings it up.
    const adds = dialog.getByRole('button', { name: 'Add X account' })
    expect((await adds.boundingBox())!.y).toBeLessThan(page.viewportSize()!.height - 40)
    await shot(page, '03a-add-account-dialog')
    await dialog.getByRole('button', { name: 'Add X account' }).click()
    await gone(dialog)
    // The app keys are already there; this account only signs in.
    await see(page.locator('.cd-title'), 'X (account 2)')
    // The next Tab and a screen reader go on from it, and no note covers what to fill in.
    await until(() => page.evaluate(() => document.activeElement?.className === 'chan-detail'))
    expect(await page.locator('.toast').count()).toBe(0)
    await see(page.locator('.chan-detail'), 'The app keys are shared with X (@me_x)')
    await see(page.getByRole('button', { name: 'Save and connect X' }))
    await shot(page, '03-add-account')
    // X's own page would not say what to change, and it sends nobody back.
    await page.getByText('X shows an error instead?').click()
    await see(page.getByText('paste the Callback URL there again'))
    await shot(page, '03-add-account-error')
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
    await page.getByRole('link', { name: /^Queue/ }).click()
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
  })

  test('one posting time can be added to every channel at once', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const list = async () => (await api.ok<any[]>('channels.list')).filter((c) => c.enabled)
    const was = await list()
    for (const c of was) await api.ok('channels.setPostingTimes', { id: c.id, times: [] })
    await api.ok('channels.setPostingTimes', { id: 'x', times: ['08:15', '12:00'] })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Planner')
    await page.goto(s.base + 'queue')
    await page.getByRole('button', { name: 'Posting times' }).click()
    const all = page.locator('.qs-row', { hasText: 'All channels' })
    await all.getByRole('button', { name: 'Add time' }).click()
    await page.getByLabel('New time for all channels').fill('08:15')
    await shot(page, '05b-posting-times-all')
    await all.getByRole('button', { name: 'Add', exact: true }).click()
    await see(page.locator('.toast'), `Added 8:15 AM to ${was.length} channels`)
    for (const c of await list())
      expect([c.id, c.postingTimes]).toEqual([c.id, c.id === 'x' ? ['08:15', '12:00'] : ['08:15']])
    await page.close()
    for (const c of was)
      await api.ok('channels.setPostingTimes', { id: c.id, times: c.postingTimes })
  })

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
    await see(page.locator('.toast'), 'This sign-in expired')
    expect(new URL(page.url()).search).toBe('')
    await page.reload()
    await see(page.locator('.chan'))
    expect(await page.locator('.toast').count()).toBe(0)
    await page.close()
  })

  test('no errors in the browser console', () => {
    expect(errors).toEqual([])
  })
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
      await page.locator('summary', { hasText: 'Setup' }).click()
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
  })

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
      await page.getByRole('button', { name: 'Click again to remove' }).click({ delay: 500 })
      await see(page.locator('.toast'), 'Storage removed')
      await page.locator('.toast').first().waitFor({ state: 'detached', timeout: 15_000 })
      await fill()
      expect((await c.ok('backup.state')).storage.bucket).toBe(s3.bucket)
      await page.close()
    } finally {
      await c.ok('backup.removeStorage')
      void s3.stop()
    }
  })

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
  })
})

describe('the Channels settings screen', () => {
  const up2 = startUpstream()
  let browser2: Browser
  const servers: Server[] = []
  beforeAll(async () => {
    browser2 = await launch()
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
  })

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
  })

  test('a page left open shows an account removed on another device gone', async () => {
    const { srv, api } = await fresh()
    await connectTelegram(api)
    await connectMastodon(api)
    const page = await open(srv, 'settings/channels?ch=telegram')
    await page.clock.install()
    await page.reload()
    const mastodon = page.getByRole('switch', { name: 'Use Mastodon' })
    await see(mastodon)
    await api.ok('channels.remove', { id: 'mastodon' })
    // The page looks every 30 seconds.
    await until(async () => {
      await page.clock.fastForward(31_000)
      return !(await mastodon.isVisible())
    })
    await page.close()
  })

  test('a Read session with no accounts is told only a Full session can add one', async () => {
    const { srv } = await fresh()
    const page = await open(srv, 'settings/channels', 'read')
    await see(page.getByRole('heading', { name: 'No accounts yet' }))
    await see(page.locator('.add-acc'), 'Only a Full session can add accounts.')
    await page.close()
  })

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
  })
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
    browser2 = await launch()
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
    // Set up already, so its backups come first and its keys are folded away.
    const setup = page.locator('summary', { hasText: 'Setup' })
    await see(setup)
    await gone(page.getByRole('button', { name: 'Test connection' }))
    await setup.click()
    const card = page.locator('.card', { hasText: 'Backup storage' })
    await page.getByRole('button', { name: 'Test connection' }).click()
    await see(card.getByRole('status'), 'Connected.')
    const names = [...s3.objects.keys()].map((k) => k.replace(/^.*\//, ''))
    for (const n of names) await see(page.getByRole('button', { name: `Restore ${n}` }))
    await page.close()
  })

  test('the storage keys are folded away while backups work, and in sight when one fails', async () => {
    const page = await open()
    const test = page.getByRole('button', { name: 'Test connection' })
    await see(page.getByRole('button', { name: 'Back up now' }))
    expect(await test.isVisible()).toBe(false)
    s3.state.refuse = ['InvalidAccessKeyId', 'No such key']
    await page.getByRole('button', { name: 'Back up now' }).click()
    await see(test)
    // Folded away again the next time the page opens.
    s3.state.refuse = null
    await page.getByRole('button', { name: 'Back up now' }).click()
    await see(page.getByText('Connected'))
    await page.reload()
    await see(page.getByRole('button', { name: 'Back up now' }))
    expect(await test.isVisible()).toBe(false)
    await page.close()
  })

  test('Replace pressed with the keyboard puts the cursor in the new field', async () => {
    const page = await open()
    await page.locator('summary', { hasText: 'Setup' }).press('Enter')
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
    expect(await page.getByText('Download holds everything in one file').count()).toBe(0)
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
  })

  test('a large backup is made and restored behind a proxy that gives up on slow answers', async () => {
    const slow = startS3()
    const fresh = await startServer({ env: { WINGPOST_ANSWER_WITHIN_MS: '300' } })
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
      const page = await open('full', fresh)
      // Cloudflare waits 100 seconds; here one.
      await page.route(/api\/rpc\/backup\/(now|restore)/, async (r) => {
        // A server that restarted refuses it: the proxy has no answer either.
        const res = await Promise.race([r.fetch().catch(() => null), Bun.sleep(1000)])
        await (res ? r.fulfill({ response: res }) : r.fulfill({ status: 524, body: 'A timeout' }))
      })
      slow.state.slowMs = 1500
      await page.getByRole('button', { name: 'Back up now' }).click()
      await see(page.locator('.toast'), 'Backed up to S3')
      const [b] = (await c.ok('backup.state')).backups
      await page.getByRole('button', { name: `Restore ${b.name}` }).click()
      await page.getByRole('button', { name: 'Restore this backup' }).click()
      await see(page.locator('.bk-status'), 'Restoring…')
      expect(await fresh.proc.exited).toBe(0)
      await page.close()
    } finally {
      await fresh.stop()
      void slow.stop()
    }
  })

  test('waiting for a backup that a restart cut off says so', async () => {
    const c = await signIn(s, 'full', 'API')
    expect(await c.err('backup.now', { wait: 'gone' })).toBe(
      '400 A restart of the server cut this off. Try again.',
    )
  })
})

describe('the Access screen', () => {
  let s: Server, browser: Browser
  beforeAll(async () => {
    s = await startServer()
    browser = await launch()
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
  })

  test('after revoking a device with the keyboard, focus stays in the Sessions card', async () => {
    await signIn(s, 'read', 'Lost laptop')
    const page = await browser.newPage()
    try {
      await login(page, 'Keyboard desk')
      await page.goto(s.base + 'settings/access')
      const row = page.locator('.sess-row', { hasText: 'Lost laptop' })
      await row.getByRole('button').first().focus()
      // On a slow line the row can go well before the rest of the page is up to date.
      await page.route('**/api/rpc/state', () => {})
      await page.keyboard.press('Enter')
      await page.keyboard.press('Enter')
      await row.waitFor({ state: 'hidden', timeout: 10_000 })
      // The button pressed is gone: focus must not fall back to the top of the page.
      expect(await page.evaluate(() => document.activeElement === document.body)).toBe(false)
    } finally {
      await page.close()
    }
  })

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
  })
})

describe('what each control in Settings saves', () => {
  const s3 = startS3()
  let c: Awaited<ReturnType<typeof signIn>>
  let page: Page
  beforeAll(async () => {
    c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    await c.ok('backup.saveStorage', {
      endpoint: s3.endpoint,
      bucket: s3.bucket,
      region: '',
      prefix: '',
      accessKeyId: s3.accessKeyId,
      secretAccessKey: 's3-secret-value',
      password: 'correct horse battery',
    })
    page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Settings laptop')
  })
  afterAll(async () => {
    await page.close()
    void s3.stop()
  })

  test('the day the week starts on, for the Calendar and Analytics', async () => {
    await page.goto(s.base + 'calendar?d=2026-12-16')
    const days = async (sel: string) => {
      await see(page.locator(sel).first())
      return (await page.locator(sel).allInnerTexts()).map((x) => x.trim().toLowerCase()).join(' ')
    }
    const first = 'Dec 14 – 20, 2026'
    await see(page.getByText(first))
    expect(await days('.dh-dow')).toBe('mon tue wed thu fri sat sun')
    await page.goto(s.base + 'settings/general')
    await page.getByLabel('Week starts on').selectOption('Sunday')
    await page.getByRole('button', { name: 'Save changes' }).click()
    await see(page.locator('.toast'), 'Settings saved')
    await page.goto(s.base + 'calendar?d=2026-12-16')
    await see(page.getByText('Dec 13 – 19, 2026'))
    expect(await days('.dh-dow')).toBe('sun mon tue wed thu fri sat')
    await page.getByRole('button', { name: 'Month', exact: true }).click()
    expect(await days('.calm-dow')).toBe('sun mon tue wed thu fri sat')
    // December 1 is a Tuesday: the third cell.
    expect(await days('.mday-num')).toStartWith('29 30 1 2')
    await page.getByRole('button', { name: 'Week', exact: true }).click()
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Out this week', action: 'now' })
    await waitForPost(c, p.id, 'published')
    await page.goto(s.base + 'analytics')
    expect(await days('.hm-day')).toBe('sun mon tue wed thu fri sat')
    expect((await c.ok('audit.list', { action: 'settings.general' }))[0].summary).toBe(
      'Changed the first day of the week to Sunday',
    )
    await c.ok('settings.saveGeneral', { weekStart: 'Monday' })
  })

  test('how many backups to keep, how often, and a password taken off', async () => {
    await page.goto(s.base + 'settings/backup')
    await page.getByLabel('Keep').selectOption('30')
    await see(page.locator('.toast'), 'Saved')
    await page.getByLabel('Every').selectOption('6')
    await until(async () => {
      const { schedule } = await c.ok('backup.state')
      return schedule.keep === 30 && schedule.every === 6
    })
    await page.locator('summary', { hasText: 'Setup' }).click()
    await page.getByRole('button', { name: 'Remove the backup password' }).click()
    // It cannot be read or put back: one press alone does nothing.
    await page.getByRole('button', { name: 'Click again to remove' }).click({ delay: 500 })
    await see(page.locator('.toast'), 'New backups are unencrypted')
    expect((await c.ok('backup.state')).passwordUpdatedAt).toBeNull()
  })

  test('the Facebook Page to post as, and Inbox off for a channel', async () => {
    await page.goto(s.base + 'settings/channels?ch=facebook')
    const as = page.getByLabel('Post as')
    const other = await as.locator('option:not(:checked)').first().innerText()
    await as.selectOption({ label: other })
    await see(page.locator('.toast'), `Facebook posts as ${other}`)
    const fb = async () => (await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook')
    expect((await fb()).account.name).toBe(other)
    await page.locator('summary', { hasText: 'Setup' }).click()
    await page.getByRole('switch', { name: 'Use Inbox' }).click()
    await see(page.locator('.toast'), 'Turned off the inbox for Facebook')
    expect((await fb()).features.inbox).toBe(false)
  })

  test('another Page of the same Facebook login is added with one press', async () => {
    await page.goto(s.base + 'settings/channels?ch=facebook')
    const all = async () =>
      (await c.ok<any[]>('channels.list')).filter((x) => x.platform === 'facebook')
    const [first] = await all()
    const other = first.choices.find((x: any) => x.id !== first.accountId)
    const add = page.getByRole('button', { name: other.name, exact: true })
    // The Page was taken from this login meanwhile: said, and nothing is added.
    up.state.fbUnticked = [other.id]
    await shot(page, 'also-in-this-login')
    await add.click()
    await see(page.locator('.toast'), 'no longer available to your Facebook account')
    expect(await all()).toHaveLength(1)
    up.state.fbUnticked = []
    await add.click()
    await see(page.locator('.toast'), `Added ${other.name}`)
    await gone(add)
    await until(() => page.evaluate(() => document.activeElement?.className === 'cd-title'))
    const [, two] = await all()
    expect([two.accountId, two.status, two.features]).toEqual([other.id, 'ok', first.features])
    expect((await all())[0].accountId).toBe(first.accountId)
    expect((await c.ok('audit.list', { action: 'channel.add' }))[0].summary).toBe(
      `Added ${other.name} on Facebook, with the sign-in of Facebook`,
    )
    // Each posts as its own Page.
    const p = await c.ok('posts.save', { channels: [two.id], text: 'As the other', action: 'now' })
    await waitForPost(c, p.id, 'published')
    expect(up.find((x) => JSON.stringify(x.body ?? '').includes('As the other'))[0].path).toContain(
      `/${other.id}/`,
    )
    // Facebook ends the sign-in: once signed in again, both Pages work. A look at the old sign-in
    // that ends only then changes nothing.
    for (const { id, accountId } of [first, two]) {
      up.fail[`graph.facebook.com/v25.0/${accountId}`] = {
        status: 400,
        body: { error: { message: 'Session expired', type: 'OAuthException', code: 190 } },
      }
      await c.ok('channels.test', { id })
    }
    expect((await all()).map((x) => x.status)).toEqual(['expired', 'expired'])
    up.fail[`graph.facebook.com/v25.0/${other.id}`] = {
      status: 400,
      body: { error: { message: 'Session expired', type: 'OAuthException', code: 190 } },
      hangMs: 700,
    }
    const late = c.ok('channels.test', { id: two.id })
    await Bun.sleep(100)
    await signInOn(c, 'facebook')
    expect((await late).error).toContain('The channel changed while this test ran')
    expect((await all()).map((x) => [x.status, x.accountId])).toEqual([
      ['ok', first.accountId],
      ['ok', other.id],
    ])
    const [mine, its] = (await all()).map((x) => x.name)
    expect((await c.ok('audit.list', { action: 'channel.connect' }))[0].summary).toBe(
      `Connected ${mine} as ${first.account.name}. The same sign-in now serves ${its}`,
    )
    await c.ok('channels.remove', { id: two.id })
  })

  test('what a Meta configuration leaves out is to be added there, before reconnecting', async () => {
    up.state.metaToken = {
      type: 'SYSTEM_USER',
      expires_at: 0,
      scopes: ['instagram_basic', 'instagram_content_publish', 'instagram_manage_comments'],
    }
    up.state.metaShared = ['99']
    await c.ok('channels.add', { platform: 'instagram-fb' })
    await page.goto(s.base + 'settings/channels?ch=instagram-fb')
    await page.getByLabel('App ID').fill('123')
    await page.getByLabel('App secret').fill('sec')
    await page.getByLabel('Configuration ID (if your app has one)').fill('777000')
    await page.getByRole('button', { name: /^Save and connect/ }).click()
    const dialog = page.getByRole('dialog', { name: 'Connect Instagram' })
    const asked = new URL((await dialog.getByRole('link').getAttribute('href'))!).searchParams
    await dialog
      .getByLabel('Address of the page that does not open')
      .fill(`${asked.get('redirect_uri')}?code=good-code&state=${asked.get('state')}`)
    await dialog.getByRole('button', { name: 'Connect', exact: true }).click()
    await see(page.locator('.chan-detail'), 'Connected as Me on Instagram (@me.insta)')
    await see(
      page.locator('.perm-acts'),
      'Add the missing permissions to your configuration, then reconnect.',
    )
    await c.ok('channels.remove', { id: 'instagram-fb' })
    Object.assign(up.state, { metaToken: undefined, metaShared: [] })
  })

  test('a tool turned off for AI agents', async () => {
    await page.goto(s.base + 'settings/mcp')
    const tools = page.locator('summary', { hasText: 'Tools' })
    await see(tools, /^Tools All \d+ on$/)
    await tools.click()
    const tool = page.getByRole('switch', { name: 'Allow delete_post' })
    await tool.click()
    // The switch moves at once, before the server has it.
    await until(
      async () => !(await c.ok('mcp.state')).tools.find((t: any) => t.id === 'delete_post').on,
    )
    expect(await tool.getAttribute('aria-checked')).toBe('false')
  })

  test('disconnecting an account, and signing out the other devices', async () => {
    await page.goto(s.base + 'settings/channels?ch=facebook')
    await page.locator('summary', { hasText: 'Setup' }).click()
    await page.getByRole('button', { name: 'Disconnect' }).click()
    await page.getByRole('button', { name: 'Click again to disconnect' }).click({ delay: 500 })
    await see(page.locator('.toast'), 'Facebook')
    const { channels } = await c.ok('state')
    expect(channels.find((x: any) => x.id === 'facebook').status).toBe('need')
    await page.goto(s.base + 'settings/access')
    await page.getByRole('button', { name: 'Sign out other devices' }).click()
    await page.getByRole('button', { name: /^Click again to sign them out/ }).click({ delay: 500 })
    await see(page.locator('.toast'), 'Signed out every other device')
    expect((await c.call('state')).status).toBe(401)
    await see(page.locator('.sess-row', { hasText: 'Settings laptop' }))
  })
})

describe('Settings from the keyboard', () => {
  const T = 10_000
  let s: Server, browser: Browser
  const s3 = startS3()

  beforeAll(async () => {
    s = await startServer()
    browser = await launch()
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
    })

    test('after revoking a token with the keyboard, focus stays in the token list', async () => {
      const api = await signIn(s, 'full', 'API')
      await api.ok('tokens.create', { name: 'Old agent', scope: 'read' })
      const page = await open('settings/mcp')
      try {
        const row = page.locator('.tok', { hasText: 'Old agent' })
        await row.getByRole('button').first().focus()
        // On a slow line the row can go well before the rest of the page is up to date.
        await page.route('**/api/rpc/state', () => {})
        await page.keyboard.press('Enter')
        await page.keyboard.press('Enter')
        await row.waitFor({ state: 'hidden', timeout: T })
        expect(await onBody(page)).toBe(false)
      } finally {
        await page.close()
      }
    })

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
    })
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
    })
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
    })
  })
})
