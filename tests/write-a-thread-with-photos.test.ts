// A thread whose posts have photos and videos of their own.
import { beforeAll, describe, expect, test } from 'bun:test'

import { devices } from 'playwright'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectDiscord,
  connectLinkedIn,
  connectMastodon,
  connectTelegram,
  connectThreads,
  connectZernio,
  mcpClient,
  PNG,
  signIn,
  until,
  uploadMp4,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectMastodon(c)
  await connectThreads(c)
  await connectDiscord(c)
  await connectTelegram(c)
  await connectLinkedIn(c)
  await connectZernio(c)
  await c.ok('settings.finishSetup')
})
/** A photo known by its alt text. */
const photo = async (alt: string) => (await uploadPng(c, `${alt}.png`, alt)).id
const bodies = (host: string, path: string) =>
  up.find((x) => x.method === 'POST' && x.host.includes(host) && x.path.endsWith(path))

describe('a thread with photos', () => {
  test('goes out with each photo on its own post', async () => {
    // Threads downloads the photos from this server.
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    const [cover, one, two, last] = await Promise.all(['cover', 'one', 'two', 'last'].map(photo))
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['x', 'bluesky', 'threads', 'mastodon', 'discord', 'zernio-x'],
      text: 'My trip',
      // The third post has a photo and no words; the fourth has nothing, and is no post.
      thread: ['Day one', '', '', 'Home again'],
      media: [{ id: last, part: 4 }, { id: cover }, { id: one, part: 1 }, { id: two, part: 2 }],
      action: 'now',
    })
    expect(p.thread).toEqual(['Day one', '', 'Home again'])
    expect(p.media.map((m: any) => [m.alt, m.part])).toEqual([
      ['cover', 0],
      ['one', 1],
      ['two', 2],
      ['last', 3],
    ])
    await waitForPost(c, p.id, 'published')
    const whole = [
      ['My trip', ['cover']],
      ['Day one', ['one']],
      ['', ['two']],
      ['Home again', ['last']],
    ]

    const alts = new Map(
      bodies('x.com', '/media/metadata').map((x) => [
        x.body.id,
        x.body.metadata.alt_text.text as string,
      ]),
    )
    const tweets = bodies('x.com', '/2/tweets')
    expect(
      tweets.map((x) => [x.body.text, x.body.media.media_ids.map((id: string) => alts.get(id))]),
    ).toEqual(whole)
    expect(tweets.map((x) => !!x.body.reply)).toEqual([false, true, true, true])

    expect(
      bodies('', 'createRecord').map(({ body: { record } }) => [
        record.text,
        record.embed.images.map((i: any) => i.alt),
      ]),
    ).toEqual(whole)

    expect(
      [...up.state.mastoStatuses.values()].map((x) => [x.status ?? '', x.media_ids.length]),
    ).toEqual(whole.map(([text]) => [text, 1]))

    expect(
      bodies('threads', '/77/threads').map((x) => [x.body.text ?? '', [x.body.alt_text]]),
    ).toEqual(whole)

    expect(
      bodies('discord', 'dc-secret')
        .map((x) => JSON.parse(x.body.payload_json))
        .map((x) => [x.content ?? '', x.attachments.map((a: any) => a.description)]),
    ).toEqual(whole)

    const [zernio] = bodies('zernio', '/posts')
    expect(
      zernio.body.platforms[0].platformOptions.threadItems.map((x: any) => [
        x.content,
        x.mediaItems.map((m: any) => m.altText),
      ]),
    ).toEqual(whole)
    await c.ok('settings.savePublicUrl', { url: s.base })
  })

  test('puts all of them on the post itself where the thread becomes comments or one post', async () => {
    const [cover, one, two] = await Promise.all(['cover', 'one', 'two'].map(photo))
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['facebook', 'telegram', 'linkedin'],
      text: 'My trip',
      thread: ['Day one', ''],
      media: [{ id: cover }, { id: one, part: 1 }, { id: two, part: 2 }],
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    const [feed] = bodies('facebook', '/555/feed')
    expect(Object.keys(feed.body).filter((k) => k.startsWith('attached_media'))).toHaveLength(3)
    // A photo with no words is no comment.
    expect(bodies('facebook', '/comments').map((x) => x.body.message)).toEqual(['Day one'])
    expect(bodies('linkedin', '/comments').map((x) => x.body.message.text)).toEqual(['Day one'])
    const [post] = bodies('linkedin', '/rest/posts')
    expect(post.body.content.multiImage.images).toHaveLength(3)
    const [album] = bodies('telegram', '/sendMediaGroup')
    expect(JSON.parse(album.body.media)).toHaveLength(3)
    expect(JSON.parse(album.body.media)[0].caption).toBe('My trip\n\nDay one')
  })

  test('is checked post by post', async () => {
    const [cover, clip] = [await photo('cover'), (await uploadMp4(c)).id]
    const problems = async (channels: string[], post: object) =>
      (await c.ok('posts.check', { channels, text: 'My trip', action: 'now', ...post })).problems
    const trip = { thread: ['The film'], media: [{ id: cover }, { id: clip, part: 1 }] }
    expect(await problems(['bluesky', 'mastodon'], trip)).toEqual([])
    expect(await problems(['bluesky'], { ...trip, media: [{ id: cover }, { id: clip }] })).toEqual([
      'Bluesky takes one video on its own, with no images.',
    ])
    // All in one post there.
    expect(await problems(['facebook'], trip)).toEqual([
      'Facebook takes one video on its own, with no images.',
    ])
    // A poll takes no photos beside it, but the posts after it do.
    const poll = { options: ['Sea', 'Hills'], days: 1 }
    expect(await problems(['x'], { ...trip, media: [{ id: cover, part: 1 }], poll })).toEqual([])
    expect(await problems(['x'], { ...trip, media: [{ id: cover }], poll })).toEqual([
      'A poll on X takes no photos or video. Take them off, or turn off the poll.',
    ])
    // A photo further down does not make up for a first post with nothing in it.
    expect(
      await problems(['x'], { text: '', thread: ['Hi'], media: [{ id: cover, part: 1 }] }),
    ).toEqual(['The X version is empty.'])
  })

  test('that stopped halfway keeps the photos that are out, and lets the others change', async () => {
    const [cover, one, two, other] = await Promise.all(['cover', 'one', 'two', 'other'].map(photo))
    up.fail['api.x.com/2/tweets'] = { status: 403, body: { detail: 'No' }, times: 1, after: 2 }
    const post = {
      channels: ['x'],
      text: 'My long trip',
      thread: ['First day', 'Second day'],
      media: [{ id: cover }, { id: one, part: 1 }, { id: two, part: 2 }],
    }
    const { id } = await c.ok('posts.save', { ...post, action: 'now' })
    await waitForPost(c, id, 'failed')
    delete up.fail['api.x.com/2/tweets']
    const save = { ...post, id, action: 'now' }
    expect(
      await c.err('posts.save', { ...save, media: [{ id: cover }, { id: other, part: 1 }] }),
    ).toBe('409 The photos and videos of this post are already live on X: leave them as they are.')
    up.clear()
    await c.ok('posts.save', {
      ...save,
      media: [...post.media.slice(0, 2), { id: other, part: 2 }],
    })
    await waitForPost(c, id, 'published')
    const [tweet, ...more] = bodies('x.com', '/2/tweets')
    expect([tweet.body.text, more.length]).toEqual(['Second day', 0])
    expect(bodies('x.com', '/media/metadata')[0].body.metadata.alt_text.text).toBe('other')
  })

  test('an AI agent writes one, and keeps its photos while it changes the words', async () => {
    const [cover, one] = await Promise.all(['cover', 'one'].map(photo))
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const thread = [{ text: 'Day one', media_ids: [one] }, 'The end']
    const draft = await tool('create_draft', {
      channels: ['x'],
      text: 'My trip',
      media_ids: [cover],
      thread,
    })
    expect([draft.media, draft.thread]).toEqual([[cover], thread])
    const changed = await tool('update_post', { id: draft.id, text: 'Our trip' })
    expect([changed.text, changed.media, changed.thread]).toEqual(['Our trip', [cover], thread])
    // New words alone keep a post's photo; an empty list takes it off.
    const words = await tool('update_post', { id: draft.id, thread: ['Day 1', 'The end'] })
    expect(words.thread).toEqual([{ text: 'Day 1', media_ids: [one] }, 'The end'])
    const bare = await tool('update_post', {
      id: draft.id,
      thread: [{ text: 'Day one', media_ids: [] }],
    })
    expect([bare.media, bare.thread]).toEqual([[cover], ['Day one']])
  })

  test('is written in the composer: photos added, seen in the preview, and moved along with their post', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(s.base)
    await page.getByRole('button', { name: 'New post' }).first().click()
    const dlg = page.getByRole('dialog')
    for (const name of ['Facebook', 'LinkedIn', 'Telegram'])
      await dlg.getByRole('button', { name, exact: true }).click()
    await dlg.getByLabel('Post text').fill('My trip')
    const addPost = dlg.getByRole('button', { name: 'Add to thread' })
    await addPost.click()
    await addPost.click()
    await dlg.locator('.tp-text').first().fill('Day one')
    const pick = async (post: number, name: string) => {
      const chooser = page.waitForEvent('filechooser')
      await dlg.getByRole('button', { name: `Add a photo or video to post ${post}` }).click()
      await (await chooser).setFiles({ name, mimeType: 'image/png', buffer: Buffer.from(PNG) })
      await see(dlg.getByLabel(`Alt text for ${name}`))
      await dlg.getByLabel(`Alt text for ${name}`).fill(name)
    }
    await pick(2, 'day-one.png')
    // While a photo is on its way its post stays where it is.
    const sent = Promise.withResolvers<void>()
    await page.route('**/api/media*', async (r) => (await sent.promise, r.continue()))
    const picked = pick(3, 'sunset.png')
    const up = dlg.getByRole('button', { name: /^Move post 3.* up$/ })
    await until(async () => (await up.getAttribute('aria-disabled')) === 'true')
    await up.dispatchEvent('click')
    sent.resolve()
    // A photo and no words is a post too.
    await picked
    await see(dlg.getByLabel('Thread post 3', { exact: true }))
    const shown = dlg.locator('.pvf-item')
    expect(await shown.count()).toBe(3)
    expect(await shown.nth(0).locator('img[src*=media]').count()).toBe(0)
    expect(await shown.nth(1).locator('.pvm img').count()).toBe(1)
    expect(await shown.nth(2).locator('.pvm img').count()).toBe(1)
    await shot(page, 'thread-photos')
    // Moved up, a post takes its photo along, and can be moved on with the same key.
    await dlg.getByRole('button', { name: 'Move post 3 up' }).press('Enter')
    expect(await dlg.locator('.tp-text').nth(1).inputValue()).toBe('Day one')
    await see(dlg.locator('.tpart').first(), 'sunset.png')
    await see(dlg.locator('.tpart').last(), 'day-one.png')
    expect(await page.evaluate(() => document.activeElement?.ariaLabel)).toBe('Move post 2 up')
    await page.keyboard.press('Enter')
    expect(await dlg.locator('.tp-text').nth(1).inputValue()).toBe('Day one')
    await dlg.getByRole('button', { name: 'Move post 3 up' }).click()
    expect(await dlg.locator('.tp-text').first().inputValue()).toBe('Day one')
    // Not saved yet, it comes back after a reload with each photo on its own post.
    await page.reload()
    await see(dlg.locator('.tpart').first(), 'day-one.png')
    await see(dlg.locator('.tpart').last(), 'sunset.png')
    // The post in the middle goes, with its photo; the one after it moves up with its own.
    await dlg.getByRole('button', { name: 'Remove post 2' }).click()
    expect(await dlg.getByLabel('Alt text for day-one.png').count()).toBe(0)
    await dlg.getByRole('button', { name: 'Save draft' }).click()
    await see(page.locator('.toast'), 'Draft saved')
    const posts = await c.ok('posts.list', { status: ['draft'] })
    const draft = posts.find((p: any) => p.text === 'My trip' && p.media.length === 1)
    expect(draft.thread).toEqual([''])
    expect(draft.media).toMatchObject([{ alt: 'sunset.png', part: 1 }])
    await page.close()
    expect(errors).toEqual([])
  })

  test('on a phone, what you write in next is never under the buttons', async () => {
    for (let i = 0; i < 3; i++) await uploadPng(c, `phone-${i}.png`, '')
    const page = track(await browser.newPage(devices['iPhone 13']))
    await login(page, 'full', 'Phone')
    await page.getByRole('button', { name: 'New post', exact: true }).first().tap()
    const dialog = page.getByRole('dialog')
    // What has the focus is on the screen, above the buttons that lie over the end of the post.
    const clear = (what: string) =>
      until(() =>
        page.evaluate((what) => {
          const el = document.activeElement!
          const { top, bottom } = el.getBoundingClientRect()
          const foot = document.querySelector('.cm-foot')!.getBoundingClientRect().top
          return `${el.id} ${el.ariaLabel}`.includes(what) && top >= 0 && bottom < foot + 8
        }, what),
      )
    await dialog.getByLabel('Post text').fill('Our week')
    for (let n = 2; n <= 6; n++) {
      await dialog.getByRole('button', { name: 'Add to thread' }).tap()
      await clear(`Thread post ${n}`)
      await page.keyboard.type(`Day ${n}`)
    }
    await dialog.getByRole('button', { name: 'Library for post 4' }).tap()
    await dialog.locator('.lib-item', { hasText: 'phone-1.png' }).tap()
    await clear('alt-')
    // The library closes: the post moved up is still there to see.
    await dialog.getByRole('button', { name: 'Move post 6 up' }).tap()
    await clear('Move post 5 up')
    await page.close()
  })
})
