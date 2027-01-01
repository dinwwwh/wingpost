// listmonk: a post also goes out as an email, to the subscribers of the person's own server.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, serverDb, signIn, until, uploadPng, waitForPost } from './harness'

openBrowser()

const lm = () => up.state.lm
let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
})
const publish = async (text: string, more: object = {}, status = 'published') => {
  const { id } = await c.ok('posts.save', { channels: ['listmonk'], text, action: 'now', ...more })
  return waitForPost(c, id, status)
}
/** The same test again, as after a change there. */
const tested = async (list?: string) => {
  await c.ok('channels.saveKeys', { id: 'listmonk', keys: { list: list ?? '' } })
  const r = await c.ok('channels.test', { id: 'listmonk' })
  return r.error ?? r.account.name
}

describe('listmonk', () => {
  test('connects with an API user, and says what is wrong', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/channels`)
    await page.getByRole('button', { name: 'listmonk', exact: true }).click()
    const about = page.locator('.chan-detail')
    const test = page.getByRole('button', { name: /^(Save and test|Test connection)$/ })
    // As copied from its dashboard.
    await page.getByLabel('Address of listmonk').fill('https://lists.example/admin/lists')
    await page.getByLabel('API user').fill('wingpost')
    await page.getByLabel('Token').fill('not-this')
    await test.click()
    await see(about, 'lists.example does not let this API user in.')
    lm().root = 'http://localhost:9000'
    await page.getByLabel('Token').fill('lm-token')
    await test.click()
    await see(about, 'listmonk does not know its own address yet.')
    lm().root = 'https://lists.example'
    await test.click()
    await see(about, 'Connected as Bread letter')
    await shot(page, 'listmonk-setup')
    // Another list needs no new token.
    await page.getByLabel('List (if you have several)').fill('Cake')
    await test.click()
    await see(about, 'There is no list of that name.')
    await page.getByLabel('List (if you have several)').fill('')
    await test.click()
    await see(about, 'Connected as Bread letter')
    expect(JSON.stringify(await c.ok('channels.list'))).not.toContain('lm-token')
    await page.close()
  })

  test('with several lists, it asks which one to email', async () => {
    lm().lists.push({ id: 2, name: 'Friends', type: 'private', optin: 'single' })
    expect(await tested()).toBe(
      'Type the name of the list to email. There are “Bread letter”, “Friends”.',
    )
    expect(await tested('Cake')).toStartWith('There is no list of that name.')
    expect(await tested('bread letter')).toBe('Bread letter')
  })

  test('a post is emailed with its subject, photos, buttons and links that are counted', async () => {
    const photo = await uploadPng(c, 'loaf.png')
    const post = await publish(
      [
        '# Rye **bread** {{ now }}',
        'Slow is *good*, {{ name }}: [how](https://a.example/how?x=1&y=2) and https://a.example/b',
        'https://youtu.be/dQw4w9WgXcQ',
        '[[Order now]](https://a.example/order)',
        // listmonk cannot count these.
        '[[Write us]](mailto:ana@a.example)',
        'https://a.example/b%C3%A1nh',
        '#bread #baking',
      ].join('\n\n'),
      { media: [{ id: photo.id, alt: 'A "loaf"' }] },
    )
    const [sent] = lm().campaigns
    expect(sent).toMatchObject({
      name: 'Rye bread {{ now }}',
      subject: 'Rye bread {{ "{{" }} now }}',
      lists: [{ id: 1 }],
      status: 'running',
      content_type: 'html',
      tags: ['bread', 'baking'],
      altbody: expect.stringContaining(
        'Slow is good, {{ "{{" }} name }}: how https://a.example/how',
      ),
    })
    expect(sent.body.split('\n')).toEqual([
      expect.stringMatching(
        /^<p><img src="https:\/\/lists\.example\/uploads\/loaf\.\w+" alt="A &quot;loaf&quot;"><\/p>$/,
      ),
      '<p>Slow is <em>good</em>, {{ "{{" }} name }}: <a href="https://a.example/how?x=1&amp;y=2@TrackLink">how</a> and <a href="https://a.example/b@TrackLink">https://a.example/b</a></p>',
      '<p><a href="https://youtu.be/dQw4w9WgXcQ@TrackLink">https://youtu.be/dQw4w9WgXcQ</a></p>',
      '<p><a class="button" href="https://a.example/order@TrackLink">Order now</a></p>',
      '<p><a class="button" href="mailto:ana@a.example">Write us</a></p>',
      '<p><a href="https://a.example/b%C3%A1nh">https://a.example/b%C3%A1nh</a></p>',
    ])
    expect(post.targets[0].remoteUrl).toBe(`https://lists.example/archive/${sent.uuid}`)
  })

  test('headings, quotes, code, numbered lists and tables look right in the email', async () => {
    await publish(
      [
        '# Recipe',
        '## You need',
        '> Flour first',
        '3. water\n4. salt',
        '| Flour | Grams |\n| --- | --- |\n| Rye | 500 |',
        '```\nbake < 1h\n  cool\n```',
        '---',
        'Enjoy',
      ].join('\n\n'),
    )
    expect(lm().campaigns[0].body.replace(/>\n+(?=<)/g, '>')).toBe(
      '<h2>You need</h2><blockquote><p>Flour first</p></blockquote>' +
        '<ol start="3"><li>water</li><li>salt</li></ol>' +
        '<table border="1" cellpadding="6" style="border-collapse:collapse">' +
        '<thead><tr><th>Flour</th><th>Grams</th></tr></thead>' +
        '<tbody><tr><td>Rye</td><td>500</td></tr></tbody></table>' +
        '<pre style="white-space:pre-wrap"><code>bake &lt; 1h\n  cool</code></pre><hr><p>Enjoy</p>',
    )
  })

  test('a new post says that it goes to everyone on the list', async () => {
    const { id } = await c.ok('posts.save', {
      channels: ['listmonk'],
      text: 'Not sent yet',
      action: 'draft',
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}?post=${id}`)
    await see(
      page.getByRole('dialog'),
      'Goes to everyone on Bread letter by email, which cannot be taken back.',
    )
    await shot(page, 'listmonk-draft')
    // Without words, the photo gives the subject.
    const photo = await uploadPng(c, 'loaf.png')
    const post = { channels: ['listmonk'], text: '', media: [{ id: photo.id }], action: 'draft' }
    await page.goto(`${s.base}?post=${(await c.ok('posts.save', post)).id}`)
    await see(page.locator('.pv-article-title'), 'A tiny test image')
    await page.close()
  })

  /** Sends one whose answer gets lost, and lets it try again until it is out. What listmonk has of it. */
  const lost = async (text: string, done: boolean) => {
    up.fail['/api/campaigns/'] = { status: 504, body: '', method: 'PUT', done }
    const { id } = await c.ok('posts.save', { channels: ['listmonk'], text, action: 'now' })
    await until(async () => up.fail['/api/campaigns/'].times === 0)
    // Emails to another list, and one of the same name that is not this post.
    const at = new Date().toISOString()
    const one = { status: 'finished', created_at: at, started_at: at, updated_at: at }
    const others = Array.from({ length: 100 }, (_, i) => ({ ...one, id: 1000 + i, lists: [] }))
    lm().campaigns.unshift(...others, { ...one, id: 9, name: text, lists: [{ id: 1 }] })
    await until(async () => {
      const db = serverDb(s)
      const sql = "UPDATE jobs SET run_at = ? WHERE status = 'pending' AND kind LIKE 'post%'"
      db.run(sql, [Date.now()])
      db.close()
      return (await c.ok('posts.get', { id })).status === 'published'
    })
    return lm().campaigns.filter((x) => x.subject === text)
  }
  test('an email whose answer was lost is not sent twice', async () => {
    expect((await lost('Lost loaf', true)).map((x) => x.status)).toEqual(['running'])
    // This one never started.
    expect((await lost('Late loaf', false)).map((x) => x.status)).toEqual(['running', 'draft'])
  })

  test('you are told when the email reached nobody', async () => {
    const post = await publish('To nobody')
    Object.assign(lm().campaigns[0], { status: 'finished', sent: 0, to_send: 0 })
    const db = serverDb(s)
    db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'post.stays'")
    db.close()
    await until(async () =>
      JSON.stringify(await c.ok('posts.get', { id: post.id })).includes('went to nobody'),
    )
    const other = await publish('Stopped there')
    Object.assign(lm().campaigns[0], { status: 'cancelled', sent: 3, to_send: 9 })
    const db2 = serverDb(s)
    db2.run("UPDATE jobs SET run_at = 0 WHERE kind = 'post.stays'")
    db2.close()
    await until(async () =>
      JSON.stringify(await c.ok('posts.get', { id: other.id })).includes(
        'The email went to 3 of 9 people, then it was cancelled in listmonk.',
      ),
    )
  })

  test('opened emails, followed links and subscribers are counted', async () => {
    const post = await publish('Count me')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}?post=${post.id}`)
    await see(page.getByRole('group', { name: 'How it did' }), 'listmonk: No numbers yet')
    await page.close()
    Object.assign(lm().campaigns[0], { views: 12, clicks: 4 })
    const db = serverDb(s)
    db.run('UPDATE metrics SET fetched_at = 0')
    db.close()
    await until(async () => {
      const { each, followers } = await c.ok('analytics.report', { days: 7, all: true })
      const it = each.find((x: any) => x.postId === post.id)
      return it?.impressions === 12 && it.clicks === 4 && followers[0]?.count === 40
    })
  })

  test('emails written in listmonk can be counted too', async () => {
    const at = new Date(Date.now() - 86_400_000).toISOString()
    const one = { status: 'finished', started_at: at, updated_at: at, lists: [{ id: 1 }] }
    lm().campaigns.push(
      { ...one, id: 71, uuid: 'a-b', name: 'By hand', archive: true, archive_slug: 'by-hand' },
      { ...one, id: 72, name: 'Not sent', status: 'draft', started_at: null },
      { ...one, id: 73, name: 'For friends', lists: [{ id: 2 }] },
    )
    await c.ok('posts.bringIn', { channel: 'listmonk' })
    const all = await c.ok('posts.list', { status: ['published'] })
    const found = (text: string) => all.find((p: any) => p.text === text)
    expect(found('By hand').targets[0].remoteUrl).toBe('https://lists.example/archive/by-hand')
    expect([found('Not sent'), found('For friends')]).toEqual([undefined, undefined])
  })

  test('an email cannot be taken back, and a private list has no page to link to', async () => {
    expect(await tested('friends')).toBe('Friends')
    const post = await publish('Only for friends')
    expect(lm().campaigns[0]).toMatchObject({ lists: [{ id: 2 }], archive: false })
    expect(post.targets[0].remoteUrl).toBeNull()
    await c.ok('posts.remove', { id: post.id })
    await until(async () =>
      JSON.stringify(await c.call('posts.get', { id: post.id })).includes(
        'An email cannot be taken back.',
      ),
    )
  })
})
