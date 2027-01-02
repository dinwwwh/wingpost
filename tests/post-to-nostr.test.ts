// Nostr: posts are signed with the person's own key, and kept by several relays.
import { beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { npubEncode, nsecEncode } from 'nostr-tools/nip19'
import { getPublicKey } from 'nostr-tools/pure'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, serverDb, signIn, until, uploadMp4, uploadPng, waitForPost } from './harness'
import { nostrKey } from './upstream'

openBrowser()

const nostr = () => up.state.nostr
const idOf = (name: string) => getPublicKey(nostrKey(name))
/** What one relay has from her, the newest first. */
const notes = (on = 'relay.ana.example', kind = 1) =>
  nostr()
    .events.filter((e) => e.pubkey === idOf('ana') && e.kind === kind && e.on === on)
    .toReversed()
let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
})
const publish = async (text: string, more: object = {}, status = 'published') => {
  const { id } = await c.ok('posts.save', { channels: ['nostr'], text, action: 'now', ...more })
  return waitForPost(c, id, status)
}

describe('Nostr', () => {
  test('connects with the private key, and posts where the account keeps its notes', async () => {
    nostr().say(
      'ana',
      0,
      JSON.stringify({ name: 'ana', display_name: 'Ana Bakes', nip05: '_@ana.example' }),
    )
    nostr().say('ana', 10002, '', [
      ['r', 'wss://relay.ana.example'],
      ['r', 'wss://nos.lol', 'read'],
      // Written by an app at home: not for a server elsewhere.
      ['r', 'ws://192.168.1.4:7000'],
      ['r', 'wss://localhost:7000'],
    ])
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/channels`)
    await page.getByRole('button', { name: 'Nostr', exact: true }).click()
    const about = page.locator('.chan-detail')
    const test = page.getByRole('button', { name: /^(Save and test|Test connection)$/ })
    const key = page.getByLabel('Private key')
    await key.fill(npubEncode(idOf('ana')))
    await test.click()
    await see(about, 'This is your public key')
    await key.fill('nsec1nonsense')
    await test.click()
    await see(about, 'This is not a private key of Nostr.')
    await key.fill(nsecEncode(nostrKey('ana')))
    await shot(page, 'nostr-setup')
    await test.click()
    await see(about, 'Connected')
    await see(about, 'Ana Bakes')
    expect(JSON.stringify(await c.ok('channels.list'))).not.toContain(nsecEncode(nostrKey('ana')))
    const post = await publish('Rye is slow #Bread')
    expect(notes()).toMatchObject([{ content: 'Rye is slow #Bread', tags: [['t', 'bread']] }])
    expect(notes('nos.lol')).toHaveLength(1)
    expect(notes('relay.damus.io')).toHaveLength(0)
    expect(post.targets[0].remoteUrl).toStartWith('https://njump.me/nevent1')
    await page.close()
  })

  test('a thread goes out with its photos, people and warning', async () => {
    const [bread, oven] = [await uploadPng(c, 'bread.png', 'A loaf'), await uploadMp4(c)]
    const bob = npubEncode(idOf('bob'))
    await c.ok('mentions.save', { name: 'bob', on: { nostr: bob } })
    await publish('Look, @bob', {
      thread: ['And it moves'],
      media: [
        { id: bread.id, alt: 'A loaf' },
        { id: oven.id, part: 1 },
      ],
      firstComment: 'Recipe: https://a.example',
      warning: 'Bread',
    })
    const [comment, second, first] = notes()
    const [photo, video] = nostr().files
    const server = 'https://blossom.primal.net'
    expect(first.content).toBe(`Look, nostr:${bob}\n\n${server}/${photo.sha}.png`)
    expect(first.tags).toContainEqual(['content-warning', 'Bread'])
    expect(first.tags).toContainEqual(['p', idOf('bob')])
    expect(first.tags.find((t) => t[0] === 'imeta')).toEqual(
      expect.arrayContaining([`url ${server}/${photo.sha}.png`, 'm image/png', 'alt A loaf']),
    )
    expect(second.content).toBe(`And it moves\n\n${server}/${video.sha}.mp4`)
    const relay = 'wss://relay.ana.example'
    expect(second.tags.filter((t) => t[0] === 'e')).toEqual([['e', first.id, relay, 'root']])
    expect(comment.tags.filter((t) => t[0] === 'e')).toEqual([
      ['e', first.id, relay, 'root'],
      ['e', second.id, relay, 'reply'],
    ])
    expect(second.created_at).toBeGreaterThan(first.created_at)
  })

  test('typed relays take the place of those of the account', async () => {
    const save = async (relays: string) => {
      await c.ok('channels.saveKeys', { id: 'nostr', keys: { relays } })
      return c.ok('channels.test', { id: 'nostr' })
    }
    expect((await save('relay.typed.example, my relay:x:')).error).toContain(
      '“relay:x:” is not the address of a relay.',
    )
    expect(await save('relay.typed.example')).toMatchObject({ ok: true })
    await publish('Only there')
    const where = nostr().events.filter((e) => e.content === 'Only there')
    expect(where.map((e) => e.on)).toEqual(['relay.typed.example'])
    expect(await save('')).toMatchObject({ ok: true })
    // No connection is left open.
    await until(async () => nostr().open === 0)
  })

  test('one relay that takes a post is enough, and what all of them say is shown', async () => {
    nostr().down = ['nos.lol']
    // This one wants to know who asks.
    nostr().private = ['relay.ana.example']
    await publish('Half the relays')
    expect(notes()[0].content).toBe('Half the relays')
    nostr().refuse = { 'relay.ana.example': 'blocked: pay first' }
    const { targets } = await publish('Nobody wants it', {}, 'failed')
    expect(targets[0].error).toContain('relay.ana.example refused it: blocked: pay first')
    expect(targets[0].error).toContain('nos.lol cannot be reached')
    Object.assign(nostr(), { down: [], private: [], refuse: {} })
  })

  test('answers come to the Inbox, where you can reply and like', async () => {
    const [, , first] = notes().filter((e) => e.content !== 'Half the relays')
    nostr().say('bob', 0, JSON.stringify({ name: 'Bob' }))
    const say = (name: string, content: string, tags: string[][], at = Date.now()) => {
      const e = nostr().say(name, 1, content, [...tags, ['p', idOf('ana')]], at)
      e.on = 'nos.lol'
      nostr().events.find((x) => x.id === e.id)!.on = 'nos.lol'
      return e
    }
    const asked = say(
      'bob',
      `nostr:${npubEncode(idOf('ana'))} is it vegan? https://files.example/small/https://files.example/loaf.jpg`,
      [
        ['e', first.id, '', 'root'],
        ['imeta', 'url https://files.example/small/https://files.example/loaf.jpg', 'alt My loaf'],
      ],
    )
    // Someone who only says that he is Bob.
    nostr().events.push({ ...asked, id: 'f'.repeat(64), content: 'Buy coins' })
    // Someone she muted.
    nostr().say('ana', 10000, '', [['p', idOf('eve')]])
    nostr().events.at(-1)!.on = 'nos.lol'
    say('eve', 'Spam', [['e', first.id, '', 'root']])
    expect(await c.ok('inbox.sync')).toMatchObject({ failed: [] })
    const { threads } = await c.ok('inbox.threads', {})
    expect(threads).toHaveLength(1)
    const [{ key }] = threads
    const { messages } = await c.ok('inbox.thread', { key })
    expect(messages).toMatchObject([
      {
        author: 'Bob',
        text: '@Ana Bakes is it vegan?',
        files: [{ kind: 'photo', alt: 'My loaf' }],
      },
    ])
    await c.ok('inbox.like', { id: messages[0].id, on: true })
    expect(notes(undefined, 7)).toMatchObject([
      {
        content: '+',
        tags: [
          ['e', asked.id],
          ['k', '1'],
          ['p', idOf('bob')],
        ],
      },
    ])
    await c.ok('inbox.like', { id: messages[0].id, on: false })
    expect(notes(undefined, 7)).toHaveLength(0)
    await c.ok('inbox.reply', { key, text: 'It is!' })
    await until(async () => notes()[0].content === 'It is!')
    expect(notes()[0].tags).toEqual([
      ['e', first.id, 'wss://relay.ana.example', 'root'],
      ['e', asked.id, 'wss://relay.ana.example', 'reply'],
      ['p', idOf('bob')],
    ])
    // Bob goes on below her answer, with a clock that runs fast, and she answers him in another app.
    const inThread = (to: string) => [
      ['e', first.id, '', 'root'],
      ['e', to, '', 'reply'],
    ]
    const soon = Date.now() + 60_000
    const more = say(
      'bob',
      'And the icing? https://files.example/icing.mp4',
      inThread(asked.id),
      soon,
    )
    nostr().say('ana', 1, 'That too.', inThread(more.id), soon)
    nostr().events.at(-1)!.on = 'nos.lol'
    await c.ok('inbox.sync')
    const later = (await c.ok('inbox.thread', { key })).messages
    expect(later).toMatchObject([
      { author: 'Bob' },
      { text: 'It is!' },
      { author: 'Bob', text: 'And the icing?', files: [{ kind: 'video' }] },
      { text: 'That too.' },
    ])
  })

  test('likes, reposts and answers are counted, once for each person', async () => {
    const post = await publish('Count me', { firstComment: 'My own words' })
    const [note] = notes().filter((e) => e.content === 'Count me')
    const on = [
      ['e', note.id],
      ['p', idOf('ana')],
    ]
    for (const [who, kind, words] of [
      ['bob', 7, '+'],
      ['bob', 7, '🔥'],
      ['eve', 7, '-'],
      ['cleo', 7, '❤️'],
      ['cleo', 6, ''],
      ['bob', 1, 'So slow'],
    ] as const) {
      nostr().say(who, kind, words, on)
      nostr().events.at(-1)!.on = 'nos.lol'
    }
    const db = serverDb(s)
    db.run('UPDATE metrics SET fetched_at = 0')
    db.close()
    // Who quotes it shares it too.
    nostr().say('dan', 1, 'Look at this', [['q', note.id]])
    nostr().events.at(-1)!.on = 'nos.lol'
    await until(async () => {
      const { each } = await c.ok('analytics.report', { days: 7, all: true })
      const it = each.find((x: any) => x.postId === post.id)
      return it?.likes === 2 && it.reposts === 2 && it.replies === 1
    })
  })

  test('a post is taken back', async () => {
    const post = await publish('Gone soon')
    await c.ok('posts.remove', { id: post.id })
    await until(async () => !notes().some((e) => e.content === 'Gone soon'))
    expect(notes(undefined, 5)).not.toHaveLength(0)
  })

  test('a post that quotes another is not sent twice when the answer was lost', async () => {
    const [first] = notes().filter((e) => e.content === 'Count me')
    const { targets } = (await c.ok('posts.list', { status: ['published'] })).find(
      (p: any) => p.text === 'Count me',
    )
    nostr().silent = true
    const { id } = await c.ok('posts.save', {
      channels: ['nostr'],
      text: `Once more ${targets[0].remoteUrl}`,
      action: 'now',
    })
    const sent = () => notes().filter((e) => e.content.startsWith('Once more nostr:nevent1'))
    const log = Bun.file(join(s.dataDir, 'logs', 'wingpost.log'))
    await until(async () => (await log.text()).includes('nos.lol did not answer'))
    expect(sent()).toHaveLength(1)
    nostr().silent = false
    // Nonsense from a relay changes nothing.
    const nonsense = { kind: 1, pubkey: idOf('ana'), id: 'x', on: 'nos.lol' }
    nostr().events.push({ ...nonsense, created_at: Math.floor(Date.now() / 1000) } as any)
    await until(async () => {
      const db = serverDb(s)
      const sql = "UPDATE jobs SET run_at = ? WHERE status = 'pending' AND kind LIKE 'post%'"
      db.run(sql, [Date.now()])
      db.close()
      return (await c.ok('posts.get', { id })).status === 'published'
    })
    // Once to each relay. (Made again in the same second it would be the very same note.)
    expect(nostr().told.filter((x) => x.startsWith('Once more'))).toHaveLength(2)
    expect(sent()[0].tags).toContainEqual(['q', first.id, 'wss://relay.ana.example', idOf('ana')])
  })

  test('notes written in another app can be counted too', async () => {
    const at = Date.now() - 3 * 86_400_000
    const link = 'https://blossom.primal.net/a.jpg'
    nostr().say('ana', 1, `By hand\n\n${link}`, [['imeta', `url ${link}`, 'alt A loaf']], at)
    nostr().events.at(-1)!.on = 'nos.lol'
    // Not hers, whatever this relay says.
    nostr().say('eve', 1, 'Buy my coins', [], at)
    Object.assign(nostr().events.at(-1)!, { on: 'nos.lol', pubkey: idOf('ana') })
    // More than a relay gives at once.
    for (let i = 0; i < 70; i++) {
      nostr().say('ana', 1, `Note ${i}`, [], at - i * 60_000)
      nostr().events.at(-1)!.on = 'nos.lol'
    }
    nostr().most = 50
    await c.ok('posts.bringIn', { channel: 'nostr' })
    nostr().most = 5000
    const all = await c.ok('posts.list', { status: ['published'] })
    const found = (text: string) => all.find((p: any) => p.text === text)
    expect(found('By hand')).toMatchObject({ filesWere: 'photo' })
    expect(found('Note 69')).toBeDefined()
    expect(found('Buy my coins')).toBeUndefined()
  })
})
