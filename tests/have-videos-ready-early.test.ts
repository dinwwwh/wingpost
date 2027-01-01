// A video goes to X, Instagram, Threads, LinkedIn and Zernio hours before its post is due: it is out
// on time, and you hear early of one they refuse. (YouTube: post-to-youtube.test.ts.)
import { beforeAll, describe, expect, test } from 'bun:test'

import {
  type Client,
  connectAll,
  connectBuffer,
  connectInstagram,
  connectLinkedIn,
  connectThreads,
  connectZernio,
  mp4,
  photo,
  type Server,
  serverDb,
  signIn,
  startServer,
  until,
  upload,
  waitForPost,
} from './harness'
import { startUpstream } from './upstream'

const up = startUpstream()
let s: Server
let c: Client
beforeAll(async () => {
  s = await startServer({ upstream: up.url })
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectInstagram(c)
  await connectThreads(c)
  await connectLinkedIn(c)
  // Both fetch the files themselves.
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
})
const now = async (post: { id: string; [more: string]: unknown }) => {
  await c.ok('posts.save', { ...post, scheduledAt: undefined, action: 'now' })
  return waitForPost(c, post.id, 'published')
}
/** What the newest Instagram post was made of. */
const container = () => up.state.igContainers[up.state.igPosts[0].container]

describe('a video that waits for its time', () => {
  /** The server looks every five minutes: here, now. */
  async function look() {
    const db = serverDb(s)
    const next = "FROM jobs WHERE kind = 'posts.early' AND status = 'pending'"
    const { id } = db.query(`SELECT id ${next}`).get() as { id: number }
    db.run('UPDATE jobs SET run_at = 0 WHERE id = ?', [id])
    await until(async () => {
      const row = db.query(`SELECT id ${next}`).get() as { id: number } | null
      return row && row.id !== id
    })
    db.close()
  }
  let seconds = 5 // each video another one
  const made = () => Object.keys(up.state.igContainers)
  const kept = async (id: string) =>
    until(async () => {
      const db = serverDb(s)
      const row = db.query("SELECT value FROM settings WHERE key = 'early'").get() as any
      db.close()
      return row?.value.includes(id)
    })
  const plan = async (more: object) => {
    const media = [{ id: (await upload(c, mp4(++seconds), 'rye.mp4')).id }]
    const scheduledAt = new Date(Date.now() + 2 * 3600_000)
    const post = { channels: ['instagram'], media, scheduledAt, ...more }
    return { ...post, id: (await c.ok('posts.save', { ...post, action: 'schedule' })).id as string }
  }

  test('is made ready hours before, and only shown when it is due', async () => {
    const post = await plan({ text: 'Rye at nine' })
    const before = made().length
    const out = up.state.igPosts.length
    await look()
    await kept(post.id)
    expect(made()).toHaveLength(before + 1)
    expect(up.state.igPosts).toHaveLength(out)
    await look()
    expect(made()).toHaveLength(before + 1)
    await now(post)
    expect(made()).toHaveLength(before + 1)
    expect(container()).toMatchObject({ media_type: 'REELS', caption: 'Rye at nine' })
  })

  test('is made again when its words change', async () => {
    const post = await plan({ text: 'Rye at nine' })
    await look()
    await kept(post.id)
    await now({ ...post, text: 'Rye at ten' })
    expect(container().caption).toBe('Rye at ten')
  })

  test('tells hours before when Instagram refuses it, once, until it is changed', async () => {
    const post = await plan({ text: 'Odd film' })
    await c.ok('push.saveHook', { url: 'https://ntfy.push.example/reel' })
    up.state.igStatus = {
      status_code: 'ERROR',
      status: 'Error: Media upload has failed with error code 2207026',
    }
    const told = () =>
      up
        .find((x) => x.path === '/reel')
        .map((x) => new TextDecoder().decode(x.body))
        .filter((x) => x.includes('Odd film'))
    await look()
    await until(async () => told().length)
    const { status, failReason } = await c.ok('posts.get', { id: post.id })
    expect(status).toBe('scheduled')
    expect(failReason).toContain('Instagram could not use')
    expect(told()).toEqual([expect.stringContaining(failReason)])
    const before = made().length
    await look()
    await Bun.sleep(200)
    expect(made()).toHaveLength(before)
    up.state.igStatus = {}
    const media = [{ id: (await upload(c, mp4(++seconds), 'better.mp4')).id }]
    await c.ok('posts.save', { ...post, media, action: 'schedule' })
    expect((await c.ok('posts.get', { id: post.id })).failReason).toBeNull()
    await look()
    await kept(post.id)
    await c.ok('push.removeHook')
    await c.ok('posts.remove', { id: post.id })
  })

  test('goes to Threads ahead too, with the rest of the thread at its time', async () => {
    const post = await plan({ channels: ['threads'], text: 'Part one', thread: ['Part two'] })
    const before = Object.keys(up.state.thContainers).length
    await look()
    await kept(post.id)
    expect(Object.keys(up.state.thContainers)).toHaveLength(before + 1)
    const { targets } = await now(post)
    expect(targets[0].error).toBeNull()
    expect(Object.keys(up.state.thContainers)).toHaveLength(before + 2)
  })

  test('is with X hours before, and stays there when only the words change', async () => {
    const post = await plan({ channels: ['x'], text: 'Rye at nine' })
    const sent = () => Object.keys(up.state.xMedia)
    await look()
    await kept(post.id)
    const before = sent()
    await now({ ...post, text: 'Rye at ten' })
    expect(sent()).toEqual(before)
    const { body } = up.find((x) => x.path === '/2/tweets' && x.method === 'POST').at(-1)!
    expect(body).toMatchObject({ text: 'Rye at ten' })
    expect(before).toContain(body.media.media_ids[0])
  })

  test('goes to X again when its description changes', async () => {
    const post = await plan({ channels: ['x'], text: 'Rye' })
    await look()
    await kept(post.id)
    await now({ ...post, media: [{ ...post.media[0], alt: 'A loaf of rye' }] })
    const { body } = up.find((x) => x.path === '/2/tweets' && x.method === 'POST').at(-1)!
    expect(up.state.xMedia[body.media.media_ids[0]].alt).toBe('A loaf of rye')
  })

  test('tells hours before when the account signed Wingpost out', async () => {
    const post = await plan({ text: 'Rye at nine' })
    await c.ok('push.saveHook', { url: 'https://ntfy.push.example/out' })
    const error = { message: 'Error validating access token', code: 190 }
    up.fail['/v26.0/88/media'] = { method: 'POST', status: 400, body: { error } }
    await look()
    await until(async () =>
      up
        .find((x) => x.path === '/out')
        .some((x) => new TextDecoder().decode(x.body).includes('Scheduled posts there will fail')),
    )
    delete up.fail['/v26.0/88/media']
    await c.ok('channels.test', { id: 'instagram' }) // connected again
    await c.ok('push.removeHook')
    await c.ok('posts.remove', { id: post.id })
  })

  /** The files of the newest post on X, as they got there. */
  const onX = () => {
    const { body } = up.find((x) => x.path === '/2/tweets' && x.method === 'POST').at(-1)!
    return body.media.media_ids.map((id: string) => up.state.xMedia[id])
  }

  test('goes to X with a photo beside it made small enough', async () => {
    const big = await upload(c, photo(1400, 1400), 'big.png')
    const film = await upload(c, mp4(++seconds), 'rye.mp4')
    const post = await plan({
      channels: ['x'],
      text: 'Rye',
      media: [{ id: film.id }, { id: big.id }],
    })
    await look()
    await kept(post.id)
    const sent = Object.keys(up.state.xMedia).length
    await now(post)
    expect(Object.keys(up.state.xMedia)).toHaveLength(sent)
    expect(onX()[1].media_type).toBe('image/jpeg')
    expect(onX()[1].total_bytes).toBeLessThan(5_000_000)
  })

  test('that lost its subtitles on the way to X gets them when it is due', async () => {
    const film = await upload(c, mp4(++seconds), 'rye.mp4')
    const text = '1\n00:00:00,000 --> 00:00:02,000\nGood morning!\n'
    await c.ok('media.setSubtitles', { id: film.id, to: { lang: 'en', text } })
    const post = await plan({ channels: ['x'], text: 'Rye', media: [{ id: film.id }] })
    up.fail['/2/media/subtitles'] = { method: 'POST', status: 503, body: {} }
    await look()
    await kept(post.id)
    delete up.fail['/2/media/subtitles']
    const { targets } = await now(post)
    expect(targets[0].error).toBeNull()
    expect(onX()[0].subtitles).toMatchObject({ language_code: 'EN' })
  })

  test('goes to LinkedIn ahead, and once more should LinkedIn have lost it', async () => {
    const content = () =>
      up.find((x) => x.path === '/rest/posts' && x.method === 'POST').at(-1)!.body.content.media.id
    for (const gone of [false, true]) {
      const post = await plan({ channels: ['linkedin'], text: 'Rye' })
      await look()
      await kept(post.id)
      const early = up.state.liVideos
      if (gone) up.state.liVideoGone = `urn:li:video:V${early}`
      await now({ ...post, text: 'Rye at ten' })
      expect(content()).toBe(`urn:li:video:V${gone ? early + 1 : early}`)
    }
  })

  test('goes to Zernio ahead, and only its words when it is due', async () => {
    const [any] = up.state.zAccounts
    up.state.zAccounts.push({ ...any, id: 'zfb', platform: 'facebook', displayName: 'My Page' })
    for (const platform of ['zernio-x', 'zernio-facebook']) {
      await connectZernio(c, platform)
      const post = await plan({ channels: [platform], text: 'Rye' })
      const out = up.state.zPosts.length
      up.state.zUploads = []
      await look()
      await kept(post.id)
      const names = up.state.zUploads.map((x) => x.name)
      expect(names[0]).toBe('rye.mp4')
      expect(up.state.zPosts).toHaveLength(out)
      await now({ ...post, text: 'Rye at ten' })
      expect(up.state.zUploads).toHaveLength(names.length)
      const { content, mediaItems } = up.state.zPosts.at(-1)
      expect([content, mediaItems.length, mediaItems[0].type]).toEqual(['Rye at ten', 1, 'video'])
      expect(mediaItems[0].url).toBeTruthy()
    }
  })

  test('goes to Buffer ahead, and only its words when it is due', async () => {
    await connectBuffer(c, 'buffer-x')
    const post = await plan({ channels: ['buffer-x'], text: 'Rye' })
    await look()
    await kept(post.id)
    expect(up.state.bufUploads.map((x) => x.name)).toEqual(['rye.mp4'])
    expect(up.state.bufPosts).toEqual([])
    await now({ ...post, text: 'Rye at ten' })
    const [{ id }] = up.state.bufUploads
    expect(up.state.bufUploads).toHaveLength(1)
    expect(up.state.bufPosts[0].input).toMatchObject({
      text: 'Rye at ten',
      assets: [{ video: { id } }],
    })
  })

  test('stays here as a story, in a draft, for tomorrow, while the queue is paused or its channel is off', async () => {
    const story = await plan({ story: true, text: '' })
    const draft = await plan({ text: 'Not sure yet' })
    await c.ok('posts.save', { ...draft, action: 'draft' })
    const later = await plan({
      text: 'Tomorrow',
      scheduledAt: new Date(Date.now() + 24 * 3600_000),
    })
    const before = made().length
    const stays = async () => {
      await look()
      await Bun.sleep(200)
      expect(made()).toHaveLength(before)
    }
    await stays()
    const post = await plan({ text: 'Rye at nine' })
    await c.ok('settings.setQueuePaused', { paused: true })
    await stays()
    await c.ok('settings.setQueuePaused', { paused: false })
    await c.ok('channels.setEnabled', { id: 'instagram', enabled: false })
    await stays()
    await c.ok('channels.setEnabled', { id: 'instagram', enabled: true })
    await look()
    await kept(post.id)
    expect(made()).toHaveLength(before + 1)
    for (const { id } of [story, draft, later, post]) await c.ok('posts.remove', { id })
  })
})
