// A long video on X, which takes minutes to be ready there.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import {
  type Client,
  connectAll,
  type Server,
  signIn,
  startServer,
  until,
  uploadMp4,
} from './harness'
import { startUpstream } from './upstream'

describe('X processing a long video', () => {
  let up: ReturnType<typeof startUpstream>
  let s: Server
  let c: Client
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
  })
  afterAll(async () => {
    await s.stop()
    void up.stop()
  })

  const settled = (id: string, ms = 30_000) =>
    until(async () => {
      const p = await c.ok('posts.get', { id })
      return (p.status === 'published' || p.status === 'failed') && p
    }, ms)

  test('a long X video goes out once X is done processing it, even when X says to check every second', async () => {
    const v = await uploadMp4(c)
    const key = 'api.x.com/2/media/upload'
    // X keeps saying "in progress, check again in 1 s" just over 60 times (a long video).
    up.fail[key] = {
      status: 200,
      body: {
        data: {
          processing_info: { state: 'in_progress', check_after_secs: 1, progress_percent: 50 },
        },
      },
      method: 'GET',
      times: 61,
    }
    up.clear()
    try {
      const p = await c.ok('posts.save', {
        channels: ['x'],
        text: 'Long clip',
        media: [{ id: v.id }],
        action: 'now',
      })
      const done = await settled(p.id, 140_000)
      expect(done.status).toBe('published')
      // The video went up once: not uploaded again from the start while X was still working on it.
      expect(up.find((x) => x.path === '/2/media/upload/initialize')).toHaveLength(1)
    } finally {
      delete up.fail[key]
    }
  }, 150_000)
})
