// A link that shows how one post will look, to someone who has no access.
import { describe, expect, test } from 'bun:test'

import { devices } from 'playwright'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  client,
  connectAll,
  connectTelegram,
  mcpClient,
  phoneKeys,
  photo,
  signIn,
  until,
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
    expect(Object.keys(seen).toSorted().join(' ')).toBe(
      'at changedAt channels draft out post remarks tz',
    )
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
  expect(
    await page.getByRole('button', { name: /PDF|CSV|Posting times|Week|New post/ }).count(),
  ).toBe(0)
  expect(await page.getByRole('searchbox').count()).toBe(0)
  await page.context().close()
})

test('the plan can be downloaded for a spreadsheet, and another Wingpost reads that file', async () => {
  const c = await ready()
  const { id } = await upload(c, photo(400, 300), 'beach day.jpg')
  await c.ok('posts.save', {
    channels: ['x', 'bluesky', 'telegram'],
    text: `=Sheets, and "quotes"\nit's two lines`,
    thread: ['Part two'],
    media: [{ id, alt: 'The beach', part: 1, skip: ['telegram'] }],
    overrides: { bluesky: 'Sheets for Bluesky' },
    labels: ['Sheet'],
    firstComment: 'Ask us',
    action: 'schedule',
    scheduledAt: new Date('2031-05-06T07:08:00Z'),
  })
  await c.ok('posts.save', { channels: [], text: 'Sheets one day', action: 'draft' })
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'draft', 'Planner')
  const saved = async (filter: string) => {
    await page.goto(`${s.base}queue?filter=${filter}`)
    await page.getByRole('searchbox', { name: 'Find posts' }).fill('Sheets')
    await see(page.locator('.qrow', { hasText: 'Sheets' }))
    await gone(page.locator('.qrow').filter({ hasNotText: 'Sheets' }))
    const file = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Download as CSV' }).click()
    const got = await file
    expect(got.suggestedFilename()).toMatch(/^plan-\d{4}-\d\d-\d\d\.csv$/)
    return await got.path()
  }
  const drafts = await Bun.file(await saved('draft')).text()
  expect(drafts).toBe('Text\r\nSheets one day')
  await shot(page, 'plan-as-csv')
  const plan = await saved('scheduled')
  expect(await Bun.file(plan).text()).toBe(
    [
      'Text,Date,Channel,Label,First comment,Thread 2,Thread 2 Image,Thread 2 Alt',
      `"'=Sheets, and ""quotes""\nit's two lines",2031-05-06 07:08,X,Sheet,Ask us,Part two,beach day.jpg,The beach`,
      'Sheets for Bluesky,2031-05-06 07:08,Bluesky,Sheet,Ask us,Part two,beach day.jpg,The beach',
      `"'=Sheets, and ""quotes""\nit's two lines",2031-05-06 07:08,Telegram,Sheet,Ask us,Part two,,`,
    ].join('\r\n'),
  )
  await page.goto(`${s.base}queue?filter=draft`)
  await page.getByRole('button', { name: 'Add from a spreadsheet' }).click()
  await page.locator('input[type=file][accept*=csv]').setInputFiles(plan)
  const found = page.getByRole('list', { name: 'Posts found' }).getByRole('listitem')
  await see(found.nth(2), 'thread of 2')
  await page.getByRole('button', { name: 'Add 3 drafts' }).click()
  await see(page.locator('.toast'), 'Added 3 drafts')
  const back = await c.ok<any[]>('posts.list', { status: ['draft'], q: 'Sheets' })
  expect(back.find((p) => p.channels[0] === 'bluesky')).toMatchObject({
    channels: ['bluesky'],
    text: 'Sheets for Bluesky',
    thread: ['Part two'],
    labels: ['Sheet'],
    firstComment: 'Ask us',
    scheduledAt: new Date('2031-05-06T07:08:00Z'),
  })
  // Those not listed yet are in the file too.
  await c.ok('posts.saveDrafts', {
    posts: Array.from({ length: 101 }, (_, i) => ({ text: `Long list ${i}`, channels: ['x'] })),
    key: crypto.randomUUID(),
    from: 'rows',
  })
  await page.goto(`${s.base}queue?filter=draft`)
  await page.getByRole('searchbox', { name: 'Find posts' }).fill('Long list')
  await see(page.getByText('100 of 101'))
  const file = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download as CSV' }).click()
  const long = await Bun.file(await (await file).path()).text()
  expect(long.split('\r\n')).toHaveLength(102)
  expect(back.filter((p) => p.text === `=Sheets, and "quotes"\nit's two lines`)).toHaveLength(2)
  await page.context().close()
})

describe('answering a shared preview', () => {
  test('they say what to change or that it looks good; you see it in the post, on your phone and in Activity', async () => {
    const c = await ready()
    const p = await c.ok('posts.save', {
      channels: ['x'],
      text: 'Open on Sunday',
      action: 'schedule',
      scheduledAt: tomorrow(),
    })
    const { link } = await c.ok('posts.share', { id: p.id, on: true })
    const guest = track(
      await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage(),
    )
    await guest.goto(link)
    const ask = guest.getByRole('button', { name: 'Ask for a change' })
    await ask.click()
    await see(guest.getByText('Write what you would change first.'))
    const phone = phoneKeys()
    await c.ok('push.subscribe', { endpoint: 'https://push.example/looks', keys: phone.keys })
    await guest.getByLabel('What do you think?').fill('It is Saturday,\nnot Sunday')
    await ask.click()
    await see(guest.getByText('Sent. You can close this page.'))
    const said = guest.getByRole('list', { name: 'What they said' })
    await see(said, 'It is Saturday,')
    expect(await guest.getByLabel('What do you think?').inputValue()).toBe('')
    await shot(guest, 'share-answered-phone')
    const [told] = await until(async () => {
      const x = up.find((x) => x.path === '/looks')
      return x.length > 0 && x
    })
    expect(phone.read(told.body)).toMatchObject({
      title: 'Someone asks you to change a post',
      body: 'It is Saturday,\nnot Sunday',
      url: `${s.base}?post=${p.id}`,
    })

    // It is no change to the post: a composer open meanwhile still saves.
    const saved = await c.ok('posts.save', {
      id: p.id,
      channels: ['x'],
      text: 'Open on Saturday',
      action: 'schedule',
      scheduledAt: tomorrow(),
      updatedAt: p.updatedAt,
    })
    await guest.reload()
    await see(said, 'before the last change')
    await guest.getByRole('button', { name: 'Looks good' }).click()
    await see(said, 'Looks good')
    // Changed once more, it can be looked over once more.
    await c.ok('posts.save', { ...saved, text: 'Open on Saturday!', action: 'schedule' })
    await anyone().ok('posts.remark', { key: keyOf(link), ok: true, text: '' })
    await guest.context().close()

    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Desk')
    await page.goto(s.base + 'queue')
    const row = page.locator('.qrow', { hasText: 'Open on Saturday' })
    await see(row, 'Looks good to them')
    await row.click()
    const list = page.getByRole('list', { name: 'What they said' })
    await see(list, 'It is Saturday,')
    expect(await list.getByRole('listitem').count()).toBe(3)
    await list.scrollIntoViewIfNeeded()
    await shot(page, 'share-answers')
    await page.close()
    const log = (await c.ok<any[]>('audit.list', { action: 'post.remark' })).map((x) => x.summary)
    expect(log[0]).toBe('Someone with the link looked over “Open on Saturday!” on X. Looks good')
    expect(log[2]).toContain('“Open on Sunday” on X. “It is Saturday, not Sunday”')

    // An agent reads it too, and can make the change.
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'read' })
    const seen = await mcpClient(s.base, token)('tools/call', {
      name: 'list_posts',
      arguments: { status: ['scheduled'] },
    })
    expect(JSON.stringify(seen.body)).toContain('It is Saturday')
    // With Write access it gets the link, for you to send.
    const writer = await c.ok('tokens.create', { name: 'Writer', scope: 'write' })
    const got = await mcpClient(s.base, writer.token)('tools/call', {
      name: 'share_preview',
      arguments: { id: p.id },
    })
    expect(got.body.result.content[0].text).toContain(link)
    expect(saved.remarks).toHaveLength(1)
    expect(errors).toEqual([])
  })

  test('an answer sent twice counts once, and a stopped link or a post that is out takes none', async () => {
    const c = await ready()
    const { id } = await c.ok('posts.save', { channels: ['x'], text: 'Soon', action: 'draft' })
    const { link } = await c.ok('posts.share', { id, on: true })
    const say = (text: string, ok = false) => ({ key: keyOf(link), ok, text })
    await Promise.all([1, 2].map(() => anyone().ok('posts.remark', say('Shorter'))))
    expect((await c.ok('posts.get', { id })).remarks).toHaveLength(1)
    expect(await anyone().err('posts.remark', say('  '))).toContain('Write what you would change')
    for (let i = 1; i < 30; i++) await anyone().ok('posts.remark', say(`Change ${i}`))
    expect(await anyone().err('posts.remark', say('One more'))).toContain('all the answers')
    expect(await anyone().err('posts.remark', { ...say('x'), key: `${id}.no` })).toContain(
      'any more',
    )
    const now = await c.ok('posts.get', { id })
    await c.ok('posts.save', {
      id,
      channels: ['x'],
      text: 'Now',
      action: 'now',
      updatedAt: now.updatedAt,
    })
    await waitForPost(c, id, 'published')
    expect(await anyone().err('posts.remark', say('Late'))).toContain('out already')
    await c.ok('posts.share', { id, on: false })
    expect(await anyone().err('posts.remark', say('Later'))).toContain('any more')
  })
})
