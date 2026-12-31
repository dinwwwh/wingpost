// PeerTube: videos on any server, signed in to with a password that is not kept. The server in
// upstream.ts answers as a real PeerTube 9.0.1 did.
import { describe, expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  FILM,
  mp4,
  photo,
  sendStill,
  serverDb,
  signIn,
  until,
  upload,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
const pt = () => up.state.pt
const PASSWORD = 'rye-and-spelt'
const film = async () => ({ id: (await upload(c, FILM, 'oven.mp4')).id as string })
const save = async (more: object) =>
  c.ok('posts.save', { channels: ['peertube'], text: 'Bread', action: 'now', ...more })
const publish = async (more: object) => waitForPost(c, (await save(more)).id, 'published')
const target = async (id: string) => (await c.ok('posts.get', { id })).targets[0]
const channel = async (id = 'peertube') =>
  (await c.ok('state')).channels.find((x: any) => x.id === id)
const connect = async (keys: Record<string, string>, id = 'peertube') => {
  await c.ok('channels.saveKeys', { id, keys })
  return c.ok('channels.test', { id })
}
/** A job that waits for its time runs now. */
const runNow = (kind: string) =>
  until(async () => {
    const db = serverDb(s)
    const { changes } = db.run("UPDATE jobs SET run_at = 0 WHERE kind = ? AND status = 'pending'", [
      kind,
    ])
    db.close()
    return changes > 0
  })

describe('PeerTube', () => {
  test('you sign in with your password, which is not kept', async () => {
    c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Desk')
    await page.goto(s.base + 'settings/channels')
    await page.getByRole('button', { name: 'PeerTube', exact: true }).click()
    await page.getByLabel('Server').fill('https://tube.example/')
    await page.getByLabel('Username or email').fill('ana')
    await page.getByLabel('Password', { exact: true }).fill('wrong')
    await shot(page, 'connect-peertube')
    await page.getByRole('button', { name: 'Save and test' }).click()
    await see(page.getByText('tube.example does not take this username and password.'))
    const inSecrets = () => {
      const db = serverDb(s)
      const all = JSON.stringify(db.query('SELECT value FROM secrets').all())
      db.close()
      return all
    }
    expect(inSecrets()).not.toContain('wrong')
    await see(page.getByText('Not set up').first())
    // The account has two-factor sign-in.
    pt().code = '123456'
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD)
    await page.getByRole('button', { name: 'Save and test' }).click()
    await see(page.getByText('This account asks for a two-factor code.'))
    await shot(page, 'peertube-code')
    expect(inSecrets()).not.toContain(PASSWORD)
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD)
    await page.getByLabel('Two-factor code').fill('123456')
    await page.getByRole('button', { name: 'Save and test' }).click()
    await until(async () => (await channel()).status === 'ok')
    await see(page.getByPlaceholder('To sign in again'))
    await shot(page, 'peertube-connected')
    expect((await channel()).account).toEqual({
      name: 'Ana cooks',
      handle: 'ana_cooks@tube.example',
    })
    const kept = inSecrets()
    expect(kept).toContain('tube-secret')
    expect(kept).not.toContain(PASSWORD)
    expect(kept).not.toContain('123456')
    // Tested again without it.
    expect((await c.ok('channels.test', { id: 'peertube' })).ok).toBe(true)
    pt().code = ''
    await page.close()
    expect(errors).toEqual([])
  })

  test('another channel of the same account can be connected beside it', async () => {
    pt().channels.push({ id: 4, name: 'ana_travels', displayName: 'Ana travels' })
    await c.ok('channels.test', { id: 'peertube' })
    const { id } = await c.ok('channels.add', { platform: 'peertube' })
    const keys = { server: 'tube.example', username: 'ana', password: PASSWORD }
    expect((await connect(keys, id)).account.handle).toBe('ana_travels@tube.example')
    // No third one there to take.
    const { id: third } = await c.ok('channels.add', { platform: 'peertube' })
    expect((await connect(keys, third)).error).toContain('make another channel in PeerTube first')
    await c.ok('channels.remove', { id: third })
    await c.ok('channels.remove', { id })
    pt().channels.pop()
    await connect({ password: PASSWORD })
  })

  test('the first line is the title, and the cover, subtitles, labels and first comment go with it', async () => {
    const { id } = await upload(c, mp4(20, { width: 640, height: 360 }), 'dawn.mp4')
    await sendStill(c, id, photo(640, 360))
    await c.ok('media.setSubtitles', {
      id,
      to: { lang: 'vi', text: '1\n00:00:00,500 --> 00:00:01,800\nChào buổi sáng!\n' },
    })
    const post = await publish({
      text: 'Bread at dawn\n\nFrom flour to crust. #baking #rye https://bread.example/#top',
      firstComment: 'The recipe: https://bread.example',
      ai: true,
      paid: true,
      warning: 'Loud mixer',
      sensitive: 'graphic',
      media: [{ id }],
    })
    const [video] = pt().videos
    expect(post.targets[0]).toMatchObject({
      remoteId: video.uuid,
      remoteUrl: `https://tube.example/w/${video.uuid}`,
      error: null,
    })
    expect(video).toMatchObject({
      name: 'Bread at dawn',
      description: 'From flour to crust. #baking #rye https://bread.example/#top',
      tags: ['baking', 'rye'],
      privacy: { id: 1 },
      nsfw: true,
      nsfwSummary: 'Loud mixer',
      nsfwFlags: 1,
      aiUsage: { id: 3 },
      commercialContent: { id: 3 },
      captions: { vi: expect.stringMatching(/^<file subtitles.srt/) },
      cover: expect.stringMatching(/^<file cover.jpg/),
    })
    expect(pt().comments[0]).toMatchObject({ text: 'The recipe: https://bread.example' })
  })

  test('it takes one video, no larger than your space on the server', async () => {
    const problems = async (media: object[]) =>
      (await c.ok('posts.check', { channels: ['peertube'], action: 'now', text: 'Hi', media }))
        .problems
    expect(await problems([])).toEqual(['PeerTube needs a video.'])
    expect(await problems([{ id: (await uploadPng(c)).id }])).toEqual([
      'PeerTube takes a video, not photos.',
    ])
    pt().quota = 1000
    await c.ok('channels.test', { id: 'peertube' })
    expect((await problems([await film()])).join()).toContain('is larger than')
    pt().quota = -1
    await c.ok('channels.test', { id: 'peertube' })
    expect(await problems([await film()])).toEqual([])
  })

  test('short words and an unlisted video go out too', async () => {
    await publish({ text: 'Hi\nok', visibility: 'unlisted', media: [await film()] })
    expect(pt().videos[0]).toMatchObject({ name: 'Hi.', description: 'ok.', privacy: { id: 2 } })
  })

  test('comments come to the Inbox, and your answer goes under the right one', async () => {
    const [{ uuid }] = pt().videos
    const first = pt().say(uuid, 'Which flour?', 'bob')
    pt().say(uuid, 'Rye, I think', 'eve', first.id)
    await c.ok('inbox.sync')
    const [t] = (await c.ok('inbox.threads', {})).threads
    expect(t).toMatchObject({ author: 'bob', handle: 'bob@tube.example', count: 2 })
    await c.ok('inbox.reply', { key: t.key, text: 'Yes, rye' })
    const mine = pt().comments[0]
    expect(mine).toMatchObject({ text: 'Yes, rye', inReplyToCommentId: first.id + 1 })
    // One of yours, written on PeerTube, is in the conversation too.
    pt().say(uuid, 'From the mill', 'ana', first.id)
    await c.ok('inbox.sync')
    const { messages } = await c.ok('inbox.thread', { key: t.key })
    expect(messages.map((m: any) => [m.text, m.mine])).toEqual([
      ['Which flour?', false],
      ['Rye, I think', false],
      ['Yes, rye', true],
      ['From the mill', true],
    ])
  })

  test('the words of a video can be changed, and its numbers show in Analytics', async () => {
    const post = await publish({ text: 'Crust', warning: 'Loud mixer', media: [await film()] })
    await c.ok('posts.reword', { id: post.id, channels: ['peertube'], text: 'Crumb\n\nSoft' })
    const [video] = pt().videos
    expect(video).toMatchObject({ name: 'Crumb', description: 'Soft', nsfwSummary: 'Loud mixer' })
    Object.assign(video, { views: 120, likes: 7, comments: 2 })
    const db = serverDb(s)
    db.run('UPDATE metrics SET fetched_at = 0')
    db.close()
    await until(async () => {
      const { kpis } = await c.ok('analytics.report', { days: 7 })
      return kpis.current.impressions === 120 && kpis.current.engagements >= 9
    })
  })

  test('a video goes up ahead of its time, and nobody sees it until then', async () => {
    const { id } = await save({
      text: 'Later',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 2 * 3600_000),
      media: [await film()],
    })
    await runNow('posts.early')
    await until(async () => pt().videos[0].name === 'Later')
    expect(pt().videos[0].privacy.id).toBe(3)
    const n = pt().videos.length
    await save({ id, text: 'Now\n\nFresh', media: (await c.ok('posts.get', { id })).media })
    await waitForPost(c, id, 'published')
    expect(pt().videos).toHaveLength(n)
    expect(pt().videos[0]).toMatchObject({ name: 'Now', privacy: { id: 1 } })
  })

  test('a video whose answer was lost is found again, not sent twice', async () => {
    const n = pt().videos.length
    // The last piece arrives, and the server in front of PeerTube says that it did not.
    up.fail['tube.example/api/v1/videos/upload-resumable'] = {
      method: 'PUT',
      status: 504,
      body: 'Gateway',
      done: true,
    }
    const { id } = await save({ text: 'Lost and found', media: [await film()] })
    await until(async () => (await target(id)).status === 'failed')
    delete up.fail['tube.example/api/v1/videos/upload-resumable']
    await runNow('post.look')
    await waitForPost(c, id, 'published')
    expect((await target(id)).remoteId).toBe(pt().videos[0].uuid)
    expect(pt().videos).toHaveLength(n + 1)
  })

  test('you hear of a video that the moderators hold back, or that the server could not use', async () => {
    const said = async (made: object) => {
      const before = pt().made
      pt().made = { ...before, ...made }
      const post = await publish({ text: 'Held', media: [await film()] })
      pt().made = before
      await runNow('post.stays')
      return until(async () => (await target(post.id)).error)
    }
    expect(await said({ blacklisted: true, blacklistedReason: 'New here.' })).toBe(
      'PeerTube: The moderators of tube.example have to let the video through before others can see it. They say: New here.',
    )
    expect(await said({ state: { id: 7, label: 'Transcoding failed' } })).toContain(
      'The server could not work on the video.',
    )
  })

  test('a video you post on PeerTube itself goes to your other channels too', async () => {
    await c.ok('channels.add', { platform: 'mastodon' })
    const long = 'Slow bread. '.repeat(30).trim()
    const [last] = pt().videos
    pt().videos.unshift({
      ...last,
      uuid: crypto.randomUUID(),
      name: 'Made there',
      description: long,
      state: { id: 1 },
      nsfw: false,
    })
    await c.ok('feeds.add', {
      from: 'peertube',
      channels: ['mastodon'],
      become: 'draft',
      text: '{title}',
      past: true,
    })
    const copy = await until(async () =>
      (await c.ok('posts.list', {})).find((p: any) => p.text.startsWith('Made there')),
    )
    // The whole description, though the list on PeerTube has only its start.
    expect(copy.text).toBe(`Made there\n\n${long}`)
    expect(copy.media).toHaveLength(1)
  })

  test('deleting the post deletes the video; one deleted there already is fine', async () => {
    const one = await publish({ text: 'Stale', media: [await film()] })
    const two = await publish({ text: 'Staler', media: [await film()] })
    pt().videos.shift()
    for (const { id } of [two, one]) {
      await c.ok('posts.remove', { id })
      await until(async () => (await c.call('posts.get', { id })).status === 404)
    }
    expect(pt().videos.some((v) => v.name.startsWith('Stale'))).toBe(false)
  })

  test('a sign-in that ran out is renewed; one the server ended asks for the password again', async () => {
    pt().token++ // the old one works no more
    const db = serverDb(s)
    const row = () =>
      JSON.parse(
        (db.query("SELECT value FROM secrets WHERE name = 'channel:peertube:token'").get() as any)
          .value,
      )
    db.run("UPDATE secrets SET value = ? WHERE name = 'channel:peertube:token'", [
      JSON.stringify({ ...row(), refresh: `pt-refresh-${pt().token}` }),
    ])
    await publish({ text: 'Renewed', media: [await film()] })
    expect(row().token).toBe(`pt-token-${pt().token}`)
    db.close()
    // Ended on PeerTube, as after a new password.
    pt().token += 5
    const { id } = await save({ text: 'After', media: [await film()] })
    await until(async () => (await target(id)).status === 'failed')
    expect((await target(id)).error).toContain('Enter your password again')
    expect((await channel()).status).toBe('expired')
    expect((await connect({ password: PASSWORD })).ok).toBe(true)
    expect((await channel()).status).toBe('ok')
  })

  test('the preview shows the title and description', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Writes')
    const { id } = await c.ok('posts.save', {
      channels: ['peertube'],
      text: 'Bread at dawn\n\nFrom flour to crust.',
      warning: 'Loud mixer',
      action: 'draft',
      media: [await film()],
    })
    await page.goto(`${s.base}?post=${id}`)
    await see(page.locator('.pvy-title'), 'Bread at dawn')
    await see(page.locator('.pvy'), 'Loud mixer')
    await shot(page, 'peertube-preview')
    await page.close()
    expect(errors).toEqual([])
  })
})
