// dev.to: posts also become articles there, which name the person's own website as the original.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, serverDb, signIn, until, uploadPng, waitForPost } from './harness'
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
    await original.fill('old.example/once')
    await page.getByRole('button', { name: 'Publish now' }).click()
    await see(page.locator('.cm'), 'Paste the whole link. It starts with https://')
    await original.fill('https://old.example/once')
    await shot(page, 'devto-original')
    await page.getByRole('button', { name: 'Publish now' }).click()
    await waitForPost(c, id, 'published')
    const link = 'https://old.example/once'
    expect(dev().articles[0].canonical_url).toBe(link)
    expect(up.state.gh.posts[0].canonical_url).toBe(link)
    await page.close()
  })

  test('a new article on your blog is copied there whole', async () => {
    const html = `<p>Rye has <strong>little</strong> gluten.</p><h2>You need</h2><ul><li>flour<ul><li>fine</li></ul></li></ul>
      <table><tr><th>Rye</th></tr><tr><td>slow<br>good</td></tr></table><p><img src="/loaf.png" alt="Loaf"></p>
      <iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ?feature=oembed"></iframe><script>no()</script>`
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
    blog(`<item><title>Slow rye</title><link>https://ana.example/rye</link><category>Sour dough</category>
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
    expect(there).toMatchObject({ canonical_url: 'https://ana.example/rye', tags: ['sourdough'] })
    expect(there.body_markdown).toBe(
      'Rye has **little** gluten.\n\n## You need\n\n- flour\n  - fine\n\n| Rye |\n| --- |\n| slow good |\n\n![Loaf](https://ana.example/loaf.png)\n\n{% embed https://www.youtube.com/watch?v=dQw4w9WgXcQ %}',
    )
    await page.close()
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
