// The composer's preview: what a person sees before a post goes out, channel by channel.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { type Browser, devices, type Locator, type Page } from 'playwright'

import { gone, launch, shot } from './browser'
import {
  type Client,
  connectAll,
  connectDiscord,
  connectInstagram,
  connectLinkedIn,
  connectMastodon,
  connectTelegram,
  cutOff,
  photo,
  type Server,
  signIn,
  signInOn,
  startServer,
  until,
  upload,
  uploadMp4,
  uploadPng,
  waitForPost,
} from './harness'
import { startUpstream } from './upstream'

let s: Server, up: ReturnType<typeof startUpstream>, browser: Browser, c: Client, page: Page
const errors: string[] = []
const T = 10_000
const see = (l: Locator, text?: string | RegExp) =>
  (text ? l.filter({ hasText: text }) : l).first().waitFor({ timeout: T })

beforeAll(async () => {
  up = startUpstream()
  s = await startServer({ upstream: up.url })
  c = await signIn(s, 'full', 'Writer')
  await connectAll(c)
  await connectLinkedIn(c)
  await connectMastodon(c)
  await connectTelegram(c)
  await connectDiscord(c)
  await c.ok('settings.finishSetup')
  browser = await launch()
  page = await browser.newPage({ viewport: { width: 1280, height: 1600 } })
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.goto(s.base)
  await page.getByRole('button', { name: 'Full', exact: true }).click()
  await page.locator('#code-in').fill(await s.code('full', 'Desk'))
  await page.getByRole('button', { name: 'Unlock workspace' }).click()
  await see(page.getByRole('heading', { name: 'Calendar' }))
})
afterAll(async () => {
  await browser?.close()
  await s.stop()
  void up.stop()
})

/** Saves a draft, opens it in the composer and returns the preview, showing `channel`. */
async function preview(post: Record<string, unknown>, channel: string) {
  const p = await c.ok('posts.save', { action: 'draft', ...post })
  await page.goto(`${s.base}?post=${p.id}`)
  const dialog = page.getByRole('dialog')
  await see(dialog)
  await dialog.getByRole('button', { name: `Preview on ${channel}` }).click()
  return dialog.locator('.pv')
}
const close = () => page.keyboard.press('Escape')

describe('preview a post', () => {
  test('X shows the account and the thread as replies under the post', async () => {
    const pv = await preview(
      {
        channels: ['x', 'facebook'],
        text: 'Big news today #launch',
        thread: ['Part two', 'Part three'],
        firstComment: 'Questions below',
      },
      'X',
    )
    await see(pv, 'Me on X')
    expect(await pv.locator('.pvf-item').allInnerTexts()).toEqual([
      expect.stringContaining('Big news today #launch'),
      expect.stringContaining('Part two'),
      expect.stringContaining('Part three'),
      expect.stringContaining('Questions below'),
    ])
    expect(await pv.locator('.pvf-item').first().innerText()).toContain('@me_x')
    expect(await pv.locator('.pv-link').innerText()).toBe('#launch')
    await close()
  })

  test('“All” shows the post on every channel, one below the other, also the next time', async () => {
    const own = { linkedin: 'In one longer post' }
    const post = { channels: ['x', 'linkedin', 'discord'], text: 'Hello', overrides: own }
    const pv = await preview(post, 'LinkedIn')
    await see(pv, 'In one longer post')
    expect(await pv.count()).toBe(1)
    const all = page.getByRole('dialog').getByRole('button', { name: 'All previews' })
    await all.click()
    await until(async () => (await pv.count()) === 3)
    expect(await page.locator('.pv-on').allInnerTexts()).toEqual([
      expect.stringContaining('X'),
      expect.stringContaining('LinkedIn'),
      expect.stringContaining('Discord'),
    ])
    expect(await pv.locator('.pv-text').allInnerTexts()).toEqual([
      'Hello',
      'In one longer post',
      'Hello',
    ])
    await shot(page, 'preview-on-all')
    await close()
    const [draft] = await c.ok('posts.list', { q: 'In one longer post' })
    await page.goto(`${s.base}?post=${draft.id}`)
    await until(async () => (await pv.count()) === 3)
    // One of them alone again.
    await page.getByRole('dialog').getByRole('button', { name: 'Preview on X' }).click()
    await until(async () => (await pv.count()) === 1)
    expect(await all.getAttribute('aria-pressed')).toBe('false')
    await close()
  })

  test('an address typed without https:// shows as a link where the platform links it', async () => {
    const post = {
      channels: ['bluesky', 'discord'],
      text: 'Docs at wingpost.app/docs or me@mail.com',
    }
    let pv = await preview(post, 'Bluesky')
    await see(pv.locator('.pv-link'))
    expect(await pv.locator('.pv-link').allInnerTexts()).toEqual(['wingpost.app/docs'])
    await close()
    // Discord links only what starts with https://.
    pv = await preview(post, 'Discord')
    await see(pv, 'Docs at wingpost.app/docs')
    expect(await pv.locator('.pv-link').count()).toBe(0)
    await close()
  })

  test('Facebook shows the thread and the first comment as comments by the Page', async () => {
    const pv = await preview(
      {
        channels: ['x', 'facebook'],
        text: 'Big news today',
        thread: ['Part two'],
        firstComment: 'Questions below',
      },
      'Facebook',
    )
    await see(pv, 'My Page')
    expect(await pv.locator('.pvk-bubble').allInnerTexts()).toEqual([
      'My Page\nPart two',
      'My Page\nQuestions below',
    ])
    // A short post with nothing attached shows in large type, as Facebook does.
    expect(await pv.locator('.pv-big').innerText()).toBe('Big news today')
    await close()
  })

  test('Telegram shows the thread joined in one message, and Discord as messages', async () => {
    let pv = await preview(
      { channels: ['telegram', 'discord'], text: 'One', thread: ['Two'] },
      'Telegram',
    )
    await see(pv, 'My channel')
    expect(await pv.locator('.pvt-bubble').count()).toBe(1)
    expect(await pv.locator('.pvt-bubble .pv-text').innerText()).toBe('One\n\nTwo')
    await page.getByRole('dialog').getByRole('button', { name: 'Preview on Discord' }).click()
    pv = page.getByRole('dialog').locator('.pv')
    await see(pv, 'Wingpost')
    expect(await pv.locator('.pv-text').allInnerTexts()).toEqual(['One', 'Two'])
    expect(await pv.innerText()).toContain('9:00 AM') // the post's time, like Discord shows it
    await close()
  })

  test('a long post on LinkedIn is cut with "…more", which opens it', async () => {
    const long = Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of a long story.`).join(' ')
    const pv = await preview({ channels: ['linkedin'], text: long }, 'LinkedIn')
    const more = pv.getByRole('button', { name: '…more' })
    await see(more)
    await more.click()
    expect(await more.count()).toBe(0)
    expect(await pv.locator('.pv-text').innerText()).toBe(long)
    await close()
  })

  test('a link with no photo shows the link card the page asks for', async () => {
    const pv = await preview(
      { channels: ['x', 'telegram'], text: 'Read this https://files.example/article' },
      'X',
    )
    await see(pv.locator('.pvc'), 'Wingpost & you')
    expect(await pv.locator('.pvc').innerText()).toContain('From files.example')
    // The picture comes inline, never from the page's own server.
    expect(await pv.locator('.pvc img').getAttribute('src')).toStartWith('data:image/png;base64,')
    await page.getByRole('dialog').getByRole('button', { name: 'Preview on Telegram' }).click()
    await see(page.getByRole('dialog').locator('.pvc'), 'Self-hosted posting')
    await close()
  })

  test('a link to an article on a plain WordPress shows its picture too', async () => {
    const pv = await preview(
      { channels: ['bluesky'], text: 'Read https://files.example/oat-rye' },
      'Bluesky',
    )
    await see(pv.locator('.pvc'), 'Oat & rye – Ana bakes')
    expect(await pv.locator('.pvc img').getAttribute('src')).toStartWith('data:image/png;base64,')
    await close()
  })

  test('a link to a page that is not there says so under the text, until the page is up', async () => {
    up.fail['files.example/soon'] = { status: 404, body: {}, times: 1000 }
    await preview({ channels: ['x'], text: 'Out soon: https://files.example/soon' }, 'X')
    const hint = page.getByText('There is no page at files.example/soon. Check the link.')
    await see(hint)
    await shot(page, 'no-page')
    // Put up meanwhile: it is looked for again when the person comes back to this tab.
    up.fail['files.example/soon'] = { status: 200, body: {}, times: 1000 }
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
    await gone(hint)
    delete up.fail['files.example/soon']
    await close()
  })

  test('each thread post shows its own link card, and a card shows beside files where the platform shows one', async () => {
    const pv = await preview(
      {
        channels: ['bluesky'],
        text: 'First part, no link',
        thread: ['Second part https://files.example/article'],
      },
      'Bluesky',
    )
    await see(pv.locator('.pvc'), 'Wingpost & you')
    expect(await pv.locator('.pvc').count()).toBe(1)
    await close()
    // Bluesky and Mastodon show a post linked to beside the photo, as a quote.
    const dot = await uploadPng(c, 'beside.png', 'A dot')
    const pv1 = await preview(
      {
        channels: ['bluesky'],
        text: 'So true! https://bsky.app/profile/ana.example/post/3kabc',
        media: [{ id: dot.id }],
      },
      'Bluesky',
    )
    await see(pv1.locator('.pvc'), 'Ana (@ana.example)')
    await close()
    const pv4 = await preview(
      {
        channels: ['mastodon'],
        text: 'So true! https://social.example/@ana/77',
        media: [{ id: dot.id }],
      },
      'Mastodon',
    )
    await see(pv4.locator('.pvc'), 'Ana (@ana@social.example)')
    await close()
    // Discord shows the card beside the photo; Telegram under text too long for a caption.
    const pv2 = await preview(
      {
        channels: ['discord', 'telegram'],
        text: `Read https://files.example/article ${'word '.repeat(250)}`,
        media: [{ id: dot.id }],
      },
      'Discord',
    )
    await see(pv2.locator('.pvc'))
    await page.getByRole('dialog').getByRole('button', { name: 'Preview on Telegram' }).click()
    await see(pv2.locator('.pvc'))
    await close()
    // A page without a title: LinkedIn posts no card for it, so its preview shows none.
    const pv3 = await preview(
      { channels: ['x', 'linkedin'], text: 'See https://files.example/described' },
      'X',
    )
    await see(pv3.locator('.pvc'), 'files.example')
    await page.getByRole('dialog').getByRole('button', { name: 'Preview on LinkedIn' }).click()
    await see(page.getByRole('dialog').locator('.pv-p-linkedin'))
    expect(await pv3.locator('.pvc').count()).toBe(0)
    await close()
  })

  test('photos are laid out as each platform does, and push out the link card', async () => {
    const files = []
    for (let i = 0; i < 6; i++) files.push(await uploadPng(c, `p${i}.png`, `Photo ${i}`))
    const pv = await preview(
      {
        channels: ['x', 'linkedin', 'mastodon'],
        text: 'Six photos https://files.example/article',
        media: files.map((m) => ({ id: m.id })),
      },
      'X',
    )
    // X shows five photos or more side by side, to scroll through, each marked as having alt text.
    await see(pv.locator('.pvm-row img'))
    expect(await pv.locator('.pvm-row img').count()).toBe(6)
    expect(await pv.locator('.pvm-alt').count()).toBe(6)
    expect(await pv.locator('.pvc').count()).toBe(0)
    // LinkedIn shows one big and three small, the last with how many more.
    await page.getByRole('dialog').getByRole('button', { name: 'Preview on LinkedIn' }).click()
    await see(pv.locator('.pvm-n'), '+2')
    expect(await pv.locator('.pvm img').count()).toBe(4)
    // Mastodon takes four.
    await page.getByRole('dialog').getByRole('button', { name: 'Preview on Mastodon' }).click()
    await see(pv.locator('.pvm-alt'))
    expect(await pv.locator('.pvm img').count()).toBe(4)
    await close()
  })

  test('a video goes alone, with a play button, and next to photos on X', async () => {
    const v = await uploadMp4(c)
    const img = await uploadPng(c)
    const pv = await preview(
      { channels: ['bluesky', 'x'], text: 'Watch', media: [{ id: img.id }, { id: v.id }] },
      'Bluesky',
    )
    await see(pv.locator('.pvm video'))
    expect(await pv.locator('.pvm img').count()).toBe(0)
    expect(await pv.locator('.pvm-play').count()).toBe(1)
    // X shows both.
    await page.getByRole('dialog').getByRole('button', { name: 'Preview on X' }).click()
    await see(pv.locator('.pvm img'))
    expect(await pv.locator('.pvm-play').count()).toBe(1)
    await shot(page, 'x-mixed')
    await close()
  })

  test('each account shows its own profile picture, or its first letter when it has none', async () => {
    const chans = await c.ok('channels.list')
    const pic = (id: string) => chans.find((x: any) => x.id === id).picture
    for (const id of ['x', 'bluesky', 'facebook', 'linkedin', 'telegram'])
      expect(pic(id)).toStartWith(`picture/${id}?v=`)
    // A Discord webhook left on Discord's default picture has none of its own.
    expect(pic('discord')).toBeNull()
    // X links a 48 px copy: the 200 px one is kept, as a small WebP that only a signed-in browser gets.
    expect(up.find((x) => x.path === '/avatars/x_200x200.jpg').length).toBeGreaterThan(0)
    const res = await c.fetch(pic('x'))
    expect(res.headers.get('content-type')).toBe('image/webp')
    expect((await res.bytes()).length).toBeLessThan(10_000)
    expect((await fetch(new URL(pic('x'), s.base))).status).toBe(401)
    for (const bad of ['picture/nope', 'picture/%E0']) expect((await c.fetch(bad)).status).toBe(404)

    let pv = await preview({ channels: ['x', 'discord'], text: 'Hello' }, 'X')
    const img = pv.locator('.pv-av img').first()
    await img.waitFor()
    expect(await img.evaluate((e: HTMLImageElement) => e.complete && e.naturalWidth > 0)).toBe(true)
    await close()
    pv = await preview({ channels: ['x', 'discord'], text: 'Hello' }, 'Discord')
    await see(pv.locator('.pv-av'))
    expect(await pv.locator('.pv-av img').count()).toBe(0)
    await close()
  })

  test('a link card follows short links, and reads big pages and older ones', async () => {
    const card = (path: string) => c.ok('posts.linkCard', { url: `https://files.example${path}` })
    // The picture's link is read from the page the short link leads to.
    expect(await card('/short')).toMatchObject({
      title: 'The real article',
      image: expect.stringMatching(/^data:image\/png;base64,/),
    })
    expect((await card('/big')).title).toBe('Big page')
    // Some sites refuse one that does not say who it is.
    expect(up.find((x) => x.path === '/big')[0].headers['user-agent']).toBe('Wingpost')
    expect((await card('/latin')).title).toBe('Café crème brûlée')
    expect((await card('/unquoted')).title).toBe('Unquoted')
    // What a site says to a server in the place of its page is no card: a robot check, a sign-in.
    for (const wall of [
      'Just a moment...',
      'Log into Facebook',
      'Attention Required! | Cloudflare',
      'Client Challenge',
    ]) {
      up.state.feeds['/walled'] = `<title>${wall}</title><meta name="description" content="Wait">`
      expect(await card('/walled')).toBeNull()
    }
    up.state.feeds['/walled'] =
      '<title>CAPTCHA - Wikipedia</title><meta name="description" content="A test">'
    expect(await card('/walled')).toMatchObject({ title: 'CAPTCHA - Wikipedia' })
    up.state.feeds['/walled'] =
      '<title>Just a moment in time</title><meta name="description" content="Rye,&amp;nbsp;oats">'
    expect(await card('/walled')).toMatchObject({
      title: 'Just a moment in time',
      description: 'Rye,\u00A0oats',
    })
    up.state.feeds['/walled'] = '<title>Instagram - Encyclopedia</title>'
    expect((await card('/walled')).title).toBe('Instagram - Encyclopedia')
    // A page of tags that never close is read quickly, so the server never stalls on it.
    up.fail['files.example/hostile'] = { status: 200, body: '<meta '.repeat(50_000) }
    const t = performance.now()
    expect(await card('/hostile')).toBeNull()
    expect(performance.now() - t).toBeLessThan(1500)
  })

  test('a YouTube link shows the video’s title and picture, wherever the server is', async () => {
    const card = (url: string) => c.ok('posts.linkCard', { url })
    up.clear()
    for (const url of ['https://youtu.be/newvideo', 'https://www.youtube.com/shorts/oldvideo'])
      expect(await card(url)).toMatchObject({
        url,
        title: 'Soup & bread',
        description: 'Ana cooks',
        image: expect.stringMatching(/^data:image/),
      })
    // The large picture, or the small one of a video without it.
    expect(up.find((x) => x.host === 'i.ytimg.com').map((x) => x.path)).toEqual([
      '/vi/newvideo/maxresdefault.jpg',
      '/vi/oldvideo/maxresdefault.jpg',
      '/vi/oldvideo/hqdefault.jpg',
    ])
    // It knows no such video: what the page says.
    expect((await card('https://youtu.be/none')).title).toBe('Before you continue to YouTube')
  })

  test('a link card is never read from a private address, nor by a Read session', async () => {
    expect(await c.ok('posts.linkCard', { url: 'https://files.example/to-metadata' })).toBeNull()
    up.clear()
    expect(await c.ok('posts.linkCard', { url: 'https://files.example/to-nat64' })).toBeNull()
    expect(up.find((x) => x.addr.includes('64:ff9b'))).toEqual([])
    const reader = await signIn(s, 'read', 'Reader')
    expect(
      await reader.err('posts.linkCard', { url: 'https://files.example/article' }),
    ).toStartWith('403')
  })

  test('two accounts on one platform are told apart by their pictures in the composer', async () => {
    await c.ok('channels.add', { platform: 'x', app: 'x' })
    await signInOn(c, 'x-2', 'x', 'code-2')
    await page.goto(s.base)
    await page.getByRole('button', { name: 'New post' }).first().click()
    const dialog = page.getByRole('dialog')
    for (const name of ['X (@me_x)', 'X (@second_x)']) {
      const img = dialog.getByRole('button', { name, exact: true }).locator('.chp-acc img')
      await img.waitFor()
      // Shown before it has loaded: wait for the picture itself.
      await until(() => img.evaluate((e: HTMLImageElement) => e.complete && e.naturalWidth > 0))
    }
    // One account on a platform keeps the platform's tile.
    const bluesky = dialog.getByRole('button', { name: 'Bluesky', exact: true })
    expect([
      await bluesky.locator('.tile').count(),
      await bluesky.locator('.chp-acc').count(),
    ]).toEqual([1, 0])
    await close()
    await c.ok('channels.remove', { id: 'x-2' })
  })

  test('on the smallest phone, a long word stays inside every preview', async () => {
    const word = 'y'.repeat(80)
    const file = await uploadPng(c, 'wide.png', '')
    const all = (await c.ok('state')).channels.map((ch: { id: string }) => ch.id)
    const p = await c.ok('posts.save', {
      action: 'draft',
      channels: all,
      text: `A long word ${word}`,
      media: [{ id: file.id, alt: '' }],
    })
    const phone = devices['iPhone SE']
    const ctx = await browser.newContext({ ...phone })
    const small = await ctx.newPage()
    small.on('pageerror', (e) => errors.push(String(e)))
    await small.goto(s.base)
    await small.getByRole('button', { name: 'Full', exact: true }).click()
    await small.locator('#code-in').fill(await s.code('full', 'Phone'))
    await small.getByRole('button', { name: 'Unlock workspace' }).click()
    await see(small.getByRole('heading', { name: 'Calendar' }))
    await small.goto(`${s.base}?post=${p.id}`)
    const tabs = small.getByRole('dialog').getByRole('button', { name: /^Preview on/ })
    await see(tabs)
    expect(await tabs.count()).toBe(all.length)
    for (const tab of await tabs.all()) {
      await tab.click()
      await see(small.locator('.pv'), word)
      const path = (await tab.getAttribute('aria-label'))!
      expect({ path, cut: await cutOff(small, phone.viewport.width) }).toEqual({ path, cut: [] })
    }
    await ctx.close()
  })

  test('no errors in the browser console', () => {
    expect(errors).toEqual([])
  })
})

describe('the preview shows what is sent, and link cards read safely', () => {
  let s: Server, up: ReturnType<typeof startUpstream>, browser: Browser, c: Client, page: Page
  const T = 10_000
  const see = (l: Locator, text?: string | RegExp) =>
    (text ? l.filter({ hasText: text }) : l).first().waitFor({ timeout: T })

  beforeAll(async () => {
    up = startUpstream()
    // A paid X account: it may post up to 25,000 characters.
    up.state.xSubscription = 'Premium'
    s = await startServer({ upstream: up.url })
    c = await signIn(s, 'full', 'Writer')
    await connectAll(c)
    await connectInstagram(c)
    await c.ok('settings.finishSetup')
    browser = await launch()
    page = await browser.newPage({ viewport: { width: 1280, height: 1600 } })
    await page.goto(s.base)
    await page.getByRole('button', { name: 'Full', exact: true }).click()
    await page.locator('#code-in').fill(await s.code('full', 'Desk'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await see(page.getByRole('heading', { name: 'Calendar' }))
  })
  afterAll(async () => {
    await browser?.close()
    await s.stop()
    void up.stop()
  })

  async function preview(post: Record<string, unknown>, channel: string) {
    const p = await c.ok('posts.save', { action: 'draft', ...post })
    await page.goto(`${s.base}?post=${p.id}`)
    const dialog = page.getByRole('dialog')
    await see(dialog)
    await dialog.getByRole('button', { name: `Preview on ${channel}` }).click()
    return dialog.locator('.pv')
  }
  const close = () => page.keyboard.press('Escape')

  describe('preview a post: text', () => {
    test('Bluesky shows linked the same hashtags and mentions its post gets', async () => {
      // The same text as in publish-a-post: Bluesky gets #ship, #café, #2024goals and @ann.bsky.social.
      const text = 'We are #1 (#launch) and #ship. #café! #2024goals (@ann.bsky.social) me@mail.com'
      const pv = await preview({ channels: ['bluesky'], text }, 'Bluesky')
      await see(pv, 'We are')
      expect(await pv.locator('.pv-link').allInnerTexts()).toEqual([
        '#ship',
        '#café',
        '#2024goals',
        '@ann.bsky.social',
      ])
      await close()
    })

    test('on X, a mention at the end of a sentence is linked without its full stop', async () => {
      const pv = await preview({ channels: ['x'], text: 'Thanks @me_x.' }, 'X')
      await see(pv, 'Thanks')
      expect(await pv.locator('.pv-link').allInnerTexts()).toEqual(['@me_x'])
      await close()
    })

    test('a long post from a paid X account is cut with "Show more", as X shows it', async () => {
      const long = Array.from({ length: 30 }, (_, i) => `Sentence ${i + 1} of a long post.`).join(
        ' ',
      )
      const pv = await preview({ channels: ['x'], text: long }, 'X')
      await see(pv, 'Sentence 1 ')
      // It follows the text, not somewhere over the buttons under it.
      const more = (await pv.getByRole('button', { name: /show more/i }).boundingBox())!
      const text = (await pv.locator('.pv-text').first().boundingBox())!
      expect(more.y).toBeGreaterThanOrEqual(text.y)
      expect(more.y + more.height).toBeLessThanOrEqual(text.y + text.height + 2)
      await close()
    })

    test('an Instagram carousel shows one photo at a time, each cut to the shape of the first', async () => {
      const tall = await upload(c, photo(800, 1000), 'tall.png', 'A tower')
      const wide = await upload(c, photo(1200, 800), 'wide.png', 'A beach')
      const pv = await preview(
        { channels: ['instagram'], text: 'Two', media: [{ id: tall.id }, { id: wide.id }] },
        'Instagram',
      )
      const cut = pv.getByText('Instagram cuts every photo to the shape of the first one.')
      await see(cut)
      const shape = async (n: number) => {
        const b = (await pv.locator('.pvi-pics img').nth(n).boundingBox())!
        return b.width / b.height
      }
      await pv.getByRole('button', { name: 'Next photo' }).click()
      await see(pv.getByRole('img', { name: 'Photo 2 of 2' }))
      // A screen reader hears only the one shown.
      await see(pv.getByRole('img', { name: 'A beach' }))
      expect(await pv.getByRole('img', { name: 'A tower' }).count()).toBe(0)
      expect(await pv.locator('.pvi-pics img').nth(1).getAttribute('src')).toContain(wide.path)
      await until(async () => Math.abs((await shape(0)) - 0.8) < 0.02)
      expect(await shape(1)).toBeCloseTo(await shape(0), 2)
      await shot(page, 'preview-carousel')
      // The last one: only the way back is left.
      expect(await pv.getByRole('button', { name: 'Next photo' }).count()).toBe(0)
      // Without the wide one, nothing is cut.
      await page.getByRole('dialog').getByRole('button', { name: 'Remove wide.png' }).click()
      await gone(cut)
      expect(await pv.getByRole('button', { name: 'Photo before' }).count()).toBe(0)
      await close()
    })

    test('a long Instagram caption is cut with "more", as Instagram shows it', async () => {
      const pic = await uploadPng(c, 'ig.png', 'A dot')
      const long = Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of a long caption.`).join(
        ' ',
      )
      const pv = await preview(
        { channels: ['instagram'], text: long, media: [{ id: pic.id }] },
        'Instagram',
      )
      await see(pv, 'Line 1 ')
      await see(pv.getByRole('button', { name: /more/i }))
      await close()
    })
  })

  describe('preview a post: link cards', () => {
    const card = (path: string) => c.ok('posts.linkCard', { url: `https://files.example${path}` })

    test('a link card shows a title with named characters as the page shows it', async () => {
      up.fail['files.example/hunt125a-entities'] = {
        status: 200,
        body: '<html><head><title>Caf&eacute; &middot; Menu &raquo; Paris &copy; 2026</title></head></html>',
      }
      expect((await card('/hunt125a-entities')).title).toBe('Café · Menu » Paris © 2026')
    })

    test('a long description is cut without breaking an emoji in half', async () => {
      up.fail['files.example/hunt125a-emoji'] = {
        status: 200,
        body: `<meta property="og:title" content="Emoji"><meta property="og:description" content="${'a'.repeat(999)}😀 and more">`,
      }
      const got = await card('/hunt125a-emoji')
      expect(got.title).toBe('Emoji')
      expect(got.description.isWellFormed()).toBe(true)
    })

    test('a link card is never read from a private address behind a local NAT64 prefix', async () => {
      // 64:ff9b:1::/48 is the local-use NAT64 prefix (RFC 8215): its last 32 bits are an IPv4 address,
      // here the cloud metadata address 169.254.169.254.
      up.fail['files.example/hunt125a-nat64'] = {
        status: 302,
        body: '',
        headers: { location: 'http://[64:ff9b:1::a9fe:a9fe]/latest/meta-data/' },
      }
      up.clear()
      expect(await card('/hunt125a-nat64')).toBeNull()
      expect(up.find((x) => x.addr.includes('64:ff9b:1'))).toEqual([])
    })
  })

  describe('a link to a page that never finishes', () => {
    let up2: ReturnType<typeof startUpstream>
    let s2: Server
    let c2: Client
    let proxy: ReturnType<typeof Bun.serve>
    beforeAll(async () => {
      up2 = startUpstream()
      // slow.example sends its head at once, then a byte every 200 ms for ever; the rest goes to the mock.
      proxy = Bun.serve({
        port: 0,
        idleTimeout: 0,
        async fetch(req) {
          const u = new URL(req.url)
          if (req.headers.get('x-upstream-host') === 'slow.example') {
            const enc = new TextEncoder()
            return new Response(
              new ReadableStream({
                start(ctl) {
                  ctl.enqueue(enc.encode('<html><head><title>Slow page</title></head><body>'))
                },
                async pull(ctl) {
                  await Bun.sleep(200)
                  ctl.enqueue(enc.encode('x'))
                },
              }),
              { headers: { 'content-type': 'text/html' } },
            )
          }
          const res = await fetch(new URL(u.pathname + u.search, up2.url), {
            method: req.method,
            headers: req.headers,
            body: ['GET', 'HEAD'].includes(req.method) ? undefined : await req.arrayBuffer(),
            redirect: 'manual',
          })
          return new Response(res.body, { status: res.status, headers: res.headers })
        },
      })
      s2 = await startServer({ upstream: `http://127.0.0.1:${proxy.port}` })
      c2 = await signIn(s2, 'full', 'Writer')
      await connectAll(c2)
    })
    afterAll(async () => {
      await s2.stop()
      void up2.stop()
      void proxy.stop(true)
    })
    const within = <T>(ms: number, p: Promise<T>) =>
      Promise.race([
        p.then((v) => ({ done: true, v })),
        Bun.sleep(ms).then(() => ({ done: false, v: undefined })),
      ])

    test('the preview gets an answer for a link to a page that keeps sending', async () => {
      // Through the same proxy, an ordinary page answers at once.
      expect(
        (await c2.ok('posts.linkCard', { url: 'https://files.example/article' })).title,
      ).toContain('Wingpost')
      const r = await within(15_000, c2.ok('posts.linkCard', { url: 'https://slow.example/page' }))
      expect(r.v?.title).toBe('Slow page')
    })

    test('a Bluesky post with a link to a page that keeps sending still goes out', async () => {
      // Through the same proxy, a post with an ordinary link goes out at once.
      const ok = await c2.ok('posts.save', {
        channels: ['bluesky'],
        text: 'Read https://files.example/article',
        action: 'now',
      })
      await waitForPost(c2, ok.id, 'published')
      const p = await c2.ok('posts.save', {
        channels: ['bluesky'],
        text: 'Read https://slow.example/post',
        action: 'now',
      })
      const r = await within(
        20_000,
        waitForPost(c2, p.id, 'published').catch(() => null),
      )
      expect(r.done && r.v).toBeTruthy()
    })
  })
})
