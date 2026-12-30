// A comment answered in Instagram's or Bluesky's own app is answered in the Inbox too.
import { afterAll, beforeAll, expect, test } from 'bun:test'

import {
  type Client,
  connectAll,
  connectInstagram,
  connectMastodon,
  connectThreads,
  mcpClient,
  type Server,
  signIn,
  startServer,
} from './harness'
import { startUpstream } from './upstream'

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
  await connectMastodon(c)
})
afterAll(async () => {
  await s.stop()
  void up.stop()
})

const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString()
const of = async (channel: string) => (await c.ok('inbox.threads', { channels: [channel] })).threads
const words = async (t: any) =>
  (await c.ok('inbox.thread', { key: t.key })).messages.map((m: any) =>
    m.mine ? `You: ${m.text}` : m.text,
  )

test('on Instagram, an answer goes to whoever it names, and the other one still waits', async () => {
  up.state.igPosts = [{ id: 'ig1', container: '', at: Date.now() }]
  const say = (id: string, username: string, text: string, ago: number) => ({
    id,
    username,
    text,
    timestamp: at(ago),
  })
  const bea = { ...say('c1', 'bea', 'Where is this?', 9), replies: { data: [] as any[] } }
  up.state.igComments.ig1 = [say('c0', 'me.insta', 'Link in bio', 10), bea]
  bea.replies.data.push(say('c2', 'ann', 'Is it far?', 8))
  expect(await c.ok('inbox.sync')).toMatchObject({ added: 2, failed: [] })
  bea.replies.data.push(say('c3', 'me.insta', '@ann Two hours', 7))
  expect(await c.ok('inbox.sync')).toMatchObject({ added: 0, failed: [] })
  const by = async () => Object.fromEntries((await of('instagram')).map((t: any) => [t.author, t]))
  const now = await by()
  expect(await words(now.ann)).toEqual(['Is it far?', 'You: Two hours'])
  expect(now.ann.unread).toBe(false)
  expect(now.bea).toMatchObject({ snippet: 'Where is this?', unread: true })
  // Your own comment under your post answers nobody.
  bea.replies.data.push(say('c4', 'me.insta', 'In Da Lat', 6))
  await c.ok('inbox.sync')
  expect(await words((await by()).bea)).toEqual(['Where is this?', 'You: In Da Lat'])
  expect(Object.keys(await by()).toSorted()).toEqual(['ann', 'bea'])
})

test('on Facebook, a finished conversation stays finished, and opens again when they write back', async () => {
  const hana = { id: '81', name: 'Hana' }
  up.state.fbComments = [
    { id: '555_1_a', from: hana, message: 'Open on Sunday?', created_time: at(9) },
  ]
  await c.ok('inbox.sync')
  const [t] = await of('facebook')
  await c.ok('inbox.setDone', { key: t.key, done: true })
  const under = { parent: { id: '555_1_a' } }
  const page = { id: '555', name: 'Page' }
  up.state.fbComments.push({
    id: '555_1_b',
    from: page,
    message: 'Until six',
    created_time: at(8),
    ...under,
  })
  await c.ok('inbox.sync')
  expect(await of('facebook')).toEqual([])
  expect(await words(t)).toEqual(['Open on Sunday?', 'You: Until six'])
  up.state.fbComments.push({
    id: '555_1_c',
    from: hana,
    message: 'Great',
    created_time: at(7),
    ...under,
  })
  await c.ok('inbox.sync')
  expect(await of('facebook')).toMatchObject([{ snippet: 'Great', done: false, unread: true }])
  // One sent from here is not shown twice, even where Facebook lists it under another id.
  await c.ok('inbox.reply', { key: t.key, text: 'See you' })
  up.state.fbComments.push({
    id: '555_1_d',
    from: page,
    message: 'See you',
    created_time: at(0),
    ...under,
  })
  await c.ok('inbox.sync')
  expect((await words(t)).slice(-2)).toEqual(['Great', 'You: See you'])
})

test('on Threads, Bluesky and Mastodon too, and an AI agent sees that nothing is left to answer', async () => {
  up.state.thPosts = [{ id: 'th1', container: '', at: Date.now() }]
  up.state.thReplies.th1 = [{ id: 'r1', text: 'Nice', username: 'tom', timestamp: at(9) }]
  const theirs = 'at://did:plc:dee/app.bsky.feed.post/q1'
  up.state.bskyNotifications = [
    {
      uri: theirs,
      cid: 'qc1',
      reason: 'reply',
      indexedAt: at(9),
      author: { did: 'did:plc:dee', handle: 'dee.bsky.social', displayName: 'Dee' },
      record: { text: 'Nice', reply: { root: { uri: 'at://did:plc:me/x/1', cid: 'x' } } },
    },
  ]
  up.state.mastoNotifications = [
    {
      id: 'n1',
      type: 'mention',
      created_at: at(9),
      account: { id: '5', acct: 'eva', username: 'eva', display_name: 'Eva' },
      status: { id: '900', content: '<p>@me Nice</p>', visibility: 'public', mentions: [] },
    },
  ]
  await c.ok('inbox.sync')
  up.state.thReplies.th1.push({
    id: 'r2',
    text: 'Thanks Tom',
    username: 'me.threads',
    timestamp: at(8),
    replied_to: { id: 'r1' },
  })
  const mine = (id: string, parent: string) => ({
    post: {
      uri: `at://did:plc:me/app.bsky.feed.post/${id}`,
      author: { did: 'did:plc:me', handle: 'me.bsky.social' },
      indexedAt: at(8),
      record: { text: `Thanks ${id}`, reply: { parent: { uri: parent } } },
    },
  })
  up.state.listed['/xrpc/app.bsky.feed.getAuthorFeed'] = {
    // The second one goes to someone Wingpost never heard of.
    feed: [mine('Dee', theirs), mine('stranger', 'at://did:plc:zed/app.bsky.feed.post/z')],
  }
  up.state.listed['/api/v1/accounts/101/statuses'] = [
    {
      id: '901',
      in_reply_to_id: '900',
      created_at: at(8),
      content: '<p>@eva Thanks Eva</p>',
      media_attachments: [],
    },
  ]
  expect(await c.ok('inbox.sync')).toMatchObject({ added: 0, failed: [] })
  for (const channel of ['threads', 'bluesky', 'mastodon'])
    expect(await of(channel)).toMatchObject([{ mine: true, unread: false, count: 2 }])
  expect(await words((await of('mastodon'))[0])).toEqual(['@me Nice', 'You: Thanks Eva'])

  // Sent from here, it is there once, also when the platform lists it.
  const [t] = await of('threads')
  await c.ok('inbox.reply', { key: t.key, text: 'And come by' })
  up.state.thReplies.th1.push({
    id: 'th-listed',
    text: 'And come by',
    username: 'me.threads',
    timestamp: at(0),
    replied_to: { id: 'r1' },
  })
  await c.ok('inbox.sync')
  expect(await words(t)).toEqual(['Nice', 'You: Thanks Tom', 'You: And come by'])

  const { token } = await c.ok('tokens.create', { name: 'Agent', scope: 'write' })
  const agent = mcpClient(s.base, token)
  const read = async (show: string) => {
    const args = { name: 'read_inbox', arguments: { channel: 'bluesky', show } }
    return (await agent('tools/call', args)).body.result.structuredContent.items
  }
  expect(await read('unread')).toEqual([])
  expect(await read('all')).toMatchObject([
    {
      messages: expect.arrayContaining([
        expect.objectContaining({ mine: true, text: 'Thanks Dee' }),
      ]),
    },
  ])
})

test('answering, liking or hiding a comment its author deleted says so', async () => {
  const { threads } = await c.ok('inbox.threads', { channels: ['facebook'] })
  const { key, messages } = await c.ok('inbox.thread', { key: threads[0].key })
  const { id } = messages.findLast((m: any) => !m.mine)
  const error = { message: 'Unsupported post request', code: 100, error_subcode: 33 }
  for (const path of ['/555_1_a/comments', '/555_1_c/likes', '/555_1_c'])
    up.fail[path] = { method: 'POST', status: 400, body: { error } }
  const gone = "400 Hana's message is no longer on Facebook. It was probably deleted."
  expect(await c.err('inbox.reply', { key, text: 'Bye' })).toBe(gone)
  expect(await c.err('inbox.like', { id, on: true })).toBe(gone)
  expect(await c.err('inbox.hide', { id, on: true })).toBe(gone)
  for (const path of Object.keys(up.fail)) delete up.fail[path]
})
