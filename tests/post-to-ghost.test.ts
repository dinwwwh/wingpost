// Ghost: posts also go on the person's own website, and its comments come to the Inbox.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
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
import { GHOST_KEY } from './upstream'

openBrowser()

const gh = () => up.state.gh
let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
})
const publish = async (text: string, more: object = {}, status = 'published') => {
  const { id } = await c.ok('posts.save', { channels: ['ghost'], text, action: 'now', ...more })
  return waitForPost(c, id, status)
}

describe('your own Ghost website', () => {
  test('connects with an Admin API key, and says what is wrong until it does', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/channels`)
    await page.getByRole('button', { name: 'Ghost', exact: true }).click()
    const about = page.locator('.chan-detail')
    const test = page.getByRole('button', { name: /^(Save and test|Test connection)$/ })
    await page.getByLabel('Website').fill('shop.example')
    await page.getByLabel('Admin API key').fill('346e8135e0747b4c25a1da573d')
    await test.click()
    await see(about, 'This is not an Admin API key')
    await page.getByLabel('Admin API key').fill(GHOST_KEY.replace('c3', 'c4'))
    await test.click()
    await see(about, 'shop.example is not a Ghost website.')
    // As copied from the browser's address bar.
    await page.getByLabel('Website').fill('https://www.ghost.example/ghost/#/dashboard')
    const add = page.getByRole('link', { name: 'Add a custom integration on www.ghost.example' })
    expect(await add.getAttribute('href')).toBe(
      'https://www.ghost.example/ghost/#/settings/integrations/new',
    )
    await page.getByLabel('Admin API key').fill(GHOST_KEY.replace('c3', 'c4'))
    await test.click()
    await see(about, 'www.ghost.example does not take this Admin API key.')
    await page.getByLabel('Admin API key').fill(GHOST_KEY)
    await test.click()
    await see(about, 'Connected as Ana bakes')
    await shot(page, 'ghost-setup')
    expect(JSON.stringify(await c.ok('channels.list'))).not.toContain('c3c3c3')
    // It is signed with, never sent.
    expect(JSON.stringify(up.find((x) => x.host === 'ghost.example'))).not.toContain('c3c3c3')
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
        'It is **slow**, see [our menu](https://a.example/?a=1&b=2)\nBye <b>',
        '## You need',
        '- flour\n- _cold_ water',
        '1. Mix\n2. Bake',
        '> Good bread\n>\n> is slow',
        'https://www.youtube.com/watch?v=abc',
        'https://vimeo.com/123',
        '[[Order now]](https://a.example/order)',
        '```\nif (a < b)\n```',
        '#bread #sourdough',
      ].join('\n\n'),
      { media: files.map(({ id }) => ({ id })) },
    )
    const [there] = gh().posts
    expect(post.targets[0]).toMatchObject({ error: null, remoteUrl: there.url })
    expect(there).toMatchObject({
      title: 'Rye & <wheat>',
      status: 'published',
      feature_image: 'https://ghost.example/content/images/1',
      feature_image_alt: 'A "crusty" loaf',
      tags: [{ name: 'bread' }, { name: 'sourdough' }],
    })
    expect(gh().files).toMatchObject([
      { to: 'images', file: expect.stringContaining('bánh mì.png') },
      { to: 'images', file: expect.stringContaining('oven.png') },
    ])
    expect(there.html.split(/\n+/)).toEqual([
      '<p>It is <strong>slow</strong>, see <a href="https://a.example/?a=1&amp;b=2">our menu</a><br>Bye &lt;b&gt;</p>',
      '<h2>You need</h2>',
      '<ul><li>flour</li>',
      '<li><em>cold</em> water</li>',
      '</ul>',
      '<ol><li>Mix</li>',
      '<li>Bake</li>',
      '</ol>',
      '<blockquote><p>Good bread</p>',
      '<p>is slow</p>',
      '</blockquote>',
      '<figure class="kg-card kg-embed-card"><iframe src="https://www.youtube.com/embed/loaf"></iframe></figure>',
      // Ghost has no player for it.
      '<p><a href="https://vimeo.com/123">https://vimeo.com/123</a></p>',
      '<div class="kg-card kg-button-card kg-align-left"><a href="https://a.example/order" class="kg-btn kg-btn-accent">Order now</a></div>',
      '<pre><code>if (a &lt; b)</code></pre>',
      '<figure class="kg-card kg-image-card"><img src="https://ghost.example/content/images/2#file" alt="The oven"></figure>',
    ])
  })

  test('an article written in Markdown shows its tables, pictures, nested lists and lines', async () => {
    const { id } = await publish(
      [
        'Notes',
        '• flour\n  • rye\n• water',
        '| Flour | Time |\n| --- | ---: |\n| Rye | 2 d |',
        '![A loaf](https://ghost.example/content/images/loaf.png)',
        '- [x] ~~Mix~~\n- [ ] Bake',
        '---',
        '3. Rest\n4. Eat',
        '```js\nlet a = `b`\n```',
        '~~~ Sale ~~~ 2*3*4 **https://a.example/x** <i> [no](javascript:alert) f**k 他说**好。**吧',
      ].join('\n\n'),
      { media: [await uploadPng(c, 'z.png', 'Z')] },
    )
    const [there] = gh().posts
    const words = [
      '<ul><li>flour',
      '<ul><li>rye</li>',
      '</ul>',
      '</li>',
      '<li>water</li>',
      '</ul>',
      '<table><thead><tr><th>Flour</th><th style="text-align:right">Time</th></tr></thead><tbody><tr><td>Rye</td><td style="text-align:right">2 d</td></tr></tbody></table>',
      '<figure class="kg-card kg-image-card"><img src="https://ghost.example/content/images/loaf.png" alt="A loaf"/></figure>',
      '<ul><li>☑ <s>Mix</s></li>',
      '<li>☐ Bake</li>',
      '</ul>',
      '<hr>',
      '<ol start="3"><li>Rest</li>',
      '<li>Eat</li>',
      '</ol>',
      '<pre><code class="language-js">let a = `b`</code></pre>',
      '<p>~~~ Sale ~~~ 2*3*4 <strong><a href="https://a.example/x">https://a.example/x</a></strong> &lt;i&gt; no f**k 他说<strong>好。</strong>吧</p>',
    ]
    expect(there.html.split(/\n+/)).toEqual(words)
    // The picture in the words is not one of the files that stay.
    await c.ok('posts.reword', { id, channels: ['ghost'], text: 'Notes\n\nNew' })
    expect(there.html).toBe('<p>New</p>')
  })

  test('links in an article lead where they should, however they are written', async () => {
    const a = (to: string, words = to) => `<a href="${to}">${words}</a>`
    const deep = '> > > > > > > > '
    const lines = [
      ['[Menu](https://a.example/menu "Today")', a('https://a.example/menu', 'Menu')],
      ['[https://a.example/b](https://a.example/b)', a('https://a.example/b')],
      [
        '[see https://a.example](https://b.example/)',
        a('https://b.example/', 'see https://a.example'),
      ],
      [
        'https://a.example/?t=abc_ <https://a.example/c>',
        `${a('https://a.example/?t=abc_')} ${a('https://a.example/c')}`,
      ],
      ['_https://a.example/d_', `<em>${a('https://a.example/d')}</em>`],
      ['[the oven][1]', a('https://a.example/oven', 'the oven')],
      ['[Shop]: https://a.example/shop', `&#91;Shop]: ${a('https://a.example/shop')}`],
    ]
    const text = `Links\n\n${lines.map(([typed]) => typed).join('\n')}\n\n${deep}2026. 3.14\n\n[1]: https://a.example/oven\n\n\`\`\`\n• ${deep}> 1\n\`\`\``
    await publish(text)
    const { html } = gh().posts[0]
    expect(html.match(/<p>(.*?)<\/p>/)[1].split('<br>')).toEqual(lines.map(([, shown]) => shown))
    expect(html).toContain('<p>2026. 3.14</p>')
    expect(html).toContain(`<code>• ${`${deep}>`.replaceAll('>', '&gt;')} 1</code>`)
  })

  test('changing the text of an article keeps its photos, and deleting the post takes it down', async () => {
    const files = [await uploadPng(c, 'a.png', 'One'), await uploadPng(c, 'b.png', 'Two')]
    const { id } = await publish('Oat bread\n\nWith oats.\n\n#oats', { media: files })
    const [there] = gh().posts
    await c.ok('posts.reword', { id, channels: ['ghost'], text: 'Oat loaf\n\nWith more oats.' })
    expect(there).toMatchObject({ title: 'Oat loaf', tags: [{ name: 'oats' }] })
    expect(there.html).toBe(
      `<p>With more oats.</p>\n<figure class="kg-card kg-image-card"><img src="https://ghost.example/content/images/${gh().files.length}#file" alt="Two"></figure>`,
    )
    await c.ok('posts.remove', { id })
    await until(async () => !gh().posts.includes(there))
  })

  test('a video goes in the article with its cover', async () => {
    const { id } = await uploadMp4(c)
    await sendStill(c, id, photo(640, 360))
    await publish('Our oven\n\nA film', { media: [{ id }] })
    const [film, cover] = gh().files.slice(-2)
    expect([film.to, cover.to]).toEqual(['media', 'images'])
    const [there] = gh().posts
    expect(there.feature_image).toBe(`https://ghost.example/content/images/${gh().files.length}`)
    expect(there.html).toContain(`data-kg-thumbnail="${there.feature_image}"`)
    expect(there.html).toMatch(/<video src="[^"]+" width="\d+" height="\d+"><\/video>/)
  })

  test('an article can be for members of the website only', async () => {
    await publish('For members', { visibility: 'private' })
    expect(gh().posts[0]).toMatchObject({ title: 'For members', visibility: 'members' })
    await publish('For everyone')
    expect(gh().posts[0].visibility).toBe('public')
  })

  test('a file larger than the website takes says so', async () => {
    const page = '<html>413 Request Entity Too Large</html>'
    up.fail['ghost.example/ghost/api/admin/images'] = { status: 413, body: page, times: 9 }
    const { id } = await upload(c, photo(600, 400), 'big.png', '')
    const post = await publish('Big', { media: [{ id }] }, 'failed')
    delete up.fail['ghost.example/ghost/api/admin/images']
    expect(post.failReason).toContain('www.ghost.example takes no file as large as big.png.')
  })

  test('an article whose answer was lost is found on the website, not sent twice', async () => {
    up.fail['ghost.example/ghost/api/admin/posts'] = {
      status: 504,
      body: '<html>Gateway timeout</html>',
      method: 'POST',
      done: true,
    }
    const { id } = await c.ok('posts.save', {
      channels: ['ghost'],
      text: 'Lost & found\n\nWords',
      action: 'now',
    })
    await until(async () => gh().posts.some((x) => x.title === 'Lost & found'))
    await until(async () => {
      const db = serverDb(s)
      // Not long ago: a post that is hours late is not sent any more.
      const sql = "UPDATE jobs SET run_at = ? WHERE status = 'pending' AND kind LIKE 'post%'"
      db.run(sql, [Date.now()])
      db.close()
      return (await c.ok('posts.get', { id })).status === 'published'
    })
    expect(gh().posts.filter((x) => x.title === 'Lost & found')).toHaveLength(1)
  })

  test('an article is emailed to the subscribers of the newsletter you pick', async () => {
    const page = track(await browser.newPage())
    await login(page, 'full', 'Kitchen')
    const { id } = await c.ok('posts.save', { channels: ['ghost'], text: 'Oats', action: 'draft' })
    await page.goto(`${s.base}?post=${id}`)
    await page.getByRole('button', { name: 'More options' }).click()
    await page.getByRole('button', { name: 'Newsletter on Ghost' }).click()
    await see(page.locator('#x-newsletter'), 'www.ghost.example cannot send newsletters yet.')
    gh().mail = 'config'
    await page.goto(`${s.base}?post=${id}`)
    await page.getByRole('button', { name: 'Newsletter on Ghost' }).click()
    await page.locator('#x-newsletter select').selectOption('Bread & Butter')
    await see(page.locator('#x-newsletter'), 'An email cannot be taken back.')
    await shot(page, 'ghost-newsletter')
    await page.getByRole('button', { name: 'Save draft' }).click()
    await until(async () => (await c.ok('posts.get', { id })).newsletter === 'Bread & Butter')
    await page.close()

    const newsletter = 'Bread & Butter'
    await publish('Oats', { newsletter })
    const [oats] = gh().posts
    expect(oats).toMatchObject({ title: 'Oats', status: 'published' })
    expect(oats.email).toMatchObject({ to: 'bread-butter', of: 'all' })
    await publish('Not mailed')
    expect(gh().posts[0].email).toBeUndefined()
    // It goes out all the same, and says that nobody was emailed.
    const gone = await publish('Old letter', { newsletter: 'Weekly' })
    expect(gone.targets[0].error).toContain('the website has no newsletter “Weekly”')
    gh().mail = ''
    const off = await publish('No mail', { newsletter })
    expect(off.targets[0].error).toContain('cannot send newsletters yet')
    gh().mail = 'settings'

    // Refused, it leaves no draft behind on the website.
    const count = gh().posts.length
    up.fail['ghost.example/ghost/api/admin/posts'] = {
      status: 403,
      body: { errors: [{ message: 'You have sent all the emails of this month.' }] },
      method: 'PUT',
    }
    const no = await publish('Too many', { newsletter }, 'failed')
    expect(no.failReason).toContain('all the emails of this month')
    expect(gh().posts).toHaveLength(count)
  })

  test('you hear of it when the email of an article did not go out', async () => {
    gh().email = { status: 'failed', error: 'Mailgun is not reachable.' }
    const { id } = await publish('Millet', { newsletter: 'Ana bakes' })
    gh().email = { status: 'submitted' }
    const db = serverDb(s)
    db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'post.stays'")
    db.close()
    await until(async () =>
      (await c.ok('posts.get', { id })).targets[0].error?.includes(
        'did not go out: Mailgun is not reachable.',
      ),
    )
  })

  test('comments come to the Inbox, where you answer and hide them', async () => {
    await publish('Seeded bread')
    const [there] = gh().posts
    const bob = { name: 'Bob', email: 'bob@mail.example' }
    const first = gh().say(there, bob, '<p>Is it <b>vegan</b> &amp; fresh?</p><p>Bob</p>')
    await c.ok('inbox.sync')
    const [t] = (await c.ok('inbox.threads', {})).threads
    expect(t).toMatchObject({ author: 'Bob', snippet: 'Is it vegan & fresh?\n\nBob' })
    await c.ok('inbox.reply', { key: t.key, text: 'Yes <3\nToday' })
    expect(gh().members).toMatchObject([
      { name: 'Ana', email: 'ana@ghost.example', newsletters: [] },
    ])
    expect(gh().comments[0]).toMatchObject({
      html: '<p>Yes &lt;3<br>Today</p>',
      parent_id: first.id,
    })
    // Their next one and an answer written on the website join it. The owner is a member by now.
    gh().say(there, bob, '<p>Thanks</p>', first.id)
    gh().say(there, gh().members[0], '<p>Welcome</p>', first.id)
    await c.ok('inbox.sync')
    await c.ok('inbox.reply', { key: t.key, text: 'Bye' })
    expect(gh().members).toHaveLength(1)
    const { messages } = await c.ok('inbox.thread', { key: t.key })
    expect(messages.map((m: any) => m.text).toSorted()).toEqual(
      ['Is it vegan & fresh?\n\nBob', 'Yes <3\nToday', 'Thanks', 'Welcome', 'Bye'].toSorted(),
    )
    const theirs = messages.find((m: any) => m.text === 'Thanks')
    const status = () => gh().comments.find((x) => x.html === '<p>Thanks</p>')!.status
    await c.ok('inbox.hide', { id: theirs.id, on: true })
    expect(status()).toBe('hidden')
    await c.ok('inbox.hide', { id: theirs.id, on: false })
    expect(status()).toBe('published')
    await c.ok('inbox.removeReply', { id: messages.find((m: any) => m.text === 'Bye').id })
    expect(gh().comments[0].status).toBe('deleted')
  })

  test('a long article shows only its start above its comments, and has no likes', async () => {
    const text = `Slow **rye**\n\n${'It takes a day or two.\n\n'.repeat(60)}The end`
    const post = await publish(text)
    gh().say(gh().posts[0], { name: 'Cy', email: 'cy@mail.example' }, '<p>Two days?</p>')
    await c.ok('inbox.sync')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Shelf')
    await page.goto(`${s.base}inbox`)
    await page.getByText('Two days?').first().click()
    const about = page.locator('.ctx-t')
    await see(about, 'Slow rye')
    expect((await about.boundingBox())!.height).toBeLessThan(200)
    await page.goto(`${s.base}?post=${post.id}`)
    const did = page.getByRole('group', { name: 'How it did' })
    await see(did, 'Ghost: 1\u00a0reply')
    expect(await did.innerText()).not.toContain('like')
    await page.close()
  })

  test('all of many comments come, and a website that fails to give them is named', async () => {
    const zoe = { name: 'Zoe', email: 'zoe@mail.example' }
    for (let i = 0; i < 101; i++) gh().say(gh().posts[0], zoe, `<p>Zoe ${i}</p>`)
    up.fail['ghost.example/ghost/api/admin/comments'] = { status: 500, body: {}, times: 9 }
    expect((await c.ok('inbox.sync')).failed).toHaveLength(1)
    delete up.fail['ghost.example/ghost/api/admin/comments']
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 101, failed: [] })
  })

  test('an older Ghost that keeps its comments to itself still connects and publishes', async () => {
    gh().old = true
    expect(await c.ok('inbox.sync')).toMatchObject({ failed: [] })
    await publish('Old oven')
    gh().old = false
  })

  test('articles written in Ghost can be counted too', async () => {
    gh().posts.unshift({
      id: 'by-hand',
      title: 'By hand',
      status: 'published',
      excerpt: 'Made\n\n\nslow',
      html: '<p>Made</p><p>slow</p>',
      url: 'https://ghost.example/by-hand/',
      feature_image: 'https://ghost.example/content/images/1',
      published_at: new Date(Date.now() - 3600_000).toISOString(),
    })
    expect(await c.ok('posts.bringIn', { channel: 'ghost' })).toMatchObject({ added: 1 })
    const all = await c.ok('posts.list', { status: ['published'] })
    const brought = all.find((p: any) => p.text.startsWith('By hand'))
    expect(brought.text).toBe('By hand\n\nMade\n\nslow')
  })

  test('the preview shows the article, and other channels get its link', async () => {
    await connectAll(c)
    const { id: article } = await publish('Corn bread\n\nWith corn.')
    const { targets } = await c.ok('posts.get', { id: article })
    const told = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: `New: ${s.base}?post=${article}`,
      action: 'now',
    })
    const { overrides } = await waitForPost(c, told.id, 'published')
    expect(overrides).toEqual({ bluesky: `New: ${targets[0].remoteUrl}` })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'write', 'Couch')
    const { id } = await c.ok('posts.save', {
      channels: ['ghost'],
      text: 'Corn bread\n\nWith corn.',
      action: 'draft',
    })
    await page.goto(`${s.base}?post=${id}`)
    await see(page.locator('.pv-article-title'), 'Corn bread')
    await shot(page, 'ghost-preview')
    await page.close()
  })
})
