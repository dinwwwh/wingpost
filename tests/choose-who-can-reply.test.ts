// Who can reply to a post, on X, Threads and Bluesky, and comments off on Instagram.
import { describe, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagram,
  connectThreads,
  connectZernio,
  mcpClient,
  signIn,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
const ready = async () => {
  if (c) return c
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectThreads(c)
  await connectInstagram(c)
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  await c.ok('settings.finishSetup')
  return c
}
const send = async (post: object) => {
  const c = await ready()
  const p = await c.ok('posts.save', { action: 'now', ...post })
  const out = await waitForPost(c, p.id, 'published')
  expect(out.targets.map((t: any) => t.error)).toEqual(out.targets.map(() => null))
  return out
}
/** What X got, the newest last. */
const onX = () =>
  up.find((x) => x.method === 'POST' && x.path === '/2/tweets').map((x) => x.body.reply_settings)
const onThreads = () =>
  up
    .find((x) => x.method === 'POST' && x.path === '/v1.0/77/threads')
    .map((x) => x.body.reply_control)
/** The Instagram posts whose comments were turned off. */
const commentsOff = () =>
  up.find((x) => x.method === 'POST' && x.body?.comment_enabled === 'false').map((x) => x.path)

describe('who can reply', () => {
  test('only people you follow can, on the whole thread; Facebook gets it as usual', async () => {
    await ready()
    up.clear()
    const out = await send({
      channels: ['x', 'threads', 'bluesky', 'facebook'],
      text: 'Friends only',
      thread: ['The rest'],
      replyFrom: 'following',
    })
    // The start of a thread decides for all of it.
    expect(onX()).toEqual(['following', undefined])
    expect(onThreads()).toEqual(['accounts_you_follow', undefined])
    const post = out.targets.find((t: any) => t.channelId === 'bluesky').remoteId
    expect(up.state.bskyGates.at(-1).value).toMatchObject({
      post,
      allow: [{ $type: 'app.bsky.feed.threadgate#followingRule' }],
    })
    expect(up.state.bskyGates.at(-1).uri.split('/').at(-1)).toBe(post.split('/').at(-1))
  })

  test('only your followers can on Threads and Bluesky; X has no such choice', async () => {
    await ready()
    up.clear()
    await send({
      channels: ['x', 'threads', 'bluesky'],
      text: 'For those who follow',
      replyFrom: 'followers',
    })
    expect([onX(), onThreads()]).toEqual([[undefined], ['followers_only']])
    expect(up.state.bskyGates.at(-1).value.allow).toEqual([
      { $type: 'app.bsky.feed.threadgate#followerRule' },
    ])
  })

  test('only people the post mentions can, or everyone', async () => {
    await ready()
    up.clear()
    const channels = ['x', 'threads', 'bluesky']
    await send({ channels, text: 'A word with you', replyFrom: 'mentioned' })
    expect([onX(), onThreads()]).toEqual([['mentionedUsers'], ['mentioned_only']])
    const gates = up.state.bskyGates.length
    expect(up.state.bskyGates.at(-1).value.allow).toEqual([
      { $type: 'app.bsky.feed.threadgate#mentionRule' },
    ])
    up.clear()
    await send({ channels, text: 'A word with everyone' })
    expect([onX(), onThreads()]).toEqual([[undefined], [undefined]])
    expect(up.state.bskyGates).toHaveLength(gates)
  })

  test('what you chose on Bluesky for all your posts counts here too, unless the post says otherwise', async () => {
    await ready()
    const gate = 'app.bsky.feed.threadgate'
    const followers = { $type: `${gate}#followerRule` }
    const noQuotes = { $type: 'app.bsky.feed.postgate#disableRule' }
    up.state.bskyPrefs = [
      { $type: 'app.bsky.actor.defs#adultContentPref', enabled: false },
      {
        $type: 'app.bsky.actor.defs#postInteractionSettingsPref',
        threadgateAllowRules: [followers],
        postgateEmbeddingRules: [noQuotes],
      },
    ]
    const made = async (post: object) => {
      const before = up.state.bskyGates.length
      const out = await send({ channels: ['bluesky'], ...post })
      return { out, gates: up.state.bskyGates.slice(before).map((g) => g.value) }
    }
    try {
      const { out, gates } = await made({ text: 'As on Bluesky', thread: ['And more'] })
      const first = out.targets[0].remoteId
      expect(gates).toMatchObject([
        { $type: gate, post: first, allow: [followers] },
        { post: first, embeddingRules: [noQuotes] },
        // The start of a thread decides who can reply; each part can be quoted.
        { embeddingRules: [noQuotes] },
      ])
      const own = await made({ text: 'This one is for friends', replyFrom: 'following' })
      expect(own.gates).toMatchObject([
        { allow: [{ $type: `${gate}#followingRule` }] },
        { embeddingRules: [noQuotes] },
      ])
      // Nobody at all is a choice too.
      up.state.bskyPrefs[1] = {
        ...up.state.bskyPrefs[1],
        threadgateAllowRules: [],
        postgateEmbeddingRules: undefined,
      }
      expect((await made({ text: 'Quiet, please' })).gates).toMatchObject([
        { $type: gate, allow: [] },
      ])
    } finally {
      up.state.bskyPrefs = []
    }
  })

  test('nobody can: comments are off on Instagram, and X and Threads leave it to people the post mentions', async () => {
    const c = await ready()
    up.clear()
    const photo = await uploadPng(c)
    const out = await send({
      channels: ['x', 'threads', 'bluesky', 'instagram'],
      text: 'Just so you know',
      media: [{ id: photo.id }],
      replyFrom: 'nobody',
    })
    expect([onX(), onThreads()]).toEqual([['mentionedUsers'], ['mentioned_only']])
    expect(up.state.bskyGates.at(-1).value.allow).toEqual([])
    const { remoteId } = out.targets.find((t: any) => t.channelId === 'instagram')
    expect(commentsOff()).toEqual([`/v26.0/${remoteId}`])
  })

  test('Instagram says when comments are still on, and does not turn them off for "people you follow"', async () => {
    const c = await ready()
    const media = [{ id: (await uploadPng(c)).id }]
    up.clear()
    await send({ channels: ['instagram'], text: 'As usual', media, replyFrom: 'following' })
    expect(commentsOff()).toEqual([])
    up.fail['graph.instagram.com/v26.0/ig'] = {
      status: 403,
      method: 'POST',
      body: { error: { message: 'Not allowed', code: 10 } },
      times: 2,
    }
    const p = await c.ok('posts.save', {
      channels: ['instagram'],
      text: 'Hush',
      media,
      replyFrom: 'nobody',
      action: 'now',
    })
    const post = await waitForPost(c, p.id, 'published')
    expect(post.targets[0].error).toBe(
      'Instagram: Comments are still on. Turn them off in the Instagram app.',
    )
    expect(commentsOff()).toHaveLength(2)
    expect(
      await c.err('posts.save', {
        channels: ['instagram'],
        text: 'Hush',
        media,
        replyFrom: 'nobody',
        firstComment: '#quiet',
        action: 'now',
      }),
    ).toContain('With comments off, Instagram hides the first comment too.')
  })

  test.each([
    ['was lost', 502],
    ['does not name it', 200],
  ])('a post whose answer from Bluesky %s goes out at once, and once', async (_, status) => {
    await ready()
    up.fail['repo.applyWrites'] = { status, body: {}, done: true }
    const text = `Once, to friends (${status})`
    const p = await send({ channels: ['bluesky'], text, replyFrom: 'following' })
    expect(p).toMatchObject({ attempts: 1, targets: [{ remoteId: expect.stringMatching(/^at:/) }] })
    const all = [...up.state.bskyRecords.values()]
    expect(all.filter((r: any) => r.value.text === text)).toHaveLength(1)
  })

  test('through Zernio it works on X and Instagram', async () => {
    const c = await ready()
    await connectZernio(c, 'zernio-x')
    await send({ channels: ['zernio-x'], text: 'Through Zernio', replyFrom: 'mentioned' })
    expect(up.state.zPosts.at(-1).platforms[0].platformOptions).toMatchObject({
      replySettings: 'mentionedUsers',
    })
    await c.ok('channels.remove', { id: 'zernio-x' })
    await connectZernio(c, 'zernio-instagram')
    const media = [{ id: (await uploadPng(c)).id }]
    await send({ channels: ['zernio-instagram'], text: 'Hush', media, replyFrom: 'nobody' })
    expect(up.state.zPosts.at(-1).platforms[0].platformOptions).toMatchObject({
      commentsEnabled: false,
    })
    await c.ok('channels.remove', { id: 'zernio-instagram' })
  })

  test('an AI agent sets it, and an edit that does not say leaves it so', async () => {
    const c = await ready()
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const list: any[] = await tool('list_channels', {})
    expect(
      new Set(list.filter((x) => x.options?.includes('who_can_reply')).map((x) => x.id)),
    ).toEqual(new Set(['x', 'threads', 'bluesky', 'instagram']))
    const draft = await tool('create_draft', {
      channels: ['x'],
      text: 'A try',
      who_can_reply: 'mentioned',
    })
    expect(draft.who_can_reply).toBe('mentioned')
    const edited = await tool('update_post', { id: draft.id, text: 'Another try' })
    expect(edited.who_can_reply).toBe('mentioned')
    const open = await tool('update_post', { id: draft.id, who_can_reply: null })
    expect(open.who_can_reply).toBeUndefined()
  })

  test('the composer offers it, and keeps it', async () => {
    await ready()
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Notebook')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('Closed doors')
    const offer = dialog.getByRole('button', { name: 'Who can reply' })
    const pick = dialog.getByRole('combobox', { name: 'Who can reply' })
    await dialog.getByRole('button', { name: 'More options' }).click()
    await offer.click()
    await see(dialog.getByText('for the whole thread. You can always reply.'))
    expect(await pick.inputValue()).toBe('following')
    await pick.selectOption('People who follow you')
    await see(dialog.getByText('Everyone can on X, which has no such choice.'))
    await pick.selectOption('People you mention in the post')
    await pick.selectOption('Nobody')
    await see(dialog.getByText('people you mention still can.'))
    await see(dialog.getByText('On Instagram, comments are turned off.'))
    await shot(page, '06o-who-can-reply')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    await see(page.locator('.toast'), 'Draft saved')
    await page.goto(s.base + 'queue?filter=draft')
    await page.locator('.qrow', { hasText: 'Closed doors' }).click()
    await see(pick)
    expect(await pick.inputValue()).toBe('nobody')
    await dialog.getByRole('switch', { name: 'Who can reply' }).click()
    await see(offer)
    await page.close()
    expect(errors).toEqual([])
  })
})
