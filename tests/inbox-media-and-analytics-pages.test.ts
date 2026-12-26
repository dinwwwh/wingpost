// The Inbox, Media and Analytics pages in the browser.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

import { type Browser, chromium, devices, type Locator, type Page, type Route } from 'playwright'

import { type Scope, SCOPE_LABEL } from '../src/core/scopes'
import {
  browser,
  errors,
  gone,
  login,
  nextLook,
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
  connectInstagram,
  connectMastodon,
  connectTelegram,
  connectZernio,
  FILM,
  mcpClient,
  mp4,
  photo,
  PNG,
  proxyTo,
  sendStill,
  type Server,
  serverDb,
  signIn,
  startServer,
  tmp,
  until,
  upload,
  uploadPng,
  waitForPost,
} from './harness'
import { startUpstream } from './upstream'

openBrowser()

/** A 16 x 12 AVIF, its left half see-through and its right half red. */
const AVIF = Buffer.from(
  'AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAAGGbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAACxpbG9jAAAAAEQAAAIAAQAAAAEAAAHEAAAAKQACAAAAAQAAAa4AAAAWAAAAQmlpbmYAAAAAAAIAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAABppbmZlAgAAAAACAABhdjAxQWxwaGEAAAAAGmlyZWYAAAAAAAAADmF1eGwAAgABAAEAAADDaXBycAAAAJ1pcGNvAAAAFGlzcGUAAAAAAAAAEAAAAAwAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBAAwAAAAAE2NvbHJuY2x4AAEADQAGgAAAAA5waXhpAAAAAAEIAAAADGF2MUOBABwAAAAAOGF1eEMAAAAAdXJuOm1wZWc6bXBlZ0I6Y2ljcDpzeXN0ZW1zOmF1eGlsaWFyeTphbHBoYQAAAAAeaXBtYQAAAAAAAAACAAEEAQKDBAACBAEFhgcAAABHbWRhdBIACgUYDP7YVDILRgAKKFA2i99WgVwSAAoJGAz+2iAhoNCAMhpGUeHhiGHnnnmgACCiTELgDiyKL9QbQpP2AQ==',
  'base64',
)

describe('the inbox, media and analytics pages', () => {
  test('inbox, media and analytics show real data', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const m = await uploadPng(c, 'cover.png', '')
    const p = await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Analytics day',
      overrides: { bluesky: 'Analytics day in the sky' },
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
    expect(await page.getByRole('button', { name: 'Send', exact: true }).isDisabled()).toBe(true)
    // Enter sends; Shift+Enter starts a new line.
    await box.fill('Thanks!')
    await box.press('Shift+Enter')
    await box.pressSequentially('See you')
    // The Enter that ends a word typed with a Vietnamese or Japanese keyboard, as Safari sends it.
    await box.evaluate((el) =>
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true })),
    )
    await Bun.sleep(500)
    expect(await page.locator('.msg-me').count()).toBe(0)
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
    // By channel, Bluesky has no views to show, but its engagements count like X's.
    const sky = page.locator('.chrow').filter({ has: page.locator('.t-bluesky') })
    await see(sky.locator('.cheng'), '13')
    expect(await sky.locator('.share-bar').boundingBox()).toMatchObject({
      width: expect.toSatisfy((w: number) => w > 5),
    })
    // A top post opens as its channel got it, to read it whole or use it again.
    await page.getByRole('button', { name: 'Analytics day in the sky' }).click()
    await see(page.getByRole('dialog'), 'Duplicate')
    expect(await page.getByLabel('Post text').inputValue()).toBe('Analytics day in the sky')
    await page.keyboard.press('Escape')
    await gone(page.getByRole('dialog'))
    await page.setViewportSize({ width: 390, height: 844 })
    await see(page.locator('.kpi').nth(1), '500')
    await see(sky.locator('.cheng'), '13')
    await shot(page, '09b-phone-analytics')
    await page.close()
  })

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

  test('a file is found by its name or alt text, in Media and in the composer', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const made = [
      await uploadPng(c, 'IMG_1.png', 'Cà phê on a table'),
      await uploadPng(c, 'IMG_2.png', 'A blue door'),
    ]
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Files')
    await page.goto(s.base + 'media')
    const box = page.getByRole('searchbox', { name: 'Find files' })
    const tiles = page.locator('.mtile')
    await see(tiles, 'IMG_1.png')
    await box.fill('ca phe')
    await until(async () => (await tiles.count()) === 1)
    await see(tiles, 'IMG_1.png')
    await see(page.getByRole('button', { name: /^Images/ }), 'Images 1')
    await box.fill('img_2')
    await see(tiles, 'IMG_2.png')
    await shot(page, '08b-media-find')
    await box.fill('nothing like it')
    await see(page.locator('.empty'), 'No file here has these words.')

    await page.getByRole('button', { name: 'New post' }).first().click()
    await page.getByRole('button', { name: 'Library' }).click()
    await see(page.locator('.lib-item'), 'IMG_1.png')
    await shot(page, '08c-composer-library')
    await page.setViewportSize({ width: 390, height: 844 })
    await shot(page, '08d-phone-composer-library')
    await page.locator('.lib').getByRole('searchbox', { name: 'Find files' }).fill('door')
    await until(async () => (await page.locator('.lib-item').count()) === 1)
    await page.locator('.lib-item').click()
    await see(page.locator('.mitem'), 'IMG_2.png')
    await page.close()
    for (const m of made) await c.ok('media.remove', { id: m.id })
  })

  test('a photo or video is added by its link, in Media and to a post', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    up.state.feeds['/film.mp4'] = Buffer.from(FILM)
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Links')
    await page.goto(s.base + 'media')
    const box = page.getByRole('searchbox', { name: 'Find files' })
    const byLink = page.getByRole('button', { name: 'Add the file at this link' })
    const drive = (id: string) => `https://drive.google.com/file/d/${id}/view?usp=sharing`
    await box.fill(drive('private'))
    await byLink.click()
    await see(page.locator('.toast'), 'Is it shared with anyone who has the link?')
    // Still there, to try again.
    expect(await box.inputValue()).toBe(drive('private'))
    await shot(page, 'media-link')
    await box.fill(` ${drive('shared1')} `)
    await byLink.click()
    await see(page.locator('.toast'), 'Added Beach.png')
    await see(page.locator('.mtile-on'), 'Beach.png')
    await until(async () => (await box.inputValue()) === '')

    await page.getByRole('button', { name: 'New post' }).first().click()
    await page.getByRole('textbox', { name: 'Post text' }).fill('At the sea')
    await page.getByRole('button', { name: 'Library' }).click()
    const lib = page.locator('.lib')
    await lib.getByRole('searchbox', { name: 'Find files' }).fill('https://files.example/film.mp4')
    await shot(page, 'composer-link')
    await page.setViewportSize({ width: 390, height: 844 })
    await shot(page, 'phone-composer-link')
    // Until the file is in, the post cannot be saved without it.
    let go = () => {}
    const held = new Promise<void>((ok) => (go = ok))
    await page.route('**/media/fromLink', (r) => held.then(() => r.continue()))
    await lib.getByRole('button', { name: 'Add the file at this link' }).click()
    await see(lib.getByRole('button', { name: 'Adding the file…' }))
    const save = page.getByRole('button', { name: 'Save draft' })
    expect(await save.isDisabled()).toBe(true)
    go()
    await see(page.locator('.mitem'), 'film.mp4')
    await until(() => save.isEnabled())
    await save.click()
    await see(page.locator('.toast'), 'draft')
    const [post] = await c.ok('posts.list', { q: 'At the sea' })
    // It has a cover, as an uploaded one does.
    expect(post.media).toMatchObject([{ name: 'film.mp4', cover: expect.any(Number) }])
    await page.close()

    // Someone who can only read is not offered it.
    const reader = track(await browser.newPage())
    await login(reader, 'read', 'Reader')
    await reader.goto(s.base + 'media')
    await reader.getByRole('searchbox', { name: 'Find files' }).fill(drive('shared1'))
    await see(reader.locator('.empty'), 'No file here has these words.')
    expect(await reader.getByRole('button', { name: 'Add the file at this link' }).count()).toBe(0)
    await reader.close()
    await c.ok('posts.remove', { id: post.id })
    for (const m of (await c.ok('media.list')).items)
      if (['Beach.png', 'film.mp4'].includes(m.name)) await c.ok('media.remove', { id: m.id })
  })

  test('files no post uses can be deleted all at once, and one just put in a post stays', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const [one, two, three, other] = [
      await uploadPng(c, 'spare-1.png'),
      await uploadPng(c, 'spare-2.png'),
      await uploadPng(c, 'spare-3.png'),
      await uploadPng(c, 'other.png'),
    ]
    const draft = (id: string) =>
      c.ok('posts.save', { channels: [], text: 'With a file', media: [{ id }], action: 'draft' })
    const used = await draft(one.id)
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Tidy')
    await page.goto(s.base + 'media')
    await page.getByRole('searchbox', { name: 'Find files' }).fill('spare')
    await until(async () => (await page.locator('.mtile').count()) === 3)
    // Offered only among the unused ones, and only for those shown.
    expect(await page.getByRole('button', { name: /^Delete all/ }).count()).toBe(0)
    await page.getByRole('button', { name: /^Unused/ }).click()
    const all = page.getByRole('button', { name: 'Delete all 2' })
    await see(all)
    await shot(page, '08e-media-unused')
    // Another device puts one in a post before the page hears of it.
    await page.route('**/api/rpc/media/list*', (r) => r.abort())
    const late = await draft(two.id)
    await all.click()
    await page.waitForTimeout(600)
    await page.getByRole('button', { name: 'Click again to delete 2 files' }).click()
    await see(page.locator('.toast'), 'Deleted 1 file')
    const left = (await c.ok('media.list')).items.map((m: any) => m.id)
    for (const m of [one, two, other]) expect(left).toContain(m.id)
    expect(left).not.toContain(three.id)
    expect((await c.fetch(three.path)).status).toBe(404)

    // Several at once are one line in Activity.
    const more = [await uploadPng(c, 'spare-4.png'), await uploadPng(c, 'spare-5.png')]
    expect(await c.ok('media.removeUnused', { ids: more.map((m) => m.id) })).toEqual({ deleted: 2 })
    const log = await c.ok<any[]>('audit.list', { q: 'deleted' })
    expect(log.slice(0, 2).map((e) => e.summary)).toEqual([
      'Deleted 2 files no post used',
      'Deleted the file spare-3.png',
    ])
    await page.close()
    for (const p of [used, late]) await c.ok('posts.remove', { id: p.id })
    await c.ok('media.removeUnused', { ids: [one.id, two.id, other.id] })
  })

  test('with hundreds of files, Media shows the newest 100 and more on request, and the composer the newest 60', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const before = (await c.ok('media.list')).items.length
    const db = serverDb(s)
    const add = db.prepare(
      "insert into media (id, name, kind, mime, size, file_key, created_at) values (?, ?, 'image', 'image/png', 9, ?, ?)",
    )
    for (let i = before; i < 106; i++) add.run(`many${i}`, `many${i}.png`, `many${i}.png`, i)
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await login(page, 'full', 'Many')
    await page.goto(s.base + 'media')
    const tiles = page.locator('.mtile')
    await see(page.locator('.qmore'), '100 of 106')
    // The last one listed deleted from the keyboard: focus goes to the file before it.
    const name = await tiles.nth(98).locator('.mtile-name').innerText()
    await tiles.nth(99).press('Enter')
    const del = page.getByRole('complementary').getByRole('button', { name: /delete/i })
    await del.press('Enter')
    await del.press('Enter')
    await see(page.locator('.qmore'), '100 of 105')
    expect(await page.evaluate(() => document.activeElement?.textContent)).toContain(name)
    expect(await tiles.count()).toBe(100)
    // From the keyboard: focus goes on to the first file it adds.
    await page.getByRole('button', { name: 'Show more' }).press('Enter')
    await gone(page.locator('.qmore'))
    expect(await tiles.count()).toBe(105)
    await until(() => tiles.nth(100).evaluate((el) => el === document.activeElement))
    await page.getByRole('button', { name: 'New post' }).first().click()
    await page.getByRole('button', { name: 'Library' }).click()
    await see(page.locator('.lib-note'), 'The newest 60 of 105 files')
    expect(await page.locator('.lib-item').count()).toBe(60)
    await shot(page, '08e-library-many')
    const find = page.locator('.lib').getByRole('searchbox')
    await find.fill('many104')
    await see(page.locator('.lib-item'), 'many104.png')
    await gone(page.locator('.lib-note'))
    await find.fill('no such file')
    await see(page.locator('.lib-note'), 'No other file has these words.')
    await page.close()
    db.run("delete from media where id like 'many%'")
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
  })

  test('a comment shows the photo it is about, and a link to the post', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const png = await uploadPng(c, 'harbour.png')
    const p = await c.ok('posts.save', {
      channels: ['x'],
      text: '',
      media: [{ id: png.id }],
      action: 'now',
    })
    const { remoteId, remoteUrl } = (await waitForPost(c, p.id, 'published')).targets[0]
    up.state.xMentions = [
      {
        id: '6201',
        text: 'Where was this taken?',
        author_id: '701',
        conversation_id: remoteId,
        created_at: new Date().toISOString(),
      },
    ]
    await c.ok('inbox.sync')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'read', 'Reader')
    await page.goto(s.base + 'inbox')
    await page.locator('.th', { hasText: 'Where was this taken?' }).click()
    const about = page.locator('.ib-pane .ctx')
    await see(about, 'Your post on X')
    await until(() =>
      about.locator('img').evaluate((el) => (el as HTMLImageElement).naturalWidth > 0),
    )
    expect(await about.getByRole('link', { name: 'Open it there' }).getAttribute('href')).toBe(
      remoteUrl,
    )
    await shot(page, '07b-inbox-photo')
    await page.setViewportSize({ width: 390, height: 844 })
    // The opened one's colour goes from one side of the phone to the other.
    await until(async () => {
      const box = await page.locator('.th-on').boundingBox()
      return box?.x === 0 && box.width === 390
    })
    await shot(page, '07c-inbox-photo-phone')
    // An AI assistant can look at the photo too, before it answers.
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'read' })
    const agent = mcpClient(s.base, token)
    const call = async (name: string, args: object) =>
      (await agent('tools/call', { name, arguments: args })).body.result
    const read = async () =>
      (await call('read_inbox', { q: 'taken' })).structuredContent.items[0].postMedia
    expect(await read()).toEqual([{ id: png.id, alt: 'A tiny test image' }])
    const look = await call('view_media', { media_id: png.id })
    expect(look.content.some((x: any) => x.type === 'image')).toBe(true)
    // Deleted here since: the comment stays, without them.
    await c.ok('posts.remove', { id: p.id })
    await until(async () => (await c.call('posts.get', { id: p.id })).status === 404)
    await page.reload()
    await page.locator('.th', { hasText: 'Where was this taken?' }).click()
    await see(page.locator('.ib-pane .bubble'), 'Where was this taken?')
    expect(await about.count()).toBe(0)
    expect(await read()).toEqual([])
    await page.close()
  })

  test('a published post opens its conversations in the Inbox, and one of them brings up the others', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const out = async (text: string) => {
      const p = await c.ok('posts.save', { channels: ['x'], text, action: 'now' })
      return waitForPost(c, p.id, 'published')
    }
    const [asked, other, quiet] = [await out('What next?'), await out('Lunch'), await out('Hush')]
    const on = (p: any, id: string, author_id: string, text: string) => ({
      id,
      text,
      author_id,
      conversation_id: p.targets[0].remoteId,
      created_at: new Date().toISOString(),
    })
    up.state.xMentions = [
      on(asked, '9601', '7', 'Dark mode'),
      on(asked, '9602', '8', 'More platforms'),
      on(other, '9603', '7', 'Looks tasty'),
    ]
    await c.ok('inbox.sync')
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Asker')
    await page.goto(`${s.base}?post=${asked.id}`)
    await page.getByRole('button', { name: 'See its 2 conversations' }).click()
    const said = page.locator('.th-snip')
    await see(page.getByText('Replies to “What next?”'))
    expect((await said.allTextContents()).toSorted()).toEqual(['Dark mode', 'More platforms'])
    await shot(page, 'inbox-about')
    // All of them again, and back to those of the post one is about.
    await page.getByRole('button', { name: 'Show all' }).click()
    await page.locator('.th', { hasText: 'Looks tasty' }).click()
    // Right away, also while the server is slow to answer.
    const answer = Promise.withResolvers<void>()
    await page.route('**/api/rpc/inbox/threads*', (r) => answer.promise.then(() => r.continue()))
    await page.getByRole('button', { name: 'All its replies' }).click()
    await see(page.getByText('Replies to “Lunch”'))
    expect(await said.allTextContents()).toEqual(['Looks tasty'])
    answer.resolve()
    expect(await page.getByRole('button', { name: 'All its replies' }).count()).toBe(0)
    // A post nobody answered says nothing of it.
    await page.goto(`${s.base}?post=${quiet.id}`)
    await see(page.getByRole('link', { name: 'Open on X' }))
    expect(await page.getByRole('button', { name: /^See its/ }).count()).toBe(0)
    // An AI assistant reads them the same way.
    const { token } = await c.ok('tokens.create', { name: 'Reader', scope: 'read' })
    const read = await mcpClient(s.base, token)('tools/call', {
      name: 'read_inbox',
      arguments: { post: asked.id },
    })
    expect(read.body.result.structuredContent.items.map((x: any) => x.snippet).toSorted()).toEqual([
      'Dark mode',
      'More platforms',
    ])
    await page.close()
  })

  test('"Send and done" answers one comment and opens the next', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Ask me', action: 'now' })
    const conv = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    up.state.xMentions = ['Which one?', 'How much?'].map((text, i) => ({
      id: String(6100 + i),
      text,
      author_id: String(710 + i),
      conversation_id: conv,
      created_at: new Date(Date.now() + i).toISOString(),
    }))
    await c.ok('inbox.sync')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Answering')
    await page.goto(s.base + 'inbox')
    const pane = page.locator('.ib-pane')
    await see(pane.locator('.bubble'), 'How much?')
    const both = pane.getByRole('button', { name: 'Send and done' })
    expect(await both.isDisabled()).toBe(true)
    await page.locator('#reply-in').fill('Ten euros')
    await shot(page, '07d-inbox-send-and-done')
    // Not sent: it stays open, with the words.
    up.fail['api.x.com/2/tweets'] = { status: 403, body: {}, method: 'POST', times: 1 }
    await both.click()
    await see(page.locator('.toast'), 'X')
    await see(pane.locator('.bubble'), 'How much?')
    expect(await page.locator('#reply-in').inputValue()).toBe('Ten euros')
    await both.click()
    await see(pane.locator('.bubble'), 'Which one?')
    expect(await page.locator('#reply-in').inputValue()).toBe('')
    const { threads } = await c.ok('inbox.threads', { filter: 'done' })
    expect(threads.find((t: any) => t.snippet === 'Ten euros')).toMatchObject({ count: 2 })
    // One that is done already has nothing left to finish.
    await page.getByRole('button', { name: /^Done \d/ }).click()
    await page.locator('.th', { hasText: 'Ten euros' }).click()
    await see(pane.getByRole('button', { name: 'Reopen' }))
    expect(await both.count()).toBe(0)
    await page.setViewportSize({ width: 360, height: 780 })
    await page.goto(s.base + 'inbox')
    await page.locator('.th', { hasText: 'Which one?' }).click()
    await see(both)
    await shot(page, '07e-inbox-send-and-done-phone')
    await page.close()
  })

  test('many unread conversations can be marked as read at once, and one that came in meanwhile stays unread', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const p = await c.ok('posts.save', { channels: ['x'], text: 'A busy day', action: 'now' })
    const conv = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    const mention = (n: number) => ({
      id: String(5000 + n),
      text: `Busy comment ${n}`,
      author_id: String(700 + n),
      conversation_id: conv,
      created_at: new Date(Date.now() + n).toISOString(),
    })
    const unread = async () => (await c.ok('inbox.threads', { filter: 'unread' })).threads
    // Whatever the tests above left.
    const { newest } = await c.ok('inbox.threads', {})
    if (newest) await c.ok('inbox.markAllRead', { newest })
    up.state.xMentions = [4, 3, 2, 1].map(mention)
    await c.ok('inbox.sync')
    expect(await unread()).toHaveLength(4)

    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Busy')
    await page.goto(s.base + 'inbox')
    // The newest one opens by itself, which reads it.
    await see(page.locator('.ib-pane .bubble'), 'Busy comment 4')
    const all = page.getByRole('button', { name: 'Mark all as read' })
    expect(await all.count()).toBe(0)
    await page.getByRole('button', { name: /^Unread/ }).click()
    await see(all)
    await shot(page, '08f-inbox-unread')
    // Another comes in just after the click.
    let left: any[] = []
    await page.route('**/api/rpc/inbox/markAllRead', async (r) => {
      up.state.xMentions = [mention(5)]
      await c.ok('inbox.sync')
      const response = await r.fetch()
      // Before the page hears of it, as it opens the newest one, which reads it.
      left = await unread()
      await r.fulfill({ response })
    })
    await all.click()
    await see(page.locator('.toast'), 'All marked as read')
    expect(left.map((t) => t.snippet)).toEqual(['Busy comment 5'])
    await page.reload()
    await see(page.locator('.th').first(), 'Busy comment 5')
    expect((await c.ok<any[]>('audit.list', {}))[0].summary).toBe(
      'Marked every conversation as read',
    )
    await page.close()
  })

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
  })

  test('the Inbox shows no counts until it has loaded, rather than 0', async () => {
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
    const page = track(await browser.newPage())
    await login(page, 'full', 'Slow line')
    const list = Promise.withResolvers<void>()
    await page.route('**/api/rpc/inbox/threads', async (r) => {
      await list.promise
      await r.continue()
    })
    await page.goto(s.base + 'inbox')
    await see(page.locator('.ib-filters'), 'Unread')
    const counts = () => page.locator('.ib-filters .fcount').allInnerTexts()
    expect((await counts()).join('')).toBe('')
    list.resolve()
    await until(async () => (await counts()).every((n) => /^\d+$/.test(n)))
    await page.close()
  })

  test('after Show older with the keyboard, focus goes to the first conversation it adds, unless a reply is being written', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const x = (await c.ok('state')).channels.find((ch: any) => ch.platform === 'x').id
    const db = serverDb(s)
    const add = db.prepare(
      "insert into inbox (id, channel_id, remote_id, thread_key, author_name, text, created_at, read) values (?1, ?2, ?1, ?1, 'Old Friend', ?1, ?3, 1)",
    )
    for (let i = 100; i < 305; i++) add.run(`older${i}`, x, Date.UTC(2026, 0, 1) - i * 60_000)
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    try {
      await login(page, 'full', 'Desk')
      await page.goto(s.base + 'inbox')
      await page.locator('.ib-list').getByRole('searchbox').fill('older')
      const rows = page.locator('.th')
      // The search is in once other tests' conversations are gone.
      await until(async () => (await rows.first().innerText()).includes('older100'))
      expect(await rows.count()).toBe(100)
      const more = page.getByRole('button', { name: 'Show older' })
      await more.press('Enter')
      await see(page.locator('.th:focus'), 'older200')
      expect(await rows.count()).toBe(200)
      // Gone on to write a reply while the last ones load: the keyboard stays there.
      const held = Promise.withResolvers<void>()
      await page.route('**/api/rpc/inbox/threads', async (route) => {
        await held.promise
        await route.continue()
      })
      await more.press('Enter')
      await page.locator('#reply-in').focus()
      held.resolve()
      await gone(more)
      expect(await rows.count()).toBe(205)
      expect(await page.evaluate(() => document.activeElement?.id)).toBe('reply-in')
    } finally {
      await page.close()
      db.run("delete from inbox where id like 'older%'")
    }
  })

  test('a reply an AI agent wrote waits in the Inbox, for you to look over and send', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const p = await c.ok('posts.save', { channels: ['x'], text: 'New menu', action: 'now' })
    const conv = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    const mention = (id: string, text: string) => ({
      id,
      text,
      author_id: '7',
      conversation_id: conv,
      created_at: new Date().toISOString(),
    })
    up.state.xMentions = [
      mention('6001', 'Is there a vegan dish?'),
      { ...mention('6000', 'Do you deliver?'), conversation_id: '6000' },
    ]
    await c.ok('inbox.sync')
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const call = async (name: string, args: object) =>
      (await agent('tools/call', { name, arguments: args })).body.result
    const read = async () => (await call('read_inbox', { q: 'vegan' })).structuredContent.items[0]
    const t = await read()
    const draft = (text: string, last_read = t.latest) =>
      call('draft_reply', { thread_key: t.key, last_read, text })
    // One the channel would not take is refused while the agent can still change it.
    expect((await draft('a'.repeat(300))).content[0].text).toContain('The reply is')
    const d = (await draft('Yes, three of them!')).structuredContent
    expect(d.suggestion).toEqual({ text: 'Yes, three of them!', by: 'Claude' })
    expect(d.review_url).toBe(`${s.base}inbox`)
    // Nothing went out.
    expect((await read()).messages).toHaveLength(1)

    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await page.clock.install()
    await login(page, 'write', 'Desk')
    await page.goto(s.base + 'inbox')
    await see(page.locator('.th', { hasText: 'vegan dish' }), 'Claude wrote a reply')
    // Only there.
    expect(await page.locator('.th', { hasText: 'Claude wrote a reply' }).count()).toBe(1)
    await page.locator('.th', { hasText: 'vegan dish' }).click()
    await see(page.locator('.sug'), 'Yes, three of them!')
    await shot(page, '08g-inbox-drafted-reply')
    // Written anew while it is open here.
    await draft('Yes, four of them!')
    await nextLook(page.locator('.sug'), 'Yes, four of them!')
    await draft('Yes, three of them!')
    await nextLook(page.locator('.sug'), 'Yes, three of them!')
    await page.getByRole('button', { name: 'Change it' }).click()
    const box = page.getByRole('textbox', { name: 'Reply' })
    expect(await box.inputValue()).toBe('Yes, three of them!')
    await box.fill('Yes, three of them! See you soon.')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await see(page.locator('.ib-pane .bubble'), 'See you soon.')
    await gone(page.locator('.sug'))
    expect((await c.ok<any[]>('audit.list', { action: 'inbox.*' })).map((e) => e.summary)).toEqual(
      expect.arrayContaining([
        'Drafted a reply to Xavier on X: “Yes, three of them!”',
        'Replied to Xavier on X: “Yes, three of them! See you soon.”',
      ]),
    )
    // Answered: there is nothing left to write to, until they write again.
    expect((await draft('Again', (await read()).latest)).content[0].text).toBe(
      'This conversation is answered already.',
    )
    up.state.xMentions = [mention('6002', 'Which vegan one is best?'), ...up.state.xMentions]
    await c.ok('inbox.sync')
    expect((await draft('Late')).content[0].text).toContain('A new message came in')
    // One that needs no change is sent as it is.
    await draft('The lentil pie.', (await read()).latest)
    await nextLook(page.locator('.sug'), 'The lentil pie.')
    await page.getByRole('button', { name: 'Send this reply' }).click()
    await see(page.locator('.ib-pane .bubble'), 'The lentil pie.')
    await gone(page.locator('.sug'))
    // The keyboard stays in the conversation, not at the top of the page.
    expect(await page.evaluate(() => document.activeElement?.className)).toBe('ib-pane')
    await c.ok('inbox.setDone', { key: t.key, done: true })
    await page.close()
    await c.ok('posts.remove', { id: p.id })
  })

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
    await nextLook(page.locator('.ib-pane'), 'Second question')
    await gone(page.locator('.th .udot'))
    // A third comes in while Done is on its way: that one keeps it open, and it shows.
    const third = async (r: Route) => {
      up.state.xMentions = [mention('972', 'Third question'), ...up.state.xMentions]
      await c.ok('inbox.sync')
      await r.continue()
    }
    await page.route('**/api/rpc/inbox/setDone', third, { times: 1 })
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
    await nextLook(page.locator('.ib-pane'), 'Late one')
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
    // What other channels brought is said too.
    const at = new Date().toISOString()
    up.state.bskyNotifications = [
      {
        uri: 'at://did:plc:ann/app.bsky.feed.post/n9',
        cid: 'nc9',
        reason: 'reply',
        indexedAt: at,
        author: { did: 'did:plc:ann', handle: 'ann.bsky.social', displayName: 'Ann' },
        record: { text: 'From Bluesky', createdAt: at },
      },
    ]
    await page.getByRole('button', { name: 'Check for replies' }).click()
    await see(page.locator('.toast'), '1 new reply. X could not be checked.')
    up.state.bskyNotifications = []
    await see(page.locator('.ib-list .qpaused'), 'Replies on X could not be checked:')
    await page.getByRole('button', { name: 'Check for replies' }).click()
    await gone(page.locator('.ib-list .qpaused'))
    // Reply checks on X turned off: checking now says X was left out.
    await c.ok('channels.setInboxEvery', { id: 'x', minutes: 0 })
    await page.getByRole('button', { name: 'Check for replies' }).click()
    await see(page.locator('.toast'), /\. X was not checked: its reply checks are off\.$/)
    await c.ok('channels.setInboxEvery', { id: 'x', minutes: 30 })
    await page.close()
  })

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
    const seen = async () =>
      (await c.ok('inbox.threads', {})).threads.find((t: any) => t.snippet === 'Seen on my phone')
    const unread = async () => (await seen()).unread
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
    const opened = async () => {
      await see(page.locator('.ib-head'), 'Xavier')
      await until(async () => {
        const b = (await page.locator('.ib-head').boundingBox())!
        return b.y > 0 && b.y < page.viewportSize()!.height / 2
      })
    }
    await row.click()
    await opened()
    expect(await unread()).toBe(false)
    // The notification of a new reply opens that conversation, once: a reload shows the list.
    // The list above it is long, and comes in a moment after it.
    const add = serverDb(s).prepare(
      "insert into inbox (id, channel_id, remote_id, thread_key, author_name, text, created_at, read) values (?1, 'x', ?1, ?1, 'Ann', 'Hi', ?2, 1)",
    )
    for (let i = 0; i < 6; i++) add.run(`more${i}`, Date.now() - i * 60_000)
    await page.route('**/api/rpc/inbox/threads*', async (r) => {
      await Bun.sleep(700)
      await r.continue().catch(() => {})
    })
    await page.goto(`${s.base}inbox?c=${encodeURIComponent((await seen()).key)}`)
    await see(row)
    await opened()
    expect(page.url()).toBe(`${s.base}inbox`)
    await page.reload()
    await see(row)
    expect(await page.locator('.ib-pane').count()).toBe(0)
    serverDb(s).run("delete from inbox where id like 'more%'")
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
  })

  test('a file uploaded while the Media page is still loading shows once it is up', async () => {
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
    const page = track(await browser.newPage())
    await login(page, 'full', 'Desk')
    // The list is read before the upload, and its answer comes in after it.
    const uploaded = page.waitForResponse((r) => r.url().includes('/api/media?name='))
    const read = Promise.withResolvers<void>()
    await page.route(
      '**/api/rpc/media/list*',
      async (r) => {
        const before = await r.fetch()
        read.resolve()
        await uploaded
        await Bun.sleep(500)
        await r.fulfill({ response: before }).catch(() => {})
      },
      { times: 1 },
    )
    await page.getByRole('button', { name: 'Media' }).click()
    await read.promise
    await page
      .locator('.med input[type=file]')
      .setInputFiles({ name: 'early.png', mimeType: 'image/png', buffer: PNG })
    await see(page.locator('.med-name'), 'early.png')
    await page.close()
  })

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
      await page.getByRole('button', { name: 'Send', exact: true }).click()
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
  })

  test('Check for replies says it is checking until every channel answered, and a second click does not check twice', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Desk')
    await page.goto(s.base + 'inbox')
    let checks = 0
    let answer = () => {}
    const held = new Promise<void>((r) => (answer = r))
    await page.route('**/api/rpc/inbox/sync', async (r) => {
      checks++
      await held
      await r.continue()
    })
    await page.getByRole('button', { name: 'Check for replies' }).click()
    const busy = page.getByRole('button', { name: 'Checking…' })
    await see(busy)
    await busy.click({ force: true })
    answer()
    await see(page.getByRole('button', { name: 'Check for replies' }))
    expect(checks).toBe(1)
    await page.close()
  })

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
  })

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
      await page.getByRole('button', { name: /^Inbox/ }).click()
      await page.locator('.th', { hasText: 'Dee' }).click()
      // 498 letters fit Mastodon's 500, but "@dee@other.example " goes first (counted as "@dee ").
      await page.locator('#reply-in').fill('a'.repeat(498))
      await see(page.locator('.reply-left'), /^3 over$/)
      expect(await page.getByRole('button', { name: 'Send', exact: true }).isDisabled()).toBe(true)
      // Naming them yourself counts once.
      await page.locator('#reply-in').fill(`@dee@other.example ${'a'.repeat(490)}`)
      await see(page.locator('.reply-left'), /^5 left$/)
    } finally {
      up.state.mastoNotifications = []
      await page.close()
      await fresh.stop()
    }
  })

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
      // A laptop, and a tablet, where the inbox's filters go above and a file's details below.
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
  })

  test('with a very long account name, the conversation stays beside the list', async () => {
    const fresh = await startServer({ upstream: up.url })
    try {
      const api = await signIn(fresh, 'full', 'API')
      await connectAll(api)
      await api.ok('settings.finishSetup')
      const name = 'The Very Small Garden, Tea and Honey Company of Upper Lusatia and Beyond'
      serverDb(fresh).query('UPDATE channels SET account_name = ?').run(name)
      up.state.xMentions = [
        {
          id: '7900',
          text: '@me do you ship?',
          author_id: '7',
          conversation_id: '7900',
          created_at: new Date().toISOString(),
        },
      ]
      await api.ok('inbox.sync')
      for (const width of [1280, 768]) {
        const page = track(await browser.newPage({ viewport: { width, height: 800 } }))
        await page.goto(fresh.base)
        await page.locator('#code-in').fill(await fresh.code('full', 'Laptop'))
        await page.getByRole('button', { name: 'Unlock workspace' }).click()
        await page.getByRole('button', { name: /^Inbox/ }).click()
        await page.locator('.th', { hasText: 'do you ship' }).click()
        const box = async (s: string) => (await page.locator(s).boundingBox())!
        await until(async () => {
          const [list, pane] = [await box('.ib-list'), await box('.ib-pane')]
          return pane.y === list.y && pane.x >= list.x + list.width - 1
        })
        await page.close()
      }
    } finally {
      up.state.xMentions = []
      await fresh.stop()
    }
  })

  test('a file uploaded on the Media page gets alt text, and can be deleted; an iPhone photo goes as a JPEG', async () => {
    const api = await signIn(s, 'full', 'API')
    await api.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Laptop')
    await page.getByRole('button', { name: 'Media' }).click()
    // The picker offers only the types Wingpost takes, so an iPhone sends HEIC photos as JPEG.
    expect(await page.locator('.med input[type=file]').getAttribute('accept')).toBe(
      'image/jpeg,image/png,image/gif,image/webp,image/avif,video/mp4,video/quicktime,video/webm',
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
    await side.getByRole('button', { name: 'Click again to delete' }).click({ delay: 500 })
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
    // So does an AVIF, as many web pages use; its see-through half turns white, not black.
    await file.setInputFiles({ name: 'logo.avif', mimeType: 'image/avif', buffer: AVIF })
    await see(page.locator('.toast'), 'Uploaded logo.jpg')
    const logo = (await api.ok('media.list')).items.find((m: any) => m.name === 'logo.jpg')
    const corner = await page.evaluate(async (path) => {
      const img = await createImageBitmap(await (await fetch(path)).blob())
      const draw = new OffscreenCanvas(img.width, img.height).getContext('2d')!
      draw.drawImage(img, 0, 0)
      return [img.width, img.height, Math.min(...draw.getImageData(1, 1, 1, 1).data)]
    }, logo.path)
    expect(corner.slice(0, 2)).toEqual([16, 12])
    expect(corner[2]).toBeGreaterThan(240)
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
    // One the browser can play gets a picture in the library; this one keeps the icon.
    const tileOf = (name: string) => page.locator('.mtile', { hasText: name })
    await see(tileOf('walk.mp4').locator('svg'))
    expect(await tileOf('walk.mp4').locator('img').count()).toBe(0)
    const film = await page.evaluate(async () => {
      const c = document.createElement('canvas')
      c.width = 320
      c.height = 180
      const g = c.getContext('2d')!
      const rec = new MediaRecorder(c.captureStream(20), { mimeType: 'video/webm' })
      const parts: Blob[] = []
      rec.ondataavailable = (e) => parts.push(e.data)
      const over = new Promise((ok) => (rec.onstop = ok))
      rec.start()
      for (let i = 0; i < 30; i++) {
        g.fillStyle = i < 5 ? '#000' : '#0a0'
        g.fillRect(0, 0, 320, 180)
        await new Promise((ok) => setTimeout(ok, 50))
      }
      rec.stop()
      await over
      return [...new Uint8Array(await new Blob(parts).arrayBuffer())]
    })
    await file.setInputFiles({
      name: 'green.webm',
      mimeType: 'video/webm',
      buffer: Buffer.from(film),
    })
    await see(side.locator('.med-name'), 'green.webm')
    const pic = tileOf('green.webm').locator('img')
    await see(pic)
    // Not its black start.
    const [r, green] = await pic.evaluate(async (img: HTMLImageElement) => {
      await img.decode()
      const c = document.createElement('canvas')
      const g = c.getContext('2d')!
      g.drawImage(img, 0, 0)
      return g.getImageData(20, 20, 1, 1).data
    })
    expect(r).toBeLessThan(60)
    expect(green).toBeGreaterThan(120)
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT })
    await page.close()
  })

  test('the cover of a video is picked in Media or in the Instagram preview, and the reel goes out with it', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectInstagram(c)
    await connectAll(c)
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Studio')
    await page.goto(s.base + 'media')
    await page
      .locator('input[type=file]')
      .setInputFiles({ name: 'oven.mp4', mimeType: 'video/mp4', buffer: FILM })
    const side = page.locator('.med-side')
    await see(side.locator('.med-name'), 'oven.mp4')
    const pic = page.locator('.mtile', { hasText: 'oven.mp4' }).locator('img')
    await see(pic)
    const greenOf = () =>
      pic.evaluate(async (img: HTMLImageElement) => {
        await img.decode()
        const g = document.createElement('canvas').getContext('2d')!
        g.drawImage(img, 0, 0)
        const [r, green] = g.getImageData(5, 5, 1, 1).data
        return green > r
      })
    // One second in at first.
    expect(await greenOf()).toBe(false)
    const cover = side.getByRole('slider', { name: 'Cover' })
    expect(await cover.inputValue()).toBe('1')
    await cover.fill('3')
    await see(page.locator('.toast'), 'Cover saved')
    await until(greenOf)
    await shot(page, '09c-cover')
    const film = (await c.ok('media.list')).items.find((m: any) => m.name === 'oven.mp4')
    expect(film.cover).toBe(3)
    const [log] = await c.ok<any[]>('audit.list', { action: 'media.cover' })
    expect(log.summary).toBe('Changed the cover of oven.mp4')
    // In the composer, under Instagram's preview.
    const p = await c.ok('posts.save', {
      channels: ['instagram', 'facebook', 'bluesky'],
      text: 'Fresh',
      media: [{ id: film.id }],
      action: 'draft',
    })
    await page.goto(`${s.base}?post=${p.id}`)
    const dialog = page.getByRole('dialog')
    const inPost = dialog.getByRole('slider', { name: 'Cover' })
    const preview = (on: string) => dialog.getByRole('button', { name: `Preview on ${on}` }).click()
    await preview('Instagram')
    expect(await inPost.inputValue()).toBe('3')
    await inPost.fill('2.5')
    await until(async () => (await c.ok('posts.get', { id: p.id })).media[0].cover === 2.5)
    await shot(page, '09d-cover-in-post')
    // Also under Facebook's preview, but not under Bluesky's, which picks its own.
    await preview('Bluesky')
    await until(async () => (await inPost.count()) === 0)
    await preview('Facebook')
    await see(inPost)
    // It is the file's, not a change to the post still to save.
    await page.keyboard.press('Escape')
    await page.goto(`${s.base}?post=${p.id}`)
    await preview('Instagram')
    await see(inPost)
    expect(await page.locator('.toast', { hasText: 'Restored' }).count()).toBe(0)
    await page.close()
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    try {
      await c.ok('posts.save', { ...p, media: [{ id: film.id }], action: 'now' })
      await waitForPost(c, p.id, 'published')
      const sent = up.state.igContainers[up.state.igPosts[0].container]
      expect(sent).toMatchObject({ media_type: 'REELS', thumb_offset: '2500' })
    } finally {
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
    // A moment that is not in it.
    const late = await sendStill(c, film.id, photo(90, 160), 9)
    expect(await late.json()).toEqual({ error: 'Pick a moment in the video.' })
  })

  test('a photo of your own can be the cover of a video, and the reel goes out with it', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectInstagram(c)
    const film = await upload(c, FILM, 'dough.mp4')
    const p = await c.ok('posts.save', {
      channels: ['instagram'],
      text: 'Risen',
      media: [{ id: film.id }],
      action: 'draft',
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Studio')
    await page.goto(`${s.base}?post=${p.id}`)
    const cover = page.getByRole('dialog').locator('.cover')
    // An agent's video has no picture yet.
    const tile = page.getByRole('dialog').locator('img.thumb')
    await see(cover)
    expect(await tile.count()).toBe(0)
    const pick = async (name: string, buffer: Uint8Array) => {
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        cover.getByRole('button', { name: 'photo' }).click(),
      ])
      await chooser.setFiles({ name, mimeType: 'image/png', buffer: Buffer.from(buffer) })
    }
    await pick('torn.png', new Uint8Array(20))
    await see(page.locator('.toast'), 'This photo cannot be read. Pick a JPEG or PNG.')
    await pick('poster.png', photo(1440, 2560))
    await see(cover.getByRole('button', { name: 'Use another photo' }))
    await shot(page, '09e-own-cover')
    await see(tile)
    // The preview shows it, not the video.
    const poster = page.getByRole('dialog').locator('.pv video')
    await until(async () => (await poster.getAttribute('poster'))!.includes('&v='))
    const small = await page.evaluate(
      async (src) => {
        const img = await createImageBitmap(await (await fetch(src)).blob())
        return [img.width, img.height]
      },
      (await poster.getAttribute('poster'))!,
    )
    expect(small).toEqual([1080, 1920])
    await page.close()
    expect((await c.ok('posts.get', { id: p.id })).media[0]).toMatchObject({ cover: null })

    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    const sent = async () => {
      const made = await c.ok('posts.save', {
        channels: ['instagram'],
        text: 'Risen',
        media: [{ id: film.id }],
        action: 'now',
      })
      await waitForPost(c, made.id, 'published')
      return up.state.igContainers[up.state.igPosts[0].container]
    }
    try {
      const { cover_url, thumb_offset } = await sent()
      expect(thumb_offset).toBeUndefined()
      // Instagram fetches it with no sign-in.
      const got = await fetch(cover_url.replace('https://post.example.com/', s.base))
      expect(got.headers.get('content-type')).toBe('image/jpeg')
      expect(await new Bun.Image(await got.bytes()).metadata()).toMatchObject({
        format: 'jpeg',
        width: 1080,
        height: 1920,
      })
      // A moment of the video again.
      expect((await sendStill(c, film.id, photo(90, 160), 2)).status).toBe(200)
      const again = await sent()
      expect([again.cover_url, again.thumb_offset]).toEqual([undefined, '2000'])
    } finally {
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
  })

  test('through Zernio a reel goes out with the cover picked for it too', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    up.state.zAccounts.push({ ...up.state.zAccounts[0], id: 'zig', platform: 'instagram' })
    await connectZernio(c, 'zernio-instagram')
    const film = await upload(c, FILM, 'crust.mp4')
    const sent = async () => {
      const p = await c.ok('posts.save', {
        channels: ['zernio-instagram'],
        text: 'Crisp',
        media: [{ id: film.id }],
        action: 'now',
      })
      await waitForPost(c, p.id, 'published')
      return up.state.zPosts.at(-1).platforms[0].platformOptions
    }
    await sendStill(c, film.id, photo(90, 160), 2)
    expect(await sent()).toEqual({ thumbOffset: 2000 })
    const own = await sendStill(c, film.id, photo(720, 1280, false, true), null)
    expect(own.status).toBe(200)
    expect(await sent()).toEqual({ thumbnailUrl: expect.stringContaining('zernio') })
    expect(up.state.zUploads.at(-1)).toMatchObject({ name: 'cover.jpg', type: 'image/jpeg' })
    await c.ok('channels.remove', { id: 'zernio-instagram' })
  })

  test('a conversation is found by what was said or who said it, and the filters say where it is', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Findable', action: 'now' })
    const { remoteId } = (await waitForPost(c, p.id, 'published')).targets[0]
    up.state.xMentions = ['Quán mở cửa lúc mấy giờ?', 'Is parking free?'].map((text, i) => ({
      id: `find${i}`,
      text,
      author_id: `7${i}`,
      conversation_id: remoteId,
      created_at: new Date(Date.now() - i * 1000).toISOString(),
    }))
    await c.ok('inbox.sync')
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await page.clock.install()
    await login(page, 'write', 'Finder')
    await page.goto(s.base + 'inbox')
    const rows = page.locator('.th')
    const box = page.getByRole('searchbox', { name: 'Find conversations' })
    await box.fill('mo cua')
    await see(page.getByRole('button', { name: 'Open 1', exact: true }))
    await see(rows, 'Quán mở cửa')
    expect(await rows.count()).toBe(1)
    // Left out of the list by other words, the open conversation still gets what comes in.
    await rows.click()
    await see(page.locator('.msg'), 'Quán mở cửa')
    await box.fill('parking')
    await see(rows, 'Is parking free?')
    up.state.xMentions.unshift({
      ...up.state.xMentions[0],
      id: 'find2',
      text: 'Hello again',
      created_at: new Date().toISOString(),
    })
    await c.ok('inbox.sync')
    await nextLook(page.locator('.msg'), 'Hello again')
    await box.fill('mo cua')
    await see(rows, 'Hello again')
    // Marked done, it is under Done: the counts say so.
    await rows.click()
    await see(page.locator('.msg'), 'Quán mở cửa')
    await page.locator('.ib-head').getByRole('button', { name: 'Done' }).click()
    await see(page.locator('.empty'), 'No conversation here has these words.')
    await page.getByRole('button', { name: 'Done 1', exact: true }).click()
    await see(rows, 'Hello again')
    await shot(page, '07b-inbox-find')
    await page.setViewportSize({ width: 390, height: 844 })
    await shot(page, '07c-phone-inbox-find')
    await page.close()
  })

  test('no errors in the browser console', () => {
    expect(errors).toEqual([])
  })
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
    await nextLook(page.locator('.ib-pane .bubble'), 'Where can I buy it?')
    await page.close()
  })

  test('a conversation opened while the list is still loading does not go back to unread', async () => {
    const { up2, api, open, base } = await fresh(['x'])
    up2.state.xMentions = [
      xMention('701', '931', 'The newest one'),
      xMention('702', '932', 'An older one', new Date(Date.now() - 60_000)),
    ]
    await api.ok('inbox.sync')
    const page = await open()
    await page.goto(base + 'inbox')
    const older = page.locator('.th', { hasText: 'An older one' })
    const tag = older.locator('.udot')
    await see(tag)
    // Picking a channel loads its list. It is read before the conversation opens, and comes after.
    const [read, opened, answered] = [0, 0, 0].map(() => Promise.withResolvers<void>())
    await page.route(
      '**/api/rpc/inbox/threads*',
      async (r) => {
        const before = await r.fetch()
        read.resolve()
        await opened.promise
        await r.fulfill({ response: before }).catch(() => {})
        answered.resolve()
      },
      { times: 1 },
    )
    await page.getByRole('button', { name: /Me on X/ }).click()
    await read.promise
    await older.click()
    await see(page.locator('.ib-pane .bubble'), 'An older one')
    await page.waitForTimeout(500)
    opened.resolve()
    await answered.promise
    await page.waitForTimeout(300)
    await gone(tag)
    await page.close()
  })

  test('a conversation whose channel was removed on another device closes', async () => {
    const { up2, api, remote, open, base } = await fresh(['x'])
    up2.state.xMentions = [xMention(remote('x'), '920', 'Old account question')]
    await api.ok('inbox.sync')
    const page = await open()
    await page.goto(base + 'inbox')
    await see(page.locator('.ib-pane .bubble'), 'Old account question')
    await api.ok('channels.remove', { id: 'x' })
    await nextLook(page.locator('.ib-list .empty'), 'All caught up.')
    await gone(page.locator('.ib-pane .bubble'))
    expect(await page.locator('#reply-in').count()).toBe(0)
    await page.close()
  })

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
  })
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
  })

  test('a time of week with one engagement is read out as "1 engagement"', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await login(page, s, 'full', 'Reader')
    await page.goto(new URL('analytics', s.base).toString())
    await page.locator('.hm').first().waitFor({ timeout: T })
    const busy = (await page.locator('.hmap .hm .sr').allInnerTexts()).filter(
      (t) => !t.endsWith(': no posts'),
    )
    expect(busy).toHaveLength(1)
    expect(busy[0]).toMatch(/^\w{3} \d+–\d+h: typically 1 engagement \(1 post\)$/)
    expect(await page.locator('.hmap .hm[title*=": typically 1 engagement ("]').count()).toBe(1)
    await page.close()
  })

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
  })

  test('Analytics says which hours your posts do best at, not when most went out, and leads to your posting times', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    const c2 = await signIn(s2, 'full', 'API')
    await c2.ok('settings.finishSetup')
    await connectAll(c2)
    const db = serverDb(s2)
    // Ten posts at 10 AM with 4 likes each, three at 7 PM with 9.
    const put = (id: string, day: number, hour: number, likes: number) => {
      const at = new Date()
      at.setUTCDate(at.getUTCDate() - day)
      at.setUTCHours(hour, 0, 0, 0)
      const t = +at
      db.run(
        "INSERT INTO posts (id, status, text, thread, attempts, published_at, created_at, updated_at) VALUES (?, 'published', ?, '[]', 0, ?, ?, ?)",
        [id, id, t, t, t],
      )
      db.run(
        "INSERT INTO post_targets (post_id, channel_id, status, published_at, remote_id) VALUES (?, 'bluesky', 'published', ?, ?)",
        [id, t, id],
      )
      db.run(
        "INSERT INTO metrics (post_id, channel_id, likes, fetched_at) VALUES (?, 'bluesky', ?, ?)",
        [id, likes, Date.now()],
      )
    }
    for (let i = 1; i <= 10; i++) put(`morning${i}`, i, 10, 4)
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await login(page, s2, 'full', 'Desk')
    await page.goto(new URL('analytics', s2.base).toString())
    const best = page.locator('.an-sec', { hasText: 'When your posts do best' })
    // All at one time of day: nothing to compare it with.
    await see(best, 'Not enough posts yet')
    for (let i = 1; i <= 3; i++) put(`evening${i}`, i, 19, 9)
    await page.reload()
    await see(best, 'Best: 18–21h')
    await see(best.locator('.hm'), '18–21h: typically 9 engagements (1 post)')
    await best.scrollIntoViewIfNeeded()
    await shot(page, '09e-best-hours')
    // An old post that did well is found again in the year.
    put('classic', 200, 10, 99)
    const top = page.locator('.tops .trow').nth(1)
    expect(await top.innerText()).toContain('evening')
    await page.getByRole('button', { name: '1 year' }).click()
    await see(top, 'classic')
    // One hit in the morning does not make mornings the best.
    await see(best, 'Best: 18–21h')
    const weeks = page.locator('.bar')
    expect(await weeks.count()).toBe(52)
    const labels = await weeks.evaluateAll((all) => all.map((b) => b.ariaLabel!))
    expect(labels.filter((l) => !l.endsWith(': 0 engagements'))).toHaveLength(3)
    expect(labels.filter((l) => /^Week from \w+ \d+: 99 engagements$/.test(l))).toHaveLength(1)
    await shot(page, '09f-year')
    await best.getByRole('button', { name: 'Posting times' }).click()
    await see(page.getByRole('region', { name: 'Posting times' }), 'Default time')
    await page.close()
    await s2.stop()
    void up2.stop()
  })

  test('on a phone, a finger sliding along the chart reads each day, and no label leaves the screen', async () => {
    const ctx = await browser.newContext({ ...devices['iPhone 13'], locale: 'en-US' })
    const page = await ctx.newPage()
    await login(page, s, 'full', 'Finger')
    await page.goto(new URL('analytics', s.base).toString())
    const bars = page.locator('.bars')
    await bars.waitFor({ timeout: T })
    await bars.evaluate((el) => el.scrollIntoView({ block: 'center' }))
    const { x, y, width } = (await bars.boundingBox())!
    const cdp = await ctx.newCDPSession(page)
    const touch = (type: 'touchStart' | 'touchMove', at: number) =>
      cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: [{ x: x + at * (width - 1), y: y + 90 }],
      })
    const labels = await page.locator('.bar .tip').allTextContents()
    const read = page.locator('.tip:visible')
    await touch('touchStart', 0)
    expect(await read.allTextContents()).toEqual([labels[0]])
    for (let i = 1; i <= 10; i++) await touch('touchMove', i / 20)
    await until(async () => (await read.textContent()) === labels[14])
    for (let i = 11; i <= 20; i++) await touch('touchMove', i / 20)
    await until(async () => (await read.textContent()) === labels[29])
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
    ).toBeLessThanOrEqual(0)
    await ctx.close()
  })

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
  })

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
  })

  test('every post can be downloaded with its link and numbers, for a spreadsheet', async () => {
    const c = await signIn(s, 'full', 'API')
    const text = '=1+1 is\n"two", với dấu'
    const p = await c.ok('posts.save', { channels: ['x'], text, action: 'now' })
    const { publishedAt } = await waitForPost(c, p.id, 'published')
    const { url } = (await c.ok('analytics.report', { days: 7, all: true })).top.find(
      (t: any) => t.postId === p.id,
    )
    expect(url).toStartWith('https://x.com/')
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await login(page, s, 'read', 'Accountant')
    await page.goto(new URL('analytics', s.base).toString())
    await see(page.locator('.trow', { hasText: 'với dấu' }))
    const [file] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Download all as CSV' }).click(),
    ])
    expect(file.suggestedFilename()).toMatch(/^posts-\d{4}-\d\d-\d\d\.csv$/)
    const csv = await Bun.file(await file.path()).text()
    const [head, ...rows] = csv.split('\r\n')
    expect(head).toEndWith(
      'Date,Channel,Account,Post,Link,Impressions,Engagements,Likes,Reposts,Replies,Clicks',
    )
    expect(rows).toHaveLength(3)
    expect(rows.find((r) => r.includes('9960'))).toMatch(
      /,X,Me on X,Numbers,https:.*,9960,1,1,0,0,0$/,
    )
    // Text that starts with "=" is no formula to a spreadsheet.
    const at = new Date(publishedAt).toISOString().slice(0, 16).replace('T', ' ')
    expect(rows.find((r) => r.includes('two'))).toStartWith(
      `${at},X,Me on X,"'=1+1 is\n""two"", với dấu",${url},`,
    )
    await page.close()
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
    })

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
        await until(async () => (await focused(page)) === 'Upload')
      } finally {
        await page.close()
      }
    })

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
        // On a slow line the file can go well before the rest of the page is up to date.
        await page.route('**/api/rpc/state', () => {})
        await page.keyboard.press('Enter')
        await page.keyboard.press('Enter')
        await see(page.locator('.toast'), 'Deleted gone-soon.png')
        await side.waitFor({ state: 'hidden', timeout: T })
        expect(await focused(page)).not.toBe('BODY')
      } finally {
        await page.close()
      }
    })

    test('a file opened while another uploads or is being deleted stays open', async () => {
      const c = await signIn(s, 'full', 'API')
      await upload(c, PNG, 'reading.png', '')
      await upload(c, PNG, 'leaving.png', '')
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await login(page, 'Fast clicker')
        await page.goto(s.base + 'media')
        const tile = (name: string) => page.locator('.mtile', { hasText: name })
        const name = page.locator('.med-name')
        const slow = async (r: Route) => {
          await Bun.sleep(700)
          await r.continue()
        }
        await page.route('**/api/media?*', slow)
        await page.route('**/api/rpc/media/remove', slow)
        await see(tile('leaving.png'))
        await page
          .locator('.med-tool input[type=file]')
          .setInputFiles({ name: 'arriving.png', mimeType: 'image/png', buffer: PNG })
        await tile('leaving.png').click()
        await see(tile('arriving.png'))
        await see(name, 'leaving.png')
        const del = page.getByRole('complementary').getByRole('button', { name: 'Delete' })
        await del.click()
        await page
          .getByRole('complementary')
          .getByRole('button', { name: /again/i })
          .click({ delay: 500 })
        await tile('reading.png').click()
        await gone(tile('leaving.png'))
        await see(name, 'reading.png')
      } finally {
        await page.close()
      }
    })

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
    })

    test('a file too large for the proxy in front of Wingpost says what to change', async () => {
      const page = await browser.newPage()
      try {
        await login(page, 'Behind nginx')
        await page.goto(s.base + 'media')
        await page.route('**/api/media?*', (r) =>
          r.fulfill({ status: 413, contentType: 'text/html', body: '<h1>413</h1>' }),
        )
        await page
          .locator('.med-tool input[type=file]')
          .setInputFiles({ name: 'big.png', mimeType: 'image/png', buffer: PNG })
        await see(
          page.locator('.toast'),
          /The proxy in front of Wingpost refuses \d+ B at once. Raise its upload limit to 50\.0 MB/,
        )
      } finally {
        await page.close()
      }
    })

    test('a large video goes up in pieces, past a Cloudflare tunnel even when one is lost', async () => {
      const file = join(tmp('large'), 'holiday.mp4')
      await Bun.write(file, mp4(5, undefined, 120 * 1024 * 1024))
      const pieces: number[] = []
      const tunnel = proxyTo(s.base, (path, bytes) => {
        if (path !== '/api/media') return
        // Cloudflare takes 100 MB at once.
        if (bytes > 100_000_000) return new Response('Too large', { status: 413 })
        // One is lost on the way.
        if (pieces.push(bytes) === 2) return new Response('Bad gateway', { status: 502 })
      })
      const page = await browser.newPage()
      try {
        await login(page, 'Tunnel')
        await page.goto(tunnel.base + 'media')
        await page.locator('.med-tool input[type=file]').setInputFiles(file)
        await see(page.locator('.mtile', { hasText: 'holiday.mp4' }))
        expect(pieces).toEqual([50_000_000, 50_000_000, 50_000_000, 25_829_120, 0])
        const c = await signIn(s, 'full', 'API')
        const got = (await c.ok('media.list')).items.find((m: any) => m.name === 'holiday.mp4')
        const hash = (b: ArrayBuffer) => Bun.SHA256.hash(b, 'hex')
        expect(hash(await (await c.fetch(got.path)).arrayBuffer())).toBe(
          hash(await Bun.file(file).arrayBuffer()),
        )
      } finally {
        await page.close()
        void tunnel.stop()
        rmSync(file)
      }
    })

    test('Cancel stops a large upload at once, also while it waits to try again', async () => {
      const file = join(tmp('large'), 'cancelled.mp4')
      await Bun.write(file, mp4(5, undefined, 60_000_000))
      const page = await browser.newPage()
      try {
        await login(page, 'Tunnel down')
        await page.goto(s.base + 'media')
        let tries = 0
        await page.route('**/api/media?*', (r) => {
          tries++
          return r.fulfill({ status: 530, contentType: 'text/html', body: '<h1>530</h1>' })
        })
        await page.locator('.med-tool input[type=file]').setInputFiles(file)
        // The third try comes 4 seconds after the second.
        await until(async () => tries === 2)
        await page.getByRole('button', { name: 'Cancel' }).click()
        await page.getByRole('button', { name: 'Upload', exact: true }).waitFor({ timeout: 2500 })
      } finally {
        await page.close()
        rmSync(file)
      }
    })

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
    })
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
    })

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
    })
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
    })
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
    })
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
    })
  })

  describe('the Inbox with a mouse', () => {
    test('a conversation opened just after Done on another one stays open', async () => {
      const { up, s, api, mention, open } = await fresh()
      up.state.xMentions = [
        mention('881', '7', 'Newest question', 0),
        mention('882', '8', 'Middle question', 60_000),
        mention('883', '9', 'Oldest question', 120_000),
      ]
      await api.ok('inbox.sync')
      const page = await open()
      await page.route('**/api/rpc/inbox/setDone', async (r) => {
        await Bun.sleep(700)
        await r.continue()
      })
      await page.goto(s.base + 'inbox')
      await see(page.locator('.ib-pane .bubble'), 'Newest question')
      await page.locator('.ib-head').getByRole('button', { name: 'Done' }).click()
      await page.locator('.th', { hasText: 'Oldest question' }).click()
      await see(page.locator('.toast'), 'Marked as done')
      await gone(page.locator('.th', { hasText: 'Newest question' }))
      await page.waitForLoadState('networkidle')
      await see(page.locator('.ib-pane .bubble'), 'Oldest question')
      await page.close()
    })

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
    })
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
    })

    test('a screen reader hears a new message in the open conversation', async () => {
      const { up, s, api, mention, open } = await fresh()
      up.state.xMentions = [mention('871', '7', 'First message')]
      await api.ok('inbox.sync')
      const page = await open(true)
      await page.goto(s.base + 'inbox')
      await see(page.locator('.ib-pane .bubble'), 'First message')
      up.state.xMentions = [mention('872', '7', 'Second message'), ...up.state.xMentions]
      await api.ok('inbox.sync')
      await nextLook(page.locator('.ib-pane .bubble'), 'Second message')
      const live = await page
        .locator('.ib-pane .bubble', { hasText: 'Second message' })
        .evaluate((el) => !!el.closest('[aria-live], [role=log], [role=status], [role=alert]'))
      expect(live).toBe(true)
      await page.close()
    })
  })
})
