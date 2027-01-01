// dev.to: posts also become articles there, which name the person's own website as the original.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectDiscord,
  serverDb,
  signIn,
  until,
  uploadPng,
  waitForPost,
} from './harness'
import { GHOST_KEY } from './upstream'

openBrowser()

const dev = () => up.state.dev
let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
})
const publish = async (text: string, more: object = {}, status = 'published') => {
  const { id } = await c.ok('posts.save', { channels: ['devto'], text, action: 'now', ...more })
  return waitForPost(c, id, status)
}

describe('dev.to', () => {
  test('connects with an API key, and says when it is wrong', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/channels`)
    await page.getByRole('button', { name: 'dev.to', exact: true }).click()
    const about = page.locator('.chan-detail')
    const test = page.getByRole('button', { name: /^(Save and test|Test connection)$/ })
    await page.getByLabel('API key').fill('not-this')
    await test.click()
    await see(about, 'dev.to does not take this API key.')
    await page.getByLabel('API key').fill('dev-key')
    await test.click()
    await see(about, 'Connected as Ana')
    await shot(page, 'devto-setup')
    expect(JSON.stringify(await c.ok('channels.list'))).not.toContain('dev-key')
    await page.close()
  })

  test('a post becomes an article with its title, tags, buttons and players', async () => {
    const post = await publish(
      [
        '# Rye **bread**',
        '---',
        '#slow is good, {{ name }} and {% if %} in `{{ code }}`',
        '• flour\n• water',
        'https://youtu.be/dQw4w9WgXcQ?si=a_b\nhttps://youtu.be/loaf\nhttps://vimeo.com/76979871',
        '[[Order now]](https://a.example/order)',
        '```\n• {{ kept }}\n```',
        '#bread #web_dev #abakingtagthatisfartoolongforit #baking #rye #more',
      ].join('\n\n'),
    )
    const [there] = dev().articles
    expect(there).toMatchObject({
      title: 'Rye bread',
      published: true,
      tags: ['bread', 'webdev', 'baking', 'rye'],
    })
    expect(there.body_markdown.split('\n\n')).toEqual([
      '\n---',
      '\\#slow is good, {% raw %}{{{% endraw %} name }} and {% raw %}{%{% endraw %} if %} in `{{ code }}`',
      '- flour\n- water',
      '{% embed https://youtu.be/dQw4w9WgXcQ?si=a_b %}\nhttps://youtu.be/loaf\n{% vimeo https://vimeo.com/76979871 %}',
      '{% cta https://a.example/order %} Order now {% endcta %}',
      '```\n• {{ kept }}\n```',
    ])
    expect(post.targets[0].remoteUrl).toBe(there.url)
    // Nothing of it is on a website of your own.
    expect(there.canonical_url).toBeUndefined()
  })

  test('it names your own website as the original, when the post goes there too', async () => {
    await c.ok('channels.add', { platform: 'ghost' })
    const keys = { site: 'ghost.example', adminKey: GHOST_KEY }
    await c.ok('channels.saveKeys', { id: 'ghost', keys })
    await c.ok('channels.test', { id: 'ghost' })
    const { targets } = await publish('Two homes', { channels: ['devto', 'ghost'] })
    const own = targets.find((t: any) => t.channelId === 'ghost').remoteUrl
    expect(own).toStartWith('https://ghost.example/')
    expect(dev().articles[0].canonical_url).toBe(own)
    // The website is down for a moment: dev.to waits for it.
    up.fail['ghost.example/ghost/api/admin/posts'] = {
      status: 503,
      body: '',
      times: 1,
      method: 'POST',
    }
    const late = await publish('Two late homes', { channels: ['devto', 'ghost'] })
    expect(up.fail['ghost.example/ghost/api/admin/posts']?.times ?? 0).toBe(0)
    const page = late.targets.find((t: any) => t.channelId === 'ghost').remoteUrl
    expect(page).toStartWith('https://ghost.example/')
    expect(dev().articles[0]).toMatchObject({ title: 'Two late homes', canonical_url: page })
  })

  test('an article that was on another website first names it as the original', async () => {
    const { id } = await c.ok('posts.save', {
      channels: ['devto', 'ghost'],
      text: 'Once more',
      action: 'draft',
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'write', 'Shop')
    await page.goto(`${s.base}?post=${id}`)
    await page.getByRole('button', { name: 'More options' }).click()
    await page.getByRole('button', { name: 'Link of the original' }).click()
    const original = page.getByRole('textbox', { name: 'Link of the original' })
    await until(async () => original.evaluate((el) => el === document.activeElement))
    await page.keyboard.type('old.example/once')
    await page.getByRole('button', { name: 'Publish now' }).click()
    await see(page.locator('.cm'), 'Paste the whole link. It starts with https://')
    await original.fill('https://old.example/once')
    await shot(page, 'devto-original')
    await page.getByRole('button', { name: 'Publish now' }).click()
    await waitForPost(c, id, 'published')
    const link = 'https://old.example/once'
    expect(dev().articles[0].canonical_url).toBe(link)
    expect(up.state.gh.posts[0].canonical_url).toBe(link)
    // It needs nothing from your website then, and does not wait for it.
    const down = 'ghost.example/ghost/api/admin/posts'
    up.fail[down] = { status: 503, body: '', times: 99, method: 'POST' }
    const both = { channels: ['devto', 'ghost'], action: 'now', original: link }
    await c.ok('posts.save', { ...both, text: 'Not waiting' })
    await until(async () => dev().articles[0].title === 'Not waiting')
    delete up.fail[down]
    await until(async () => up.state.gh.posts[0].title === 'Not waiting')
    // Channels that do not name it leave it as it is.
    await connectDiscord(c)
    const other = await c.ok('posts.save', {
      channels: ['discord'],
      text: 'Kept',
      original: link,
      action: 'draft',
    })
    await page.goto(`${s.base}?post=${other.id}`)
    await page.locator('#cm-text').fill('Kept on')
    await page.getByRole('button', { name: 'Save draft' }).click()
    await until(async () => (await c.ok('posts.get', { id: other.id })).text === 'Kept on')
    expect((await c.ok('posts.get', { id: other.id })).original).toBe(link)
    await page.close()
  })

  test('a new article on your blog is copied there whole', async () => {
    const html = `<p>Rye has <strong>little</strong> gluten.</p><h2>You need</h2><ul><li>flour<ul><li>fine</li></ul></li></ul>
      <table><tr><th>Rye</th></tr><tr><td>slow<br>good</td></tr></table><p><img src="/loaf.png" alt="Loaf"></p>
      <iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ?feature=oembed"></iframe><script>no()</script>
      <div class="twitter-embed" data-attrs="{&quot;url&quot;:&quot;https://x.com/ana/status/12&quot;,&quot;full_text&quot;:&quot;Rye!&quot;}"></div>
      <a href="https://x.com/intent/tweet?text=rye"><svg></svg></a><img src="https://ana.example/count.gif" width="1" height="1"/>
      <hr><p>L’article <a href="https://ana.example/rye">Slow rye</a> est apparu en premier sur <a href="https://ana.example">Ana</a>.</p>`
    const blog = (...items: string[]) =>
      (up.state.feeds['/blog/feed'] =
        `<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Ana</title>${items.join('')}</channel></rss>`)
    blog()
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Office')
    await page.goto(`${s.base}settings/planning`)
    await page.getByRole('button', { name: 'Add a source' }).click()
    await page.getByLabel('Address of the blog').fill('files.example/blog')
    await page.getByRole('checkbox', { name: 'dev.to' }).check()
    await page.getByRole('switch', { name: 'Copy the whole article' }).click()
    await page.getByRole('button', { name: 'Posts right away' }).click()
    await shot(page, 'devto-feed')
    await page.getByRole('button', { name: 'Add', exact: true }).click()
    await until(async () => (await c.ok('feeds.list')).length === 1)
    blog(`<item><title>Slow rye</title><link>https://ana.example/rye?utm_source=rss</link><category>Sour dough</category><description>How Ana bakes it.</description>
      <pubDate>${new Date().toUTCString()}</pubDate><content:encoded><![CDATA[${html}]]></content:encoded></item>`)
    const db = serverDb(s)
    db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'feeds' AND status = 'pending'")
    db.close()
    await until(async () => dev().articles[0].title === 'Slow rye')
    const [there] = dev().articles
    const post = (await c.ok('posts.list', {})).find((p: any) =>
      p.original?.includes('ana.example'),
    )
    expect(post.text).toStartWith('Slow rye\n\nRye has')
    expect(there).toMatchObject({
      canonical_url: 'https://ana.example/rye',
      tags: ['sourdough'],
      description: 'How Ana bakes it.',
    })
    expect(there.body_markdown).toBe(
      'Rye has **little** gluten.\n\n## You need\n\n- flour\n  - fine\n\n| Rye |\n| --- |\n| slow good |\n\n![Loaf](https://ana.example/loaf.png)\n\n{% embed https://www.youtube.com/watch?v=dQw4w9WgXcQ %}\n\nhttps://x.com/ana/status/12',
    )
    await page.close()
    // An Atom feed with XHTML, and what is hard to read in it.
    const next = (entry: string) => {
      up.state.feeds['/blog/feed'] =
        `<feed xmlns="http://www.w3.org/2005/Atom"><title>Ana</title>${entry}</feed>`
      const db = serverDb(s)
      db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'feeds' AND status = 'pending'")
      db.close()
    }
    const entry = (name: string, more: string) =>
      `<entry><title>${name}</title><link href="https://ana.example/${name}"/><updated>${new Date().toISOString()}</updated>${more}</entry>`
    next(
      entry(
        'Code',
        `<content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>See <a href = '/a?b=1&amp;c=2'>this</a>.</p>
        <table><tr><td><pre>1\n2</pre></td><td><pre><span>let a</span><br/>let b\n\n\n\n\`\`\`  \n|b&lt;br&gt;|</pre></td></tr></table>
        <table><tr><th>Plan</th><th>Has</th></tr><tr><td>Free</td><td><ul><li>one</li><li>two</li></ul></td></tr></table></div></content>`,
      ),
    )
    await until(async () => dev().articles[0].title === 'Code')
    expect(dev().articles[0].body_markdown).toBe(
      'See [this](https://ana.example/a?b=1&c=2).\n\n````\nlet a\nlet b\n\n\n\n```  \n|b<br>|\n````\n\nPlan\n\nHas\n\nFree\n\n- one\n- two',
    )
    // The start of an article is not the article, however long it is.
    next(entry('Start', `<summary>&lt;p&gt;${'So it began. '.repeat(150)}[…]&lt;/p&gt;</summary>`))
    await until(async () => dev().articles[0].title === 'Start')
    expect(dev().articles[0].body_markdown).not.toContain('So it began')
    // With no channel left to go to, a draft of its title and link waits.
    const [feed] = await c.ok('feeds.list')
    await c.ok('feeds.remove', { id: feed.id })
    next('')
    await connectDiscord(c)
    const { channels, text } = { channels: ['discord'], text: '{title}: {link}' }
    await c.ok('feeds.add', { url: 'files.example/blog', channels, text, become: 'queue' })
    await c.ok('channels.remove', { id: 'discord' })
    next(entry('Alone', '<summary>Hi</summary>'))
    await until(async () =>
      (await c.ok('posts.list', { status: ['draft'] })).some(
        (p: any) => p.text === 'Alone: https://ana.example/Alone',
      ),
    )
  })

  test('photos are shown from your server for good, so it needs a public address', async () => {
    const files = [await uploadPng(c, 'a.png', 'A [big] loaf'), await uploadPng(c, 'b.png', 'Oven')]
    const post = { channels: ['devto'], text: 'Our oven\n\nIs hot', media: files }
    const no = await c.call('posts.save', { ...post, action: 'now' })
    expect(no.error.message).toContain('dev.to shows photos from this server')
    await c.ok('settings.savePublicUrl', { url: 'https://post.example' })
    const { id } = await publish(post.text, { media: files })
    const [there] = dev().articles
    const link = /^https:\/\/post\.example\/(media\/\S+)$/
    const [, second] = /^Is hot\n\n!\[Oven\]\((\S+)\)$/.exec(there.body_markdown)!
    for (const url of [there.main_image, second]) {
      const path = link.exec(url)![1]
      expect(Number(new URL(url).searchParams.get('exp'))).toBeGreaterThan(
        Date.now() + 50 * 365 * 86400_000,
      )
      const res = await fetch(`${s.base}${path}`)
      expect(res.headers.get('content-type')).toBe('image/jpeg')
    }
    // However old, they are no files to clear out.
    const db = serverDb(s)
    db.run('UPDATE posts SET published_at = 1e12 WHERE id = ?', [id])
    expect((await c.ok('media.list')).items.some((m: any) => m.old)).toBe(false)
    db.run('UPDATE posts SET published_at = ? WHERE id = ?', [Date.now(), id])
    db.close()
    // They stay when the words change.
    await c.ok('posts.reword', { id, channels: ['devto'], text: 'Our stove\n\nIs warm\n\n#stove' })
    expect(there).toMatchObject({
      title: 'Our stove',
      body_markdown: `Is warm\n\n![Oven](${second})`,
      tags: ['stove'],
    })
    // An app can only make a draft of it.
    await c.ok('posts.remove', { id })
    await until(async () => !there.published)
  })

  test('an article written with AI says so there', async () => {
    const text = 'Rye by machine\n\nIt takes a day.'
    const { id } = await c.ok('posts.save', { channels: ['devto'], text, action: 'draft' })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
    await login(page, 'write', 'Kitchen')
    await page.goto(`${s.base}?post=${id}`)
    await page.getByRole('button', { name: 'More options' }).click()
    await page.getByRole('button', { name: 'Made with AI' }).click()
    await see(page.getByText('For an article written with AI'), 'Labelled on dev.to.')
    await page.getByRole('button', { name: 'Publish now' }).click()
    await waitForPost(c, id, 'published')
    expect(dev().articles[0]).toMatchObject({
      title: 'Rye by machine',
      ai_disclosure_level: 'some_ai',
    })
    await page.close()
    await publish('Rye by hand')
    expect(dev().articles[0].ai_disclosure_level).toBeUndefined()
  })

  test('its comments come to the Inbox, and its views to Analytics', async () => {
    await publish('Seeded bread')
    const [there] = dev().articles
    const bob = dev().say(there, 'Bob', '<p>Is it <b>vegan</b> &amp; fresh?</p>')
    const ana = dev().say(there, 'Ana', '<p>Yes</p>', bob.children)
    dev().say(there, 'Cleo', '<p>Thanks</p>', ana.children)
    Object.assign(there, { page_views_count: 40, public_reactions_count: 3 })
    expect(await c.ok('inbox.sync')).toMatchObject({ failed: [] })
    const [t] = (await c.ok('inbox.threads', {})).threads
    const { messages } = await c.ok('inbox.thread', { key: t.key })
    expect(messages.map((m: any) => m.text)).toEqual(['Is it vegan & fresh?', 'Yes', 'Thanks'])
    // An app can neither answer nor delete there.
    expect(await c.err('inbox.reply', { key: t.key, text: 'Hi' })).toContain('no app answer this')
    expect(await c.err('inbox.removeReply', { id: messages[1].id })).toContain('delete a reply')
    const db = serverDb(s)
    db.run('UPDATE metrics SET fetched_at = 0')
    db.close()
    await until(async () => {
      const { current } = (await c.ok('analytics.report', { days: 7 })).kpis
      return current.impressions === 40 && current.engagements === 6 && current.replies === 3
    })
  })

  test('an article whose answer was lost is found there, not sent twice', async () => {
    up.fail['dev.to/api/articles'] = { status: 504, body: '', method: 'POST', done: true }
    const { id } = await c.ok('posts.save', {
      channels: ['devto'],
      text: 'Lost loaf',
      action: 'now',
    })
    await until(async () => dev().articles.some((x) => x.title === 'Lost loaf'))
    await until(async () => {
      const db = serverDb(s)
      const sql = "UPDATE jobs SET run_at = ? WHERE status = 'pending' AND kind LIKE 'post%'"
      db.run(sql, [Date.now()])
      db.close()
      return (await c.ok('posts.get', { id })).status === 'published'
    })
    const there = dev().articles.filter((x) => x.title === 'Lost loaf')
    expect(there).toHaveLength(1)
    expect((await c.ok('posts.get', { id })).targets[0].remoteUrl).toBe(there[0].url)
  })

  test('articles written there can be counted too', async () => {
    const [last] = dev().articles
    dev().articles.push({
      ...last,
      id: 9,
      title: 'By hand',
      description: 'Made slow',
      url: 'https://dev.to/ana/hand',
    })
    expect(await c.ok('posts.bringIn', { channel: 'devto' })).toMatchObject({ added: 1 })
    const all = await c.ok('posts.list', { status: ['published'] })
    expect(all.some((p: any) => p.text === 'By hand\n\nMade slow')).toBe(true)
  })
})
