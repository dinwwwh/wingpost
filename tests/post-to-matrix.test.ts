// Matrix rooms: posts go there from the person's own account, and what people answer comes back.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectMastodon,
  connectTelegram,
  serverDb,
  signIn,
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
const mx = () => up.state.mx
const post = async (text: string, more: object = {}) =>
  (await c.ok('posts.save', { channels: ['matrix'], text, action: 'now', ...more })).id
const publish = async (text: string, more: object = {}) =>
  waitForPost(c, await post(text, more), 'published')
const channel = async () => (await c.ok<any[]>('channels.list')).find((x) => x.id === 'matrix')
const inThread = (root: string) => ({ 'm.relates_to': { rel_type: 'm.thread', event_id: root } })

describe('a Matrix room', () => {
  test('you sign in with your Matrix name and pick the room', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/channels`)
    await page.getByRole('button', { name: 'Matrix', exact: true }).click()
    const about = page.locator('.chan-detail')
    const save = page.getByRole('button', { name: /^(Save and test|Test connection)$/ })
    await page.getByLabel('Matrix name').fill('ana:mx.example')
    await page.getByLabel('Password').fill('wrong')
    await save.click()
    await see(about, 'A Matrix name looks like @ana:matrix.org')
    await page.getByLabel('Matrix name').fill('@ana:mx.example')
    await page.getByLabel('Password').fill('wrong')
    await save.click()
    await see(about, 'mx.example does not take this name and password.')
    // Rooms it cannot post to are not offered.
    mx().rooms = [
      { id: '!space', name: 'All of us', space: true },
      { id: '!secret', name: 'Secret', encrypted: true },
      { id: '!bob', name: 'Bob', direct: true },
      { id: '!read', name: 'Read only', power: { events_default: 50 } },
      // Who made an older room has no more say there than it lists.
      { id: '!old', name: 'Old', by: 'ana', version: '11', power: { events_default: 50 } },
    ]
    await page.getByLabel('Password').fill('mx-secret')
    await save.click()
    await see(about, 'This account is in no room that it can post to.')
    mx().rooms.push(
      { id: '!talk', name: 'Talk' },
      { id: '!mine', name: 'Mine', by: 'ana', power: { events_default: 50 } },
      {
        id: '!news',
        name: 'Bread news',
        alias: '#news:mx.example',
        people: 4,
        power: { users: { '@ana:mx.example': 100 } },
      },
    )
    await save.click()
    await see(about, 'Connected')
    // Those where it has a say come first, and another is one pick away.
    expect((await channel()).choices.map((x: any) => x.name)).toEqual([
      'Mine',
      'Bread news',
      'Talk',
    ])
    await page.getByLabel('Post as').selectOption('Bread news')
    await see(about, '#news:mx.example')
    mx().rooms = mx().rooms.filter((r: any) => r.id !== '!mine')
    await c.ok('channels.test', { id: 'matrix' })
    await shot(page, 'matrix-setup')
    // The password was used once: it is not on the disk.
    expect(JSON.stringify(await c.ok('channels.list'))).not.toMatch(/mx-secret|mx-token/)
    const db = serverDb(s)
    expect(JSON.stringify(db.query('SELECT * FROM channels').all())).not.toContain('mx-secret')
    db.close()
    await page.close()
  })

  test('a post shows its bold words, links, quotes and code, and tells who is named in it', async () => {
    const text = [
      'Open **late** <b> & _not_ early, @bob:mx.example',
      '> Best bread',
      '> in town',
      'Take',
      '`BREAD10`',
      'or [book](https://bakery.example/book?a=1&b=2)',
    ].join('\n')
    const p = await publish(text, { pin: true })
    const [m] = mx().events
    expect(m.content).toMatchObject({
      'msgtype': 'm.text',
      'body':
        'Open late <b> & not early, @bob:mx.example\n> Best bread\n> in town\nTake\n`BREAD10`\nor book https://bakery.example/book?a=1&b=2',
      'formatted_body':
        'Open <strong>late</strong> &lt;b&gt; &amp; <em>not</em> early, <a href="https://matrix.to/#/@bob:mx.example">@bob:mx.example</a><blockquote>Best bread<br>in town</blockquote>Take<br><code>BREAD10</code><br>or <a href="https://bakery.example/book?a=1&amp;b=2">book</a>',
      'm.mentions': { user_ids: ['@bob:mx.example'] },
    })
    expect(p.targets[0].remoteUrl).toBe(
      `https://matrix.to/#/%23news%3Amx.example/${encodeURIComponent(m.event_id)}?via=mx.example`,
    )
    await until(async () => mx().pinned.length > 0)
    expect(mx().pinned).toEqual([m.event_id])
    // Changed from here, without telling Bob again.
    const reword = (words: string) =>
      c.ok('posts.reword', { id: p.id, channels: ['matrix'], text: words })
    expect((await reword('Open **later**, @bob:mx.example')).failed).toEqual([])
    expect(mx().events.at(-1).content).toMatchObject({
      'body': '* Open later, @bob:mx.example',
      'm.mentions': {},
      'm.new_content': { body: 'Open later, @bob:mx.example', msgtype: 'm.text' },
      'm.relates_to': { rel_type: 'm.replace', event_id: m.event_id },
    })
    // Someone deleted it in their Matrix app.
    m.content = {}
    expect((await reword('Open')).failed[0].error).toBe('The post is no longer on Matrix.')
    await c.ok('posts.remove', { id: p.id })
  })

  test('photos go along with the text, and the rest of a thread under the post', async () => {
    mx().events = []
    const bread = await uploadPng(c, 'bread.png', 'A loaf on a table')
    const oven = await uploadMp4(c)
    const p = await publish('**Look**', {
      media: [{ id: bread.id }, { id: oven.id }],
      thread: ['Baked at 5'],
      firstComment: 'Come by',
    })
    const [photo, video, five, by, ...more] = mx().events
    expect(more).toEqual([])
    expect(photo.content).toMatchObject({
      msgtype: 'm.image',
      body: 'Look',
      formatted_body: '<strong>Look</strong>',
      filename: 'bread.png',
      info: { mimetype: 'image/png' },
    })
    expect(photo.content.url).toStartWith('mxc://mx.example/')
    expect(video.content.msgtype).toBe('m.video')
    expect(video.content.filename).toBeUndefined()
    for (const m of [five, by])
      expect(m.content['m.relates_to']).toMatchObject({
        rel_type: 'm.thread',
        event_id: photo.event_id,
      })
    expect([five.content.body, by.content.body]).toEqual(['Baked at 5', 'Come by'])
    // The words under the photo changed, with the photo still there.
    await c.ok('posts.reword', { id: p.id, channels: ['matrix'], text: 'Look here' })
    expect(mx().events.at(-1).content['m.new_content']).toMatchObject({
      msgtype: 'm.image',
      url: photo.content.url,
      filename: 'bread.png',
      body: 'Look here',
    })
    // Deleted whole.
    await c.ok('posts.remove', { id: p.id })
    await until(async () => [photo, video, five, by].every((m) => !m.content.msgtype))
  })

  test('a post whose answer was lost is not sent twice', async () => {
    mx().events = []
    const photos = [await uploadPng(c, 'one.png'), await uploadPng(c, 'two.png')]
    up.fail['/send/m.room.message/'] = { status: 502, body: 'away', times: 1, done: true }
    const p = await publish('Once', {
      media: photos.map((x) => ({ id: x.id })),
      thread: ['And more'],
    })
    expect(up.fail['/send/m.room.message/'].times).toBe(0)
    const sent = mx().events.filter((e) => e.type === 'm.room.message')
    expect(sent.map((e) => e.content.msgtype)).toEqual(['m.image', 'm.image', 'm.text'])
    expect(p.targets[0].remoteId).toBe(sent[0].event_id)
    await c.ok('posts.remove', { id: p.id })
    // Also when the server is asked so late that it forgot.
    mx().forgets = true
    mx().say('ana', { body: 'Twice' })
    up.fail['/send/m.room.message/'] = { status: 502, body: 'away', times: 1, done: true }
    const late = await publish('Twice')
    expect(up.fail['/send/m.room.message/'].times).toBe(0)
    const twice = mx().events.filter((e) => e.content.body === 'Twice')
    expect(twice).toHaveLength(2)
    expect(late.targets[0].remoteId).toBe(twice[1].event_id)
    mx().forgets = false
    await c.ok('posts.remove', { id: late.id })
  })

  test('a photo that failed goes out later, and all are deleted however much was said in between', async () => {
    mx().events = []
    const three = [
      await uploadPng(c, 'a.png', 'A'),
      await uploadPng(c, 'b.png', 'B'),
      await uploadPng(c, 'c.png', 'C'),
    ]
    up.fail['/send/m.room.message/'] = { status: 403, body: '{}', times: 1, after: 2 }
    const id = await post('Three', { media: three.map((x) => ({ id: x.id })) })
    await waitForPost(c, id, 'failed')
    const [first] = mx().events
    // Someone else's mark does not count.
    mx().say('bob', {
      'body': 'C',
      'app.wingpost.first': first.event_id,
      'app.wingpost.file': 2,
    })
    for (let i = 0; i < 60; i++) mx().say('cleo', { body: `Talk ${i}` })
    await c.ok('posts.retry', { id })
    await waitForPost(c, id, 'published')
    const mine = () => mx().events.filter((e) => e.sender === '@ana:mx.example')
    expect(mine().map((e) => e.content.body)).toEqual(['Three', 'B', 'C'])
    await c.ok('posts.remove', { id })
    await until(async () => mine().every((e) => !e.content.msgtype))
    expect(mx().events.filter((e) => e.content.msgtype)).toHaveLength(61)
  })

  test('nothing is sent to a room that was made an encrypted one', async () => {
    mx().events = []
    const news = mx().rooms.find((r: any) => r.id === '!news')
    news.encrypted = true
    const p = await waitForPost(c, await post('Secret?'), 'failed')
    expect(p.targets[0].error).toContain('The room is encrypted now. Pick another one.')
    expect(mx().events).toEqual([])
    news.encrypted = false
    await c.ok('channels.test', { id: 'matrix' })
    await c.ok('posts.remove', { id: p.id })
  })

  test('someone you name by a short name is told, and whole names stay as they are', async () => {
    mx().events = []
    const save = (matrix: string) => ({ name: 'bob', on: { matrix } })
    for (const wrong of ['bob', '@bob:mx.example:abc'])
      expect(await c.err('mentions.save', save(wrong))).toContain('enter their whole name')
    await c.ok('mentions.save', save('@bob/home:mx.example:8448'))
    const p = await publish('Hi @bob, @bob:homeserver and @bob:other.example.')
    expect(mx().events[0].content.body).toBe(
      'Hi @bob/home:mx.example:8448, @bob:homeserver and @bob:other.example.',
    )
    expect(mx().events[0].content['m.mentions'].user_ids).toEqual([
      '@bob/home:mx.example:8448',
      '@bob:homeserver',
      '@bob:other.example',
    ])
    await c.ok('posts.remove', { id: p.id })
    await c.ok('mentions.remove', { name: 'bob' })
  })

  test('what people answer comes to the inbox, where you like it and answer', async () => {
    mx().events = []
    const p = await publish('Rye today')
    const id = p.targets[0].remoteId
    mx().say('cleo', { body: 'Nice weather' })
    const bob = mx().say('bob', {
      'body': '> <@ana:mx.example> Rye today\n\nIs it vegan?',
      'm.relates_to': { 'm.in_reply_to': { event_id: id } },
    })
    mx().say('cleo', { body: 'I love it', ...inThread(id) })
    const asked = mx().say('cleo', {
      'body': 'Ana, are you open?',
      'm.mentions': { user_ids: ['@ana:mx.example'] },
    })
    for (let i = 0; i < 7; i++) mx().say('cleo', { body: `Talk ${i}` })
    await c.ok('inbox.sync')
    const { threads } = await c.ok('inbox.threads', {})
    const of = async (key: string) => (await c.ok('inbox.thread', { key })).messages
    const all = await Promise.all(threads.map((t: any) => of(t.key)))
    const said = all.map((ms) => ms.filter((m: any) => !m.mine).map((m: any) => [m.author, m.text]))
    expect(said.toSorted((a, b) => b.length - a.length)).toEqual([
      [
        ['Bob B.', 'Is it vegan?'],
        ['cleo', 'I love it'],
      ],
      [['cleo', 'Ana, are you open?']],
    ])
    const { key } = threads[all.findIndex((ms) => ms.some((m: any) => m.text === 'I love it'))]
    const [vegan, love] = (await of(key)).filter((m: any) => !m.mine)
    const last = () => mx().events.at(-1)
    await c.ok('inbox.like', { id: vegan.id, on: true })
    expect(last()).toMatchObject({
      type: 'm.reaction',
      content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: bob, key: '👍' } },
    })
    const like = last()
    await c.ok('inbox.like', { id: vegan.id, on: false })
    expect(like.content).toEqual({})
    // Liked in her Matrix app meanwhile: it is the same like.
    const by = { 'm.relates_to': { rel_type: 'm.annotation', event_id: bob, key: '👍' } }
    mx().say('ana', by, Date.now(), 'm.reaction')
    const own = last()
    await c.ok('inbox.like', { id: vegan.id, on: true })
    expect(last()).toBe(own)
    await c.ok('inbox.like', { id: vegan.id, on: false })
    expect(own.content).toEqual({})
    await c.ok('inbox.reply', { key, id: love.id, text: 'Come **by**!' })
    await until(async () => last().content.body === 'Come by!')
    expect(last().content).toMatchObject({
      'formatted_body': 'Come <strong>by</strong>!',
      'm.mentions': { user_ids: ['@cleo:mx.example'] },
      'm.relates_to': { rel_type: 'm.thread', event_id: id, is_falling_back: false },
    })
    // Outside a thread, the answer names the message only.
    const other = threads.find((t: any) => t.key !== key).key
    await c.ok('inbox.reply', { key: other, text: 'Until six' })
    await until(async () => last().content.body === 'Until six')
    expect(last().content['m.relates_to']).toEqual({ 'm.in_reply_to': { event_id: asked } })
    // With a photo of your own.
    const cake = await uploadPng(c, 'cake.png')
    await c.ok('inbox.reply', { key: other, text: '', photo: { id: cake.id } })
    await until(async () => last().content.msgtype === 'm.image')
    expect(last().content).toMatchObject({
      'body': 'A tiny test image',
      'm.mentions': { user_ids: ['@cleo:mx.example'] },
      'm.relates_to': { 'm.in_reply_to': { event_id: asked } },
    })
    expect(last().content.filename).toBeUndefined()
    // Read again, nothing comes twice.
    await c.ok('inbox.sync')
    expect(await of(key)).toHaveLength(all[0].length + (all[0].length === 1 ? 2 : 1))
    await c.ok('posts.remove', { id: p.id })
  })

  test('answers to any photo of a post come with their own photos, and the talk of others stays out', async () => {
    mx().events = []
    const two = [await uploadPng(c, 'one.png'), await uploadPng(c, 'two.png')]
    const p = await publish('Two loaves', { media: two.map((x) => ({ id: x.id })) })
    const answer = (to: string) => ({ 'm.relates_to': { 'm.in_reply_to': { event_id: to } } })
    const [, second] = mx().events
    mx().say('bob', {
      msgtype: 'm.image',
      body: 'Mine',
      filename: 'my.png',
      ...answer(second.event_id),
    })
    const mine = mx().say('ana', { body: 'Lovely', ...answer(mx().events.at(-1).event_id) })
    mx().say('bob', { msgtype: 'm.image', body: 'raw.png', ...answer(mine) })
    // Bob and Cleo, about something else.
    const chat = mx().say('bob', { body: 'Coffee?' })
    mx().say('cleo', { body: 'At ten', ...answer(chat) })
    // Someone changed what they wrote.
    mx().say('cleo', {
      'body': '* Hm',
      'm.new_content': { msgtype: 'm.text', body: 'Hm' },
      'm.mentions': { user_ids: ['@ana:mx.example'] },
      'm.relates_to': { rel_type: 'm.replace', event_id: chat },
    })
    await c.ok('inbox.sync')
    const { threads } = await c.ok('inbox.threads', {})
    const all = await Promise.all(
      threads.map(async (t: any) => (await c.ok('inbox.thread', { key: t.key })).messages),
    )
    const i = threads.findIndex((t: any) => t.postText === 'Two loaves')
    expect(all[i].map((m: any) => [m.mine, m.text, m.files.map((f: any) => f.alt)])).toEqual([
      [false, 'Mine', ['']],
      [true, 'Lovely', []],
      [false, '', ['raw.png']],
    ])
    const others = all
      .flat()
      .filter((m: any) => ['Coffee?', 'At ten', 'Hm', '* Hm'].includes(m.text))
    expect(others).toEqual([])
    await c.ok('posts.remove', { id: p.id })
  })

  test('reactions and answers show in Analytics, and what you wrote in your Matrix app comes in', async () => {
    mx().events = []
    const p = await publish('Numbers')
    const id = p.targets[0].remoteId
    const react = (who: string, key: string) =>
      mx().say(
        who,
        { 'm.relates_to': { rel_type: 'm.annotation', event_id: id, key } },
        Date.now(),
        'm.reaction',
      )
    react('bob', '❤️')
    react('bob', '🎉')
    react('cleo', '👍')
    react('ana', '👍')
    mx().say('cleo', { body: 'Wow', ...inThread(id) })
    for (let i = 0; i < 7; i++) mx().say('cleo', { body: `Talk ${i}` })
    const report = () => c.ok('analytics.report', { days: 7, all: true })
    const each = async () => (await report()).each.find((x: any) => x.postId === p.id)
    await until(async () => (await each())?.likes === 2)
    expect(await each()).toMatchObject({ likes: 2, replies: 1 })
    // The people in the room, without yourself.
    await until(async () => (await report()).followers[0]?.count === 3)
    mx().say('ana', { body: 'Written by hand' }, Date.now() - 60_000)
    expect(await c.ok('posts.bringIn', { channel: 'matrix' })).toMatchObject({ added: 1 })
    const texts = (await c.ok<any[]>('posts.list', { status: ['published'] })).map((x) => x.text)
    expect(texts).toContain('Written by hand')
  })

  test('it says so when Matrix signed it out, or when it may not post in the room any more', async () => {
    const { rooms } = mx()
    mx().rooms = rooms.filter((r: any) => r.id !== '!news')
    const p = await waitForPost(c, await post('Where?'), 'failed')
    await c.call('channels.test', { id: 'matrix' })
    expect((await channel()).lastError).toContain(
      'can’t post in the room any more. Pick another one.',
    )
    await c.ok('channels.choose', { id: 'matrix', accountId: '!talk' })
    expect((await channel()).account.name).toBe('Talk')
    await c.ok('posts.remove', { id: p.id })
    mx().rooms = rooms
    // The other room is one press away, without the password.
    await c.ok('channels.test', { id: 'matrix' })
    const { others } = await channel()
    expect(others.map((x: any) => x.name)).toEqual(['Bread news'])
    const added = await c.ok('channels.addOther', {
      id: 'matrix',
      platform: 'matrix',
      accountId: '!news',
    })
    // Someone else's account, in a room that Ana is in too.
    mx().rooms.push({ id: '!cake', name: 'Cake' })
    const cleo = (await c.ok('channels.add', { platform: 'matrix' })).id
    await c.ok('channels.saveKeys', {
      id: cleo,
      keys: { username: '@cleo:mx.example', password: 'mx-secret' },
    })
    expect((await c.ok('channels.test', { id: cleo })).account.name).toBe('Cake')
    mx().signedIn++
    const all = { channels: ['matrix', added.id, cleo] }
    await waitForPost(c, await post('Still there?', all), 'failed')
    expect((await channel()).lastError).toContain('Matrix signed Wingpost out.')
    await c.ok('channels.saveKeys', { id: 'matrix', keys: { password: 'mx-secret' } })
    expect((await c.ok('channels.test', { id: 'matrix' })).ok).toBe(true)
    // The new sign-in serves both of her rooms, and no one else's.
    const did = (await c.ok<any[]>('audit.list', {})).map((x) => x.text ?? x.summary)
    expect(did.join('\n')).toContain('The same sign-in now serves Matrix (#news:mx.example)')
    expect((await c.ok('channels.test', { id: added.id })).ok).toBe(true)
    expect((await c.ok('channels.test', { id: cleo })).ok).toBe(false)
  })

  test('the composer shows it as people will see it', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'write', 'Writer')
    await page.getByRole('button', { name: 'New post' }).first().click()
    const dialog = page.getByRole('dialog')
    await dialog
      .locator('#cm-text')
      .fill('Open **late**, says @bob:mx.example, see [the menu](https://bakery.example/m) #bread')
    const preview = dialog.locator('.cm-prev')
    await see(preview.locator('b', { hasText: 'late' }))
    expect(await preview.locator('.pv-link').allInnerTexts()).toEqual([
      '@bob:mx.example',
      'the menu',
    ])
    await shot(page, 'matrix-preview')
    // Where there are no buttons, one is a link. Of many channels only the first are named.
    await connectAll(c)
    await connectTelegram(c)
    await connectMastodon(c)
    const channels = (await c.ok<any[]>('channels.list')).map((x) => x.id)
    const text = 'Open **late**\n[[Book]](https://bakery.example/b)'
    const { id } = await c.ok('posts.save', { channels, text, action: 'draft' })
    await dialog.locator('#cm-text').fill('')
    await page.goto(`${s.base}?post=${id}`)
    const note = dialog.locator('.fhelp', { hasText: 'Bold, italics' })
    await see(note, 'Buttons show on Telegram. The rest get the words without the marks.')
    await page.close()
  })
})
