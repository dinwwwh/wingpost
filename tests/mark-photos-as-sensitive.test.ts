// Photos and videos that are not for everyone: marked on X and Bluesky, covered elsewhere.
import { describe, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectDiscord,
  connectMastodon,
  connectTelegram,
  connectThreads,
  connectZernio,
  mcpClient,
  serverDb,
  signIn,
  until,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
const ready = async () => {
  if (c) return c
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectMastodon(c)
  await connectTelegram(c)
  await connectDiscord(c)
  await connectThreads(c)
  await c.ok('settings.finishSetup')
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  return c
}
const send = async (post: object) => {
  const c = await ready()
  up.clear()
  const { id } = await c.ok('posts.save', { action: 'now', ...post })
  return waitForPost(c, id, 'published')
}
/** What was sent to an address ending in `path`. */
const sent = (host: string, path: string) =>
  up.find((x) => x.host === host && x.path.endsWith(path) && x.method === 'POST').map((x) => x.body)
const labels = () =>
  sent('pds.example', 'createRecord')
    .filter((x) => x.collection === 'app.bsky.feed.post')
    .map((x) => x.record.labels?.values)

describe('sensitive photos', () => {
  test('are marked or covered on each channel that can, and only where there are photos', async () => {
    const c = await ready()
    const [a, b] = [await uploadPng(c, 'a.png'), await uploadPng(c, 'b.png')]
    const p = await send({
      channels: ['x', 'bluesky', 'mastodon', 'telegram', 'discord', 'threads', 'facebook'],
      text: 'The Birth of Venus',
      thread: ['Painted about 1485', 'And a detail'],
      media: [{ id: a.id }, { id: b.id, part: 2 }],
      sensitive: 'nudity',
    })
    expect(p.sensitive).toBe('nudity')
    // X hears it with the alt text, in one go: a second call would take the first one's place.
    const metadata = {
      alt_text: { text: 'A tiny test image' },
      sensitive_media_warning: { adult_content: true },
    }
    expect(sent('api.x.com', '/media/metadata').map((x) => x.metadata)).toEqual([
      metadata,
      metadata,
    ])
    expect(labels()).toEqual([[{ val: 'nudity' }], undefined, [{ val: 'nudity' }]])
    expect([...up.state.mastoStatuses.values()].map((x) => [x.sensitive, x.spoiler_text])).toEqual([
      [true, undefined],
      [undefined, undefined],
      [true, undefined],
    ])
    const album = up.find((x) => x.path.endsWith('/sendMediaGroup'))[0].body
    expect(JSON.parse(album.media).map((x: any) => x.has_spoiler)).toEqual([true, true])
    expect(album.caption_entities).toBeUndefined()
    const discord = up
      .find((x) => x.host === 'discord.com' && x.method === 'POST')
      .map((x) => JSON.parse(x.body.payload_json))
    expect(discord.map((x) => x.attachments.map((f: any) => f.is_spoiler))).toEqual([
      [true],
      [],
      [true],
    ])
    expect(
      sent('graph.threads.net', '/77/threads').map((x) => [x.is_spoiler_media, x.text_entities]),
    ).toEqual([
      ['true', undefined],
      [undefined, undefined],
      ['true', undefined],
    ])
  })

  test('violence is told apart from nudity where the platform does', async () => {
    const c = await ready()
    const { id } = await uploadPng(c, 'war.png')
    await send({ channels: ['x', 'bluesky'], text: 'War', media: [{ id }], sensitive: 'graphic' })
    expect(sent('api.x.com', '/media/metadata')[0].metadata.sensitive_media_warning).toEqual({
      graphic_violence: true,
    })
    expect(labels()).toEqual([[{ val: 'graphic-media' }]])
    await send({ channels: ['x', 'bluesky'], text: 'Peace', media: [{ id }] })
    expect(sent('api.x.com', '/media/metadata')[0].metadata.sensitive_media_warning).toBeUndefined()
    expect(labels()).toEqual([undefined])
  })

  test('through Zernio, X gets the mark, also when it is added after a post failed', async () => {
    const c = await ready()
    await connectZernio(c)
    const { id } = await uploadPng(c, 'zernio.png')
    const sent = () => up.state.zPosts.at(-1).platforms[0].platformOptions?.sensitiveMedia
    await send({ channels: ['zernio-x'], text: 'War', media: [{ id }], sensitive: 'graphic' })
    expect(sent()).toEqual({ graphicViolence: true })
    // Made at Zernio, but X turned it away: sent again with the mark, it is another post.
    up.state.zFail = [{ message: 'X did not take it', category: 'platform_rejected' }]
    const post = { channels: ['zernio-x'], text: 'A nude', media: [{ id }], action: 'now' }
    const p = await c.ok('posts.save', post)
    await waitForPost(c, p.id, 'failed')
    await c.ok('posts.save', { ...post, id: p.id, sensitive: 'adult' })
    await waitForPost(c, p.id, 'published')
    expect(sent()).toEqual({ adultContent: true })
  })

  test('never go out on X without the mark', async () => {
    const c = await ready()
    const { id } = await uploadPng(c, 'nude.png')
    up.clear()
    up.fail['api.x.com/2/media/metadata'] = {
      status: 400,
      body: { title: 'Invalid Request' },
      method: 'POST',
      times: 2,
    }
    const p = await c.ok('posts.save', {
      channels: ['x'],
      text: 'A nude',
      media: [{ id }],
      sensitive: 'adult',
      action: 'now',
    })
    const failed = await waitForPost(c, p.id, 'failed')
    expect(failed.failReason).toContain('X mark for sensitive media')
    expect(sent('api.x.com', '/2/tweets')).toHaveLength(0)
    await c.ok('posts.retry', { id: p.id })
    await waitForPost(c, p.id, 'published')
  })

  test('an AI agent marks them, and takes the mark off', async () => {
    const c = await ready()
    const png = await uploadPng(c, 'agent.png')
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const draft = await tool('create_draft', {
      channels: ['x'],
      text: 'By an agent',
      media_ids: [png.id],
      sensitive_media: 'suggestive',
    })
    expect(draft.sensitive_media).toBe('suggestive')
    const args = { id: draft.id, text: 'Other words' }
    expect(await tool('update_post', args)).toMatchObject({ sensitive_media: 'suggestive' })
    const plain = await tool('update_post', { id: draft.id, sensitive_media: null })
    expect(plain.sensitive_media).toBeUndefined()
  })

  test('the composer offers it once there is a photo, says who covers it, and covers it in the preview', async () => {
    const c = await ready()
    const { id: photo } = await uploadPng(c, 'venus.png')
    const { id } = await c.ok('posts.save', {
      channels: ['bluesky', 'mastodon', 'facebook'],
      text: 'Venus in the museum',
      action: 'draft',
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Notebook')
    const dialog = page.getByRole('dialog')
    const offer = dialog.getByRole('button', { name: 'Sensitive photos' })
    await page.goto(s.base + `?post=${id}`)
    await dialog.getByRole('button', { name: 'More options' }).click()
    await see(dialog.getByRole('button', { name: 'Content warning' }))
    expect(await offer.count()).toBe(0)

    await c.ok('posts.save', {
      id,
      channels: ['bluesky', 'mastodon', 'facebook'],
      text: 'Venus in the museum',
      media: [{ id: photo }],
      action: 'draft',
    })
    await page.goto(s.base + `?post=${id}`)
    await dialog.getByRole('button', { name: 'More options' }).click()
    await offer.click()
    await dialog.getByLabel('What they show').selectOption({ label: 'Violence or blood' })
    await dialog
      .getByLabel('What they show')
      .selectOption({ label: 'Nudity that is not sexual, such as art' })
    await see(
      dialog.getByText(
        'Bluesky and Mastodon cover the photos and videos until someone opens them. Facebook does not.',
      ),
    )
    const blur = () =>
      dialog
        .locator('.pv .pvm-t img')
        .first()
        .evaluate((el) => getComputedStyle(el).filter)
    await dialog.getByRole('button', { name: 'Preview on Bluesky' }).click()
    expect(await blur()).toBe('blur(16px)')
    await shot(page, 'sensitive-photos')
    await dialog.getByRole('button', { name: 'Preview on Facebook' }).click()
    expect(await blur()).toBe('none')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    expect((await c.ok('posts.list', { q: 'Venus in' }))[0].sensitive).toBe('nudity')
    await page.close()
    expect(errors).toEqual([])
  })
})

test('you hear it when Bluesky hides a photo you did not mark', async () => {
  const c = await ready()
  const media = [{ id: (await uploadPng(c, 'statue.png')).id }]
  const db = serverDb(s)
  const look = async (...labels: object[]) => {
    const { id } = await send({ channels: ['bluesky'], text: 'At the museum', media })
    up.state.bskyPostLabels = labels
    db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'post.stays'")
    await until(
      async () =>
        !db.query("SELECT 1 FROM jobs WHERE kind = 'post.stays' AND status != 'done'").get(),
    )
    up.state.bskyPostLabels = []
    return (await c.ok('posts.get', { id })).targets[0].error
  }
  const theirs = { src: 'did:plc:moderators', val: 'sexual' }
  expect(await look()).toBeNull()
  expect(await look(theirs, { src: 'did:plc:me', val: 'nudity' })).toBeNull()
  expect(await look({ ...theirs, neg: true })).toBeNull()
  expect(await look(theirs)).toBe(
    'Bluesky: Its moderators put the label “sexual” on the post, so many people do not see it. If that is wrong, open the post in the Bluesky app and appeal.',
  )
  db.close()
})
