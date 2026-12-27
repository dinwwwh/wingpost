// A photo or video made with AI goes out with the platform's own label for it.
import { describe, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagram,
  connectThreads,
  connectZernio,
  mcpClient,
  photo,
  signIn,
  upload,
  uploadMp4,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

/** A photo with its origin written in, as image makers do (IPTC's digital source type, in XMP). */
const made = (how: string) => {
  const png = Buffer.from(photo(320, 320))
  const xmp = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:Description Iptc4xmpExt:DigitalSourceType="http://cv.iptc.org/newscodes/digitalsourcetype/${how}"/></x:xmpmeta>`
  const data = Buffer.from(`iTXtXML:com.adobe.xmp\0\0\0\0\0${xmp}`)
  const chunk = Buffer.alloc(8 + data.length)
  chunk.writeUInt32BE(data.length - 4)
  data.copy(chunk, 4)
  chunk.writeUInt32BE(Bun.hash.crc32(data), 4 + data.length)
  // Before the last chunk (IEND).
  return Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)])
}
const AI = made('trainedAlgorithmicMedia')

let c: Client
const ready = async () => {
  if (c) return c
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectInstagram(c)
  await connectThreads(c)
  await c.ok('settings.finishSetup')
  // Instagram and Threads fetch the files themselves.
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  return c
}
const tweets = () => up.find((x) => x.path === '/2/tweets' && x.method === 'POST')
const send = async (post: object) => {
  const c = await ready()
  up.clear()
  const p = await c.ok('posts.save', { action: 'now', ...post })
  return waitForPost(c, p.id, 'published')
}

describe('posts made with AI', () => {
  test('a photo whose file says it was made with AI is labelled on X, Facebook, Instagram and Threads', async () => {
    const c = await ready()
    const file = await upload(c, AI, 'bakery.png')
    expect(file.ai).toBe(true)
    const out = await send({
      channels: ['x', 'facebook', 'instagram', 'threads', 'bluesky'],
      text: 'Our bakery in 2050',
      thread: ['More tomorrow'],
      media: [{ id: file.id }],
    })
    expect(out.targets.map((t: any) => t.error)).toEqual([null, null, null, null, null])
    // Only the post with the photo.
    expect(tweets().map((x) => x.body.made_with_ai)).toEqual([true, undefined])
    expect(up.state.fbPosts.find((x) => x.message === 'Our bakery in 2050').ai).toBe(true)
    expect(up.state.igContainers[up.state.igPosts[0].container].is_ai_generated).toBe('true')
    const threads = up.state.thPosts.slice(0, 2).map((x) => up.state.thContainers[x.container])
    expect(threads.map((x) => x.is_made_with_ai)).toEqual([undefined, 'true'])
  })

  test('a photo only touched up with AI is not labelled, until you say so', async () => {
    const c = await ready()
    const file = await upload(c, made('compositeWithTrainedAlgorithmicMedia'), 'touched-up.png')
    expect(file.ai).toBe(false)
    const post = { channels: ['x', 'instagram'], text: 'Touched up', media: [{ id: file.id }] }
    await send(post)
    expect(tweets()[0].body.made_with_ai).toBeUndefined()
    const container = () => up.state.igContainers[up.state.igPosts[0].container]
    expect(container().is_ai_generated).toBeUndefined()
    // Two photos: Instagram takes the label on the whole post, not on each photo.
    const other = await uploadPng(c, 'other.png')
    await send({ ...post, media: [{ id: file.id }, { id: other.id }], ai: true })
    expect(tweets()[0].body.made_with_ai).toBe(true)
    expect(container().is_ai_generated).toBe('true')
    for (const id of container().children.split(','))
      expect(up.state.igContainers[id].is_ai_generated).toBeUndefined()
  })

  test('words alone are never labelled', async () => {
    await send({ channels: ['x', 'threads'], text: 'Only words', ai: true })
    expect(tweets()[0].body.made_with_ai).toBeUndefined()
    expect(up.state.thContainers[up.state.thPosts[0].container].is_made_with_ai).toBeUndefined()
  })

  test('when Facebook refuses the label, the post says to add it there', async () => {
    const c = await ready()
    const file = await upload(c, AI, 'refused.png')
    up.fail['/v27.0/555_'] = {
      status: 403,
      body: { error: { message: 'Not allowed', code: 10 } },
      times: 2,
    }
    const out = await send({ channels: ['facebook'], text: 'No label', media: [{ id: file.id }] })
    expect(out.targets[0].error).toBe(
      'Facebook: The “made with AI” label was left off. Add it on Facebook.',
    )
    expect(up.state.fbPosts.filter((x) => x.message === 'No label')).toHaveLength(1)
    // Once is no reason to bother anyone.
    up.fail['/v27.0/555_'] = {
      status: 500,
      body: { error: { message: 'Try again', code: 2 } },
    }
    const fine = await send({ channels: ['facebook'], text: 'Labelled', media: [{ id: file.id }] })
    expect(fine.targets[0].error).toBeNull()
    expect(up.state.fbPosts[0].ai).toBe(true)
  })

  test('a video story is labelled on Facebook; a photo story, which it cannot label, is refused first', async () => {
    const c = await ready()
    const clip = await uploadMp4(c)
    const story = { channels: ['facebook'], text: '', story: true }
    await send({ ...story, media: [{ id: clip.id }], ai: true })
    expect(Object.values(up.state.fbStories).at(-1)!.ai).toBe(true)
    const file = await upload(c, AI, 'story.png')
    const check = { ...story, media: [{ id: file.id }], action: 'now' }
    expect((await c.ok('posts.check', check)).problems).toEqual([
      'Facebook has no “made with AI” label for a photo story. Take it off, or turn off Made with AI.',
    ])
    expect((await c.ok('posts.check', { ...check, ai: false })).problems).toEqual([])
    // Instagram can label it.
    await send({ ...story, channels: ['instagram'], media: [{ id: file.id }] })
    expect(up.state.igContainers[up.state.igPosts[0].container]).toMatchObject({
      media_type: 'STORIES',
      is_ai_generated: 'true',
    })
  })

  test('channels through Zernio are labelled too, where the network can', async () => {
    const c = await ready()
    up.state.zAccounts.push({ ...up.state.zAccounts[0], id: 'zfb', platform: 'facebook' })
    const ids = ['zernio-x', 'zernio-facebook', 'zernio-linkedin']
    for (const id of ids) await connectZernio(c, id)
    const file = await upload(c, AI, 'zernio.png')
    await send({ channels: ids, text: 'Through Zernio', media: [{ id: file.id }] })
    const options = Object.fromEntries(
      up.state.zPosts
        .slice(-3)
        .map((x) => [x.platforms[0].platform, x.platforms[0].platformOptions]),
    )
    expect(options).toEqual({
      twitter: { madeWithAi: true },
      facebook: { isAiGenerated: true },
      linkedin: undefined,
    })
    for (const id of ids) await c.ok('channels.remove', { id })
  })

  test('an AI agent says a photo was made with AI', async () => {
    const c = await ready()
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const list: any[] = await tool('list_channels', {})
    expect(list.filter((x) => !x.options?.includes('made_with_ai')).map((x) => x.id)).toEqual([
      'bluesky',
    ])
    const plain = await uploadPng(c, 'agent.png')
    const post = { channels: ['x'], text: 'A new cake', media_ids: [plain.id] }
    expect((await tool('create_draft', post)).made_with_ai).toBeUndefined()
    const draft = await tool('create_draft', { ...post, made_with_ai: true })
    expect(draft.made_with_ai).toBe(true)
    // An edit that does not name it leaves it as it was.
    expect(await tool('update_post', { id: draft.id, text: 'A cake' })).toMatchObject({
      text: 'A cake',
      made_with_ai: true,
    })
  })

  test('the composer turns the label on by itself for such a photo, and off when you say so', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await ready()
    await login(page, 'write', 'Notebook')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const label = dialog.getByRole('switch', { name: 'Made with AI' })
    await dialog.getByLabel('Post text').fill('Bread of the future')
    expect(await label.count()).toBe(0)
    await dialog
      .locator('input[type=file]')
      .first()
      .setInputFiles({ name: 'future.png', mimeType: 'image/png', buffer: AI })
    await see(dialog.getByText('The file says it was made with AI.'))
    await see(dialog.getByText('it is not recommended to new people on'))
    expect(await label.getAttribute('aria-checked')).toBe('true')
    await see(dialog.getByText('and Threads; Bluesky takes no label.'))
    await label.scrollIntoViewIfNeeded()
    await shot(page, '06h-made-with-ai')
    await label.click()
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    await see(page.locator('.toast'), 'Draft saved')
    await page.goto(s.base + 'queue?filter=draft')
    await page.locator('.qrow', { hasText: 'Bread of the future' }).click()
    await dialog.getByRole('button', { name: 'More options' }).click()
    await see(dialog.getByRole('button', { name: 'Made with AI' }))
    expect(await label.count()).toBe(0)
    await page.close()
    expect(errors).toEqual([])
  })
})
