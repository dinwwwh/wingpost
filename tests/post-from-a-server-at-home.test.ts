// Instagram and Threads download a post's files. A server they cannot reach lends them from the
// backup storage. Videos can also be sent to Instagram itself.
import { afterAll, beforeAll, expect, test } from 'bun:test'

import {
  type Client,
  connectDiscord,
  connectInstagram,
  connectInstagramFb,
  connectThreads,
  photo,
  sendStill,
  serverDb,
  signIn,
  startServer,
  until,
  upload,
  uploadMp4,
  waitForPost,
} from './harness'
import { startS3, startUpstream } from './upstream'

const up = startUpstream()
const s3 = startS3()
let s: Awaited<ReturnType<typeof startServer>>
let c: Client
beforeAll(async () => {
  // The storage is on the internet by its name; here a proxy takes what is sent to it.
  const env = { http_proxy: s3.endpoint, HTTP_PROXY: s3.endpoint }
  const own = { no_proxy: '127.0.0.1,localhost', NO_PROXY: '127.0.0.1,localhost' }
  s = await startServer({ upstream: up.url, env: { ...env, ...own } })
  c = await signIn(s, 'full', 'Owner')
  await c.ok('settings.finishSetup')
  await connectThreads(c)
  await connectInstagram(c)
})
afterAll(async () => {
  await s.stop()
  await s3.stop()
  await up.stop()
})

const storage = {
  endpoint: 'http://s3.example.com',
  bucket: s3.bucket,
  region: '',
  prefix: 'home',
  accessKeyId: s3.accessKeyId,
  secretAccessKey: 's3-secret-value',
}
/** What a platform gets at a link. */
const download = (link: string) => fetch(link.replace('http://s3.example.com', s3.endpoint))
const lent = () => [...s3.objects.keys()].filter((k) => k.startsWith('home/lent/'))

test('a photo for Instagram and Threads goes through the backup storage, and is gone from it after some hours', async () => {
  const { id } = await upload(c, photo(1080, 1080), 'bread.png')
  const input = { channels: ['instagram', 'threads'], text: 'Bread', media: [{ id }] }
  const check = async () => (await c.ok('posts.check', { ...input, action: 'now' })).problems
  expect(await check()).toEqual([
    'Photos and videos for Instagram and Threads are downloaded from this server, so it needs a public address. Set the public URL in Settings, General. Without one, save storage in Settings, Backup: they go through that.',
  ])

  // The other channels can have it without those two.
  await connectDiscord(c)
  const all = { ...input, channels: ['discord', 'instagram', 'threads'], action: 'now' }
  expect((await c.ok('posts.check', all)).leaveOut).toEqual(['instagram', 'threads'])

  // Storage at home is as far away for them as this server.
  await c.ok('backup.saveStorage', { ...storage, endpoint: s3.endpoint })
  expect(await check()).toHaveLength(1)

  await c.ok('backup.saveStorage', storage)
  expect(await check()).toEqual([])
  await waitForPost(c, (await c.ok('posts.save', { ...input, action: 'now' })).id, 'published')
  const links = up.find((x) => !!x.body?.image_url).map((x) => x.body.image_url as string)
  expect(links).toHaveLength(2)
  for (const link of links) {
    expect(link).toStartWith('http://s3.example.com/wp-backups/home/lent/')
    const r = await download(link)
    expect(r.headers.get('content-type')).toBe('image/jpeg')
    // A JPEG, as Instagram takes nothing else.
    expect([...(await r.bytes()).subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff])
  }

  expect(lent()).toHaveLength(2)
  const db = serverDb(s)
  const due = db.query(
    "SELECT run_at - 1000 * unixepoch() AS ms FROM jobs WHERE kind = 'lent.drop'",
  )
  for (const { ms } of due.all() as { ms: number }[]) expect(ms / 3600_000).toBeCloseTo(6, 1)
  db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'lent.drop'")
  db.close()
  await until(async () => !lent().length)
})

test('when the storage refuses, the post says so and nothing goes out', async () => {
  const { id } = await upload(c, photo(1080, 1080), 'cake.png')
  s3.state.deny = 'write'
  up.clear()
  const post = await c.ok('posts.save', {
    channels: ['threads'],
    text: 'Cake',
    media: [{ id }],
    action: 'now',
  })
  const failed = await waitForPost(c, post.id, 'failed')
  expect(failed.targets[0].error).toBe(
    'The file could not be lent from your backup storage. Access denied. Give the key permission to read, write, list and delete.',
  )
  expect(up.find((x) => x.method === 'POST' && x.path.endsWith('/threads'))).toEqual([])
  s3.state.deny = null
  await c.ok('posts.retry', { id: post.id })
  await waitForPost(c, post.id, 'published')
})

test('when Instagram cannot download from this server after all, it gets the photo from the storage', async () => {
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  const { id } = await upload(c, photo(1080, 1080), 'pie.png')
  // A sign-in page answers in place of the photo.
  up.fail['graph.instagram.com/v26.0/88/media'] = {
    status: 400,
    method: 'POST',
    body: { error: { message: 'Only photo or video can be accepted.', code: 9004 } },
  }
  up.clear()
  const send = async (text: string) => {
    const input = { channels: ['instagram'], text, media: [{ id }], action: 'now' }
    await waitForPost(c, (await c.ok('posts.save', input)).id, 'published')
  }
  await send('Pie')
  // The next post does not try this server first.
  await send('More pie')
  const links = up.find((x) => !!x.body?.image_url).map((x) => new URL(x.body.image_url).hostname)
  expect(links).toEqual(['post.example.com', 's3.example.com', 's3.example.com'])
})

test('a video goes to Instagram with no public address and no storage', async () => {
  await c.ok('settings.savePublicUrl', { url: s.base })
  await c.ok('backup.removeStorage')
  await c.ok('channels.remove', { id: 'instagram' })
  await connectInstagramFb(c)
  const film = await uploadMp4(c)
  const pic = await upload(c, photo(1080, 1080), 'oven.png')
  const send = async (post: object) => {
    up.clear()
    const input = { channels: ['instagram-fb'], text: 'Baking', action: 'now', ...post }
    const out = await waitForPost(c, (await c.ok('posts.save', input)).id, 'published')
    expect(up.find((x) => x.path.includes('/ig-api-upload/'))).toHaveLength(1)
    return out
  }
  await send({ media: [{ id: film.id }] })
  expect(up.state.igFbContainers.at(-1)).toMatchObject({
    media_type: 'REELS',
    caption: 'Baking',
    upload_type: 'resumable',
  })
  await send({ media: [{ id: film.id }], story: true })
  expect(up.state.igFbContainers.at(-1)).toMatchObject({ media_type: 'STORIES' })

  // Meta downloads photos in any case.
  const check = async (...media: { id: string }[]) =>
    (await c.ok('posts.check', { channels: ['instagram-fb'], text: '', media, action: 'now' }))
      .problems
  expect(await check(film)).toEqual([])
  const why =
    'are downloaded from this server, so it needs a public address. Set the public URL in Settings, General. Without one, save storage in Settings, Backup: they go through that.'
  expect(await check(film, pic)).toEqual([`Photos for Instagram ${why}`])

  // What Meta says of a file it does not take is shown.
  up.fail['rupload.facebook.com/ig-api-upload/'] = {
    status: 400,
    body: { debug_info: { retriable: false, message: 'The video is damaged.' } },
  }
  const bad = await c.ok('posts.save', {
    channels: ['instagram-fb'],
    text: 'Burnt',
    media: [{ id: film.id }],
    action: 'now',
  })
  expect((await waitForPost(c, bad.id, 'failed')).targets[0].error).toEndWith(
    ' failed (400): The video is damaged.',
  )
  // One it lost on the way is sent again, as Meta says it can be.
  up.fail['rupload.facebook.com/ig-api-upload/'] = {
    status: 400,
    times: 1,
    body: {
      debug_info: {
        retriable: false,
        type: 'ProcessingFailedError',
        message: 'Request processing failed',
      },
    },
  }
  await c.ok('posts.retry', { id: bad.id })
  await waitForPost(c, bad.id, 'published')

  expect((await sendStill(c, film.id, photo(108, 192), null)).status).toBe(200)
  expect(await check(film)).toEqual([`Photos (also the cover of a video) for Instagram ${why}`])
})

test('a video Instagram cannot download from this server after all is sent to it', async () => {
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  const film = await uploadMp4(c)
  up.fail['graph.facebook.com/v25.0/99/media'] = {
    status: 400,
    method: 'POST',
    times: 1,
    body: { error: { message: 'Only photo or video can be accepted.', code: 9004 } },
  }
  const input = { channels: ['instagram-fb'], text: 'Rising', media: [{ id: film.id }] }
  await waitForPost(c, (await c.ok('posts.save', { ...input, action: 'now' })).id, 'published')
  const { video_url, ...last } = up.state.igFbContainers.at(-1)
  expect(video_url).toBeUndefined()
  expect(last).toMatchObject({ media_type: 'REELS', caption: 'Rising', upload_type: 'resumable' })
})
