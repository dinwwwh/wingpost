// What you post on one channel in its own app goes to your other channels too.
import { beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectDiscord,
  connectInstagram,
  connectMastodon,
  connectTelegram,
  connectThreads,
  mp4,
  PNG,
  serverDb,
  signIn,
  until,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectMastodon(c)
  await connectTelegram(c)
  await connectThreads(c)
  await connectInstagram(c)
  await c.ok('settings.finishSetup')
  up.state.feeds['/one.png'] = Buffer.from(PNG)
  up.state.feeds['/clip.mp4'] = Buffer.from(mp4(3))
})
beforeEach(async () => {
  for (const f of await c.ok('feeds.list')) await c.ok('feeds.remove', { id: f.id })
  const left = await c.ok('posts.list', { status: ['draft', 'scheduled', 'failed'] })
  for (const p of left) await c.ok('posts.remove', { id: p.id })
  up.state.listed = {}
  up.clear()
})
const drafts = (): Promise<any[]> => c.ok('posts.list', { status: ['draft'] })
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()

/** The 10 minutes until the next look are over; waits until it is done. */
async function look() {
  const db = serverDb(s)
  try {
    db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'feeds.own' AND status = 'pending'")
    const next = db.query(
      "SELECT 1 FROM jobs WHERE kind = 'feeds.own' AND status = 'pending' AND run_at > ?",
    )
    await until(async () => !!next.get(Date.now()))
  } finally {
    db.close()
  }
}
const copy = (from: string, channels: string[], become = 'draft') =>
  c.ok('feeds.add', { from, channels, become, text: '{title}' })

const onBluesky = (...posts: { key: string; min?: number; record: object }[]) => {
  up.state.listed['/xrpc/app.bsky.feed.getAuthorFeed'] = {
    feed: posts.map(({ key, min = 5, record }) => ({
      post: {
        uri: `at://did:plc:me/app.bsky.feed.post/${key}`,
        author: { handle: 'me.bsky.social' },
        record: { createdAt: ago(min), ...record },
        indexedAt: ago(min),
      },
    })),
  }
}
const onInstagram = (...posts: { id: string; caption: string; media_type: string }[]) => {
  up.state.listed['/v26.0/88/media'] = {
    data: posts.map((x) => ({
      permalink: `https://www.instagram.com/p/${x.id}/`,
      timestamp: ago(5),
      ...x,
    })),
  }
}

describe('what you post on a channel yourself', () => {
  test('a new post on Bluesky becomes a draft for the others, with its photo and link', async () => {
    const old = { key: 'old', record: { text: 'From yesterday' } }
    onBluesky(old)
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
    await login(page, 'full', 'Notebook')
    await page.goto(`${s.base}settings/planning`)
    await page.getByRole('button', { name: 'Add a source' }).click()
    await page.getByLabel('From').selectOption({ label: 'What I post on Bluesky myself' })
    // It goes to other channels only, as it is.
    expect(await page.getByRole('checkbox', { name: 'Bluesky' }).count()).toBe(0)
    expect(await page.getByLabel('Text of each post').count()).toBe(0)
    await page.getByRole('checkbox', { name: 'Mastodon' }).check()
    await page.getByRole('button', { name: 'Posts right away' }).click()
    await see(page.locator('.grp-edit'), 'A text too long for a channel is a thread there.')
    await shot(page, 'copy-new')
    await page.getByRole('button', { name: 'Drafts' }).click()
    await page.getByRole('button', { name: 'Add', exact: true }).click()
    await see(page.locator('.feed'), 'What you post on Bluesky')
    await see(page.locator('.feed'), 'As drafts. Newest now: From yesterday')
    await shot(page, 'copy')
    const [line] = await c.ok('audit.list', { action: 'settings.feeds' })
    expect(line.summary).toBe('New posts you make on Bluesky become drafts for Mastodon')
    await page.close()

    // One sent from here is on the others already, or was not meant for them.
    const sent = await c.ok('posts.save', { channels: ['bluesky'], text: 'Sent', action: 'now' })
    const { targets } = await waitForPost(c, sent.id, 'published')
    const key = targets[0].remoteId.split('/').at(-1)
    const embed = { images: [{ alt: 'A red dot', image: { ref: { $link: 'blob1' } } }] }
    onBluesky(
      { key: 'photo', min: 1, record: { text: 'Fresh bread', embed } },
      {
        key: 'link',
        min: 2,
        record: { text: 'Worth a read', embed: { external: { uri: 'https://news.example/a' } } },
      },
      {
        key: 'quote',
        min: 3,
        record: {
          text: 'So true',
          embed: { record: { uri: 'at://did:plc:ana/app.bsky.feed.post/3abc' } },
        },
      },
      { key, record: { text: 'Sent' } },
      old,
    )
    up.state.listed['/xrpc/app.bsky.feed.getPosts'] = { posts: [{ record: { embed } }] }
    up.state.listed['/xrpc/com.atproto.sync.getBlob'] = PNG
    await look()
    const made = await drafts()
    expect(made.map((p): string => p.text).toSorted()).toEqual([
      'Fresh bread',
      'So true\n\nhttps://bsky.app/profile/did:plc:ana/post/3abc',
      'Worth a read\n\nhttps://news.example/a',
    ])
    const bread = made.find((p) => p.text === 'Fresh bread')
    expect(bread).toMatchObject({ channels: ['mastodon'], note: null })
    expect(bread.media).toMatchObject([{ kind: 'image', alt: 'A red dot' }])
    // Never twice.
    await look()
    expect((await drafts()).length).toBe(3)
  })

  test('the last ten you posted there can become drafts too, whatever new ones become', async () => {
    const day = 24 * 60
    onBluesky(
      ...Array.from({ length: 12 }, (_, i) => ({
        key: `past${i}`,
        min: (i + 10) * day,
        record: { text: `${i + 10} days ago` },
      })),
    )
    const input = { from: 'bluesky', channels: ['mastodon'], become: 'now', text: '{title}' }
    await c.ok('feeds.add', { ...input, past: true })
    await until(async () => (await drafts()).length === 10)
    await look()
    const made = (await drafts()).map((p): string => p.text)
    expect(made.length).toBe(10)
    expect(made).toContain('10 days ago')
    expect(made).not.toContain('20 days ago')
  })

  test('a post on Instagram goes out right away; a video it keeps back is left for you to add', async () => {
    onInstagram()
    await copy('instagram', ['mastodon', 'bluesky'], 'now')
    onInstagram(
      { id: '701', caption: 'Two photos', media_type: 'CAROUSEL_ALBUM' },
      { id: '702', caption: 'With a hit song', media_type: 'VIDEO' },
    )
    const file = (id: string, more = {}) => ({
      id,
      media_type: 'IMAGE',
      media_url: 'https://files.example/one.png',
      ...more,
    })
    up.state.listed['/v26.0/701'] = {
      id: '701',
      media_type: 'CAROUSEL_ALBUM',
      children: { data: [{ id: '711' }, { id: '712' }] },
    }
    up.state.listed['/v26.0/711'] = file('711', { alt_text: 'The shop' })
    up.state.listed['/v26.0/712'] = file('712')
    up.state.listed['/v26.0/702'] = { id: '702', media_type: 'VIDEO' }
    await look()
    const out = await until(async () => {
      const all = await c.ok<any[]>('posts.list', { status: ['published'] })
      return all.find((p) => p.text === 'Two photos')
    })
    expect(out.media.map((m: any) => m.alt)).toEqual(['The shop', ''])
    expect(out.targets.map((t: any) => t.channelId).toSorted()).toEqual(['bluesky', 'mastodon'])
    expect(await drafts()).toMatchObject([
      {
        text: 'With a hit song',
        media: [],
        note: 'Not every photo or video could be copied from Instagram. Add what is missing: https://www.instagram.com/p/702/',
      },
    ])
  })

  test('posts on Facebook, Threads and Mastodon bring their files too', async () => {
    const png = 'https://files.example/one.png'
    up.state.listed['/v25.0/555/posts'] = { data: [] }
    up.state.listed['/v1.0/me/threads'] = { data: [] }
    up.state.listed['/api/v1/accounts/101/statuses'] = []
    await copy('facebook', ['bluesky'])
    await copy('threads', ['bluesky'])
    await copy('mastodon', ['bluesky'])

    const album = (more: object) => ({ data: [{ media_type: 'album', ...more }] })
    up.state.listed['/v25.0/555/posts'] = {
      data: [
        {
          id: '555_80',
          message: 'On Facebook',
          permalink_url: 'https://www.facebook.com/555/posts/80',
          created_time: ago(3),
          attachments: album({}),
        },
        {
          id: '555_81',
          message: 'A page I like',
          permalink_url: 'https://www.facebook.com/555/posts/81',
          created_time: ago(4),
          attachments: { data: [{ media_type: 'link', unshimmed_url: 'https://news.example/b' }] },
        },
      ],
    }
    up.state.listed['/v25.0/555_80'] = {
      attachments: album({
        subattachments: {
          data: [
            { media_type: 'photo', media: { image: { src: png } }, target: { id: '901' } },
            { media_type: 'video', media: { source: 'https://files.example/clip.mp4' } },
          ],
        },
      }),
    }
    up.state.listed['/v25.0/901'] = {
      alt_text: 'The full one',
      images: [
        { width: 100, source: 'https://files.example/none.png' },
        { width: 2000, source: png },
      ],
    }
    up.state.listed['/v1.0/me/threads'] = {
      data: [
        {
          id: '801',
          text: 'On Threads',
          permalink: 'https://www.threads.com/@me/post/801',
          timestamp: ago(3),
          media_type: 'VIDEO',
        },
      ],
    }
    up.state.listed['/v1.0/801'] = {
      id: '801',
      media_type: 'VIDEO',
      media_url: 'https://files.example/clip.mp4',
    }
    const status = {
      id: 's9',
      url: 'https://social.example/@me/s9',
      created_at: ago(3),
      visibility: 'public',
      content: '<p>On Mastodon</p>',
      media_attachments: [{ type: 'image', url: png, description: 'From there' }],
    }
    up.state.listed['/api/v1/accounts/101/statuses'] = [status]
    up.state.listed['/api/v1/statuses/s9'] = status
    await look()
    const files = Object.fromEntries(
      (await drafts()).map((p) => [p.text, p.media.map((m: any) => `${m.kind} ${m.alt}`.trim())]),
    )
    expect(files).toEqual({
      'On Facebook': ['image The full one', 'video'],
      'A page I like\n\nhttps://news.example/b': [],
      'On Threads': ['video'],
      'On Mastodon': ['image From there'],
    })
  })

  test('a post for followers only goes nowhere, and one with a warning waits as a draft', async () => {
    up.state.listed['/api/v1/accounts/101/statuses'] = []
    await copy('mastodon', ['bluesky'], 'now')
    const status = (id: string, more: object) => ({
      id,
      url: `https://social.example/@me/${id}`,
      created_at: ago(3),
      visibility: 'public',
      media_attachments: [],
      ...more,
    })
    up.state.listed['/api/v1/accounts/101/statuses'] = [
      status('s21', { content: '<p>Just for you</p>', visibility: 'private' }),
      status('s22', { content: '<p>He did it</p>', sensitive: true, spoiler_text: 'The ending' }),
    ]
    await look()
    expect(await drafts()).toMatchObject([{ text: 'He did it', warning: 'The ending' }])
    expect((await c.ok('posts.list', { q: 'Just for you' })).length).toBe(0)
  })

  test('a link behind words goes along with its address, and no code of an emoji', async () => {
    up.state.listed['/api/v1/accounts/101/statuses'] = []
    onBluesky()
    await copy('mastodon', ['x'])
    await copy('bluesky', ['x'])
    const a = (to: string, words: string, more = '') => `<a href="${to}"${more}>${words}</a>`
    up.state.listed['/api/v1/accounts/101/statuses'] = [
      {
        id: 'k1',
        url: 'https://social.example/@me/k1',
        created_at: ago(3),
        visibility: 'public',
        media_attachments: [],
        emojis: [{ shortcode: 'blobcat' }],
        content: `<p>:blobcat: See ${a('https://cafe.example/?a=1&amp;b=2', 'the menu')}, ${a(
          'https://cafe.example/a/long/one',
          '<span class="invisible">https://</span><span>cafe.example/a</span><span class="invisible">/long/one</span>',
        )} ${a('https://social.example/tags/cake', '#<span>cake</span>', ' class="mention hashtag"')} :blobcat: at 9:30:00</p>`,
      },
    ]
    const facet = (byteStart: number, byteEnd: number, uri: string) => ({
      index: { byteStart, byteEnd },
      features: [{ $type: 'app.bsky.richtext.facet#link', uri }],
    })
    onBluesky({
      key: 'k',
      record: {
        text: 'Read more or cafe.example/long...',
        facets: [
          facet(0, 9, 'https://cafe.example/a'),
          facet(13, 33, 'https://cafe.example/longer'),
        ],
      },
    })
    await look()
    expect(new Set((await drafts()).map((p) => p.text))).toEqual(
      new Set([
        'See the menu (https://cafe.example/?a=1&b=2), https://cafe.example/a/long/one #cake at 9:30:00',
        'Read more (https://cafe.example/a) or https://cafe.example/longer',
      ]),
    )
  })

  test('someone named in it is not taken for another person of that name', async () => {
    const status = (id: string, content: string, mentions: object[]) => ({
      id,
      url: `https://social.example/@me/${id}`,
      created_at: ago(3),
      visibility: 'public',
      media_attachments: [],
      content: `<p>${content}</p>`,
      mentions,
    })
    const thanks = [
      status(
        'm1',
        'Thanks <a href="https://social.example/@ann">@<span>ann</span></a>, <a href="https://b.example/@bo">@<span>bo</span></a>. See a@b.example',
        [
          { username: 'ann', acct: 'ann' },
          { username: 'bo', acct: 'bo@b.example' },
        ],
      ),
    ]
    await c.ok('mentions.save', { name: 'Anna', on: { mastodon: 'Ann@social.example', x: 'annx' } })
    up.state.listed['/api/v1/accounts/101/statuses'] = []
    await copy('mastodon', ['x', 'bluesky'])
    up.state.listed['/api/v1/accounts/101/statuses'] = thanks
    await look()
    // Anna is known; whoever is @bo on X is not the one meant.
    const [draft] = await drafts()
    expect(draft.text).toBe('Thanks @Anna, bo. See a@b.example')
    up.clear()
    const { id, channels, text } = draft
    await c.ok('posts.save', { id, channels, text, action: 'now' })
    await waitForPost(c, id, 'published')
    const [tweet] = up.find((x) => x.path === '/2/tweets')
    expect(tweet.body.text).toBe('Thanks @annx, bo. See a@b.example')
    await c.ok('mentions.remove', { name: 'Anna' })

    onBluesky()
    await copy('bluesky', ['x'])
    onBluesky({ key: 'n', record: { text: 'With @cafe.bsky.social and @bar.example' } })
    await look()
    expect((await drafts()).map((p) => p.text)).toEqual(['With cafe and bar.example'])
  })

  test('a photo marked as not for everyone keeps its mark, and waits as a draft', async () => {
    onBluesky()
    up.state.listed['/api/v1/accounts/101/statuses'] = []
    await copy('bluesky', ['mastodon'], 'now')
    await copy('mastodon', ['bluesky'], 'now')
    const embed = { images: [{ alt: 'A statue', image: { ref: { $link: 'blob1' } } }] }
    const labels = { values: [{ val: 'nudity' }] }
    onBluesky({ key: 'art', record: { text: 'Marble', embed, labels } })
    const files = [{ id: 'm1', type: 'image', url: 'https://files.example/dot.png' }]
    up.state.listed['/api/v1/accounts/101/statuses'] = [
      {
        id: 's31',
        url: 'https://social.example/@me/s31',
        content: '<p>At the beach</p>',
        created_at: ago(3),
        visibility: 'public',
        sensitive: true,
        spoiler_text: '',
        media_attachments: files,
      },
    ]
    up.state.listed['/api/v1/statuses/s31'] = { id: 's31', media_attachments: files }
    await look()
    const all = await drafts()
    expect(all.toSorted((a, b) => a.text.localeCompare(b.text))).toMatchObject([
      { text: 'At the beach', sensitive: 'suggestive', warning: null },
      { text: 'Marble', sensitive: 'nudity', warning: null },
    ])
  })

  test('a Threads post with a spoiler waits as a draft too', async () => {
    up.state.listed['/v1.0/me/threads'] = { data: [] }
    await copy('threads', ['bluesky'], 'now')
    const made = (id: string, more: object) => ({
      id,
      text: `Post ${id}`,
      permalink: `https://www.threads.com/@me/post/${id}`,
      timestamp: ago(3),
      media_type: 'TEXT_POST',
      ...more,
    })
    up.state.listed['/v1.0/me/threads'] = {
      data: [
        made('811', { text_entities: [{ entity_type: 'SPOILER', offset: 0, length: 4 }] }),
        made('812', { is_spoiler_media: false, text_entities: [] }),
      ],
    }
    await look()
    expect(await drafts()).toMatchObject([{ text: 'Post 811', warning: 'Spoiler' }])
    expect(await c.ok('posts.list', { q: 'Post 812' })).toMatchObject([{ warning: null }])
  })

  test('two channels can copy each other: a post never comes back', async () => {
    onBluesky()
    up.state.listed['/api/v1/accounts/101/statuses'] = []
    await copy('bluesky', ['mastodon'], 'now')
    await copy('mastodon', ['bluesky'], 'now')
    onBluesky({ key: 'round', record: { text: 'Round and round' } })
    await look()
    const out = await until(async () => {
      const all = await c.ok<any[]>('posts.list', { status: ['published'] })
      return all.find((p) => p.text === 'Round and round')
    })
    const [there] = out.targets
    up.state.listed['/api/v1/accounts/101/statuses'] = [
      {
        id: there.remoteId,
        url: there.remoteUrl,
        created_at: ago(0),
        visibility: 'public',
        content: '<p>Round and round</p>',
        media_attachments: [],
      },
    ]
    await look()
    const all = await c.ok<any[]>('posts.list', { q: 'round' })
    expect(all.length).toBe(1)
  })

  test('a thread comes over whole, each photo on its post; answers to others do not', async () => {
    onBluesky()
    up.state.listed['/v1.0/me/threads'] = { data: [] }
    await copy('bluesky', ['mastodon'])
    await copy('threads', ['mastodon'])
    const at = (key: string) => `at://did:plc:me/app.bsky.feed.post/${key}`
    const after = (uri: string) => ({ reply: { root: { uri: at('t1') }, parent: { uri } } })
    const embed = { images: [{ alt: 'The top', image: { ref: { $link: 'blob1' } } }] }
    onBluesky(
      { key: 't3', min: 1, record: { text: 'And down again', embed, ...after(at('t2')) } },
      { key: 't2', min: 2, record: { text: 'Half way', ...after(at('t1')) } },
      { key: 'theirs', min: 2, record: { text: 'Well done!', ...after('at://did:plc:ana/x/1') } },
      { key: 't1', min: 3, record: { text: 'Up the hill' } },
    )
    up.state.listed['/v1.0/me/replies'] = {
      data: [
        { id: '812', text: 'Threads two', timestamp: ago(1), replied_to: { id: '811' } },
        { id: '813', text: 'Nice, Ana', timestamp: ago(1), replied_to: { id: '999' } },
      ],
    }
    up.state.listed['/v1.0/me/threads'] = {
      data: [{ id: '811', text: 'Threads one', permalink: 'https://t.example', timestamp: ago(2) }],
    }
    up.state.listed['/xrpc/com.atproto.sync.getBlob'] = PNG
    // Which post has the photo is asked for each.
    up.state.listed['/xrpc/app.bsky.feed.getPosts'] = { posts: [{ record: { embed } }] }
    await look()
    const made = (await drafts()).map((p) => [p.text, ...p.thread])
    expect(made).toContainEqual(['Up the hill', 'Half way', 'And down again'])
    expect(made).toContainEqual(['Threads one', 'Threads two'])
    expect(made).toHaveLength(2)
    const hill = (await drafts()).find((p) => p.text === 'Up the hill')
    expect(hill.media.map((m: any) => m.part)).toEqual([0, 1, 2])
  })

  test('when one of two photos cannot be copied, the other is there and a note says so', async () => {
    onInstagram()
    await copy('instagram', ['mastodon'], 'now')
    onInstagram({ id: '751', caption: 'Half', media_type: 'CAROUSEL_ALBUM' })
    up.state.listed['/v26.0/751'] = {
      id: '751',
      media_type: 'CAROUSEL_ALBUM',
      children: { data: [{ id: '761' }, { id: '762' }] },
    }
    const file = (id: string, name: string) => ({
      id,
      media_type: 'IMAGE',
      media_url: `https://files.example/${name}.png`,
    })
    up.state.listed['/v26.0/761'] = file('761', 'gone')
    up.state.listed['/v26.0/762'] = file('762', 'one')
    await look()
    const [half] = await drafts()
    expect(half.media.map((m: any) => m.name)).toEqual(['Half 1'])
    expect(half.note).toStartWith('Not every photo or video could be copied from Instagram.')
  })

  test('a later post of a thread that only followers may see stays there', async () => {
    up.state.listed['/api/v1/accounts/101/statuses'] = []
    await copy('mastodon', ['bluesky'])
    const status = (id: string, more: object) => ({
      id,
      url: `https://social.example/@me/${id}`,
      created_at: ago(3),
      visibility: 'public',
      media_attachments: [],
      ...more,
    })
    up.state.listed['/api/v1/accounts/101/statuses'] = [
      status('w3', { content: '<p>The end</p>', spoiler_text: 'Plot', in_reply_to_id: 'w1' }),
      status('w2', { content: '<p>Secret</p>', visibility: 'private', in_reply_to_id: 'w1' }),
      status('w1', { content: '<p>The film</p>' }),
    ]
    await look()
    expect(await drafts()).toMatchObject([
      { text: 'The film', thread: ['The end'], warning: 'Plot' },
    ])
  })

  test('a post on Threads with a part that cannot be copied waits for you', async () => {
    up.state.listed['/v1.0/me/threads'] = { data: [] }
    await copy('threads', ['bluesky'], 'now')
    const post = (id: string, text: string, more: object) => ({
      id,
      text,
      permalink: `https://t.example/${id}`,
      timestamp: ago(2),
      ...more,
    })
    up.state.listed['/v1.0/me/threads'] = {
      data: [
        post('831', 'So true', { is_quote_post: true }),
        post('832', 'My long story', { text_attachment: { plaintext: 'Once upon a time' } }),
        post('833', 'This!', { gif_url: 'https://giphy.example/1.gif' }),
      ],
    }
    await look()
    const notes = Object.fromEntries((await drafts()).map((p) => [p.text, p.note]))
    expect(notes).toEqual({
      'So true': 'The post it quotes is not in this copy. See https://t.example/831',
      'This!': 'Its GIF is not in this copy. See https://t.example/833',
    })
    // A long text whose rest opens with a press is copied whole.
    await until(async () => {
      const all = await c.ok<any[]>('posts.list', { status: ['published'] })
      return all.some((p) => p.text === 'My long story\n\nOnce upon a time')
    })
  })

  test('a poll stays a draft, as not every channel has polls', async () => {
    up.state.listed['/v1.0/me/threads'] = { data: [] }
    await copy('threads', ['bluesky'], 'now')
    up.state.listed['/v1.0/me/threads'] = {
      data: [
        {
          id: '821',
          text: 'Tea or coffee?',
          permalink: 'https://t.example/821',
          timestamp: ago(2),
          media_type: 'TEXT_POST',
          poll_attachment: {
            option_a: 'Tea',
            option_b: 'Coffee',
            expiration_timestamp: ago(-3 * 1440),
          },
        },
      ],
    }
    await look()
    expect(await drafts()).toMatchObject([
      { text: 'Tea or coffee?', poll: { options: ['Tea', 'Coffee'], days: 3 } },
    ])
  })

  describe('from a Telegram channel', () => {
    const mine = { id: -1001234, username: 'mychannel', type: 'channel' }
    const post = (message_id: number, m: object, min = 5) => ({
      channel_post: {
        message_id,
        chat: mine,
        date: Math.floor(Date.now() / 1000) - min * 60,
        ...m,
      },
    })
    const start = async (become: string, to = ['bluesky', 'mastodon']) => {
      up.state.tgUpdates = [post(1, { text: 'There before' })]
      up.state.listed['/file/bot42:tg-secret/one.jpg'] = PNG
      up.state.listed['/file/bot42:tg-secret/clip.mp4'] = mp4(3)
      await copy('telegram', to, become)
    }

    test('it goes to the others with its photos, and each linked word has its address', async () => {
      await start('draft')
      const photo = [{ file_id: 'small.jpg' }, { file_id: 'one.jpg' }]
      up.state.tgUpdates.push(
        post(2, {
          text: 'We are open. See the menu or cafe.example.',
          entities: [
            { type: 'bold', offset: 0, length: 6 },
            { type: 'text_link', offset: 21, length: 4, url: 'https://cafe.example/menu' },
            { type: 'text_link', offset: 29, length: 12, url: 'https://cafe.example/' },
          ],
        }),
        post(3, { media_group_id: 'a', photo, caption: 'Too early' }),
        post(4, { media_group_id: 'a', video: { file_id: 'clip.mp4' } }),
        {
          edited_channel_post: {
            ...post(3, { photo }).channel_post,
            media_group_id: 'a',
            caption: 'New cakes',
          },
        },
        // Not posts of yours to copy.
        post(5, { text: 'From another channel', chat: { ...mine, id: -1005678, username: 'b' } }),
        post(6, { text: 'Said by someone else', forward_origin: { type: 'channel' } }),
        post(7, { sticker: { file_id: 'cat' } }),
        post(8, { new_chat_title: 'My channel' }),
        { edited_channel_post: post(0, { text: 'An old one, changed' }, 9000).channel_post },
        // More of its album may come.
        post(9, { text: 'Just now' }, 0),
      )
      await look()
      const got = await drafts()
      const words =
        'We are open. See the menu (https://cafe.example/menu) or https://cafe.example/.'
      expect(new Map(got.map((p) => [p.text, p.media.length]))).toEqual(
        new Map([
          [words, 0],
          ['New cakes', 2],
        ]),
      )
      await look()
      expect(await drafts()).toHaveLength(2)
      // The bot's messages are left there for other apps.
      for (const x of up.find((x) => x.path.endsWith('/getUpdates'))) expect(x.body).toEqual({})
      expect(JSON.stringify([got, await c.ok('audit.list')])).not.toContain('tg-secret')
    })

    const quoting = {
      text: 'She said:\nGood bread\n\nis slow.\nType BREAD here',
      entities: [
        { type: 'blockquote', offset: 10, length: 20 },
        { type: 'bold', offset: 10, length: 4 },
        { type: 'code', offset: 36, length: 5 },
      ],
    }

    test('Discord gets it with the same bold words and links', async () => {
      await connectDiscord(c)
      await start('draft', ['discord', 'bluesky'])
      up.state.tgUpdates.push(
        post(2, {
          text: 'Open late\ntoday: see the menu, cafe.example',
          entities: [
            { type: 'bold', offset: 0, length: 15 },
            { type: 'italic', offset: 5, length: 4 },
            { type: 'text_link', offset: 21, length: 8, url: 'https://cafe.example/menu' },
            { type: 'text_link', offset: 31, length: 12, url: 'https://cafe.example/' },
          ],
        }),
        post(3, {
          text: 'Write to us (or [here])',
          entities: [
            { type: 'bold', offset: 0, length: 5 },
            { type: 'text_link', offset: 9, length: 2, url: 'tg://user?id=5' },
          ],
        }),
        post(4, {
          text: 'cafe.example has the menu',
          entities: [
            { type: 'bold', offset: 0, length: 12 },
            { type: 'text_link', offset: 0, length: 12, url: 'https://cafe.example/' },
            // Only half of the link: its address would be said twice elsewhere.
            { type: 'bold', offset: 17, length: 3 },
            { type: 'text_link', offset: 17, length: 8, url: 'https://cafe.example/menu' },
          ],
        }),
        // On Bluesky the signs of a quote and of code would show.
        post(5, quoting),
      )
      await look()
      const got = await drafts()
      expect(new Set(got.map((p) => p.text))).toEqual(
        new Set([
          '**Open** **_late_**\n**today**: see [the menu](https://cafe.example/menu), https://cafe.example/',
          '**Write** to us (tg://user?id=5) (or [here])',
          '**https://cafe.example/** has [the menu](https://cafe.example/menu)',
          'She said:\n**Good** bread\n\nis slow.\nType BREAD here',
        ]),
      )
    })

    test('Discord gets the quotes and code too', async () => {
      await start('draft', ['discord'])
      const pre = { type: 'pre', offset: 4, length: 18, language: 'sh' }
      up.state.tgUpdates.push(
        post(2, quoting),
        post(3, { text: 'Run\ncd bread\n  ls `*.md`\nnow', entities: [{ ...pre, length: 21 }] }),
        // Code that others could not tell from the words around it stays as words.
        post(4, {
          text: 'the fs here, a`b\nand ``` too',
          entities: [
            { type: 'code', offset: 4, length: 1 },
            { type: 'code', offset: 13, length: 3 },
            { type: 'pre', offset: 17, length: 11 },
          ],
        }),
      )
      await look()
      expect(new Set((await drafts()).map((p) => p.text))).toEqual(
        new Set([
          'She said:\n> **Good** bread\n>\n> is slow.\nType `BREAD` here',
          'Run\n```\ncd bread\n  ls `*.md`\n```\nnow',
          'the fs here, a`b\nand ``` too',
        ]),
      )
    })

    test('long bold words have no marks left in the thread they become on Bluesky', async () => {
      await start('now', ['discord', 'bluesky'])
      const text = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ')
      const entities = [{ type: 'bold', offset: 0, length: text.length }]
      up.state.tgUpdates.push(post(2, { text, entities }))
      await look()
      const [{ id }] = await c.ok('posts.list', { q: 'word69' })
      await waitForPost(c, id, 'published')
      const [sent] = up.find((x) => x.host === 'discord.com' && x.method === 'POST')
      expect(JSON.parse(sent.body.payload_json).content).toBe(`**${text}**`)
      const parts = up.find((x) => x.path.endsWith('createRecord')).map((x) => x.body.record.text)
      expect(parts.length).toBeGreaterThan(1)
      expect(parts.join(' ')).toBe(text)
    })

    test('a file too large to copy, a covered one or a poll waits for you', async () => {
      await start('now')
      up.state.tgUpdates.push(
        post(12, { caption: 'The whole talk', video: { file_id: 'big' } }),
        post(13, {
          caption: 'Who did it',
          photo: [{ file_id: 'one.jpg' }],
          has_media_spoiler: true,
        }),
        post(14, {
          poll: { question: 'Tea or coffee?', options: [{ text: 'Tea' }, { text: 'Coffee' }] },
        }),
        post(15, {
          caption: 'Our price list',
          document: { file_id: 'p', mime_type: 'application/pdf' },
        }),
        post(16, {
          rich_message: {
            blocks: [
              { type: 'heading', text: 'Opening hours', size: 1 },
              { type: 'paragraph', text: ['From ', { type: 'bold', text: 'nine' }, ' on.'] },
              { type: 'table', cells: [] },
            ],
          },
        }),
        post(17, { text: 'Goes out' }),
      )
      // Five at a time: the sixth comes with the next look.
      await look()
      expect(await drafts()).toHaveLength(5)
      await look()
      const got = Object.fromEntries((await drafts()).map((p) => [p.text, p]))
      expect(Object.keys(got)).toHaveLength(5)
      expect(got['The whole talk'].note).toContain('Add what is missing: https://t.me/mychannel/12')
      expect(got['Who did it']).toMatchObject({ warning: 'Spoiler', media: [{}] })
      expect(got['Tea or coffee?'].poll).toEqual({ options: ['Tea', 'Coffee'], days: 7 })
      expect(got['Our price list'].note).toBe(
        'Its file is not in this copy. See https://t.me/mychannel/15',
      )
      expect(got['Opening hours\n\nFrom nine on.'].note).toContain(
        'Its layout is not in this copy.',
      )
      const sent = (await c.ok('posts.list', {})).find((p: any) => p.text === 'Goes out')
      await waitForPost(c, sent.id, 'published')
    })

    test('a post too long for one channel is a thread there, and whole on the others', async () => {
      await start('now')
      const text = `${'We start at nine. '.repeat(14)}\n\n${'Bring a friend. '.repeat(9)}`.trim()
      up.state.tgUpdates.push(post(21, { photo: [{ file_id: 'one.jpg' }], caption: text }))
      await look()
      const sent = (await c.ok('posts.list', {})).find((p: any) => p.text.startsWith('We start'))
      await waitForPost(c, sent.id, 'published')
      const [first, second] = up
        .find((x) => x.path.endsWith('createRecord'))
        .map((x) => x.body.record)
      expect(first.text).toBe('We start at nine. '.repeat(14).trim())
      expect(first.embed.images).toHaveLength(1)
      expect(second.text).toBe('Bring a friend. '.repeat(9).trim())
      expect(second.reply).toBeDefined()
      const toots = up.find((x) => x.method === 'POST' && x.path === '/api/v1/statuses')
      expect(toots.map((x) => x.body.status)).toEqual([text])
    })

    test('one without a photo goes out on all but Instagram', async () => {
      up.state.tgUpdates = []
      await copy('telegram', ['bluesky', 'instagram'], 'now')
      up.state.tgUpdates.push(post(41, { text: 'Closed today' }))
      await look()
      const sent = (await c.ok('posts.list', {})).find((p: any) => p.text === 'Closed today')
      expect(sent.channels).toEqual(['bluesky'])
      await waitForPost(c, sent.id, 'published')
    })

    test('of more photos than a channel takes, the first go out there', async () => {
      await start('now')
      const album = { media_group_id: 'many', photo: [{ file_id: 'one.jpg' }] }
      up.state.tgUpdates.push(post(31, { ...album, caption: 'Five cakes' }))
      for (const id of [32, 33, 34, 35]) up.state.tgUpdates.push(post(id, album))
      await look()
      const sent = (await c.ok('posts.list', {})).find((p: any) => p.text === 'Five cakes')
      await waitForPost(c, sent.id, 'published')
      const [toBluesky] = up.find((x) => x.path.endsWith('createRecord'))
      expect(toBluesky.body.record.embed).toMatchObject({ items: [{}, {}, {}, {}, {}] })
      const [toMastodon] = up.find((x) => x.method === 'POST' && x.path === '/api/v1/statuses')
      expect(toMastodon.body.media_ids).toHaveLength(4)
    })

    test('it says when another app reads what the bot is told', async () => {
      await start('draft')
      up.state.tgTaken = true
      await look()
      expect((await c.ok('feeds.list'))[0].error).toBe(
        'Another app reads this bot’s messages, so Wingpost cannot. Give Wingpost a bot of its own.',
      )
      up.state.tgTaken = false
      await look()
      expect((await c.ok('feeds.list'))[0].error).toBeNull()
    })
  })

  test('it says when a channel cannot be read, and another account there is no news', async () => {
    expect(
      await c.err('feeds.add', {
        from: 'x',
        channels: ['bluesky'],
        become: 'draft',
        text: '{title}',
      }),
    ).toContain('X does not let Wingpost copy your posts from there.')
    expect(
      await c.err('feeds.add', {
        from: 'bluesky',
        channels: ['bluesky'],
        become: 'draft',
        text: '{title}',
      }),
    ).toContain('Pick another channel for these posts to go to.')
    onBluesky()
    await copy('bluesky', ['mastodon'])
    await c.ok('channels.setEnabled', { id: 'bluesky', enabled: false })
    await look()
    expect((await c.ok('feeds.list'))[0].error).toContain('Bluesky is turned off.')
    await c.ok('channels.setEnabled', { id: 'bluesky', enabled: true })
    // As after signing in with another account.
    const db = serverDb(s)
    db.run("UPDATE channels SET account_id = 'did:plc:other' WHERE id = 'bluesky'")
    const embed = { images: [{ image: { ref: { $link: 'blob1' } } }] }
    onBluesky({ key: 'before', record: { text: 'There before', embed } })
    up.clear()
    await look()
    expect(await drafts()).toEqual([])
    expect(up.find((x) => x.path.endsWith('getPosts'))).toEqual([])
    onBluesky(
      { key: 'next', record: { text: 'The next one' } },
      { key: 'before', record: { text: 'There before' } },
    )
    await look()
    expect((await drafts()).map((p) => p.text)).toEqual(['The next one'])
    db.run("UPDATE channels SET account_id = 'did:plc:me' WHERE id = 'bluesky'")
    db.close()
  })
})
