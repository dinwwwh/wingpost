// A link that shows how one post will look, to someone who has no access.
import { describe, expect, test } from 'bun:test'

import { devices, type Locator } from 'playwright'

import {
  browser,
  errors,
  gone,
  login,
  openBrowser,
  s,
  see,
  shot,
  track,
  translatePage,
  up,
} from './browser'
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
    const box = page.getByLabel('Link to share')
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
      await (
        await browser.newContext({
          viewport: { width: 1280, height: 900 },
          serviceWorkers: 'allow',
        })
      ).newPage(),
    )
    // It opens sooner than the app, which it does not load.
    const loaded: string[] = []
    guest.on('request', (r) => loaded.push(new URL(r.url()).pathname))
    await guest.goto(link)
    await see(guest.getByRole('heading', { name: 'A post to look over' }))
    await see(guest.getByText('It is planned for tomorrow'))
    expect(loaded.join()).toContain('/assets/Shared-')
    expect(loaded.join()).not.toContain('/assets/App-')
    expect(await guest.evaluate(() => navigator.serviceWorker.getRegistrations())).toEqual([])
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
    expect(await guest.evaluate(() => document.documentElement.scrollWidth <= screen.width)).toBe(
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
    expect(seen.posts).toMatchObject([{ at: null, out: false, channels: [{ words: 'To show' }] }])
    expect(Object.keys(seen).toSorted()).toEqual(['by', 'pictures', 'posts', 'tz'])
    expect(seen.by).toEqual({ name: null, logo: null })
    // Nor which other accounts you have.
    expect(Object.keys(seen.pictures)).toEqual(['x'])
    expect(Object.keys(seen.posts[0]).toSorted().join(' ')).toBe(
      'at channels draft id likedComment out post remarks text version wordAnswer',
    )
    expect(JSON.stringify(seen)).not.toMatch(/lastError|postingTimes|createdBy|Error|boring/)
    // The words of a story are a note to find it by.
    const story = await c.ok('posts.save', {
      channels: ['facebook'],
      text: 'My own note',
      overrides: { facebook: 'My own note for one' },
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

  test('a chat you send a link in shows what it is for and who asks, never what the post says', async () => {
    const c = await ready()
    // As WhatsApp and Slack read a page: its tags, with no script run.
    const card = async (link: string) => {
      const html = await (await anyone().fetch(new URL(link).pathname.slice(1))).text()
      expect(html).not.toContain('Secret sale')
      const tag = (name: string) =>
        new RegExp(`<meta property="og:${name}" content="([^"]*)"`).exec(html)?.[1]
      return [/<title>(.*?)<\/title>/.exec(html)![1], tag('title'), tag('description')]
    }
    const post = await c.ok('posts.save', {
      channels: ['x'],
      text: 'Secret sale',
      action: 'schedule',
      scheduledAt: tomorrow(),
    })
    const { link } = await c.ok('posts.share', { id: post.id, on: true })
    const title = 'A post to look over'
    expect(await card(link)).toEqual([
      `${title} · Wingpost`,
      title,
      'The person who sent you this link asks what you think. No sign-in needed.',
    ])
    await c.ok('settings.saveGeneral', { workspaceName: 'Tom & "Co"' })
    const group = await c.ok('groups.save', { name: 'Bakery <3', channels: ['x'] })
    const plan = (await c.ok('groups.share', { id: group.id, on: true })).link
    expect((await card(plan)).slice(1)).toEqual([
      'What is planned for Bakery &lt;3',
      'Tom &amp; &quot;Co&quot; asks what you think. No sign-in needed.',
    ])
    // Once stopped, it says nothing.
    await c.ok('posts.share', { id: post.id, on: false })
    expect(await card(link)).toEqual(['Wingpost', undefined, undefined])
    await c.ok('settings.saveGeneral', { workspaceName: '' })
    expect((await card(plan))[2]).toStartWith('The person who sent you this link asks')
    await c.ok('groups.remove', { id: group.id })
    await c.ok('posts.remove', { id: post.id })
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
    const link = await page.getByLabel('Link to share').inputValue()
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

  test('a link that only your computer or your network can open says so, and what to do', async () => {
    const c = await ready()
    const { id } = await c.ok('posts.save', { channels: ['x'], text: 'At home', action: 'draft' })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Home')
    const note = page.locator('.link-near')
    const open = async () => {
      await page.goto(`${s.base}?post=${id}`)
      await see(page.getByLabel('Link to share'))
    }
    await c.ok('posts.share', { id, on: true })
    await open()
    await see(note, 'Only this computer can open this link. For anyone else, Wingpost needs')
    await shot(page, 'share-near')
    await c.ok('settings.savePublicUrl', { url: 'http://192.168.1.20:8080' })
    await open()
    await see(note, 'Only devices on your network can open this link.')
    // An https name may lead into your network too.
    await c.ok('settings.savePublicUrl', { url: 'https://box.tail1234.ts.net' })
    await open()
    await see(note, 'box.tail1234.ts.net leads to 100.101.102.103, which only your own network')
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    await open()
    await page.waitForLoadState('networkidle')
    expect(await note.count()).toBe(0)
    // An agent hears it too.
    const { token } = await c.ok('tokens.create', { name: 'Helper', scope: 'write' })
    const shared = async () => {
      const args = { name: 'share_preview', arguments: { id } }
      return (await mcpClient(s.base, token)('tools/call', args)).body.result.content[0].text
    }
    expect(await shared()).not.toContain('public address')
    await c.ok('settings.savePublicUrl', { url: s.base })
    expect(await shared()).toContain('has no public address yet')
    await page.close()
    await c.ok('posts.remove', { id })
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
    expect(seen.posts).toMatchObject([{ out: true, channels: [{ words: 'Weekly tip' }] }])
    const next = (await c.ok('posts.list', { status: ['scheduled'] })).find(
      (x: any) => x.text === 'Weekly tip',
    )
    expect(next.sharedAt).toBeNull()
  })

  test('each channel shows only what it does itself: a cover over the photo, a question above the answers', async () => {
    const c = await ready()
    const pic = await upload(c, photo(40, 40), 'boats.jpg', 'Boats')
    const save = (more: object) =>
      c.ok('posts.save', { channels: ['facebook', 'telegram'], text: '', action: 'draft', ...more })
    const covered = await save({ media: [{ id: pic.id }], sensitive: 'nudity' })
    const poll = await save({
      channels: ['x', 'telegram'],
      text: 'Good morning\nTea or coffee?',
      poll: { options: ['Tea', 'Coffee'], days: 1 },
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    const on = (name: string) => page.getByRole('region', { name })
    await page.goto((await c.ok('posts.share', { id: covered.id, on: true })).link)
    await see(on('Telegram').locator('.pv-blur img'))
    await see(on('Facebook').getByRole('img', { name: 'Boats' }))
    expect(await on('Facebook').locator('.pv-blur').count()).toBe(0)
    await page.goto((await c.ok('posts.share', { id: poll.id, on: true })).link)
    await see(on('Telegram').locator('.pv-poll b'), 'Tea or coffee?')
    await see(on('X').locator('.pv-poll'), 'Coffee')
    expect(await on('X').locator('.pv-poll b').count()).toBe(0)
    await page.close()
    for (const { id } of [covered, poll]) await c.ok('posts.remove', { id })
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
    note: 'Ask Jo first',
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
      'Text,Date,Channel,Label,First comment,Note,Thread 2,Thread 2 Image,Thread 2 Alt',
      `"'=Sheets, and ""quotes""\nit's two lines",2031-05-06 07:08,X,Sheet,Ask us,Ask Jo first,Part two,beach day.jpg,The beach`,
      'Sheets for Bluesky,2031-05-06 07:08,Bluesky,Sheet,Ask us,Ask Jo first,Part two,beach day.jpg,The beach',
      `"'=Sheets, and ""quotes""\nit's two lines",2031-05-06 07:08,Telegram,Sheet,Ask us,Ask Jo first,Part two,,`,
    ].join('\r\n'),
  )
  await page.goto(`${s.base}queue?filter=draft`)
  await page.getByRole('button', { name: 'Bring in a plan' }).click()
  await page.locator('input[type=file][accept*=csv]').setInputFiles(plan)
  const found = page.getByRole('list', { name: 'Posts found' }).getByRole('listitem')
  await see(found.nth(2), 'thread of 2')
  // They are all here already, as this is the same Wingpost.
  await page.getByRole('button', { name: 'Add too' }).click()
  await page.getByRole('button', { name: 'Add 3 drafts' }).click()
  await see(page.locator('.toast'), 'Added 3 drafts')
  const back = await c.ok<any[]>('posts.list', { status: ['draft'], q: 'Sheets' })
  expect(back.find((p) => p.channels[0] === 'bluesky')).toMatchObject({
    channels: ['bluesky'],
    text: 'Sheets for Bluesky',
    thread: ['Part two'],
    labels: ['Sheet'],
    firstComment: 'Ask us',
    note: 'Photo or video to add: beach day.jpg\nAsk Jo first',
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
    await guest.getByLabel('Your name (optional)').fill('Ana')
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
      title: 'Ana asks you to change a post',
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
    // Their name stays on their device, for the next answer.
    await see(said, 'Ana, ')
    expect(await guest.getByLabel('Your name (optional)').inputValue()).toBe('Ana')
    await guest.getByRole('button', { name: 'Looks good' }).click()
    await see(said, 'Looks good')
    // Changed once more, it can be looked over once more.
    await c.ok('posts.save', { ...saved, text: 'Open on Saturday!', action: 'schedule' })
    // Not by someone who still has the words of before in front of them: they get the new ones first.
    await guest.getByLabel('What do you think?').fill('Fine by me')
    await guest.getByRole('button', { name: 'Looks good' }).click()
    await see(guest.getByText('This post was changed while you had it open.'))
    await see(guest.getByText('Open on Saturday!'))
    expect((await c.ok('posts.get', { id: p.id })).remarks).toHaveLength(2)
    expect(await guest.getByLabel('What do you think?').inputValue()).toBe('Fine by me')
    await guest.getByLabel('What do you think?').fill('')
    await guest.getByRole('button', { name: 'Looks good' }).click()
    await see(guest.getByText('Sent. You can close this page.'))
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
    expect(log[0]).toBe(
      'Someone with the link looked over “Open on Saturday!” on X. Ana: Looks good',
    )
    expect(log[2]).toContain('“Open on Sunday” on X. Ana: “It is Saturday, not Sunday”')

    // An agent reads it too, and can make the change.
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'read' })
    const seen = await mcpClient(s.base, token)('tools/call', {
      name: 'list_posts',
      arguments: { status: ['scheduled'] },
    })
    const [post] = JSON.parse(seen.body.result.content[0].text).items.filter(
      (x: any) => x.id === p.id,
    )
    expect(post.remarks.map((r: any) => [r.looks_good, r.text, r.before_last_change])).toEqual([
      [false, 'It is Saturday,\nnot Sunday', true],
      [true, '', true],
      [true, '', undefined],
    ])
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
    const { version: seen } = await c.ok('posts.get', { id })
    const say = (text: string, ok = false) => ({ key: keyOf(link), id, seen, ok, text })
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

test('someone with the link can write the text as they would have it, and one press puts it in the post', async () => {
  const c = await ready()
  const save = (text: string, more: object = {}) =>
    c.ok('posts.save', {
      channels: ['x'],
      text,
      action: 'schedule',
      scheduledAt: tomorrow(),
      ...more,
    })
  const p = await save('Open on Sunday from 8 to 12')
  const { link } = await c.ok('posts.share', { id: p.id, on: true })
  const guest = track(
    await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage(),
  )
  await guest.goto(link)
  await guest.getByRole('button', { name: 'Edit the text' }).click()
  const own = guest.getByLabel('The text as you would have it')
  expect(await own.inputValue()).toBe('Open on Sunday from 8 to 12')
  const send = guest.getByRole('button', { name: 'Send this text' })
  await send.click()
  await see(guest.getByText('Change the text first.'))
  await own.fill('Open on Saturday from 8 to 12')
  await shot(guest, 'share-own-text-phone')
  await send.click()
  await see(guest.getByText('Sent. You can close this page.'))
  const said = guest.getByRole('list', { name: 'What they said' })
  await see(said.locator('del').first())
  expect(await said.locator('del').allInnerTexts()).toEqual(['Sunday'])
  expect(await said.locator('ins').allInnerTexts()).toEqual(['Saturday'])
  await guest.context().close()

  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'write', 'Editor')
  await page.goto(`${s.base}queue`)
  await see(page.getByText('They wrote another text'))
  await page.goto(`${s.base}?post=${p.id}`)
  const use = page.getByRole('button', { name: 'Use this text' })
  // What they ask for stands above the post.
  const top = async (x: Locator) => (await x.boundingBox())!.y
  expect(await top(use)).toBeLessThan(await top(page.getByLabel('Post text')))
  await shot(page, 'share-own-text')
  await use.click()
  await gone(use)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await until(
    async () => (await c.ok('posts.get', { id: p.id })).text === 'Open on Saturday from 8 to 12',
  )
  await page.close()
  // An agent reads it too, and Activity says it.
  const { token } = await c.ok('tokens.create', { name: 'Editor', scope: 'write' })
  const got = await mcpClient(s.base, token)('tools/call', {
    name: 'show_posts',
    arguments: { ids: [p.id] },
  })
  expect(JSON.stringify(got.body)).toContain('Open on Saturday')
  const [log] = await c.ok<any[]>('audit.list', { action: 'post.remark' })
  expect(log.detail ?? log.summary).toContain('Another text: “Open on Saturday from 8 to 12”')

  // Where a channel has words of its own, or a link leads to another post here, they say it instead.
  const all = { channels: ['x', 'bluesky'] }
  for (const q of [
    await save('For both', { ...all, overrides: { x: 'For X' } }),
    await save(`Read ${s.base}?post=${p.id}`),
  ]) {
    const key = keyOf((await c.ok('posts.share', { id: q.id, on: true })).link)
    const [seen] = (await anyone().ok('posts.shared', { key })).posts
    expect(seen.text).toBeNull()
    const say = { key, id: q.id, seen: seen.version, ok: false, text: '', words: 'Mine' }
    expect(await anyone().err('posts.remark', say)).toContain('cannot be changed here')
  }
})

describe('sharing what is planned for a group', () => {
  test('a client sees what is planned on their channels, soonest first, and answers under each post', async () => {
    const c = await ready()
    for (const p of await c.ok<any[]>('posts.list', { status: ['scheduled', 'draft'] }))
      await c.ok('posts.remove', { id: p.id })
    const group = await c.ok('groups.save', { name: 'Bakery', channels: ['facebook', 'bluesky'] })
    const plan = (text: string, days: number, action: string, channels = ['facebook']) =>
      c.ok('posts.save', {
        channels,
        text,
        action,
        ...(days && { scheduledAt: new Date(Date.now() + days * 864e5) }),
      })
    const pie = await plan('Pie week', 3, 'schedule', ['x', 'facebook'])
    await plan('Bread day', 2, 'draft', ['bluesky'])
    await plan('For someone else', 2, 'schedule', ['x'])
    await plan('Only an idea', 0, 'draft')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Agency')
    await page.goto(s.base + 'queue')
    await see(page.locator('.qrow', { hasText: 'Pie week' }))
    const share = page.getByRole('button', { name: /^(Share plan|Plan shared)$/ })
    expect(await share.count()).toBe(0)
    await page.getByLabel('Show posts for').selectOption('Bakery')
    await share.click()
    const sheet = page.getByRole('dialog', { name: 'Share what is planned for Bakery' })
    await see(sheet, 'They can say what to change, or write another text.')
    await sheet.getByRole('button', { name: 'Make a link' }).click()
    const box = page.getByLabel('Link to share')
    await see(box)
    await shot(page, 'plan-queue')
    const link = await box.inputValue()
    await sheet.getByRole('button', { name: 'Close' }).click()

    const guest = track(
      await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage(),
    )
    await guest.goto(link)
    await see(guest.getByRole('heading', { name: 'Posts to look over' }))
    await see(guest.getByText('What is planned for Bakery'))
    const posts = guest.getByRole('article')
    expect(await posts.count()).toBe(2)
    await see(posts.nth(0), 'Bread day')
    await see(posts.nth(0), '(a draft)')
    await see(posts.nth(1), 'Pie week')
    // Another client's channel is not theirs to see.
    expect(await posts.nth(1).getByRole('region').count()).toBe(1)
    // They can follow it in their own calendar.
    const own = guest.getByRole('link', { name: 'Apple or Outlook' })
    const calendar = (await own.getAttribute('href'))!
    expect(calendar).toStartWith('webcal://')
    const google = (await guest.getByRole('link', { name: 'Google' }).getAttribute('href'))!
    expect(new URL(google).searchParams.get('cid')).toBe(calendar)
    const entries = async () => {
      const r = await fetch(calendar.replace('webcal', 'http'))
      return r.ok ? (await r.text()).match(/(?<=\nSUMMARY:|X-WR-CALNAME:)[^\r]+/g) : r.status
    }
    expect(await entries()).toEqual(['Bakery', 'Draft: Bread day', 'Pie week'])
    // Words for a channel that is not theirs stay out of it.
    await c.ok('posts.save', {
      id: pie.id,
      channels: ['x', 'facebook'],
      text: 'For another client',
      overrides: { facebook: 'Pie week' },
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 3 * 864e5),
    })
    expect(await entries()).toEqual(['Bakery', 'Draft: Bread day', 'Pie week'])
    await posts.nth(1).getByRole('button', { name: 'Ask for a change' }).click()
    await guest.getByLabel('What do you think?').fill('Cake, not pie')
    // Loaded again, as a phone does after they looked something up, it still has their words.
    await until(() => guest.evaluate(() => JSON.stringify(history.state).includes('Cake')))
    await guest.reload()
    await see(posts.nth(1), 'Pie week')
    expect(await posts.nth(1).getByLabel('What do you think?').inputValue()).toBe('Cake, not pie')
    expect(await guest.getByLabel('What do you think?').count()).toBe(1)
    await posts.nth(1).getByRole('button', { name: 'Ask for a change' }).click()
    await see(posts.nth(1).getByRole('list'), 'Cake, not pie')
    // On a phone, nothing of it runs off the side.
    await guest.setViewportSize({ width: 360, height: 780 })
    await shot(guest, 'plan-phone')
    expect(await guest.evaluate(() => document.documentElement.scrollWidth)).toBe(360)
    await guest.reload()
    await see(posts.nth(1).getByRole('list'), 'Cake, not pie')
    expect(await guest.getByLabel('What do you think?').count()).toBe(0)
    // On paper there is nothing to press.
    await guest.emulateMedia({ media: 'print' })
    expect(
      await guest.locator('main').locator('button, input').filter({ visible: true }).count(),
    ).toBe(0)
    await guest.emulateMedia({ media: 'screen' })
    // You see who has not answered yet, for every plan you shared.
    await page.getByLabel('Show posts for').selectOption('All channels')
    const plans = page.locator('.plans-out li')
    await see(plans.filter({ hasText: 'Bakery' }), '1 of 2 posts has no answer yet.')
    await plans.first().scrollIntoViewIfNeeded()
    await shot(page, 'plans-out')
    await plans.getByRole('button', { name: 'Bakery' }).click()
    await see(share, 'Plan shared')
    await share.click()
    await see(box)
    await see(sheet, '1 of 2 posts has no answer yet.')
    // Back another day: only what is new. One answered meanwhile stays.
    await shot(guest, 'plan-page-half')
    await guest.getByRole('button', { name: 'Show only the one without an answer' }).click()
    await until(async () => (await posts.count()) === 1)
    await posts.nth(0).getByRole('button', { name: 'Looks good' }).click()
    await see(posts.nth(0).getByRole('list'), 'Looks good')
    await shot(guest, 'plan-page')
    await guest.getByRole('button', { name: 'Show all 2 posts' }).click()
    await until(async () => (await posts.count()) === 2)
    await guest.setViewportSize({ width: 375, height: 800 })
    await shot(guest, 'plan-page-phone')
    expect((await c.ok('posts.get', { id: pie.id })).remarks).toMatchObject([
      { ok: false, text: 'Cake, not pie' },
    ])

    // A post outside the plan cannot be answered through it, and a stopped link shows nothing.
    const other = await c.ok('posts.list', { q: 'someone else' })
    const say = { key: keyOf(link), seen: '', ok: true, text: '' }
    expect(await anyone().err('posts.remark', { ...say, id: other[0].id })).toContain('out already')
    await page.reload()
    await share.click()
    expect(await box.inputValue()).toBe(link)
    await sheet.getByRole('button', { name: 'Close' }).click()
    // An agent gets the same link.
    const { token } = await c.ok('tokens.create', { name: 'Planner', scope: 'write' })
    const got = await mcpClient(s.base, token)('tools/call', {
      name: 'share_preview',
      arguments: { group: group.id },
    })
    expect(got.body.result.content[0].text).toContain(link)
    // Of the drafts, the one they like goes on the schedule; the others stay.
    await page.getByRole('button', { name: /^Drafts/ }).click()
    const rows = page.locator('.qrow')
    await see(rows.filter({ hasText: 'Bread day' }), 'Looks good to them')
    await shot(page, 'plan-liked')
    await page.getByRole('button', { name: 'Schedule the one that looks good' }).click()
    // A second press right away does not count.
    await Bun.sleep(700)
    await page.getByRole('button', { name: 'Click again to schedule 1 post' }).click()
    await see(page.locator('.toast'), 'Scheduled 1 post.')
    await gone(rows.filter({ hasText: 'Bread day' }))
    await see(rows, 'Only an idea')
    await share.click()
    await see(sheet, 'All 2 posts have an answer.')
    await sheet.getByRole('button', { name: 'Close' }).click()
    // On the schedule, or on another day, it is still the post they liked: nobody asks them again.
    const [bread] = await c.ok('posts.list', { q: 'Bread day' })
    await c.ok('posts.move', { id: bread.id, at: new Date(+bread.scheduledAt + 36e5) })
    await page.getByRole('button', { name: /^Scheduled/ }).click()
    await see(rows.filter({ hasText: 'Bread day' }), 'Looks good to them')
    await guest.reload()
    await see(posts.nth(0), 'Bread day')
    await see(posts.nth(0), 'Looks good')
    expect(await posts.nth(0).textContent()).not.toContain('before the last change')
    await share.click()
    await page.getByRole('button', { name: 'Stop sharing' }).click()
    await gone(box)
    expect(await anyone().err('posts.shared', { key: keyOf(link) })).toContain('any more')
    expect(await anyone().err('posts.remark', { ...say, id: pie.id })).toContain('any more')
    expect(await entries()).toBe(404)
    // A group's link is no key to a post, nor to another group.
    const next = await c.ok('groups.save', { name: 'Shoes', channels: ['x'] })
    await c.ok('groups.share', { id: next.id, on: true })
    const mine = keyOf((await c.ok('groups.share', { id: group.id, on: true })).link)
    for (const key of [mine.replace(group.id, next.id), mine.replace('plan-', '')])
      expect(await anyone().err('posts.shared', { key })).toContain('any more')
    const said = (await c.ok<any[]>('audit.list', { action: 'group.*' })).map((x) => x.summary)
    expect(said).toContain('Shared what is planned for Bakery')
    expect(said).toContain('Stopped sharing what is planned for Bakery')
    await page.close()
    await guest.context().close()
    expect(errors).toEqual([])
  })

  test('a client can let their browser translate the page, and still answer; your words stay as they are', async () => {
    const c = await ready()
    const { id } = await c.ok('groups.save', { name: 'Translated', channels: ['facebook'] })
    const drafts = ['Fresh bread', 'New shoes'].map((text, i) => ({
      channels: ['facebook'],
      text,
      action: 'draft',
      scheduledAt: new Date(Date.now() + (i + 1) * 864e5),
    }))
    const saved = []
    for (const d of drafts) saved.push(await c.ok('posts.save', d))
    const { link } = await c.ok('groups.share', { id, on: true })
    const html = await (await fetch(link)).text()
    expect(html).not.toContain('notranslate')
    expect(html).not.toMatch(/<html[^>]*translate/)
    const guest = track(
      await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage(),
    )
    await guest.goto(link)
    await see(guest.getByRole('heading', { name: 'Posts to look over' }))
    await translatePage(guest)
    await see(guest.getByRole('heading', { name: '~Posts to look over' }))
    const [bread, shoes] = [0, 1].map((i) => guest.getByRole('article').nth(i))
    await see(bread, 'Fresh bread')
    await bread.getByRole('button', { name: '~ Looks good' }).click()
    await see(bread.getByRole('status'), '~Sent.')
    await shoes.getByRole('button', { name: '~Ask for a change' }).click()
    await guest.getByLabel('~What do you think?').fill('Not these')
    await shoes.getByRole('button', { name: '~Ask for a change' }).click()
    await see(shoes.getByRole('list'), '~Not these')
    await gone(guest.getByLabel('~What do you think?'))
    await shot(guest, 'plan-translated')
    // Words that go, as the post is no draft any more, take their translation with them.
    await see(shoes.getByRole('heading').first(), '(a draft)')
    await c.ok('posts.scheduleAll', { ids: saved.map((p) => p.id) })
    await bread.getByRole('button', { name: '~ Looks good' }).click()
    await until(
      async () => !(await shoes.getByRole('heading').first().innerText()).includes('draft'),
    )
    await guest.context().close()
    expect(errors).toEqual([])
  })

  test('if you want, a draft goes on the schedule once the client likes it, and off it when they want a change', async () => {
    const c = await ready()
    const group = await c.ok('groups.save', { name: 'Flowers', channels: ['facebook'] })
    // Another client's stays as it is.
    const other = await c.ok('groups.save', { name: 'Books', channels: ['facebook'] })
    await c.ok('groups.share', { id: other.id, on: true })
    const at = new Date(Math.floor(Date.now() / 1000) * 1000 + 2 * 864e5)
    const draft = (text: string, channels = ['facebook']) =>
      c.ok('posts.save', { channels, text, action: 'draft', scheduledAt: at })
    const [roses, tulips, shared, long] = [
      await draft('Roses are in'),
      await draft('Tulips are in'),
      await draft('In both shops', ['facebook', 'x']),
      await draft('x'.repeat(70_000)),
    ]
    const now = async (p: { id: string }) => c.ok('posts.get', { id: p.id })
    const phone = phoneKeys()
    await c.ok('push.subscribe', { endpoint: 'https://push.example/florist', keys: phone.keys })
    const told = () =>
      up.find((u) => u.path === '/florist').map((u) => phone.read(u.body).body as string)
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Florist')
    await page.goto(s.base + 'queue')
    await page.getByLabel('Show posts for').selectOption('Flowers')
    await page.getByRole('button', { name: 'Share plan' }).click()
    await page.getByRole('button', { name: 'Make a link' }).click()
    const key = keyOf(await page.getByLabel('Link to share').inputValue())
    const like = async (p: { id: string }, text = '') =>
      anyone().call('posts.remark', {
        key,
        id: p.id,
        seen: (await now(p)).version,
        ok: true,
        text,
      })
    // Off until you turn it on.
    await like(tulips)
    expect((await now(tulips)).status).toBe('draft')
    const box = page.getByLabel('What they say decides')
    expect(await box.isChecked()).toBe(false)
    await box.click()
    const go = async () =>
      (await c.ok('state')).groups.filter((g: any) => g.likedGoOut).map((g: any) => g.name)
    await until(async () => (await go()).length > 0)
    expect(await go()).toEqual(['Flowers'])
    await shot(page, 'plan-goes-out')

    const guest = track(
      await (await browser.newContext({ viewport: { width: 390, height: 800 } })).newPage(),
    )
    await guest.goto(`${s.base}p/${key}`)
    await see(guest.getByText('a post you want changed waits'))
    const post = guest.getByRole('article').filter({ hasText: 'Roses are in' })
    await post.getByRole('button', { name: 'Looks good' }).click()
    await see(post.getByRole('list'), 'Looks good')
    expect(await now(roses)).toMatchObject({ status: 'scheduled', scheduledAt: at })
    expect((await now(roses)).remarks.at(-1).now).toBe(true)
    await until(async () => told().at(-1) === 'Scheduled: “Roses are in”')
    // With words it may be fine but for something, one also goes to another client's channel, and
    // one is too long for Facebook.
    const lilies = await draft('Lilies are in')
    await like(shared)
    await like(long)
    await like(lilies, 'But only from Monday')
    // Nor does another who likes it make up for that.
    await like(lilies)
    for (const p of [shared, long, lilies]) expect((await now(p)).status).toBe('draft')
    const [log] = await c.ok<any[]>('audit.list', { action: 'post.schedule' })
    expect(log.summary).toContain('“Roses are in” on Facebook for ')
    expect(log.summary).toEndWith('Someone with the link likes it')
    await until(async () => told().at(-1) === '3 look good, 3 still drafts')

    // To be changed first: one that was to go out waits for you, as it was.
    await post.getByRole('button', { name: 'Ask for a change' }).click()
    await post.getByLabel('What do you think?').fill('Say that they are red')
    await post.getByRole('button', { name: 'Ask for a change' }).click()
    await until(async () => (await now(roses)).status === 'draft')
    expect(await now(roses)).toMatchObject({ scheduledAt: at, text: 'Roses are in' })
    await until(async () => (await now(roses)).remarks.at(-1).now)
    expect((await now(roses)).remarks.at(-1)).toMatchObject({ ok: false, now: true })
    await until(async () => told().at(-1) === 'Back in your drafts: Say that they are red')
    const [back] = await c.ok<any[]>('audit.list', { action: 'post.draft' })
    expect(back.summary).toEndWith('Someone with the link wants it changed')

    // Two who ask at once: that it is a draft again is still said.
    const ferns = await draft('Ferns are in')
    await like(ferns)
    await until(async () => told().at(-1) === 'Scheduled: “Ferns are in”')
    const { version: seen } = await now(ferns)
    const ask = (text: string) =>
      anyone().ok('posts.remark', { key, id: ferns.id, seen, ok: false, text })
    await Promise.all([ask('Say which'), ask('Say where')])
    await until(async () => told().at(-1)!.startsWith('Back in your drafts: Say wh'))

    // Another link starts without it.
    await c.ok('groups.share', { id: group.id, on: false })
    await c.ok('groups.share', { id: group.id, on: true })
    expect(await go()).toEqual([])
    await c.ok('groups.share', { id: group.id, on: false })
    const { groups } = await c.ok('state')
    expect(groups.find((g: any) => g.id === other.id).shared).toBe(true)
    await page.close()
    await guest.context().close()
    expect(errors).toEqual([])
  })

  test('a long group name does not make the page slide sideways on a phone', async () => {
    const c = await ready()
    const name = 'Bakery Sunrise and Sons in the old town'
    const { id } = await c.ok('groups.save', { name, channels: ['facebook'] })
    await c.ok('posts.save', { channels: ['facebook'], text: 'An idea', action: 'draft' })
    const page = track(await browser.newPage(devices['iPhone 13']))
    await login(page, 'write', 'Phone')
    await page.goto(s.base + 'queue?filter=draft')
    await page.getByLabel('Show posts for').selectOption(name)
    await page.getByRole('button', { name: 'Share plan' }).tap()
    await see(page.getByRole('dialog'), `Share what is planned for ${name}`)
    await shot(page, 'plan-share-phone')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
    await c.ok('groups.remove', { id })
  })

  test('a client who goes through the whole plan is one notification, not one for each post', async () => {
    const c = await ready()
    const group = await c.ok('groups.save', { name: 'Florist', channels: ['bluesky'] })
    const ids: string[] = []
    for (const text of ['Roses', 'Tulips', 'Lilies']) {
      const post = { channels: ['bluesky'], text, action: 'draft', scheduledAt: tomorrow() }
      ids.push((await c.ok('posts.save', post)).id)
    }
    const { link } = await c.ok('groups.share', { id: group.id, on: true })
    const phone = phoneKeys()
    await c.ok('push.subscribe', { endpoint: 'https://push.example/plan', keys: phone.keys })
    const say = async (id: string, ok: boolean, text = '') => {
      const { version: seen } = await c.ok('posts.get', { id })
      await anyone().ok('posts.remark', { key: keyOf(link), id, seen, ok, text })
    }
    await say(ids[0], true)
    await say(ids[1], false, 'White ones')
    await say(ids[2], true)
    const told = await until(async () => {
      const x = up.find((x) => x.path === '/plan')
      return x.length > 0 && x
    })
    expect(told).toHaveLength(1)
    expect(phone.read(told[0].body)).toMatchObject({
      title: 'Someone looked over 3 posts for Florist',
      body: '2 look good, 1 to change',
      url: `${s.base}queue`,
    })
    // One more later is told by itself, not with those told already.
    up.clear()
    await say(ids[1], true, 'Better')
    const later = await until(async () => up.find((x) => x.path === '/plan')[0])
    expect(phone.read(later.body).title).toBe('Someone says your post looks good')
  })
})
