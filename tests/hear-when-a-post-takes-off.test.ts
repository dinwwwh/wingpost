// A post does far better than usual: your phone says so while people still look at it.
import { beforeAll, expect, test } from 'bun:test'

import {
  type Client,
  connectAll,
  connectBuffer,
  phoneKeys,
  serverDb,
  signIn,
  startServer,
  until,
  waitForPost,
} from './harness'
import { startUpstream } from './upstream'

const up = startUpstream()
const s = await startServer({ upstream: up.url })
const HOUR = 3600_000
const phone = phoneKeys()
let c: Client

const heard = () =>
  up
    .find((x) => x.path === '/phone')
    .map((x) => phone.read(x.body))
    .filter((m) => m.title === 'A post takes off')
const job = (id: string) => {
  const db = serverDb(s)
  const row = db
    .query<{ id: number; run_at: number }, [string]>(
      "SELECT id, run_at FROM jobs WHERE kind = 'post.takes-off' AND status IN ('pending', 'running') AND json_extract(payload, '$.postId') = ?",
    )
    .get(id)
  db.close()
  return row
}
async function out(text: string, channels = ['bluesky']) {
  const { id } = await c.ok('posts.save', { channels, text, action: 'now' })
  await waitForPost(c, id, 'published')
  return id as string
}
/** As if the post went out so many hours ago, and it is time to look at it. */
async function after(id: string, hours: number) {
  const db = serverDb(s)
  db.run('UPDATE post_targets SET published_at = ? WHERE post_id = ?', [
    Date.now() - hours * HOUR,
    id,
  ])
  db.run('UPDATE metrics SET fetched_at = fetched_at - ? WHERE post_id = ?', [HOUR, id])
  const was = job(id)!
  db.run('UPDATE jobs SET run_at = ? WHERE id = ?', [Date.now(), was.id])
  db.close()
  await until(async () => (job(id)?.run_at ?? Infinity) > Date.now())
}

beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectBuffer(c, 'buffer-threads')
  await c.ok('settings.finishSetup')
  await c.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
})

test('nothing is said, nor asked for, before a few posts tell what is usual', async () => {
  up.state.bskyLikes = 500
  const id = await out('The first post')
  up.clear()
  await after(id, 1)
  expect(heard()).toEqual([])
  expect(up.find((x) => x.path.includes('getPosts'))).toEqual([])
})

test('a post with far more likes than usual is told of once, with how many times', async () => {
  up.state.bskyLikes = 4
  const before = []
  for (const text of ['One', 'Two', 'Three', 'Four', 'Five']) before.push(await out(text))
  const db = serverDb(s)
  for (const id of before)
    db.run('UPDATE post_targets SET published_at = ? WHERE post_id = ?', [
      Date.now() - 10 * 24 * HOUR,
      id,
    ])
  db.close()
  await c.ok('analytics.report', { days: 30 })

  // Only a bit better at first: looked at again later in its first day.
  const id = await out('Free bread today')
  up.state.bskyLikes = 19
  await after(id, 1)
  expect(heard()).toEqual([])
  expect(Math.round((job(id)!.run_at - Date.now()) / HOUR)).toBe(2)
  up.state.bskyLikes = 44
  await after(id, 3)
  await until(async () => heard().length > 0)
  expect(heard()).toMatchObject([
    {
      title: 'A post takes off',
      body: '“Free bread today” has 50 engagements on Bluesky, 5 times your usual. A good moment to answer its comments.',
      url: `${s.base}?post=${id}`,
      tag: `takes-off-${id}`,
    },
  ])
  expect(job(id)).toBeNull()

  // The first day of another ends like the others.
  up.state.bskyLikes = 4
  const quiet = await out('Closed on Monday')
  await after(quiet, 24)
  expect(job(quiet)).toBeNull()
  // Nor is it news any more when the server was off for days.
  const old = await out('Open on Sunday')
  up.state.bskyLikes = 90
  await after(old, 72)
  expect(job(old)).toBeNull()
  expect(heard()).toHaveLength(1)
})

test('it is not looked for where reading costs money, or is told only once a day', async () => {
  expect(job(await out('Hi', ['x']))).toBeNull()
  expect(job(await out('Hi', ['buffer-threads']))).toBeNull()
})
