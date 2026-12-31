// Articles on X: a title and formatted words, where a post there has 280 characters.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, connectAll, signIn, uploadMp4, uploadPng, waitForPost } from './harness'

openBrowser()

let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
  await connectAll(c)
})
const save = (text: string, more: object = {}) =>
  c.ok('posts.save', { channels: ['x'], text, action: 'now', asArticle: true, ...more })
/** The newest article sent to X. */
const article = () => [...up.state.xArticles.values()].at(-1)
const long = 'Rye takes its time, and so should you. '.repeat(12).trim()

describe('An article on X', () => {
  test('has the title, headings, lists, links and photos of the post', async () => {
    const cover = await uploadPng(c, 'loaf.png', 'A loaf')
    const crumb = await uploadPng(c, 'crumb.png', '')
    const { id } = await save(
      [
        '# Rye **bread**',
        `Flour & **water**, [as I _said_](https://a.example/said) <here>. ${long}`,
        '## Day one',
        '- Mix\n- Wait **long**',
        '1. Bake',
        '> Good bread is slow.',
        '```sh\nbake --slow\n```',
        '| Flour | Grams |\n|---|---|\n| Rye | 500 |',
        '---',
        'https://x.com/ana/status/1234567890',
        '#bread #rye',
      ].join('\n\n'),
      { media: [{ id: cover.id }, { id: crumb.id }], firstComment: 'Ask me **anything**' },
    )
    const post = await waitForPost(c, id, 'published')
    const { title, content_state: content, cover_media, post: out } = article()
    expect(title).toBe('Rye bread')
    expect(up.state.xMedia[cover_media.media_id].alt).toBe('A loaf')
    const parts = content.blocks.map((b: any) => {
      const { value } = content.entities[b.entity_ranges?.[0]?.key] ?? {}
      return b.type === 'atomic' ? [value.type, ...Object.values(value.data)] : [b.type, b.text]
    })
    expect(parts).toEqual([
      ['unstyled', `Flour & water, as I said <here>. ${long}`],
      ['header-one', 'Day one'],
      ['unordered-list-item', 'Mix'],
      ['unordered-list-item', 'Wait long'],
      ['ordered-list-item', 'Bake'],
      ['blockquote', 'Good bread is slow.'],
      ['markdown', '```sh\nbake --slow\n```'],
      ['markdown', '| Flour | Grams |\n| --- | --- |\n| Rye | 500 |'],
      ['divider'],
      ['post', '1234567890'],
      ['unstyled', '#bread #rye'],
      ['image', [{ media_category: 'tweet_image', media_id: expect.any(String) }]],
    ])
    const [{ text, inline_style_ranges, entity_ranges }] = content.blocks
    const said = (r: any) => text.slice(r.offset, r.offset + r.length)
    expect(inline_style_ranges.map((r: any) => [r.style, said(r)])).toEqual([
      ['bold', 'water'],
      ['italic', 'said'],
    ])
    expect(entity_ranges.map(said)).toEqual(['as I said'])
    expect(content.entities[0].value.data.url).toBe('https://a.example/said')
    expect(post.targets[0].remoteUrl).toBe(`https://x.com/me_x/status/${out}`)
    // The first comment is a post like any other, under it.
    const comment = up.find((x) => x.path === '/2/tweets').at(-1)
    expect(comment?.body).toEqual({
      text: 'Ask me anything',
      reply: { in_reply_to_tweet_id: out },
    })
  })

  test('is offered for a text too long for a post, and shows before it goes out', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'write', 'Desk')
    const text = `Slow bread\n\n## Why\n\n${long}`
    const { id } = await c.ok('posts.save', { channels: ['x'], text, action: 'draft' })
    await page.goto(`${s.base}?post=${id}`)
    const cm = page.locator('.cm')
    await page.getByRole('button', { name: 'Make it an article on X' }).click()
    await see(cm, 'it is an article of up to 70,000 characters')
    const shown = page.locator('.pv-article')
    await see(shown.locator('.pv-article-title'), 'Slow bread')
    await see(shown.locator('.pv-h2'), 'Why')
    await shot(page, 'x-article')
    await page.getByRole('button', { name: 'Publish now' }).click()
    await waitForPost(c, id, 'published')
    expect(article()).toMatchObject({ title: 'Slow bread', post: expect.any(String) })
    await page.close()
  })

  test('says what does not go with it', async () => {
    const film = await uploadMp4(c)
    const why = (text: string, more: object) =>
      c.err('posts.save', {
        channels: ['x'],
        text,
        action: 'now',
        asArticle: true,
        ...more,
      })
    expect(await why(long, { media: [{ id: film.id }] })).toContain('takes no videos in an article')
    const poll = { options: ['Rye', 'Wheat'], days: 1 }
    expect(await why(`Bread\n\n${long}`, { poll })).toContain(
      'An article on X takes no poll. Turn one of them off.',
    )
    expect(await why('Only a title', {})).toContain('needs more than its title')
    // The comment under it still has 280 characters.
    expect(await why(`Bread\n\n${long}`, { firstComment: long })).toContain('The first comment is')
  })

  test('goes out once when the answer of X is lost', async () => {
    const before = up.state.xArticles.size
    up.fail['/publish'] = { status: 504, body: '', times: 1, done: true }
    const { id } = await save(`Lost and found\n\n${long}`)
    const post = await waitForPost(c, id, 'published')
    expect(up.fail['/publish'].times).toBe(0)
    expect(up.state.xArticles.size).toBe(before + 1)
    expect(post.targets[0].remoteId).toBe(article().post)
  })

  test('stays an article once it is out, while its comment is still to come', async () => {
    const text = `Half way\n\n${long}`
    up.fail['/2/tweets'] = { status: 403, body: JSON.stringify({ detail: 'No.' }), method: 'POST' }
    const { id } = await save(text, { firstComment: 'More soon' })
    const post = await waitForPost(c, id, 'failed')
    expect(post.targets[0].error).toContain('The first comment failed (the post is out)')
    const edit = { id, channels: ['x'], text, firstComment: 'More soon', action: 'now' }
    expect(await c.err('posts.save', { ...edit, asArticle: false })).toContain('stays an article')
    const before = up.state.xArticles.size
    await c.ok('posts.save', { ...edit, firstComment: 'Later more' })
    await waitForPost(c, id, 'published')
    expect(up.state.xArticles.size).toBe(before)
    expect(up.find((x) => x.path === '/2/tweets').at(-1)?.body).toEqual({
      text: 'Later more',
      reply: { in_reply_to_tweet_id: article().post },
    })
  })

  test('that X refuses says where its draft is', async () => {
    up.fail['/publish'] = { status: 403, body: JSON.stringify({ detail: 'Forbidden.' }), times: 1 }
    const { id } = await save(`Refused\n\n${long}`)
    const post = await waitForPost(c, id, 'failed')
    expect(post.targets[0].error).toContain('Its draft is in Articles on x.com')
    expect(post.targets[0].error).toContain('only for accounts with Premium')
  })
})
