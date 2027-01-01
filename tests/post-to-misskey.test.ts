// Misskey: posts from the person's own account on any server, with what people answer.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  backFromMisskey,
  type Client,
  connectMastodon,
  connectMisskey,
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
const mk = () => up.state.mk
const save = async (text: string, more: object = {}) =>
  (await c.ok('posts.save', { channels: ['misskey'], text, action: 'now', ...more })).id
const publish = async (text: string, more: object = {}) =>
  waitForPost(c, await save(text, more), 'published')
const channel = async () => (await c.ok<any[]>('channels.list')).find((x) => x.id === 'misskey')
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
const bob = { id: 'mk-bob', username: 'bob', host: null, name: 'Bob' }
/** Someone writes on Misskey, and ana hears of it. */
const say = (type: 'reply' | 'mention' | 'quote', text: string, more: object = {}) => {
  const id = `b${mk().notes.length}`
  const note = { id, createdAt: ago(0), userId: bob.id, user: bob, text, ...more }
  mk().notes.unshift({ visibility: 'public', files: [], ...note })
  mk().notifications.unshift({
    id: `f${id}`,
    type,
    createdAt: note.createdAt,
    note: mk().notes[0],
  })
  return id
}
/** The comment in the Inbox with these words, and its thread. */
const comment = async (words: string) => {
  const { threads } = await c.ok('inbox.threads', {})
  for (const { key } of threads) {
    const { messages } = await c.ok('inbox.thread', { key })
    const m = messages.find((x: any) => x.text.includes(words))
    if (m) return { key, ...m }
  }
}

describe('a Misskey account', () => {
  test('you type its server and let Wingpost in there', async () => {
    await c.ok('channels.add', { platform: 'misskey' })
    const to = (server: string) =>
      c.ok('channels.saveKeys', { id: 'misskey', keys: { server } }).then(() => c)
    expect(await (await to('my-blog.example')).err('channels.connect', { id: 'misskey' })).toBe(
      '400 my-blog.example is not a Misskey server. Check its address, or add it as a Mastodon account if it is one.',
    )
    await to('misskey.example')
    const { url } = await c.ok('channels.connect', { id: 'misskey' })
    const page = new URL(url)
    expect(page.href).toStartWith('https://misskey.example/miauth/')
    expect(page.searchParams.get('name')).toBe('Wingpost')
    expect(page.searchParams.get('permission')!.split(',').toSorted()).toEqual([
      'read:account',
      'read:notifications',
      'write:account',
      'write:drive',
      'write:notes',
      'write:reactions',
    ])
    // They said no there.
    mk().yes = false
    const back = (await backFromMisskey(c)).headers.get('location')!
    expect(decodeURIComponent(back)).toContain('Misskey sign-in was cancelled')
    mk().yes = true
    await connectMisskey(c)
    expect(await channel()).toMatchObject({
      status: 'ok',
      account: { name: 'Ana of Misskey', handle: '@ana@misskey.example' },
      limit: 3000,
    })
  })

  test('a limit of its server, or a limited account, shows on the channel', async () => {
    Object.assign(mk(), { maxText: 5000, silenced: true })
    await c.ok('channels.test', { id: 'misskey' })
    expect(await channel()).toMatchObject({
      limit: 5000,
      held: expect.stringContaining('The moderators of misskey.example limited this account'),
    })
    Object.assign(mk(), { maxText: 3000, silenced: false })
    await c.ok('channels.test', { id: 'misskey' })
    expect(await channel()).toMatchObject({ limit: 3000, held: null })
  })
})

describe('a post on Misskey', () => {
  test('keeps its formatting, photos with alt text, and a thread', async () => {
    const pic = await uploadPng(c, 'bread.png', 'A dark loaf')
    const clip = await uploadMp4(c)
    const post = await publish('**Rye** is _back_ <3\nSee [how](https://a.example/rye)', {
      media: [{ id: pic.id }, { id: clip.id }],
      thread: ['Baked at six'],
      firstComment: 'Ask me anything',
    })
    const all = () => mk().notes.toReversed()
    await until(async () => all().length === 3)
    const [first, second, third] = all()
    expect(first).toMatchObject({
      // Three stars are an animation there, so italics have a tag of their own.
      text: '**Rye** is <i>back</i> <3\nSee [how](https://a.example/rye)',
      visibility: 'public',
      cw: null,
      files: [{ name: 'bread.png', comment: 'A dark loaf', isSensitive: false }, {}],
    })
    expect(second).toMatchObject({ text: 'Baked at six', replyId: first.id })
    expect(third).toMatchObject({ text: 'Ask me anything', replyId: second.id })
    expect(post.targets[0].remoteUrl).toBe(`https://misskey.example/notes/${first.id}`)
  })

  test('can have a poll, a content warning, photos marked as sensitive, and a smaller audience', async () => {
    const pic = await uploadPng(c, 'art.png', 'A drawing')
    const asked = await publish('Which one?', { poll: { options: ['Rye', 'Oat'], days: 1 } })
    const { poll } = mk().notes[0]
    expect(poll.choices.map((x: any) => x.text)).toEqual(['Rye', 'Oat'])
    expect(+new Date(poll.expiresAt)).toBeGreaterThan(Date.now() + 86_000_000)
    poll.choices[0].votes = 3
    poll.choices[1].votes = 1
    expect(await c.ok('posts.votes', { id: asked.id, channel: 'misskey' })).toMatchObject({
      shares: [0.75, 0.25],
      total: 4,
    })
    await publish('It was the baker', {
      warning: 'The end of the film',
      sensitive: 'nudity',
      media: [{ id: pic.id }],
      visibility: 'unlisted',
    })
    expect(mk().notes[0]).toMatchObject({
      cw: 'The end of the film',
      visibility: 'home',
      files: [{ isSensitive: true }],
    })
    await publish('For my followers', { visibility: 'private' })
    expect(mk().notes[0].visibility).toBe('followers')
  })

  test('quotes the one it links to', async () => {
    const quoted = await publish('The oven is on')
    await publish(`Still true: https://misskey.example/notes/${quoted.targets[0].remoteId}`)
    expect(mk().notes[0].renoteId).toBe(quoted.targets[0].remoteId)
    // One that is gone stops nothing.
    await publish('Gone: https://misskey.example/notes/gone1')
    expect(mk().notes[0]).toMatchObject({ renoteId: null })
  })

  test('whose answer was lost is found there, not sent twice', async () => {
    up.fail['misskey.example/api/notes/create'] = { status: 502, body: '', done: true }
    const post = await publish('Once and _only_ once')
    const there = mk().notes.filter((x) => x.text?.startsWith('Once'))
    expect(there.map((x) => x.id)).toEqual([post.targets[0].remoteId])
  })

  test('is pinned and reposted when you asked for it', async () => {
    const id = (await publish('Open all week', { pin: true, repost: 8 })).targets[0].remoteId
    await until(async () => mk().pinned[0] === id)
    const db = serverDb(s)
    const reposts = () => mk().notes.filter((x) => x.renoteId === id)
    await until(async () => {
      db.run("UPDATE jobs SET run_at = ? WHERE kind = 'post.repost'", [Date.now()])
      return reposts().length > 0
    })
    db.close()
    expect(reposts()).toEqual([expect.objectContaining({ text: undefined })])
  })

  test('is taken down with its thread when you delete it', async () => {
    const before = mk().notes.length
    const post = await publish('Closed today', { thread: ['And tomorrow'] })
    expect(mk().notes).toHaveLength(before + 2)
    // Misskey takes one a second: it waits as long as it is told.
    up.fail['misskey.example/api/notes/delete'] = {
      status: 429,
      body: { error: { code: 'RATE_LIMIT_EXCEEDED', info: { resetMs: Date.now() + 1000 } } },
    }
    await c.ok('posts.remove', { id: post.id })
    await until(async () => mk().notes.length === before)
  })

  test('shows in the preview as it will look there', async () => {
    const pic = await uploadPng(c, 'loaf.png', 'A loaf')
    const { id } = await c.ok('posts.save', {
      channels: ['misskey'],
      text: '**Rye** is back #bread',
      media: [{ id: pic.id }],
      thread: ['Baked at six'],
      action: 'draft',
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}?post=${id}`)
    const pv = page.getByRole('dialog').locator('.pv')
    await see(pv, 'Rye is back #bread')
    expect(await pv.locator('.pvf-item').allInnerTexts()).toEqual([
      expect.stringContaining('@ana@misskey.example'),
      expect.stringContaining('Baked at six'),
    ])
    expect(await pv.locator('.pv-link').allInnerTexts()).toEqual(['#bread'])
    await shot(page, 'misskey-preview')
    await page.close()
  })
})

describe('what people write on Misskey', () => {
  test('comes to the Inbox, and you can like and answer it', async () => {
    const post = await publish('Ask the baker')
    const id = post.targets[0].remoteId
    const asked = say('reply', '@ana Is it **vegan**? $[tada yes?] @cleo@other.example', {
      replyId: id,
    })
    // Before the question: an answer goes to what is newest.
    say('quote', 'So good', { renoteId: id, createdAt: ago(1) })
    await c.ok('inbox.sync')
    const vegan = await comment('vegan')
    expect(vegan).toMatchObject({
      author: 'Bob',
      text: expect.stringContaining('Is it vegan? yes?'),
    })
    await c.ok('inbox.like', { id: vegan.id, on: true })
    expect(mk().reactions).toEqual({ [asked]: '❤️' })
    await c.ok('inbox.like', { id: vegan.id, on: false })
    expect(mk().reactions).toEqual({})
    await c.ok('inbox.reply', { key: vegan.key, text: 'It is!' })
    const answer = await until(async () => mk().notes.find((x) => x.replyId === asked))
    // Everyone they named hears of it too.
    expect(answer).toMatchObject({
      text: '@cleo@other.example It is!',
      visibility: 'public',
    })
  })

  test('photos people send show, and you can answer with one', async () => {
    const id = (await publish('Show me your loaf')).targets[0].remoteId
    const file = (type: string, more: object = {}) => ({
      type,
      url: 'https://files.example/dot.png',
      thumbnailUrl: 'https://files.example/dot.png',
      isSensitive: false,
      comment: null,
      ...more,
    })
    const files = [
      file('image/webp', { comment: 'A round loaf' }),
      file('image/gif'),
      file('image/png', { isSensitive: true }),
      file('video/mp4'),
      file('audio/mpeg'),
    ]
    const shown = say('reply', 'Here is mine', { replyId: id, files })
    await c.ok('inbox.sync')
    const mine = await comment('Here is mine')
    // One marked as sensitive does not show by itself, and a sound is no picture.
    expect(mine.files).toMatchObject([
      { kind: 'photo', shown: true, alt: 'A round loaf' },
      { kind: 'gif', shown: true },
      { kind: 'photo', shown: false },
      { kind: 'video', shown: true },
    ])
    const pic = await uploadPng(c, 'ours.png')
    await c.ok('inbox.reply', { key: mine.key, text: 'And ours', photo: { id: pic.id } })
    const answer = await until(async () => mk().notes.find((x) => x.replyId === shown))
    expect(answer).toMatchObject({ text: 'And ours', files: [{ name: 'ours.png' }] })
  })

  test('a private question gets a private answer, behind the same warning', async () => {
    const id = say('mention', '@ana What is in it?', {
      visibility: 'specified',
      visibleUserIds: ['mk-ana'],
      cw: 'Allergies',
    })
    await c.ok('inbox.sync')
    const { key } = await comment('What is in it?')
    await c.ok('inbox.reply', { key, text: 'Nuts.' })
    const answer = await until(async () => mk().notes.find((x) => x.replyId === id))
    expect(answer).toMatchObject({
      visibility: 'specified',
      visibleUserIds: ['mk-bob'],
      cw: 'Allergies',
    })
  })

  test('with a hashtag you watch comes to the Inbox too', async () => {
    mk().notes.unshift({
      id: 'w1',
      createdAt: ago(1),
      userId: bob.id,
      user: bob,
      files: [],
      text: 'The best #RyeBread in town',
      visibility: 'public',
    })
    await c.ok('inbox.setWatching', ['ryebread'])
    await c.ok('inbox.sync')
    await until(async () => !!(await comment('in town')))
  })
})

describe('what is on your Misskey account', () => {
  test('its numbers and followers show in Analytics', async () => {
    const post = await publish('Count me')
    Object.assign(mk().notes[0], { reactionCount: 7, renoteCount: 2, repliesCount: 1 })
    const db = serverDb(s)
    db.run('UPDATE metrics SET fetched_at = 0')
    db.close()
    const report = () => c.ok('analytics.report', { days: 7, all: true })
    const each = async () => (await report()).each.find((x: any) => x.postId === post.id)
    await until(async () => (await each())?.likes === 7)
    expect(await each()).toMatchObject({ likes: 7, reposts: 2, replies: 1 })
    await until(async () => (await report()).followers[0]?.count === 41)
  })

  test('posts you made there come in, and accounts of others can stand beside yours', async () => {
    mk().notes.unshift({
      id: 'hand1',
      createdAt: ago(3),
      userId: 'mk-ana',
      visibility: 'public',
      cw: null,
      text: 'By hand :blobcat: with $[spin <i>care</i>]',
      renoteId: null,
      replyId: null,
      files: [],
    })
    await c.ok('posts.bringIn', { channel: 'misskey' })
    const list = await c.ok<any[]>('posts.list', { q: 'By hand' })
    expect(list.map((x) => x.text)).toEqual(['By hand with care'])
    up.state.others = { 'rye@other.example': { id: 'r1', followers: 900, posts: [[1, 'Hi', 30]] } }
    await c.ok('analytics.compare', { channel: 'misskey', account: '@rye@other.example' })
    expect(JSON.stringify(await c.ok('analytics.compared'))).toContain('rye@other.example')
    expect(await c.err('analytics.compare', { channel: 'misskey', account: '@none' })).toContain(
      'There is no account “none” on Misskey. Check the name.',
    )
  })

  test('after a busy night, every answer comes', async () => {
    const post = await publish('Free bread tonight')
    for (let i = 0; i < 230; i++)
      say('reply', `Me, number ${i}`, { replyId: post.targets[0].remoteId })
    // A page of it may be shorter: people you muted are left out.
    mk().notifications.splice(
      mk().notifications.findIndex((x) => x.note.text === 'Me, number 200'),
      1,
      { id: 'muted', type: 'follow', createdAt: ago(0) },
    )
    await c.ok('inbox.sync')
    await until(async () => {
      const db = serverDb(s)
      const { n } = db.query("SELECT count(*) n FROM inbox WHERE text LIKE 'Me, %'").get() as any
      db.close()
      return n === 229
    })
  })

  test('people there are found by name as you write', async () => {
    expect(await c.ok('posts.people', { channel: 'misskey', words: 'bo' })).toEqual([
      expect.objectContaining({ handle: 'bob@misskey.example', name: 'Bob' }),
      expect.objectContaining({ handle: 'boris@other.example', name: 'boris' }),
    ])
  })

  test('a sign-in ended there asks you to reconnect', async () => {
    mk().token = 'mk-token-2'
    const post = await waitForPost(c, await save('Not now'), 'failed')
    expect(post.targets[0].error).toContain('Misskey ended this sign-in. Reconnect the channel.')
    expect((await channel()).status).not.toBe('ok')
    await connectMisskey(c)
    await c.ok('posts.retry', { id: post.id })
    await waitForPost(c, post.id, 'published')
  })

  test('a post for Mastodon and Misskey keeps to both', async () => {
    await connectMastodon(c)
    const { problems } = await c.ok('posts.check', {
      channels: ['misskey', 'mastodon'],
      text: 'a'.repeat(501),
      action: 'now',
    })
    expect(problems).toEqual(['The Mastodon version is 1 character too long.'])
  })
})
