// WordPress: posts also go on the person's own website, and its comments come to the Inbox.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  photo,
  sendStill,
  serverDb,
  signIn,
  until,
  upload,
  uploadMp4,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

const KEY = 'abcd EFGH ijkl MNOP qrst UVWX'
const wp = () => up.state.wp
let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
})
const publish = async (text: string, more: object = {}, until = 'published') => {
  const { id } = await c.ok('posts.save', {
    channels: ['wordpress'],
    text,
    action: 'now',
    ...more,
  })
  return waitForPost(c, id, until)
}
const threads = async () => (await c.ok('inbox.threads', {})).threads

describe('your own website', () => {
  test('connects with an app password, and says what is wrong until it does', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/channels`)
    await page.getByRole('button', { name: 'WordPress', exact: true }).click()
    const about = page.locator('.chan-detail')
    const test = page.getByRole('button', { name: /^(Save and test|Test connection)$/ })
    await page.getByLabel('Website').fill('shop.example')
    await page.getByLabel('Username or email').fill('ana')
    await page.getByLabel('App password').fill('wxyz wxyz wxyz wxyz wxyz wxyz')
    await test.click()
    await see(about, 'shop.example is not a WordPress site')
    // As copied from the browser's address bar.
    await page.getByLabel('Website').fill('http://blog.example/wp-admin/profile.php')
    const make = page.getByRole('link', { name: 'Create an app password on blog.example' })
    expect(await make.getAttribute('href')).toBe(
      'https://blog.example/wp-admin/authorize-application.php?app_name=Wingpost',
    )
    await shot(page, 'wordpress-keys')
    await page.getByLabel('App password').fill('wxyz wxyz wxyz wxyz wxyz wxyz')
    await test.click()
    await see(about, 'blog.example does not take this username and app password.')
    await page.getByLabel('App password').fill(KEY)
    wp().can.publish_posts = false
    await test.click()
    await see(about, 'Ana may not publish on this website.')
    wp().can.publish_posts = true
    await test.click()
    await see(about, 'Connected as Ana & bakes')
    await shot(page, 'wordpress-setup')
    expect(JSON.stringify(await c.ok('channels.list'))).not.toContain('MNOP')
    await page.close()
  })

  test('a post becomes an article: title, headings, lists, links, tags and photos', async () => {
    const files = [
      await uploadPng(c, 'bánh mì.png', 'A "crusty" loaf'),
      await uploadPng(c, 'oven.png', 'The oven'),
    ]
    const post = await publish(
      [
        '# Rye & <wheat>',
        'It is **slow**, see [our menu](https://a.example/?a=1&b=2) or https://b.example [gallery]\nBye',
        '## You need',
        '- flour\n- _cold_ water',
        '1. Mix\n2. Bake',
        '> Good bread\n> is slow',
        'https://www.youtube.com/watch?v=a--c',
        'https://b.example/a--b',
        '[[Order now]](https://a.example/order)',
        '```\nif (a < b)\n```',
        '#bread #sourdough',
      ].join('\n\n'),
      { media: files.map(({ id }) => ({ id })) },
    )
    const [there] = wp().posts
    expect(post.targets[0]).toMatchObject({ error: null, remoteUrl: there.link })
    expect(there).toMatchObject({
      title: { raw: 'Rye &amp; &lt;wheat&gt;' },
      status: 'publish',
      featured_media: 500,
      tags: [1, 2],
    })
    expect(wp().media).toMatchObject([
      { name: 'bánh mì.png', type: 'image/png', alt: 'A "crusty" loaf' },
      { name: 'oven.png' },
    ])
    // No -- in what WordPress keeps in a comment.
    expect(there.content.raw).toContain('watch?v=a\\u002d\\u002dc"} -->')
    const html = there.content.raw.replace(/<!-- .*? -->\n?/g, '').replace(/ class="[^"]*"/g, '')
    expect(html.split(/\n+/)).toEqual([
      '<p>It is <strong>slow</strong>, see <a href="https://a.example/?a=1&amp;b=2">our menu</a> or <a href="https://b.example">https://b.example</a> &#91;gallery]<br>Bye</p>',
      '<h2>You need</h2>',
      '<ul><li>flour</li>',
      '<li><em>cold</em> water</li>',
      '</ul>',
      '<ol><li>Mix</li>',
      '<li>Bake</li>',
      '</ol>',
      '<blockquote><p>Good bread<br>is slow</p>',
      '</blockquote>',
      '<figure><div>',
      'https://www.youtube.com/watch?v=a--c',
      '</div></figure>',
      '<p><a href="https://b.example/a--b">https://b.example/a--b</a></p>',
      '<div><div><a href="https://a.example/order">Order now</a></div>',
      '</div>',
      '<pre><code>if (a &lt; b)</code></pre>',
      '<figure><img src="https://blog.example/files/501" alt="The oven"/></figure>',
      '',
    ])
  })

  test('an article written in Markdown shows its tables, pictures, nested lists and lines', async () => {
    await publish(
      'Notes\n\n- flour\n  - rye\n\n| Flour | Time |\n| --- | ---: |\n| Rye | 2 d |\n\n![A loaf](https://pics.example/loaf.png)\n\n---\n\n3. Rest',
    )
    const said = wp().posts[0].content.raw
    for (const part of [
      '<li>flour\n<!-- wp:list -->\n<ul class="wp-block-list"><!-- wp:list-item -->\n<li>rye</li>',
      '<td class="has-text-align-right" data-align="right">2 d</td>',
      '<figure class="wp-block-image"><img src="https://pics.example/loaf.png" alt="A loaf"/></figure>',
      '<hr class="wp-block-separator has-alpha-channel-opacity"/>',
      '<!-- wp:list {"ordered":true,"start":3} -->\n<ol start="3" class="wp-block-list">',
    ])
      expect(said).toContain(part)
  })

  test('a first line with a link stays whole under its title, and a photo alone is named by its words', async () => {
    await publish('Read our new menu: https://a.example/menu')
    expect(wp().posts[0].title.raw).toBe('Read our new menu')
    expect(wp().posts[0].content.raw).toContain('<p>Read our new menu: <a href=')
    const { id } = await uploadPng(c, 'x.png', 'A loaf')
    await publish('', { media: [{ id }] })
    expect(wp().posts[0]).toMatchObject({ title: { raw: 'A loaf' }, featured_media: 502 })
  })

  test('a video plays in the article, and its cover goes on top', async () => {
    const { id } = await uploadMp4(c)
    await sendStill(c, id, photo(640, 360))
    await publish('Dawn\n\nThe first batch', { media: [{ id }] })
    const [there] = wp().posts
    const cover = wp().media.at(-1)
    expect(cover).toMatchObject({ name: 'cover.jpg', type: 'image/jpeg' })
    expect(there.featured_media).toBe(cover.id)
    expect(there.content.raw).toContain(`<video controls src="https://blog.example/files/`)
  })

  test('what the website does not take is said in plain words', async () => {
    const { id } = await uploadPng(c, 'huge.png')
    up.fail['blog.example/wp-json/wp/v2/media'] = { status: 413, body: '<title>Too large</title>' }
    const post = await publish('Huge', { media: [{ id }] }, 'failed')
    expect(post.targets[0].error).toContain('blog.example takes no file as large as huge.png.')
  })

  test('a post whose answer was lost is on the website once', async () => {
    up.fail['blog.example/wp-json/wp/v2/posts'] = {
      method: 'POST',
      status: 504,
      body: 'Gateway',
      done: true,
    }
    const post = await publish('Lost & found')
    expect(wp().posts.filter((x) => x.title.raw === 'Lost &amp; found')).toHaveLength(1)
    expect(post.targets[0].remoteUrl).toBe(wp().posts[0].link)
  })

  test('comments come to the Inbox, are approved there and answered', async () => {
    const [{ id }] = wp().posts
    const first = wp().say(id, 'Nice &amp; <b>warm</b><br />\nBob here', 'Bob')
    wp().say(id, 'Seen by all', 'Eve', 0, 'approved')
    await c.ok('inbox.sync')
    const bob = (await threads()).find((t: any) => t.author === 'Bob')
    expect(bob).toMatchObject({ snippet: 'Nice & warm\nBob here', postText: 'Lost & found' })
    const [m] = (await c.ok('inbox.thread', { key: bob.key })).messages
    expect(m.hidden).toBe(true)
    await c.ok('inbox.hide', { id: m.id, on: false })
    expect(first.status).toBe('approved')
    await c.ok('inbox.reply', { key: bob.key, text: 'Thanks <3' })
    expect(wp().comments[0].parent).toBe(first.id)
    expect(wp().comments[0].content.rendered).toContain('Thanks &lt;3')
    const { messages } = await c.ok('inbox.thread', { key: bob.key })
    await c.ok('inbox.removeReply', { id: messages[1].id })
    expect(wp().comments).toHaveLength(2)
    // Answered in WordPress: the Inbox shows that too.
    wp().say(id, 'Said there', 'ana', first.id, 'approved')
    await c.ok('inbox.sync')
    const after = (await c.ok('inbox.thread', { key: bob.key })).messages
    expect(after.map((x: any) => [x.mine, x.text]).at(-1)).toEqual([true, 'Said there'])
  })

  test('its words can be changed, its photos stay, and it can be pinned and deleted', async () => {
    const files = [await uploadPng(c, 'a.png'), await uploadPng(c, 'b.png')]
    const post = await publish('Crust', { pin: true, media: files.map(({ id }) => ({ id })) })
    await until(async () => wp().posts[0].sticky)
    await c.ok('posts.reword', {
      id: post.id,
      channels: ['wordpress'],
      text: 'Crumb\n\nSoft\n\n#new',
    })
    const [there] = wp().posts
    expect(there.title.raw).toBe('Crumb')
    expect(there.content.raw).toMatch(/^<!-- wp:paragraph -->\n<p>Soft<\/p>[^]*<img /)
    expect(there.tags).toEqual([1 + wp().tags.indexOf('new')])
    await c.ok('posts.remove', { id: post.id })
    await until(async () => (await c.call('posts.get', { id: post.id })).status === 404)
    expect(there.status).toBe('trash')
  })

  test('a post is filed under the category you pick', async () => {
    const page = track(await browser.newPage())
    await login(page, 'full', 'Kitchen')
    const { id } = await c.ok('posts.save', {
      channels: ['wordpress'],
      text: 'Rye',
      action: 'draft',
    })
    await page.goto(`${s.base}?post=${id}`)
    await page.getByRole('button', { name: 'More options' }).click()
    await page.getByRole('button', { name: 'Category on WordPress' }).click()
    await page.locator('#x-category select').selectOption('Bread & Butter')
    await shot(page, 'wordpress-category')
    await page.getByRole('button', { name: 'Save draft' }).click()
    await until(async () => (await c.ok('posts.get', { id })).category === 'Bread & Butter')
    await page.close()
    await publish('Butter', { category: 'Bread & Butter' })
    expect(wp().posts[0].categories).toEqual([4])
    const { targets } = await publish('Gone', { category: 'Old' })
    expect(wp().posts[0].categories).toBeUndefined()
    expect(targets[0].error).toContain('no such category')
  })

  test('articles written in WordPress can be counted too', async () => {
    const [first] = wp().posts
    wp().posts.unshift({
      ...first,
      id: 90,
      status: 'publish',
      link: 'https://blog.example/?p=90',
      title: { raw: 'Salt &amp; time' },
      excerpt: { rendered: '<p>Written there [&hellip;]</p>\n' },
    })
    expect(await c.ok('posts.bringIn', { channel: 'wordpress' })).toEqual({ added: 1 })
    const texts = (await c.ok('posts.list', { status: ['published'] })).map((p: any) => p.text)
    expect(texts).toContain('Salt & time\n\nWritten there […]')
    wp().posts.shift()
  })

  test('Analytics counts the comments', async () => {
    await c.ok('analytics.report', { days: 7 })
    const db = serverDb(s)
    db.run('UPDATE metrics SET fetched_at = 0')
    db.close()
    await c.ok('analytics.report', { days: 7 })
    await until(
      async () => (await c.ok('analytics.report', { days: 7 })).kpis.current.replies === 3,
    )
  })

  test('the composer shows the article as it will look', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
    await login(page, 'write', 'Desk')
    const { id: a } = await upload(c, photo(900, 600), 'loaf.png', 'A loaf')
    const { id } = await c.ok('posts.save', {
      channels: ['wordpress'],
      action: 'draft',
      text: 'Why rye is slow\n\nRye has **little** gluten.\n\n## You need\n- flour\n  - fine <b>\n- time\n\n| Rye | Wheat |\n|---|---|\n| slow | fast |\n\nhttps://youtu.be/dQw4w9WgXcQ\n\n[[Order now]](https://a.example/order)\n\n> slow\n> good\n\n1. mix\n2. bake\n\n```\nlet a\n  b\n```\n\n![My loaf](https://pics.example/loaf.png)\n\n---\n\n`![code](https://pics.example/a.png)`\n\n#rye #bread',
      media: [{ id: a }],
    })
    await page.goto(`${s.base}?post=${id}`)
    const article = page.locator('.pv-article')
    await see(article.locator('.pv-article-title'), 'Why rye is slow')
    await see(article, 'Tags: rye, bread')
    await see(article.locator('strong, b').first(), 'little')
    await see(article, '[Picture: My loaf]')
    await see(article, '![code](https://pics.example/a.png)')
    const looks = async (on: typeof page) => {
      await see(on.locator('.pv-article li li'), 'fine <b>')
      await see(on.locator('.pv-article td').first(), 'slow')
      await see(on.locator('.pv-article .pv-player'), 'https://youtu.be/dQw4w9WgXcQ')
      const order = on.locator('.pv-article').getByRole('link', { name: 'Order now' })
      expect(await order.getAttribute('href')).toBe('https://a.example/order')
      expect(await on.locator('.pv-article hr').count()).toBe(1)
    }
    await looks(page)
    await shot(page, 'wordpress-preview')
    // Also for someone it is shown to, who is not signed in.
    const { link } = await c.ok('posts.share', { id, on: true })
    const guest = track(await browser.newPage({ viewport: { width: 390, height: 844 } }))
    await guest.goto(link)
    await looks(guest)
    await shot(guest, 'wordpress-shared')
    await guest.context().close()
    await page.close()
  })

  test('your other channels can tell of an article with its link, also before it is out', async () => {
    await connectAll(c)
    const at = new Date(Math.floor(Date.now() / 60_000) * 60_000 + 86400_000)
    const { id } = await c.ok('posts.save', {
      channels: ['wordpress'],
      text: 'Slow bread\n\nIt takes a day.',
      action: 'schedule',
      scheduledAt: at,
    })
    const page = track(await browser.newPage())
    await login(page, 'write', 'Shop')
    await page.goto(`${s.base}?post=${id}`)
    const time = await page.getByLabel('Time', { exact: true }).inputValue()
    await page.getByRole('button', { name: 'Share its link' }).click()
    await see(
      page.locator('.cm'),
      'It is not on X, Facebook, and Bluesky, so the link of its article goes there.',
    )
    expect(await page.getByLabel('Time', { exact: true }).inputValue()).toBe(time)
    await page.keyboard.type('New on the blog')
    await shot(page, 'wordpress-share-its-link')
    await page.getByRole('button', { name: /^Schedule/ }).click()
    await gone(page.locator('.cm'))
    const told = (await c.ok('posts.list', {})).find((p: any) => p.text.startsWith('New on the'))
    expect(+new Date(told.scheduledAt)).toBe(+at)
    for (const x of [id, told.id]) {
      await c.ok('posts.save', { ...(await c.ok('posts.get', { id: x })), action: 'now' })
      await waitForPost(c, x, 'published')
    }
    const x = up.find((q) => q.path === '/2/tweets' && q.method === 'POST').at(-1)!
    expect(x.body.text).toBe(`New on the blog\n\n${wp().posts[0].link}`)
    await page.close()
  })

  test('an Author of a site without pretty links can post, and sees approved comments', async () => {
    wp().plain = true
    wp().can.moderate_comments = false
    expect(await c.ok('channels.test', { id: 'wordpress' })).toMatchObject({ ok: true })
    const post = await publish('Plain')
    wp().say(Number(post.targets[0].remoteId), 'Waits', 'Zoe')
    wp().say(Number(post.targets[0].remoteId), 'Shown', 'Max', 0, 'approved')
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 1, failed: [] })
    expect((await threads())[0]).toMatchObject({ author: 'Max' })
  })
})
