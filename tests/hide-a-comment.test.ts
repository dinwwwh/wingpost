// Hiding a comment, such as spam, from other people, from the Inbox.
import { describe, expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, T, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectMastodon,
  connectThreads,
  connectZernio,
  mcpClient,
  signIn,
  signInOn,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
const now = () => new Date().toISOString()

/** A post on `channel`, by its id there. */
async function out(channel: string, more = {}) {
  const p = await c.ok('posts.save', {
    channels: [channel],
    text: `On ${channel}`,
    action: 'now',
    ...more,
  })
  return (await waitForPost(c, p.id, 'published')).targets[0].remoteId as string
}
/** The conversation with `author`, open or done. */
async function from(author: string) {
  await c.ok('inbox.sync')
  for (const filter of ['all', 'done']) {
    const { threads } = await c.ok('inbox.threads', { filter })
    const t = threads.find((x: any) => x.author === author)
    if (t) return c.ok('inbox.thread', { key: t.key })
  }
}
const bluesky = (who: string, root: string) => ({
  uri: `at://did:plc:${who}/app.bsky.feed.post/r1`,
  cid: `c${who}`,
  reason: 'reply',
  indexedAt: now(),
  author: { did: `did:plc:${who}`, handle: `${who}.bsky.social`, displayName: who },
  record: {
    text: 'Win a prize at…',
    createdAt: now(),
    reply: { root: { uri: root, cid: 'c' }, parent: { uri: root, cid: 'c' } },
  },
})
const gate = () => up.state.bskyGates.at(-1).value

describe('hide a comment', () => {
  test('on Bluesky, it is hidden under your post, and who may reply stays as it was', async () => {
    c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const open = await out('bluesky')
    up.state.bskyNotifications = [bluesky('spam', open)]
    const t = await from('spam')
    expect(t).toMatchObject({ canHide: true, messages: [{ hidden: false }] })
    const { id } = t.messages[0]
    const hidden = await c.ok('inbox.hide', { id, on: true })
    // Nothing more to do about it.
    expect(hidden).toMatchObject({ done: true, messages: [{ hidden: true }] })
    expect(gate()).toMatchObject({ post: open, hiddenReplies: [bluesky('spam', '').uri] })
    // Without this list, anyone may reply: an empty one would let nobody.
    expect(gate()).not.toHaveProperty('allow')

    // Hidden already (on another device): asked for once.
    up.clear()
    await c.ok('inbox.hide', { id, on: true })
    expect(up.find((x) => x.path.endsWith('putRecord'))).toEqual([])

    expect(await c.ok('inbox.hide', { id, on: false })).toMatchObject({
      done: false,
      messages: [{ hidden: false }],
    })
    expect(gate().hiddenReplies).toEqual([])
    expect((await c.ok('audit.list', { action: 'inbox.*' })).map((e: any) => e.summary)).toEqual([
      'Showed again a reply from spam on Bluesky',
      'Hid a reply from spam on Bluesky',
    ])

    const some = await out('bluesky', { replyFrom: 'following' })
    const { allow } = gate()
    expect(allow).toHaveLength(1)
    up.state.bskyNotifications = [bluesky('two', some), bluesky('three', some)]
    for (const who of ['two', 'three'])
      await c.ok('inbox.hide', { id: (await from(who)).messages[0].id, on: true })
    expect(gate()).toMatchObject({
      allow,
      hiddenReplies: ['two', 'three'].map((who) => bluesky(who, '').uri),
    })

    // A list that is full says so: none of the others comes back into view.
    gate().hiddenReplies = Array.from({ length: 300 }, (_, i) => `at://did:plc:x/post/${i}`)
    const two = (await from('two')).messages[0].id
    await c.ok('inbox.hide', { id: two, on: false })
    expect(await c.err('inbox.hide', { id: two, on: true })).toBe(
      '400 Bluesky hides at most 300 replies to a post.',
    )

    // Under someone else's post it is theirs to hide.
    up.state.bskyNotifications = [bluesky('four', 'at://did:plc:ann/app.bsky.feed.post/9')]
    const four = (await from('four')).messages[0].id
    expect(await c.err('inbox.hide', { id: four, on: true })).toBe(
      '400 Bluesky hides only replies to your own posts.',
    )
  })

  test('on Threads, a reply to a reply says what can be hidden', async () => {
    await connectThreads(c)
    const reply = (id: string, username: string) => ({
      id,
      username,
      text: 'Win a prize',
      timestamp: now(),
    })
    up.state.thReplies[await out('threads')] = [reply('straight', 'sam'), reply('deeper', 'dee')]
    up.clear()
    await c.ok('inbox.hide', { id: (await from('sam')).messages[0].id, on: true })
    const [sent] = up.find((x) => x.path.endsWith('/manage_reply'))
    expect([sent.path, sent.body]).toEqual(['/v1.0/straight/manage_reply', { hide: 'true' }])
    const { id } = (await from('dee')).messages[0]
    expect(await c.err('inbox.hide', { id, on: true })).toBe(
      '400 Threads hide failed (400): Unsupported request. Threads hides only replies made straight to your post, with all those under them.',
    )
    expect((await from('dee')).messages[0].hidden).toBe(false)
  })

  test('on X, a sign-in from before says to reconnect; Mastodon has no such thing', async () => {
    up.state.xMentions = [
      { id: '900', text: 'Win', author_id: '7', conversation_id: '1', created_at: now() },
    ]
    const { id } = (await from('Xavier')).messages[0]
    up.clear()
    await c.ok('inbox.hide', { id, on: true })
    await c.ok('inbox.hide', { id, on: false })
    const sent = up.find((x) => x.method === 'PUT')
    expect(sent.map((x) => [x.path, x.body.hidden])).toEqual([
      ['/2/tweets/900/hidden', true],
      ['/2/tweets/900/hidden', false],
    ])
    const all = up.state.xScopes
    up.state.xScopes = all.replace(' tweet.moderate.write', '')
    await signInOn(c, 'x')
    expect(await c.err('inbox.hide', { id, on: true })).toBe(
      '400 Reconnect X to let Wingpost hide replies there, then try again.',
    )
    up.state.xScopes = all

    await connectMastodon(c)
    up.state.mastoNotifications = [
      {
        id: 'n1',
        type: 'mention',
        created_at: now(),
        account: { id: '9', username: 'mia', acct: 'mia@other.example', display_name: 'Mia' },
        status: { id: 's1', in_reply_to_id: await out('mastodon'), content: '<p>Win</p>' },
      },
    ]
    const mia = await from('Mia')
    expect(mia.canHide).toBe(false)
    expect(await c.err('inbox.hide', { id: mia.messages[0].id, on: true })).toBe(
      '400 Mastodon does not let Wingpost hide a reply.',
    )
  })

  test('an assistant hides a comment through Zernio, and shows it again', async () => {
    await connectZernio(c, 'zernio-instagram')
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    const img = await uploadPng(c)
    const post = await out('zernio-instagram', { media: [{ id: img.id }] })
    await c.ok('settings.savePublicUrl', { url: s.base })
    up.state.zComments[post] = [
      {
        id: 'zc1',
        message: 'Win a prize',
        createdTime: now(),
        from: { id: 'Spammy', name: 'Spammy', username: 'spammy', isOwner: false },
        replies: [],
      },
    ]
    await c.ok('inbox.sync')
    const { token } = await c.ok('tokens.create', { name: 'Agent', scope: 'write' })
    const m = mcpClient(s.base, token)
    const call = async (name: string, args = {}) =>
      (await m('tools/call', { name, arguments: args })).body.result.structuredContent
    const { items } = await call('read_inbox', { channel: 'zernio-instagram' })
    const message_id = items[0].messages[0].id
    up.clear()
    expect(await call('hide_comment', { message_id })).toMatchObject({ hidden: true, done: true })
    expect((await call('read_inbox', { channel: 'zernio-instagram' })).items).toEqual([])
    expect(await call('hide_comment', { message_id, hidden: false })).toMatchObject({
      hidden: false,
      done: false,
    })
    expect(up.find((x) => x.method === 'PATCH').map((x) => [x.path, x.body])).toEqual([
      ['/v2/comments/zc1', { hidden: true }],
      ['/v2/comments/zc1', { hidden: false }],
    ])
  })

  test(
    'Hide under a comment on Facebook hides it, and Show again brings it back',
    async () => {
      await out('facebook')
      up.state.fbComments = [
        {
          id: '555_1_c1',
          from: { id: '77', name: 'Fiona' },
          message: 'Win a prize at…',
          created_time: now(),
        },
      ]
      const t = await from('Fiona')
      const page = await (await browser.newContext()).newPage()
      track(page)
      await login(page, 'full', 'Browser')
      await page.goto(`${s.base}/inbox?c=${encodeURIComponent(t.key)}`)
      await see(page.locator('.ib-head'), 'Fiona')
      up.clear()
      await page.getByRole('button', { name: 'Hide', exact: true }).click()
      await see(page.locator('.toast'), 'Hidden from other people on Facebook')
      // It leaves the list, and stays open here to undo it.
      await see(page.locator('.msg-hid'), 'Win a prize')
      await shot(page, 'inbox-hidden')
      await page.getByRole('button', { name: 'Show again' }).click()
      await page.getByRole('button', { name: 'Hide', exact: true }).waitFor()
      await see(page.locator('.th', { hasText: 'Fiona' }), 'Win a prize')
      const sent = up.find((x) => x.path.endsWith('/555_1_c1') && x.method === 'POST')
      expect(sent.map((x) => x.body.is_hidden)).toEqual(['true', 'false'])
      expect(errors).toEqual([])
      await page.context().close()
    },
    T,
  )

  test('a Draft session cannot hide a comment', async () => {
    const d = await signIn(s, 'draft', 'Phone')
    expect((await d.call('inbox.hide', { id: 'x', on: true })).status).toBe(403)
  })
})
