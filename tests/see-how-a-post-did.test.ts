// Opening a post that is out: how it did on each channel.
import { describe, expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagram,
  connectTelegram,
  connectYouTube,
  mcpClient,
  mp4,
  serverDb,
  signIn,
  until,
  upload,
  uploadMp4,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

const FEW = '(#10) Not enough viewers for the media to show insights'

let c: Client
const ready = async () => {
  if (c) return c
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectTelegram(c)
  await connectInstagram(c)
  await c.ok('settings.finishSetup')
  return c
}
const send = async (post: object) => {
  const c = await ready()
  const { id } = await c.ok('posts.save', { action: 'now', ...post })
  return waitForPost(c, id, 'published')
}
/** X is asked for replies by itself: only the numbers count here. */
const xReads = () =>
  up.find((x) => x.method === 'GET' && x.host === 'api.x.com' && x.path.endsWith('/tweets')).length
const open = async (text: string, scope: 'read' | 'write' = 'write') => {
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, scope, 'Notebook')
  await page.goto(s.base + 'queue?filter=published')
  await page.locator('.qrow', { hasText: text }).click()
  return { page, did: page.getByRole('dialog').getByRole('group', { name: 'How it did' }) }
}

describe('how a post did', () => {
  test('it shows when you open the post, on each channel that has numbers', async () => {
    await send({ channels: ['x', 'facebook', 'bluesky', 'telegram'], text: 'Well liked' })
    await send({ channels: ['x'], text: 'Another one' })
    up.clear()
    const { page, did } = await open('Well liked', 'read')
    await see(did.getByText(/^X: 500\simpressions · \d+\slikes/))
    await see(did.getByText(/^Facebook: 300\simpressions/))
    // Bluesky tells no views, Telegram nothing at all.
    await see(did.getByText(/^Bluesky: \d+\slikes?/))
    expect(
      (await did.getByRole('listitem').allInnerTexts()).map((t) => t.match(/\w+(?=:)/)![0]),
    ).toEqual(['X', 'Facebook', 'Bluesky'])
    await shot(page, '06r-how-it-did')
    // X is paid for this post alone, and not again when it is opened a moment later.
    const paid = xReads()
    expect(paid).toBe(1)
    await page.reload()
    await page.locator('.qrow', { hasText: 'Well liked' }).click()
    await see(did)
    expect(xReads()).toBe(paid)
    const db = serverDb(s)
    const [{ n }] = db
      .query<{ n: number }, []>("SELECT count(*) AS n FROM metrics WHERE channel_id = 'x'")
      .all()
    db.close()
    expect(n).toBe(1)
    await page.close()
    expect(errors).toEqual([])
  })

  test('people who saved a post to look at again are counted, where the platform tells', async () => {
    const c = await ready()
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    const media = [{ id: (await uploadPng(c, 'plan.png')).id }]
    up.state.saves = 4
    await send({ channels: ['instagram', 'x', 'bluesky', 'facebook'], text: 'Keep this', media })
    await c.ok('settings.savePublicUrl', { url: s.base })
    const { page, did } = await open('Keep this')
    for (const name of ['Instagram', 'X', 'Bluesky'])
      await see(did.getByText(new RegExp(`^${name}: .* · 4\\ssaves$`)))
    await see(did.getByText(/^Facebook: 300\simpressions/))
    await shot(page, '06s-saves')
    expect(await did.getByText(/save/).count()).toBe(3)
    // They are engagement too: a post people save did well.
    const { each } = await c.ok('analytics.report', { days: 7, all: true })
    const on = (channelId: string) =>
      each.find((x: any) => x.text === 'Keep this' && x.channelId === channelId)
    expect(on('x')).toMatchObject({ saves: 4, engagements: 17 })
    expect(on('facebook')).toMatchObject({ saves: 0 })
    up.state.saves = 0
    await page.close()
  })

  test('a video says how long people watched it, when they left, and how many skipped it', async () => {
    const c = await ready()
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    const video = [{ id: (await upload(c, mp4(20), 'clip.mp4')).id }]
    up.state.ytScope += ' https://www.googleapis.com/auth/yt-analytics.readonly'
    await connectYouTube(c)
    const channels = ['instagram', 'facebook']
    up.state.igWatched = { ig_reels_avg_watch_time: 6240, reels_skip_rate: 34.72 }
    up.state.fbWatched = 65_300
    const p = await send({ channels: [...channels, 'youtube'], text: 'Watch this', media: video })
    // A photo is not asked about.
    const photo = [{ id: (await uploadPng(c, 'still.png')).id }]
    await send({ channels, text: 'Look at this', media: photo })
    await c.ok('settings.savePublicUrl', { url: s.base })
    const { page, did } = await open('Watch this')
    await see(
      did.getByText(
        /^Instagram: .* · watched\sfor\s6\.2\ss\s\(31%\)\son\saverage · 35%\sskipped\sit\swithin\s3\ss$/,
      ),
    )
    await see(
      did.getByText(
        /^Facebook: .* · watched\sfor\s1:05\smin\son\saverage · half\shad\sleft\sby\s12\.6\ss · 24%\ssaw\sthe\send$/,
      ),
    )
    await see(did.getByText(/^YouTube: .* · half\shad\sleft\sby\s14\.2\ss · 24%\ssaw\sthe\send$/))
    await shot(page, '06v-watched')
    await page.close()
    const { page: other, did: still } = await open('Look at this')
    await see(still.getByText(/^Instagram: 300/))
    expect(await still.getByText(/watched/).count()).toBe(0)
    await other.close()

    const { each } = await c.ok('analytics.report', { days: 7, all: true })
    const on = each.find((x: any) => x.postId === p.id && x.channelId === 'instagram')
    expect(on).toMatchObject({ watchedSeconds: 6.24, skippedPercent: 34.72 })
  })

  test('a video keeps its other numbers when Meta does not tell how long it was watched', async () => {
    const c = await ready()
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    up.state.igWatched = {}
    up.state.fbWatched = 0
    const media = [{ id: (await uploadMp4(c)).id }]
    await send({ channels: ['instagram', 'facebook'], text: 'Not told', media })
    await c.ok('settings.savePublicUrl', { url: s.base })
    const { page, did } = await open('Not told')
    await see(did.getByText(/^Instagram: 300\simpressions · 12\slikes/))
    await see(did.getByText(/^Facebook: 300\simpressions/))
    expect(await did.getByText(/watched/).count()).toBe(0)
    await page.close()
  })

  test('an AI agent can ask how a post did', async () => {
    const c = await ready()
    const p = await send({ channels: ['x', 'telegram'], text: 'Asked about' })
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'read' })
    const ask = async (post_id: string) =>
      (
        await mcpClient(s.base, token)('tools/call', {
          name: 'get_analytics',
          arguments: { post_id },
        })
      ).body.result
    expect((await ask(p.id)).structuredContent.items).toEqual([
      {
        channelId: 'x',
        impressions: 500,
        likes: 10,
        reposts: 2,
        replies: 1,
        saves: 0,
        clicks: expect.any(Number),
      },
    ])
    expect((await ask('nope')).content[0].text).toBe('Post not found')
  })

  test('while a platform is slow it says so, and that there are none when it fails', async () => {
    await send({ channels: ['bluesky'], text: 'Slow to tell' })
    up.fail['app.bsky.feed.getPosts'] = { status: 503, body: {}, hangMs: 1500, times: 1 }
    const { page, did } = await open('Slow to tell')
    await see(did, 'Reading the numbers…')
    await see(did, 'No numbers yet.')
    await page.reload()
    await page.locator('.qrow', { hasText: 'Slow to tell' }).click()
    await see(did.getByText(/^Bluesky: \d+\slikes?/))
    await page.close()
  })

  test('a Facebook story, or a post with numbers nowhere, shows none', async () => {
    const c = await ready()
    const media = [{ id: (await uploadPng(c, 'day.png')).id }]
    await send({ channels: ['facebook'], text: 'Behind the scenes', story: true, media })
    await send({ channels: ['telegram'], text: 'Only on Telegram' })
    for (const text of ['Behind the scenes', 'Only on Telegram']) {
      const { page, did } = await open(text)
      await see(page.getByText('This post went out today'))
      await page.waitForLoadState('networkidle')
      expect(await did.count()).toBe(0)
      await page.close()
    }
  })

  test('an Instagram story shows its views, answers and shares, and keeps them once it is gone', async () => {
    const c = await ready()
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    const media = [
      { id: (await uploadPng(c, 'one.png')).id },
      { id: (await uploadPng(c, 'two.png')).id },
    ]
    const story = { channels: ['instagram'], story: true, media }
    const few = { status: 400, body: { error: { code: 10, message: FEW } }, times: 2 }

    // Two files are one story: seen by as many as its best one, answered on either.
    const p = await send({ ...story, text: 'Oven on' })
    up.fail['/insights'] = { ...few }
    const { page, did } = await open('Oven on')
    await see(did.getByText(/^Instagram: fewer\sthan\s5\sviews$/))
    const db = serverDb(s)
    db.run('UPDATE metrics SET fetched_at = 0 WHERE post_id = ?', [p.id])
    await page.goto(`${s.base}queue?filter=published`)
    await page.locator('.qrow', { hasText: 'Oven on' }).click()
    await see(did.getByText(/^Instagram: 300\simpressions · 4\sreposts · 6\sreplies$/))
    await shot(page, 'how-a-story-did')

    // Read by itself shortly before the numbers go, though nobody looked.
    const quiet = await send({ ...story, text: 'Nobody looked' })
    const job = "kind = 'story.numbers' AND payload LIKE ?"
    const due = db.query(`SELECT run_at AS at FROM jobs WHERE ${job}`).get(`%${quiet.id}%`) as any
    expect(due.at - +quiet.publishedAt).toBe(23.5 * 3600_000)
    const now = () => db.run(`UPDATE jobs SET run_at = 0 WHERE ${job}`, [`%${quiet.id}%`])
    const next = () =>
      (db.query(`SELECT run_at AS at FROM jobs WHERE ${job}`).get(`%${quiet.id}%`) as any).at
    // Instagram answers for the first file only: not told as the whole story, and asked again soon.
    up.fail['/insights'] = { status: 503, body: {}, after: 1 }
    now()
    await until(async () => next() > Date.now())
    expect(db.query('SELECT 1 FROM metrics WHERE post_id = ?').get(quiet.id)).toBeNull()
    now()
    await until(async () => db.query('SELECT 1 FROM metrics WHERE post_id = ?').get(quiet.id))

    // A day later Instagram is not asked again.
    db.run('UPDATE post_targets SET published_at = published_at - ? WHERE post_id = ?', [
      86400_000,
      quiet.id,
    ])
    db.run('UPDATE metrics SET fetched_at = 0 WHERE post_id = ?', [quiet.id])
    up.clear()
    expect(await c.ok('analytics.post', { id: quiet.id })).toMatchObject([
      { channelId: 'instagram', impressions: 300, replies: 6 },
    ])
    expect(up.find((x) => x.path.includes('insights'))).toEqual([])
    expect(errors).toEqual([])
    await page.close()
  })
})
