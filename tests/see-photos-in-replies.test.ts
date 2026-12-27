// Photos, videos and GIFs people send with a reply, in the Inbox, and the reply on its platform.
import { describe, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, T, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectMastodon,
  connectThreads,
  mcpClient,
  signIn,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
const now = () => new Date().toISOString()
const picture = 'https://files.example/avatars/photo.png'

/** A post on `channel`, by its id there. */
async function out(channel: string) {
  const p = await c.ok('posts.save', {
    channels: [channel],
    text: `On ${channel}`,
    action: 'now',
  })
  return (await waitForPost(c, p.id, 'published')).targets[0].remoteId as string
}
/** The conversation with `author`. */
async function from(author: string) {
  await c.ok('inbox.sync')
  const { threads } = await c.ok('inbox.threads', {})
  return c.ok('inbox.thread', { key: threads.find((x: any) => x.author === author).key })
}
/** What the picture of a file answers: 200 for one that is there. */
const seen = async (id: string, n: number, cookie = c.cookie) =>
  (await fetch(`${s.base}/reply/${id}/${n}`, { headers: { cookie } })).status

const blob = (id: string) => ({ $type: 'blob', ref: { $link: id }, mimeType: 'image/jpeg' })
const bluesky = (who: string, embed: object, more = {}) => ({
  uri: `at://did:plc:${who}/app.bsky.feed.post/r1`,
  cid: `c${who}`,
  reason: 'reply',
  indexedAt: now(),
  author: { did: `did:plc:${who}`, handle: `${who}.bsky.social`, displayName: who },
  record: { text: '', createdAt: now(), embed },
  ...more,
})

describe('photos in replies', () => {
  test('Bluesky: photos, a video and a GIF come with their reply, sensitive ones only by name', async () => {
    c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const images = [{ alt: 'A red kite', image: blob('one') }, { image: blob('two') }]
    up.state.bskyNotifications = [
      bluesky('ana', { $type: 'app.bsky.embed.images', images }),
      bluesky('vic', { $type: 'app.bsky.embed.video', video: blob('film') }),
      bluesky('gil', {
        $type: 'app.bsky.embed.external',
        external: {
          uri: 'https://media.tenor.com/x/clap.gif?hh=1',
          thumb: blob('gif'),
          description: 'Alt: Clapping',
        },
      }),
      bluesky(
        'nia',
        { media: { $type: 'app.bsky.embed.images', images: [images[1]] } },
        { labels: [{ val: 'nudity' }] },
      ),
      // A link has its address in the words already.
      bluesky('lin', { external: { uri: 'https://example.com', thumb: blob('page') } }),
    ]
    const ana = (await from('ana')).messages[0]
    expect(ana).toMatchObject({
      text: '',
      url: 'https://bsky.app/profile/did:plc:ana/post/r1',
      files: [
        { kind: 'photo', alt: 'A red kite', shown: true },
        { kind: 'photo', alt: '', shown: true },
      ],
    })
    up.clear()
    expect([await seen(ana.id, 0), await seen(ana.id, 2)]).toEqual([200, 404])
    expect(up.find((x) => x.host === 'cdn.bsky.app').map((x) => x.path)).toEqual([
      '/img/feed_thumbnail/plain/did:plc:ana/one@jpeg',
    ])
    expect(await seen(ana.id, 0, '')).toBe(401)
    expect((await from('vic')).messages[0].files).toEqual([{ kind: 'video', alt: '', shown: true }])
    expect((await from('gil')).messages[0].files).toEqual([
      { kind: 'gif', alt: 'Clapping', shown: true },
    ])
    const nia = (await from('nia')).messages[0]
    expect(nia.files).toEqual([{ kind: 'photo', alt: '', shown: false }])
    expect(await seen(nia.id, 0)).toBe(404)
    expect((await from('lin')).messages[0].files).toEqual([])
    // In the list each still says something.
    const { threads } = await c.ok('inbox.threads', {})
    const snippet = (who: string) => threads.find((x: any) => x.author === who).snippet
    expect(['ana', 'vic', 'gil', 'lin'].map(snippet)).toEqual([
      '(2 files)',
      '(Video)',
      '(GIF)',
      '(No text, only media)',
    ])
  })

  test('Facebook, Threads and Mastodon: the photo comes, and a link to the reply', async () => {
    await out('facebook')
    const comment = (id: string, name: string, attachment: object) => ({
      id: `555_1_${id}`,
      from: { id, name },
      message: 'Look',
      created_time: now(),
      permalink_url: `https://www.facebook.com/${id}`,
      attachment,
    })
    const media = { image: { src: picture } }
    up.state.fbComments = [
      comment('f1', 'Fay', { type: 'photo', media }),
      comment('f2', 'Lee', { type: 'share', media }),
    ]
    const fay = (await from('Fay')).messages[0]
    expect(fay).toMatchObject({
      text: 'Look',
      url: 'https://www.facebook.com/f1',
      files: [{ kind: 'photo', shown: true }],
    })
    expect(await seen(fay.id, 0)).toBe(200)
    // A link's card is no photo of theirs.
    expect((await from('Lee')).messages[0].files).toEqual([])

    await connectThreads(c)
    const reply = (id: string, more: object) => ({
      id,
      username: id,
      text: 'Look',
      timestamp: now(),
      permalink: `https://www.threads.com/@${id}`,
      ...more,
    })
    up.state.thReplies[await out('threads')] = [
      reply('tom', { media_type: 'TEXT_POST' }),
      reply('tia', {
        media_type: 'CAROUSEL_ALBUM',
        media_url: picture,
        children: { data: [{ id: '1' }, { id: '2' }] },
      }),
      reply('ted', { media_type: 'VIDEO', media_url: 'no', thumbnail_url: picture }),
    ]
    const tia = (await from('tia')).messages[0]
    expect(tia).toMatchObject({
      url: 'https://www.threads.com/@tia',
      files: [
        { kind: 'photo', shown: true },
        { kind: 'photo', shown: false },
      ],
    })
    expect(await seen(tia.id, 0)).toBe(200)
    expect((await from('ted')).messages[0].files).toMatchObject([{ kind: 'video', shown: true }])
    expect((await from('tom')).messages[0].files).toEqual([])

    await connectMastodon(c)
    const toot = (name: string, more: object) => ({
      id: name,
      type: 'mention',
      created_at: now(),
      account: { id: name, username: name, acct: name, display_name: name },
      status: {
        id: `s${name}`,
        url: `https://masto.example/@${name}/1`,
        content: '<p>Look</p>',
        ...more,
      },
    })
    const image = { type: 'image', preview_url: picture, description: 'My cat' }
    up.state.mastoNotifications = [
      toot('mia', { media_attachments: [image, { type: 'audio' }] }),
      toot('max', { media_attachments: [image], sensitive: true }),
    ]
    expect((await from('mia')).messages[0]).toMatchObject({
      url: 'https://masto.example/@mia/1',
      files: [{ kind: 'photo', alt: 'My cat', shown: true }],
    })
    expect((await from('max')).messages[0].files).toEqual([
      { kind: 'photo', alt: 'My cat', shown: false },
    ])
  })

  test('X: a photo is named, with a link to it, and no more is asked of X', async () => {
    up.state.xMentions = [
      {
        id: '900',
        text: 'Look, like https://t.co/a https://t.co/b',
        entities: {
          urls: [
            { url: 'https://t.co/a', expanded_url: 'https://example.com/kites?n=1' },
            { url: 'https://t.co/b', expanded_url: 'https://x.com/x', media_key: '3_1' },
          ],
        },
        author_id: '7',
        conversation_id: '1',
        created_at: now(),
        attachments: { media_keys: ['3_1', '13_2', '16_3'] },
      },
    ]
    expect((await from('Xavier')).messages[0]).toMatchObject({
      // The short links as they were written, without the one to the files.
      text: 'Look, like https://example.com/kites?n=1',
      url: 'https://x.com/i/status/900',
      files: ['photo', 'video', 'gif'].map((kind) => ({ kind, shown: false })),
    })
    const [asked] = up.find((x) => x.path.endsWith('/mentions'))
    expect(asked.query.expansions).toBeUndefined()
  })

  test(
    'the Inbox shows the photo, and says what it was once the platform has it no more',
    async () => {
      const page = await (await browser.newContext()).newPage()
      track(page)
      await login(page, 'full', 'Browser')
      const open = async (who: string) => {
        const { key } = await from(who)
        await page.goto(`${s.base}/inbox?c=${encodeURIComponent(key)}`)
        await see(page.locator('.ib-head'), who)
      }
      await open('ana')
      const kite = page.getByRole('img', { name: 'A red kite' })
      await see(kite)
      expect(
        await kite.evaluate((i: HTMLImageElement) => i.decode().then(() => i.naturalWidth)),
      ).toBeGreaterThan(0)
      expect(await page.locator('.bubble').count()).toBe(0)
      expect(
        await page.getByRole('link', { name: 'Open this reply on Bluesky' }).getAttribute('href'),
      ).toBe('https://bsky.app/profile/did:plc:ana/post/r1')
      await shot(page, 'reply-photos')

      await open('vic')
      await see(page.locator('.msg-files'), 'Video')
      await shot(page, 'reply-video')

      up.fail['files.example/avatars/photo.png'] = { status: 403, body: {}, times: 99 }
      await open('mia')
      await see(page.locator('.msg-files'), 'Photo: My cat')
      await shot(page, 'reply-gone')
      await open('Xavier')
      await see(page.locator('.msg-files'), 'GIF')
      const link = page.locator('.bubble').getByRole('link')
      expect(await link.innerText()).toBe('https://example.com/kites?n=1')
      expect(await link.getAttribute('href')).toBe('https://example.com/kites?n=1')
      await shot(page, 'reply-x')
    },
    T,
  )

  test('an assistant reads what came with a reply', async () => {
    const { token } = await c.ok('tokens.create', { name: 'Agent', scope: 'read' })
    const m = mcpClient(s.base, token)
    const r = await m('tools/call', { name: 'read_inbox', arguments: { q: 'mia' } })
    expect(r.body.result.structuredContent.items[0].messages[0]).toMatchObject({
      url: 'https://masto.example/@mia/1',
      files: [{ kind: 'photo', alt: 'My cat' }],
    })
  })
})
