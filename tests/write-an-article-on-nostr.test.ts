// Articles on Nostr: a title and formatted words, which other apps show than those for notes.
import { beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { decode, nsecEncode } from 'nostr-tools/nip19'
import { getPublicKey } from 'nostr-tools/pure'

import { browser, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, serverDb, signIn, until, uploadMp4, uploadPng, waitForPost } from './harness'
import { nostrKey } from './upstream'

openBrowser()

const ana = getPublicKey(nostrKey('ana'))
const bob = getPublicKey(nostrKey('bob'))
/** What a relay has from her of a kind, the newest first. */
const made = (kind: number) =>
  up.state.nostr.events
    .filter((e) => e.pubkey === ana && e.kind === kind && e.on === 'relay.damus.io')
    .toReversed()
const tag = (e: { tags: string[][] }, name: string) => e.tags.find((t) => t[0] === name)?.[1]
const addressOf = (e: { tags: string[][] }) => `30023:${ana}:${tag(e, 'd')}`
let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
  up.state.nostr.say('ana', 0, JSON.stringify({ name: 'Ana' }))
  up.state.nostr.say('bob', 0, JSON.stringify({ name: 'Bob' }))
  const keys = { privateKey: nsecEncode(nostrKey('ana')) }
  await c.ok('channels.add', { platform: 'nostr' })
  await c.ok('channels.saveKeys', { id: 'nostr', keys })
  await c.ok('channels.test', { id: 'nostr' })
})
const publish = async (text: string, more: object = {}, status = 'published') => {
  const post = { channels: ['nostr'], text, action: 'now', asArticle: true, ...more }
  return waitForPost(c, (await c.ok('posts.save', post)).id, status)
}

describe('An article on Nostr', () => {
  test('has the title, words, photos and tags of the post', async () => {
    const media = [await uploadPng(c, 'loaf.png', 'A loaf'), await uploadPng(c, 'oven.png', 'Oven')]
    const text = [
      'Slow **rye**',
      'Flour and **water**\nand time, with f**k all else. #patience',
      '## You need',
      '- Flour\n- Salt',
      '[[Get the book]](https://ana.example/book_one)',
      'https://www.youtube.com/watch?v=abcdefghi_k',
      '```\na * b\n```',
      '#Bread #Rye',
    ].join('\n\n')
    const post = await publish(text, { media, firstComment: 'Ask me **anything**' })
    const [article] = made(30023)
    expect(article.content).toBe(
      [
        'Flour and **water**  \nand time, with f\\*\\*k all else. #patience',
        '## You need',
        '- Flour\n- Salt',
        '[Get the book](https://ana.example/book_one)',
        'https://www.youtube.com/watch?v=abcdefghi_k',
        '```\na * b\n```',
        `![Oven](${/https:\S+?(?=\))/.exec(article.content.split('![')[1])![0]})`,
      ].join('\n\n'),
    )
    expect(tag(article, 'title')).toBe('Slow rye')
    expect(tag(article, 'image')).toStartWith('https://')
    expect(Number(tag(article, 'published_at'))).toBeGreaterThan(1.7e9)
    expect(article.tags.filter((t) => t[0] === 't').map((t) => t[1])).toEqual([
      'patience',
      'bread',
      'rye',
    ])
    expect(made(1)).toEqual([])
    const code = decode(post.targets[0].remoteUrl!.split('/').at(-1))
    expect(code.data).toMatchObject({ kind: 30023, pubkey: ana, identifier: tag(article, 'd') })
    // What is said under an article is a comment, which names it.
    const [comment] = made(1111)
    expect(comment.content).toBe('Ask me anything')
    expect(tag(comment, 'A')).toBe(addressOf(article))
    expect(tag(comment, 'a')).toBe(addressOf(article))
    expect(tag(comment, 'e')).toBe(article.id)
    expect(tag(comment, 'K')).toBe('30023')
  })

  test('can be changed once it is out, while its photos stay', async () => {
    const [was] = made(30023)
    const { id } = (await c.ok('posts.list', {})).find((p: any) => p.text.startsWith('Slow'))
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'write', 'Sofa')
    await page.goto(`${s.base}?post=${id}`)
    await page.getByRole('button', { name: 'Edit text' }).click()
    const box = page.getByRole('group', { name: 'Edit text' })
    await box.getByRole('textbox').fill('Slower rye\n\nFlour, and **more** time.\n\n#Rye')
    await box.getByRole('button', { name: 'Change' }).click()
    await until(async () => made(30023)[0].id !== was.id)
    expect(made(30023)).toHaveLength(1)
    const [now] = made(30023)
    expect(now.content).toBe(
      `Flour, and **more** time.\n\n![Oven]${was.content.split('![Oven]')[1]}`,
    )
    const both = ['d', 'published_at', 'image']
    expect(both.map((x) => tag(now, x))).toEqual(both.map((x) => tag(was, x)))
    expect(now.tags.filter((t) => t[0] === 't')).toEqual([['t', 'rye']])
    expect(tag(now, 'title')).toBe('Slower rye')
    await page.close()
    // Its photos stay, so a title alone is enough.
    await c.ok('posts.reword', { id, channels: ['nostr'], text: 'Slowest rye' })
    expect(tag(made(30023)[0], 'title')).toBe('Slowest rye')
  })

  test('has the picture it starts with as its cover', async () => {
    await publish('Oven\n\n![Hot](https://files.example/oven.jpg)\n\nIt is hot.')
    const [article] = made(30023)
    expect(tag(article, 'image')).toBe('https://files.example/oven.jpg')
    expect(article.content).toBe('It is hot.')
    await publish('Oven again\n\n![Hot](https://files.example/oven(2).jpg)\n\nStill hot.')
    const [again] = made(30023)
    expect(tag(again, 'image')).toBe('https://files.example/oven(2).jpg')
    expect(again.content).toBe('Still hot.')
  })

  test('brings its comments to the Inbox, where you can answer and like them', async () => {
    const [article] = made(30023)
    const about = [
      ['A', addressOf(article)],
      ['K', '30023'],
      ['P', ana],
    ]
    const under = [
      ['a', addressOf(article)],
      ['k', '30023'],
      ['p', ana],
    ]
    const { say } = up.state.nostr
    const asked = say.call(up.state.nostr, 'bob', 1111, 'How hot?', [...about, ...under])
    // Someone who answers Bob, not her.
    say.call(up.state.nostr, 'cleo', 1111, 'Very', [
      ...about,
      ['e', asked.id],
      ['k', '1111'],
      ['p', bob],
    ])
    expect(await c.ok('inbox.sync')).toMatchObject({ failed: [] })
    const { threads } = await c.ok('inbox.threads', {})
    expect(threads).toHaveLength(2)
    const all = await Promise.all(
      threads.map(async (t: any) => ({ ...t, ...(await c.ok('inbox.thread', { key: t.key })) })),
    )
    const his = all.find((t) => t.messages[0].text === 'How hot?')!
    await c.ok('inbox.like', { id: his.messages[0].id, on: true })
    expect(tag(made(7)[0], 'k')).toBe('1111')
    await c.ok('inbox.reply', { key: his.key, text: '240 degrees' })
    await until(async () => made(1111)[0].content === '240 degrees')
    const [answer] = made(1111)
    expect(answer.tags).toEqual([
      ...about,
      ['e', asked.id, 'wss://relay.damus.io', bob],
      ['k', '1111'],
      ['p', bob],
    ])
    const { messages } = await c.ok('inbox.thread', { key: his.key })
    await c.ok('inbox.removeReply', { id: messages.at(-1).id })
    await until(async () => !made(1111).includes(answer))
    expect(tag(made(5)[0], 'k')).toBe('1111')
  })

  test('has its likes, reposts and comments counted, and can be reposted', async () => {
    const { id } = await publish('Count me\n\nPlease', { repost: 8 })
    const [article] = made(30023)
    const at = ['a', addressOf(article)]
    const { nostr } = up.state
    nostr.say('bob', 7, '+', [at, ['e', article.id], ['p', ana]])
    nostr.say('bob', 16, '', [at, ['e', article.id], ['p', ana]])
    nostr.say('cleo', 1, 'Read this', [['q', addressOf(article)]])
    nostr.say('cleo', 1111, 'Nice', [['A', at[1]], at, ['k', '30023'], ['p', ana]])
    const db = serverDb(s)
    db.run("UPDATE jobs SET run_at = ? WHERE kind = 'post.repost' AND status = 'pending'", [
      Date.now(),
    ])
    db.run('UPDATE metrics SET fetched_at = 0')
    db.close()
    await until(async () => made(16).length === 1)
    expect(made(16)[0].tags).toContainEqual(['a', addressOf(article), 'wss://relay.damus.io'])
    await until(async () => {
      const { each } = await c.ok('analytics.report', { days: 7, all: true })
      const x = each.find((e: any) => e.postId === id)
      return x?.likes === 1 && x.reposts === 2 && x.replies === 1
    })
  })

  test('is quoted by a note, and taken back', async () => {
    const post = await publish('Quote me\n\nPlease')
    const [article] = made(30023)
    await publish(`Read this ${post.targets[0].remoteUrl}`, { asArticle: false })
    const [note] = made(1)
    expect(note.content).toStartWith('Read this nostr:naddr1')
    expect(tag(note, 'q')).toBe(addressOf(article))
    await c.ok('posts.remove', { id: post.id })
    await until(async () => !made(30023).includes(article))
  })

  test('goes out once when no relay says that it has it', async () => {
    up.state.nostr.silent = true
    const text = 'Only once\n\nReally'
    const { id } = await c.ok('posts.save', {
      channels: ['nostr'],
      text,
      action: 'now',
      asArticle: true,
    })
    await until(async () => made(30023).some((e) => tag(e, 'title') === 'Only once'))
    up.state.nostr.silent = false
    await waitForPost(c, id, 'published')
    expect(made(30023).filter((e) => tag(e, 'title') === 'Only once')).toHaveLength(1)

    // Nor a note that quotes one.
    const { targets } = await c.ok('posts.get', { id })
    up.state.nostr.silent = true
    const quoting = { channels: ['nostr'], text: `See ${targets[0].remoteUrl}`, action: 'now' }
    const post = await c.ok('posts.save', quoting)
    const sent = () => made(1).filter((e) => e.content.startsWith('See nostr:naddr1'))
    const log = Bun.file(join(s.dataDir, 'logs', 'wingpost.log'))
    await until(async () => (await log.text()).includes(`publish ${post.id} to nostr failed`))
    expect(sent()).toHaveLength(1)
    const told = () => up.state.nostr.told.filter((x) => x.startsWith('See')).length
    const before = told()
    up.state.nostr.silent = false
    await until(async () => {
      const db = serverDb(s)
      db.run("UPDATE jobs SET run_at = ? WHERE status = 'pending' AND kind LIKE 'post%'", [
        Date.now(),
      ])
      db.close()
      return (await c.ok('posts.get', { id: post.id })).status === 'published'
    })
    expect(told()).toBe(before)
  })

  test('shows before it goes out, and says what does not go with it', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'write', 'Desk')
    const text = `Slow bread\n\n## Why\n\n${'Rye takes its time. '.repeat(600)}`
    const { id } = await c.ok('posts.save', { channels: ['nostr'], text, action: 'draft' })
    await page.goto(`${s.base}?post=${id}`)
    await page.getByRole('button', { name: 'Make it an article on Nostr' }).click()
    const shown = page.locator('.pv-article')
    await see(shown.locator('.pv-article-title'), 'Slow bread')
    await see(shown.locator('.pv-h2'), 'Why')
    await gone(page.getByText('characters too long'))
    await shot(page, 'nostr-article')
    await page.close()
    const film = await uploadMp4(c)
    expect(
      await c.err('posts.save', {
        channels: ['nostr'],
        text: 'Film\n\nSee',
        media: [{ id: film.id }],
        asArticle: true,
        action: 'now',
      }),
    ).toContain('takes no videos in an article')
  })
})
