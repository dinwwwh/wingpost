// A Tumblr blog, through an app of your own.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectTumblr,
  serverDb,
  signIn,
  signInOn,
  until,
  uploadMp4,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
})
const post = async (text: string, more: object = {}) =>
  (await c.ok('posts.save', { channels: ['tumblr'], text, action: 'now', ...more })).id
const publish = async (text: string, more: object = {}) =>
  waitForPost(c, await post(text, more), 'published')
/** Tries a post again now, until it is out. */
const hurried = (id: string) =>
  until(async () => {
    const db = serverDb(s)
    const sql = "UPDATE jobs SET run_at = ? WHERE status = 'pending' AND kind LIKE 'post%'"
    db.run(sql, [Date.now()])
    db.run('UPDATE post_targets SET retry_at = NULL')
    db.close()
    return (await c.ok('posts.get', { id })).status === 'published'
  })
const channel = async (id = 'tumblr') =>
  (await c.ok<any[]>('channels.list')).find((x) => x.id === id)
const tb = () => up.state.tb
const sent = (n = 0) => tb().posts[n]
const kinds = (p: any) => p.content.map((b: any) => b.subtype ?? b.type)

describe('a Tumblr blog', () => {
  test('you sign in with an app of your own, and pick the blog', async () => {
    await c.ok('channels.add', { platform: 'tumblr' })
    await c.ok('channels.saveKeys', {
      id: 'tumblr',
      keys: { clientId: 'tb-app', clientSecret: 'wrong' },
    })
    expect(await c.err('channels.connect', { id: 'tumblr' })).toContain('Copy both again')
    await c.ok('channels.saveKeys', { id: 'tumblr', keys: { clientSecret: 'tb-secret' } })
    const late = await signInOn(c, 'tumblr', 'tumblr', 'old-code')
    expect(decodeURIComponent(late.headers.get('location')!)).toMatch(/Connect.once.more/)
    const back = await connectTumblr(c)
    expect(back.headers.get('location')).toContain('connected=1')
    const { account, choices } = await channel()
    expect(account).toMatchObject({ name: 'Bread & co', handle: '@breads' })
    expect(choices.map((x: any) => x.name)).toEqual(['Bread & co (@breads)', 'Cakes (@cakes)'])
    const all = JSON.stringify(await c.ok('channels.list'))
    for (const secret of ['tb-secret', 'tb-token', 'tb-again']) expect(all).not.toContain(secret)

    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/channels`)
    await page
      .getByRole('button', { name: /^Tumblr/ })
      .first()
      .click()
    await see(page.locator('.chan-detail'), 'Connected')
    await page.getByLabel('Post as').selectOption({ label: 'Cakes (@cakes)' })
    await until(async () => (await channel()).account.name === 'Cakes')
    await shot(page, 'tumblr-channel')
    await page.close()
    await c.ok('channels.choose', { id: 'tumblr', accountId: 't:breads' })
  })

  test('the words keep their look, and the hashtags become tags', async () => {
    const text = [
      'Open **late** 🍞 with @millers, see https://bakery.example/menu',
      'and [book](https://bakery.example/book) or [@millers](https://millers.example).',
      '',
      '> Best #bread in town',
      '',
      '`BREAD10`',
      '',
      '#bakery #openlate',
    ].join('\n')
    const p = await publish(text, { noCard: true })
    const it = sent()
    expect(p.targets[0].remoteUrl).toBe(`https://www.tumblr.com/breads/${it.id_string}`)
    expect(it.tags).toEqual(['bread', 'bakery', 'openlate'])
    const [first, quote, code, ...rest] = it.content
    expect(rest).toEqual([])
    expect(first.text).toBe(
      'Open late 🍞 with @millers, see https://bakery.example/menu\nand book or @millers.',
    )
    const said = (f: any) => Array.from(first.text).slice(f.start, f.end).join('')
    expect(first.formatting.map((f: any) => [f.type, said(f), f.url ?? f.blog?.uuid])).toEqual(
      expect.arrayContaining([
        ['bold', 'late', undefined],
        ['mention', '@millers', 't:millers'],
        ['link', 'https://bakery.example/menu', 'https://bakery.example/menu'],
        ['link', 'book', 'https://bakery.example/book'],
        ['link', '@millers', 'https://millers.example'],
      ]),
    )
    expect(first.formatting).toHaveLength(5)
    expect(quote).toEqual({ type: 'text', subtype: 'indented', text: 'Best #bread in town' })
    expect(code.text).toBe('BREAD10')
  })

  test('a long text goes out whole, cut between two words', async () => {
    const words = Array.from({ length: 1400 }, (_, i) => `word${i}`).join(' ')
    await publish(words)
    expect(sent().content.length).toBe(3)
    expect(
      sent()
        .content.map((b: any) => b.text)
        .join(' '),
    ).toBe(words)
  })

  test('a link shows as a card, and a YouTube video plays', async () => {
    for (const text of [
      'Our menu https://bakery.example/menu',
      'Our [menu](https://bakery.example/menu)',
    ]) {
      await publish(text)
      expect(sent().content[1]).toEqual({ type: 'link', url: 'https://bakery.example/menu' })
    }
    await publish('Watch https://youtu.be/dQw4w9WgXcQ')
    expect(sent().content[1]).toMatchObject({ type: 'video', provider: 'youtube' })
  })

  test('photos stand two in a row over the words, with their alt text, or under them', async () => {
    const pics = []
    for (const n of ['one', 'two', 'three']) pics.push(await uploadPng(c, `${n}.png`, `Loaf ${n}`))
    const media = pics.map((m) => ({ id: m.id }))
    await publish('Three loaves\n\nFresh', { media })
    expect(kinds(sent())).toEqual(['image', 'image', 'image', 'text', 'text'])
    expect(sent().content[1].alt_text).toBe('Loaf two')
    const rows = (p: any) => p.layout[0].display.map((r: any) => r.blocks)
    expect(rows(sent())).toEqual([[0], [1, 2], [3], [4]])
    await publish('Three loaves\n\nFresh', { media, textAbove: true })
    expect(kinds(sent())).toEqual(['text', 'text', 'image', 'image', 'image'])
    expect(rows(sent())).toEqual([[0], [1], [2], [3, 4]])
  })

  test('a video goes out, and the next one waits while Tumblr works on it', async () => {
    const clip = await uploadMp4(c)
    up.fail['/v2/blog/t:breads/posts'] = {
      status: 403,
      method: 'POST',
      body: { errors: [{ code: 8010, title: 'Forbidden', detail: 'Transcoding' }] },
    }
    const id = await post('Kneading', { media: [{ id: clip.id }] })
    await until(async () => up.fail['/v2/blog/t:breads/posts']?.times === 0)
    await hurried(id)
    expect(sent().content[0]).toMatchObject({ type: 'video', media: { type: 'video/mp4' } })
  })

  test('a post whose answer was lost is not sent twice', async () => {
    const before = tb().posts.length
    up.fail['/v2/blog/t:breads/posts'] = {
      status: 500,
      body: '',
      method: 'POST',
      done: true,
    }
    const id = await post('Only once')
    await until(async () => tb().posts.length > before)
    await hurried(id)
    expect(tb().posts.length).toBe(before + 1)
  })

  test('a post is changed with its photos kept, and deleted', async () => {
    const bread = await uploadPng(c, 'bread.png', 'A loaf')
    const p = await publish('Fresh bread', { media: [{ id: bread.id }] })
    const [photo] = sent().content
    const { failed } = await c.ok('posts.reword', {
      id: p.id,
      channels: ['tumblr'],
      text: 'Fresh **rye** #rye',
    })
    expect(failed).toEqual([])
    expect(sent().content[0]).toEqual(photo)
    expect(sent().content[1]).toMatchObject({ text: 'Fresh rye #rye' })
    expect(sent().tags).toEqual(['rye'])
    // Someone deleted it on Tumblr.
    const all = tb().posts
    tb().posts = []
    const again = { id: p.id, channels: ['tumblr'], text: 'Rye' }
    expect((await c.ok('posts.reword', again)).failed[0].error).toContain('no longer on Tumblr')
    tb().posts = all
    const id = sent().id_string
    await c.ok('posts.remove', { id: p.id })
    await until(async () => !tb().posts.some((x: any) => x.id_string === id))
  })

  test('a post comes back to the top of the blog some hours later', async () => {
    const p = await publish('Again', { repost: 8 })
    const db = serverDb(s)
    db.run("UPDATE jobs SET run_at = ? WHERE kind = 'post.repost' AND status = 'pending'", [
      Date.now(),
    ])
    db.close()
    const id = p.targets[0].remoteId
    await until(async () => tb().posts.some((x: any) => x.parent_post_id === id))
    expect(sent()).toMatchObject({ content: [], parent_tumblelog_uuid: 't:breads' })
  })

  test('what people say comes to the Inbox, to be answered on Tumblr', async () => {
    const p = await publish('What do you think?')
    const id = p.targets[0].remoteId
    tb().say(id, 'cleo', 'So good')
    tb().say(id, 'bob', 'I went there', 'reblog_with_content')
    tb().say(id, 'dan', 'Me too', 'reply_to_comment')
    tb().say(id, 'eve', 'nothing', 'like')
    // Your own answer, written there.
    tb().say(id, 'breads', 'Thank you')
    await c.ok('inbox.sync')
    const { threads } = await c.ok('inbox.threads', {})
    const its = threads.filter((t: any) => t.postText === 'What do you think?')
    expect(its.map((t: any) => t.handle).toSorted()).toEqual(['@bob', '@cleo', '@dan'])
    const { key } = its.find((t: any) => t.handle === '@cleo')
    expect(await c.err('inbox.reply', { key, text: 'Thank you' })).toContain('Tumblr')
  })

  test('likes, reblogs, answers and followers are counted', async () => {
    const p = await publish('Count me')
    Object.assign(sent().notes, { total_notes: 9, total_likes: 5, total_reblogs: 3 })
    const db = serverDb(s)
    db.run('UPDATE metrics SET fetched_at = 0')
    db.close()
    const report = () => c.ok('analytics.report', { days: 7, all: true })
    const each = async () => (await report()).each.find((x: any) => x.postId === p.id)
    await until(async () => (await each())?.likes === 5)
    expect(await each()).toMatchObject({ likes: 5, reposts: 3, replies: 1 })
    await until(async () => (await report()).followers[0]?.count === 31)
  })

  test('what you posted in the Tumblr app comes in', async () => {
    const now = Math.floor(Date.now() / 1000)
    const base = { ...sent(), notes: {}, timestamp: now - 60, tags: ['rye bread'] }
    const photo = {
      type: 'image',
      media: [{ type: 'image/png', url: 'https://files.example/dot.png' }],
    }
    tb().posts.unshift(
      { ...base, id_string: '11', content: [photo, { type: 'text', text: 'By hand' }] },
      { ...base, id_string: '12', content: [], trail: [{ content: [] }], parent_post_id: '1' },
    )
    const older = { ...base, content: [{ type: 'text', text: 'Long ago' }], tags: [] }
    for (let i = 0; i < 25; i++)
      tb().posts.push({ ...older, id_string: `2${i}`, timestamp: now - 86400 - i })
    expect(await c.ok('posts.bringIn', { channel: 'tumblr' })).toMatchObject({ added: 26 })
    const texts = (await c.ok<any[]>('posts.list', { status: ['published'] })).map((x) => x.text)
    expect(texts).toContain('By hand\n\n#ryebread')
  })

  test('what you post in the Tumblr app goes to your other channels too, with its photo', async () => {
    await c.ok('channels.add', { platform: 'bluesky' })
    const keys = { handle: 'me.bsky.social', appPassword: 'app-pass-1234' }
    await c.ok('channels.saveKeys', { id: 'bluesky', keys })
    await c.ok('channels.test', { id: 'bluesky' })
    const to = { channels: ['bluesky'], become: 'draft', text: '{title}' }
    await c.ok('feeds.add', { from: 'tumblr', ...to })
    const url = 'https://files.example/dot.png'
    const photo = { type: 'image', alt_text: 'A dot', media: [{ type: 'image/png', url }] }
    const at = Math.floor(Date.now() / 1000) + 1
    const made = { id_string: '13', timestamp: at, tags: [] }
    const content = [photo, { type: 'text', text: 'Out of the oven' }]
    tb().posts.unshift({ ...sent(), ...made, content })
    const mine = async () =>
      (await c.ok<any[]>('posts.list', { status: ['draft'] })).find(
        (x) => x.text === 'Out of the oven',
      )
    await until(async () => {
      const db = serverDb(s)
      db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'feeds.own' AND status = 'pending'")
      db.close()
      return !!(await mine())
    })
    expect((await mine()).media[0].alt).toBe('A dot')
    for (const f of await c.ok('feeds.list')) await c.ok('feeds.remove', { id: f.id })
  })

  test('the sign-in renews itself, and says so once Tumblr ended it', async () => {
    const db = serverDb(s)
    const before = tb().given
    // Tumblr ended the one it gave: the next call gets a new one first.
    up.fail['/v2/blog/t:breads/posts'] = { status: 401, method: 'POST', body: {} }
    await publish('Renewed')
    expect(tb().given).toBe(before + 1)
    tb().given += 5
    const id = await post('Signed out')
    await waitForPost(c, id, 'failed')
    expect((await channel()).lastError).toContain('Reconnect Tumblr')
    db.close()
    await signInOn(c, 'tumblr')
    await c.ok('posts.retry', { id })
    await waitForPost(c, id, 'published')
  })

  test('the other blog is a channel of its own, with a sign-in of its own', async () => {
    expect((await channel()).others).toEqual([])
    const { id } = await c.ok('channels.add', { platform: 'tumblr', app: 'tumblr' })
    tb().given = 0
    const back = await signInOn(c, id, 'tumblr')
    expect(back.headers.get('location')).toContain('connected=1')
    expect((await channel(id)).account.name).toBe('Cakes')
    await c.ok('channels.remove', { id })
  })

  test('the preview shows the post as Tumblr does', async () => {
    await signInOn(c, 'tumblr')
    const media = []
    for (const n of ['a', 'b', 'c']) media.push({ id: (await uploadPng(c, `${n}.png`, n)).id })
    const draft = await c.ok('posts.save', {
      channels: ['tumblr'],
      action: 'draft',
      text: 'Fresh **bread**, [book a table](https://bakery.example/book)\n\n> The best in town\n\n#bakery #bread',
      media,
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
    await login(page, 'write', 'Desk')
    await page.goto(`${s.base}?post=${draft.id}`)
    const pv = page.locator('.pv-p-tumblr')
    await see(pv, '#bakery #bread')
    expect(await pv.locator('.pvm-g').count()).toBe(2)
    await see(pv.locator('b'), 'bread')
    // A button under a post shows on other channels only.
    const marks = page.getByRole('group', { name: 'Formatting' }).getByRole('button')
    expect(await marks.evaluateAll((all) => all.map((x) => x.ariaLabel))).toEqual([
      'Bold',
      'Italic',
      'Link',
      'Quote',
    ])
    await shot(page, 'tumblr-preview')
    await page.close()
  })
})
