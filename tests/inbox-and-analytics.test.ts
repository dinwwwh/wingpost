import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createECDH } from 'node:crypto'
import { dirname, join } from 'node:path'

import {
  type Client,
  client,
  connectAll,
  connectDiscord,
  connectInstagram,
  connectInstagramFb,
  connectLinkedIn,
  connectMastodon,
  connectTelegram,
  connectThreads,
  connectZernio,
  cpuUsed,
  phoneKeys,
  type Server,
  serverDb,
  signIn,
  signInOn,
  startServer,
  tmp,
  until,
  uploadPng,
  waitForPost,
} from './harness'
import { startUpstream } from './upstream'

let s: Server
let up: ReturnType<typeof startUpstream>
let c: Awaited<ReturnType<typeof signIn>>
let post: any

beforeAll(async () => {
  up = startUpstream()
  s = await startServer({ upstream: up.url })
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  const p = await c.ok('posts.save', {
    channels: ['x', 'facebook', 'bluesky'],
    text: 'Launch day',
    action: 'now',
  })
  post = await waitForPost(c, p.id, 'published')
})
afterAll(async () => {
  await s.stop()
  void up.stop()
})

const remote = (ch: string) => post.targets.find((t: any) => t.channelId === ch).remoteId

describe('the inbox', () => {
  test('replies from all three platforms arrive with their post, and you can answer them', async () => {
    const now = new Date().toISOString()
    up.state.bskyNotifications = [
      {
        uri: 'at://did:plc:ann/app.bsky.feed.post/r1',
        cid: 'rc1',
        reason: 'reply',
        indexedAt: now,
        author: { did: 'did:plc:ann', handle: 'ann.bsky.social', displayName: 'Ann' },
        record: {
          text: 'Congrats!',
          createdAt: now,
          reply: {
            root: { uri: remote('bluesky'), cid: 'cid1' },
            parent: { uri: remote('bluesky'), cid: 'cid1' },
          },
        },
      },
    ]
    up.state.xMentions = [
      {
        id: '900',
        // X sends &, < and > as HTML entities, and a reply over 280 characters (Premium) cut
        // off, with its whole text apart.
        text: '@me nice &amp; tidy &lt;3, and…',
        note_tweet: { text: '@me nice &amp; tidy &lt;3, and more' },
        author_id: '7',
        conversation_id: remote('x'),
        created_at: now,
      },
    ]
    up.state.fbComments = [
      { id: '555_1_c1', from: { id: '77', name: 'Fiona' }, message: 'Love it', created_time: now },
    ]

    // On a slow machine the server's own check, 10 seconds after its start, may have them already.
    expect(await c.ok('inbox.sync')).toMatchObject({ failed: [], off: [] })
    expect(await c.ok('inbox.sync')).toEqual({ added: 0, failed: [], off: [] }) // no duplicates
    const { threads, counts } = await c.ok('inbox.threads', {})
    expect(counts).toMatchObject({
      all: 3,
      unread: 3,
      byChannel: { x: 1, facebook: 1, bluesky: 1 },
    })
    expect(threads.find((t: any) => t.channelId === 'x').snippet).toBe(
      '@me nice & tidy <3, and more',
    )
    // X sends that whole text only when asked for it.
    expect(up.find((x) => x.path.endsWith('/mentions')).at(-1)!.query['tweet.fields']).toContain(
      'note_tweet',
    )
    const ann = threads.find((t: any) => t.channelId === 'bluesky')
    expect(ann).toMatchObject({
      author: 'Ann',
      handle: '@ann.bsky.social',
      snippet: 'Congrats!',
      postText: 'Launch day',
      unread: true,
    })
    expect((await c.ok('state')).unread).toBe(3)
    // The export says which post each reply answers.
    const file = join(tmp('wp-ex'), 'export.tar')
    await Bun.write(file, await c.fetch('api/export'))
    const tar = Bun.spawnSync(['tar', '-xOf', 'export.tar', 'export.json'], { cwd: dirname(file) })
    const exported = JSON.parse(tar.stdout.toString())
    expect(exported.inbox.find((m: any) => m.text === 'Congrats!')).toMatchObject({
      channelId: 'bluesky',
      postText: 'Launch day',
      postId: expect.any(String),
    })

    // A read-only session can read but not reply or mark done.
    const r = await signIn(s, 'read', 'Phone')
    expect((await r.ok('inbox.thread', { key: ann.key })).messages).toHaveLength(1)
    expect((await r.call('inbox.reply', { key: ann.key, text: 'hi' })).status).toBe(403)
    expect((await r.call('inbox.setDone', { key: ann.key, done: true })).status).toBe(403)

    // A channel that is turned off sends nothing.
    await c.ok('channels.setEnabled', { id: 'bluesky', enabled: false })
    up.clear()
    const off = await c.call('inbox.reply', { key: ann.key, text: 'hi' })
    expect(off.error.message).toContain('Bluesky is turned off')
    expect(up.seen).toHaveLength(0)
    await c.ok('channels.setEnabled', { id: 'bluesky', enabled: true })
    // Nor does one whose inbox is switched off.
    const fb = threads.find((t: any) => t.channelId === 'facebook')
    await c.ok('channels.setFeature', { id: 'facebook', feature: 'inbox', on: false })
    expect((await c.call('inbox.reply', { key: fb.key, text: 'hi' })).error.message).toContain(
      'The inbox is off for Facebook',
    )
    expect(up.seen).toHaveLength(0)
    await c.ok('channels.setFeature', { id: 'facebook', feature: 'inbox', on: true })
    expect(await c.err('inbox.reply', { key: ann.key, text: '  ' })).toBe(
      '400 Write a reply first.',
    )
    expect(await c.err('inbox.reply', { key: ann.key, text: 'a'.repeat(301) })).toBe(
      '400 The reply is 1 character too long for Bluesky.',
    )
    // A Facebook reply is a comment, which is shorter than a post.
    expect(await c.err('inbox.reply', { key: fb.key, text: 'a'.repeat(8001) })).toBe(
      '400 The reply is 1 character too long for Facebook.',
    )
    expect(await c.err('inbox.reply', { key: 'gone', text: 'hi' })).toBe(
      '404 Conversation not found',
    )

    // The platform says no: the person is told why, in the platform's words.
    const xKey = threads.find((t: any) => t.channelId === 'x').key
    up.fail['api.x.com/2/tweets'] = {
      status: 403,
      body: { detail: 'You are not allowed to create a Tweet with duplicate content.' },
      times: 1,
      method: 'POST',
    }
    expect(await c.err('inbox.reply', { key: xKey, text: 'hi' })).toBe(
      '400 X reply failed (403): You are not allowed to create a Tweet with duplicate content.',
    )

    up.clear()
    for (const t of threads) await c.ok('inbox.reply', { key: t.key, text: 'Thank you!' })
    const bsky = up.find((x) => x.path.endsWith('createRecord'))[0].body.record
    expect(bsky.reply.parent.uri).toBe('at://did:plc:ann/app.bsky.feed.post/r1')
    expect(bsky.reply.root.uri).toBe(remote('bluesky'))
    expect(up.find((x) => x.path === '/2/tweets' && x.method === 'POST')[0].body).toEqual({
      text: 'Thank you!',
      reply: { in_reply_to_tweet_id: '900' },
    })
    expect(up.find((x) => x.path.endsWith('555_1_c1/comments'))).toHaveLength(1)

    const t = await c.ok('inbox.thread', { key: ann.key })
    expect(t.messages.map((m: any) => [m.mine, m.text])).toEqual([
      [false, 'Congrats!'],
      [true, 'Thank you!'],
    ])
    // The reply carries the name of the account it was sent from.
    const bskyAccount = (await c.ok('state')).channels.find((x: any) => x.id === 'bluesky').account
    expect(t.messages[1].author).toBe(bskyAccount.name)
    expect((await c.ok('inbox.threads', {})).counts.unread).toBe(0)
    expect((await c.ok('state')).unread).toBe(0)

    await c.ok('inbox.setDone', { key: ann.key, done: true })
    const after = await c.ok('inbox.threads', { filter: 'done' })
    expect(after.threads.map((x: any) => x.key)).toEqual([ann.key])
    await c.ok('inbox.setDone', { key: ann.key, done: false })
    await c.ok('inbox.setDone', { key: ann.key, done: true })
    expect(
      (await c.ok('audit.list', { action: 'inbox.*' })).slice(0, 3).map((e: any) => e.summary),
    ).toEqual([
      'Marked the conversation with Ann on Bluesky as done',
      'Reopened the conversation with Ann on Bluesky',
      'Marked the conversation with Ann on Bluesky as done',
    ])
    expect((await c.ok('audit.list', { action: 'inbox.*' })).map((e: any) => e.summary)).toContain(
      'Replied to Ann on Bluesky: “Thank you!”',
    )
    // Answering a finished conversation keeps it finished.
    await c.ok('inbox.reply', { key: ann.key, text: 'One last note' })
    expect(
      (await c.ok('inbox.threads', { filter: 'done' })).threads.map((x: any) => x.key),
    ).toEqual([ann.key])

    // Ann writes again: the conversation marked done comes back, unread.
    const again = new Date().toISOString()
    const first = up.state.bskyNotifications[0]
    up.state.bskyNotifications = [
      {
        ...first,
        uri: 'at://did:plc:ann/app.bsky.feed.post/r2',
        cid: 'rc2',
        indexedAt: again,
        record: {
          text: 'One more thing',
          createdAt: again,
          reply: { root: first.record.reply.root, parent: { uri: first.uri, cid: first.cid } },
        },
      },
    ]
    expect(await c.ok('inbox.sync')).toEqual({ added: 1, failed: [], off: [] })
    const back = (await c.ok('inbox.threads', {})).threads.find((x: any) => x.key === ann.key)
    expect(back).toMatchObject({ done: false, unread: true, snippet: 'One more thing' })

    // A photo with no words says so, not an empty line.
    const third = new Date().toISOString()
    up.state.bskyNotifications = [
      {
        ...first,
        uri: 'at://did:plc:ann/app.bsky.feed.post/r3',
        cid: 'rc3',
        indexedAt: third,
        record: {
          text: '',
          createdAt: third,
          reply: { root: first.record.reply.root, parent: { uri: first.uri, cid: first.cid } },
        },
      },
    ]
    expect(await c.ok('inbox.sync')).toEqual({ added: 1, failed: [], off: [] })
    const photo = (await c.ok('inbox.threads', {})).threads.find((x: any) => x.key === ann.key)
    expect(photo.snippet).toBe('(No text, only media)')
  })

  test('on Facebook, an answer under your reply joins the conversation and is answered there', async () => {
    const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
    const gia = { id: '79', name: 'Gia' }
    up.state.fbComments = [
      { id: '555_1_g1', from: gia, message: 'When is it out?', created_time: at(3) },
    ]
    await c.ok('inbox.sync')
    const key = (await c.ok('inbox.threads', { channels: ['facebook'] })).threads.find(
      (t: any) => t.author === 'Gia',
    ).key
    await c.ok('inbox.reply', { key, text: 'Today!' })
    // Gia answers under the reply (after it was sent), one level down as Facebook threads it.
    up.state.fbComments.push(
      {
        id: '555_1_me',
        from: { id: '555', name: 'Page' },
        message: 'Today!',
        created_time: at(2),
        parent: { id: '555_1_g1' },
      },
      {
        id: '555_1_g2',
        from: gia,
        message: 'Great, thanks',
        created_time: at(-1),
        parent: { id: '555_1_g1' },
      },
    )
    expect(await c.ok('inbox.sync')).toEqual({ added: 1, failed: [], off: [] })
    const t = await c.ok('inbox.thread', { key })
    expect(t.messages.map((m: any) => m.text)).toEqual([
      'When is it out?',
      'Today!',
      'Great, thanks',
    ])
    up.clear()
    await c.ok('inbox.reply', { key, text: 'Enjoy' })
    expect(
      up.find((x) => x.method === 'POST' && x.path.endsWith('/comments')).map((x) => x.path),
    ).toEqual(['/v25.0/555_1_g1/comments'])
  })

  test('a Bluesky quote of your post arrives with the post it quotes', async () => {
    const now = new Date().toISOString()
    const dee = { did: 'did:plc:dee', handle: 'dee.bsky.social', displayName: 'Dee' }
    const quote = (n: number, embed: any) => ({
      uri: `at://did:plc:dee/app.bsky.feed.post/q${n}`,
      cid: `qc${n}`,
      reason: 'quote',
      indexedAt: now,
      author: dee,
      record: { text: `Quoting ${n}`, createdAt: now, embed },
    })
    const ref = { uri: remote('bluesky'), cid: 'cid1' }
    up.state.bskyNotifications = [
      quote(1, { $type: 'app.bsky.embed.record', record: ref }),
      quote(2, { $type: 'app.bsky.embed.recordWithMedia', record: { record: ref } }),
    ]
    await c.ok('inbox.sync')
    const dees = (await c.ok('inbox.threads', { channels: ['bluesky'] })).threads.filter(
      (t: any) => t.author === 'Dee',
    )
    expect(dees.map((t: any) => t.postText)).toEqual(['Launch day', 'Launch day'])
  })

  test('a comment its author changed shows the new words at the next check, and is not new again', async () => {
    const reply = (cid: string, text: string) => ({
      uri: 'at://did:plc:eve/app.bsky.feed.post/e1',
      cid,
      reason: 'reply',
      indexedAt: new Date().toISOString(),
      author: { did: 'did:plc:eve', handle: 'eve.bsky.social', displayName: 'Eve' },
      record: { text, createdAt: new Date().toISOString() },
    })
    up.state.bskyNotifications = [reply('ec1', 'Is it out in Marhc?')]
    await c.ok('inbox.sync')
    const eve = async () =>
      (await c.ok('inbox.threads', { channels: ['bluesky'] })).threads.find(
        (t: any) => t.author === 'Eve',
      )
    const { key } = await eve()
    await c.ok('inbox.thread', { key })
    up.state.bskyNotifications = [reply('ec2', 'Is it out in March?')]
    expect((await c.ok('inbox.sync')).added).toBe(0)
    expect(await eve()).toMatchObject({ snippet: 'Is it out in March?', count: 1, unread: false })
    // The answer is to the post as it is now.
    await c.ok('inbox.reply', { key, text: 'Yes!' })
    const sent = up.find((r) => r.path.endsWith('createRecord')).at(-1)!
    expect(sent.body.record.reply.parent.cid).toBe('ec2')
  })

  test('on a busy day every reply arrives, past the first page and on older posts', async () => {
    const at = (i: number) => new Date(Date.now() - i * 1000).toISOString()
    up.state.xMentions = Array.from({ length: 120 }, (_, i) => ({
      id: `m${i}`,
      text: `x ${i}`,
      author_id: '7',
      conversation_id: remote('x'),
      created_at: at(i),
    }))
    up.state.bskyNotifications = Array.from({ length: 120 }, (_, i) => ({
      uri: `at://did:plc:bob/app.bsky.feed.post/b${i}`,
      cid: `bc${i}`,
      reason: 'reply',
      indexedAt: at(i),
      author: { did: 'did:plc:bob', handle: 'bob.bsky.social', displayName: 'Bob' },
      record: {
        text: `b ${i}`,
        createdAt: at(i),
        reply: {
          root: { uri: remote('bluesky'), cid: 'cid1' },
          parent: { uri: remote('bluesky'), cid: 'cid1' },
        },
      },
    }))
    // A post from three weeks ago that still gets comments, more than one page of them.
    up.state.fbPostTime = new Date(Date.now() - 21 * 86400_000).toISOString()
    up.state.fbComments = Array.from({ length: 150 }, (_, i) => ({
      id: `555_1_k${i}`,
      from: { id: '78', name: 'Gus' },
      message: `f ${i}`,
      created_time: at(150 - i),
    }))

    expect(await c.ok('inbox.sync')).toEqual({ added: 390, failed: [], off: [] })
    expect(await c.ok('inbox.sync')).toEqual({ added: 0, failed: [], off: [] })
    const gus = (await c.ok('inbox.threads', {})).threads.find((t: any) => t.author === 'Gus')
    expect(gus.snippet).toBe('f 149') // the newest comment made it in
    // 150 family emoji fit Bluesky's 300 characters, but not its 3,000 bytes: said before sending.
    const bob = (await c.ok('inbox.threads', {})).threads.find((t: any) => t.author === 'Bob')
    up.clear()
    expect(await c.err('inbox.reply', { key: bob.key, text: '👨‍👩‍👧‍👦'.repeat(150) })).toBe(
      '400 The reply is 3750 bytes; Bluesky takes at most 3000. Use fewer emoji.',
    )
    expect(up.find((x) => x.path.endsWith('createRecord'))).toHaveLength(0)
  })

  test('a long inbox lists the newest 100 conversations, and older ones on request', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      // 150 people, each starting their own conversation, a minute apart.
      up2.state.xMentions = Array.from({ length: 150 }, (_, i) => ({
        id: `m${i}`,
        text: `hi ${i}`,
        author_id: '7',
        conversation_id: `c${i}`,
        created_at: new Date(Date.now() - i * 60_000).toISOString(),
      }))
      await c2.ok('inbox.sync')
      const first = await c2.ok('inbox.threads', { limit: 100 })
      expect(first.threads).toHaveLength(100)
      expect(first.threads[0].snippet).toBe('hi 0')
      expect(first.counts.all).toBe(150)
      expect(first.more).toBe(true)
      const all = await c2.ok('inbox.threads', { limit: 200 })
      expect(all.threads).toHaveLength(150)
      expect(all.threads.at(-1).snippet).toBe('hi 149')
      expect(all.more).toBe(false)
    } finally {
      await s2.stop(true)
      void up2.stop()
    }
  })
})

describe('finishing and answering a conversation', () => {
  // A server of its own, with an X post out and one reply to it.
  async function fresh() {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    const c2 = await signIn(s2)
    await connectAll(c2)
    const p = await c2.ok('posts.save', { channels: ['x'], text: 'Launch day', action: 'now' })
    const conv = (await waitForPost(c2, p.id, 'published')).targets[0].remoteId
    const mention = (id: string, text: string) => ({
      id,
      text,
      author_id: '7',
      conversation_id: conv,
      created_at: new Date().toISOString(),
    })
    up2.state.xMentions = [mention('901', 'First question')]
    await c2.ok('inbox.sync')
    const key = (await c2.ok('inbox.threads', {})).threads[0].key
    // They write again.
    const more = async (id: string, text: string) => {
      up2.state.xMentions = [mention(id, text), ...up2.state.xMentions]
      expect((await c2.ok('inbox.sync')).added).toBe(1)
    }
    const stop = async () => {
      await s2.stop()
      void up2.stop()
    }
    return { up2, c2, key, more, stop }
  }

  test('a reply shows while another channel is still being asked', async () => {
    const { up2, c2, stop } = await fresh()
    const slow = Promise.withResolvers<void>()
    try {
      // X is asked first: its answer waits until the Bluesky reply is seen.
      up2.fail['/mentions'] = { status: 200, body: {}, lost: true, until: slow.promise }
      up2.state.bskyNotifications = [
        {
          uri: 'at://did:plc:fan/app.bsky.feed.post/q1',
          cid: 'q1',
          reason: 'mention',
          author: { did: 'did:plc:fan', handle: 'fan.bsky.social', displayName: 'Fan' },
          indexedAt: new Date().toISOString(),
          record: { text: 'Hello from Bluesky' },
        },
      ]
      const checked = c2.ok('inbox.sync')
      await until(async () =>
        (await c2.ok('inbox.threads', {})).threads.some((t: any) => t.channelId === 'bluesky'),
      )
      slow.resolve()
      expect(await checked).toEqual({ added: 1, failed: [], off: [] })
    } finally {
      slow.resolve()
      await stop()
    }
  })

  test('Reopen leaves a message that came in meanwhile unread', async () => {
    const { c2, key, more, stop } = await fresh()
    try {
      const shown = await c2.ok('inbox.thread', { key })
      await c2.ok('inbox.setDone', { key, done: true, seen: shown.latest })
      await more('902', 'Second question, never seen')
      // Reopen sends what is on screen, as Done does.
      expect((await c2.ok('inbox.setDone', { key, done: false, seen: shown.latest })).done).toBe(
        false,
      )
      expect((await c2.ok('inbox.threads', {})).threads[0].unread).toBe(true)
      expect((await c2.ok('state')).unread).toBe(1)
    } finally {
      await stop()
    }
  })

  test('the same words to a newer message are sent, though they were just sent to the one before', async () => {
    const { up2, c2, key, more, stop } = await fresh()
    try {
      const before = await c2.ok('inbox.thread', { key })
      // A second message comes in while you write; it is not on your screen.
      await more('903', 'Also the colour!')
      up2.clear()
      await c2.ok('inbox.reply', { key, text: 'Thanks!', seen: before.latest })
      // Sent again by an agent that lost the answer: sent once.
      await c2.ok('inbox.reply', { key, text: 'Thanks!', seen: before.latest })
      const sent = () =>
        up2
          .find((x) => x.path === '/2/tweets' && x.method === 'POST')
          .map((x) => x.body.reply.in_reply_to_tweet_id)
      expect(sent()).toEqual(['901'])
      // You open the new one and thank them for it too.
      const after = await c2.ok('inbox.thread', { key })
      const r = await c2.ok('inbox.reply', { key, text: 'Thanks!', seen: after.latest })
      expect(sent()).toEqual(['901', '903'])
      expect(r.messages.filter((m: any) => m.mine)).toHaveLength(2)
    } finally {
      await stop()
    }
  })
})

describe('checking for replies', () => {
  test('each channel has its own reply check interval; X defaults to 30 minutes and can be off', async () => {
    const every = async () =>
      Object.fromEntries(
        (await c.ok<any[]>('channels.list'))
          .filter((x) => x.inbox)
          .map((x) => [x.id, x.inbox.every]),
      )
    expect(await every()).toEqual({ x: 30, facebook: 5, bluesky: 5 })
    expect((await c.ok<any[]>('channels.list')).find((x) => x.id === 'x').inbox.note).toContain(
      'X API credits',
    )
    // The choices the page offers come from the server, so it never offers one it refuses.
    const x = (await c.ok<any[]>('channels.list')).find((ch) => ch.id === 'x')
    expect(x.inbox.choices.map((o: any) => o.label)).toEqual([
      'Off',
      'Every 5 minutes',
      'Every 15 minutes',
      'Every 30 minutes',
      'Every hour',
      'Every 3 hours',
      'Every 12 hours',
      'Once a day',
    ])
    expect(await c.err('channels.setInboxEvery', { id: 'x', minutes: 2 })).toBe(
      '400 Pick off, or every 5 minutes to 24 hours.',
    )
    const r = await signIn(s, 'draft', 'Helper')
    expect((await r.call('channels.setInboxEvery', { id: 'x', minutes: 0 })).status).toBe(403)

    await c.ok('channels.setInboxEvery', { id: 'x', minutes: 0 })
    up.clear()
    // Check now says X was left out, so "no new replies" is not taken to cover it.
    expect((await c.ok('inbox.sync')).off).toEqual(['X'])
    expect(up.find((x) => x.path.startsWith('/2/users/42/mentions'))).toHaveLength(0)
    expect(up.find((x) => x.path.endsWith('listNotifications')).length).toBeGreaterThan(0)
    expect((await c.ok('audit.list', { action: 'channel.inbox' }))[0].summary).toBe(
      'Turned off reply checks for X',
    )

    await c.ok('channels.setInboxEvery', { id: 'x', minutes: 60 })
    expect((await every()).x).toBe(60)
    expect((await c.ok('audit.list', { action: 'channel.inbox' }))[0].summary).toBe(
      'Set X to check for replies every hour',
    )
    await c.ok('inbox.sync') // "Check now" still asks X when it is on
    expect(up.find((x) => x.path.startsWith('/2/users/42/mentions')).length).toBeGreaterThan(0)
  })

  test('after the server clock ran ahead and was put right, background reply checks still come', async () => {
    const up2 = startUpstream()
    const s1 = await startServer({ upstream: up2.url })
    try {
      const c1 = await signIn(s1)
      await connectAll(c1)
      await c1.ok('inbox.sync')
    } finally {
      await s1.stop()
    }
    // The last check is dated two days ahead, as stored while the clock was ahead.
    const db = serverDb(s1)
    db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('inbox:last:x', ?)", [
      JSON.stringify(Date.now() + 2 * 86400_000),
    ])
    db.run("DELETE FROM jobs WHERE kind = 'inbox.sync'")
    db.close()
    const s2 = await startServer({
      upstream: up2.url,
      dataDir: s1.dataDir,
      env: { WINGPOST_FIRST_RUN_MS: '1000' },
    })
    try {
      up2.clear()
      // The first background check asks X, as if its last check were long ago.
      await until(async () => up2.find((x) => x.path.startsWith('/2/users/42/mentions')).length > 0)
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('a reply to a later part of your thread shows the post it is on', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      const p = await c2.ok('posts.save', {
        channels: ['bluesky'],
        text: 'Three tips for tea',
        thread: ['Warm the pot', 'Wait'],
        action: 'now',
      })
      await waitForPost(c2, p.id, 'published')
      const db = serverDb(s2)
      const row = db.query('SELECT remote_parts AS parts FROM post_targets').get() as any
      db.close()
      const at = new Date().toISOString()
      const parent = { uri: JSON.parse(row.parts)[1], cid: 'x' }
      up2.state.bskyNotifications = [
        {
          uri: 'at://did:plc:bo/app.bsky.feed.post/t1',
          cid: 'tc1',
          reason: 'reply',
          indexedAt: at,
          author: { did: 'did:plc:bo', handle: 'bo.bsky.social', displayName: 'Bo' },
          record: { text: 'For how long?', createdAt: at, reply: { root: parent, parent } },
        },
      ]
      await c2.ok('inbox.sync')
      const [t] = (await c2.ok('inbox.threads', {})).threads
      expect(t).toMatchObject({ postId: p.id, postText: 'Three tips for tea' })
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('checking for replies stays quick with years of posts', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      const db = serverDb(s2)
      const now = Date.now()
      const uri = (i: number) => `at://did:plc:me/app.bsky.feed.post/s${i}`
      // Bluesky posts, one an hour, from number `from` up to number `to`.
      const add = db.transaction((from: number, to: number) => {
        for (let i = from; i < to; i++) {
          const at = now - (50_000 - i) * 3600_000
          db.run(
            `INSERT INTO posts (id, status, text, thread, scheduled_at, published_at, attempts, created_at, updated_at)
             VALUES (?, 'published', ?, '[]', ?, ?, 0, ?, ?)`,
            [`p${i}`, `Post ${i}`, at, at, at, at],
          )
          db.run(
            `INSERT INTO post_targets (post_id, channel_id, status, remote_id, remote_parts, published_at)
             VALUES (?, 'bluesky', 'published', ?, ?, ?)`,
            [`p${i}`, uri(i), JSON.stringify([uri(i)]), at],
          )
        }
      })
      // 300 people reply to the newest 150 posts: how much work is that?
      const check = async (round: string) => {
        const iso = new Date().toISOString()
        up2.state.bskyNotifications = Array.from({ length: 300 }, (_, k) => ({
          uri: `at://did:plc:u${k}/app.bsky.feed.post/${round}${k}`,
          cid: `${round}${k}`,
          reason: 'reply',
          indexedAt: iso,
          author: { did: `did:plc:u${k}`, handle: `u${k}.bsky.social`, displayName: `U ${k}` },
          record: {
            text: 'Nice one',
            createdAt: iso,
            reply: {
              root: { uri: uri(49_999 - (k % 150)), cid: 'x' },
              parent: { uri: uri(49_999 - (k % 150)), cid: 'x' },
            },
          },
        }))
        const work = cpuUsed(s2)
        expect(await c2.ok('inbox.sync')).toMatchObject({ added: 300, failed: [] })
        return work()
      }
      // Compared with itself, as the machine may be slow: the app answers other requests
      // meanwhile (the server does one thing at a time).
      add(49_850, 50_000)
      const few = await check('few')
      add(0, 49_850)
      const years = await check('years')
      expect(years).toBeLessThan(few * 2.5)
      db.close()
      // Each is shown with the post it answers.
      const { threads } = await c2.ok('inbox.threads', { limit: 300 })
      expect(new Set(threads.map((x: any) => x.postText)).size).toBe(150)
      expect(threads.map((x: any) => x.postText)).toContain('Post 49999')
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('a failed check stops showing once the channel is reconnected, or its checks are off', async () => {
    const errorOn = async (id: string) =>
      (await c.ok('state')).channels.find((x: any) => x.id === id).inboxError
    up.fail['graph.facebook.com/v25.0/555/feed'] = {
      status: 400,
      body: {
        error: { message: 'Error validating access token', type: 'OAuthException', code: 190 },
      },
      times: 1,
      method: 'GET',
    }
    up.fail['api.x.com/2/users/42/mentions'] = { status: 500, body: { detail: 'Oops' }, times: 1 }
    await c.ok('inbox.sync')
    expect(await errorOn('facebook')).toBe('The Facebook token expired. Reconnect Facebook.')
    expect(await errorOn('x')).toBeTruthy()
    await signInOn(c, 'facebook')
    expect(await errorOn('facebook')).toBeNull()
    // Never checked again while off, so its last failure would stay on screen for good.
    await c.ok('channels.setInboxEvery', { id: 'x', minutes: 0 })
    expect(await errorOn('x')).toBeNull()
    await c.ok('channels.setInboxEvery', { id: 'x', minutes: 30 })
  })

  test('Check for replies says X was not checked while X asks to slow down, and the next check is never shown in the past', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2, 'full', 'Laptop')
      await connectAll(c2)
      // Analytics hits X's limit: X is left alone for a while, the inbox too.
      const p = await c2.ok('posts.save', { channels: ['x'], text: 'Numbers', action: 'now' })
      await waitForPost(c2, p.id, 'published')
      up2.fail['api.x.com/2/users/42/tweets'] = { status: 429, body: {}, times: 1 }
      await c2.ok('analytics.report', { days: 7 })
      expect((await c2.ok('inbox.sync')).failed).toContain('X')
      // Bluesky last checked 3 hours ago, once a day; then every 15 minutes: the next check is now.
      await c2.ok('channels.setInboxEvery', { id: 'bluesky', minutes: 1440 })
      const db = serverDb(s2)
      db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [
        'inbox:last:bluesky',
        JSON.stringify(Date.now() - 3 * 3600_000),
      ])
      db.close()
      await c2.ok('channels.setInboxEvery', { id: 'bluesky', minutes: 15 })
      const bsky = (await c2.ok<any[]>('channels.list')).find((x) => x.id === 'bluesky')
      expect(+new Date(bsky.inbox.nextAt)).toBeGreaterThan(Date.now() - 60_000)
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('a reply or a like the platform had no room for is not followed by a check for replies there', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      const at = new Date().toISOString()
      up2.state.xMentions = [
        { id: '901', text: 'Hi', author_id: '7', conversation_id: '901', created_at: at },
      ]
      up2.state.bskyNotifications = [
        {
          uri: 'at://did:plc:ann/app.bsky.feed.post/r9',
          cid: 'rc9',
          reason: 'mention',
          indexedAt: at,
          author: { did: 'did:plc:ann', handle: 'ann.bsky.social', displayName: 'Ann' },
          record: { text: 'Hello', createdAt: at },
        },
      ]
      expect(await c2.ok('inbox.sync')).toEqual({ added: 2, failed: [], off: [] })
      const { threads } = await c2.ok('inbox.threads', { withMessages: true })
      const on = (id: string) => threads.find((x: any) => x.channelId === id)
      const slow = () => ({ status: 429, body: {}, times: 1 })
      up2.fail['api.x.com/2/tweets'] = slow()
      expect((await c2.call('inbox.reply', { key: on('x').key, text: 'Hey' })).status).toBe(400)
      expect((await c2.ok('inbox.sync')).failed).toEqual(['X'])
      const { id } = (await c2.ok('inbox.thread', { key: on('bluesky').key })).messages[0]
      up2.fail['com.atproto.repo.createRecord'] = slow()
      expect((await c2.call('inbox.like', { id, on: true })).status).toBe(400)
      expect((await c2.ok('inbox.sync')).failed.toSorted()).toEqual(['Bluesky', 'X'])
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })
})

describe('analytics', () => {
  test('posts on channels that report no numbers, or on a removed channel, are left out, and the page says which', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    const c2 = await signIn(s2)
    await connectAll(c2)
    await connectTelegram(c2)
    await connectDiscord(c2)
    const p = await c2.ok('posts.save', {
      channels: ['x', 'bluesky', 'telegram', 'discord'],
      text: 'Hello all',
      action: 'now',
    })
    await waitForPost(c2, p.id, 'published')
    await c2.ok('channels.remove', { id: 'x' })
    const r = await c2.ok('analytics.report', { days: 7 })
    // Telegram and Discord are not shown as posts nobody reacted to, and X is gone.
    expect(r.byChannel.map((x: any) => x.id)).toEqual(['facebook', 'bluesky'])
    expect(r.top.map((x: any) => x.channels)).toEqual([['bluesky']])
    expect(r.noNumbers).toEqual(['Telegram', 'Discord'])
    // Turned off and without posts, a channel is not shown at zero.
    await c2.ok('channels.setEnabled', { id: 'facebook', enabled: false })
    const off = await c2.ok('analytics.report', { days: 7 })
    expect(off.byChannel.map((x: any) => x.id)).toEqual(['bluesky'])
    await s2.stop()
    void up2.stop()
  })

  test('a post removed while the numbers load leaves the other posts their numbers', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    const c2 = await signIn(s2)
    await connectAll(c2)
    const posted = async (text: string) => {
      const p = await c2.ok('posts.save', { channels: ['bluesky'], text, action: 'now' })
      return waitForPost(c2, p.id, 'published')
    }
    const a = await posted('Post A')
    await posted('Post B')
    // Bluesky answers slowly, and Post A is removed meanwhile.
    up2.fail['app.bsky.feed.getPosts'] = { status: 200, body: null, lost: true, hangMs: 1500 }
    const report = c2.ok('analytics.report', { days: 7 })
    await Bun.sleep(500)
    await c2.ok('posts.remove', { id: a.id })
    expect((await report).top.map((t: any) => t.text)).toEqual(['Post B'])
    // Kept, so looking again does not ask Bluesky again.
    const asked = up2.find((x) => x.path.endsWith('getPosts')).length
    expect((await c2.ok('analytics.report', { days: 7 })).top.map((t: any) => t.text)).toEqual([
      'Post B',
    ])
    expect(up2.find((x) => x.path.endsWith('getPosts'))).toHaveLength(asked)
    await s2.stop()
    void up2.stop()
  })

  test('a post being deleted is left out, and its numbers are not asked for', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    const c2 = await signIn(s2)
    await connectAll(c2)
    await connectMastodon(c2)
    const kept = await c2.ok('posts.save', { channels: ['bluesky'], text: 'Kept', action: 'now' })
    const keptUri = (await waitForPost(c2, kept.id, 'published')).targets[0].remoteId
    const p = await c2.ok('posts.save', {
      channels: ['bluesky', 'mastodon'],
      text: 'Going away',
      action: 'now',
    })
    await waitForPost(c2, p.id, 'published')
    // Mastodon will not delete it, so it stays here as "Deleting".
    up2.fail['social.example/api/v1/statuses/'] = {
      status: 403,
      body: { error: 'This action is not allowed' },
      method: 'DELETE',
    }
    await c2.ok('posts.remove', { id: p.id })
    await until(async () =>
      (await c2.ok('posts.get', { id: p.id })).targets.every((t: any) => t.takedown !== 'pending'),
    )
    up2.clear()
    const r = await c2.ok('analytics.report', { days: 7 })
    expect(r.top.map((t: any) => t.text)).toEqual(['Kept'])
    expect(up2.find((x) => x.path.endsWith('getPosts')).map((x) => x.query.uris)).toEqual([keptUri])
    await s2.stop()
    void up2.stop()
  })

  test('shows views and engagement per channel', async () => {
    // The heat map covers the whole day: pick a time zone where the post went out at about 4 AM.
    let offset = (4 - new Date().getUTCHours() + 24) % 24
    if (offset > 14) offset -= 24
    await c.ok('settings.saveGeneral', {
      timezone: offset === 0 ? 'UTC' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`,
    })
    up.clear()
    // Two looks at once (another tab, an agent) ask X once.
    const [r] = await Promise.all([
      c.ok('analytics.report', { days: 7 }),
      c.ok('analytics.report', { days: 30 }),
    ])
    // Opening Analytics fetched the numbers just now.
    expect(Date.now() - r.fetchedAt.getTime()).toBeLessThan(10_000)
    expect(r.kpis.current.posts).toBe(1)
    expect(r.kpis.current.impressions).toBe(800) // X 500 + Facebook 300; Bluesky has none
    expect(r.hasImpressions).toBe(true)
    expect(r.noImpressions).toEqual(['Bluesky'])
    expect(r.noViews).toEqual([])
    const by = Object.fromEntries(r.byChannel.map((x: any) => [x.id, x]))
    expect(by.x.impressions).toBe(500)
    expect(by.bluesky.engagements).toBeGreaterThan(0)
    // The rate leaves out Bluesky, which has likes but no views to divide them by.
    expect(r.kpis.current.rate).toBeCloseTo((by.x.engagements + by.facebook.engagements) / 800)
    // A post on three channels is one of the top posts, with what it got on all of them.
    expect(r.top).toHaveLength(1)
    expect(r.top[0]).toMatchObject({
      text: 'Launch day',
      channels: expect.arrayContaining(['x', 'facebook', 'bluesky']),
      impressions: r.kpis.current.impressions,
      engagements: r.kpis.current.engagements,
    })
    // It went out at about 4 AM, once, on three channels. One post cannot say which hours are best.
    const { blocks, cells, posts: sent, best } = r.heat
    const at4 = (rows: number[][]) => rows.map((row) => row[blocks.indexOf('3–6')])
    expect(at4(sent).filter(Boolean)).toEqual([1])
    expect(Math.max(...at4(cells))).toBe(1)
    expect(best).toBeNull()
    expect(xReads(up)).toEqual([1, 0])
    // Looking again within 15 minutes shows the same numbers without asking X again.
    const only = await c.ok('analytics.report', { days: 30, channels: ['x'] })
    expect(xReads(up)).toEqual([1, 0])
    expect(only.kpis.current.impressions).toBe(500)
    expect(only.noImpressions).toEqual([])
    // By channel lists just the one picked, not the others at zero.
    expect(only.byChannel.map((x: any) => x.id)).toEqual(['x'])
    // "Numbers from" is about the oldest ones shown.
    const earlier = Date.now() - 10 * 60_000
    const db = serverDb(s)
    db.run("UPDATE metrics SET fetched_at = ? WHERE channel_id = 'facebook'", [earlier])
    db.close()
    expect(+(await c.ok('analytics.report', { days: 7 })).fetchedAt).toBe(earlier)
    await c.ok('settings.saveGeneral', { timezone: 'UTC' })
  })

  test('your own thread parts and first comment are not counted as replies', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    const c2 = await signIn(s2)
    await connectAll(c2)
    const p = await c2.ok('posts.save', {
      channels: ['x', 'facebook', 'bluesky'],
      text: 'A thread',
      thread: ['Part two'],
      firstComment: 'Notes: https://example.com',
      action: 'now',
    })
    await waitForPost(c2, p.id, 'published')
    const r = await c2.ok('analytics.report', { days: 7 })
    const replies = Object.fromEntries(r.byChannel.map((x: any) => [x.id, x.replies]))
    // Each platform counts 1 reply (Bluesky 3). On X and Bluesky your next part is one of them;
    // on Facebook the part and the first comment are both comments on the post.
    expect(replies).toEqual({ x: 0, facebook: 0, bluesky: 2 })
    expect(r.kpis.current.replies).toBe(2)
    await s2.stop()
    void up2.stop()
  })

  test('numbers for many posts come in a few seconds, not one post at a time', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    const c2 = await signIn(s2)
    await connectAll(c2)
    for (let i = 0; i < 20; i++) {
      const p = await c2.ok('posts.save', {
        channels: ['facebook'],
        text: `Post ${i}`,
        action: 'now',
      })
      await waitForPost(c2, p.id, 'published')
    }
    // Facebook takes half a second to answer each post's numbers.
    up2.fail['graph.facebook.com/v25.0/555_'] = {
      status: 200,
      body: null,
      lost: true,
      hangMs: 500,
      times: 20,
      method: 'GET',
    }
    const t = Date.now()
    const r = await c2.ok('analytics.report', { days: 7 })
    expect(Date.now() - t).toBeLessThan(3000) // one by one: 10 s
    expect(r.byChannel.find((x: any) => x.id === 'facebook').posts).toBe(20)
    expect(r.failed).toEqual([])
    await s2.stop()
    void up2.stop()
  })

  test('a channel with analytics turned off is left out, and the page says so', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    const c2 = await signIn(s2)
    await connectAll(c2)
    await c2.ok('channels.setFeature', { id: 'facebook', feature: 'analytics', on: false })
    // Said only once it has a post in the period.
    const first = await c2.ok('posts.save', { channels: ['x'], text: 'Only X', action: 'now' })
    await waitForPost(c2, first.id, 'published')
    expect((await c2.ok('analytics.report', { days: 7 })).noNumbers).toEqual([])
    await c2.ok('posts.remove', { id: first.id })
    await until(
      async () => (await c2.call('posts.get', { id: first.id })).error?.code === 'NOT_FOUND',
    )
    const p = await c2.ok('posts.save', { channels: ['x', 'facebook'], text: 'Hi', action: 'now' })
    await waitForPost(c2, p.id, 'published')
    const r = await c2.ok('analytics.report', { days: 7 })
    expect(r.byChannel.map((x: any) => x.id)).toEqual(['x', 'bluesky'])
    expect(r.kpis.current.impressions).toBe(500)
    expect(r.noNumbers).toEqual(['Facebook'])
    // Not offered as a channel to look at either.
    const fb = (await c2.ok('state')).channels.find((x: any) => x.id === 'facebook')
    expect(fb.metrics).toBe(false)
    await s2.stop()
    void up2.stop()
  })

  test('when numbers cannot be fetched the page says which channel and why, until they can', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    const c2 = await signIn(s2)
    await connectAll(c2)
    const posted = async (channels: string[]) => {
      const p = await c2.ok('posts.save', { channels, text: 'Hi', action: 'now' })
      await waitForPost(c2, p.id, 'published')
    }
    await posted(['x', 'facebook'])
    expect((await c2.ok('analytics.report', { days: 7 })).failed).toEqual([])
    // A new post whose numbers X will not give, while the first post's are still fresh.
    await posted(['x'])
    up2.fail['api.x.com/2/users/42/tweets'] = { status: 503, body: { detail: 'down' } }
    expect((await c2.ok('analytics.report', { days: 7 })).failed).toEqual([
      { name: 'X', error: 'X metrics failed (503): down' },
    ])
    delete up2.fail['api.x.com/2/users/42/tweets']
    expect((await c2.ok('analytics.report', { days: 7 })).failed).toEqual([])
    // Signed out: said, and gone once signed in again.
    up2.fail['graph.facebook.com/v25.0/555/feed'] = {
      status: 400,
      body: {
        error: { message: 'Error validating access token', type: 'OAuthException', code: 190 },
      },
      times: 1,
      method: 'GET',
    }
    await c2.ok('inbox.sync')
    expect((await c2.ok('analytics.report', { days: 7 })).failed).toEqual([
      { name: 'Facebook', error: 'Reconnect Facebook in Settings › Channels.' },
    ])
    await signInOn(c2, 'facebook')
    expect((await c2.ok('analytics.report', { days: 7 })).failed).toEqual([])
    await s2.stop()
    void up2.stop()
  })
})

describe('phone notifications', () => {
  test('a phone gets a notification only it can read, and dead phones are dropped', async () => {
    const { keys, read } = phoneKeys()
    const { key } = await c.ok('push.publicKey')
    expect(Buffer.from(key, 'base64url')).toHaveLength(65)

    await c.ok('push.subscribe', { endpoint: 'https://push.example/live', keys })
    await c.ok('push.subscribe', { endpoint: 'https://push.example/dead', keys })
    expect(
      await c.err('push.subscribe', {
        endpoint: 'http://push.example/insecure',
        keys: { p256dh: 'a', auth: 'b' },
      }),
    ).toBe('400 Push endpoint must be https')

    up.fail['push.example/dead'] = { status: 410, body: {}, times: 5 }
    up.clear()
    await c.ok('push.test')
    const sent = up.find((x) => x.host.includes('push.example') && x.path === '/live')[0]
    expect(sent.headers['content-encoding']).toBe('aes128gcm')
    expect(sent.headers.authorization).toStartWith('vapid t=')
    const jwt = JSON.parse(
      Buffer.from(sent.headers.authorization.split('t=')[1].split('.')[1], 'base64url').toString(),
    )
    expect(jwt.aud).toBe('https://push.example')
    // Apple refuses one that names a home address, such as this server's.
    expect(jwt.sub).toBe('https://github.com/dinwwwh/wingpost')

    const msg = read(sent.body)
    expect(msg).toMatchObject({ title: 'Wingpost', body: 'Notifications are on.' })

    up.clear()
    await c.ok('push.test')
    expect(up.find((x) => x.path === '/dead')).toHaveLength(0)
    const again = up.find((x) => x.path === '/live')
    expect(again).toHaveLength(1)
    // Apple wants a new signature at most once an hour.
    expect(again[0].headers.authorization).toBe(sent.headers.authorization)

    // Turning notifications on and off shows in Activity, under the device that did it.
    await c.ok('push.subscribe', { endpoint: 'https://push.example/spare', keys })
    await c.ok('push.unsubscribe', { endpoint: 'https://push.example/spare' })
    await c.ok('push.unsubscribe', { endpoint: 'https://push.example/spare' }) // already off
    const said = (await c.ok<any[]>('audit.list', { action: 'settings.notifications' })).map(
      (e) => `${e.actor}: ${e.summary}`,
    )
    expect(said).toEqual([
      'Laptop (Full): Turned off notifications',
      ...Array(3).fill('Laptop (Full): Turned on notifications'),
    ])
    // A test goes only to the devices of the session that asked, never to someone else's phone.
    const other = await signIn(s, 'read', 'Colleague phone')
    await other.ok('push.subscribe', { endpoint: 'https://push.example/colleague', keys })
    up.clear()
    await other.ok('push.test')
    expect(up.find((x) => x.host.includes('push.example')).map((x) => x.path)).toEqual([
      '/colleague',
    ])
    await other.ok('push.unsubscribe', { endpoint: 'https://push.example/colleague' })
    // With no device left to reach, a test says so instead of "sent".
    expect(await other.err('push.test')).toBe(
      '400 The test did not reach this device. Turn notifications off and on again.',
    )
  })

  test('a notification that could not be sent during an outage reaches your phone after it, once', async () => {
    up.fail['api.x.com/2/tweets'] = {
      status: 403,
      body: { detail: 'You are not allowed to create a Tweet with duplicate content.' },
      method: 'POST',
      times: 1,
    }
    const phone = phoneKeys()
    await c.ok('push.subscribe', { endpoint: 'https://push.example/away', keys: phone.keys })
    up.fail['push.example/away'] = { status: 503, body: {}, times: 3 }
    up.clear()
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Fails unheard', action: 'now' })
    await waitForPost(c, p.id, 'failed')
    const pushes = () => up.find((x) => x.path === '/away')
    await until(async () => pushes().length === 4)
    expect(phone.read(pushes()[3].body)).toMatchObject({ title: 'A post failed' })
    await Bun.sleep(1000)
    expect(pushes()).toHaveLength(4)
    await c.ok('push.unsubscribe', { endpoint: 'https://push.example/away' })
    await c.ok('posts.remove', { id: p.id })
  })

  test('a failed post tells your phone', async () => {
    up.fail['api.x.com/2/tweets'] = {
      status: 403,
      body: { detail: 'You are not allowed to create a Tweet with duplicate content.' },
      method: 'POST',
      times: 1,
    }
    up.clear()
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Will fail', action: 'now' })
    await waitForPost(c, p.id, 'failed')
    const sent = await until(async () => {
      const x = up.find((x) => x.path === '/live')
      return x.length > 0 && x
    })
    expect(sent).toHaveLength(1)
    expect(sent[0].headers.urgency).toBe('high')
  })

  test('a failed post on the phone names each channel that failed, and never shows half an emoji', async () => {
    const phone = phoneKeys()
    await c.ok('push.subscribe', { endpoint: 'https://push.example/fails', keys: phone.keys })
    const said = async (channels: string[], text: string) => {
      up.clear()
      const p = await c.ok('posts.save', { channels, text, action: 'now' })
      await waitForPost(c, p.id, 'failed')
      const sent = await until(async () => {
        const x = up.find((x) => x.path === '/fails')
        return x.length > 0 && x
      })
      return phone.read(sent[0].body).body as string
    }
    const halfEmoji = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/
    // Cut one way or the other, an emoji stays whole.
    for (const pad of ['', 'a']) {
      const detail = `${pad}${'🎉'.repeat(120)}`
      up.fail['api.x.com/2/tweets'] = { status: 403, body: { detail }, method: 'POST', times: 1 }
      expect(await said(['x'], `Party ${pad}`)).not.toMatch(halfEmoji)
    }
    up.fail['api.x.com/2/tweets'] = {
      status: 403,
      body: { detail: 'X said no' },
      method: 'POST',
      times: 1,
    }
    up.fail['com.atproto.repo.createRecord'] = {
      status: 400,
      body: { error: 'InvalidRequest', message: 'Bluesky said no' },
      times: 1,
    }
    const both = await said(['x', 'bluesky'], 'Both fail')
    expect(both).toBe('“Both fail”: Failed on X and Bluesky. X post failed (403): X said no')
    await c.ok('push.unsubscribe', { endpoint: 'https://push.example/fails' })
  })

  test('posts missed while the server was off that all fail make one notification, not one each', async () => {
    const up2 = startUpstream()
    let s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      const phone = phoneKeys()
      await c2.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
      const at = new Date(Date.now() + 3600_000)
      for (let i = 0; i < 4; i++)
        await c2.ok('posts.save', {
          channels: ['x'],
          text: `Missed ${i}`,
          action: 'schedule',
          scheduledAt: at,
        })
      await s2.stop()
      // Two days later the server is back.
      const db = serverDb(s2)
      db.run(`UPDATE jobs SET run_at = ? WHERE kind = 'post.publish'`, [Date.now() - 2 * 86400_000])
      db.close()
      up2.clear()
      s2 = await startServer({ upstream: up2.url, dataDir: s2.dataDir, port: s2.port })
      const sent = await until(async () => {
        const x = up2.find((x) => x.path === '/phone')
        return x.length > 0 && x
      })
      await Bun.sleep(1500)
      expect(sent).toHaveLength(1)
      expect(phone.read(sent[0].body)).toMatchObject({ title: '4 posts failed' })
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('a missed post that may have gone out says which channel in its notification', async () => {
    const up2 = startUpstream()
    let s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      const phone = phoneKeys()
      await c2.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
      const p = await c2.ok('posts.save', {
        channels: ['x'],
        text: 'Going out when the power went',
        action: 'schedule',
        scheduledAt: new Date(Date.now() + 3600_000),
      })
      await s2.stop()
      // The server stopped while sending to X, and is back two days later.
      const db = serverDb(s2)
      db.run(`UPDATE post_targets SET sending = 0 WHERE post_id = ?`, [p.id])
      db.run(`UPDATE jobs SET run_at = ? WHERE kind = 'post.publish'`, [Date.now() - 2 * 86400_000])
      db.close()
      up2.clear()
      s2 = await startServer({ upstream: up2.url, dataDir: s2.dataDir, port: s2.port })
      const sent = await until(async () => {
        const x = up2.find((x) => x.path === '/phone')
        return x.length > 0 && x
      })
      // Its first line holds a time ("7:14 AM"), whose colon is not where a channel name ends.
      expect(phone.read(sent[0].body).body).toMatch(/^“.+”: Failed on X\. Missed its time \(/)
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('replies found by Check now on the laptop reach the phone too', async () => {
    const up2 = startUpstream()
    const at = new Date().toISOString()
    up2.state.bskyNotifications = [
      {
        uri: 'at://did:plc:ann/app.bsky.feed.post/n1',
        cid: 'nc1',
        reason: 'reply',
        indexedAt: at,
        author: { did: 'did:plc:ann', handle: 'ann.bsky.social', displayName: 'Ann' },
        record: { text: 'Hello!', createdAt: at },
      },
    ]
    // The background check would find them only after the test.
    const s2 = await startServer({ upstream: up2.url, env: { WINGPOST_FIRST_RUN_MS: '600000' } })
    try {
      const laptop = await signIn(s2, 'full', 'Laptop')
      const phone = await signIn(s2, 'read', 'Phone')
      const keys = phoneKeys()
      await phone.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: keys.keys })
      await laptop.ok('channels.add', { platform: 'bluesky' })
      await laptop.ok('channels.saveKeys', {
        id: 'bluesky',
        keys: { handle: 'me.bsky.social', appPassword: 'app-pass-1234' },
      })
      expect((await laptop.ok('inbox.sync')).added).toBe(1)
      const sent = await until(async () => {
        const x = up2.find((x) => x.path === '/phone')
        return x.length > 0 && x
      })
      expect(keys.read(sent[0].body)).toMatchObject({ title: 'Ann on Bluesky', badge: 1 })
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('and before Meta closes your Instagram to Wingpost, 90 days after you signed in', async () => {
    const at = Math.floor(Date.now() / 1000) + 5 * 86_400
    up.state.metaDataEnds = at
    await connectInstagramFb(c)
    up.state.metaDataEnds = undefined
    const [ig] = (await c.ok<any[]>('channels.list')).filter((x) => x.id === 'instagram-fb')
    expect(+new Date(ig.signInEnds)).toBe(at * 1000)
    up.clear()
    const db = serverDb(s)
    db.run(`UPDATE jobs SET run_at = 0 WHERE kind = 'channels.renew' AND status = 'pending'`)
    db.close()
    await until(
      async () => up.find((x) => x.headers.topic === 'expiring-instagram-fb').length === 1,
    )
    await c.ok('channels.remove', { id: 'instagram-fb' })
  })

  test('one warning for a login with two Instagram accounts, as one sign-in serves both', async () => {
    Object.assign(up.state, {
      metaToken: {
        type: 'SYSTEM_USER',
        expires_at: Math.floor(Date.now() / 1000) + 5 * 86_400,
        scopes: ['instagram_basic', 'instagram_content_publish'],
      },
      metaShared: ['99', '98'],
    })
    await c.ok('channels.add', { platform: 'instagram-fb' })
    await c.ok('channels.saveKeys', {
      id: 'instagram-fb',
      keys: { appId: '123', appSecret: 'sec', configId: '777000' },
    })
    await signInOn(c, 'instagram-fb')
    const two = await c.ok('channels.addOther', {
      id: 'instagram-fb',
      platform: 'instagram-fb',
      accountId: '98',
    })
    up.clear()
    const db = serverDb(s)
    db.run(`UPDATE jobs SET run_at = 0 WHERE kind = 'channels.renew' AND status = 'pending'`)
    const warned = db.query(
      `SELECT count(*) n FROM settings WHERE key LIKE 'renew:warned:instagram%'`,
    )
    await until(async () => (warned.get() as any).n === 2)
    db.close()
    expect(up.find((x) => x.headers.topic?.startsWith('expiring-') ?? false)).toHaveLength(1)
    Object.assign(up.state, { metaToken: undefined, metaShared: [] })
    await c.ok('channels.remove', { id: 'instagram-fb' })
    await c.ok('channels.remove', { id: two.id })
  })

  test('your phone hears a week before LinkedIn signs you out, once', async () => {
    await connectLinkedIn(c)
    const db = serverDb(s)
    const q = "SELECT value FROM secrets WHERE name = 'channel:linkedin:token'"
    const t = JSON.parse((db.query(q).get() as any).value)
    db.query("UPDATE secrets SET value = ? WHERE name = 'channel:linkedin:token'").run(
      JSON.stringify({ ...t, exp: Date.now() + 3 * 86400_000 }),
    )
    const due = () =>
      db.run(`UPDATE jobs SET run_at = 0 WHERE kind = 'channels.renew' AND status = 'pending'`)
    const warned = () =>
      up.find((x) => x.path === '/live' && x.headers.topic === 'expiring-linkedin')
    const next = () =>
      db
        .query(`SELECT run_at FROM jobs WHERE kind = 'channels.renew' AND status = 'pending'`)
        .get() as any
    const day = async () => {
      due()
      await until(async () => next()?.run_at > Date.now())
    }
    up.clear()
    // The phone could not be reached: it is tried again soon.
    up.fail['push.example/live'] = { status: 500, body: {}, times: 1 }
    await day()
    await until(async () => warned().length === 2)
    await day()
    expect(warned()).toHaveLength(2)
    // Heard once: the next day's check does not say it again.
    await day()
    expect(warned()).toHaveLength(2)
    db.close()
    await c.ok('channels.remove', { id: 'linkedin' })
  })

  test('new replies found by the background check tell your phone', async () => {
    const up2 = startUpstream()
    const at = new Date().toISOString()
    up2.state.bskyNotifications = [
      {
        uri: 'at://did:plc:ann/app.bsky.feed.post/n1',
        cid: 'nc1',
        reason: 'reply',
        indexedAt: at,
        author: { did: 'did:plc:ann', handle: 'ann.bsky.social', displayName: 'Ann' },
        record: { text: 'Hello!', createdAt: at },
      },
    ]
    // The first background check runs 5 s after start; Bluesky and the phone are set up by then.
    const s2 = await startServer({ upstream: up2.url, env: { WINGPOST_FIRST_RUN_MS: '5000' } })
    try {
      const c2 = await signIn(s2)
      const phone = phoneKeys()
      await c2.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
      await c2.ok('channels.add', { platform: 'bluesky' })
      await c2.ok('channels.saveKeys', {
        id: 'bluesky',
        keys: { handle: 'me.bsky.social', appPassword: 'app-pass-1234' },
      })
      const sent = await until(async () => {
        const x = up2.find((x) => x.path === '/phone')
        return x.length > 0 && x
      })
      expect(sent.map((x) => x.headers.topic)).toEqual(['inbox'])
      const [ann] = (await c2.ok('inbox.threads', {})).threads
      expect(phone.read(sent[0].body)).toMatchObject({
        title: 'Ann on Bluesky',
        body: 'Hello!',
        url: `${s2.base}inbox?c=${encodeURIComponent(ann.key)}`,
        badge: 1,
      })
      // A later one replaces it on the phone, so it says how many wait in all.
      const later = new Date().toISOString()
      up2.state.bskyNotifications = [
        {
          uri: 'at://did:plc:bo/app.bsky.feed.post/n2',
          cid: 'nc2',
          reason: 'reply',
          indexedAt: later,
          author: { did: 'did:plc:bo', handle: 'bo.bsky.social', displayName: 'Bo' },
          record: { text: 'Nice!', createdAt: later },
        },
      ]
      up2.clear()
      expect((await c2.ok('inbox.sync')).added).toBe(1)
      const [next] = await until(async () => {
        const x = up2.find((x) => x.path === '/phone')
        return x.length > 0 && x
      })
      expect(phone.read(next.body)).toMatchObject({
        title: '2 unread conversations',
        body: 'Bo on Bluesky: Nice!',
        url: `${s2.base}inbox`,
        badge: 2,
      })
      // It tells what they wrote, also when your own answer to someone else is newer.
      await c2.ok('inbox.reply', { key: ann.key, text: 'Hi Ann' })
      const justBefore = new Date(Date.parse(later) + 1).toISOString()
      up2.state.bskyNotifications = [
        {
          uri: 'at://did:plc:cy/app.bsky.feed.post/n3',
          cid: 'nc3',
          reason: 'reply',
          indexedAt: justBefore,
          author: { did: 'did:plc:cy', handle: 'cy.bsky.social', displayName: 'Cy' },
          record: { text: 'Me too!', createdAt: justBefore },
        },
      ]
      up2.clear()
      expect((await c2.ok('inbox.sync')).added).toBe(1)
      const [last] = await until(async () => {
        const x = up2.find((x) => x.path === '/phone')
        return x.length > 0 && x
      })
      expect(phone.read(last.body)).toMatchObject({ body: 'Cy on Bluesky: Me too!', badge: 2 })
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('your phone hears when the last post of your queue has gone out', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      const phone = phoneKeys()
      await c2.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
      const heard = () => up2.find((x) => x.path === '/phone').map((x) => phone.read(x.body))
      const save = async (text: string, channels: string[], ms: number) => {
        const scheduledAt = new Date(Date.now() + ms)
        const p = { channels, text, action: 'schedule', scheduledAt }
        return (await c2.ok('posts.save', p)).id
      }
      await c2.ok('channels.setPostingTimes', { id: 'x', times: ['09:00'] })
      // Not on a channel without posting times, nor after a post sent at once, nor while others wait.
      await waitForPost(c2, await save('No set times', ['bluesky'], 1500), 'published')
      const now = await c2.ok('posts.save', { channels: ['x'], text: 'At once', action: 'now' })
      await waitForPost(c2, now.id, 'published')
      const last = await save('The last one', ['x', 'bluesky'], 6000)
      await waitForPost(c2, await save('One before', ['x'], 1500), 'published')
      expect(heard()).toEqual([])
      await c2.ok('posts.save', { channels: ['x'], text: 'An idea', action: 'draft' })
      // Bluesky takes it on the second try, when X has it already.
      up2.fail['com.atproto.repo.createRecord'] = { status: 503, body: {}, times: 1 }
      await waitForPost(c2, last, 'published')
      await until(async () => heard().length > 0)
      expect(heard()).toMatchObject([
        {
          title: 'Your queue is empty',
          body: 'Your last scheduled post went out. 1 draft is waiting to be scheduled.',
          url: `${s2.base}queue?filter=draft`,
        },
      ])

      // With a group of channels per client, each queue has its own end.
      await c2.ok('groups.save', { name: 'Bakery', channels: ['x'] })
      await c2.ok('groups.save', { name: 'Florist', channels: ['bluesky'] })
      await save('For the florist', ['bluesky'], 86400_000)
      const later = await save('One more for the bakery', ['x'], 86400_000)
      await waitForPost(c2, await save('For the bakery', ['x'], 1500), 'published')
      await c2.ok('posts.move', { id: later, at: new Date(Date.now() + 1500) })
      await waitForPost(c2, later, 'published')
      await until(async () => heard().length > 1)
      expect(heard().slice(1)).toMatchObject([{ title: 'The queue for Bakery is empty' }])
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('your phone hears once that a paused queue holds a post back, so a forgotten pause is noticed', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      up2.fail['com.atproto.repo.createRecord'] = { status: 400, body: { error: 'No' }, times: 1 }
      const failed = await c2.ok('posts.save', {
        channels: ['bluesky'],
        text: 'One',
        action: 'now',
      })
      await waitForPost(c2, failed.id, 'failed')
      const phone = phoneKeys()
      await c2.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
      const heard = () =>
        up2
          .find((x) => x.path === '/phone')
          .map((x) => phone.read(x.body))
          .filter((x) => x.title !== 'A post failed')
      // The server looks every five minutes: here, now.
      const look = async () => {
        const db = serverDb(s2)
        const next = "FROM jobs WHERE kind = 'queue.held' AND status = 'pending'"
        const { id } = db.query(`SELECT id ${next}`).get() as { id: number }
        db.run('UPDATE jobs SET run_at = 0 WHERE id = ?', [id])
        await until(async () => {
          const row = db.query(`SELECT id ${next}`).get() as { id: number } | null
          return row && row.id !== id
        })
        db.close()
      }
      const save = (text: string, action: string, scheduledAt?: Date) =>
        c2.ok('posts.save', { channels: ['bluesky'], text, action, scheduledAt })
      const pause = (paused: boolean) =>
        c2.ok('settings.setQueuePaused', { paused, held: 'later' as const })
      await pause(true)
      await save('For next week', 'schedule', new Date(Date.now() + 7 * 86400_000))
      // Publish now says itself that it waits.
      await save('Sent by hand', 'now')
      await look()
      expect(heard()).toEqual([])
      await save('Lunch menu', 'schedule', new Date(Date.now() + 300))
      await Bun.sleep(400)
      await look()
      await look()
      await until(async () => heard().length > 0)
      expect(heard()).toMatchObject([
        {
          title: 'The queue is paused',
          body: '“Lunch menu” came due and was not published. Resume the queue when you are ready.',
          url: `${s2.base}queue`,
        },
      ])
      // Another pause is another matter. A phone that joins during it hears of it too.
      await pause(false)
      await look()
      await pause(true)
      const endpoint = 'https://push.example/phone'
      await c2.ok('push.unsubscribe', { endpoint })
      // One failed before, and was given another time.
      await c2.ok('posts.move', { id: failed.id, at: new Date(Date.now() + 300) })
      await save('Two', 'schedule', new Date(Date.now() + 300))
      await Bun.sleep(400)
      await look()
      await c2.ok('push.subscribe', { endpoint, keys: phone.keys })
      await look()
      await until(async () => heard().length > 1)
      expect(heard()[1].body).toStartWith('2 posts came due and were not published.')
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('your phone hears once when replies from a channel could not be read for a day, and why', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      const phone = phoneKeys()
      await c2.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
      const heard = () => up2.find((x) => x.path === '/phone').map((x) => phone.read(x.body))
      const fail = () => {
        const body = { detail: 'Not allowed to read mentions' }
        up2.fail['api.x.com/2/users/42/mentions'] = { status: 403, body, times: 9 }
      }
      /** As if everything the server remembers of X's checks was `hours` earlier. */
      const later = (hours: number) => {
        const db = serverDb(s2)
        db.run(
          "UPDATE settings SET value = value - ? WHERE key IN ('inbox:bad:x', 'inbox:last:x')",
          [hours * 3600_000],
        )
        db.close()
      }
      const check = () => c2.ok('inbox.sync')
      fail()
      await check()
      later(23)
      await check()
      // It worked in between: the day starts again.
      delete up2.fail['api.x.com/2/users/42/mentions']
      expect((await check()).failed).toEqual([])
      fail()
      await check()
      later(23)
      await check()
      expect(heard()).toEqual([])
      later(2)
      await check()
      await until(async () => heard().length > 0)
      later(1)
      await check()
      later(30)
      await check()
      await Bun.sleep(300)
      expect(heard()).toMatchObject([
        { title: 'No replies from X for a day', url: `${s2.base}inbox` },
      ])
      expect(heard()[0].body).toStartWith('They could not be checked: ')
      expect(heard()[0].body).toContain('Not allowed to read mentions')
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('moving the app to another address turns phone notifications off there, so none arrive twice', async () => {
    const s2 = await startServer({ path: '/wp' })
    try {
      const c2 = await signIn(s2)
      const { keys } = phoneKeys()
      await c2.ok('push.subscribe', { endpoint: 'https://push.example/old-address', keys })
      // The browser keeps the app at /wp/ running beside the one at /, with this subscription.
      await c2.ok('settings.savePublicUrl', { url: s2.base.replace(/wp\/$/, '') })
      const db = serverDb(s2)
      expect(db.query('SELECT endpoint FROM push_subs').all()).toEqual([])
      // Another host at the same path is another app to the browser too.
      const root = client(s2.base.replace(/wp\/$/, ''), { cookie: c2.cookie })
      await root.ok('push.subscribe', { endpoint: 'https://push.example/old-host', keys })
      await root.ok('settings.savePublicUrl', {
        url: s2.base.replace(/wp\/$/, '').replace('127.0.0.1', 'localhost'),
      })
      expect(db.query('SELECT endpoint FROM push_subs').all()).toEqual([])
      // The same from the command line: docker exec wingpost wingpost url …
      await root.ok('push.subscribe', { endpoint: 'https://push.example/old-cli', keys })
      expect((await s2.cli('url', s2.base)).code).toBe(0)
      expect(db.query('SELECT endpoint FROM push_subs').all()).toEqual([])
      db.close()
    } finally {
      await s2.stop()
    }
  })

  test('notifications go only to public addresses, and stop when a device is signed out or turns them off', async () => {
    const keys = {
      p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
      auth: 'YQ',
    }
    const phone = await signIn(s, 'read', 'Phone')
    await phone.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys })
    await phone.ok('push.subscribe', { endpoint: 'https://10.0.0.5/inside', keys })
    up.clear()
    await phone.ok('push.test')
    expect(up.find((x) => x.path === '/phone')).toHaveLength(1)
    expect(up.find((x) => x.path === '/inside' || x.addr === '10.0.0.5')).toHaveLength(0)

    // Signed out, the phone hears nothing more: here a failed post, which every device hears.
    const id = (await c.ok<any[]>('access.sessions')).find((x) => x.name === 'Phone').id
    await c.ok('access.revoke', { id })
    up.fail['api.x.com/2/tweets'] = { status: 403, body: {}, method: 'POST', times: 1 }
    up.clear()
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Fails again', action: 'now' })
    await waitForPost(c, p.id, 'failed')
    await until(async () => up.find((x) => x.path === '/live').length > 0)
    expect(up.find((x) => x.path === '/phone')).toHaveLength(0)

    // Turning notifications off on a phone stops them there only.
    await c.ok('push.subscribe', { endpoint: 'https://push.example/off', keys })
    await c.ok('push.unsubscribe', { endpoint: 'https://push.example/off' })
    up.clear()
    await c.ok('push.test')
    expect(up.find((x) => x.path === '/off')).toHaveLength(0)
    expect(up.find((x) => x.path === '/live')).toHaveLength(1)
  })
})

describe('activity log', () => {
  test('says who did what in plain words, newest first, and is filterable', async () => {
    const all = await c.ok('audit.list', { limit: 200 })
    expect(all.length).toBeGreaterThan(5)
    expect(all[0].id).toBeGreaterThan(all[all.length - 1].id)
    const summaries = all.map((e: any) => `${e.actor}: ${e.summary}`)
    expect(summaries).toContain('Laptop (Full): Signed in with Full access')
    expect(summaries).toContainEqual(
      expect.stringMatching(/^Laptop \(Full\): Sent “Launch day” on .+ to publish now$/),
    )
    expect(all.some((e: any) => e.action === 'post.published' && e.actor === 'System')).toBe(true)
    expect(all.some((e: any) => e.action === 'channel.keys')).toBe(true)

    const page2 = await c.ok('audit.list', { before: all[2].id, limit: 2 })
    expect(page2.map((e: any) => e.id)).toEqual([all[3].id, all[4].id])

    // Readable by every scope, so anyone on the team can look things up.
    const r = await signIn(s, 'read', 'Viewer')
    expect((await r.call('audit.list', {})).status).toBe(200)
    expect((await client(s.base).call('audit.list', {})).status).toBe(401)
  })
})

describe('X API credits', () => {
  test('Check now pressed while a check is still running asks X only once', async () => {
    up.clear()
    up.state.xMentions = [] // one page
    // X takes its time to answer the first ask.
    up.fail['api.x.com/2/users/42/mentions'] = { status: 200, body: {}, lost: true, hangMs: 800 }
    const [a, b] = await Promise.all([c.ok('inbox.sync'), c.ok('inbox.sync')])
    expect(a).toEqual(b)
    expect(up.find((x) => x.path.startsWith('/2/users/42/mentions'))).toHaveLength(1)
  })

  test('replies X sent before a later page failed are kept and reach your phone, and the rest come with the next check', async () => {
    up.clear()
    up.state.xMentions = Array.from({ length: 150 }, (_, i) => ({
      id: `pg${i}`,
      text: `paged ${i}`,
      author_id: `9${i}`,
      conversation_id: `cv${i}`,
      created_at: new Date(Date.now() - i * 1000).toISOString(),
    }))
    up.fail['api.x.com/2/users/42/mentions'] = {
      status: 503,
      body: { title: 'Service Unavailable' },
      after: 1,
      times: 1,
    }
    const paged = async () =>
      (await c.ok('inbox.threads', { limit: 500 })).threads.filter((t: any) =>
        t.snippet.startsWith('paged '),
      ).length
    // X sent (and charged for) the first page: its 100 replies are in the Inbox.
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 100, failed: ['X'] })
    expect(await paged()).toBe(100)
    await until(async () => up.find((x) => x.path === '/live' && x.headers.topic === 'inbox')[0])
    expect((await c.ok('inbox.sync')).failed).toEqual([])
    expect(await paged()).toBe(150)
  })

  test('when the X credits run out, background checks leave X alone for a while', async () => {
    up.clear()
    up.fail['api.x.com/2/users/42/mentions'] = {
      status: 402,
      body: { title: 'CreditsDepleted', detail: 'Your account has no credits' },
      times: 1,
    }
    await c.ok('inbox.sync')
    // Check for replies says X was not checked, rather than "No new replies".
    expect((await c.ok('inbox.sync')).failed).toEqual(['X'])
    await c.ok('analytics.report', { days: 7 })
    expect(up.find((x) => x.path.startsWith('/2/users/42/mentions'))).toHaveLength(1)
    expect(up.find((x) => x.path === '/2/tweets' && x.method === 'GET')).toHaveLength(0)
    // Other channels carry on.
    expect(up.find((x) => x.path.endsWith('listNotifications')).length).toBeGreaterThanOrEqual(2)
    // X's checks off, so the tests below are not told X was left out.
    await c.ok('channels.setInboxEvery', { id: 'x', minutes: 0 })
  })

  test('a Draft session cannot make the server check for replies (X charges for each check)', async () => {
    const drafter = await signIn(s, 'draft', 'Helper')
    up.clear()
    expect(await drafter.err('inbox.sync')).toStartWith('403')
    expect(up.find((x) => x.host.includes('x.com'))).toHaveLength(0)
    await (await signIn(s, 'write', 'Writer')).ok('inbox.sync')
  })
})

describe('an expired login', () => {
  test('asks you to reconnect the channel once, and background checks leave it alone', async () => {
    up.clear()
    const expired = {
      status: 400,
      body: {
        error: { message: 'Error validating access token', type: 'OAuthException', code: 190 },
      },
      times: 1,
    }
    up.fail['graph.facebook.com/v25.0/555/feed'] = { ...expired, method: 'GET' }
    await c.ok('inbox.sync')
    const fb = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'facebook')
    expect(fb).toMatchObject({
      status: 'expired',
      lastError: 'The Facebook token expired. Reconnect Facebook.',
    })
    // One notification (the browser subscribed in the web push test), sent once.
    await until(
      async () =>
        up.find((x) => x.host.includes('push.example') && x.path === '/live').length === 1,
    )
    up.clear()
    await c.ok('inbox.sync')
    await c.ok('analytics.report', { days: 7 })
    // A reply waits for the reconnect too, and says so.
    const all = [
      ...(await c.ok('inbox.threads', {})).threads,
      ...(await c.ok('inbox.threads', { filter: 'done' })).threads,
    ]
    const fbKey = all.find((t: any) => t.channelId === 'facebook').key
    expect(await c.err('inbox.reply', { key: fbKey, text: 'hi' })).toBe(
      '400 Reconnect Facebook in Settings › Channels.',
    )
    // Signed out on purpose, it says what to finish instead.
    await c.ok('channels.disconnect', { id: 'facebook' })
    expect(await c.err('inbox.reply', { key: fbKey, text: 'hi' })).toBe(
      '400 Facebook is not set up yet. Finish it in Settings › Channels.',
    )
    expect(up.find((x) => x.host.includes('facebook'))).toHaveLength(0)
    expect(up.find((x) => x.host.includes('push.example'))).toHaveLength(0)
    // Other channels carry on.
    expect(up.find((x) => x.path.endsWith('listNotifications')).length).toBeGreaterThanOrEqual(1)
  })
})

describe('Facebook asking to slow down', () => {
  test('Facebook is left alone for a while; a deleted post only skips itself, a passing failure is asked again', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    const c2 = await signIn(s2)
    await connectAll(c2)
    const ids: string[] = []
    for (const text of ['One', 'Two']) {
      const p = await c2.ok('posts.save', { channels: ['facebook'], text, action: 'now' })
      const done = await waitForPost(c2, p.id, 'published')
      ids.push(done.targets[0].remoteId)
    }
    const metricCalls = () =>
      up2.find((x) => x.host.includes('facebook') && ids.some((id) => x.path.endsWith(`/${id}`)))
    // One post was deleted on Facebook: the other still gets its numbers.
    up2.fail[`graph.facebook.com/v25.0/${ids[0]}`] = {
      status: 400,
      body: {
        error: {
          message:
            '(#10) Object does not exist, cannot be loaded due to missing permission or reviewable feature',
          type: 'OAuthException',
          code: 10,
        },
      },
      method: 'GET',
    }
    up2.clear()
    await c2.ok('analytics.report', { days: 7 })
    expect(metricCalls()).toHaveLength(2)
    // Looking again soon asks nothing, not even about the deleted post.
    up2.clear()
    await c2.ok('analytics.report', { days: 7 })
    expect(metricCalls()).toHaveLength(0)
    // Facebook failing for a moment marks no post as read: the next look asks again.
    const now = await c2.ok('posts.save', { channels: ['facebook'], text: 'Now', action: 'now' })
    ids.push((await waitForPost(c2, now.id, 'published')).targets[0].remoteId)
    up2.fail[`graph.facebook.com/v25.0/${ids[2]}`] = {
      status: 500,
      body: {
        error: { message: 'An unexpected error has occurred.', code: 2, is_transient: true },
      },
      method: 'GET',
      times: 1,
    }
    await c2.ok('analytics.report', { days: 7 })
    up2.clear()
    await c2.ok('analytics.report', { days: 7 })
    expect(metricCalls().map((x) => x.path.split('/').at(-1))).toEqual([ids[2]])
    // A rate limit stops the sync at once, and the next syncs skip Facebook.
    const three = await c2.ok('posts.save', {
      channels: ['facebook'],
      text: 'Three',
      action: 'now',
    })
    ids.push((await waitForPost(c2, three.id, 'published')).targets[0].remoteId)
    up2.fail[`graph.facebook.com/v25.0/${ids[3]}`] = {
      status: 400,
      body: {
        error: { message: 'Application request limit reached', type: 'OAuthException', code: 4 },
      },
      method: 'GET',
    }
    up2.clear()
    await c2.ok('analytics.report', { days: 7 })
    expect(metricCalls()).toHaveLength(1)
    up2.clear()
    await c2.ok('analytics.report', { days: 7 })
    await c2.ok('inbox.sync')
    expect(up2.find((x) => x.host.includes('facebook'))).toHaveLength(0)
    expect((await c2.ok<any[]>('channels.list')).find((x) => x.id === 'facebook').status).not.toBe(
      'expired',
    )
    await s2.stop()
    void up2.stop()
  })
})

describe('saving X credits', () => {
  test('picking a new check interval for X takes effect at once, and the first check reads only the last day', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url, env: { WINGPOST_FIRST_RUN_MS: '600000' } })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      // A busy account: a mention every 4 minutes over the last 5 days. Every read costs money.
      up2.state.xMentions = Array.from({ length: 1800 }, (_, i) => ({
        id: String(20_000 - i),
        text: `@me_x mention ${i}`,
        author_id: '7',
        conversation_id: '123',
        created_at: new Date(Date.now() - i * 4 * 60_000).toISOString(),
      }))
      up2.clear()
      await c2.ok('inbox.sync')
      const asked = up2.find((x) => x.path.endsWith('/mentions'))
      expect(+new Date(asked[0].query.start_time)).toBeGreaterThan(Date.now() - 86400_000 - 60_000)
      expect(asked.length).toBeLessThanOrEqual(4)
      // Quiet checks space X's out; picking "Every 5 minutes" then starts that pace now.
      up2.state.xMentions = []
      for (let i = 0; i < 3; i++) await c2.ok('inbox.sync')
      await c2.ok('channels.setInboxEvery', { id: 'x', minutes: 5 })
      const ch = (await c2.ok<any[]>('channels.list')).find((x) => x.id === 'x')
      expect(+ch.inbox.nextAt - Date.now()).toBeLessThanOrEqual(5 * 60_000)
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('X is checked for replies less often while none come in, and as set again after a reply or a post', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      // Minutes until the next background check.
      const gap = async (id: string) => {
        const ch = (await c2.ok<any[]>('channels.list')).find((x) => x.id === id)
        return Math.round((ch.inbox.nextAt.getTime() - Date.now()) / 60_000)
      }
      const gaps = []
      for (let i = 0; i < 4; i++) {
        await c2.ok('inbox.sync')
        gaps.push(await gap('x'))
      }
      expect(gaps).toEqual([60, 120, 240, 240])
      expect(await gap('bluesky')).toBe(5) // free checks keep their setting
      up2.state.xMentions = [
        {
          id: '901',
          text: '@me hi',
          author_id: '7',
          conversation_id: '123',
          created_at: new Date().toISOString(),
        },
      ]
      await c2.ok('inbox.sync')
      expect(await gap('x')).toBe(30)
      await c2.ok('inbox.sync') // the same reply again is nothing new
      expect(await gap('x')).toBe(60)
      const p = await c2.ok('posts.save', { channels: ['x'], text: 'Hello', action: 'now' })
      await waitForPost(c2, p.id, 'published')
      expect(await gap('x')).toBe(30)
      // Out of credits: the next check waits until X has rested 6 hours.
      up2.fail['api.x.com/2/users/42/mentions'] = { status: 402, body: {}, times: 1 }
      await c2.ok('inbox.sync')
      expect(await gap('x')).toBe(360)
      // A reply sent meanwhile is told "too many requests": that shorter wait does not end it.
      up2.fail['api.x.com/2/tweets'] = { status: 429, body: {}, times: 1 }
      const { threads } = await c2.ok('inbox.threads')
      const t = threads.find((x: any) => x.channelId === 'x')
      await c2.err('inbox.reply', { key: t.key, text: 'Hi back' })
      expect(await gap('x')).toBe(360)
      // With the Inbox switched off, there is no reply check to show: none is made.
      await c2.ok('channels.setFeature', { id: 'facebook', feature: 'inbox', on: false })
      const fb = (await c2.ok<any[]>('channels.list')).find((x) => x.id === 'facebook')
      expect(fb.inbox).toBe(null)
    } finally {
      await s2.stop(true)
      void up2.stop()
    }
  })

  test('an X channel moved to another account is checked as often as set, not as rarely as the old one was', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      const gap = async () => {
        const ch = (await c2.ok<any[]>('channels.list')).find((x) => x.id === 'x')
        return Math.round((ch.inbox.nextAt.getTime() - Date.now()) / 60_000)
      }
      for (let i = 0; i < 3; i++) await c2.ok('inbox.sync')
      expect(await gap()).toBe(240)
      // Disconnected, then signed in to X as @second_x: a new account, with no quiet run behind it.
      await c2.ok('channels.disconnect', { id: 'x' })
      await signInOn(c2, 'x', 'x', 'code-2')
      const now = (await c2.ok<any[]>('channels.list')).find((x) => x.id === 'x')
      expect(now.account.handle).toBe('@second_x')
      await c2.ok('inbox.sync')
      expect(await gap()).toBe(60)
    } finally {
      await s2.stop(true)
      void up2.stop()
    }
  })

  test('after the server clock ran ahead and was put right, replies are checked and none are missed', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      await c2.ok('inbox.sync')
      await s2.stop()
      // The last check was stored two days ahead.
      const db = serverDb(s2)
      const ahead = JSON.stringify(Date.now() + 2 * 86400_000)
      for (const k of ['inbox:last:x', 'inbox:since:x'])
        db.query('UPDATE settings SET value = ? WHERE key = ?').run(ahead, k)
      db.close()
      const s3 = await startServer({ upstream: up2.url, dataDir: s2.dataDir })
      try {
        const c3 = await signIn(s3)
        const ch = (await c3.ok<any[]>('channels.list')).find((x) => x.id === 'x')
        expect(ch.inbox.nextAt.getTime()).toBeLessThan(Date.now() + 3600_000)
        // A reply from an hour ago arrives with the next check.
        up2.state.xMentions = [
          {
            id: '902',
            text: '@me_x seen this?',
            author_id: '7',
            conversation_id: '123',
            created_at: new Date(Date.now() - 3600_000).toISOString(),
          },
        ]
        expect(await c3.ok('inbox.sync')).toEqual({ added: 1, failed: [], off: [] })
      } finally {
        await s3.stop(true)
      }
    } finally {
      void up2.stop()
    }
  })

  test('numbers are fetched only when someone looks, never in the background', async () => {
    const up2 = startUpstream()
    // Background checks start 4 s after the server instead of a minute.
    const s2 = await startServer({ upstream: up2.url, env: { WINGPOST_FIRST_RUN_MS: '4000' } })
    try {
      const c2 = await signIn(s2, 'full', 'Laptop')
      await connectAll(c2)
      const p = await c2.ok('posts.save', { channels: ['x'], text: 'Fresh', action: 'now' })
      await waitForPost(c2, p.id, 'published')
      // The background checks have run once the inbox one asks X for mentions.
      await until(async () => up2.find((x) => x.path.endsWith('/mentions')).length > 0)
      await Bun.sleep(500)
      expect(xReads(up2)).toEqual([0, 0])
      await c2.ok('analytics.report', { days: 7 })
      expect(xReads(up2)).toEqual([1, 0])
    } finally {
      await s2.stop(true)
      void up2.stop()
    }
  })
})

/** How often X was asked for post numbers: from the account's own timeline, and by id (five times the price). */
const xReads = (up: ReturnType<typeof startUpstream>) => [
  up.find((x) => /\/users\/\d+\/tweets$/.test(x.path)).length,
  up.find((x) => x.method === 'GET' && x.path === '/2/tweets').length,
]
/** The posts X was asked for by those timeline reads. */
const xAsked = (up: ReturnType<typeof startUpstream>) =>
  up
    .find((x) => x.path === '/2/users/42/tweets')
    .flatMap((x) =>
      up.state.xPosts
        .map((t) => t.id)
        .filter(
          (id) => BigInt(id) > BigInt(x.query.since_id) && BigInt(id) < BigInt(x.query.until_id),
        ),
    )

describe('saving X credits on older posts', () => {
  test('a failed X read keeps the numbers X already gave, and the next look asks only for the rest', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      const p = await c2.ok('posts.save', { channels: ['x'], text: 'First', action: 'now' })
      await waitForPost(c2, p.id, 'published')
      // 120 more posts on X this week; one is a photo with no text.
      const db = serverDb(s2)
      const now = Date.now()
      for (let i = 0; i < 120; i++) {
        const id = String(1900000000000000000n + BigInt(i))
        up2.state.xPosts.unshift({ id, by: '42' })
        db.run(
          "INSERT INTO posts (id, status, text, created_at, updated_at) VALUES (?, 'published', ?, ?, ?)",
          [`many${i}`, i ? `Post ${i}` : '', now, now],
        )
        db.run(
          "INSERT INTO post_targets (post_id, channel_id, status, remote_id, published_at) VALUES (?, 'x', 'published', ?, ?)",
          [`many${i}`, id, now],
        )
      }
      // X answers the first 100 and fails on the rest.
      up2.fail['api.x.com/2/users/42/tweets'] = {
        status: 503,
        body: { detail: 'down' },
        after: 1,
      }
      const asked = () => xAsked(up2)
      expect((await c2.ok('analytics.report', { days: 7 })).failed).toHaveLength(1)
      expect(asked()).toHaveLength(121)
      const kept = () =>
        db
          .query<{ n: number }, []>("SELECT count(*) AS n FROM metrics WHERE channel_id = 'x'")
          .get()!.n
      expect(kept()).toBe(100)
      up2.clear()
      expect((await c2.ok('analytics.report', { days: 7 })).failed).toEqual([])
      expect(asked()).toHaveLength(21)
      expect(kept()).toBe(121)
      // The page shows the best five; a download has them all.
      const { top, each } = await c2.ok('analytics.report', { days: 7, all: true })
      expect([top.length, each.length]).toEqual([5, 121])
      // A post with no text says so in Top posts.
      db.run("UPDATE metrics SET likes = 1000 WHERE post_id = 'many0'")
      expect((await c2.ok('analytics.report', { days: 7 })).top[0]).toMatchObject({
        postId: 'many0',
        text: '(no text)',
      })
      db.close()
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('numbers X gave from the timeline are kept when asking for the rest fails', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      const ids: string[] = []
      for (const text of ['Listed', 'Left out']) {
        const p = await c2.ok('posts.save', { channels: ['x'], text, action: 'now' })
        ids.push((await waitForPost(c2, p.id, 'published')).targets[0].remoteId)
      }
      // The timeline leaves one out, and X is out of credits by the time it is asked for by id.
      up2.state.xPosts = up2.state.xPosts.filter((t) => t.id === ids[0])
      up2.fail['api.x.com/2/tweets'] = { status: 402, body: {}, method: 'GET' }
      const r = await c2.ok('analytics.report', { days: 7 })
      expect(r.failed).toHaveLength(1)
      expect(r.byChannel.find((x: any) => x.id === 'x').impressions).toBe(500)
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('X post numbers come from the own timeline of each account, at a fifth of the price for the owner of the X app', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      const second = await c2.ok('channels.add', { platform: 'x', app: 'x' })
      await signInOn(c2, second.id, 'x', 'code-2')
      const p = await c2.ok('posts.save', { channels: ['x', second.id], text: 'Hi', action: 'now' })
      const { targets } = await waitForPost(c2, p.id, 'published')
      const mine = targets.find((t: any) => t.channelId === 'x').remoteId
      up2.clear()
      const r = await c2.ok('analytics.report', { days: 7 })
      expect(r.byChannel.map((x: any) => x.impressions).filter(Boolean)).toEqual([500, 500])
      expect(xReads(up2)).toEqual([2, 0])
      expect(xAsked(up2)).toEqual([mine])
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('X is asked for by id when a post is missing from the timeline or the timeline is refused', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      for (const refused of [false, true]) {
        const p = await c2.ok('posts.save', { channels: ['x'], text: 'Hi', action: 'now' })
        await waitForPost(c2, p.id, 'published')
        up2.state.xPosts.length = 0
        if (refused)
          up2.fail['api.x.com/2/users/42/tweets'] = { status: 403, body: { detail: 'No' } }
        up2.clear()
        const r = await c2.ok('analytics.report', { days: 7 })
        expect([refused, r.failed, r.top.every((t: any) => t.impressions === 500)]).toEqual([
          refused,
          [],
          true,
        ])
        expect(xReads(up2)).toEqual([1, 1])
      }
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('with hundreds of posts made on X itself between yours, X is not paid to read them all', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      const ids: string[] = []
      for (const text of ['First', 'Last']) {
        const p = await c2.ok('posts.save', { channels: ['x'], text, action: 'now' })
        ids.push((await waitForPost(c2, p.id, 'published')).targets[0].remoteId)
      }
      // 600 posts typed on X, then the last one.
      const id = (n: number) => ({ id: String(1900000000000000000n + BigInt(n)), by: '42' })
      up2.state.xPosts = [id(600), ...up2.state.xPosts.slice(1)]
      up2.state.xPosts.splice(1, 0, ...Array.from({ length: 600 }, (_, i) => id(599 - i)))
      const db = serverDb(s2)
      db.run('UPDATE post_targets SET remote_id = ? WHERE remote_id = ?', [id(600).id, ids[1]])
      db.close()
      up2.clear()
      const r = await c2.ok('analytics.report', { days: 7 })
      expect(r.kpis.current.impressions).toBe(1000)
      expect(xReads(up2)).toEqual([1, 1])
      expect(up2.find((x) => x.method === 'GET' && x.path === '/2/tweets')[0].query.ids).toBe(
        ids[0],
      )
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('X is asked for the name of someone who replies once, not at every reply', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      up2.state.xPeople['8'] = { name: 'Yara', username: 'yara' }
      const reply = (id: string, author_id: string) => ({
        id,
        text: 'Hello',
        author_id,
        conversation_id: id,
        created_at: new Date().toISOString(),
      })
      const names = () => up2.find((x) => x.path === '/2/users').map((x) => x.query.ids)
      up2.state.xMentions = [reply('901', '7')]
      await c2.ok('inbox.sync')
      expect(names()).toEqual(['7'])
      up2.state.xMentions = [reply('903', '8'), reply('902', '7')]
      await c2.ok('inbox.sync')
      expect(names()).toEqual(['7', '8'])
      up2.state.xMentions = [reply('905', '8'), reply('904', '7')]
      await c2.ok('inbox.sync')
      expect(names()).toEqual(['7', '8'])
      const { threads } = await c2.ok('inbox.threads', { limit: 20 })
      expect(threads.map((t: any) => t.author).toSorted()).toEqual([
        'Xavier',
        'Xavier',
        'Xavier',
        'Yara',
        'Yara',
      ])
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('numbers on posts older than two days are asked for at most once a day, and last week is there to compare', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    const c2 = await signIn(s2, 'full', 'Laptop')
    await connectAll(c2)
    const ids: string[] = []
    for (const text of ['Old one', 'New one']) {
      const p = await c2.ok('posts.save', { channels: ['x'], text, action: 'now' })
      ids.push((await waitForPost(c2, p.id, 'published')).targets[0].remoteId)
    }
    await c2.ok('analytics.report', { days: 7 })
    await s2.stop()
    // Three days on for the old post, and both were last looked at an hour ago.
    const db = serverDb(s2)
    const hour = 3600_000
    db.run('UPDATE metrics SET fetched_at = ?', [Date.now() - hour])
    db.run('UPDATE post_targets SET published_at = ? WHERE remote_id = ?', [
      Date.now() - 3 * 24 * hour,
      ids[0],
    ])
    db.close()
    const s3 = await startServer({ upstream: up2.url, dataDir: s2.dataDir })
    const c3 = await signIn(s3, 'full', 'Again')
    up2.clear()
    await c3.ok('analytics.report', { days: 7 })
    expect(xAsked(up2)).toEqual([ids[1]])
    await s3.stop()
    // Ten days on, the old post counts toward the week before, which the page compares with.
    const db2 = serverDb(s2)
    db2.run('UPDATE post_targets SET published_at = ? WHERE remote_id = ?', [
      Date.now() - 10 * 24 * hour,
      ids[0],
    ])
    db2.close()
    const s4 = await startServer({ upstream: up2.url, dataDir: s2.dataDir })
    const c4 = await signIn(s4, 'full', 'Once more')
    const { current, previous } = (await c4.ok('analytics.report', { days: 7 })).kpis
    expect([current.posts, previous.posts]).toEqual([1, 1])
    expect(previous.impressions).toBeGreaterThan(0)
    await c4.ok('settings.saveGeneral', { timezone: 'UTC' })
    await s4.stop()
    // Seven days ago, but before the first day the chart shows: the week totals leave it out
    // too, so they always add up to the chart.
    const firstDay = new Date().setUTCHours(0, 0, 0, 0) - 6 * 24 * hour
    const db3 = serverDb(s2)
    db3.run('UPDATE post_targets SET published_at = ? WHERE remote_id = ?', [
      (Date.now() - 7 * 24 * hour + firstDay) / 2,
      ids[0],
    ])
    db3.close()
    const s5 = await startServer({ upstream: up2.url, dataDir: s2.dataDir })
    const r = await (await signIn(s5, 'full', 'Last time')).ok('analytics.report', { days: 7 })
    expect([r.kpis.current.posts, r.kpis.previous.posts]).toEqual([1, 1])
    expect(r.days.reduce((n: number, d: any) => n + d.impressions, 0)).toBe(
      r.kpis.current.impressions,
    )
    await s5.stop()
    void up2.stop()
  })

  test('numbers on a post over a month old are asked for one last time, then kept', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      const ids: string[] = []
      for (const text of ['Looked at when settled', 'Looked at when young']) {
        const p = await c2.ok('posts.save', { channels: ['x'], text, action: 'now' })
        ids.push((await waitForPost(c2, p.id, 'published')).targets[0].remoteId)
      }
      await c2.ok('analytics.report', { days: 90 })
      // Both 40 days old: the first was last looked at two days ago (38 days old), the second
      // two weeks ago (26 days old, when its numbers still moved).
      const day = 86400_000
      const db = serverDb(s2)
      db.run('UPDATE post_targets SET published_at = ?', [Date.now() - 40 * day])
      const fetched = (at: number, id: string) =>
        db.run(
          'UPDATE metrics SET fetched_at = ? WHERE post_id = (SELECT post_id FROM post_targets WHERE remote_id = ?)',
          [at, id],
        )
      fetched(Date.now() - 2 * day, ids[0])
      fetched(Date.now() - 14 * day, ids[1])
      const asked = () => xAsked(up2)
      up2.clear()
      await c2.ok('analytics.report', { days: 90 })
      expect(asked()).toEqual([ids[1]])
      // Days later, neither is asked for again: X charges for every read.
      db.run('UPDATE metrics SET fetched_at = ?', [Date.now() - 3 * day])
      db.close()
      up2.clear()
      expect((await c2.ok('analytics.report', { days: 90 })).kpis.current.posts).toBe(2)
      expect(asked()).toEqual([])
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('numbers of older posts go on growing where reading them is free, looked at once a week', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectAll(c2)
      for (const text of ['Old one', 'Older one', 'New one']) {
        const p = await c2.ok('posts.save', { channels: ['facebook'], text, action: 'now' })
        await waitForPost(c2, p.id, 'published')
      }
      await c2.ok('analytics.report', { days: 90 })
      const day = 86400_000
      const db = serverDb(s2)
      const ago = (days: number, text: string) =>
        db.run(
          'UPDATE post_targets SET published_at = ? WHERE post_id = (SELECT id FROM posts WHERE text = ?)',
          [Date.now() - days * day, text],
        )
      ago(50, 'Old one')
      ago(60, 'Older one')
      const asked = async (lookedAt: number) => {
        db.run('UPDATE metrics SET fetched_at = ?', [Date.now() - lookedAt * day])
        up2.clear()
        await c2.ok('analytics.report', { days: 90 })
        return up2.find((x) => x.path.endsWith('/insights')).length
      }
      const before = await asked(2)
      expect(await asked(8)).toBe(before * 3)
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('the week before is compared with its own numbers, even when Analytics was never opened then', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    const c2 = await signIn(s2)
    await connectAll(c2)
    const p = await c2.ok('posts.save', { channels: ['x'], text: 'Last week', action: 'now' })
    await waitForPost(c2, p.id, 'published')
    await s2.stop()
    const db = serverDb(s2)
    db.run('UPDATE post_targets SET published_at = ?', [Date.now() - 10 * 24 * 3600_000])
    db.close()
    const s3 = await startServer({ upstream: up2.url, dataDir: s2.dataDir })
    const { previous } = (await (await signIn(s3)).ok('analytics.report', { days: 7 })).kpis
    expect(previous.posts).toBe(1)
    expect(previous.impressions).toBeGreaterThan(0)
    await s3.stop()
    void up2.stop()
  })
})

describe('Instagram', () => {
  test('comments and their replies arrive with their post, an answer goes under the comment, and analytics shows views', async () => {
    await connectInstagram(c)
    const img = await uploadPng(c)
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    let id: string
    try {
      const p = await c.ok('posts.save', {
        channels: ['instagram'],
        text: 'Hi Instagram',
        media: [{ id: img.id }],
        action: 'now',
      })
      id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    } finally {
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
    const at = new Date().toISOString()
    up.state.igComments[id] = [
      {
        id: 'c1',
        text: 'Lovely shot',
        username: 'bea',
        timestamp: at,
        replies: {
          data: [
            { id: 'c2', text: 'Thanks Bea', username: 'me.insta', timestamp: at },
            { id: 'c3', text: 'Where is this?', username: 'bea', timestamp: at },
          ],
        },
      },
    ]
    // A post nobody commented on is not asked for its comments.
    up.state.igPosts.push({ id: 'ig-quiet', container: '' })
    up.clear()
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 2, failed: [] })
    expect(up.find((x) => x.path.endsWith('/comments')).map((x) => x.path)).toEqual([
      `/v26.0/${id}/comments`,
    ])
    const t = (await c.ok('inbox.threads', { channels: ['instagram'] })).threads[0]
    expect(t).toMatchObject({ author: 'bea', handle: '@bea', postText: 'Hi Instagram' })
    up.clear()
    await c.ok('inbox.reply', { key: t.key, text: 'In Da Lat!' })
    // Instagram threads one level deep: the answer goes under the first comment.
    const sent = up.find((x) => x.path.endsWith('/replies') && x.method === 'POST')
    expect(sent.map((x) => [x.path, x.body.message])).toEqual([['/v26.0/c1/replies', 'In Da Lat!']])
    // Ann answers under Bea's comment: the answer to Ann goes there too, and names her, or
    // Instagram would tell Bea instead.
    up.state.igComments[id][0].replies.data.push({
      id: 'c4',
      text: 'Is it far?',
      username: 'ann',
      timestamp: new Date().toISOString(),
    })
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 1, failed: [] })
    const ann = (await c.ok('inbox.threads', { channels: ['instagram'] })).threads.find(
      (x: any) => x.author === 'ann',
    )
    up.clear()
    await c.ok('inbox.reply', { key: ann.key, text: 'Two hours' })
    expect(
      up
        .find((x) => x.path.endsWith('/replies') && x.method === 'POST')
        .map((x) => [x.path, x.body.message]),
    ).toEqual([['/v26.0/c1/replies', '@ann Two hours']])

    const r = await c.ok('analytics.report', { days: 7, channels: ['instagram'] })
    expect(r.byChannel.find((x: any) => x.id === 'instagram')).toMatchObject({
      impressions: 300,
      engagements: 17,
    })
  })

  test('through Facebook too: comments arrive, an answer goes under the comment, and analytics shows views', async () => {
    await connectInstagramFb(c)
    const img = await uploadPng(c)
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    let id: string
    try {
      const p = await c.ok('posts.save', {
        channels: ['instagram-fb'],
        text: 'Hi from the Page',
        firstComment: 'Link in bio',
        media: [{ id: img.id }],
        action: 'now',
      })
      id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    } finally {
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
    up.state.igComments[id] = [
      { id: 'c9', text: 'Nice', username: 'cam', timestamp: new Date().toISOString() },
    ]
    expect(await c.ok('inbox.sync')).toMatchObject({ failed: [] })
    const t = (await c.ok('inbox.threads', { channels: ['instagram-fb'] })).threads[0]
    expect(t).toMatchObject({ author: 'cam', postText: 'Hi from the Page' })
    // Their own comment is answered: no name to put first.
    expect((await c.ok('inbox.thread', { key: t.key })).mention).toBeNull()
    up.clear()
    await c.ok('inbox.reply', { key: t.key, text: 'Thank you' })
    const sent = up.find((x) => x.path.endsWith('/replies') && x.method === 'POST')
    expect(sent.map((x) => [x.host, x.path, x.headers.authorization])).toEqual([
      ['graph.facebook.com', '/v25.0/c9/replies', 'Bearer page-token'],
    ])
    const r = await c.ok('analytics.report', { days: 7, channels: ['instagram-fb'] })
    expect(r.byChannel.find((x: any) => x.id === 'instagram-fb')).toMatchObject({
      impressions: 500,
      engagements: 24, // your own first comment left out
    })
  })

  test('new comments on a busy Instagram post all arrive', async () => {
    const id = up.state.igPosts[0].id
    const now = new Date().toISOString()
    // 60 new comments: more than one page of 50.
    up.state.igComments[id] = [
      ...Array.from({ length: 60 }, (_, i) => ({
        id: `busy${i}`,
        text: `Wow ${i}`,
        username: `fan${i}`,
        timestamp: now,
      })),
      ...up.state.igComments[id],
    ]
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 60, failed: [] })
  })

  test('an answer under an older comment on a busy Instagram post arrives, and a quiet post is read one page at a time', async () => {
    const id = up.state.igPosts[0].id
    // Days later: every comment is old, and the oldest is on the second page.
    const days = new Date(Date.now() - 2 * 86400_000).toISOString()
    for (const x of up.state.igComments[id]) x.timestamp = days
    await c.ok('inbox.sync')
    const old = up.state.igComments[id].at(-1)
    old.replies ??= { data: [] }
    old.replies.data.push({
      id: 'late1',
      text: 'Any news?',
      username: 'bea',
      timestamp: new Date().toISOString(),
    })
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 1, failed: [] })
    // Nothing new: only the first page is read.
    up.clear()
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 0, failed: [] })
    expect(up.find((x) => x.path === `/v26.0/${id}/comments`)).toHaveLength(1)
  })
})

describe('Threads', () => {
  test('views read before Meta asked to slow down are kept, and the rest are read next time', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url, env: { WINGPOST_FIRST_RUN_MS: '600000' } })
    try {
      const c2 = await signIn(s2)
      await connectThreads(c2)
      const db = serverDb(s2)
      const now = Date.now()
      for (let i = 0; i < 30; i++) {
        db.run(
          "INSERT INTO posts (id, status, text, created_at, updated_at) VALUES (?, 'published', ?, ?, ?)",
          [`tp${i}`, `Post ${i}`, now, now],
        )
        db.run(
          "INSERT INTO post_targets (post_id, channel_id, status, remote_id, published_at) VALUES (?, 'threads', 'published', ?, ?)",
          [`tp${i}`, `tm${i}x`, now],
        )
      }
      // Meta says "too many calls" partway through.
      up2.fail['graph.threads.net/v1.0/tm25x/insights'] = {
        status: 400,
        body: { error: { message: 'Application request limit reached', code: 4 } },
        times: 1,
        method: 'GET',
      }
      const r = await c2.ok('analytics.report', { days: 7, channels: ['threads'] })
      expect(r.failed.length).toBe(1)
      const kept = () =>
        db
          .query<{ n: number }, []>(
            "SELECT count(*) AS n FROM metrics WHERE channel_id = 'threads'",
          )
          .get()!.n
      expect(kept()).toBeGreaterThanOrEqual(10)
      expect(kept()).toBeLessThan(30)
      db.close()
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('replies arrive with their post and can be answered; analytics shows views', async () => {
    await connectThreads(c)
    const p = await c.ok('posts.save', { channels: ['threads'], text: 'Hi Threads', action: 'now' })
    const id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    const at = new Date().toISOString()
    up.state.thReplies[id] = [
      { id: 'r1', text: 'Love it', username: 'ann', timestamp: at },
      { id: 'r2', text: 'Our own answer', username: 'me.threads', timestamp: at },
    ]
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 1, failed: [] })
    const t = (await c.ok('inbox.threads', { channels: ['threads'] })).threads[0]
    expect(t).toMatchObject({
      author: 'ann',
      handle: '@ann',
      snippet: 'Love it',
      postText: 'Hi Threads',
    })
    up.clear()
    await c.ok('inbox.reply', { key: t.key, text: 'Thanks!' })
    expect(up.find((x) => x.path === '/v1.0/77/threads')[0].body).toMatchObject({
      media_type: 'TEXT',
      text: 'Thanks!',
      reply_to_id: 'r1',
    })
    expect(up.find((x) => x.path === '/v1.0/77/threads_publish')).toHaveLength(1)

    // A passing failure is not shown as 0 views: the report says so, and the next look asks again.
    up.fail[`graph.threads.net/v1.0/${id}/insights`] = {
      status: 500,
      body: { error: { message: 'Please retry' } },
      times: 1,
      method: 'GET',
    }
    const down = await c.ok('analytics.report', { days: 7, channels: ['threads'] })
    expect(down.failed.map((x: any) => x.name)).toEqual(['Threads'])
    const r = await c.ok('analytics.report', { days: 7, channels: ['threads'] })
    expect(r.byChannel.find((x: any) => x.id === 'threads')).toMatchObject({
      impressions: 120,
      engagements: 10,
    })
  })

  test('an account you renamed is known by its new name, so your own answers are not news', async () => {
    const p = await c.ok('posts.save', { channels: ['threads'], text: 'Renamed', action: 'now' })
    const id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    const channel = async () => (await c.ok('state')).channels.find((x: any) => x.id === 'threads')
    /** The daily look, now, until it is done. */
    const day = async () => {
      const db = serverDb(s)
      try {
        db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'channels.renew' AND status = 'pending'")
        const next = db.query<{ run_at: number }, []>(
          "SELECT run_at FROM jobs WHERE kind = 'channels.renew' AND status = 'pending'",
        )
        await until(async () => (next.get()?.run_at ?? 0) > 0)
      } finally {
        db.close()
      }
    }
    try {
      up.state.thName = 'new.name'
      // A failing Inbox stays known, so its warning is not sent again every day.
      up.fail[`v1.0/${id}/conversation`] = { status: 500, body: {}, times: 9 }
      expect((await c.ok('inbox.sync')).failed).toHaveLength(1)
      // A day Threads does not answer changes nothing.
      up.fail['graph.threads.net/v1.0/me'] = { status: 500, body: {}, times: 1 }
      // Bluesky signs in, but its profiles are down: the handle is no name.
      up.fail['app.bsky.actor.getProfile'] = { status: 500, body: {}, times: 9 }
      await day()
      delete up.fail['app.bsky.actor.getProfile']
      expect((await c.ok('state')).channels.find((x: any) => x.id === 'bluesky').account.name).toBe(
        'Me on Bluesky',
      )
      expect(await channel()).toMatchObject({
        status: 'ok',
        account: { handle: '@me.threads' },
        lastError: null,
      })
      await day()
      expect((await channel()).account.handle).toBe('@new.name')
      expect((await channel()).inboxError).toBeTruthy()
      delete up.fail[`v1.0/${id}/conversation`]
      up.state.thReplies[id] = [
        {
          id: 'own1',
          text: 'Our own answer, by our new name',
          username: 'me.threads',
          timestamp: new Date().toISOString(),
        },
      ]
      expect(await c.ok('inbox.sync')).toMatchObject({ added: 0, failed: [] })
    } finally {
      up.state.thName = 'me.threads'
      await c.ok('channels.test', { id: 'threads' })
    }
  })

  test('a reply from a private Threads profile arrives with the others', async () => {
    const p = await c.ok('posts.save', { channels: ['threads'], text: 'Quiet one', action: 'now' })
    const id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    const at = new Date().toISOString()
    // Threads names only public profiles.
    up.state.thReplies[id] = [
      { id: 'pub1', text: 'Nice', username: 'cam', timestamp: at },
      { id: 'priv1', text: 'From a private profile', timestamp: at },
    ]
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 2, failed: [] })
    const t = (await c.ok('inbox.threads', { channels: ['threads'] })).threads.find(
      (x: any) => x.snippet === 'From a private profile',
    )
    expect(t).toMatchObject({ author: 'A private profile' })
    up.clear()
    await c.ok('inbox.reply', { key: t.key, text: 'Thank you' })
    expect(up.find((x) => x.path === '/v1.0/77/threads')[0].body).toMatchObject({
      reply_to_id: 'priv1',
    })
  })

  test('new replies on a busy Threads post all arrive', async () => {
    const p = await c.ok('posts.save', { channels: ['threads'], text: 'Busy one', action: 'now' })
    const id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    const old = new Date(Date.now() - 3 * 86400_000).toISOString()
    up.state.thReplies[id] = Array.from({ length: 30 }, (_, i) => ({
      id: `old${i}`,
      text: `Old ${i}`,
      username: `fan${i}`,
      timestamp: old,
    }))
    await c.ok('inbox.sync')
    // More new replies than one page holds: the first one is on the second page.
    const now = new Date().toISOString()
    for (let i = 0; i < 30; i++)
      up.state.thReplies[id].push({
        id: `new${i}`,
        text: `Just saw this ${i}`,
        username: `late.fan${i}`,
        timestamp: now,
      })
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 30, failed: [] })
  })

  test.each([
    { name: 'Threads', id: 'threads', tokens: 'thTokens', token: 'th-long' },
    { name: 'Instagram', id: 'instagram', tokens: 'igTokens', token: 'ig-long' },
  ] as const)(
    'a $name sign-in is renewed when it is a week old, even with nothing posted, and an expired one asks to reconnect',
    async ({ name, id, tokens, token }) => {
      const connect = id === 'threads' ? connectThreads : connectInstagram
      await connect(c)
      const renewed = () =>
        up.find(
          (x) =>
            x.host === `graph.${id}.${id === 'threads' ? 'net' : 'com'}` &&
            x.path === '/refresh_access_token',
        )
      const db = serverDb(s)
      const age = (days: number) => {
        const row: any = db
          .query(`SELECT value FROM secrets WHERE name = 'channel:${id}:token'`)
          .get()
        const t = JSON.parse(row.value)
        t.at = Date.now() - days * 86400_000
        db.query(`UPDATE secrets SET value = ? WHERE name = 'channel:${id}:token'`).run(
          JSON.stringify(t),
        )
      }
      age(8)
      up.clear()
      await c.ok('channels.test', { id })
      expect(renewed()).toHaveLength(1)
      up.clear()
      await c.ok('channels.test', { id })
      expect(renewed()).toHaveLength(0) // fresh now
      // The daily check renews it too, day after day, so it does not run out while nothing is posted.
      const next = `kind = 'channels.renew' AND status = 'pending'`
      for (let day = 0; day < 2; day++) {
        // The next check is there once the one before is done.
        await until(async () => db.query(`SELECT id FROM jobs WHERE ${next}`).get())
        age(8)
        up.clear()
        db.run(`UPDATE jobs SET run_at = 0 WHERE ${next}`)
        await until(async () => renewed().length === 1)
      }
      // Past 60 days the platform refuses to renew it.
      up.state[tokens].clear()
      age(61)
      const r = await c.ok('channels.test', { id })
      expect(r.error).toBe(`The ${name} sign-in expired. Reconnect ${name}.`)
      expect((await c.ok<any[]>('channels.list')).find((x) => x.id === id).status).toBe('expired')
      db.close()
      up.state[tokens].add(token)
      await connect(c)
    },
  )
})

describe('Mastodon', () => {
  test('replies arrive with their post, a reply names the person, and a back-and-forth stays one conversation', async () => {
    await connectMastodon(c)
    const p = await c.ok('posts.save', {
      channels: ['mastodon'],
      text: 'Hello fediverse',
      action: 'now',
    })
    const id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    const mention = (n: number, inReplyTo: string, html: string, visibility = 'public') => ({
      id: `n${n}`,
      type: 'mention',
      created_at: new Date().toISOString(),
      account: { id: '9', username: 'ann', acct: 'ann@other.example', display_name: 'Ann' },
      status: { id: `s${n}`, in_reply_to_id: inReplyTo, content: html, visibility },
    })
    up.state.mastoNotifications = [
      mention(
        1,
        id,
        '<p><span class="h-card"><a href="#">@<span>me</span></a></span> Nice &amp; tidy</p><p>Two lines</p>',
        'unlisted',
      ),
    ]
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 1, failed: [] })
    const t = (await c.ok('inbox.threads', { channels: ['mastodon'] })).threads[0]
    expect(t).toMatchObject({
      author: 'Ann',
      handle: '@ann@other.example',
      snippet: '@me Nice & tidy\n\nTwo lines',
      postText: 'Hello fediverse',
    })

    up.clear()
    await c.ok('inbox.reply', { key: t.key, text: 'Thanks!' })
    const sent = up.find((x) => x.path === '/api/v1/statuses' && x.method === 'POST')[0].body
    expect(sent).toEqual({
      status: '@ann@other.example Thanks!',
      in_reply_to_id: 's1',
      visibility: 'unlisted',
    })
    // Ann answers our reply: it joins the same conversation, on the same post.
    const ours = [...up.state.mastoStatuses.values()].findLast((x) => x.in_reply_to_id === 's1').id
    up.state.mastoNotifications = [
      mention(2, ours, '<p>You too</p>'),
      ...up.state.mastoNotifications,
    ]
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 1, failed: [] })
    const again = await c.ok('inbox.threads', { channels: ['mastodon'] })
    expect(again.threads).toHaveLength(1)
    expect((await c.ok('inbox.thread', { key: t.key })).messages.map((m: any) => m.text)).toEqual([
      '@me Nice & tidy\n\nTwo lines',
      'Thanks!',
      'You too',
    ])
    // A reply that already names them, in another case, does not name them twice.
    up.clear()
    await c.ok('inbox.reply', { key: t.key, text: 'See you, @Ann@other.example.' })
    const named = up.find((x) => x.path === '/api/v1/statuses' && x.method === 'POST')[0].body
    expect(named.status).toBe('See you, @Ann@other.example.')
    // Ann wrote just before that reply, and it came in after: the same words again are sent.
    const sentAt = (await c.ok('inbox.thread', { key: t.key })).messages.at(-1).at
    up.state.mastoNotifications = [
      { ...mention(3, ours, '<p>Wait</p>'), created_at: new Date(+new Date(sentAt) - 20_000) },
      ...up.state.mastoNotifications,
    ]
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 1, failed: [] })
    // It shows where it was written, before the reply.
    const shown = (await c.ok('inbox.thread', { key: t.key })).messages.map((m: any) => m.text)
    expect(shown).toContain('Wait')
    expect(shown.at(-1)).toBe('See you, @Ann@other.example.')
    up.clear()
    await c.ok('inbox.reply', { key: t.key, text: 'See you, @Ann@other.example.' })
    expect(up.find((x) => x.path === '/api/v1/statuses' && x.method === 'POST')).toHaveLength(1)
  })

  test('someone on your own server is named once, also when the reply names them in full; a long reply lists whole characters', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectMastodon(c2)
      up2.state.mastoNotifications = [
        {
          id: 'n1',
          type: 'mention',
          created_at: new Date().toISOString(),
          account: { id: '21', username: 'lou', acct: 'lou', display_name: 'Lou' },
          // The 140th character, where the list cuts it, is an emoji.
          status: { id: 's1', content: `<p>${'a'.repeat(139)}😀 tail</p>`, visibility: 'public' },
        },
      ]
      await c2.ok('inbox.sync')
      const t = (await c2.ok('inbox.threads', {})).threads[0]
      expect(t.snippet).toBe(`${'a'.repeat(139)}😀`)
      up2.clear()
      await c2.ok('inbox.reply', { key: t.key, text: '@lou@social.example thanks' })
      const sent = up2.find((x) => x.path === '/api/v1/statuses' && x.method === 'POST')[0].body
      expect(sent.status).toBe('@lou@social.example thanks')
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('a reply that names the person in brackets or after a dot names them once', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2)
      await connectMastodon(c2)
      up2.state.mastoNotifications = [
        {
          id: 'n1',
          type: 'mention',
          created_at: new Date().toISOString(),
          account: { id: '9', username: 'ann', acct: 'ann@other.example', display_name: 'Ann' },
          status: {
            id: 's1',
            content: '<p>Hello <a href="https://a.example/1<b">there</a></p>',
            visibility: 'public',
          },
        },
      ]
      await c2.ok('inbox.sync')
      const [thread] = (await c2.ok('inbox.threads', {})).threads
      expect(JSON.stringify(thread)).toContain('"Hello there"')
      const { key } = thread
      const sent = async (text: string) => {
        up2.clear()
        await c2.ok('inbox.reply', { key, text })
        return up2.find((x) => x.path === '/api/v1/statuses' && x.method === 'POST')[0].body.status
      }
      for (const text of ['Thanks (@ann@other.example)', '.@ann@other.example is right'])
        expect(await sent(text)).toBe(text)
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('a reply whose answer never came, or came empty or as a 500, says to check first, so it is not sent twice', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({
      upstream: up2.url,
      env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' },
    })
    try {
      const c2 = await signIn(s2)
      await connectMastodon(c2)
      up2.state.mastoNotifications = [
        {
          id: 'n1',
          type: 'mention',
          created_at: new Date().toISOString(),
          account: { id: '9', username: 'ann', acct: 'ann@other.example', display_name: 'Ann' },
          status: { id: 's1', content: '<p>Hi</p>', visibility: 'public' },
        },
      ]
      await c2.ok('inbox.sync')
      const key = (await c2.ok('inbox.threads', {})).threads[0].key
      up2.fail['social.example/api/v1/statuses'] = {
        status: 200,
        body: null,
        lost: true,
        hangMs: 2500,
        method: 'POST',
      }
      const unsure = '400 Not sure Mastodon got the reply. Check Mastodon before you send it again.'
      expect(await c2.err('inbox.reply', { key, text: 'Hello' })).toBe(unsure)
      // A 500 may come after the reply went out too.
      up2.fail['social.example/api/v1/statuses'] = {
        status: 500,
        body: { error: 'Internal server error' },
        method: 'POST',
      }
      expect(await c2.err('inbox.reply', { key, text: 'Hello' })).toBe(unsure)
      // Nor does an empty answer say.
      up2.fail['social.example/api/v1/statuses'] = { status: 200, body: '', method: 'POST' }
      expect(await c2.err('inbox.reply', { key, text: 'Hello' })).toBe(unsure)
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('analytics counts likes, boosts and replies, and says Mastodon has no impressions', async () => {
    const r = await c.ok('analytics.report', { days: 7, channels: ['mastodon'] }) // looking fetches them
    expect(r.byChannel.find((x: any) => x.id === 'mastodon').engagements).toBe(8)
    expect(r.noImpressions).toEqual(['Mastodon'])
    const q = up.find((x) => x.path === '/api/v1/statuses' && x.method === 'GET')
    expect(q).toHaveLength(1)
  })

  test('an older Mastodon server is asked one post at a time, and only once in bulk', async () => {
    up.state.mastoOld = true
    const post = async (text: string) => {
      const p = await c.ok('posts.save', { channels: ['mastodon'], text, action: 'now' })
      return (await waitForPost(c, p.id, 'published')).targets[0].remoteId as string
    }
    const reads = () => {
      const gets = up.find((x) => x.path.startsWith('/api/v1/statuses') && x.method === 'GET')
      const bulk = gets.filter((x) => x.path === '/api/v1/statuses').length
      return { bulk, single: gets.length - bulk }
    }
    await post('Old server one')
    await post('Old server two')
    up.clear()
    await c.ok('analytics.report', { days: 7, channels: ['mastodon'] })
    expect(reads()).toEqual({ bulk: 1, single: 2 }) // the bulk try, then each new post
    await post('Old server three')
    up.clear()
    await c.ok('analytics.report', { days: 7, channels: ['mastodon'] })
    expect(reads()).toEqual({ bulk: 0, single: 1 })
    // One deleted on Mastodon meanwhile does not hold up the numbers of the others.
    const engagements = async () => {
      const r = await c.ok('analytics.report', { days: 7, channels: ['mastodon'] })
      return r.byChannel.find((x: any) => x.id === 'mastodon').engagements
    }
    const before = await engagements()
    up.fail[`/api/v1/statuses/${await post('Old server four')}`] = {
      status: 404,
      body: { error: 'Record not found' },
      times: 9,
    }
    await post('Old server five')
    expect(await engagements()).toBe(before + 1)
    up.state.mastoOld = false
  })

  test('a reply behind a content warning shows it, and the answer goes behind the same one', async () => {
    const p = await c.ok('posts.save', {
      channels: ['mastodon'],
      text: 'Film night',
      action: 'now',
    })
    const id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    const cy = { id: '13', username: 'cy', acct: 'cy@other.example', display_name: 'Cy' }
    up.state.mastoNotifications = [
      {
        id: 'c1',
        type: 'mention',
        created_at: new Date().toISOString(),
        account: cy,
        status: {
          id: 'cs1',
          in_reply_to_id: id,
          spoiler_text: 'Film spoilers',
          content: '<p>The twist!</p>',
          visibility: 'public',
        },
      },
    ]
    await c.ok('inbox.sync')
    const t = (await c.ok('inbox.threads', { channels: ['mastodon'] })).threads.find(
      (x: any) => x.author === 'Cy',
    )
    expect(t.snippet).toBe('CW: Film spoilers\n\nThe twist!')
    up.clear()
    await c.ok('inbox.reply', { key: t.key, text: 'Right?' })
    const sent = up.find((x) => x.path === '/api/v1/statuses' && x.method === 'POST')[0].body
    expect(sent).toEqual({
      status: '@cy@other.example Right?',
      in_reply_to_id: 'cs1',
      spoiler_text: 'Film spoilers',
      sensitive: true,
    })
    // Mastodon counts the warning with the reply: "@cy " (4) + 484 + "Film spoilers" (13) is 501.
    expect((await c.ok('inbox.thread', { key: t.key })).warning).toBe('Film spoilers')
    expect(await c.err('inbox.reply', { key: t.key, text: 'a'.repeat(484) })).toBe(
      '400 The reply is 1 character too long for Mastodon.',
    )
  })

  test('on a busy day every mention arrives, past ten pages of them', async () => {
    const p = await c.ok('posts.save', {
      channels: ['mastodon'],
      text: 'Gone viral',
      action: 'now',
    })
    const id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    up.state.mastoNotifications = Array.from({ length: 450 }, (_, i) => ({
      id: `v${i}`,
      type: 'mention',
      created_at: new Date(Date.now() - i * 1000).toISOString(),
      account: {
        id: `${1000 + i}`,
        username: `u${i}`,
        acct: `u${i}@other.example`,
        display_name: `U${i}`,
      },
      status: { id: `vs${i}`, in_reply_to_id: id, content: `<p>hi ${i}</p>`, visibility: 'public' },
    }))
    expect((await c.ok('inbox.sync')).added).toBe(450)
    up.state.mastoNotifications = []
  })

  test('a reply and its follow-up that arrive in one check are one conversation', async () => {
    const p = await c.ok('posts.save', {
      channels: ['mastodon'],
      text: 'Two in one',
      action: 'now',
    })
    const id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    const bo = { id: '12', username: 'bo', acct: 'bo@other.example', display_name: 'Bo' }
    const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
    // Newest first, as Mastodon sends them: Bo adds a second thought to their own reply.
    up.state.mastoNotifications = [
      {
        id: 'b2',
        type: 'mention',
        created_at: at(1),
        account: bo,
        status: {
          id: 'bs2',
          in_reply_to_id: 'bs1',
          content: '<p>Also, nice photo</p>',
          visibility: 'public',
        },
      },
      {
        id: 'b1',
        type: 'mention',
        created_at: at(2),
        account: bo,
        status: {
          id: 'bs1',
          in_reply_to_id: id,
          content: '<p>Great news</p>',
          visibility: 'public',
        },
      },
    ]
    await c.ok('inbox.sync')
    const mine = (await c.ok('inbox.threads', { channels: ['mastodon'] })).threads.filter(
      (t: any) => t.author === 'Bo',
    )
    expect(mine).toHaveLength(1)
    expect(mine[0].postText).toBe('Two in one')
    const msgs = (await c.ok('inbox.thread', { key: mine[0].key })).messages
    expect(msgs.map((m: any) => m.text)).toEqual(['Great news', 'Also, nice photo'])
  })

  test('a message that reaches two of your accounts is a conversation on each', async () => {
    const two = await c.ok('channels.add', { platform: 'mastodon' })
    await c.ok('channels.saveKeys', { id: two.id, keys: { server: 'social.example' } })
    await signInOn(c, two.id, 'mastodon', 'work-code')
    expect((await c.ok('channels.test', { id: two.id })).ok).toBe(true)
    const cy = { id: '13', username: 'cy', acct: 'cy@other.example', display_name: 'Cy' }
    up.state.mastoNotifications = [
      {
        id: 'c1',
        type: 'mention',
        created_at: new Date().toISOString(),
        account: cy,
        status: { id: 'cs1', content: '<p>Hi both of you</p>', visibility: 'public' },
      },
    ]
    await c.ok('inbox.sync')
    const of = async (channel: string) =>
      (await c.ok('inbox.threads', { channels: [channel] })).threads.filter(
        (t: any) => t.author === 'Cy',
      )
    const [one, other] = [await of('mastodon'), await of(two.id)]
    expect([one.length, other.length]).toEqual([1, 1])
    expect(one[0].key).not.toBe(other[0].key)
    const msgs = (await c.ok('inbox.thread', { key: other[0].key })).messages
    expect(msgs.map((m: any) => m.text)).toEqual(['Hi both of you'])
    await c.ok('channels.remove', { id: two.id })
  })

  test('a reply that is too long once the name goes in front says so before it is sent', async () => {
    const p = await c.ok('posts.save', { channels: ['mastodon'], text: 'Name me', action: 'now' })
    const id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    const dee = { id: '14', username: 'dee', acct: 'dee@other.example', display_name: 'Dee' }
    up.state.mastoNotifications = [
      {
        id: 'd1',
        type: 'mention',
        created_at: new Date().toISOString(),
        account: dee,
        status: { id: 'ds1', in_reply_to_id: id, content: '<p>Hi</p>', visibility: 'public' },
      },
    ]
    await c.ok('inbox.sync')
    const t = (await c.ok('inbox.threads', { channels: ['mastodon'] })).threads.find(
      (x: any) => x.author === 'Dee',
    )
    up.clear()
    // 498 characters fit in 500, but Mastodon gets "@dee " in front of them.
    expect(await c.err('inbox.reply', { key: t.key, text: 'a'.repeat(498) })).toBe(
      '400 The reply is 3 characters too long for Mastodon.',
    )
    expect(up.find((x) => x.path === '/api/v1/statuses' && x.method === 'POST')).toHaveLength(0)
  })

  test('a post that quotes yours on Mastodon comes in under your post, without its link', async () => {
    const p = await c.ok('posts.save', {
      channels: ['mastodon'],
      text: 'Worth quoting',
      action: 'now',
    })
    const id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    up.state.mastoNotifications = [
      {
        id: 'q1',
        type: 'quote',
        created_at: new Date().toISOString(),
        account: { id: '12', username: 'quin', acct: 'quin', display_name: 'Quin' },
        status: {
          id: 'sq1',
          content: `<p class="quote-inline">RE: <a href="https://social.example/@me/${id}">social.example/@me/${id}</a></p><p>So true<br>Every word</p>`,
          visibility: 'public',
          quote: { state: 'accepted', quoted_status: { id } },
        },
      },
    ]
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 1, failed: [] })
    const t = (await c.ok('inbox.threads', { channels: ['mastodon'] })).threads[0]
    expect(t).toMatchObject({
      author: 'Quin',
      snippet: 'So true\nEvery word',
      postText: 'Worth quoting',
    })
    up.clear()
    await c.ok('inbox.reply', { key: t.key, text: 'Thank you!' })
    const [sent] = up.find((x) => x.path === '/api/v1/statuses' && x.method === 'POST')
    expect(sent.body).toMatchObject({ status: '@quin Thank you!', in_reply_to_id: 'sq1' })
  })
})

test('an account removed while its replies are being fetched leaves nothing behind, and the others are still checked', async () => {
  const up2 = startUpstream()
  const s2 = await startServer({ upstream: up2.url })
  try {
    const c2 = await signIn(s2, 'full', 'Laptop')
    await connectMastodon(c2)
    const b = await c2.ok('channels.add', { platform: 'mastodon' })
    await c2.ok('channels.saveKeys', { id: b.id, keys: { server: 'social.example' } })
    await signInOn(c2, b.id, 'mastodon', 'work-code')
    expect((await c2.ok('channels.test', { id: b.id })).ok).toBe(true)
    up2.state.mastoNotifications = [
      {
        id: 'e1',
        type: 'mention',
        created_at: new Date().toISOString(),
        account: { id: '15', username: 'eve', acct: 'eve@other.example', display_name: 'Eve' },
        status: { id: 'es1', content: '<p>Hello</p>', visibility: 'public' },
      },
    ]
    const threads = async (channel: string) =>
      (await c2.ok('inbox.threads', { channels: [channel] })).threads
    // The first account's check is refused, late; it is removed while that call waits.
    up2.fail['social.example/api/v1/notifications'] = {
      status: 401,
      body: { error: 'The access token was revoked' },
      hangMs: 1500,
      times: 1,
    }
    let sync = c2.call('inbox.sync')
    await Bun.sleep(500)
    await c2.ok('channels.remove', { id: 'mastodon' })
    expect((await sync).status).toBe(200)
    expect(await threads(b.id)).toHaveLength(1)
    // Its replies arrive after it was removed: they are dropped.
    up2.state.mastoNotifications[0].id = 'e2'
    up2.fail['social.example/api/v1/notifications'] = {
      status: 200,
      body: null,
      lost: true,
      hangMs: 1500,
      times: 1,
    }
    sync = c2.call('inbox.sync')
    await Bun.sleep(500)
    await c2.ok('channels.remove', { id: b.id })
    expect((await sync).status).toBe(200)
    expect(await threads(b.id)).toHaveLength(0)
    expect((await c2.ok('state')).unread).toBe(0)
  } finally {
    await s2.stop()
    void up2.stop()
  }
})

describe('answering who is on screen', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Awaited<ReturnType<typeof signIn>>
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    c = await signIn(s, 'full', 'Laptop')
    await connectMastodon(c)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })
  const posted = async (text: string) => {
    const p = await c.ok('posts.save', { channels: ['mastodon'], text, action: 'now' })
    return (await waitForPost(c, p.id, 'published')).targets[0].remoteId as string
  }
  const person = (id: string, name: string) => ({
    id,
    username: name.toLowerCase(),
    acct: `${name.toLowerCase()}@other.example`,
    display_name: name,
  })
  const mention = (n: string, who: any, to: string, text: string, ago = 0) => ({
    id: `n-${n}`,
    type: 'mention',
    created_at: new Date(Date.now() - ago).toISOString(),
    account: who,
    status: { id: n, in_reply_to_id: to, content: `<p>${text}</p>`, visibility: 'public' },
  })
  const keyOf = async (author: string) =>
    (await c.ok('inbox.threads', { channels: ['mastodon'] })).threads.find(
      (x: any) => x.author === author,
    ).key
  const sentReply = () =>
    up.find((x) => x.path === '/api/v1/statuses' && x.method === 'POST')[0].body

  test('Done works when their last message came in late, or you answered from another device', async () => {
    const id = await posted('Hello')
    const ann = person('9', 'Ann')
    up.state.mastoNotifications = [mention('a1', ann, id, 'Nice', 5 * 60_000)]
    await c.ok('inbox.sync')
    const key = await keyOf('Ann')
    // You answer; Ann had written again a few seconds before, and that comes in with the next check.
    await c.ok('inbox.reply', { key, text: 'Thanks!' })
    up.state.mastoNotifications.unshift(mention('a2', ann, id, 'And one more', 20_000))
    expect((await c.ok('inbox.sync')).added).toBe(1)
    const t = await c.ok('inbox.thread', { key })
    expect(t.messages.map((x: any) => x.text)).toEqual(['Nice', 'And one more', 'Thanks!'])
    // Your phone answers again while the laptop shows these three; then Done on the laptop.
    const phone = await signIn(s, 'full', 'Phone')
    await phone.ok('inbox.reply', { key, text: 'See you' })
    await c.ok('inbox.setDone', { key, done: true, seen: t.latest })
    expect((await c.ok('inbox.thread', { key })).done).toBe(true)
  })

  test('someone answering another person’s reply is a conversation of its own', async () => {
    const id = await posted('Out soon')
    up.state.mastoNotifications = [mention('b1', person('12', 'Bo'), id, 'When is it out?', 60_000)]
    await c.ok('inbox.sync')
    // Cy answers Bo; Mastodon names everyone in the thread, so you get it too.
    up.state.mastoNotifications.unshift(
      mention('c1', person('13', 'Cy'), 'b1', 'It is out already'),
    )
    await c.ok('inbox.sync')
    up.clear()
    await c.ok('inbox.reply', { key: await keyOf('Bo'), text: 'Next week!' })
    expect(sentReply()).toMatchObject({
      in_reply_to_id: 'b1',
      status: '@bo@other.example Next week!',
    })
    up.clear()
    await c.ok('inbox.reply', { key: await keyOf('Cy'), text: 'Yes it is' })
    expect(sentReply()).toMatchObject({
      in_reply_to_id: 'c1',
      status: '@cy@other.example Yes it is',
    })
    const log = (await c.ok('audit.list', { action: 'inbox.*' }))[0].summary
    expect(log).toBe('Replied to Cy on Mastodon: “Yes it is”')
  })

  test('a reply answers the message on screen; one that came in while you wrote stays unread', async () => {
    const id = await posted('Cake')
    const di = person('14', 'Di')
    up.state.mastoNotifications = [mention('d1', di, id, 'Is it vegan?', 60_000)]
    await c.ok('inbox.sync')
    const key = await keyOf('Di')
    const onScreen = await c.ok('inbox.thread', { key })
    // While you type "Yes", the background check brings Di's next question.
    up.state.mastoNotifications.unshift(mention('d2', di, id, 'And gluten free?'))
    await c.ok('inbox.sync')
    up.clear()
    await c.ok('inbox.reply', { key, text: 'Yes', seen: onScreen.latest })
    expect(sentReply().in_reply_to_id).toBe('d1')
    const after = (await c.ok('inbox.threads', { channels: ['mastodon'] })).threads.find(
      (x: any) => x.key === key,
    )
    expect(after.unread).toBe(true)
  })

  test('replies to the old account, fetched while the channel moves to another, do not land in the new one', async () => {
    up.state.mastoNotifications = [
      {
        id: 'e1',
        type: 'mention',
        created_at: new Date().toISOString(),
        account: person('15', 'Eve'),
        status: { id: 'es1', content: '<p>Hello old account</p>', visibility: 'public' },
      },
    ]
    // The check for the old account is slow to answer; meanwhile the channel signs in as another.
    up.fail['social.example/api/v1/notifications'] = {
      status: 200,
      body: null,
      lost: true,
      hangMs: 1500,
    }
    up.clear()
    const sync = c.call('inbox.sync')
    await until(async () => up.find((x) => x.path === '/api/v1/notifications').length > 0)
    await c.ok('channels.disconnect', { id: 'mastodon' })
    await signInOn(c, 'mastodon', 'mastodon', 'work-code')
    expect((await c.ok('channels.test', { id: 'mastodon' })).account.handle).toContain('work')
    expect((await sync).status).toBe(200)
    // A reply the new account got an hour ago arrives with its first check.
    up.state.mastoNotifications = [
      {
        id: 'f1',
        type: 'mention',
        created_at: new Date(Date.now() - 3600_000).toISOString(),
        account: person('16', 'Fay'),
        status: { id: 'fs1', content: '<p>Hi work account</p>', visibility: 'public' },
      },
    ]
    await c.ok('inbox.sync')
    const authors = (await c.ok('inbox.threads', { channels: ['mastodon'] })).threads.map(
      (t: any) => t.author,
    )
    expect(authors).toEqual(['Fay'])
  })
})

test('changing the public URL says in the activity log that phones turn notifications on again', async () => {
  const up2 = startUpstream()
  const s2 = await startServer({ upstream: up2.url })
  try {
    const phone = await signIn(s2, 'read', 'Colleague phone')
    await phone.ok('push.subscribe', {
      endpoint: 'https://push.example/colleague',
      keys: phoneKeys().keys,
    })
    const owner = await signIn(s2, 'full', 'Owner')
    await owner.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    expect(await phone.err('push.test')).toBe(
      '400 The test did not reach this device. Turn notifications off and on again.',
    )
    expect((await owner.ok<any[]>('audit.list', { action: 'settings.url' }))[0].summary).toBe(
      'Changed the public URL to https://post.example.com/. One device turns notifications on again there.',
    )
  } finally {
    await s2.stop()
    void up2.stop()
  }
})

test('moving the public URL from plain http to the https address phones use keeps their notifications', async () => {
  const up2 = startUpstream()
  const s2 = await startServer({ upstream: up2.url })
  try {
    const owner = await signIn(s2, 'full', 'Owner')
    await owner.ok('settings.savePublicUrl', { url: 'http://wingpost.lan:8080' })
    // Browsers allow notifications only on https, so the phone turned them on behind the https proxy.
    const phone = await signIn(s2, 'read', 'Phone')
    await phone.ok('push.subscribe', {
      endpoint: 'https://push.example/phone',
      keys: phoneKeys().keys,
    })
    await owner.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    await phone.ok('push.test')
    expect((await owner.ok<any[]>('audit.list', { action: 'settings.url' }))[0].summary).toBe(
      'Changed the public URL to https://post.example.com/',
    )
  } finally {
    await s2.stop()
    void up2.stop()
  }
})

describe('analytics numbers stay right', () => {
  test('X numbers held back after X said wait during a reply check say why on Analytics', async () => {
    const up = startUpstream()
    const s = await startServer({ upstream: up.url })
    try {
      const c = await signIn(s)
      await connectAll(c)
      const p = await c.ok('posts.save', { channels: ['x'], text: 'On X', action: 'now' })
      await waitForPost(c, p.id, 'published')
      up.fail['api.x.com/2/users/42/mentions'] = {
        status: 402,
        body: { title: 'CreditsDepleted', detail: 'Your account has no credits' },
        times: 1,
      }
      await c.ok('inbox.sync')
      const r = await c.ok('analytics.report', { days: 7 })
      // X was not asked (it rests), so its post shows 0 impressions...
      expect(up.find((x) => x.path === '/2/tweets' && x.method === 'GET')).toHaveLength(0)
      expect(r.byChannel.find((x: any) => x.id === 'x').impressions).toBe(0)
      // ...and the page should say why, like Check for replies does.
      expect(r.failed.map((f: any) => f.name)).toEqual(['X'])
    } finally {
      await s.stop()
      void up.stop()
    }
  })

  test('a channel removed while its numbers load leaves no numbers behind, in the export either', async () => {
    const up = startUpstream()
    const s = await startServer({ upstream: up.url })
    try {
      const c = await signIn(s)
      await connectAll(c)
      const p = await c.ok('posts.save', { channels: ['bluesky'], text: 'Bye', action: 'now' })
      await waitForPost(c, p.id, 'published')
      up.fail['app.bsky.feed.getPosts'] = { status: 200, body: null, lost: true, hangMs: 1500 }
      const report = c.ok('analytics.report', { days: 7 })
      await Bun.sleep(500)
      await c.ok('channels.remove', { id: 'bluesky' })
      await report
      const db = serverDb(s)
      const left = db.query("SELECT * FROM metrics WHERE channel_id = 'bluesky'").all()
      db.close()
      const file = join(tmp('wp-ex'), 'export.tar')
      await Bun.write(file, await c.fetch('api/export'))
      const json = Bun.spawnSync(['tar', '-xOf', file, 'export.json']).stdout.toString()
      const ex = JSON.parse(json)
      expect(ex.channels.map((x: any) => x.id)).not.toContain('bluesky')
      expect(ex.metrics.filter((m: any) => m.channelId === 'bluesky')).toEqual([])
      expect(left).toEqual([])
    } finally {
      await s.stop()
      void up.stop()
    }
  })

  test('a thread finished by Retry days later counts on the day its first post went out', async () => {
    const up = startUpstream()
    const s = await startServer({ upstream: up.url })
    try {
      const c = await signIn(s)
      // Days are counted in the workspace's time zone, which is the computer's until set.
      await c.ok('settings.saveGeneral', { timezone: 'UTC' })
      await connectAll(c)
      // The first post goes out, the reply under it is refused.
      up.fail['api.x.com/2/tweets'] = {
        status: 400,
        body: { detail: 'Nope' },
        method: 'POST',
        after: 1,
        times: 1,
      }
      const p = await c.ok('posts.save', {
        channels: ['x'],
        text: 'Thread start',
        thread: ['Part two'],
        action: 'now',
      })
      const failed = await waitForPost(c, p.id, 'failed')
      const t = failed.targets[0]
      expect(t.remoteId).toBeTruthy()
      expect(t.publishedAt).toBeTruthy()
      // That first post went out three days ago (as if the retry came days later).
      const threeDaysAgo = Date.now() - 3 * 86400_000
      const db = serverDb(s)
      db.run('UPDATE post_targets SET published_at = ? WHERE post_id = ?', [threeDaysAgo, p.id])
      db.close()
      await c.ok('posts.retry', { id: p.id })
      const done = await waitForPost(c, p.id, 'published')
      const r = await c.ok('analytics.report', { days: 7 })
      const day = new Date(threeDaysAgo).toISOString().slice(0, 10)
      const busy = r.days.filter((d: any) => d.impressions).map((d: any) => d.date)
      expect(busy).toEqual([day])
      expect(+new Date(done.targets[0].publishedAt)).toBe(threeDaysAgo)
    } finally {
      await s.stop()
      void up.stop()
    }
  })
})

describe('the activity log says only what changed', () => {
  let s5: Server
  let c5: Awaited<ReturnType<typeof signIn>>
  let sent: string
  const up5 = startUpstream()
  beforeAll(async () => {
    s5 = await startServer({ upstream: up5.url })
    c5 = await signIn(s5, 'full', 'Laptop')
    await connectMastodon(c5)
    await connectDiscord(c5)
  })
  afterAll(async () => {
    await s5.stop()
    void up5.stop()
  })
  const log = async (action: string) =>
    (await c5.ok<any[]>('audit.list', { action })).map((e) => e.summary as string)
  const failOnDiscord = async (text: string) => {
    up5.fail['discord.com/api/webhooks/'] = { status: 400, body: {}, method: 'POST', times: 1 }
    const p = await c5.ok('posts.save', { channels: ['mastodon', 'discord'], text, action: 'now' })
    await waitForPost(c5, p.id, 'failed')
    return p
  }

  test('sending a failed post again, or moving it, names only the channels it still goes to', async () => {
    const p = await failOnDiscord('Half out')
    await c5.ok('posts.save', {
      id: p.id,
      channels: ['mastodon', 'discord'],
      text: 'Half out',
      action: 'now',
    })
    await waitForPost(c5, p.id, 'published')
    expect((await log('post.now'))[0]).toBe('Sent “Half out” on Discord to publish now')
    const q = await failOnDiscord('Moved later')
    await c5.ok('posts.move', { id: q.id, at: new Date(Date.now() + 3 * 86400_000) })
    expect((await log('post.move'))[0]).toStartWith('Moved “Moved later” on Discord to ')
  })

  test('a post with emoji and a long reply show whole characters, cut with “…”', async () => {
    await c5.ok('posts.save', {
      channels: ['mastodon'],
      text: 'a'.repeat(56) + '🎉🎉🎉🎉 party',
      action: 'draft',
    })
    expect((await log('post.draft'))[0]).toBe(`Saved a draft: “${'a'.repeat(56)}🎉…” on Mastodon`)
    const p = await c5.ok('posts.save', { channels: ['mastodon'], text: 'Hi', action: 'now' })
    sent = (await waitForPost(c5, p.id, 'published')).targets[0].remoteId
    up5.state.mastoNotifications = [mention('b1', 'Question', 60_000, sent)]
    await c5.ok('inbox.sync')
    const key = (await c5.ok('inbox.threads', {})).threads[0].key
    await c5.ok('inbox.reply', {
      key,
      text: 'Thanks for asking, the next one is out on Friday morning, and the one after that later.',
    })
    expect((await log('inbox.reply'))[0]).toEndWith('Friday morning,…”')
  })

  test('Done on a conversation with a new message not yet seen leaves it open, and does not say done', async () => {
    const key = (await c5.ok('inbox.threads', { filter: 'all' })).threads[0].key
    const onScreen = await c5.ok('inbox.thread', { key })
    up5.state.mastoNotifications.unshift(mention('b2', 'Hello?', 1_000, sent))
    await c5.ok('inbox.sync')
    const before = (await log('inbox.*')).length
    const r = await c5.ok('inbox.setDone', { key, done: true, seen: onScreen.latest })
    expect(r.done).toBe(false)
    expect((await log('inbox.*')).length).toBe(before)
    // Done again (a double-click, another tab) is logged once.
    await c5.ok('inbox.setDone', { key, done: true })
    await c5.ok('inbox.setDone', { key, done: true })
    expect((await log('inbox.done')).length).toBe(1)
  })

  test('saving a setting to what it already is adds nothing to Activity', async () => {
    const twice = async (action: string, call: () => Promise<unknown>) => {
      await call()
      const once = (await log(action)).length
      await call()
      expect((await log(action)).length).toBe(once)
    }
    await twice('channel.inbox', () =>
      c5.ok('channels.setInboxEvery', { id: 'mastodon', minutes: 15 }),
    )
    await twice('channel.feature', () =>
      c5.ok('channels.setFeature', { id: 'mastodon', feature: 'inbox', on: true }),
    )
    await twice('backup.schedule', () => c5.ok('backup.saveSchedule', { every: 24, keep: 7 }))
    const m = await uploadPng(c5, 'dot.png')
    await twice('media.alt', () => c5.ok('media.setAlt', { id: m.id, alt: 'A dot' }))
    await twice('settings.url', () => s5.cli('url', s5.base))
  })
})

const mention = (n: string, text: string, ago: number, replyTo: string) => ({
  id: `n-${n}`,
  type: 'mention',
  created_at: new Date(Date.now() - ago).toISOString(),
  account: { id: '12', username: 'bo', acct: 'bo@other.example', display_name: 'Bo' },
  status: { id: n, in_reply_to_id: replyTo, content: `<p>${text}</p>`, visibility: 'public' },
})

describe('a platform that pages replies oddly', () => {
  let up6: ReturnType<typeof startUpstream>
  let s6: Server
  let c6: ReturnType<typeof client>
  beforeAll(async () => {
    up6 = startUpstream()
    s6 = await startServer({ upstream: up6.url })
    c6 = await signIn(s6)
    await connectAll(c6)
    await connectInstagram(c6)
  })
  afterAll(async () => {
    await s6.stop()
    void up6.stop()
  })

  test('X handing back the same page again is not read 50 times (X charges for every read)', async () => {
    const key = 'api.x.com/2/users/42/mentions'
    up6.fail[key] = {
      status: 200,
      body: { data: [], meta: { result_count: 0, next_token: 'same' } },
      times: 1000,
    }
    up6.clear()
    try {
      await c6.ok('inbox.sync')
      expect(up6.find((x) => x.path.includes('/mentions'))).toHaveLength(2)
    } finally {
      delete up6.fail[key]
    }
  })

  test('Instagram handing back the same page of comments again is read once', async () => {
    up6.state.igPosts.unshift({ id: 'igloop', container: 'x' })
    up6.state.igComments.igloop = [
      { id: 'cm1', text: 'hi', timestamp: new Date().toISOString(), username: 'fan' },
    ]
    const key = 'graph.instagram.com/v26.0/igloop/comments'
    up6.fail[key] = {
      status: 200,
      body: {
        data: [
          {
            id: 'cm1',
            text: 'hi',
            timestamp: new Date(Date.now() + 3600_000).toISOString(),
            username: 'fan',
          },
        ],
        paging: { cursors: { after: 'same' }, next: 'more' },
      },
      method: 'GET',
      times: 1000,
    }
    up6.clear()
    try {
      await c6.ok('inbox.sync')
      expect(up6.find((x) => x.path.endsWith('/igloop/comments')).length).toBeLessThanOrEqual(2)
    } finally {
      delete up6.fail[key]
    }
  })
})

describe('a channel that moves to another account while replies come and go', () => {
  let up7: ReturnType<typeof startUpstream>
  let s7: Server
  let c7: ReturnType<typeof client>
  const as = (handle: string, id = 'bluesky') =>
    c7.ok('channels.saveKeys', { id, keys: { handle, appPassword: 'app-pass-1234' } })
  const note = (n: number, text: string) => {
    const now = new Date().toISOString()
    const ours = { uri: 'at://did:plc:me/app.bsky.feed.post/old', cid: 'x' }
    return {
      uri: `at://did:plc:ann/app.bsky.feed.post/h${n}`,
      cid: `hc${n}`,
      reason: 'reply',
      indexedAt: now,
      author: { did: 'did:plc:ann', handle: 'ann.bsky.social', displayName: 'Ann' },
      record: { text, createdAt: now, reply: { root: ours, parent: ours } },
    }
  }
  beforeAll(async () => {
    up7 = startUpstream()
    s7 = await startServer({ upstream: up7.url })
    c7 = await signIn(s7)
    await c7.ok('channels.add', { platform: 'bluesky' })
    await as('me.bsky.social')
    await c7.ok('channels.test', { id: 'bluesky' })
  })
  afterAll(async () => {
    await s7.stop()
    void up7.stop()
  })

  test("replies fetched for the old account stay out of the new account's inbox", async () => {
    up7.state.bskyNotifications = [note(1, 'For the old account')]
    // The check is slow, and so is the new account's picture.
    up7.fail['app.bsky.notification.listNotifications'] = {
      status: 0,
      body: null,
      lost: true,
      hangMs: 1500,
    }
    const sync = c7.ok('inbox.sync')
    await Bun.sleep(300)
    up7.fail['files.example/avatars'] = { status: 0, body: null, lost: true, hangMs: 2500 }
    await as('work.bsky.social')
    const switched = c7.ok('channels.test', { id: 'bluesky' })
    await sync
    expect((await switched).ok).toBe(true)
    delete up7.fail['app.bsky.notification.listNotifications']
    delete up7.fail['files.example/avatars']
    expect((await c7.ok('inbox.threads', {})).threads).toEqual([])
  })

  test("a reply that went out as the channel moved to another account is not kept in the new account's inbox", async () => {
    await as('me.bsky.social')
    await c7.ok('channels.test', { id: 'bluesky' })
    up7.state.bskyNotifications = [note(2, 'Hello there')]
    await c7.ok('inbox.sync')
    const th = (await c7.ok('inbox.threads', {})).threads[0]
    up7.fail['com.atproto.repo.createRecord'] = { status: 0, body: null, lost: true, hangMs: 1500 }
    const sent = c7.err('inbox.reply', { key: th.key, text: 'Thanks Ann' })
    await Bun.sleep(300)
    await as('work.bsky.social')
    await c7.ok('channels.test', { id: 'bluesky' })
    delete up7.fail['com.atproto.repo.createRecord']
    expect(await sent).toBe(
      '409 The reply went out from the account Bluesky had before: it moved to another account meanwhile.',
    )
    expect((await c7.ok('inbox.threads', {})).threads).toEqual([])
    // It went out, so Activity says so.
    expect((await c7.ok('audit.list', { action: 'inbox.reply' }))[0].summary).toBe(
      'Replied to Ann on Bluesky: “Thanks Ann”',
    )
  })

  test('a reply that went out but could not be saved here (the disk is full) says so', async () => {
    up7.state.bskyNotifications = [note(4, 'Are you open on Sunday?')]
    await c7.ok('inbox.sync')
    const th = (await c7.ok('inbox.threads', {})).threads[0]
    const db = serverDb(s7)
    db.run("CREATE TRIGGER full BEFORE INSERT ON inbox BEGIN SELECT RAISE(ABORT, 'disk full'); END")
    try {
      expect(await c7.err('inbox.reply', { key: th.key, text: 'From ten to four' })).toBe(
        '400 The reply went out, but could not be saved here. Do not send it again.',
      )
    } finally {
      db.run('DROP TRIGGER full')
      db.close()
    }
  })

  test('a reply that went out as its channel was removed is still in Activity', async () => {
    const { id } = await c7.ok('channels.add', { platform: 'bluesky' })
    await as('me.bsky.social', id)
    expect((await c7.ok('channels.test', { id })).ok).toBe(true)
    up7.state.bskyNotifications = [note(3, 'Removed soon')]
    await c7.ok('inbox.sync')
    const th = (await c7.ok('inbox.threads', { channels: [id] })).threads[0]
    up7.fail['com.atproto.repo.createRecord'] = { status: 0, body: null, lost: true, hangMs: 1500 }
    const name = (await c7.ok<any[]>('channels.list')).find((x) => x.id === id).name
    const sent = c7.err('inbox.reply', { key: th.key, text: 'Bye now' })
    await Bun.sleep(300)
    await c7.ok('channels.remove', { id })
    delete up7.fail['com.atproto.repo.createRecord']
    expect(await sent).toBe(`409 The reply went out, but ${name} was removed meanwhile.`)
    expect((await c7.ok('audit.list', { action: 'inbox.reply' }))[0].summary).toBe(
      `Replied to Ann on ${name}: “Bye now”`,
    )
  })
})

describe('analytics when a read goes wrong', () => {
  const DAY = 86400_000
  const fresh = async (setup?: (up: ReturnType<typeof startUpstream>) => void) => {
    const up = startUpstream()
    setup?.(up)
    const s = await startServer({ upstream: up.url })
    const c = await signIn(s)
    await connectAll(c)
    return { up, s, c, stop: async () => (await s.stop(), void up.stop()) }
  }

  test('Facebook refusing a post’s numbers (a retired metric) says so, and asks again next time', async () => {
    const { up, c, stop } = await fresh()
    try {
      const p = await c.ok('posts.save', { channels: ['facebook'], text: 'Hi', action: 'now' })
      await waitForPost(c, p.id, 'published')
      up.fail['graph.facebook.com/v25.0/555_'] = {
        status: 400,
        body: { error: { code: 100, message: '(#100) The value must be a valid insights metric' } },
        method: 'GET',
        times: 1,
      }
      const r = await c.ok('analytics.report', { days: 7 })
      expect(r.failed).toEqual([
        {
          name: 'Facebook',
          error: expect.stringContaining('The value must be a valid insights metric'),
        },
      ])
      // Not zeros that look fresh: the next look asks again and gets the numbers.
      up.clear()
      const again = await c.ok('analytics.report', { days: 7 })
      expect(up.find((x) => x.method === 'GET' && x.path.includes('/555_')).length).toBeGreaterThan(
        0,
      )
      expect(again.failed).toEqual([])
      expect(again.byChannel.find((x: any) => x.id === 'facebook').impressions).toBeGreaterThan(0)
    } finally {
      await stop()
    }
  })

  test.each([
    ['2874008', 'You need at least 100 followers'],
    ['2932010', 'Insights are not available for this post'],
  ])(
    'a Facebook post without views (%s) still shows its likes, and why there are no views',
    async (code, message) => {
      const { up, s, c, stop } = await fresh()
      const refuse = () =>
        (up.fail['graph.facebook.com/v25.0/555_'] = {
          status: 400,
          body: { error: { code: Number(code), message } },
          method: 'GET',
          times: 1,
        })
      try {
        const p = await c.ok('posts.save', { channels: ['facebook'], text: 'Hi', action: 'now' })
        await waitForPost(c, p.id, 'published')
        refuse()
        const r = await c.ok('analytics.report', { days: 7 })
        expect(r.failed).toEqual([])
        expect(r.kpis.current).toMatchObject({ impressions: 0, engagements: 6 })
        // An app that is not published posts all the same, and Facebook says nothing of it.
        expect(r.noViews).toEqual([
          expect.stringMatching(/a Page with 100 likes or more\..* publish your Meta app/),
        ])
        // Views read once stay when Facebook stops counting them.
        for (const again of [() => {}, refuse]) {
          const db = serverDb(s)
          db.run('UPDATE metrics SET fetched_at = ?', [Date.now() - 3600_000])
          db.close()
          again()
          const { kpis } = await c.ok('analytics.report', { days: 7 })
          expect(kpis.current).toMatchObject({ impressions: 300, engagements: 6 })
        }
      } finally {
        await stop()
      }
    },
  )

  test('a failure while looking at 30 days is not shown on 7 days, where every number is fresh', async () => {
    const { up, s, c, stop } = await fresh()
    try {
      const old = await c.ok('posts.save', { channels: ['x'], text: 'Old', action: 'now' })
      await waitForPost(c, old.id, 'published')
      const db = serverDb(s)
      db.run('UPDATE post_targets SET published_at = ? WHERE post_id = ?', [
        Date.now() - 20 * DAY,
        old.id,
      ])
      db.close()
      const p = await c.ok('posts.save', { channels: ['x'], text: 'New', action: 'now' })
      await waitForPost(c, p.id, 'published')
      expect((await c.ok('analytics.report', { days: 7 })).failed).toEqual([])
      up.fail['api.x.com/2/users/42/tweets'] = { status: 503, body: { detail: 'down' } }
      expect((await c.ok('analytics.report', { days: 30 })).failed).toHaveLength(1)
      delete up.fail['api.x.com/2/users/42/tweets']
      expect((await c.ok('analytics.report', { days: 7 })).failed).toEqual([])
    } finally {
      await stop()
    }
  })

  test('Facebook without the insights permission says how to fix it, not that it has no numbers', async () => {
    const { c, stop } = await fresh((up) => {
      up.state.fbDeclined = ['read_insights']
    })
    try {
      const p = await c.ok('posts.save', { channels: ['x', 'facebook'], text: 'Hi', action: 'now' })
      await waitForPost(c, p.id, 'published')
      const r = await c.ok('analytics.report', { days: 7 })
      expect(r.noNumbers).toEqual([])
      expect(r.failed).toEqual([
        {
          name: 'Facebook',
          error:
            'Analytics is off for Facebook, or Facebook did not grant it. Turn it on in Settings › Channels and reconnect.',
        },
      ])
    } finally {
      await stop()
    }
  })
})

describe('a Threads reply', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Awaited<ReturnType<typeof signIn>>
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    c = await signIn(s, 'full', 'Laptop')
    await connectThreads(c)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  test('a Threads reply with more than five links is refused before anything is sent', async () => {
    const p = await c.ok('posts.save', { channels: ['threads'], text: 'Ask me', action: 'now' })
    const id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    up.state.thReplies[id] = [
      { id: 'q1', text: 'Links?', username: 'ann', timestamp: new Date().toISOString() },
    ]
    await c.ok('inbox.sync')
    const t = (await c.ok('inbox.threads', { channels: ['threads'] })).threads.find(
      (x: any) => x.snippet === 'Links?',
    )
    up.clear()
    const links = Array.from({ length: 6 }, (_, i) => `https://example.com/${i}`).join(' ')
    // A post with six links is refused first ("takes at most 5"); a reply is a post on Threads too.
    const r = await c.call('inbox.reply', { key: t.key, text: links })
    expect(r.status).toBe(400)
    expect(r.error?.message).toBe('The reply has 6 links; Threads takes at most 5.')
    expect(up.find((x) => x.host === 'graph.threads.net' && x.method === 'POST')).toHaveLength(0)
  })
})

describe('phone notifications', () => {
  test('one new reply found by two Check nows at once buzzes the phone once', async () => {
    const up = startUpstream()
    const at = new Date().toISOString()
    up.state.bskyNotifications = [
      {
        uri: 'at://did:plc:ann/app.bsky.feed.post/n1',
        cid: 'nc1',
        reason: 'reply',
        indexedAt: at,
        author: { did: 'did:plc:ann', handle: 'ann.bsky.social', displayName: 'Ann' },
        record: { text: 'Hello!', createdAt: at },
      },
    ]
    const s = await startServer({ upstream: up.url, env: { WINGPOST_FIRST_RUN_MS: '600000' } })
    try {
      const c = await signIn(s, 'full', 'Laptop')
      const phone = phoneKeys()
      await c.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
      await c.ok('channels.add', { platform: 'bluesky' })
      await c.ok('channels.saveKeys', {
        id: 'bluesky',
        keys: { handle: 'me.bsky.social', appPassword: 'app-pass-1234' },
      })
      up.clear()
      // Bluesky takes a moment, so all three are waiting for it at once.
      up.fail.listNotifications = {
        status: 200,
        body: { notifications: up.state.bskyNotifications },
        hangMs: 1500,
      }
      // Check now pressed on the laptop and on the phone at the same moment.
      const got = await Promise.all([c.ok('inbox.sync'), c.ok('inbox.sync'), c.ok('inbox.sync')])
      // Only one check went to Bluesky: the others waited for it.
      expect(up.find((x) => x.path.endsWith('listNotifications')).length).toBe(1)
      expect(got.some((r: any) => r.added === 1)).toBe(true)
      await until(async () => up.find((x) => x.path === '/phone').length > 0)
      await Bun.sleep(1500)
      expect(up.find((x) => x.path === '/phone')).toHaveLength(1)
    } finally {
      await s.stop()
      void up.stop()
    }
  })

  test('tapping "2 posts failed" opens the failed posts', async () => {
    const up = startUpstream()
    const s = await startServer({ upstream: up.url })
    try {
      const c = await signIn(s, 'full', 'Laptop')
      await connectAll(c)
      const phone = phoneKeys()
      await c.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
      up.fail['api.x.com/2/tweets'] = {
        status: 403,
        body: { detail: 'No' },
        method: 'POST',
        times: 2,
      }
      up.clear()
      const [a, b] = await Promise.all([
        c.ok('posts.save', { channels: ['x'], text: 'First to fail', action: 'now' }),
        c.ok('posts.save', { channels: ['x'], text: 'Second to fail', action: 'now' }),
      ])
      await waitForPost(c, a.id, 'failed')
      await waitForPost(c, b.id, 'failed')
      const sent = await until(async () => {
        const x = up.find((x) => x.path === '/phone')
        return x.length > 0 && x
      })
      const msg = phone.read(sent[0].body)
      expect(msg.title).toBe('2 posts failed')
      // The Queue opens on its Failed list, where both are, not on what is scheduled.
      expect(msg.url).toBe(`${s.base}queue?filter=failed`)
    } finally {
      await s.stop()
      void up.stop()
    }
  })
})

describe('X replies and credits', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Awaited<ReturnType<typeof signIn>>

  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  test('your own X post that names your account is not shown in the Inbox as a reply to you', async () => {
    const now = new Date().toISOString()
    // X lists every post that names the account, its own too ("Follow @me_x for more").
    up.state.xMentions = [
      {
        id: 'self1',
        text: 'New tips every day. Follow @me_x for more',
        author_id: '42',
        conversation_id: 'self1',
        created_at: now,
      },
    ]
    try {
      expect((await c.ok('inbox.sync')).added).toBe(0)
      const { threads } = await c.ok('inbox.threads', {})
      expect(threads.filter((t: any) => t.snippet.includes('Follow @me_x'))).toEqual([])
      expect((await c.ok('state')).unread).toBe(0)
    } finally {
      up.state.xMentions = []
    }
  })

  test('after the X credits run out and a Test works again, every account on that X app is checked for replies', async () => {
    // A second account on the same X app, signed in with X.
    await c.ok('channels.add', { platform: 'x', app: 'x' })
    await signInOn(c, 'x-2', 'x', 'code-2')
    up.state.xMentions = []
    // The credits belong to the X app (the developer account), so both its accounts find them used up.
    up.fail['api.x.com/2/users/4'] = { status: 402, body: { title: 'CreditsDepleted' }, times: 2 }
    try {
      expect((await c.ok('inbox.sync')).failed.toSorted()).toEqual(['X (@me_x)', 'X (@second_x)'])
    } finally {
      delete up.fail['api.x.com/2/users/4']
    }
    // The person adds credits, and Test on one account shows X answers again.
    expect((await c.ok('channels.test', { id: 'x' })).ok).toBe(true)
    up.clear()
    // Check now asks X for both accounts, not "X (@second_x) was not checked" for 6 more hours.
    expect((await c.ok('inbox.sync')).failed).toEqual([])
    expect(up.find((x) => x.path.endsWith('/mentions'))).toHaveLength(2)
  })
})

describe('replies sent once, to everyone in the conversation', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Awaited<ReturnType<typeof signIn>>

  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    c = await signIn(s, 'full', 'Laptop')
    await connectMastodon(c)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  const posted = async (text: string) => {
    const p = await c.ok('posts.save', { channels: ['mastodon'], text, action: 'now' })
    return (await waitForPost(c, p.id, 'published')).targets[0].remoteId as string
  }
  const person = (id: string, name: string) => ({
    id,
    username: name.toLowerCase(),
    acct: `${name.toLowerCase()}@other.example`,
    display_name: name,
  })
  const keyOf = async (author: string) =>
    (await c.ok('inbox.threads', { channels: ['mastodon'] })).threads.find(
      (x: any) => x.author === author,
    ).key
  const statusesSent = () => up.find((x) => x.path === '/api/v1/statuses' && x.method === 'POST')

  describe('answering a reply', () => {
    test('a reply sent again by an agent that lost the answer goes out once, also when a new message came in meanwhile', async () => {
      const id = await posted('Retry me')
      const eve = person('21', 'Eve')
      const mention = (n: string, text: string, ago = 0) => ({
        id: `n-${n}`,
        type: 'mention',
        created_at: new Date(Date.now() - ago).toISOString(),
        account: eve,
        status: { id: n, in_reply_to_id: id, content: `<p>${text}</p>`, visibility: 'public' },
      })
      up.state.mastoNotifications = [mention('e1', 'Does it ship worldwide?', 60_000)]
      await c.ok('inbox.sync')
      const key = await keyOf('Eve')
      const onScreen = await c.ok('inbox.thread', { key })
      up.clear()
      await c.ok('inbox.reply', { key, text: 'Yes, everywhere.', seen: onScreen.latest })
      // Eve writes again, and the background check brings it in before the agent tries again.
      up.state.mastoNotifications.unshift(mention('e2', 'Great, ordering now'))
      expect((await c.ok('inbox.sync')).added).toBe(1)
      // The agent never saw the answer to its first call: it sends the same reply to the same message.
      await c.ok('inbox.reply', { key, text: 'Yes, everywhere.', seen: onScreen.latest })
      expect(statusesSent().map((x) => x.body.in_reply_to_id)).toEqual(['e1'])
      const mine = (await c.ok('inbox.thread', { key })).messages.filter((m: any) => m.mine)
      expect(mine).toHaveLength(1)
    })
  })

  describe('Mastodon', () => {
    test('a reply to a private message with several people reaches all of them', async () => {
      const fay = person('22', 'Fay')
      up.state.mastoNotifications = [
        {
          id: 'n-f1',
          type: 'mention',
          created_at: new Date().toISOString(),
          account: fay,
          status: {
            id: 'f1',
            in_reply_to_id: null,
            content: '<p>@me @gus Lunch on Friday?</p>',
            visibility: 'direct',
            mentions: [
              { id: '101', username: 'me', acct: 'me' },
              { id: '23', username: 'gus', acct: 'gus@third.example' },
            ],
          },
        },
      ]
      await c.ok('inbox.sync')
      up.clear()
      await c.ok('inbox.reply', { key: await keyOf('Fay'), text: 'Count me in' })
      const body = statusesSent()[0].body
      expect(body.visibility).toBe('direct')
      // Mastodon shows a direct message only to those it names: Gus must be named too.
      expect(body.status).toContain('@gus@third.example')
      expect(body.status).toContain('@fay@other.example')
      expect(body.status).not.toContain('@me ')
    })

    test('two people of the same name on different servers are both named, once each', async () => {
      up.state.mastoNotifications = [
        {
          id: 'n-l1',
          type: 'mention',
          created_at: new Date().toISOString(),
          // Lou is on your own server; the other Lou is not.
          account: { id: '31', username: 'lou', acct: 'lou', display_name: 'Lou' },
          status: {
            id: 'l1',
            in_reply_to_id: null,
            content: '<p>@me @lou Meet my namesake</p>',
            visibility: 'public',
            mentions: [
              { id: '101', username: 'me', acct: 'me' },
              { id: '32', username: 'lou', acct: 'lou@third.example' },
            ],
          },
        },
      ]
      await c.ok('inbox.sync')
      const key = await keyOf('Lou')
      up.clear()
      await c.ok('inbox.reply', { key, text: 'Hi both' })
      // The other Lou, named in full, does not stand for yours.
      await c.ok('inbox.reply', { key, text: '@lou@third.example hi' })
      // Yours, named in full, is named once.
      await c.ok('inbox.reply', { key, text: '@lou@social.example hi' })
      expect(statusesSent().map((x) => x.body.status)).toEqual([
        '@lou @lou@third.example Hi both',
        '@lou @lou@third.example hi',
        '@lou@third.example @lou@social.example hi',
      ])
    })
  })
})

describe('Instagram and Threads replies when something is off', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Awaited<ReturnType<typeof signIn>>

  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    c = await signIn(s, 'full', 'Laptop')
    await connectInstagram(c)
    await connectThreads(c)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  describe('Instagram inbox', () => {
    test('an answer under an older comment on a busy Instagram post arrives, even after a new comment came in just before the last check', async () => {
      const img = await uploadPng(c)
      await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
      let id: string
      try {
        const p = await c.ok('posts.save', {
          channels: ['instagram'],
          text: 'Busy post',
          media: [{ id: img.id }],
          action: 'now',
        })
        id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
      } finally {
        await c.ok('settings.savePublicUrl', { url: s.base })
      }
      // 60 comments from two days ago: more than one page of 50.
      const days = new Date(Date.now() - 2 * 86400_000).toISOString()
      up.state.igComments[id] = Array.from({ length: 60 }, (_, i) => ({
        id: `old${i}`,
        text: `Old ${i}`,
        username: `fan${i}`,
        timestamp: days,
      }))
      await c.ok('inbox.sync')
      // A new comment comes in, and the inbox is checked.
      up.state.igComments[id].unshift({
        id: 'fresh1',
        text: 'Just found this',
        username: 'gia',
        timestamp: new Date().toISOString(),
      })
      expect(await c.ok('inbox.sync')).toMatchObject({ added: 1, failed: [] })
      // Then someone answers under the oldest comment, on the second page.
      up.state.igComments[id].at(-1).replies = {
        data: [
          { id: 'late1', text: 'Any news?', username: 'hal', timestamp: new Date().toISOString() },
        ],
      }
      expect(await c.ok('inbox.sync')).toMatchObject({ added: 1, failed: [] })
      const hal = (await c.ok('inbox.threads', { channels: ['instagram'] })).threads.find(
        (x: any) => x.author === 'hal',
      )
      expect(hal?.snippet).toBe('Any news?')
    })
  })

  describe('Threads', () => {
    test('a Threads reply Threads refused before anything went out says it failed, not that it may be out', async () => {
      const p = await c.ok('posts.save', { channels: ['threads'], text: 'Ask me', action: 'now' })
      const id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
      up.state.thReplies[id] = [
        { id: 'q1', text: 'A question', username: 'ivy', timestamp: new Date().toISOString() },
      ]
      await c.ok('inbox.sync')
      const t = (await c.ok('inbox.threads', { channels: ['threads'] })).threads.find(
        (x: any) => x.author === 'ivy',
      )
      // Meta's "unexpected error" on the draft (the container): nothing was published.
      up.fail['graph.threads.net/v1.0/77/threads'] = {
        status: 500,
        method: 'POST',
        body: { error: { message: 'An unexpected error has occurred.', code: 2 } },
        times: 1,
      }
      try {
        up.clear()
        const err = await c.err('inbox.reply', { key: t.key, text: 'Here is the answer' })
        expect(up.find((x) => x.path === '/v1.0/77/threads_publish')).toHaveLength(0)
        expect(err).not.toContain('Not sure')
      } finally {
        delete up.fail['graph.threads.net/v1.0/77/threads']
      }
    })

    test('a Threads reply that went out though Threads answered with an error counts as sent', async () => {
      const p = await c.ok('posts.save', { channels: ['threads'], text: 'Ask on', action: 'now' })
      const id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
      up.state.thReplies[id] = [
        { id: 'q2', text: 'And this?', username: 'jon', timestamp: new Date().toISOString() },
      ]
      await c.ok('inbox.sync')
      const t = (await c.ok('inbox.threads', { channels: ['threads'] })).threads.find(
        (x: any) => x.author === 'jon',
      )
      up.fail['graph.threads.net/v1.0/77/threads_publish'] = {
        status: 500,
        body: { error: { message: 'An unexpected error has occurred.', code: 2 } },
        times: 1,
        done: true,
      }
      up.clear()
      await Bun.sleep(1000) // not in the same second as the post
      await c.ok('inbox.reply', { key: t.key, text: 'Yes, this too' })
      expect(up.find((x) => x.path === '/v1.0/77/threads_publish')).toHaveLength(1)
    })
  })
})

describe('analytics after picking another Facebook Page and back', () => {
  /** A server of its own, with every channel connected (Facebook posting as My Page). */
  async function fresh(setup?: (up: ReturnType<typeof startUpstream>) => void) {
    const up = startUpstream()
    setup?.(up)
    const s = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    const c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    return { up, c, stop: async () => (await s.stop(), void up.stop()) }
  }

  test("a Facebook Page's posts still show in Analytics after picking another Page and back", async () => {
    const { c, stop } = await fresh()
    try {
      const p = await c.ok('posts.save', { channels: ['facebook'], text: 'Hello', action: 'now' })
      await waitForPost(c, p.id, 'published')
      const posts = async () =>
        (await c.ok('analytics.report', { days: 7, channels: ['facebook'] })).byChannel.find(
          (x: any) => x.id === 'facebook',
        ).posts
      expect(await posts()).toBe(1)
      await c.ok('channels.choose', { id: 'facebook', accountId: '777' })
      expect(await posts()).toBe(0) // Side Page has posted nothing
      await c.ok('channels.choose', { id: 'facebook', accountId: '555' })
      // My Page again: its post is its own.
      expect(await posts()).toBe(1)
    } finally {
      await stop()
    }
  })
})

describe('analytics with LinkedIn', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Awaited<ReturnType<typeof signIn>>
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    await connectLinkedIn(c)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  test('Analytics counts the likes of a LinkedIn post, and says LinkedIn has no impressions', async () => {
    const p = await c.ok('posts.save', { channels: ['linkedin'], text: 'Like me', action: 'now' })
    await waitForPost(c, p.id, 'published')
    const r = await c.ok('analytics.report', { days: 7 })
    expect(r.top).toMatchObject([{ channels: ['linkedin'], engagements: 7 }])
    expect([r.noImpressions, r.noNumbers, r.failed]).toEqual([['LinkedIn'], [], []])
  })

  test('where LinkedIn does not let the app read them, it is left out quietly, and not asked again until you reconnect', async () => {
    up.fail['api.linkedin.com/rest/reactions/'] = {
      status: 403,
      body: { status: 403, code: 'ACCESS_DENIED', message: 'Not enough permissions to access' },
    }
    const p = await c.ok('posts.save', {
      channels: ['linkedin', 'bluesky'],
      text: 'Numbers please',
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    const look = async () => {
      const db = serverDb(s)
      db.run('UPDATE metrics SET fetched_at = ?', [Date.now() - 3600_000])
      db.close()
      up.clear()
      const r = await c.ok('analytics.report', { days: 7 })
      return { ...r, asked: up.find((x) => x.path.includes('/rest/reactions/')).length > 0 }
    }
    // Listed as having none, not as a failure ("Numbers from LinkedIn could not be fetched: ").
    expect(await look()).toMatchObject({ asked: true, noNumbers: ['LinkedIn'], failed: [] })
    expect(await look()).toMatchObject({ asked: false, noNumbers: ['LinkedIn'], failed: [] })
    delete up.fail['api.linkedin.com/rest/reactions/']
    await connectLinkedIn(c)
    expect(await look()).toMatchObject({ asked: true, noNumbers: [], failed: [] })
  })
})

describe('Bluesky replies with links', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Awaited<ReturnType<typeof signIn>>
  let root: string

  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    const p = await c.ok('posts.save', { channels: ['bluesky'], text: 'Launch day', action: 'now' })
    const post = await waitForPost(c, p.id, 'published')
    root = post.targets.find((t: any) => t.channelId === 'bluesky').remoteId
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  test('a Bluesky reply with long links shows their whole addresses in the inbox', async () => {
    // bsky.app posts a long link shortened in the text ("example.com/docs/getting-..."), with the
    // whole address only in its link facet, as Wingpost itself does when it posts.
    const full = 'https://example.com/docs/getting-started-with-wingpost?ref=bsky'
    const other = 'https://example.org/a-second-guide/for-later'
    const text = 'Try example.com/docs/getti... or example.org/a-second-g... – both helped'
    const link = (shown: string, uri: string) => {
      const byteStart = text.indexOf(shown)
      return {
        index: { byteStart, byteEnd: byteStart + shown.length },
        features: [{ $type: 'app.bsky.richtext.facet#link', uri }],
      }
    }
    const now = new Date().toISOString()
    up.state.bskyNotifications = [
      {
        uri: 'at://did:plc:ann/app.bsky.feed.post/l1',
        cid: 'lc1',
        reason: 'reply',
        indexedAt: now,
        author: { did: 'did:plc:ann', handle: 'ann.bsky.social', displayName: 'Ann' },
        record: {
          text,
          createdAt: now,
          facets: [
            link('example.com/docs/getti...', full),
            link('example.org/a-second-g...', other),
            // Another app can write a place that is not in the text.
            { ...link('both', other), index: { byteStart: 60, byteEnd: 900 } },
            { ...link('both', other), index: { byteStart: -4, byteEnd: 3 } },
          ],
          reply: { root: { uri: root, cid: 'cid1' }, parent: { uri: root, cid: 'cid1' } },
        },
      },
    ]
    await c.ok('inbox.sync')
    const ann = (await c.ok('inbox.threads', { channels: ['bluesky'] })).threads.find(
      (t: any) => t.author === 'Ann',
    )
    // The person can only follow the link if its address is there: "example.com/docs/getti..." leads nowhere.
    expect(ann.snippet).toBe(`Try ${full} or ${other} – both helped`)
  })
})

describe('a reply hidden on Threads', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Awaited<ReturnType<typeof signIn>>

  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url, env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '1000' } })
    c = await signIn(s, 'full', 'Laptop')
    await connectThreads(c)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  test('a reply hidden on Threads does not show up in the inbox, and one of somebody you restricted there is under Done', async () => {
    const p = await c.ok('posts.save', { channels: ['threads'], text: 'Hide test', action: 'now' })
    const id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    const at = new Date().toISOString()
    // The owner hid this reply on Threads (spam): Threads still lists it to the owner, marked hidden.
    up.state.thReplies[id] = [
      { id: 'ok1', text: 'Nice post', username: 'kim', timestamp: at, hide_status: 'NOT_HUSHED' },
      {
        id: 'spam1',
        text: 'Buy followers at spam.example',
        username: 'spammer',
        timestamp: at,
        hide_status: 'HIDDEN',
      },
      { id: 'r1', text: 'Me again', username: 'pest', timestamp: at, hide_status: 'RESTRICTED' },
    ]
    expect((await c.ok('inbox.sync')).added).toBe(1)
    const shown = async (filter: string) =>
      (await c.ok('inbox.threads', { channels: ['threads'], filter })).threads.map(
        (t: any) => t.snippet,
      )
    expect(await shown('all')).toEqual(['Nice post'])
    expect(await shown('done')).toEqual(['Me again'])
  })
})

describe('comments hidden on Facebook and Instagram', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Awaited<ReturnType<typeof signIn>>
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  test('a Facebook comment hidden on the Page stays out of the inbox', async () => {
    const at = new Date().toISOString()
    up.state.fbComments = [
      {
        id: '555_1_h1',
        from: { id: '81', name: 'Spammer' },
        message: 'Cheap followers',
        created_time: at,
        is_hidden: true,
      },
      { id: '555_1_h2', from: { id: '82', name: 'Hana' }, message: 'Nice one', created_time: at },
    ]
    await c.ok('inbox.sync')
    const authors = (await c.ok('inbox.threads', { channels: ['facebook'] })).threads.map(
      (t: any) => t.author,
    )
    expect(authors).toEqual(['Hana'])
  })

  test('what people say under one photo of several on Facebook arrives, looked for once an hour', async () => {
    const say = (id: string, name: string, min: number) => ({
      id,
      from: { id: `9${id}`, name },
      message: `${name} on the photo`,
      created_time: new Date(Date.now() - min * 60_000).toISOString(),
    })
    const lookedAt = (min: number) => {
      const db = serverDb(s)
      const at = Date.now() - min * 60_000
      db.run(
        `UPDATE settings SET value = json_set(value, '$.photosAt', ${at}) WHERE key = 'memo:facebook'`,
      )
      db.close()
    }
    const from = async () =>
      (await c.ok('inbox.threads', { channels: ['facebook'] })).threads.map((t: any) => t.author)
    await c.ok('inbox.sync')
    lookedAt(70)
    up.state.fbAlbum = { ph1: [], ph2: [say('k1', 'Kim', 50)] }
    await c.ok('inbox.sync')
    expect(await from()).toContain('Kim')
    const { threads } = await c.ok('inbox.threads', { channels: ['facebook'] })
    up.clear()
    await c.ok('inbox.reply', {
      key: threads.find((t: any) => t.author === 'Kim').key,
      text: 'Thank you',
    })
    expect(up.find((x) => x.method === 'POST').map((x) => x.path)).toEqual(['/v25.0/k1/comments'])

    up.state.fbAlbum.ph1.push(say('k2', 'Lou', 1))
    await c.ok('inbox.sync')
    expect(await from()).not.toContain('Lou')
    lookedAt(61)
    await c.ok('inbox.sync')
    expect(await from()).toContain('Lou')
    up.state.fbAlbum = {}
  })

  test('an Instagram comment hidden on Instagram stays out of the inbox', async () => {
    await connectInstagram(c)
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    let id: string
    try {
      const p = await c.ok('posts.save', {
        channels: ['instagram'],
        text: 'Hidden ones',
        media: [{ id: (await uploadPng(c)).id }],
        action: 'now',
      })
      id = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    } finally {
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
    const at = new Date().toISOString()
    up.state.igComments[id] = [
      { id: 'h2', text: 'Love it', username: 'ivy', timestamp: at },
      { id: 'h1', text: 'Cheap followers', username: 'spam.bot', timestamp: at, hidden: true },
    ]
    await c.ok('inbox.sync')
    const authors = (await c.ok('inbox.threads', { channels: ['instagram'] })).threads.map(
      (t: any) => t.author,
    )
    expect(authors).toEqual(['ivy'])
  })
})

describe('channels through Zernio', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Client
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    c = await signIn(s)
    await connectZernio(c, 'zernio-linkedin')
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  test('comments come into the inbox with their post, an answer goes back, and analytics shows the numbers', async () => {
    const p = await c.ok('posts.save', {
      channels: ['zernio-linkedin'],
      text: 'Via Zernio',
      action: 'now',
    })
    const out = (await waitForPost(c, p.id, 'published')).targets[0]
    const at = new Date().toISOString()
    const from = (name: string, isOwner = false) => ({ id: name, name, username: null, isOwner })
    up.state.zComments[out.remoteId] = [
      {
        id: `zl1:${out.remoteId}:c1`,
        message: 'Nice one',
        createdTime: at,
        from: from('Lena'),
        replies: [
          // Your own answer is not a new message.
          {
            id: `zl1:${out.remoteId}:c2`,
            message: 'Thanks',
            createdTime: at,
            from: from('Me', true),
            replies: [],
          },
        ],
      },
      // Hidden as spam: left out.
      {
        id: `zl1:${out.remoteId}:c3`,
        message: 'Buy now',
        createdTime: at,
        isHidden: true,
        from: from('Spam'),
        replies: [],
      },
    ]
    expect(await c.ok('inbox.sync')).toEqual({ added: 1, failed: [], off: [] })
    const [th] = (await c.ok('inbox.threads', {})).threads
    expect(th).toMatchObject({
      author: 'Lena',
      snippet: 'Thanks',
      mine: true,
      unread: false,
      postText: 'Via Zernio',
    })
    up.clear()
    // It may be out: you are told to look, and sent again it goes.
    up.state.zUnsure = 1
    expect(await c.err('inbox.reply', { key: th.key, text: 'Glad you like it' })).toContain(
      'Not sure LinkedIn via Zernio got the reply.',
    )
    await c.ok('inbox.reply', { key: th.key, text: 'Glad you like it' })
    const [sent] = up.find((x) => x.path.endsWith('/replies'))
    expect(sent.path).toBe(`/v2/comments/${encodeURIComponent(`zl1:${out.remoteId}:c1`)}/replies`)
    expect(sent.body).toEqual({ text: 'Glad you like it' })

    // Done, then Lena writes again: it is open again. An answer sent twice at once goes out once.
    await c.ok('inbox.setDone', { key: th.key, done: true })
    expect((await c.ok('inbox.threads', {})).threads).toEqual([])
    up.state.zComments[out.remoteId].push({
      id: `zl1:${out.remoteId}:c4`,
      message: 'One more thing',
      createdTime: new Date().toISOString(),
      from: from('Lena'),
      replies: [],
    })
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 1 })
    const [open] = (await c.ok('inbox.threads', {})).threads
    expect(open).toMatchObject({ key: th.key, snippet: 'One more thing', done: false })
    up.clear()
    up.fail['/replies'] = { status: 200, body: {}, lost: true, hangMs: 500 }
    const both = await Promise.all(
      [1, 2].map(() => c.call('inbox.reply', { key: th.key, text: 'Go on' })),
    )
    const codes = both.map((r) => r.status).toSorted((x, y) => x - y)
    expect(codes).toEqual([200, 409])
    expect(up.find((x) => x.path.endsWith('/replies'))).toHaveLength(1)

    up.state.zMetrics[out.remoteId] = {
      impressions: 120,
      likes: 9,
      comments: 2,
      shares: 1,
      saves: 3,
      clicks: 4,
      averageWatchTime: 4500,
      skipRate: 20.5,
    }
    const r = await c.ok('analytics.report', { days: 7, all: true })
    expect(r.each[0]).toMatchObject({ watchedSeconds: 4.5, skippedPercent: 20.5 })
    expect(r.kpis.current).toMatchObject({ impressions: 120, engagements: 19 })
    expect(r.byChannel[0]).toMatchObject({ id: 'zernio-linkedin', impressions: 120 })
    // Asked by the network's own post id.
    expect(up.find((x) => x.path === '/v2/metrics/posts')[0].query).toEqual({
      platformPostId: out.remoteId,
      limit: '100',
    })

    // Zernio is still reading the network again: the last numbers stay, not zeros.
    up.state.zMetrics[out.remoteId] = 'pending'
    const db = serverDb(s)
    db.run('UPDATE metrics SET fetched_at = 0')
    db.close()
    up.clear()
    expect((await c.ok('analytics.report', { days: 7 })).kpis.current.impressions).toBe(120)
    expect(up.find((x) => x.path === '/v2/metrics/posts')).toHaveLength(1)

    // A busy month: every post has its numbers, not only the first page of them.
    const month = serverDb(s)
    const copy = (table: string, where: string, change: (i: number) => object) => {
      const row = month.query<any, []>(`SELECT * FROM ${table} WHERE ${where}`).get()
      for (let i = 0; i < 70; i++) {
        const now: Record<string, any> = { ...row, ...change(i) }
        const keys = Object.keys(now)
        month
          .query(`INSERT INTO ${table} (${keys.join()}) VALUES (${keys.map(() => '?').join()})`)
          .run(...Object.values<any>(now))
      }
    }
    copy('posts', `id = '${p.id}'`, (i) => ({ id: `busy-${i}`, save_key: null }))
    copy('post_targets', `post_id = '${p.id}'`, (i) => {
      up.state.zMetrics[`urn:busy:${i}`] = { impressions: 1 }
      return { post_id: `busy-${i}`, remote_id: `urn:busy:${i}` }
    })
    month.close()
    expect((await c.ok('analytics.report', { days: 7 })).kpis.current.impressions).toBe(190)
    const gone = serverDb(s)
    gone.run("DELETE FROM post_targets WHERE post_id LIKE 'busy-%'")
    gone.run("DELETE FROM metrics WHERE post_id LIKE 'busy-%'")
    gone.run("DELETE FROM posts WHERE id LIKE 'busy-%'")
    gone.close()
  })

  test('every reply under a busy comment comes in, not only the few sent with it', async () => {
    const reply = (n: number) => ({
      id: `zl1:busy:r${n}`,
      message: `Reply ${n}`,
      createdTime: new Date().toISOString(),
      from: { id: `fan${n}`, name: `Fan ${n}`, username: null, isOwner: false },
      replies: [],
    })
    up.state.zComments = {
      busy: [
        {
          ...reply(0),
          replies: [reply(1)],
          repliesHasMore: true,
          allReplies: [reply(1), reply(2), reply(3)],
        },
      ],
    }
    expect(await c.ok('inbox.sync')).toEqual({ added: 4, failed: [], off: [] })
  })

  test('all of a long list of comments through Zernio comes in, with the replies under each', async () => {
    const at = new Date().toISOString()
    const say = (id: string, replies: any[] = []) => ({
      id: `zl1:long:${id}`,
      message: `Comment ${id}`,
      createdTime: at,
      from: { id: `long-${id}`, name: null, username: `long.${id}`, isOwner: false },
      replies,
    })
    const list = Array.from({ length: 620 }, (_, n) => say(`c${n}`))
    list[619] = say('last', [say('under')])
    up.state.zComments = { long: list }
    expect(await c.ok('inbox.sync')).toEqual({ added: 621, failed: [], off: [] })
    const { threads } = await c.ok('inbox.threads', { q: 'Comment under' })
    // Someone with no name shown goes by their handle.
    expect(threads.map((t: any) => t.author)).toEqual(['long.under'])
  })

  test('comments Zernio could not read are not taken for no new replies', async () => {
    up.state.zUnread = true
    expect(await c.ok('inbox.sync')).toEqual({
      added: 0,
      failed: ['LinkedIn via Zernio'],
      off: [],
    })
    const channels = await c.ok<any[]>('channels.list')
    expect(channels.find((x) => x.id === 'zernio-linkedin').inboxError).toBe(
      'Zernio could not read the LinkedIn comments: X took too long. Wingpost will look again.',
    )
    up.state.zUnread = false
  })

  test('an answer to someone who replied under a comment names them, as it lands under that comment', async () => {
    await c.ok('channels.add', { platform: 'zernio-instagram', app: 'zernio' })
    await c.ok('channels.test', { id: 'zernio-instagram' })
    const say = (id: string, who: object, replies: any[] = []) => ({
      id,
      message: `Hello ${id}`,
      createdTime: new Date().toISOString(),
      from: { id, isOwner: false, name: null, username: null, ...who },
      replies,
    })
    up.state.zComments = {
      nested: [say('top', { name: 'Ann' }, [say('under', { name: 'Bo Lind', username: 'bo.l' })])],
    }
    await c.ok('inbox.sync')
    const { threads } = await c.ok('inbox.threads', { q: 'Hello under' })
    const answer = async (channel: string) => {
      const { key } = threads.find((t: any) => t.channelId === channel)
      const { mention } = await c.ok('inbox.thread', { key })
      up.clear()
      await c.ok('inbox.reply', { key, text: 'Thanks' })
      const [sent] = up.find((x) => x.path.endsWith('/replies'))
      expect(sent.path).toBe('/v2/comments/under/replies')
      return [mention, sent.body]
    }
    expect(await answer('zernio-instagram')).toEqual(['@bo.l', { text: '@bo.l Thanks' }])
    expect(await answer('zernio-linkedin')).toEqual([null, { text: 'Thanks', mentionAuthor: true }])
    await c.ok('channels.remove', { id: 'zernio-instagram' })
  })

  test('X replies and numbers that are still off in Zernio say where to turn them on', async () => {
    await c.ok('channels.add', { platform: 'zernio-x', app: 'zernio' })
    await c.ok('channels.test', { id: 'zernio-x' })
    const post = { channels: ['zernio-x'], text: 'Any numbers?', action: 'now' }
    const { id } = await c.ok('posts.save', post)
    await waitForPost(c, id, 'published')
    up.state.zOff = true
    const how = 'as X bills each read. Turn it on in the X settings of this account there.'
    await c.ok('inbox.sync')
    const channels = await c.ok<any[]>('channels.list')
    expect(channels.find((x) => x.id === 'zernio-x').inboxError).toBe(
      `The X inbox is off in Zernio, ${how}`,
    )
    const { failed } = await c.ok('analytics.report', { days: 7 })
    expect(failed).toEqual([
      { name: 'X via Zernio', error: `X analytics is off in Zernio, ${how}` },
    ])
    up.state.zOff = false
  })
})

describe('comments on older posts', () => {
  let s: Server
  let up: ReturnType<typeof startUpstream>
  let c: Client
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    c = await signIn(s)
    await connectAll(c)
    await connectInstagram(c)
    await connectThreads(c)
    await connectZernio(c, 'zernio-linkedin')
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  test('a comment on a post with 60 newer ones still arrives', async () => {
    const ids = (word: string) => Array.from({ length: 60 }, (_, i) => `${word}${i}`)
    const at = () => new Date().toISOString()
    const days = new Date(Date.now() - 20 * 86400_000).toISOString()
    // Each post has a comment from long ago.
    up.state.fbOlder = Object.fromEntries(
      ids('555_old').map((id) => [
        id,
        [{ id: `${id}_1`, from: { id: '81', name: 'Hana' }, message: 'Nice', created_time: days }],
      ]),
    )
    const said = (id: string, timestamp: string) => ({
      id,
      text: 'Nice',
      username: 'bea',
      timestamp,
    })
    const zSaid = (id: string, name: string, createdTime: string) => ({
      id: `zl1:${id}`,
      message: 'Nice',
      createdTime,
      from: { id: name, name, username: null, isOwner: false },
      replies: [],
    })
    for (const id of ids('ig')) {
      up.state.igPosts.push({ id, container: '', at: Date.now() })
      up.state.igComments[id] = [said(`${id}c`, days)]
    }
    for (const id of ids('th')) {
      up.state.thPosts.push({ id, container: '', at: Date.now() })
      up.state.thReplies[id] = [said(`${id}c`, days)]
    }
    // Someone else's post that you reposted: what people answer there is not for you.
    up.state.thPosts.unshift({ id: 'th-theirs', container: 'reposted', at: Date.now() })
    up.state.thReplies['th-theirs'] = [{ ...said('theirs', at()), username: 'not.for.you' }]
    // Zernio lists only posts that have comments: the last one has none yet.
    for (const id of ids('z').slice(0, -1)) up.state.zComments[id] = [zSaid(`${id}c`, 'Old', days)]
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 0, failed: [] })

    const last = { from: { id: '82', name: 'Ola' }, message: 'Still on sale?', created_time: at() }
    up.state.fbOlder['555_old59'].push({ id: '555_old59_2', ...last })
    up.state.igComments.ig59.unshift({ ...said('ig59d', at()), username: 'ivy' })
    // Written well before its turn comes.
    const earlier = new Date(Date.now() - 30 * 60_000).toISOString()
    up.state.thReplies.th59.push({ ...said('th59d', earlier), username: 'tom' })
    up.state.zComments.z59 = [zSaid('z59d', 'Zoe', at())]
    up.clear()
    const authors = async () =>
      (await c.ok('inbox.threads', {})).threads.map((t: any) => t.author).toSorted()
    expect(await c.ok('inbox.sync')).toMatchObject({ failed: [] })
    expect(await authors()).toEqual(expect.arrayContaining(['Ola', 'Zoe', 'ivy']))
    // Of the older posts, only the one with something new is read.
    expect(up.find((x) => /555_old\d+\/comments$/.test(x.path))).toHaveLength(1)
    expect(up.find((x) => /\/ig\d+\/comments$/.test(x.path))).toHaveLength(11)

    // Threads does not tell which one: they take turns, 10 at each check.
    for (let n = 0; n < 5; n++) await c.ok('inbox.sync')
    expect(await authors()).toEqual(['Ola', 'Zoe', 'ivy', 'tom'])

    // Answered on LinkedIn itself, which its count of comments leaves out.
    up.state.zComments.z59[0].replies.push({
      ...zSaid('z59e', 'Me', at()),
      message: 'It is',
      from: { id: 'me', name: 'Me', username: null, isOwner: true },
    })
    for (let n = 0; n < 5; n++) await c.ok('inbox.sync')
    const { threads } = await c.ok('inbox.threads', {})
    const { key } = threads.find((t: any) => t.author === 'Zoe')
    expect((await c.ok('inbox.thread', { key })).messages.map((m: any) => m.text)).toEqual([
      'Nice',
      'It is',
    ])

    // Facebook would not count for a while: what was written then is read once it does.
    const db = serverDb(s)
    const { value } = db
      .query<any, []>("SELECT value FROM settings WHERE key = 'memo:facebook'")
      .get()
    const memo = JSON.parse(value)
    memo.at -= 3600_000
    db.run("UPDATE settings SET value = ? WHERE key = 'memo:facebook'", [JSON.stringify(memo)])
    db.close()
    const uma = { from: { id: '83', name: 'Uma' }, message: 'Hello?', created_time: earlier }
    up.state.fbOlder['555_old58'].push({ id: '555_old58_2', ...uma })
    up.fail['/555/feed'] = { status: 500, body: {}, after: 1, times: 1 }
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 0, failed: [] })
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 1, failed: [] })
    expect(await authors()).toContain('Uma')
  })
})
