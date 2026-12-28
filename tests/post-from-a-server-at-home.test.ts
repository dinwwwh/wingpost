// Instagram and Threads download a post's files. A server they cannot reach lends them from the
// backup storage.
import { afterAll, beforeAll, expect, test } from 'bun:test'

import {
  type Client,
  connectDiscord,
  connectInstagram,
  connectThreads,
  photo,
  serverDb,
  signIn,
  startServer,
  until,
  upload,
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
  expect(up.find((x) => x.path.endsWith('/threads'))).toEqual([])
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
