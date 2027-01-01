// New articles of a blog become drafts, posts in the queue, or posts right away.
import { beforeEach, describe, expect, test } from 'bun:test'

import { browser, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagram,
  phoneKeys,
  photo,
  serverDb,
  signIn,
  until,
  waitForPost,
} from './harness'

openBrowser()

const FEED = 'https://files.example/feed.xml'
let c: Client
beforeEach(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  for (const p of await posts()) await c.ok('posts.remove', { id: p.id })
  for (const f of await c.ok('feeds.list')) await c.ok('feeds.remove', { id: f.id })
  up.state.feeds = {}
})
const posts = (): Promise<any[]> => c.ok('posts.list', {})
const texts = async () => (await posts()).map((p): string => p.text).toSorted()

type Item = { n: number | string; title?: string; days?: number; link?: string; more?: string }
const item = ({
  n,
  title = `Article ${n}`,
  days = 0,
  link = `https://blog.example/${n}`,
  more = '',
}: Item) =>
  `<item><title>${title}</title><link>${link}</link><guid isPermaLink="false">id-${n}</guid>
  <pubDate>${new Date(Date.now() - days * 86400_000).toUTCString()}</pubDate>${more}</item>`
const rss = (...items: Item[]) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><title>Ana&#8217;s notes</title><link>https://blog.example</link>${items.map(item).join('')}</channel></rss>`

/** The 30 minutes until the next look are over; waits until it is done. */
async function look() {
  const db = serverDb(s)
  try {
    expect(
      db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'feeds' AND status = 'pending'").changes,
    ).toBe(1)
    const next = db.query(
      "SELECT 1 FROM jobs WHERE kind = 'feeds' AND status = 'pending' AND run_at > ?",
    )
    await until(async () => !!next.get(Date.now()))
  } finally {
    db.close()
  }
}
const follow = (url = FEED, more = {}) =>
  c.ok('feeds.add', {
    url,
    channels: ['x', 'bluesky'],
    become: 'draft',
    text: '{title}\n\n{link}',
    ...more,
  })

describe('new articles from a blog', () => {
  test('the blog is added by its address, and each new article becomes one draft', async () => {
    up.state.feeds['/blog/feed'] = rss({ n: 1, title: 'Hello world' })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
    await login(page, 'full', 'Notebook')
    await page.goto(`${s.base}/settings/planning`)
    await page.getByRole('button', { name: 'Add a source' }).click()
    const blog = page.getByLabel('Address of the blog, shop, channel, project or feed')
    await blog.fill('files.example/dot.png')
    await page.getByRole('checkbox', { name: 'Bluesky' }).check()
    const add = page.getByRole('button', { name: 'Add', exact: true })
    await add.click()
    await see(page.locator('.toast'), 'No feed found there')
    await blog.fill('files.example/blog')
    await shot(page, 'blog-new')
    await add.click()
    await see(page.locator('.feed'), 'Ana’s notes')
    await see(page.locator('.feed'), 'As drafts. Newest now: Hello world')
    await shot(page, 'blog')

    // What it had already is no news.
    await look()
    expect(await texts()).toEqual([])

    up.state.feeds['/blog/feed'] = rss(
      { n: 3, title: 'Tom &amp;amp; Ana&amp;#8217;s <![CDATA[<em>best</em> bread]]>' },
      { n: 2 },
      { n: 1, title: 'Hello world' },
    )
    const phone = phoneKeys()
    await c.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
    up.clear()
    await look()
    const drafts = await posts()
    expect(await texts()).toEqual([
      'Article 2\n\nhttps://blog.example/2',
      'Tom & Ana’s best bread\n\nhttps://blog.example/3',
    ])
    expect(drafts[0]).toMatchObject({ status: 'draft', channels: ['bluesky'], scheduledAt: null })
    const [sent] = await until(async () => {
      const x = up.find((x) => x.path === '/phone')
      return x.length > 0 && x
    })
    expect(phone.read(sent.body)).toMatchObject({ title: 'Ana’s notes wrote 2 drafts' })
    const [entry] = await c.ok('audit.list', { action: 'post.draft' })
    expect(entry).toMatchObject({ actor: 'System' })

    // Never twice: not the next time, with its title or its id changed, nor back after a while.
    await look()
    up.state.feeds['/blog/feed'] = rss({ n: 3, title: 'Tom and Ana' }, { n: 1 })
    await look()
    up.state.feeds['/blog/feed'] = rss({ n: 2 }).replace('id-2', 'https://blog.example/?p=2')
    await look()
    expect(await texts()).toHaveLength(2)

    // Removed, its posts are kept and no more come.
    await page.reload()
    await page.getByRole('button', { name: 'Edit Ana’s notes' }).click()
    const remove = page.locator('.grp-edit .danger')
    await remove.click()
    await remove.press('Enter')
    await see(page.locator('.toast'), 'Its posts are kept')
    const [said] = await c.ok('audit.list', { action: 'settings.feeds' })
    expect(said.summary).toBe('Stopped making posts from Ana’s notes')
    up.state.feeds['/blog/feed'] = rss({ n: 4 })
    await look()
    expect(await texts()).toHaveLength(2)
  })

  test('the last ten articles it has can become drafts too, also when new ones go out by themselves', async () => {
    up.state.feeds['/blog/feed'] = rss(
      ...Array.from({ length: 12 }, (_, i) => ({ n: 112 - i, title: `Old ${12 - i}` })),
    )
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
    await login(page, 'full', 'Tablet')
    // From a queue with nothing in it.
    await page.goto(`${s.base}/queue`)
    await page.getByRole('button', { name: 'make some from your blog' }).click()
    const address = page.getByLabel('Address of the blog, shop, channel, project or feed')
    await see(page.getByRole('heading', { name: 'Posts from elsewhere' }))
    expect(await address.evaluate((el) => el === document.activeElement)).toBe(true)
    await shot(page, 'blog-from-queue')
    await address.fill('files.example/blog')
    await page.getByRole('checkbox', { name: 'Bluesky' }).check()
    await page.getByRole('button', { name: 'Posts right away' }).click()
    await page.getByRole('switch', { name: 'Also make drafts of the last 10 articles' }).click()
    await shot(page, 'blog-past')
    await page.getByRole('button', { name: 'Add', exact: true }).click()
    await see(page.locator('.toast'), 'Its last articles will be under Drafts in a moment')
    await until(async () => (await posts()).length === 10)
    expect((await posts()).map((p: any) => p.text.split('\n')[0])).toEqual(
      Array.from({ length: 10 }, (_, i) => `Old ${i + 3}`),
    )
    expect((await posts()).every((p: any) => p.status === 'draft')).toBe(true)
    // Once: the next look finds only what is new.
    up.state.feeds['/blog/feed'] = rss({ n: 113, title: 'Brand new' }, { n: 112, title: 'Old 12' })
    await look()
    expect((await posts()).slice(10)).toMatchObject([
      { text: expect.stringContaining('Brand new') },
    ])
    const { id } = (await posts())[10]
    await waitForPost(c, id, 'published')
    await page.close()
  })

  test('an article you posted on your own website from here goes only to channels it is not on yet', async () => {
    up.state.feeds['/feed.xml'] = rss({ n: 0 })
    await follow(FEED, { become: 'now' })
    await c.ok('channels.add', { platform: 'wordpress' })
    const keys = { site: 'blog.example', username: 'ana', appPassword: 'abcdEFGHijklMNOPqrstUVWX' }
    await c.ok('channels.saveKeys', { id: 'wordpress', keys })
    await c.ok('channels.test', { id: 'wordpress' })
    const send = async (text: string, channels: string[]) => {
      const { id } = await c.ok('posts.save', { channels, text, action: 'now' })
      const { targets }: any = await waitForPost(c, id, 'published')
      return targets.find((t: any) => t.channelId === 'wordpress').remoteUrl
    }
    const both = await send('Rye\n\nNew', ['wordpress', 'x', 'bluesky'])
    const one = await send('Oats\n\nNew', ['wordpress', 'x'])
    up.state.feeds['/feed.xml'] = rss(
      { n: 2, title: 'Oats', link: one },
      { n: 1, title: 'Rye', link: both },
    )
    await look()
    const fromFeed = (await posts()).filter((p) => p.text.includes('?p='))
    expect(fromFeed.map((p) => [p.text, p.channels])).toEqual([[`Oats\n\n${one}`, ['bluesky']]])
  })

  test('a post can have the start of the article and its categories as hashtags', async () => {
    const text = '{title}\n\n{summary}\n\n{tags}\n\n{link}'
    up.state.feeds['/feed.xml'] = rss({ n: 1 })
    await follow(FEED, { text })
    const long = `<p>First, the <b>flour</b>.</p><p>${'Then you wait. '.repeat(20)}</p>`
    const cats = [
      'Sour dough',
      'bread',
      'Bread',
      'Uncategorized',
      '2026',
      'R&amp;D',
      'Crème brûlée',
    ]
    up.state.feeds['/feed.xml'] = rss(
      {
        n: 4,
        title: 'Rye',
        more: `<description><![CDATA[${long}]]></description>${cats.map((x) => `<category>${x}</category>`).join('')}`,
      },
      {
        n: 3,
        title: 'Spelt',
        more: '<description><![CDATA[<p>All about spelt [&#8230;]</p> <p>The post <a href="/3">Spelt</a> appeared first on <a href="/">Notes</a>.</p>]]></description>',
      },
      { n: 2, title: 'Oats' },
      { n: 1 },
    )
    await look()
    const of = async (title: string) =>
      (await texts()).find((x) => x.startsWith(title))!.split('\n\n')
    const [, start, tags, link] = await of('Rye')
    expect(start).toMatch(/^First, the flour\. Then you wait\. .* wait\.? ?(Then|you)?…$/)
    expect(start.length).toBeLessThanOrEqual(201)
    expect(tags).toBe('#SourDough #Bread #RD #CrèmeBrûlée')
    expect(link).toBe('https://blog.example/4')
    expect(await of('Spelt')).toEqual(['Spelt', 'All about spelt…', 'https://blog.example/3'])
    expect(await of('Oats')).toEqual(['Oats', 'https://blog.example/2'])
    // What the site says under each is no start of it, nor the title again, nor the link to the rest.
    const plug = 'Like this? Become a member.'
    up.state.feeds['/feed.xml'] = rss(
      // These only look like it.
      {
        n: 14,
        title: 'New York',
        more: `<description>New York City eats rye. ${plug} New York was written in Hue. Keep reading for ten minutes every day.</description>`,
      },
      {
        n: 13,
        title: 'Barley',
        more: `<description>Barley: Our oldest grain. ${plug} Barley was written in Hue.</description>`,
      },
      {
        n: 12,
        title: 'Emmer',
        more: `<description>Nutty and dark.… Read more</description>`,
      },
      {
        n: 10,
        title: 'Khorasan',
        more: `<description>Big and gold. ${plug} Khorasan was written in Hue.</description>`,
      },
      {
        n: 9,
        title: 'Sorghum',
        more: `<content:encoded><![CDATA[<h3>Sorghum</h3><figure><img src="/a.jpg"><figcaption>By Ana</figcaption></figure><p>It needs no gluten.</p><style>${'.a { color: red }'.repeat(2000)}</style>]]></content:encoded>`,
      },
    )
    await look()
    expect((await of('New York'))[1]).toBe(
      'New York City eats rye. Keep reading for ten minutes every day.',
    )
    expect((await of('Barley'))[1]).toBe('Our oldest grain.')
    expect((await of('Emmer'))[1]).toBe('Nutty and dark.…')
    expect((await of('Khorasan'))[1]).toBe('Big and gold.')
    expect((await of('Sorghum'))[1]).toBe('It needs no gluten.')
    // A feed with signs that only HTML knows, or an "&" alone, is read as browsers do.
    up.state.feeds['/feed.xml'] = rss({
      n: 5,
      title: 'Millet &bull; Teff & more',
      link: 'https://blog.example/?a=1&utm_source=rss&b=2&source=rss-9--2',
      more: '<description><![CDATA[...]]></description>',
    })
    await look()
    expect(await of('Millet')).toEqual(['Millet • Teff & more', 'https://blog.example/?a=1&b=2'])
    // The next page of an article is not the line under it.
    up.state.feeds['/feed.xml'] = rss({
      n: 6,
      title: 'Fonio',
      more: '<description><![CDATA[<p>Tiny grain.</p><p>Read <a href="https://blog.example/6?page=2">how to cook it</a>.</p>]]></description>',
    })
    await look()
    expect((await of('Fonio'))[1]).toContain('how to cook it')
    // Atom has the category as an attribute.
    up.state.feeds['/feed.xml'] =
      `<feed xmlns="http://www.w3.org/2005/Atom"><title>N</title><entry><id>a9</id><title>Corn</title><link href="https://blog.example/9"/><updated>${new Date().toISOString()}</updated><category term="corn-bread" label="Corn bread"/><category term="maize"/><summary>Yellow.</summary></entry></feed>`
    await look()
    expect(await of('Corn')).toEqual([
      'Corn',
      'Yellow.',
      '#CornBread #maize',
      'https://blog.example/9',
    ])
  })

  test('its posts say what you like around the title and link, and all can be changed later', async () => {
    up.state.feeds['/feed.xml'] = rss({ n: 1 })
    await follow()
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
    await login(page, 'full', 'Text')
    await page.goto(`${s.base}/settings/planning`)
    await page.getByRole('button', { name: 'Edit Ana’s notes' }).click()
    const text = page.getByLabel('Text of each post')
    expect(await text.inputValue()).toBe('{title}\n\n{link}')
    await text.fill('New on the blog')
    const save = page.locator('.feed ~ form').getByRole('button', { name: 'Save' })
    await save.click()
    await see(page.locator('.toast'), 'Keep {title} or {link} in the text.')
    await text.fill('New on the blog: {title}!\n{link} #bread {date}')
    await page.getByRole('checkbox', { name: 'Bluesky' }).uncheck()
    await page.getByText('Posts in the queue').click()
    await shot(page, 'blog-edit')
    await save.click()
    await see(page.locator('.feed'), 'To the queue')

    // What it had before the change is still no news, and its words are never taken as {link}.
    up.state.feeds['/feed.xml'] = rss({ n: 2, title: '{link} for $&amp;1' }, { n: 1 })
    await look()
    const all = await posts()
    expect(all.map((p) => p.text)).toEqual([
      'New on the blog: {link} for $&1!\nhttps://blog.example/2 #bread {date}',
    ])
    expect(all[0]).toMatchObject({ status: 'scheduled', channels: ['x'] })
    const [said] = await c.ok('audit.list', { action: 'settings.feeds' })
    expect(said.summary).toBe('New articles from Ana’s notes go to the queue for X')
  })

  test('articles go to the queue when asked; one that cannot go out waits as a draft', async () => {
    up.state.feeds['/feed.xml'] = rss()
    await follow(FEED, { become: 'queue' })
    up.state.feeds['/feed.xml'] = rss(
      { n: 1 },
      { n: 2, title: 'Long '.repeat(70).trim() },
      { n: 3, days: 1 },
    )
    await look()
    const all = await posts()
    const by = (n: number) => all.find((p) => p.text.endsWith(`/${n}`))
    expect(by(2).status).toBe('draft')
    expect([by(1).status, by(3).status]).toEqual(['scheduled', 'scheduled'])
    // The one written first goes out first.
    expect(+new Date(by(3).scheduledAt)).toBeLessThan(+new Date(by(1).scheduledAt))
    // A channel removed since is left out.
    await c.ok('channels.remove', { id: 'bluesky' })
    up.state.feeds['/feed.xml'] = rss({ n: 4 }, { n: 1 })
    await look()
    const last = (await posts()).find((p) => p.text.endsWith('/4'))
    expect(last).toMatchObject({ status: 'scheduled', channels: ['x'] })
    const said = await c.ok('audit.list', { action: 'settings.*' })
    expect(said[0].summary).toBe('New articles from Ana’s notes go to the queue for X and Bluesky')
    // One added before articles could go out right away was saved in other words.
    const db = serverDb(s)
    db.run(`UPDATE settings SET value = replace(value, '"become":"queue"', '"queue":true')`)
    db.close()
    expect(await c.ok('feeds.list')).toMatchObject([{ become: 'queue' }])
  })

  test('its posts get the labels you give it, and the posting times kept for them', async () => {
    await c.ok('settings.saveGeneral', { timezone: 'UTC' })
    await c.ok('channels.setPostingTimes', { id: 'x', times: ['09:00', '15:00 #Blog'] })
    up.state.feeds['/feed.xml'] = rss()
    await follow(FEED, { become: 'queue', channels: ['x'] })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
    await login(page, 'full', 'Labels')
    await page.goto(`${s.base}/settings/planning`)
    await page.getByRole('button', { name: 'Edit Ana’s notes' }).click()
    const form = page.locator('.feed ~ form')
    // The label a posting time is kept for is offered.
    await form.getByRole('button', { name: 'Blog', exact: true }).click()
    await shot(page, 'blog-labels')
    await form.getByRole('button', { name: 'Save' }).click()
    await gone(form)
    expect(await c.ok('feeds.list')).toMatchObject([{ labels: ['Blog'] }])
    up.state.feeds['/feed.xml'] = rss({ n: 1 })
    await look()
    const [p] = await posts()
    expect(p).toMatchObject({ status: 'scheduled', labels: ['Blog'] })
    expect(new Date(p.scheduledAt).toISOString()).toContain('T15:00')
    // A window open since before labels does not take them off.
    const [{ id }] = await c.ok('feeds.list')
    await c.ok('feeds.change', { id, channels: ['x'], become: 'draft', text: '{title} {link}' })
    expect(await c.ok('feeds.list')).toMatchObject([{ become: 'draft', labels: ['Blog'] }])
    await c.ok('channels.setPostingTimes', { id: 'x', times: [] })
    await page.close()
  })

  test('articles go out right away when asked, but not while the queue is paused', async () => {
    up.state.feeds['/feed.xml'] = rss()
    await follow()
    const page = track(await browser.newPage({ viewport: { width: 390, height: 844 } }))
    await login(page, 'full', 'Phone')
    await page.goto(`${s.base}/settings/planning`)
    await page.getByRole('button', { name: 'Edit Ana’s notes' }).click()
    await page.getByRole('button', { name: 'Posts right away' }).click()
    await shot(page, 'blog-right-away-phone')
    await page.locator('.grp-edit').getByRole('button', { name: 'Save' }).click()
    await see(page.locator('.feed'), 'Right away')
    up.state.feeds['/feed.xml'] = rss({ n: 1 })
    await look()
    await until(async () => (await posts())[0]?.status === 'published')
    await c.ok('settings.setQueuePaused', { paused: true })
    up.state.feeds['/feed.xml'] = rss({ n: 2 }, { n: 1 })
    await look()
    const held = (await posts()).find((p) => p.text.endsWith('/2'))
    expect(held.status).toBe('scheduled')
    await c.ok('settings.setQueuePaused', { paused: false, held: 'now' })
    await waitForPost(c, held.id, 'published')
  })

  test('posts for Instagram get the picture of their article; without one they wait as drafts', async () => {
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    await connectInstagram(c)
    up.state.heroPicture = new Blob([photo(1200, 630)], { type: 'image/png' })
    up.state.feeds['/feed.xml'] = rss()
    await follow()
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
    await login(page, 'full', 'Notebook')
    await page.goto(`${s.base}/settings/planning`)
    await page.getByRole('button', { name: 'Edit Ana’s notes' }).click()
    await page.getByRole('checkbox', { name: 'Instagram' }).check()
    await see(
      page.locator('.grp-edit'),
      'Instagram needs a photo, so each post gets the picture of its article.',
    )
    await page.getByRole('button', { name: 'Posts in the queue' }).click()
    await shot(page, 'blog-instagram')
    await page.locator('.grp-edit').getByRole('button', { name: 'Save' }).click()
    await see(page.locator('.toast'), 'Saved for the articles to come')

    const link = 'https://files.example'
    up.state.feeds['/feed.xml'] = rss(
      { n: 1, title: 'Hills', link: `${link}/hero` },
      { n: 2, title: 'Words', link: `${link}/described` },
      // A page that cannot be had: then the picture that the blog's own list has.
      {
        n: 3,
        title: 'Rivers',
        link: `${link}/gone-1`,
        more: `<enclosure url="${link}/dot.png" length="0" type="image/png"/>`,
      },
      {
        n: 4,
        title: 'Seas',
        link: `${link}/gone-2`,
        more: `<description><![CDATA[<img src="${link}/counts-you.gif" width="1" height="1"> The sea. <img src="${link}/dot.png">]]></description>`,
      },
    )
    await look()
    const all = await posts()
    const by = (word: string) => all.find((p) => p.text.startsWith(word))
    expect(by('Hills')).toMatchObject({ status: 'scheduled', media: [{ alt: 'Hills' }] })
    expect(by('Words')).toMatchObject({ status: 'draft', media: [] })
    expect(by('Rivers')).toMatchObject({ media: [{ alt: 'Rivers' }] })
    expect(by('Seas')).toMatchObject({ media: [{ alt: 'Seas' }] })
    const { length } = (await c.ok('media.list', {})).items
    // A blog for channels that show the link's own picture adds nothing to the library.
    const [f] = await c.ok('feeds.list')
    await c.ok('feeds.change', { id: f.id, channels: ['x'], become: 'draft', text: f.text })
    up.state.feeds['/feed.xml'] = rss({ n: 5, title: 'Lakes', link: `${link}/hero` })
    await look()
    expect((await posts()).find((p) => p.text.startsWith('Lakes')).media).toEqual([])
    expect((await c.ok('media.list', {})).items).toHaveLength(length)
    await c.ok('settings.savePublicUrl', { url: s.base })
  })

  test('each new product in your shop on Shopify, Etsy or WooCommerce becomes a post with its picture and price', async () => {
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    await connectInstagram(c)
    up.state.heroPicture = new Blob([photo(1200, 1200)], { type: 'image/png' })
    const pic = 'https://files.example/hero.png'
    const ring = (id: number, title: string) => ({
      id,
      title,
      handle: title.toLowerCase(),
      body_html: '<p>Made <b>by hand</b>.</p>',
      product_type: 'Rings',
      published_at: new Date().toISOString(),
      images: [{ src: pic }],
    })
    const feed = (name: string) =>
      `<link rel="alternate" type="application/rss+xml" href="${name}">`
    const sold = (...products: { n: number; title: string }[]) =>
      rss(
        ...products.map(({ n, title }) => ({
          n,
          title: `${title} by AnasRings`,
          link: `https://www.etsy.com/listing/${n}/ring?ref=rss`,
          more: `<description>&lt;img src="${pic}"&gt;&lt;p class="price"&gt;1,290.50 USD&lt;/p&gt;Silver</description>`,
        })),
      )
    Object.assign(up.state.feeds, {
      '/collections/rings': '<script src="https://cdn.shopify.com/a.js"></script>',
      '/collections/rings/products.json': JSON.stringify({ products: [ring(1, 'Moon')] }),
      '/shop/AnasRings/rss': sold({ n: 4_700_000_001, title: 'Star' }),
      '/shop/': feed('/feed/') + feed('/comments/feed/') + feed('/shop/feed/'),
      '/feed/': rss({ n: 20, title: 'How we work' }),
      '/shop/feed/': rss({ n: 21, title: 'Sun' }),
      '/products/comet':
        '<html lang="de-DE"><meta property="og:price:amount" content="1.290,50"><meta property="og:price:currency" content="EUR">',
      '/products/dusk':
        '<html lang="vi"><script type="application/ld+json">{"offers":{"price":"299.000","priceCurrency":"VND"}}</script>',
      // An article names the feed of its comments.
      '/how-we-work/': feed('/feed/') + feed('/how-we-work/feed/'),
      '/how-we-work/feed/': rss({
        n: 30,
        title: 'By: Bo',
        link: 'https://files.example/a#comment-1',
      }),
    })
    const text = '{title}: {summary}\n{price}\n{link}'
    const more = { channels: ['instagram'], become: 'queue', text }
    for (const at of ['files.example/collections/rings', 'www.etsy.com/shop/AnasRings'])
      await follow(at, more)
    await follow('files.example/shop/', more)
    await follow('files.example/how-we-work/', more)
    // A category with nothing in it yet.
    up.state.feeds['/new/'] = feed('/feed/') + feed('/new/feed/')
    up.state.feeds['/new/feed/'] = rss().replace('<title>', '<language>en</language><title>')
    await follow('files.example/new/', more)
    const urls = (await c.ok<any[]>('feeds.list')).map((f): string => f.url)
    expect(urls.toSorted()).toEqual([
      'https://files.example/collections/rings/products.json?limit=250',
      'https://files.example/feed/',
      'https://files.example/new/feed/',
      'https://files.example/shop/feed/',
      'https://www.etsy.com/shop/AnasRings/rss',
    ])

    // A shop gives 250 at a time, in an order it does not tell.
    const many = Array.from({ length: 248 }, (_, i) => ({
      ...ring(100 + i, `Old ${i}`),
      published_at: '2020-01-01',
    }))
    up.state.feeds['/collections/rings/products.json?page=2'] = JSON.stringify({
      products: [ring(3, 'Dusk')],
    })
    up.state.feeds['/collections/rings/products.json'] = JSON.stringify({
      products: [ring(1, 'Moon'), ring(2, 'Comet'), ...many],
    })
    // On Etsy each sale puts an old product first again: that one is not new.
    up.state.feeds['/shop/AnasRings/rss'] = sold(
      { n: 4_690_000_000, title: 'Long sold' },
      { n: 4_700_000_002, title: 'Orbit' },
    )
    await look()
    const made = (await posts()).toSorted((a, b) => a.text.localeCompare(b.text))
    expect(made.map((p) => [p.text, p.status, p.media.length])).toEqual([
      [
        'Comet: Made by hand.\n1.290,50\u00a0€\nhttps://files.example/products/comet',
        'scheduled',
        1,
      ],
      ['Dusk: Made by hand.\n299.000\u00a0₫\nhttps://files.example/products/dusk', 'scheduled', 1],
      ['Orbit: Silver\n$1,290.50\nhttps://www.etsy.com/listing/4700000002/ring', 'scheduled', 1],
    ])
    await c.ok('settings.savePublicUrl', { url: s.base })
  })

  test('each new product in your Fourthwall shop becomes one post, whatever its sizes', async () => {
    const product = (title: string, sizes: string[], sale = '') =>
      sizes
        .map(
          (size) => `<item><g:id>${title}-${size}</g:id><g:item_group_id>${title}</g:item_group_id>
          <g:title><![CDATA[${title}]]></g:title><g:description><![CDATA[Soft &amp; warm]]></g:description>
          <g:link>https://merch.example/products/${title.toLowerCase()}</g:link>
          <g:price>35.00 USD</g:price><g:sale_price>30.00 USD</g:sale_price>${sale}<g:size>${size}</g:size></item>`,
        )
        .join('')
    const shop = (...products: string[]) =>
      `<?xml version='1.0'?><rss xmlns:g="http://base.google.com/ns/1.0" version="2.0"><channel><g:title>Ana&#8217;s Merch</g:title><g:link>https://merch.example</g:link>${products.join('')}</channel></rss>`
    const at = '/.well-known/merchant-center/rss.xml'
    up.state.feeds['/merch'] = '<link href="https://themes.fourthwall.dev/a.css">'
    up.state.feeds[at] = shop(product('Cap', ['S', 'M']))
    await follow('files.example/merch', { text: '{title} for {price}: {summary}\n{link}' })
    const [f] = await c.ok('feeds.list')
    expect([f.title, f.newest]).toEqual(['Ana’s Merch', 'Cap'])
    const over =
      '<g:sale_price_effective_date>2026-11-27T00:00-0500/2026-11-30T23:59-0500</g:sale_price_effective_date>'
    up.state.feeds[at] = shop(
      product('Cap', ['S', 'M', 'L']),
      product('Hoodie', ['S', 'M']),
      product('Mug', ['one'], over),
    )
    await look()
    expect(await texts()).toEqual([
      'Hoodie for $30: Soft & warm\nhttps://merch.example/products/hoodie',
      'Mug for $35: Soft & warm\nhttps://merch.example/products/mug',
    ])
  })

  test('each new episode of a podcast has the link of the show, and its picture on Instagram', async () => {
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    await connectInstagram(c)
    up.state.heroPicture = new Blob([photo(1080, 1080)], { type: 'image/png' })
    // Many hosts give an episode no page of its own.
    const show = (...episodes: string[]) =>
      `<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
      <title>Crumbs</title><link>https://crumbs.example</link>${episodes
        .map(
          (title, i) => `<item><title>${title}</title>
          <guid isPermaLink="false">e${episodes.length - i}</guid><pubDate>${new Date().toUTCString()}</pubDate>
          <enclosure url="https://files.example/e.mp3" length="9" type="audio/mpeg"/>
          <itunes:image href="https://files.example/hero.png"/></item>`,
        )
        .join('')}</channel></rss>`
    up.state.feeds['/feed.xml'] = show('Rye')
    await follow(FEED, { channels: ['instagram'], become: 'queue' })
    up.state.feeds['/feed.xml'] = show('Spelt', 'Rye')
    await look()
    const [p, ...more] = await posts()
    expect(more).toEqual([])
    expect(p).toMatchObject({
      status: 'scheduled',
      text: 'Spelt\n\nhttps://crumbs.example/',
      media: [{ alt: 'Spelt' }],
    })
    await c.ok('settings.savePublicUrl', { url: s.base })
  })

  test('a podcast with thousands of episodes is read up to what fits', async () => {
    const more = `<description>${'Notes. '.repeat(20_000)}</description>`
    const old = Array.from({ length: 90 }, (_, i) => ({ n: 90 - i, days: 20 + i, more }))
    up.state.feeds['/feed.xml'] = rss(...old)
    await follow()
    up.state.feeds['/feed.xml'] = rss({ n: 91, title: 'Newest' }, ...old)
    await look()
    expect(await texts()).toEqual(['Newest\n\nhttps://blog.example/91'])
  })

  test('a blog that moves and names all its old articles anew does not fill the drafts', async () => {
    up.state.feeds['/feed.xml'] = rss({ n: 1, days: 30 })
    await follow()
    up.state.feeds['/feed.xml'] = rss(
      ...Array.from({ length: 30 }, (_, i) => ({ n: `new-${i}`, days: i + 7.5 })),
    )
    await look()
    expect(await texts()).toEqual([])
    // Of many new at once, the five newest.
    up.state.feeds['/feed.xml'] = rss(
      ...Array.from({ length: 9 }, (_, i) => ({ n: i, days: (9 - i) / 2 })),
    )
    await look()
    expect((await texts()).map((t) => t.at(-1))).toEqual(['4', '5', '6', '7', '8'])
    await look()
    expect(await texts()).toHaveLength(5)
  })

  test('Atom, RSS 1.0 and feeds in an older character set are read too', async () => {
    const atom = (...n: number[]) =>
      `<?xml version="1.0"?><!-- made by hand --><feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title>${n
        .map(
          (i) =>
            `<entry><title type="html">AT&amp;amp;T ${i}</title><link rel="edit" href="/edit/${i}"/><link rel="alternate" href="/a/${i}"/><id>tag:${i}</id><updated>${new Date().toISOString()}</updated></entry>`,
        )
        .join('')}</feed>`
    const rdf = (...n: number[]) =>
      `<rdf:RDF xmlns:rdf="r"><channel><title>Old</title></channel>${n
        .map((i) => `<item><title>Old ${i}</title><link>https://old.example/${i}</link></item>`)
        .join('')}</rdf:RDF>`
    // "Привет" as an old Russian server writes it.
    const cyrillic = (...n: number[]) =>
      Buffer.concat([
        Buffer.from('<?xml version="1.0" encoding="windows-1251"?><rss><channel>'),
        ...n.map((i) =>
          Buffer.concat([
            Buffer.from('<item><title>'),
            Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]),
            Buffer.from(`</title><link>https://ru.example/${i}</link></item>`),
          ]),
        ),
        Buffer.from('</channel></rss>'),
      ])
    const set = (...n: number[]) =>
      Object.assign(up.state.feeds, {
        '/atom': atom(...n),
        '/rdf': rdf(...n),
        '/ru': cyrillic(...n),
      })
    set(1)
    for (const p of ['atom', 'rdf', 'ru']) await follow(`https://files.example/${p}`)
    set(2, 1)
    await look()
    expect(await texts()).toEqual([
      'AT&T 2\n\nhttps://files.example/a/2',
      'Old 2\n\nhttps://old.example/2',
      'Привет\n\nhttps://ru.example/2',
    ])
  })

  test('short notes with no title give their words; an article with no link, or a broken one, its title', async () => {
    up.state.feeds['/feed.xml'] = rss()
    await follow()
    const feed = (items: string) =>
      `<rss version="2.0"><channel><title>Notes</title>${items}</channel></rss>`
    up.state.feeds['/feed.xml'] = feed(`
      <item><guid>https://social.example/@ana/1</guid><description>&lt;p&gt;Rain &amp;amp; tea.&lt;/p&gt;&lt;p&gt;See &lt;a href="https://a.example"&gt;&lt;span&gt;https://&lt;/span&gt;a.example&lt;/a&gt;&lt;/p&gt;</description></item>
      <item><guid>https://social.example/@ana/2</guid></item>
      <item><guid>https://social.example/@ana/6</guid><summary>&lt;p&gt;&lt;br&gt;&lt;/p&gt;</summary><content>2 &lt; 3 and 4 &gt; 1</content></item>
      <item><guid>3</guid><title>No link</title></item>
      <item><guid>4</guid><title>Broken link</title><link>https://[a</link></item>
      <item><guid>5</guid></item>`)
    await look()
    expect(await texts()).toEqual([
      '2 < 3 and 4 > 1\n\nhttps://social.example/@ana/6',
      'Broken link',
      'No link',
      'Rain & tea. See https://a.example\n\nhttps://social.example/@ana/1',
      'https://social.example/@ana/2',
    ])
  })

  test('a YouTube channel is followed by its address, wherever the server is', async () => {
    up.state.feeds['/feed.xml'] = rss()
    expect(await follow('youtube.com/@anacooks')).toEqual({ title: 'Ana’s notes' })
    expect(
      await c.err('feeds.add', {
        url: 'https://www.youtube.com',
        channels: ['x'],
        become: 'draft',
        text: '{link}',
      }),
    ).toContain('No feed found there')
  })

  test('a WordPress blog that does not name its feed is found all the same', async () => {
    up.state.feeds = { '/ana/': '<title>Ana writes</title>', '/ana/feed': rss() }
    await follow('https://files.example/ana/?ref=home#posts')
    expect((await c.ok('feeds.list'))[0].title).toBe('Ana’s notes')
  })

  test('a Medium blog is found by the address of its page, which turns servers away', async () => {
    const refused = { status: 403, body: '<title>Just a moment...</title>', times: 9 }
    up.fail['medium.com/@ana'] = { ...refused }
    up.fail['ana.medium.com/'] = { ...refused, times: 1 }
    up.fail['medium.com/feed/@ana'] = { status: 200, body: rss(), times: 1 }
    up.fail['ana.medium.com/feed'] = { status: 200, body: rss(), times: 1 }
    for (const page of ['https://medium.com/@ana', 'https://ana.medium.com']) {
      await follow(page)
      const [f] = await c.ok('feeds.list')
      expect(f.title).toBe('Ana’s notes')
      await c.ok('feeds.remove', { id: f.id })
    }
    // One without a feed either says why.
    expect(
      await c.err('feeds.add', {
        url: 'https://medium.com/@ana/one-story',
        channels: ['x'],
        become: 'draft',
        text: '{link}',
      }),
    ).toContain('medium.com answered with an error (403).')
  })

  test('a GitHub project is followed by its address, and each new release becomes a draft', async () => {
    const releases = (...tags: string[]) => ({
      status: 200,
      times: 9,
      body: `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/" xml:lang="en-US">
  <id>tag:github.com,2008:https://github.com/ana/tool/releases</id>
  <link type="text/html" rel="alternate" href="https://github.com/ana/tool/releases"/>
  <link type="application/atom+xml" rel="self" href="https://github.com/ana/tool/releases.atom"/>
  <title>Release notes from tool</title>
  ${tags
    .map(
      (t) => `<entry>
    <id>tag:github.com,2008:Repository/1/${t}</id>
    <updated>${new Date().toISOString()}</updated>
    <link rel="alternate" type="text/html" href="https://github.com/ana/tool/releases/tag/${t}"/>
    <title>Tool ${t}</title>
    <content type="html">&lt;p&gt;Fixes&lt;/p&gt;</content>
  </entry>`,
    )
    .join('')}
</feed>`,
    })
    const page = { status: 200, body: '<title>ana/tool: A tool</title>' }
    up.fail['github.com/ana/tool/releases.atom'] = releases('v1.0')
    for (const at of ['', '/', '/releases', '/tree/main/docs']) {
      up.fail[`github.com/ana/tool${at}`] = { ...page, times: 1 }
      expect(await follow(`github.com/ana/tool${at}`)).toEqual({ title: 'Release notes from tool' })
      const [f] = await c.ok('feeds.list')
      expect(f.url).toBe('https://github.com/ana/tool/releases.atom')
      if (at !== '/tree/main/docs') await c.ok('feeds.remove', { id: f.id })
    }
    up.fail['github.com/ana/tool/releases.atom'] = releases('v1.1', 'v1.0')
    await look()
    const drafts = await c.ok('posts.list', { status: ['draft'] })
    expect(drafts.map((p: { text: string }) => p.text)).toContain(
      'Tool v1.1\n\nhttps://github.com/ana/tool/releases/tag/v1.1',
    )
  })

  test('articles from years ago are found too, picked from a list, and shared again', async () => {
    const at = 'https://files.example/notes'
    const old = (slug: string, day: string) =>
      `<url><loc>${at}/${slug}</loc><lastmod>${day}</lastmod></url>`
    const sitemap = (...in_: string[]) => `<?xml version="1.0"?><urlset>${in_.join('')}</urlset>`
    Object.assign(up.state.feeds, {
      '/feed.xml': rss({ n: 1, title: 'Fresh bread', link: `${at}/fresh`, days: 2 }).replace(
        '<link>https://blog.example</link>',
        `<link>${at}</link>`,
      ),
      '/robots.txt': 'User-agent: *\nSitemap: https://files.example/sitemap.xml',
      // A list of lists, as Jetpack makes.
      '/sitemap.xml':
        '<sitemapindex><sitemap><loc>https://files.example/sitemap_index.xml</loc></sitemap></sitemapindex>',
      '/sitemap_index.xml': `<sitemapindex>${['post', 'page', 'category']
        .map((x) => `<sitemap><loc>https://files.example/${x}-sitemap.xml</loc></sitemap>`)
        .join('')}</sitemapindex>`,
      '/post-sitemap.xml': sitemap(
        old('2019/sour-dough.html', '2019-03-02'),
        old('fresh/', '2026-12-30'),
        old('rye-for-images', '2021-03-02'),
        old('gone', '2018-03-02'),
        old('tag/rye', '2022-03-02'),
        '<url><loc>https://files.example/shop/cart</loc></url>',
      ),
      '/page-sitemap.xml': sitemap(old('about-us', '2024-01-01')),
      '/notes/2019/sour-dough.html':
        '<title>Sourdough, slowly | Ana’s notes</title><meta name="description" content="Take a week.">',
    })
    await follow(FEED, { channels: ['x'], text: 'From before: {title}\n\n{link}', labels: ['Old'] })
    await c.ok('posts.save', { channels: ['x'], text: `See ${at}/rye-for-images`, action: 'draft' })

    const page = track(await browser.newPage({ viewport: { width: 390, height: 844 } }))
    await login(page, 'full', 'Notebook')
    await page.goto(`${s.base}/settings/planning`)
    await page.getByRole('button', { name: 'Share older ones' }).click()
    const list = page.getByRole('dialog')
    await see(list, 'Fresh bread')
    expect(await list.locator('.old label').allInnerTexts()).toEqual([
      expect.stringContaining('Fresh bread'),
      expect.stringMatching(/Rye for images\s+In a post already/),
      'Sour dough',
      'Gone',
    ])
    await list.getByLabel('Find articles').fill('sour')
    expect(await list.locator('.old').count()).toBe(1)
    await list.getByRole('checkbox', { name: 'Sour dough' }).check()
    await list.getByLabel('Find articles').fill('')
    await list.getByRole('checkbox', { name: 'Fresh bread' }).check()
    await list.getByRole('checkbox', { name: 'Gone' }).check()
    await see(list, '3 picked')
    await shot(page, 'blog-older')
    await list.getByRole('button', { name: 'Add to the queue' }).click()
    await see(page.locator('.toast'), '3 posts will be in the queue in a moment')
    await gone(list)

    await until(async () => (await posts()).length === 4)
    const made = (await posts()).filter((p) => p.text.startsWith('From before'))
    const is = (title: string) => made.find((p) => p.text.includes(title))
    expect(is('Fresh bread')).toMatchObject({ status: 'scheduled', labels: ['Old'] })
    expect(is('Sourdough, slowly')).toMatchObject({
      status: 'scheduled',
      text: `From before: Sourdough, slowly\n\n${at}/2019/sour-dough.html`,
    })
    // One that is gone from the blog waits for you.
    expect(is('Gone')).toMatchObject({ status: 'draft' })
    expect(is('Gone').note).toContain('could not be read')
    await page.close()
  })

  test('a channel that is not there cannot be picked', async () => {
    up.state.feeds['/feed.xml'] = rss()
    const post = { url: FEED, become: 'draft', text: '{link}', channels: ['x', 'gone'] }
    expect(await c.err('feeds.add', post)).toContain('No channel called gone.')
    await follow()
    const [f] = await c.ok('feeds.list')
    expect(await c.err('feeds.change', { ...post, id: f.id })).toContain('No channel called gone.')
    expect(await c.ok('feeds.list')).toEqual([f])
  })

  test('your phone hears once when a feed could not be read for a day', async () => {
    up.state.feeds['/feed.xml'] = rss()
    await follow()
    const phone = phoneKeys()
    await c.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
    up.clear()
    const heard = () => up.find((x) => x.path === '/phone').map((x) => phone.read(x.body))
    /** As if the feed's failures had begun this much earlier. */
    const later = (hours: number) => {
      const db = serverDb(s)
      db.run(
        `UPDATE settings SET value = json_set(value, '$[0].badSince', json_extract(value, '$[0].badSince') - ?)
         WHERE key = 'feeds' AND json_extract(value, '$[0].badSince') IS NOT NULL`,
        [hours * 3600_000],
      )
      db.close()
    }
    delete up.state.feeds['/feed.xml']
    await look()
    later(23)
    // It worked in between: the day starts again.
    up.state.feeds['/feed.xml'] = rss()
    await look()
    delete up.state.feeds['/feed.xml']
    await look()
    later(23)
    await look()
    expect(heard()).toEqual([])
    later(2)
    await look()
    await until(async () => heard().length > 0)
    later(30)
    await look()
    await Bun.sleep(300)
    expect(heard()).toMatchObject([
      { title: 'No new articles from Ana’s notes for a day', url: `${s.base}settings/planning` },
    ])
    expect(heard()[0].body).toContain('(404)')
  })

  test('a feed that stops working says so in Settings, and goes on once it is back', async () => {
    const same = rss({ n: 1 })
    up.state.feeds['/feed.xml'] = same
    await follow()
    expect(
      await c.err('feeds.add', { url: FEED, channels: ['x'], become: 'draft', text: '{title}' }),
    ).toContain('in the list already')
    delete up.state.feeds['/feed.xml']
    await look()
    expect((await c.ok('feeds.list'))[0].error).toContain('(404)')
    // The same as it was: its blog need not send it once more.
    up.state.feeds['/feed.xml'] = same
    up.clear()
    await look()
    expect(up.find((x) => x.path === '/feed.xml')).toMatchObject([
      { headers: { 'if-none-match': expect.any(String) } },
    ])
    expect((await c.ok('feeds.list'))[0]).toMatchObject({ error: null, newest: 'Article 1' })
    up.state.feeds['/feed.xml'] = '<rss><channel><item>'
    await look()
    expect((await c.ok('feeds.list'))[0].error).toContain('not valid RSS or Atom')
    up.state.feeds['/feed.xml'] = rss({ n: 2 }, { n: 1 })
    await look()
    const [f] = await c.ok('feeds.list')
    expect(f).toMatchObject({ error: null, newest: 'Article 2' })
    expect(await texts()).toHaveLength(1)
    // An address inside your network is never read.
    expect(
      await c.err('feeds.add', {
        url: 'http://127.0.0.1/',
        channels: ['x'],
        become: 'draft',
        text: '{link}',
      }),
    ).toContain('private address')
  })
})
