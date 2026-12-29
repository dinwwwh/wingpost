// Pixelfed: photos and videos on a server like Mastodon's, with a profile like Instagram's.
import { describe, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, T, track, up } from './browser'
import {
  type Client,
  connectMastodon,
  connectPixelfed,
  mp4,
  PNG,
  signIn,
  until,
  upload,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
const publish = async (more: object) => {
  const p = await c.ok('posts.save', {
    channels: ['pixelfed'],
    text: '',
    action: 'now',
    media: [{ id: (await uploadPng(c, 'sea.png', 'The sea at dusk')).id }],
    ...more,
  })
  return waitForPost(c, p.id, 'published')
}
const problems = async (post: object) =>
  (await c.ok('posts.check', { channels: ['pixelfed'], action: 'now', ...post })).problems
const sent = () =>
  up.find(
    (x) => x.host === 'pixels.example' && x.path === '/api/v1/statuses' && x.method === 'POST',
  )

describe('Pixelfed', () => {
  test('you type its server and sign in there', async () => {
    c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectPixelfed(c)
    // It knows no narrower ones.
    expect(up.state.pixelApp.scopes).toBe('write read')
    const channel = (await c.ok('state')).channels.find((x: any) => x.id === 'pixelfed')
    expect(channel).toMatchObject({
      status: 'ok',
      account: { name: 'Ana', handle: '@ana@pixels.example' },
      limit: 2000,
    })
    // You hear before the sign-in runs out, as it does after a year.
    expect(+new Date(channel.signInEnds)).toBeGreaterThan(Date.now() + 300 * 864e5)
  })

  test('a Pixelfed server typed under Mastodon, or the other way round, is told apart', async () => {
    await c.ok('channels.add', { platform: 'mastodon' })
    const move = (id: string, server: string) =>
      c
        .ok('channels.saveKeys', { id, keys: { server } })
        .then(() => c.err('channels.connect', { id }))
    expect(await move('mastodon', 'pixels.example')).toBe(
      '400 pixels.example is a Pixelfed server. Add it as a Pixelfed account instead.',
    )
    const { id } = await c.ok('channels.add', { platform: 'pixelfed' })
    expect(await move(id, 'social.example')).toBe(
      '400 social.example is a Mastodon server. Add it as a Mastodon account instead.',
    )
    for (const x of ['mastodon', id]) await c.ok('channels.remove', { id: x })
  })

  test('photos and a video go out in one post, with their alt text and a content warning', async () => {
    expect(await problems({ text: 'Only words' })).toEqual([
      expect.stringContaining('Pixelfed needs a photo or video'),
    ])
    const media = [{ id: (await uploadPng(c, 'one.png')).id }]
    // As it is sent: with the space Pixelfed needs after "<".
    expect(await problems({ text: `${'a'.repeat(1998)}<3`, media })).toEqual([
      'The Pixelfed version is 1 character too long.',
    ])
    expect(await problems({ text: '', warning: 'a'.repeat(141), media })).toEqual([
      'The content warning is 1 character too long for Pixelfed.',
    ])
    up.clear()
    const clip = await upload(c, mp4(5), 'clip.mp4')
    const post = await publish({
      text: 'I <3 the sea',
      warning: 'Water',
      media: [{ id: (await uploadPng(c, 'sea.png', 'The sea at dusk')).id }, { id: clip.id }],
    })
    const [there] = up.state.pixelPosts
    expect(post.targets[0]).toMatchObject({
      remoteId: there.id,
      remoteUrl: `https://pixels.example/p/ana/${there.id}`,
    })
    expect(there).toMatchObject({ spoiler_text: 'Water', content: 'I &lt; 3 the sea' })
    expect(there.media_attachments.map((m: any) => m.type)).toEqual(['image', 'video'])
    expect(up.state.pixelMedia[there.media_attachments[0].id].description).toBe('The sea at dusk')
  })

  test('a post whose answer was lost is found there, not sent twice', async () => {
    up.clear()
    up.fail['pixels.example/api/v1/statuses'] = {
      method: 'POST',
      status: 502,
      body: '',
      done: true,
    }
    const post = await publish({ text: 'Once\nand only once' })
    expect(sent()).toHaveLength(1)
    const there = up.state.pixelPosts.filter((x) => x.content.startsWith('Once'))
    expect(there.map((x) => x.id)).toEqual([post.targets[0].remoteId])
  })

  for (const [channel, call] of [
    ['pixelfed', 'pixels.example/api/v1/statuses'],
    ['mastodon', 'social.example/api/v1/statuses'],
  ])
    test(`a photo with no words that may not have reached ${channel} is not taken for the one before it`, async () => {
      if (channel === 'mastodon') await connectMastodon(c)
      const before = await publish({ channels: [channel] })
      up.fail[call] = { method: 'POST', status: 502, body: '' }
      const { id } = await c.ok('posts.save', {
        channels: [channel],
        text: '',
        action: 'now',
        media: [{ id: (await uploadPng(c, 'other.png', 'Another')).id }],
      })
      const after = await waitForPost(c, id, 'failed')
      expect(after.targets[0].error).toContain('Not sure')
      expect(after.targets[0].remoteId).not.toBe(before.targets[0].remoteId)
      await c.ok('posts.remove', { id, byHand: true })
    })

  test('the first comment goes under it, its words can be changed, and deleting takes it down', async () => {
    const post = await publish({ text: 'A pier', firstComment: '#sea #pier' })
    const [comment, there] = up.state.pixelPosts
    expect(comment).toMatchObject({ content: '#sea #pier', in_reply_to_id: there.id })
    await c.ok('posts.reword', { id: post.id, channels: ['pixelfed'], text: 'The old pier' })
    await until(async () => there.content === 'The old pier')
    await c.ok('posts.remove', { id: post.id })
    await until(async () => !up.state.pixelPosts.some((x) => x === there || x === comment))
  })

  test('comments come into the Inbox, and you can answer and like them', async () => {
    const [there] = up.state.pixelPosts
    up.state.pixelNotifications = [
      {
        id: '1',
        type: 'mention',
        created_at: new Date().toISOString(),
        account: { id: '20', username: 'bob', acct: 'bob', display_name: 'Bob' },
        status: {
          id: '777',
          in_reply_to_id: there.id,
          content: 'Where is this?',
          spoiler_text: '',
          visibility: 'public',
          media_attachments: [],
          mentions: [],
        },
      },
    ]
    await c.ok('inbox.sync')
    const [t] = (await c.ok('inbox.threads', {})).threads
    expect(t).toMatchObject({ author: 'Bob', channelId: 'pixelfed' })
    up.clear()
    await c.ok('inbox.reply', { key: t.key, text: 'In Hoi An' })
    expect(sent()[0].body).toMatchObject({ status: '@bob In Hoi An', in_reply_to_id: '777' })
  })

  test('its likes and comments are counted', async () => {
    const likes = async () =>
      (await c.ok('analytics.report', { days: 7, all: true })).each.map((x: any) => x.likes)
    await until(async () => (await likes()).includes(3))
  })

  test('the Grid tells a video and an album from a photo, and leaves out your answers and reposts', async () => {
    const at = new Date().toISOString()
    const one = (id: string, types: string[], more: object = {}) => ({
      id,
      url: `https://pixels.example/p/ana/${id}`,
      created_at: at,
      media_attachments: types.map((type) => ({ type, preview_url: `https://p.example/${type}` })),
      ...more,
    })
    const before = up.state.pixelPosts
    up.state.pixelPosts = [
      one('g1', ['image']),
      one('g2', ['video']),
      one('g3', ['image', 'video']),
      one('g4', ['image'], { in_reply_to_id: '1' }),
      one('g5', ['image'], { reblog: { id: '2' } }),
      one('g6', []),
    ]
    const posts = await c.ok<any[]>('channels.profile', { id: 'pixelfed' })
    expect(posts.map((x) => [x.id, x.video, x.several])).toEqual([
      ['g1', false, false],
      ['g2', true, false],
      ['g3', false, true],
    ])
    up.state.pixelPosts = before
  })

  test(
    'the composer shows the post photo first, and the Grid shows your profile',
    async () => {
      const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
      await login(page, 'full', 'Laptop')
      await page.getByRole('link', { name: 'Calendar' }).first().click()
      await page
        .getByRole('group', { name: 'Calendar view' })
        .getByRole('button', { name: 'Grid' })
        .click()
      await see(page.getByRole('list', { name: 'Profile grid' }).getByRole('button').first())
      await page.getByRole('button', { name: 'New post', exact: true }).click()
      await page.getByRole('dialog').getByLabel('Post text').fill('Hello')
      await page.getByRole('button', { name: 'Preview on Pixelfed' }).click()
      await page.getByRole('button', { name: 'More options' }).click()
      await page.getByRole('dialog').getByRole('button', { name: 'Content warning' }).click()
      await page.getByRole('textbox', { name: 'Content warning' }).fill('Bright lights')
      await see(page.locator('.pvi-cw'), 'Bright lights')
      await see(page.getByText('Pixelfed needs a photo or video.'))
      await page
        .locator('[role=dialog] input[type=file][multiple]')
        .setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: PNG })
      await see(page.locator('.pvi-pics.pv-cover img'))
      await shot(page, 'pixelfed')
      await page.close()
    },
    T,
  )
})
