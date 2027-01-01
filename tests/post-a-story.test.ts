// A story: a photo or video that shows for 24 hours on Instagram and Facebook.
import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagram,
  connectInstagramFb,
  connectThreads,
  connectZernio,
  mcpClient,
  mp4,
  photo,
  runCli,
  serverDb,
  signIn,
  startServer,
  tmp,
  until,
  upload,
  uploadMp4,
  uploadPng,
  waitForPost,
} from './harness'
import { startUpstream } from './upstream'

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

  test('the text shows on an Instagram story when you say so', async () => {
    const c = await ready()
    await uploadPng(c, 'door.png')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Stories')
    await page.goto(s.base)
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.locator('.cm')
    await dialog.locator('.chps').getByRole('button', { name: 'X' }).click()
    await dialog.locator('.chps').getByRole('button', { name: 'Bluesky' }).click()
    const box = dialog.getByRole('textbox', { name: 'Post text' })
    await box.fill('Open day on Saturday')
    const show = dialog.getByRole('button', { name: 'Show the text on Instagram' })
    expect(await show.count()).toBe(0)
    await dialog.getByRole('button', { name: 'Story', exact: true }).click()
    await see(dialog, 'This text stays in Wingpost, as a note.')
    await show.click()
    await see(dialog, 'Instagram shows this text on the story.')
    await dialog.getByRole('button', { name: 'Library' }).click()
    await dialog.getByRole('button', { name: /door.png/ }).click()
    await dialog.getByRole('button', { name: 'Preview on Instagram' }).click()
    await see(dialog.locator('.pv-story'), 'Open day on Saturday')
    await shot(page, 'story-text')
    await dialog.getByRole('button', { name: /Preview on (My Page|Facebook)/ }).click()
    await gone(dialog.locator('.pv-story').getByText('Open day'))
    await dialog.getByRole('button', { name: 'Publish now' }).click()
    await gone(dialog)
    const post = await until(async () =>
      (await c.ok('posts.list', {})).find((p: any) => p.text === 'Open day on Saturday'),
    )
    await waitForPost(c, post.id, 'published')
    expect(container()).toMatchObject({ media_type: 'STORIES', caption: 'Open day on Saturday' })
    // Facebook has no such text.
    expect(JSON.stringify(Object.values(up.state.fbStories).at(-1))).not.toContain('Saturday')
    // Should Instagram leave it off, you are told.
    up.state.igIssue = 'CAPTION_NOT_ATTACHED'
    const bare = await c.ok('posts.save', {
      channels: ['instagram'],
      text: 'Closed on Monday',
      media: post.media.map(({ id }: any) => ({ id })),
      story: true,
      storyText: true,
      action: 'now',
    })
    const { targets } = await waitForPost(c, bare.id, 'published')
    expect(targets[0].error).toContain('Instagram left the text off the story.')
    up.state.igIssue = undefined
    // It is held to Instagram's limits now, and only then.
    const check = async (storyText: boolean) =>
      (
        await c.ok('posts.check', {
          channels: ['instagram'],
          text: 'long '.repeat(500),
          media: post.media.map(({ id }: any) => ({ id })),
          story: true,
          storyText,
          action: 'now',
        })
      ).problems
    expect(await check(false)).toEqual([])
    expect((await check(true)).join()).toContain('The Instagram version is')
    await page.close()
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

  test('several photos and a video go out one after another, and Retry sends only what is missing', async () => {
    const c = await ready()
    const media = [
      await uploadPng(c, 'open.png'),
      await uploadMp4(c),
      await uploadPng(c, 'bread.png'),
      await uploadPng(c, 'close.png'),
    ].map((m) => ({ id: m.id }))
    up.clear()
    const old = Object.keys(up.state.fbStories)
    const ig = up.state.igPosts.length
    // Both take the first two, then refuse one.
    const no = { status: 400, body: { error: { message: 'Not this one', code: 100 } }, after: 1 }
    up.fail['/555/photo_stories'] = { ...no }
    up.fail['/88/media_publish'] = { ...no, after: 2 }
    const post = {
      channels: ['instagram', 'facebook'],
      text: 'A day at the bakery',
      story: true,
      media: media.slice(0, 3),
    }
    const p = await c.ok('posts.save', { ...post, action: 'now' })
    const failed = await waitForPost(c, p.id, 'failed')
    for (const t of failed.targets)
      expect(t.error).toContain('Part 3 of 3 failed (parts 1-2 are out): ')
    // What is out stays; what is still to come may be another photo.
    const change = (m: object[]) =>
      c.call('posts.save', { ...post, id: p.id, media: m, action: 'now' })
    expect((await change([media[2], media[1], media[0]])).error.message).toContain(
      'The first 2 photos and videos are already live on ',
    )
    expect((await change([media[0], media[1], media[3]])).error).toBeNull()
    const { targets } = await waitForPost(c, p.id, 'published')
    const fb = Object.entries(up.state.fbStories).flatMap(([id, x]) =>
      old.includes(id) ? [] : [x],
    )
    expect(fb.map((x) => ('photo' in x ? 'photo' : 'video'))).toEqual(['photo', 'video', 'photo'])
    const sent = up.state.igPosts.slice(0, up.state.igPosts.length - ig).toReversed()
    const urls = sent.map((x) => up.state.igContainers[x.container])
    expect(urls.map((x) => x.media_type)).toEqual(['STORIES', 'STORIES', 'STORIES'])
    expect(urls.map((x) => !!x.video_url)).toEqual([false, true, false])
    // Deleted the same day, each one is taken down.
    up.clear()
    await c.ok('posts.remove', { id: p.id })
    await until(async () => up.find((x) => x.method === 'DELETE').length === 3)
    const parts = targets.find((t: any) => t.channelId === 'facebook').remoteId
    expect(up.find((x) => x.method === 'DELETE').at(-1)!.path).toBe(`/v25.0/${parts}`)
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
    // Two files are two stories, and both are taken down.
    const two = [{ id: file.id }, { id: (await uploadPng(c, 'more.png')).id }]
    const before = up.state.zPosts.length
    // The answer to the second one is lost: it is looked for, not sent again.
    up.fail['api.zernio.com/v2/posts'] = {
      status: 200,
      body: {},
      method: 'POST',
      after: 1,
      times: 1,
      hangMs: 500,
      lost: true,
    }
    const both = await c.ok('posts.save', {
      channels: ['zernio-facebook'],
      text: '',
      media: two,
      story: true,
      action: 'now',
    })
    await waitForPost(c, both.id, 'published')
    const made = up.state.zPosts.slice(before)
    expect(made.map((x) => x.mediaItems.length)).toEqual([1, 1])
    up.clear()
    await c.ok('posts.remove', { id: both.id })
    await until(
      async () => (await c.call('posts.get', { id: both.id })).error?.code === 'NOT_FOUND',
    )
    expect(
      up.find((x) => x.path.endsWith('/platform-deletions')).map((x) => x.path.split('/')[3]),
    ).toEqual(made.map((x) => x.id).toReversed())
    for (const id of ['instagram-fb', 'zernio-facebook']) await c.ok('channels.remove', { id })
  })

  test('what a story cannot have is said before it is scheduled', async () => {
    const c = await ready()
    const a = await uploadPng(c, 'one.png')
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
    expect(await problems({ media: [] })).toEqual(['A story needs a photo or video.'])
    const many = await Promise.all(Array.from({ length: 11 }, (_, i) => uploadPng(c, `${i}.png`)))
    expect(await problems({ media: many.map((m) => ({ id: m.id })) })).toEqual([
      'Instagram takes at most 10 photos and videos.',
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
    expect(list.filter((x) => x.options?.includes('story')).map((x) => x.id)).toEqual([
      'facebook',
      'instagram',
    ])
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
    // Or a normal post that a story follows.
    const both = { story: false, also_story: true, also_story_after_hours: 24 }
    expect(await tool('update_post', { id: draft.id, ...both })).toMatchObject({
      also_story: true,
      also_story_after_hours: 24,
    })
    const [kept] = await c.ok<any[]>('posts.list', { status: ['draft'] })
    expect(kept).toMatchObject({ story: false, storyToo: true, storyAfter: 24 })
    await c.ok('posts.remove', { id: draft.id })
  })

  test('a post goes out as a story too: its first photo follows once it is out', async () => {
    const c = await ready()
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    const [cake, menu] = [
      await upload(c, photo(1080, 1080), 'cake.png'),
      await upload(c, photo(1080, 1350), 'menu.png'),
    ]
    const post = {
      channels: ['x', 'instagram', 'facebook'],
      text: 'Cake of the week',
      storyToo: true,
      labels: ['Cakes'],
    }
    expect((await c.ok('posts.check', { ...post, action: 'now' })).problems).toContain(
      'To go out as a story too, the post needs a photo or video.',
    )
    // Instagram gets only the menu, so that is its story.
    const media = [{ id: cake.id, skip: ['instagram'] }, { id: menu.id }]
    const p = await c.ok('posts.save', { ...post, media, action: 'now' })
    expect((await waitForPost(c, p.id, 'published')).story).toBe(false)
    const story = await until(async () =>
      (await c.ok<any[]>('posts.list', { status: ['published'] })).find(
        (x) => x.story && x.text === 'Cake of the week',
      ),
    )
    expect(story).toMatchObject({ channels: ['facebook', 'instagram'], labels: ['Cakes'] })
    expect(Object.fromEntries(story.media.map((m: any) => [m.name, m.skip]))).toEqual({
      'cake.png': ['instagram'],
      'menu.png': ['facebook'],
    })
    expect(container()).toMatchObject({ media_type: 'STORIES' })
    const [log] = await c.ok<any[]>('audit.list', { action: 'post.story' })
    expect(log.summary).toBe('Sending “Cake of the week” on Facebook and Instagram as a story too')
    // Only one, and it makes no other.
    expect(
      (await c.ok<any[]>('posts.list', {})).filter((x) => x.text === 'Cake of the week'),
    ).toHaveLength(2)
    // A typo in the post is put right as in any other.
    const fixed = { id: p.id, channels: ['facebook'], text: 'Cakes of the week' }
    expect(await c.ok('posts.reword', fixed)).toEqual({ failed: [] })
    const now = await c.ok('posts.get', { id: p.id })
    expect(now.overrides.facebook ?? now.text).toBe('Cakes of the week')
  })

  test('a story that follows a post is not sent twice after a restore', async () => {
    const up = startUpstream()
    let s = await startServer({ upstream: up.url })
    let c = await signIn(s, 'full', 'Laptop')
    // Each start of a test server gives it a local address, where Instagram fetches nothing.
    const start = async (dataDir: string) => {
      s = await startServer({ upstream: up.url, dataDir })
      c = await signIn(s, 'full', 'Laptop')
      await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
      await c.ok('settings.setQueuePaused', { paused: false })
    }
    const stories = () =>
      up.state.igPosts.filter(
        (x: any) => up.state.igContainers[x.container].media_type === 'STORIES',
      )
    const story = () =>
      until(async () =>
        (await c.ok<any[]>('posts.list', { status: ['published'] })).find((x) => x.story),
      )
    try {
      await connectInstagram(c)
      await c.ok('settings.finishSetup')
      await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
      const older = await upload(c, photo(1080, 1080), 'older.png')
      const newer = await upload(c, photo(1080, 1080), 'newer.png')
      const p = await c.ok('posts.save', {
        channels: ['instagram'],
        text: 'Two loaves',
        media: [{ id: newer.id }, { id: older.id }],
        storyToo: true,
        action: 'schedule',
        scheduledAt: new Date(Date.now() + 3600_000),
      })
      await c.ok('settings.setQueuePaused', { paused: true })
      await s.stop()
      // The backup is made as the post comes due.
      const db = serverDb(s)
      const t = Date.now()
      db.run('UPDATE posts SET scheduled_at = ?', [t])
      db.run(`UPDATE jobs SET run_at = ? WHERE kind = 'post.publish' AND status = 'pending'`, [t])
      db.close()
      const file = join(tmp('wp-story'), 'old.tar')
      expect((await runCli(s.dataDir, 'backup', file)).code).toBe(0)
      await start(s.dataDir)
      await waitForPost(c, p.id, 'published')
      expect((await story()).media.map((m: any) => m.name)).toEqual(['newer.png'])
      expect(stories()).toHaveLength(1)
      await s.stop()
      // Restored on a new server, which does not know that both went out.
      const dataDir = tmp('wp-story-new')
      expect((await runCli(dataDir, 'restore', file, '--yes')).code).toBe(0)
      await start(dataDir)
      await waitForPost(c, p.id, 'published')
      expect((await story()).targets[0].remoteId).toBe(stories()[0].id)
      expect(stories()).toHaveLength(1)
    } finally {
      await s.stop()
      void up.stop()
    }
  })

  test('the story can follow a day later, to remind people', async () => {
    const c = await ready()
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    const cake = await upload(c, photo(1080, 1080), 'offer.png')
    const p = await c.ok('posts.save', {
      channels: ['instagram'],
      text: 'Two for one until Friday',
      media: [{ id: cake.id }],
      storyToo: true,
      storyAfter: 24,
      action: 'now',
    })
    const { publishedAt } = await waitForPost(c, p.id, 'published')
    // It waits in the queue, where its time can be changed.
    const [story] = (await c.ok<any[]>('posts.list', { status: ['scheduled'] })).filter(
      (x) => x.text === 'Two for one until Friday',
    )
    expect(story).toMatchObject({ story: true, channels: ['instagram'], storyAfter: null })
    expect(+story.scheduledAt - +publishedAt).toBe(24 * 3600_000)
    const [log] = await c.ok<any[]>('audit.list', { action: 'post.story.later' })
    expect(log.summary).toStartWith(
      'Scheduled “Two for one until Friday” on Instagram as a story for ',
    )
    await c.ok('posts.remove', { id: story.id })
  })

  test('what a story cannot show is said before the post that makes one goes out', async () => {
    const c = await ready()
    const long = await upload(c, mp4(75, { width: 1080, height: 1920 }), 'talk.mp4')
    const post = { channels: ['instagram'], text: 'The talk', media: [{ id: long.id }] }
    expect((await c.ok('posts.check', { ...post, action: 'now' })).problems).toEqual([])
    const { problems } = await c.ok('posts.check', { ...post, storyToo: true, action: 'now' })
    expect(problems).toEqual([
      'As a story: talk.mp4 is 1:15 long; Instagram takes videos up to 1:00.',
    ])
  })

  test('a story does not remind people of a post that is deleted by then', async () => {
    const c = await ready()
    const cake = await upload(c, photo(1080, 1080), 'gone.png')
    const post = { channels: ['facebook'], text: 'Today only', media: [{ id: cake.id }] }
    const said = async (storyAfter: number) =>
      (
        await c.ok('posts.check', {
          ...post,
          storyToo: true,
          storyAfter,
          removeAfter: 24,
          action: 'now',
        })
      ).problems
    expect(await said(24)).toEqual([
      'Its story would follow once the post is deleted. Let it follow sooner.',
    ])
    expect(await said(8)).toEqual([])
  })

  test('the composer offers a story that follows the post, once it has a photo', async () => {
    const c = await ready()
    await c.ok('settings.savePublicUrl', { url: s.base })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Notebook')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('Fresh from the oven')
    await dialog.getByRole('button', { name: 'More options' }).click()
    await see(dialog.getByRole('button', { name: 'Labels' }))
    const also = dialog.getByRole('button', { name: 'Also as a story' })
    expect(await also.count()).toBe(0)
    await dialog
      .locator('input[type=file]')
      .first()
      .setInputFiles({ name: 'loaf.png', mimeType: 'image/png', buffer: photo(1080, 1080) })
    await also.click()
    await see(dialog.locator('#x-storyToo'), 'as a story for 24 hours on')
    await dialog.getByLabel('When the story follows').selectOption('72')
    await shot(page, '06i-also-a-story')
    // Without its photo there is nothing to show, and nothing wrong.
    await dialog.getByRole('button', { name: 'Remove loaf.png' }).click()
    await gone(dialog.locator('#x-storyToo'))
    await page.locator('.toast').getByRole('button', { name: 'Undo' }).click()
    await see(dialog.locator('#x-storyToo'))
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    await see(page.locator('.toast'), 'Draft saved')
    // The draft still knows it, and nothing went out as a story yet.
    await page.goto(s.base + 'queue?filter=draft')
    await page.locator('.qrow', { hasText: 'Fresh from the oven' }).click()
    const on = dialog.getByRole('switch', { name: 'Also as a story' })
    expect(await on.getAttribute('aria-checked')).toBe('true')
    expect(await dialog.getByLabel('When the story follows').inputValue()).toBe('72')
    await page.close()
    expect(errors).toEqual([])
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
    await dialog.getByRole('button', { name: 'Story' }).click()
    // X and Bluesky have none: they are off, and what is not sent is not there.
    await see(dialog.locator('.cm-label', { hasText: 'Post to' }), '2 of 4 selected')
    expect(await dialog.getByRole('button', { name: 'Add to thread' }).count()).toBe(0)
    expect(await dialog.locator('.tpart').count()).toBe(0)
    expect(await dialog.getByRole('button', { name: 'First comment' }).count()).toBe(0)
    await see(dialog.getByText('This text stays in Wingpost, as a note.'))
    await see(dialog.locator('.pv-story img'))
    expect(await dialog.locator('.pv-story').innerText()).not.toContain('Open until nine')
    await shot(page, '06g-story')
    // A second photo comes after it.
    await dialog
      .locator('input[type=file]')
      .first()
      .setInputFiles({ name: 'oven.png', mimeType: 'image/png', buffer: photo(1080, 1920) })
    await dialog.getByRole('button', { name: 'Next photo' }).click()
    await see(dialog.getByLabel('Photo 2 of 2'))
    await shot(page, '06h-long-story')
    // Closed by accident, it is still a story.
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    expect(await dialog.getByRole('switch', { name: 'Story' }).getAttribute('aria-checked')).toBe(
      'true',
    )
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    await see(page.locator('.toast'), 'Draft saved')
    await page.goto(s.base + 'queue?filter=draft')
    await see(page.locator('.qrow'), 'Story: Open until nine')
    await page.close()
    expect(errors).toEqual([])
  })

  test('a post on Threads is a story on Instagram too, words alone as well', async () => {
    const c = await ready()
    await connectThreads(c)
    const post = { channels: ['threads'], text: 'We open at 8', igStory: true }
    // Asked for only once it is turned on, as it takes one more permission.
    expect((await c.ok('posts.check', { ...post, action: 'now' })).problems).toEqual([
      'The story on Instagram is off for Threads, or Threads did not grant it. Turn it on in Settings › Channels and reconnect.',
    ])
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/channels?ch=threads`)
    await page.locator('.cd-setup > summary').click()
    await page.getByRole('switch', { name: 'Use Story: your post on Instagram too' }).click()
    await see(page.getByText('Turned on the story on Instagram for Threads').first())
    await shot(page, 'threads-story-on')
    await connectThreads(c)

    const draft = await c.ok('posts.save', { ...post, igStory: false, action: 'draft' })
    await page.goto(`${s.base}?post=${draft.id}`)
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'More options' }).click()
    await dialog.getByRole('button', { name: 'Story from Threads', exact: true }).click()
    await see(dialog.getByText('Instagram shows the post from Threads as a story for 24 hours'))
    await shot(page, 'threads-story-option')
    await dialog.getByRole('button', { name: 'Publish now' }).click()
    await gone(dialog)
    const sent = () => up.state.thContainers[up.state.thPosts[0].container]
    expect((await waitForPost(c, draft.id, 'published')).targets[0].error).toBeNull()
    expect(sent()).toMatchObject({ text: 'We open at 8', crossreshare_to_ig: 'true' })

    // The post is out without its story: that is said.
    const note =
      'Threads: Instagram made no story of it. See that an Instagram account is linked to your Threads profile, and share the post in the Threads app.'
    const out = async (text: string) => {
      const { id } = await c.ok('posts.save', { ...post, text, action: 'now' })
      return (await waitForPost(c, id, 'published')).targets[0].error
    }
    up.state.thStory = 'FAILED'
    expect(await out('We open at 9')).toBe(note)
    up.state.thNoInstagram = true
    expect(await out('We open at 10')).toBe(note)
    expect(sent()).toMatchObject({ text: 'We open at 10' })
    expect(sent().crossreshare_to_ig).toBeUndefined()
    up.state.thNoInstagram = false
    up.state.thStory = 'SUCCESS'
    await page.close()
    expect(errors).toEqual([])
    await c.ok('channels.remove', { id: 'threads' })
  })
})
