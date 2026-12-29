// A link that shows how one post will look, to someone who has no access.
import { describe, expect, test } from 'bun:test'

import { devices } from 'playwright'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  client,
  connectAll,
  connectTelegram,
  photo,
  signIn,
  upload,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
const ready = async () => {
  if (c) return c
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectTelegram(c)
  await c.ok('settings.finishSetup')
  return c
}
const anyone = () => client(s.base)
const keyOf = (link: string) => new URL(link).pathname.replace('/p/', '')
const tomorrow = () => new Date(Date.now() + 864e5)

describe('sharing the preview of a post', () => {
  test('someone without access sees the post as each channel shows it, and when it goes out', async () => {
    const c = await ready()
    const pic = await upload(c, photo(400, 300), 'shoes.jpg', 'Red shoes')
    const { id } = await c.ok('posts.save', {
      channels: ['x', 'bluesky', 'telegram'],
      text: 'New shoes https://example.com',
      overrides: { telegram: 'Shoes for this channel' },
      thread: ['And socks'],
      media: [{ id: pic.id }],
      action: 'schedule',
      scheduledAt: tomorrow(),
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Notebook')
    await page.goto(`${s.base}?post=${id}`)
    await page.getByRole('button', { name: 'Share this preview' }).click()
    const box = page.getByLabel('Link to the preview')
    await see(box)
    await box.scrollIntoViewIfNeeded()
    await shot(page, 'share-composer')
    // On a phone all of it can be scrolled clear of the composer's buttons.
    await page.setViewportSize({ width: 390, height: 844 })
    const note = page.getByText('Anyone with this link sees the post')
    await page.locator('.cm-dialog').evaluate((el) => el.scrollTo(0, 1e6))
    const [end, foot] = [await note.boundingBox(), await page.locator('.cm-foot').boundingBox()]
    expect(end!.y + end!.height).toBeLessThanOrEqual(foot!.y)
    await shot(page, 'share-composer-phone')
    await page.setViewportSize({ width: 1280, height: 900 })
    const link = await box.inputValue()

    const guest = track(
      await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage(),
    )
    await guest.goto(link)
    await see(guest.getByRole('heading', { name: 'A post to look over' }))
    await see(guest.getByText('It is planned for tomorrow'))
    const on = (name: string) => guest.getByRole('region', { name })
    await see(on('X').getByText('New shoes'))
    await see(on('X').getByText('And socks'))
    await see(on('Telegram').getByText('Shoes for this channel'))
    expect(await on('Telegram').getByText('New shoes').count()).toBe(0)
    const img = on('Bluesky').getByRole('img', { name: 'Red shoes' })
    await see(img)
    expect(
      await img.evaluate((x: HTMLImageElement) => x.decode().then(() => x.naturalWidth)),
    ).toBeGreaterThan(1)
    await shot(guest, 'share-page')
    await guest.setViewportSize({ width: 375, height: 800 })
    await shot(guest, 'share-page-phone')
    expect(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    )

    // Opened again, the composer shows the same link; stopped, it leads nowhere.
    await page.goto(`${s.base}?post=${id}`)
    await see(box)
    expect(await box.inputValue()).toBe(link)
    await page.getByRole('button', { name: 'Stop sharing' }).click()
    await gone(box)
    await guest.reload()
    await see(guest.getByText('This link does not work any more.'))
    // Shared again, it is another link.
    expect((await c.ok('posts.share', { id, on: true })).link).not.toBe(link)
    await see(guest.getByText('Nothing to see here'))
    await page.close()
    await guest.context().close()
    const said = (await c.ok<any[]>('audit.list', { action: 'post.*' })).map((x) => x.summary)
    const what = 'the preview of “New shoes https://example.com” on X, Bluesky, and Telegram'
    expect(said).toContain(`Shared ${what}`)
    expect(said).toContain(`Stopped sharing ${what}`)
    expect(errors).toEqual([])
  })

  test('the link tells nothing else, and no other post can be guessed from it', async () => {
    const c = await ready()
    const save = (text: string) => c.ok('posts.save', { channels: ['x'], text, action: 'draft' })
    const [mine, other] = [await save('To show'), await save('Not to show')]
    const pic = await upload(c, photo(40, 40), 'boring client, last try.jpg')
    await c.ok('posts.save', { ...mine, media: [{ id: pic.id }], action: 'draft' })
    const { link } = await c.ok('posts.share', { id: mine.id, on: true })
    const seen = await anyone().ok('posts.shared', { key: keyOf(link) })
    expect(seen).toMatchObject({ at: null, out: false, channels: [{ words: 'To show' }] })
    expect(Object.keys(seen).toSorted()).toEqual(['at', 'channels', 'draft', 'out', 'post', 'tz'])
    expect(JSON.stringify(seen)).not.toMatch(/lastError|postingTimes|createdBy|Error|boring/)
    // The words of a story are a note to find it by.
    const story = await c.ok('posts.save', {
      channels: ['facebook'],
      text: 'My own note',
      story: true,
      action: 'draft',
    })
    const its = await c.ok('posts.share', { id: story.id, on: true })
    expect(
      JSON.stringify(await anyone().ok('posts.shared', { key: keyOf(its.link) })),
    ).not.toContain('My own note')
    const sig = keyOf(link).split('.')[1]
    for (const key of [`${other.id}.${sig}`, mine.id, `${mine.id}.`, `${mine.id}.${sig}0`, 'x'])
      expect(await anyone().err('posts.shared', { key })).toContain('does not work any more')
    // Its other calls still need a sign-in, and sharing needs Write.
    expect(await anyone().err('posts.get', { id: mine.id })).toContain('Sign in first')
    const drafts = await signIn(s, 'draft', 'Helper')
    expect(await drafts.err('posts.share', { id: mine.id, on: true })).toContain('Write')
    // Deleted, it is gone for them too.
    await c.ok('posts.remove', { id: mine.id })
    expect(await anyone().err('posts.shared', { key: keyOf(link) })).toContain('any more')
  })

  test('on a phone, the link just made shows with its buttons and goes to any app; a draft says what day it is for', async () => {
    const c = await ready()
    const { id } = await c.ok('posts.save', {
      channels: ['x'],
      text: 'What do you think?',
      action: 'draft',
      scheduledAt: tomorrow(),
    })
    const page = track(await browser.newPage(devices['iPhone 13']))
    // As a phone's browser has it.
    await page.addInitScript(() =>
      Object.defineProperty(navigator, 'share', {
        value: async (x: any) => void ((window as any).sent = x),
      }),
    )
    await login(page, 'write', 'Shares on a phone')
    await page.goto(`${s.base}?post=${id}`)
    await page.getByRole('button', { name: 'Share this preview' }).tap()
    const note = page.getByText('Anyone with this link sees the post')
    await see(note)
    const [end, foot] = [await note.boundingBox(), await page.locator('.cm-foot').boundingBox()]
    expect(end!.y + end!.height).toBeLessThanOrEqual(foot!.y)
    const inHand = () => page.evaluate(() => document.activeElement?.textContent?.trim())
    expect(await inHand()).toBe('Copy')
    const link = await page.getByLabel('Link to the preview').inputValue()
    await page.getByRole('button', { name: 'Send' }).tap()
    expect(await page.evaluate(() => (window as any).sent)).toEqual({ url: link })
    const guest = track(await (await browser.newContext()).newPage())
    await guest.goto(link)
    await see(guest.getByText('It is a draft for tomorrow'))
    await guest.context().close()
    await page.getByRole('button', { name: 'Stop sharing' }).tap()
    await gone(note)
    expect(await inHand()).toBe('Share this preview')
    await page.close()
  })

  test('a shared post can still be changed and goes out as usual; its next repeat is not shared', async () => {
    const c = await ready()
    const p = await c.ok('posts.save', {
      channels: ['x'],
      text: 'Weekly',
      repeat: 'week',
      action: 'draft',
    })
    const { link } = await c.ok('posts.share', { id: p.id, on: true })
    await c.ok('posts.save', {
      id: p.id,
      channels: ['x'],
      text: 'Weekly tip',
      action: 'now',
      updatedAt: p.updatedAt,
    })
    await waitForPost(c, p.id, 'published')
    const seen = await anyone().ok('posts.shared', { key: keyOf(link) })
    expect(seen).toMatchObject({ out: true, channels: [{ words: 'Weekly tip' }] })
    const next = (await c.ok('posts.list', { status: ['scheduled'] })).find(
      (x: any) => x.text === 'Weekly tip',
    )
    expect(next.sharedAt).toBeNull()
  })

  test('a post that failed says when it was planned, not why it failed', async () => {
    const c = await ready()
    up.fail['com.atproto.repo.createRecord'] = { status: 400, body: { message: 'Bad' }, times: 9 }
    const p = await c.ok('posts.save', { channels: ['bluesky'], text: 'Stuck', action: 'now' })
    await waitForPost(c, p.id, 'failed')
    delete up.fail['com.atproto.repo.createRecord']
    const guest = track(await (await browser.newContext()).newPage())
    await guest.goto((await c.ok('posts.share', { id: p.id, on: true })).link)
    await see(guest.getByText('It was planned for'))
    expect(await guest.locator('main').innerText()).not.toMatch(/fail|Bad/i)
    await guest.context().close()
  })

  test('a post that quotes one of yours shows that one below its words, never its address here', async () => {
    const c = await ready()
    const pic = await upload(c, photo(500, 300), 'boots.jpg', 'Red boots')
    const plan = (post: object) =>
      c.ok('posts.save', { scheduledAt: tomorrow(), action: 'schedule', ...post })
    const first = await plan({
      channels: ['x'],
      text: 'Our boots are out',
      media: [{ id: pic.id }],
    })
    const { id } = await plan({
      channels: ['x', 'telegram'],
      text: `Have you seen them? ${s.base}?post=${first.id}`,
      scheduledAt: new Date(Date.now() + 2 * 864e5),
    })
    const { link } = await c.ok('posts.share', { id, on: true })
    const guest = track(await (await browser.newContext()).newPage())
    await guest.goto(link)
    const on = (name: string) => guest.getByRole('region', { name })
    const quoted = on('X').locator('.pvc')
    await see(quoted, 'Our boots are out')
    expect(
      await quoted
        .locator('img')
        .evaluate((x: HTMLImageElement) => x.decode().then(() => x.naturalWidth)),
    ).toBeGreaterThan(1)
    // It does not go to Telegram, so its link is left out there.
    await see(on('Telegram').getByText('Have you seen them?'))
    expect(await on('Telegram').locator('.pvc').count()).toBe(0)
    expect(await guest.locator('main').innerText()).not.toContain('?post=')

    // Out, it is the link each reader gets.
    await c.ok('posts.save', { ...first, media: [], action: 'now' })
    const { targets } = await waitForPost(c, first.id, 'published')
    await guest.reload()
    await see(on('X').getByText('Have you seen them?'))
    expect(await on('X').innerText()).toContain(targets[0].remoteUrl.slice(8, 30))
    await guest.context().close()
    expect(errors).toEqual([])
  })
})

test('the plan can be printed or saved as a PDF, with all the words of each post and nothing to press', async () => {
  const c = await ready()
  const words = `${'We went to the coast, got soaked, and came back with photos. '.repeat(4)}The end`
  await c.ok('posts.save', {
    channels: ['x', 'bluesky'],
    text: words,
    thread: ['The second part'],
    overrides: { bluesky: 'The words for Bluesky' },
    labels: ['Coast'],
    action: 'schedule',
    scheduledAt: tomorrow(),
  })
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await page.addInitScript(() => {
    window.print = () => (document.body.dataset.printed = 'yes')
  })
  await login(page, 'read', 'Printer')
  await page.getByRole('link', { name: /^Queue/ }).click()
  await page.getByRole('searchbox', { name: 'Find posts' }).fill('coast')
  const text = page.locator('.qr-text')
  await see(text, /The end$/)
  const second = page.getByText('The second part')
  expect(await second.isVisible()).toBe(false)
  await page.getByRole('button', { name: 'Print or save as PDF' }).click()
  await page.locator('body[data-printed]').waitFor()

  await page.emulateMedia({ media: 'print' })
  await see(page.getByText(/^Scheduled posts, all channels, with “coast”\. Times are in /))
  await see(second)
  await see(page.getByText('Bluesky: The words for Bluesky'))
  await shot(page, 'plan-on-paper')
  // No word is cut off at the edge.
  expect(await text.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  expect(await page.getByRole('button', { name: /PDF|Posting times|Week|New post/ }).count()).toBe(
    0,
  )
  expect(await page.getByRole('searchbox').count()).toBe(0)
  await page.context().close()
})
