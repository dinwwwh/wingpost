// Liking a comment from the Inbox, as your account on its platform.
import { describe, expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, T, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagramFb,
  connectMastodon,
  connectZernio,
  signIn,
  signInOn,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
const now = () => new Date().toISOString()

/** A post on `channel`, by its id there. */
async function out(channel: string) {
  const p = await c.ok('posts.save', { channels: [channel], text: `On ${channel}`, action: 'now' })
  return (await waitForPost(c, p.id, 'published')).targets[0].remoteId as string
}
/** The open conversation with `author`. */
async function from(author: string) {
  await c.ok('inbox.sync')
  const { threads } = await c.ok('inbox.threads', {})
  return c.ok('inbox.thread', { key: threads.find((x: any) => x.author === author).key })
}
const summaries = async () =>
  (await c.ok('audit.list', { action: 'inbox.*' })).map((e: any) => e.summary)

describe('like a comment', () => {
  test('on Bluesky, a like goes out as yours, and can be taken back', async () => {
    c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const root = { uri: await out('bluesky'), cid: 'cid1' }
    up.state.bskyNotifications = [
      {
        uri: 'at://did:plc:ann/app.bsky.feed.post/r1',
        cid: 'rc1',
        reason: 'reply',
        indexedAt: now(),
        author: { did: 'did:plc:ann', handle: 'ann.bsky.social', displayName: 'Ann' },
        record: { text: 'Congrats!', createdAt: now(), reply: { root, parent: root } },
      },
    ]
    const t = await from('Ann')
    expect(t).toMatchObject({ canLike: true, messages: [{ liked: false }] })
    const { id } = t.messages[0]

    up.clear()
    expect((await c.ok('inbox.like', { id, on: true })).messages[0].liked).toBe(true)
    const [made] = up.find((x) => x.path.endsWith('createRecord'))
    expect(made.body).toMatchObject({
      collection: 'app.bsky.feed.like',
      record: { subject: { uri: 'at://did:plc:ann/app.bsky.feed.post/r1', cid: 'rc1' } },
    })
    // Liked already (on another device): not liked twice.
    await c.ok('inbox.like', { id, on: true })
    expect(up.find((x) => x.path.endsWith('createRecord'))).toHaveLength(1)

    expect((await c.ok('inbox.like', { id, on: false })).messages[0].liked).toBe(false)
    const [gone] = up.find((x) => x.path.endsWith('deleteRecord'))
    expect(gone.body.collection).toBe('app.bsky.feed.like')
    expect((await summaries()).slice(0, 2)).toEqual([
      'Took back the like on a reply from Ann on Bluesky',
      'Liked a reply from Ann on Bluesky',
    ])
  })

  test('on Mastodon, a sign-in that may not like says to reconnect, which asks for it', async () => {
    up.state.mastoScopes = ['read', 'write:statuses', 'write:media']
    await connectMastodon(c)
    up.state.mastoNotifications = [
      {
        id: 'n1',
        type: 'mention',
        created_at: now(),
        account: { id: '9', username: 'mia', acct: 'mia@other.example', display_name: 'Mia' },
        status: { id: 's1', in_reply_to_id: await out('mastodon'), content: '<p>Nice</p>' },
      },
    ]
    const [{ id }] = (await from('Mia')).messages
    expect(await c.err('inbox.like', { id, on: true })).toBe(
      '400 Mastodon like failed: Wingpost was not allowed this. Reconnect the channel to allow it.',
    )
    const { url } = await c.ok('channels.connect', { id: 'mastodon' })
    expect(new URL(url).searchParams.get('scope')).toContain('write:favourites')
    up.state.mastoScopes.push('write:favourites')
    up.clear()
    await c.ok('inbox.like', { id, on: true })
    // Only that one: Ann's stays as it was.
    expect((await from('Ann')).messages[0].liked).toBe(false)
    await c.ok('inbox.like', { id, on: false })
    expect(up.find((x) => x.method === 'POST').map((x) => x.path)).toEqual([
      '/api/v1/statuses/s1/favourite',
      '/api/v1/statuses/s1/unfavourite',
    ])
  })

  test('on Instagram, once your configuration has the permission for it', async () => {
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    await connectInstagramFb(c)
    // Without a configuration, a permission the app may lack is not asked for: Meta refuses all then.
    const { url } = await c.ok('channels.connect', { id: 'instagram-fb' })
    expect(new URL(url).searchParams.get('scope')).toContain('instagram_basic')
    expect(url).not.toContain('instagram_manage_engagement')
    const media = [{ id: (await uploadPng(c, 'bread.png')).id }]
    const p = await c.ok('posts.save', {
      channels: ['instagram-fb'],
      text: 'Bread',
      media,
      action: 'now',
    })
    const post = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    up.state.igComments[post] = [
      {
        id: 'igl1',
        text: 'Yum',
        timestamp: now(),
        from: { id: '8', username: 'gina' },
        username: 'gina',
      },
    ]
    const [{ id }] = (await from('gina')).messages
    expect(await c.err('inbox.like', { id, on: true })).toBe(
      '400 To like comments, add the permission instagram_manage_engagement to your Meta app and its configuration, then reconnect Instagram.',
    )

    up.state.metaToken = {
      type: 'SYSTEM_USER',
      expires_at: 0,
      scopes: [
        'instagram_basic',
        'instagram_content_publish',
        'instagram_manage_comments',
        'instagram_manage_engagement',
      ],
    }
    up.state.metaShared = ['99']
    await c.ok('channels.saveKeys', {
      id: 'instagram-fb',
      keys: { appId: '123', appSecret: 'sec', configId: '777000' },
    })
    await signInOn(c, 'instagram-fb')
    up.clear()
    await c.ok('inbox.like', { id, on: true })
    await c.ok('inbox.like', { id, on: false })
    const sent = up.find((x) => x.path.endsWith('/99/likes'))
    expect(sent.map((x) => [x.method, x.body?.comment_id ?? x.query.comment_id])).toEqual([
      ['POST', 'igl1'],
      ['DELETE', 'igl1'],
    ])
    Object.assign(up.state, { metaToken: undefined, metaShared: [] })
    await c.ok('channels.remove', { id: 'instagram-fb' })
  })

  test('through Zernio, a comment is liked there', async () => {
    await connectZernio(c, 'zernio-linkedin')
    const post = await out('zernio-linkedin')
    const comment = `zl1:${post}:c1`
    up.state.zComments[post] = [
      {
        id: comment,
        message: 'Nice one',
        createdTime: now(),
        from: { id: 'Lena', name: 'Lena', username: null, isOwner: false },
        replies: [],
      },
    ]
    const [{ id }] = (await from('Lena')).messages
    up.clear()
    await c.ok('inbox.like', { id, on: true })
    await c.ok('inbox.like', { id, on: false })
    const sent = up.find((x) => x.method === 'PATCH')
    expect(sent.map((x) => [x.path, x.body])).toEqual([
      [`/v2/comments/${encodeURIComponent(comment)}`, { liked: true }],
      [`/v2/comments/${encodeURIComponent(comment)}`, { liked: false }],
    ])
  })

  test(
    'the heart under a comment on Facebook likes it, and stays filled after a reload',
    async () => {
      await out('facebook')
      up.state.fbComments = [
        {
          id: '555_1_c1',
          from: { id: '77', name: 'Fiona' },
          message: 'Love it',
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
      await page.getByRole('button', { name: 'Like', exact: true }).click()
      await see(page.locator('.like-on'), 'Liked')
      expect(up.find((x) => x.path.endsWith('/555_1_c1/likes')).map((x) => x.method)).toEqual([
        'POST',
      ])
      await shot(page, 'inbox-liked')
      await page.reload()
      await page.locator('.th', { hasText: 'Fiona' }).click()
      await page.getByRole('button', { name: 'Liked' }).click()
      await page.getByRole('button', { name: 'Like', exact: true }).waitFor()
      expect(up.find((x) => x.path.endsWith('/555_1_c1/likes')).map((x) => x.method)).toEqual([
        'POST',
        'DELETE',
      ])
      // Your own reply has no heart, and neither has a comment on a platform that lets no app like.
      await page.locator('#reply-in').fill('Thank you')
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      await see(page.locator('.msg-me'), 'Thank you')
      expect(await page.getByRole('button', { name: 'Like', exact: true }).count()).toBe(1)
      const own = (await from('Fiona')).messages.at(-1)
      expect(await c.err('inbox.like', { id: own.id, on: true })).toBe('404 Message not found')
      up.state.xMentions = [
        { id: '900', text: 'Hi', author_id: '7', conversation_id: '1', created_at: now() },
      ]
      const x = (await from('Xavier')).messages[0]
      expect(await c.err('inbox.like', { id: x.id, on: true })).toBe(
        '400 X does not let an app like a reply.',
      )
      expect(errors).toEqual([])
      await page.context().close()
    },
    T,
  )

  test('a Draft session cannot like a comment', async () => {
    const d = await signIn(s, 'draft', 'Phone')
    expect((await d.call('inbox.like', { id: 'x', on: true })).status).toBe(403)
  })
})
