// Blogger: posts also become articles on the person's own blog there.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectBlogger,
  serverDb,
  signIn,
  until,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

const bl = () => up.state.bl
let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
})
const publish = async (text: string, more: object = {}, status = 'published') => {
  const { id } = await c.ok('posts.save', { channels: ['blogger'], text, action: 'now', ...more })
  return waitForPost(c, id, status)
}
const channel = async () => (await c.ok<any[]>('channels.list')).find((x) => x.id === 'blogger')

describe('Blogger', () => {
  test('you sign in with Google and pick the blog', async () => {
    const back = async () =>
      decodeURIComponent((await connectBlogger(c)).headers.get('location')!.replaceAll('+', ' '))
    expect(await back()).toContain('This Google account has no blog. Create one at blogger.com')
    bl().blogs = [
      { id: '11', name: 'Rye diary', url: 'http://rye.blogspot.com/' },
      { id: '12', name: 'Oven talk', url: 'https://oven.example/', author: true },
    ]
    expect(await back()).toContain('connected=1')
    expect(await channel()).toMatchObject({
      status: 'ok',
      account: { name: 'Rye diary', handle: 'rye.blogspot.com' },
      choices: [
        { id: '11', name: 'Rye diary (rye.blogspot.com)' },
        { id: '12', name: 'Oven talk (oven.example)' },
      ],
    })
    await c.ok('channels.choose', { id: 'blogger', accountId: '12' })
    // Signing in again keeps the one you picked.
    expect(await back()).toContain('connected=1')
    expect((await channel()).account).toMatchObject({ name: 'Oven talk', handle: 'oven.example' })
    await c.ok('channels.choose', { id: 'blogger', accountId: '11' })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/channels?ch=blogger`)
    await see(page.locator('.chan-detail'), 'Connected as Rye diary')
    await shot(page, 'blogger-setup')
    await page.close()
    expect(JSON.stringify(await c.ok('channels.list'))).not.toMatch(/g-secret|bl-token|bl-refresh/)
  })

  test('a post becomes an article with its title, labels, buttons and players', async () => {
    const post = await publish(
      [
        '# Rye & **bread**',
        'It is *slow*.\nAnd good.',
        '## You need',
        '- flour\n- water',
        'https://youtu.be/dQw4w9WgXcQ?si=a_b',
        '[[Order now]](https://a.example/order)',
        '```\none\ntwo\n```',
        '> Flour first',
        '| Flour | Grams |\n| --- | --- |\n| Rye | 500 |',
        '#bread #web_dev',
      ].join('\n\n'),
    )
    const [there] = bl().posts
    expect(there).toMatchObject({ title: 'Rye & bread', labels: ['bread', 'web_dev'] })
    // A blog can be set to show each new line: only code has any.
    expect(there.content).toBe(
      '<p>It is <em>slow</em>.<br>And good.</p><h2>You need</h2><ul><li>flour</li><li>water</li></ul>' +
        '<p><iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ" width="560" height="315" frameborder="0" allowfullscreen></iframe></p>' +
        '<p><a href="https://a.example/order" style="background: #222; border-radius: 4px; color: #fff; display: inline-block; padding: 10px 18px; text-decoration: none;">Order now</a></p>' +
        '<pre><code>one\ntwo</code></pre>' +
        '<blockquote><p>Flour first</p></blockquote>' +
        '<table border="1" cellpadding="6"><thead><tr><th>Flour</th><th>Grams</th></tr></thead>' +
        '<tbody><tr><td>Rye</td><td>500</td></tr></tbody></table>',
    )
    expect(post.targets[0].remoteUrl).toBe(there.url.replace('http:', 'https:'))
  })

  test('photos are shown from your server, and stay when the words change', async () => {
    const files = [await uploadPng(c, 'a.png', 'A "big" loaf'), await uploadPng(c, 'b.png', 'Oven')]
    const post = { channels: ['blogger'], text: 'Our oven\n\nIs hot', media: files }
    expect(await c.err('posts.save', { ...post, action: 'now' })).toContain(
      'Blogger shows photos from this server',
    )
    await c.ok('settings.savePublicUrl', { url: 'https://post.example' })
    const { id } = await publish(post.text, { media: files })
    const [there] = bl().posts
    const pictures = () => [
      ...there.content.matchAll(
        /<img src="(https:\/\/post\.example\/media\/[^"]+)" alt="([^"]+)">/g,
      ),
    ]
    expect(pictures().map((m) => m[2])).toEqual(['A &quot;big&quot; loaf', 'Oven'])
    expect(there.content.replace(/<div.*?<\/div>/g, '|')).toBe('|<p>Is hot</p>|')
    const before = pictures().map((m) => m[1])
    await c.ok('posts.reword', {
      id,
      channels: ['blogger'],
      text: 'Our stove\n\nIs warm\n\n#stove',
    })
    await until(async () => there.title === 'Our stove')
    expect(there.labels).toEqual(['stove'])
    expect(there.content.replace(/<div.*?<\/div>/g, '|')).toBe('|<p>Is warm</p>|')
    expect(pictures().map((m) => m[1])).toEqual(before)
    // However old, they are no files to clear out.
    const db = serverDb(s)
    db.run('UPDATE posts SET published_at = 1e12 WHERE id = ?', [id])
    expect((await c.ok('media.list')).items.some((m: any) => m.old)).toBe(false)
    db.run('UPDATE posts SET published_at = ? WHERE id = ?', [Date.now(), id])
    db.close()
    await c.ok('posts.remove', { id })
    // Into the blog's own trash, where the person can get it back.
    await until(async () => bl().trash.includes(there))
    expect(bl().posts).not.toContain(there)
  })

  test('an article whose answer was lost is found there, not published twice', async () => {
    up.fail['blogger.googleapis.com/v3/blogs/11/posts'] = {
      method: 'POST',
      status: 502,
      body: '',
      done: true,
    }
    const post = await publish('Only once\n\nReally')
    expect(
      bl()
        .posts.filter((x) => x.title === 'Only once')
        .map((x) => x.id),
    ).toEqual([post.targets[0].remoteId])
  })

  test('comments come to the Inbox, and one that waits is approved from there', async () => {
    const post = await publish('Ask me\n\nAnything')
    const id = post.targets[0].remoteId
    const say = (x: object) =>
      bl().comments.push({
        id: `c${bl().comments.length}`,
        status: 'LIVE',
        published: new Date().toISOString(),
        post: { id },
        author: { id: 'x', displayName: 'Bob' },
        ...x,
      })
    say({ content: 'How <b>long</b>?<br/>And how hot?' })
    say({ content: 'An hour.', author: { id: 'bl-ana' }, inReplyTo: { id: 'c0' } })
    say({ content: 'Buy my oven', status: 'PENDING', author: { displayName: 'Oven shop' } })
    await c.ok('inbox.sync')
    const { threads } = await c.ok('inbox.threads', {})
    const all = await Promise.all(
      threads.map(async (t: any) => (await c.ok('inbox.thread', { key: t.key })).messages),
    )
    const bob = all.find((x) => x[0].author === 'Bob')!
    expect(bob.map((m: any) => m.text)).toEqual(['How long?\nAnd how hot?', 'An hour.'])
    // An app cannot answer there.
    expect(threads.every((t: any) => t.onlyThere)).toBe(true)
    expect(bob[0].url).toBe(`${post.targets[0].remoteUrl}#cc0`)
    const [waits] = all.find((x) => x[0].author === 'Oven shop')!
    expect(waits.hidden).toBe(true)
    await c.ok('inbox.hide', { id: waits.id, on: false })
    expect(bl().comments[2].status).toBe('LIVE')
    await c.ok('inbox.hide', { id: waits.id, on: true })
    expect(bl().comments[2].status).toBe('SPAM')
  })

  test('its comments are counted, and what you wrote there comes in', async () => {
    const [there] = bl().posts
    there.replies = { totalItems: '4' }
    const db = serverDb(s)
    db.run('UPDATE metrics SET fetched_at = 0')
    db.close()
    await until(async () =>
      (await c.ok('analytics.report', { days: 7, all: true })).each.some(
        (x: any) => x.replies === 4,
      ),
    )
    bl().posts.unshift({
      id: 'hand',
      title: 'By hand',
      content: '<p>Typed <i>there</i>.</p>',
      published: new Date().toISOString(),
      url: 'https://rye.blogspot.com/hand.html',
    })
    await c.ok('posts.bringIn', { channel: 'blogger' })
    const [mine] = await c.ok<any[]>('posts.list', { q: 'By hand' })
    expect(mine.text).toBe('By hand\n\nTyped there.')
  })

  test('a day with too many calls is waited out', async () => {
    up.fail['blogger.googleapis.com/v3/blogs/11/posts'] = {
      method: 'POST',
      status: 403,
      body: {
        error: { message: 'Rate Limit Exceeded', errors: [{ reason: 'rateLimitExceeded' }] },
      },
    }
    const { id } = await c.ok('posts.save', { channels: ['blogger'], text: 'Later', action: 'now' })
    await until(async () => !!(await c.ok('posts.get', { id })).targets[0].retryAt)
    expect(bl().posts.some((x) => x.title === 'Later')).toBe(false)
  })
})
