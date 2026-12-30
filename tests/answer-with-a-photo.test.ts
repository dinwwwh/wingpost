// Answering a reply from the Inbox with a photo or a GIF.
import { describe, expect, test } from 'bun:test'

import { browser, gone, login, openBrowser, s, see, shot, T, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectMastodon,
  connectThreads,
  connectZernio,
  FILM,
  GIF,
  mcpClient,
  PNG,
  signIn,
  upload,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
let photo: { id: string }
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
/** The key of the conversation with `author`. */
async function from(author: string) {
  await c.ok('inbox.sync')
  const { threads } = await c.ok('inbox.threads', {})
  return threads.find((x: any) => x.author === author).key as string
}
/** Answers `author` with the photo, and returns what the channel was sent. */
async function answer(author: string, more = {}) {
  const key = await from(author)
  up.clear()
  const t = await c.ok('inbox.reply', { key, text: '', photo: { id: photo.id }, ...more })
  return { mine: t.messages.at(-1), t, sent: up.find((x) => x.method === 'POST') }
}
const bluesky = (who: string) => ({
  uri: `at://did:plc:${who}/app.bsky.feed.post/r1`,
  cid: `c${who}`,
  reason: 'reply',
  indexedAt: now(),
  author: { did: `did:plc:${who}`, handle: `${who}.bsky.social`, displayName: who },
  record: { text: 'What does it look like?', createdAt: now() },
})

describe('answer with a photo', () => {
  test('on Bluesky, it goes out with its alt text, alone or with words, and once', async () => {
    c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    photo = await uploadPng(c)
    up.state.bskyNotifications = [bluesky('ana')]
    const { mine, t, sent } = await answer('ana', { photo: { id: photo.id, alt: 'The red one' } })
    expect(sent.at(-1)!.body.record).toMatchObject({
      text: '',
      embed: { $type: 'app.bsky.embed.images', images: [{ alt: 'The red one' }] },
      reply: { parent: { uri: bluesky('ana').uri } },
    })
    expect(mine).toMatchObject({
      mine: true,
      text: '',
      files: [{ kind: 'photo', alt: 'The red one', shown: true }],
    })
    const seen = () => c.fetch(`reply/${mine.id}/0`)
    expect((await seen()).status).toBe(200)
    // Sent again at once (its answer got lost): it is out once. With words it is another reply.
    const again = { key: t.key, text: '', photo: { id: photo.id } }
    expect((await c.ok('inbox.reply', again)).messages).toHaveLength(2)
    expect((await c.ok('inbox.reply', { ...again, text: 'Here' })).messages).toHaveLength(3)
    expect((await c.ok('inbox.reply', { key: t.key, text: 'Here' })).messages).toHaveLength(4)
    const described = { ...again, photo: { id: photo.id, alt: 'The blue one' } }
    expect((await c.ok('inbox.reply', described)).messages).toHaveLength(5)
    expect((await c.ok('inbox.reply', described)).messages).toHaveLength(5)
    expect((await c.ok('audit.list', { action: 'inbox.reply' })).at(-1).summary).toBe(
      'Replied to ana on Bluesky: “(Photo)”',
    )
  })

  test('on X, Mastodon, Facebook and Threads', async () => {
    up.state.xMentions = [
      { id: '970', author_id: '7', text: 'Show me', conversation_id: '970', created_at: now() },
    ]
    await c.ok('inbox.sync')
    const x = (await c.ok('inbox.threads', { channels: ['x'] })).threads[0].author
    const onX = (await answer(x)).sent.at(-1)!.body
    expect(onX).toEqual({
      media: { media_ids: [expect.any(String)] },
      reply: { in_reply_to_tweet_id: '970' },
    })

    await connectMastodon(c)
    up.state.mastoNotifications = [
      {
        id: 'mia',
        type: 'mention',
        created_at: now(),
        account: { id: 'mia', username: 'mia', acct: 'mia', display_name: 'mia' },
        status: { id: 'm1', content: '<p>Show me</p>', visibility: 'public', created_at: now() },
      },
    ]
    expect((await answer('mia')).sent.at(-1)!.body).toMatchObject({
      in_reply_to_id: 'm1',
      media_ids: [expect.any(String)],
    })

    await out('facebook')
    up.state.fbComments = [
      { id: '555_1_f1', from: { id: 'f1', name: 'Fay' }, message: 'Show me', created_time: now() },
    ]
    const fb = (await answer('Fay', { text: 'Here' })).sent
    expect(fb.map((x) => x.path.split('/').at(-1))).toEqual(['photos', 'comments'])
    expect(fb[1].body).toMatchObject({ message: 'Here', attachment_id: expect.any(String) })

    // Threads fetches the photo itself.
    await connectThreads(c)
    up.state.thReplies[await out('threads')] = [
      { id: 'tom', username: 'tom', text: 'Show me', timestamp: now(), media_type: 'TEXT_POST' },
    ]
    const key = await from('tom')
    expect(await c.err('inbox.reply', { key, text: '', photo: { id: photo.id } })).toContain(
      'needs a public address',
    )
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    expect((await answer('tom')).sent[0].body).toMatchObject({
      media_type: 'IMAGE',
      reply_to_id: 'tom',
      image_url: expect.stringContaining('https://post.example.com/media/'),
    })
  })

  test('what a channel cannot send is said before anything goes out', async () => {
    const key = await from('ana')
    const film = await upload(c, FILM, 'film.mp4')
    up.clear()
    const no = (id: string) => c.err('inbox.reply', { key, text: 'Hi', photo: { id } })
    expect(await no(film.id)).toBe('400 A reply takes a photo or a GIF, not a video.')
    expect(await no('gone')).toBe(
      '400 The photo is not in the media library: it was deleted. Add it again.',
    )
    expect(up.find((x) => x.method === 'POST')).toEqual([])

    // The photo did not go up: nothing is out, so it says why, not "Not sure".
    up.fail['pds.example/xrpc/com.atproto.repo.uploadBlob'] = {
      status: 500,
      body: { message: 'Disk full' },
    }
    expect(await no(photo.id)).toBe('400 Bluesky upload failed (500): Disk full')
    expect((await c.ok('inbox.thread', { key })).messages).toHaveLength(5)
  })

  test('through Zernio, it goes with words', async () => {
    await connectZernio(c, 'zernio-linkedin')
    const post = await out('zernio-linkedin')
    up.state.zComments[post] = [
      {
        id: `zl1:${post}:c1`,
        message: 'Show me',
        createdTime: now(),
        from: { id: 'Lena', name: 'Lena', username: null, isOwner: false },
        replies: [],
      },
    ]
    const key = await from('Lena')
    const alone = { key, text: '', photo: { id: photo.id } }
    expect(await c.err('inbox.reply', alone)).toContain('Write a few with it')
    const gif = await upload(c, GIF, 'clap.gif')
    expect(await c.err('inbox.reply', { key, text: 'Ha', photo: { id: gif.id } })).toContain(
      'takes no GIF in a reply',
    )
    expect((await answer('Lena', { text: 'Here' })).sent.at(-1)!.body).toEqual({
      text: 'Here',
      attachmentUrl: expect.stringContaining('https://'),
    })
  })

  test('an AI agent can send one too', async () => {
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'write' })
    const m = mcpClient(s.base, token)
    const call = async (name: string, args = {}) =>
      (await m('tools/call', { name, arguments: args })).body.result.structuredContent
    const [t] = (await call('read_inbox', { channel: 'bluesky' })).items
    await call('reply_to_comment', {
      thread_key: t.thread_key,
      last_read: t.last_read,
      text: 'As asked',
      media_id: photo.id,
    })
    expect((await c.ok('inbox.thread', { key: t.thread_key })).messages.at(-1)).toMatchObject({
      text: 'As asked',
      files: [{ kind: 'photo' }],
    })
  })
})

describe('answer with a photo in the Inbox', () => {
  test(
    'you pick or paste a photo, describe it, and send it with your reply',
    async () => {
      up.state.bskyNotifications = [bluesky('zoe')]
      const key = await from('zoe')
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
      track(page)
      await login(page, 'full', 'Browser')
      await page.goto(`${s.base}/inbox?c=${encodeURIComponent(key)}`)
      const send = page.getByRole('button', { name: 'Send', exact: true })
      expect(await send.isDisabled()).toBe(true)
      const pick = (name: string) =>
        page
          .getByLabel('Photo', { exact: true })
          .setInputFiles({ name, mimeType: 'image/png', buffer: PNG })
      // Left while the photo goes up: it is there on coming back.
      const free = Promise.withResolvers<void>()
      await page.route(/api\/media\?/, async (r) => {
        await free.promise
        await r.continue()
      })
      await pick('one.png')
      await see(page.locator('.replybar'), 'Uploading')
      const sent = page.waitForResponse(/api\/media\?/)
      await page.getByRole('link', { name: 'Media' }).first().click()
      free.resolve()
      await sent
      await page.getByRole('link', { name: 'Inbox' }).first().click()
      await page.locator('.th', { hasText: 'zoe' }).click()
      const alt = page.getByLabel('Alt text for one.png')
      await see(alt)
      await page.getByRole('button', { name: 'Remove one.png' }).click()
      expect(await send.isDisabled()).toBe(true)
      // Pasted, as from a screenshot.
      await page.locator('#reply-in').evaluate(
        (el, bytes) => {
          const clipboardData = new DataTransfer()
          clipboardData.items.add(
            new File([Uint8Array.from(bytes)], 'two.png', { type: 'image/png' }),
          )
          el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true }))
        },
        [...PNG],
      )
      const described = page.getByLabel('Alt text for two.png')
      await see(described)
      await page.getByRole('button', { name: 'Remove two.png' }).click()
      // Dropped on the reply.
      await page.locator('.replybox').dispatchEvent('drop', {
        dataTransfer: await page.evaluateHandle(
          (bytes) => {
            const dt = new DataTransfer()
            dt.items.add(new File([Uint8Array.from(bytes)], 'two.png', { type: 'image/png' }))
            return dt
          },
          [...PNG],
        ),
      })
      await described.fill('A red kite')
      await shot(page, 'answer-with-a-photo')
      // Kept with its conversation, also over a reload.
      await page.reload()
      await page.locator('.th', { hasText: 'zoe' }).click()
      expect(await described.inputValue()).toBe('A red kite')
      await page.locator('#reply-in').fill('Well done')
      await send.click()
      const mine = page.locator('.msg-me')
      await see(mine, 'Well done')
      await see(mine.getByRole('img', { name: 'A red kite' }))
      await shot(page, 'answered-with-a-photo')
      await gone(described)
      await page.close()
    },
    T,
  )
})
