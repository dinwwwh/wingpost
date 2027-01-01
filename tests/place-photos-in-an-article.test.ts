// Photos between the words of an article, where the person wants them, instead of around the words.
import { beforeAll, describe, expect, test } from 'bun:test'

import { nsecEncode } from 'nostr-tools/nip19'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectBlogger,
  connectMicropub,
  connectWordPressCom,
  photo,
  signIn,
  upload,
  waitForPost,
} from './harness'
import { GHOST_KEY, nostrKey } from './upstream'

openBrowser()

/** What an article shows, in order: its words, and its photos by what they show. */
const order = (content: string) =>
  Array.from(
    content.matchAll(/Is hot|And big|And small|photo \d\]|\b(?:Door|Oven|Shelf)\b/g),
    ([x]) => x,
  )
const articles: Record<string, () => string> = {
  'wordpress-com': () => up.state.wp.posts.at(-1).content.raw,
  'ghost': () => up.state.gh.posts.at(-1).html,
  'blogger': () => up.state.bl.posts.at(-1).content,
  'micropub': () => up.state.mp.posts.at(-1).content[0],
  'devto': () => up.state.dev.articles.at(-1).body_markdown,
  'nostr': () => up.state.nostr.events.findLast((e) => e.kind === 30023)!.content,
  'listmonk': () => up.state.lm.campaigns.at(-1).body,
  'buttondown': () => up.state.bd.emails.at(-1).body,
}
const blogs = Object.keys(articles).slice(0, 6)

let c: Client
let photos: { id: string }[]
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
  await c.ok('settings.savePublicUrl', { url: 'https://post.example' })
  await connectAll(c)
  up.state.bl.blogs = [{ id: '11', name: 'Rye diary', url: 'http://rye.blogspot.com/' }]
  await connectBlogger(c)
  await connectMicropub(c)
  await connectWordPressCom(c)
  for (const [platform, keys] of Object.entries({
    ghost: { site: 'ghost.example', adminKey: GHOST_KEY },
    devto: { apiKey: 'dev-key' },
    nostr: { privateKey: nsecEncode(nostrKey('ana')) },
    listmonk: { server: 'https://lists.example', username: 'wingpost', token: 'lm-token' },
    buttondown: { apiKey: 'bd-key' },
  })) {
    await c.ok('channels.add', { platform })
    await c.ok('channels.saveKeys', { id: platform, keys })
    expect(await c.ok('channels.test', { id: platform })).not.toHaveProperty('error')
  }
  photos = [
    await upload(c, photo(40, 30), 'door.png', 'Door'),
    await upload(c, photo(40, 30), 'oven.png', 'Oven'),
    await upload(c, photo(40, 30), 'shelf.png', 'Shelf'),
  ]
})
const save = (text: string, channels: string[], more: object = {}) =>
  c.ok('posts.save', { channels, text, media: photos, action: 'now', asArticle: true, ...more })

describe('a photo between the words of an article', () => {
  test('stands where the text says it, on every blog and in every email', async () => {
    const { id } = await save(
      'Our oven\n\nIs hot\n[photo 2]\nAnd big\n\n#bread',
      Object.keys(articles),
    )
    await waitForPost(c, id, 'published')
    for (const [name, article] of Object.entries(articles)) {
      // The first photo is the cover, which some blogs keep apart from the words.
      const shown = order(article())
      expect([name, shown.filter((x) => x !== 'Door')]).toEqual([
        name,
        ['Is hot', 'Oven', 'And big', 'Shelf'],
      ])
      expect([0, -1]).toContain(shown.indexOf('Door'))
    }
    // dev.to and Blogger show it from here.
    for (const name of ['devto', 'blogger']) {
      const [, path] = /https:\/\/post\.example\/(media\/[^)"]+photo=2)/.exec(articles[name]())!
      const res = await fetch(s.base + path.replaceAll('&amp;', '&'))
      expect(res.headers.get('content-type')).toBe('image/jpeg')
    }
    // It stays there when the words change, or follows where they place it now.
    const text = 'Our oven\n\nIs hot\n\nAnd small\n\n[photo 2]\n\n#bread'
    expect(await c.ok('posts.reword', { id, channels: blogs, text })).toMatchObject({ failed: [] })
    for (const name of blogs)
      expect([name, order(articles[name]()).filter((x) => x !== 'Door')]).toEqual([
        name,
        ['Is hot', 'And small', 'Oven', 'Shelf'],
      ])
    await c.ok('posts.reword', { id, channels: blogs, text: text.replace('small', 'big') })
    for (const name of blogs)
      expect([name, order(articles[name]()).filter((x) => x !== 'Door')]).toEqual([
        name,
        ['Is hot', 'And big', 'Oven', 'Shelf'],
      ])
  })

  test('also in an article on X, while a post shows its photos as ever', async () => {
    const { id } = await save('Our oven\n\nIs hot\n[photo 1]\nAnd big', ['x', 'bluesky'])
    await waitForPost(c, id, 'published')
    const { content_state: content, cover_media } = [...up.state.xArticles.values()].at(-1)
    const said = (media: string) => up.state.xMedia[media].alt
    expect(said(cover_media.media_id)).toBe('Oven')
    expect(
      content.blocks.map(
        (b: any) =>
          b.text.trim() ||
          said(content.entities[b.entity_ranges[0].key].value.data.media_items[0].media_id),
      ),
    ).toEqual(['Is hot', 'Door', 'And big', 'Shelf'])
    const sent = up.find((x) => x.path.endsWith('createRecord')).at(-1)!
    expect(sent.body.record.text).toBe('Our oven\n\nIs hot\nAnd big')
    expect(sent.body.record.embed.images).toHaveLength(3)
  })

  test('above the title it opens the article', async () => {
    const { id } = await save('[photo 3]\nThe shelf\n\nIs hot', ['ghost'])
    await waitForPost(c, id, 'published')
    const there = up.state.gh.posts.find((x: any) => x.title === 'The shelf')
    expect(order(there.html)).toEqual(['Shelf', 'Is hot', 'Oven'])
  })

  test('a photo that is not there is said before it goes out', async () => {
    expect(
      await c.err('posts.save', {
        channels: ['ghost'],
        text: 'Our oven\n\n[photo 4]',
        media: photos,
        action: 'now',
      }),
    ).toContain('The text says [photo 4], but the post has no such photo.')
  })

  test('is put there with a button, and moves along with its photo', async () => {
    const { id } = await c.ok('posts.save', {
      channels: ['ghost'],
      text: 'Our oven\n\nIs hot\n\nAnd big',
      media: photos,
      action: 'draft',
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}?post=${id}`)
    const box = page.locator('#cm-text')
    await box.click()
    await box.press('ControlOrMeta+Home')
    await box.press('ArrowDown')
    await box.press('ArrowDown')
    await page.getByRole('button', { name: 'Show oven.png between the words' }).click()
    expect(await box.inputValue()).toBe('Our oven\n\nIs hot\n\n[photo 2]\n\nAnd big')
    const shown = page.locator('.pv-html')
    await see(shown, 'And big')
    expect(await shown.locator('img').getAttribute('alt')).toBe('Oven')
    expect(await page.locator('.pv-article img').count()).toBe(3)
    await shot(page, 'photo-in-article')
    await page.getByRole('button', { name: 'Move oven.png earlier' }).click()
    expect(await box.inputValue()).toBe('Our oven\n\nIs hot\n\n[photo 1]\n\nAnd big')
    await page.getByRole('button', { name: 'Remove door.png' }).click()
    expect(await box.inputValue()).toContain('[photo 1]')
    await page.getByRole('button', { name: 'Show oven.png between the words' }).click()
    expect(await box.inputValue()).toBe('Our oven\n\nIs hot\n\nAnd big')
    await page.close()
  })
})
