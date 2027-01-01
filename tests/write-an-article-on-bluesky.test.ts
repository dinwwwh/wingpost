// Articles on Bluesky: kept in the account, shown by Leaflet, with a post whose card leads there.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, connectAll, serverDb, signIn, until, uploadPng, waitForPost } from './harness'

openBrowser()

let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
  await connectAll(c)
})
const publish = async (text: string, more: object = {}, status = 'published') => {
  const post = { channels: ['bluesky'], text, action: 'now', asArticle: true, ...more }
  return waitForPost(c, (await c.ok('posts.save', post)).id, status)
}
/** The articles of the account, the newest last. */
const articles = () => [...up.state.bskyArticles.values()]
const blocks = () =>
  articles()
    .at(-1)!
    .value.content.pages[0].blocks.map((b: any) => b.block)
/** What the app made of a kind, the newest last. */
const posts = () =>
  up
    .find((x) => x.path.endsWith('createRecord') && x.body.collection === 'app.bsky.feed.post')
    .map((x) => ({ rkey: x.body.rkey, ...x.body.record }))
/** Its blocks in short: what they are, and their words. */
const short = (all: any[]) => all.map((b) => [b.$type.split('.').at(-1), b.plaintext ?? b.alt])
/** The marks of a block, each with the words it is on. */
const marks = ({ plaintext, facets = [] }: any) =>
  facets.map((f: any) => [
    Buffer.from(plaintext).subarray(f.index.byteStart, f.index.byteEnd).toString(),
    ...f.features.map((x: any) => x.uri ?? x.$type.split('#')[1]),
  ])

describe('An article on Bluesky', () => {
  test('has the title, words, photos and tags of the post, and a post with a card of it', async () => {
    const media = [await uploadPng(c, 'loaf.png', 'A loaf'), await uploadPng(c, 'oven.png', 'Oven')]
    const text = [
      'Slow **rye**',
      'Bột mì, **water** and [*time*](https://ana.example/time)\nwith f**k all else.',
      '## You need',
      '- Flour\n- **Salt**\n  1. Coarse\n  2. Fine\n- Water\n  - Cold',
      '> Wait **long**',
      '[[Get the book]](https://ana.example/book)',
      '```js\na * b\n```',
      '| Flour | Water |\n|---|--:|\n| **500** | 350 |',
      '---',
      '3. Three\n4. Four',
      '#Bread #Rye',
    ].join('\n\n')
    const post = await publish(text, {
      media,
      summary: 'How to bake it.',
      firstComment: 'Ask me anything',
    })
    const all = blocks()
    expect(short(all)).toEqual([
      ['image', 'A loaf'],
      ['text', 'Bột mì, water and time\nwith f**k all else.'],
      ['header', 'You need'],
      ['unorderedList', undefined],
      ['blockquote', 'Wait long'],
      ['button', undefined],
      ['code', 'a * b'],
      ['table', undefined],
      ['horizontalRule', undefined],
      ['orderedList', undefined],
      ['image', 'Oven'],
    ])
    expect(marks(all[1])).toEqual([
      ['water', 'bold'],
      ['time', 'https://ana.example/time', 'italic'],
    ])
    expect(all[2].level).toBe(1)
    const [flour, salt, water] = all[3].children
    expect([flour, salt, water].map((x: any) => x.content.plaintext)).toEqual([
      'Flour',
      'Salt',
      'Water',
    ])
    expect(salt.orderedListChildren.children.map((x: any) => x.content.plaintext)).toEqual([
      'Coarse',
      'Fine',
    ])
    expect(water.children.map((x: any) => x.content.plaintext)).toEqual(['Cold'])
    expect(marks(all[4])).toEqual([['long', 'bold']])
    expect(all[5]).toMatchObject({ text: 'Get the book', url: 'https://ana.example/book' })
    expect(all[6].language).toBe('js')
    expect(all[7]).toMatchObject({ headerRow: true, columnAlignments: ['left', 'right'] })
    expect(all[7].rows.map((r: any) => r.cells.map((x: any) => x.plaintext))).toEqual([
      ['Flour', 'Water'],
      ['500', '350'],
    ])
    expect(all[9].startIndex).toBe(3)
    expect(all[10].aspectRatio.width).toBeGreaterThan(0)

    const { uri, value } = articles().at(-1)!
    const [note, comment] = posts()
    expect(value).toMatchObject({
      title: 'Slow rye',
      description: 'How to bake it.',
      tags: ['Bread', 'Rye'],
      site: 'https://leaflet.pub/p/did:plc:me',
      path: `/${note.rkey}`,
      coverImage: all[0].image,
      bskyPostRef: { uri: post.targets[0].remoteId },
    })
    expect(value.textContent).toContain('You need')
    // Its post: the title, the tags, and a card that Bluesky knows for an article.
    expect(note.text).toBe('Slow rye\n\n#Bread #Rye')
    expect(note.embed.external).toMatchObject({
      uri: `https://leaflet.pub/p/did:plc:me/${note.rkey}`,
      title: 'Slow rye',
      description: 'How to bake it.',
      thumb: all[0].image,
      associatedRefs: [{ uri }],
    })
    expect(comment).toMatchObject({
      text: 'Ask me anything',
      reply: { root: { uri: post.targets[0].remoteId } },
    })
  })

  test('can be changed long after it is out, while its photos stay', async () => {
    const was = articles().at(-1)!.value
    const { id } = (await c.ok('posts.list', {})).find((p: any) => p.text.startsWith('Slow'))
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'write', 'Sofa')
    await page.goto(`${s.base}?post=${id}`)
    await page.getByRole('button', { name: 'Edit text' }).click()
    const box = page.getByRole('group', { name: 'Edit text' })
    await box
      .getByRole('textbox')
      .fill('Slower rye\n\nFlour,\n\n[photo 2]\n\nand **more** time.\n\n#Rye')
    await box.getByRole('button', { name: 'Change' }).click()
    await until(async () => articles().at(-1)!.value.title === 'Slower rye')
    await page.close()
    expect(short(blocks())).toEqual([
      ['image', 'A loaf'],
      ['text', 'Flour,'],
      ['image', 'Oven'],
      ['text', 'and more time.'],
    ])
    const now = articles().at(-1)!.value
    for (const x of ['publishedAt', 'path', 'coverImage', 'description', 'bskyPostRef'])
      expect([x, now[x]]).toEqual([x, was[x]])
    expect(now.tags).toEqual(['Rye'])
    expect(Date.parse(now.updatedAt)).toBeGreaterThan(0)
    // The post stays as it was.
    expect(up.state.edits.filter((e: any) => e.on === 'bluesky')).toEqual([])
  })

  test('shows pictures by their address, other posts and videos', async () => {
    const other = await publish('Look here', { asArticle: false })
    const text = [
      'Oven',
      '![Hot](https://files.example/dot.png)',
      'It is ![Red](https://files.example/dot.png) hot.',
      '![Gone](https://files.example/nothing.png)',
      other.targets[0].remoteUrl,
      'https://www.youtube.com/watch?v=abcdefghi_k',
    ].join('\n\n')
    await publish(text)
    const all = blocks()
    expect(short(all)).toEqual([
      ['image', 'Hot'],
      ['text', 'It is'],
      ['image', 'Red'],
      ['text', 'hot.'],
      ['text', 'Gone'],
      ['bskyPost', undefined],
      ['website', undefined],
    ])
    expect(marks(all[4])).toEqual([['Gone', 'https://files.example/nothing.png']])
    expect(all[5].postRef.uri).toBe(other.targets[0].remoteId)
    expect(all[6].src).toBe('https://www.youtube.com/watch?v=abcdefghi_k')
    expect(articles().at(-1)!.value.coverImage).toEqual(all[0].image)
  })

  test('is taken down together with its post', async () => {
    const before = articles().length
    const post = await publish('Take me back\n\nPlease')
    expect(articles()).toHaveLength(before + 1)
    await c.ok('posts.remove', { id: post.id })
    await until(async () => up.find((x) => x.path.endsWith('deleteRecord')).length === 2)
    expect(articles()).toHaveLength(before)
    const gone = up.find((x) => x.path.endsWith('deleteRecord')).map((x) => x.body.collection)
    expect(gone).toEqual(['site.standard.document', 'app.bsky.feed.post'])
  })

  test('is not left behind when Bluesky refuses the post', async () => {
    const before = articles().length
    up.fail['createRecord'] = { status: 400, body: { error: 'InvalidRequest', message: 'No' } }
    const post = await publish('Refused\n\nSorry', {}, 'failed')
    expect(articles()).toHaveLength(before)
    await c.ok('posts.retry', { id: post.id })
    await waitForPost(c, post.id, 'published')
    expect(articles()).toHaveLength(before + 1)
  })

  test('is not left behind either when it cannot be taken away at once', async () => {
    const before = articles().length
    const refused = { status: 400, body: { error: 'InvalidRequest', message: 'No' } }
    up.fail['createRecord'] = { ...refused, times: 2 }
    up.fail['deleteRecord'] = { status: 503, body: 'Busy' }
    await publish('Refused twice\n\nSorry', {}, 'failed')
    expect(articles()).toHaveLength(before)
  })

  test('keeps what a list and a table hold in its order', async () => {
    const dot = 'https://files.example/dot.png'
    const text = [
      'In order',
      '- Before\n  - Child\n\n  After',
      `| Photo |\n|---|\n| ![Loaf](${dot}) |`,
    ].join('\n\n')
    await publish(text)
    const [list, table] = blocks()
    const [item] = list.children
    expect(item.content.plaintext).toBe('Before')
    expect(item.children.map((x: any) => x.content.plaintext)).toEqual(['Child', 'After'])
    // A cell holds no photo: its words lead to it.
    expect(marks(table.rows[1].cells[0])).toEqual([['Loaf', dot]])
  })

  test('goes out once when the answer of Bluesky gets lost', async () => {
    const before = [articles().length, posts().length]
    up.fail['createRecord'] = { status: 502, body: 'Bad gateway', done: true }
    const { id } = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Only once\n\nReally',
      action: 'now',
      asArticle: true,
    })
    await waitForPost(c, id, 'published')
    expect([articles().length, posts().length]).toEqual(before.map((n) => n + 1))
    await until(async () => !!articles().at(-1)!.value.bskyPostRef)
  })

  test('has the likes and comments of its post counted', async () => {
    up.state.bskyLikes = 9
    const { id } = await publish('Count me\n\nPlease')
    const db = serverDb(s)
    db.run('UPDATE metrics SET fetched_at = 0')
    db.close()
    await until(async () => {
      const { each } = await c.ok('analytics.report', { days: 7, all: true })
      return each.find((e: any) => e.postId === id)?.likes === 9
    })
  })

  test('can be as long as you like, and be changed then too', async () => {
    const long = (n: number) => `Long\n\n[photo 1]\n\n${'**日本**語 '.repeat(n)}\n\n[photo 1]`
    const media = [await uploadPng(c, 'loaf.png', 'A loaf')]
    const { id } = await publish(long(6000), { media })
    // Its server takes no more in one go: the words go as a file, which names its photos.
    const pages = () => up.state.bskyPages.get(articles().at(-1)!.value.content.blobPages.ref.$link)
    const [photo, words] = pages()[0].blocks.map((x: any) => x.block)
    expect(photo.alt).toBe('A loaf')
    expect(words.facets).toHaveLength(6000)
    // Shown twice, it is one file.
    expect(articles().at(-1)!.value.content).toMatchObject({ pages: [], blobs: [photo.image] })
    await c.ok('posts.reword', { id, channels: ['bluesky'], text: long(5000) })
    expect(pages()[0].blocks[1].block.facets).toHaveLength(5000)
    expect(pages()[0].blocks[0].block.image).toEqual(photo.image)
    await c.ok('posts.reword', { id, channels: ['bluesky'], text: 'Short\n\nNow' })
    expect(short(blocks())).toEqual([
      ['image', 'A loaf'],
      ['text', 'Now'],
    ])
  })

  test('goes to your blog on Leaflet, when you have one', async () => {
    const blog = (rkey: string, url: string, kind = 'site.standard.publication') => ({
      uri: `at://did:plc:me/${kind}/${rkey}`,
      cid: `cid-${rkey}`,
      value: { $type: kind, name: rkey, url },
    })
    const mine = blog('rye', 'https://ana.leaflet.pub/')
    up.state.bskyBlogs = [blog('else', 'https://ana.pckt.blog'), mine]
    await publish('In my blog\n\nHello')
    expect(articles().at(-1)!.value.site).toBe(mine.uri)
    const { rkey, embed } = posts().at(-1)!
    expect(embed.external.uri).toBe(`https://ana.leaflet.pub/${rkey}`)
    expect(embed.external.associatedRefs.map((x: any) => x.uri)).toEqual([
      articles().at(-1)!.uri,
      mine.uri,
    ])
    // With two, it is not known which one it is for.
    up.state.bskyBlogs.push(
      blog('own', 'https://words.ana.example'),
      blog('own', '', 'pub.leaflet.publication'),
    )
    await publish('In no blog\n\nHello')
    expect(articles().at(-1)!.value.site).toBe('https://leaflet.pub/p/did:plc:me')
    up.state.bskyBlogs = []
  })

  test('shows before it goes out', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'write', 'Desk')
    const text = `Slow bread\n\n## Why\n\n${'Rye takes its time. '.repeat(40)}`
    const { id } = await c.ok('posts.save', { channels: ['bluesky'], text, action: 'draft' })
    await page.goto(`${s.base}?post=${id}`)
    await page.getByRole('button', { name: 'More options' }).click()
    await page.getByRole('button', { name: 'Long article' }).click()
    const shown = page.locator('.pv-article')
    await see(shown.locator('.pv-article-title'), 'Slow bread')
    await see(shown.locator('.pv-h2'), 'Why')
    await gone(page.getByText('characters too long'))
    await shot(page, 'bluesky-article')
    await page.close()
  })
})
