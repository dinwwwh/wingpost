// A story: a photo or video that shows for 24 hours on Instagram and Facebook.
import { describe, expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagram,
  connectInstagramFb,
  connectZernio,
  mcpClient,
  photo,
  serverDb,
  signIn,
  until,
  upload,
  uploadMp4,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
const ready = async () => {
  if (c) return c
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectInstagram(c)
  await c.ok('settings.finishSetup')
  // Instagram fetches the files itself.
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  return c
}
/** What Instagram was sent for the newest post. */
const container = () => up.state.igContainers[up.state.igPosts[0].container]

describe('posting a story', () => {
  test('a photo goes out as a story on Instagram and Facebook, without its note', async () => {
    const c = await ready()
    // As tall as a phone: too tall for a normal Instagram post.
    const tall = await upload(c, photo(1080, 1920), 'sale.png')
    const post = {
      channels: ['instagram', 'facebook'],
      text: 'Winter sale',
      media: [{ id: tall.id }],
    }
    expect((await c.ok('posts.check', { ...post, action: 'now' })).problems).toContain(
      'sale.png is too tall for Instagram, which takes photos up to 3:4. Crop it first.',
    )
    const p = await c.ok('posts.save', { ...post, story: true, action: 'now' })
    const out = await waitForPost(c, p.id, 'published')
    expect(container()).toMatchObject({ media_type: 'STORIES' })
    expect(container().image_url).toContain('https://post.example.com/media/')
    expect(container().caption).toBeUndefined()
    const [story] = Object.values(up.state.fbStories)
    expect(story.photo).toStartWith('ph')
    expect(up.state.fbPosts).toEqual([])
    const links = Object.fromEntries(out.targets.map((t: any) => [t.channelId, t.remoteUrl]))
    expect(links.facebook).toBe('https://www.facebook.com/stories/555')
    expect(links.instagram).toStartWith('https://www.instagram.com/')
    const [log] = await c.ok<any[]>('audit.list', { action: 'post.published' })
    expect(log.summary).toContain('Winter sale')
  })

  test('a video goes out as a story on both', async () => {
    const c = await ready()
    const clip = await uploadMp4(c)
    const before = Object.keys(up.state.fbStories).length
    const p = await c.ok('posts.save', {
      channels: ['instagram', 'facebook'],
      text: '',
      media: [{ id: clip.id }],
      story: true,
      action: 'now',
    })
    const out = await waitForPost(c, p.id, 'published')
    expect(container()).toMatchObject({ media_type: 'STORIES' })
    expect(container().video_url).toContain('/media/')
    const [id, story] = Object.entries(up.state.fbStories).slice(before)[0]
    expect(story.bytes).toBeGreaterThan(100)
    expect(story.ai).toBe(false)
    expect(out.targets.find((t: any) => t.channelId === 'facebook').remoteId).toBe(id)
    // With no note, it is still named in the log.
    const [log] = await c.ok<any[]>('audit.list', { action: 'post.published' })
    expect(log.summary).toContain('“Story”')
  })

  test('a story that went out though Meta answered with an error is found, and not sent twice', async () => {
    const c = await ready()
    const file = await uploadPng(c, 'once.png')
    const clip = await uploadMp4(c)
    const error = { status: 500, body: { error: { message: 'Unknown', code: 2 } }, done: true }
    const count = () => up.state.igPosts.length + Object.keys(up.state.fbStories).length
    // The ones above are from long ago.
    const age = () => {
      for (const x of [...up.state.igPosts, ...Object.values(up.state.fbStories)]) x.at = 0
    }
    for (const [channel, path, id, after] of [
      ['facebook', '/555/photo_stories', file.id, 0],
      // A video's second call shows it.
      ['facebook', '/555/video_stories', clip.id, 1],
      ['instagram', '/88/media_publish', file.id, 0],
      ['instagram', '/88/media_publish', clip.id, 0],
    ] as const) {
      age()
      up.state.igStale = id === clip.id
      const before = count()
      up.fail[path] = { ...error, after }
      const p = await c.ok('posts.save', {
        channels: [channel],
        text: 'Once',
        story: true,
        media: [{ id }],
        action: 'now',
      })
      const { targets } = await waitForPost(c, p.id, 'published')
      expect(targets[0].remoteUrl).toStartWith('https://www.')
      expect(count()).toBe(before + 1)
    }
    up.state.igStale = false
    // Another one made by hand just then: which is which cannot be told.
    age()
    up.state.fbStories['999'] = { photo: 'by hand', at: Date.now() }
    up.fail['/555/photo_stories'] = { ...error }
    const p = await c.ok('posts.save', {
      channels: ['facebook'],
      text: 'Which one',
      story: true,
      media: [{ id: file.id }],
      action: 'now',
    })
    const { targets } = await waitForPost(c, p.id, 'failed')
    expect(targets[0].error).toContain('Not sure Facebook got the post.')
    await c.ok('posts.remove', { id: p.id })
  })

  test('a story deleted the same day is taken down', async () => {
    const c = await ready()
    const file = await uploadPng(c, 'today.png')
    const p = await c.ok('posts.save', {
      channels: ['facebook'],
      text: 'Today only',
      story: true,
      media: [{ id: file.id }],
      action: 'now',
    })
    const { targets } = await waitForPost(c, p.id, 'published')
    up.clear()
    await c.ok('posts.remove', { id: p.id })
    await until(async () => (await c.call('posts.get', { id: p.id })).error?.code === 'NOT_FOUND')
    const deleted = up.find((x) => x.method === 'DELETE').map((x) => x.path)
    expect(deleted).toEqual([`/v25.0/${targets[0].remoteId}`])
  })

  test('Instagram through Facebook and through Zernio take stories too', async () => {
    const c = await ready()
    await connectInstagramFb(c)
    up.state.zAccounts.push({ ...up.state.zAccounts[0], id: 'zfb', platform: 'facebook' })
    await connectZernio(c, 'zernio-facebook')
    const file = await uploadPng(c, 'both.png')
    const p = await c.ok('posts.save', {
      channels: ['instagram-fb', 'zernio-facebook'],
      text: 'A note',
      media: [{ id: file.id }],
      story: true,
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    expect(up.state.igFbContainers.at(-1)).toMatchObject({ media_type: 'STORIES' })
    const z = up.state.zPosts.at(-1)
    expect(z.content).toBe('')
    expect(z.platforms[0].platformOptions).toEqual({ contentType: 'story' })
    expect(z.mediaItems).toHaveLength(1)
    for (const id of ['instagram-fb', 'zernio-facebook']) await c.ok('channels.remove', { id })
  })

  test('what a story cannot have is said before it is scheduled', async () => {
    const c = await ready()
    const a = await uploadPng(c, 'one.png')
    const b = await uploadPng(c, 'two.png')
    const problems = async (more: object) =>
      (
        await c.ok('posts.check', {
          channels: ['instagram'],
          text: '',
          media: [{ id: a.id }],
          story: true,
          action: 'schedule',
          ...more,
        })
      ).problems
    expect(await problems({})).toEqual([])
    expect(await problems({ media: [] })).toEqual(['A story shows one photo or video.'])
    expect(await problems({ media: [{ id: a.id }, { id: b.id }] })).toEqual([
      'A story shows one photo or video.',
    ])
    expect(await problems({ channels: ['instagram', 'x'] })).toEqual([
      'X has no stories. Take it off, or send this as a normal post.',
    ])
    expect(await problems({ firstComment: 'Link below' })).toEqual([
      'A story takes no thread, first comment or per-channel text. Leave them empty.',
    ])
  })

  test('a story is left out of Analytics, and one older than a day is deleted without a word to Instagram', async () => {
    const c = await ready()
    const { byChannel } = await c.ok('analytics.report', { days: 7 })
    expect(byChannel.map((x: any) => x.posts)).toEqual([0, 0, 0, 0])
    const p = (await c.ok<any[]>('posts.list', { status: ['published'] })).find(
      (x) => x.text === 'Winter sale',
    )
    const day = 86400_000
    serverDb(s).run('UPDATE post_targets SET published_at = published_at - ? WHERE post_id = ?', [
      day + 60_000,
      p.id,
    ])
    up.clear()
    await c.ok('posts.remove', { id: p.id })
    await until(async () => (await c.call('posts.get', { id: p.id })).error?.code === 'NOT_FOUND')
    expect(up.find((x) => x.method === 'DELETE')).toEqual([])
  })

  test('an AI agent sees which channels have stories and drafts one', async () => {
    const c = await ready()
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const list: any[] = await tool('list_channels', {})
    expect(list.filter((x) => x.stories).map((x) => x.id)).toEqual(['facebook', 'instagram'])
    const file = await uploadPng(c, 'agent.png')
    const draft = await tool('create_draft', {
      channels: ['instagram'],
      text: 'Behind the scenes',
      media_ids: [file.id],
      story: true,
    })
    expect(draft.story).toBe(true)
    // An edit that does not name it leaves it a story.
    const changed = await tool('update_post', { id: draft.id, text: 'Behind the oven' })
    expect(changed).toMatchObject({ text: 'Behind the oven', story: true })
    await c.ok('posts.remove', { id: draft.id })
  })

  test('the composer turns a post into a story: only its photo, only where there are stories', async () => {
    const c = await ready()
    await c.ok('settings.savePublicUrl', { url: s.base })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Notebook')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('Open until nine')
    await dialog
      .locator('input[type=file]')
      .first()
      .setInputFiles({ name: 'door.png', mimeType: 'image/png', buffer: photo(1080, 1920) })
    await see(dialog.locator('.mthumb', { hasText: 'door.png' }))
    await dialog.getByRole('button', { name: 'Add to thread' }).click()
    await dialog.getByRole('switch', { name: 'Post as a story' }).click()
    // X and Bluesky have none: they are off, and what is not sent is not there.
    await see(dialog.locator('.cm-label', { hasText: 'Post to' }), '2 of 4 selected')
    expect(await dialog.getByRole('button', { name: 'Add to thread' }).count()).toBe(0)
    expect(await dialog.locator('.tpart').count()).toBe(0)
    expect(await dialog.getByRole('switch', { name: 'Add a first comment' }).count()).toBe(0)
    await see(dialog.getByText('This text stays in Wingpost, as a note.'))
    await see(dialog.locator('.pv-story img'))
    expect(await dialog.locator('.pv-story').innerText()).not.toContain('Open until nine')
    await shot(page, '06g-story')
    // Closed by accident, it is still a story.
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    expect(
      await dialog.getByRole('switch', { name: 'Post as a story' }).getAttribute('aria-checked'),
    ).toBe('true')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await see(page.locator('.toast'), 'Draft saved')
    await page.goto(s.base + 'queue?filter=draft')
    await see(page.locator('.qrow'), 'Story: Open until nine')
    await page.close()
    expect(errors).toEqual([])
  })
})
