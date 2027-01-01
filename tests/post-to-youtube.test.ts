// YouTube: a video with its title and description, the cover, subtitles, comments and numbers.
import { describe, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectYouTube,
  FILM,
  mp4,
  photo,
  sendStill,
  serverDb,
  signIn,
  startServer,
  until,
  upload,
  uploadPng,
  waitForPost,
} from './harness'
import { startUpstream } from './upstream'

openBrowser()

let c: Client
const film = async (name = 'oven.mp4') => (await upload(c, FILM, name)).id as string
const save = async (more: object) =>
  c.ok('posts.save', { channels: ['youtube'], text: 'Bread', action: 'now', ...more })
const publish = async (more: object) => waitForPost(c, (await save(more)).id, 'published')
const problems = async (post: object) =>
  (await c.ok('posts.check', { channels: ['youtube'], action: 'now', text: 'Hi', ...post }))
    .problems
const pieces = () =>
  up.find((x) => x.path === '/upload/youtube/v3/videos' && x.method === 'PUT' && !!x.query)

describe('YouTube', () => {
  test('you sign in at Google with an app of your own, and tick its permissions', async () => {
    c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    up.state.ytScope = ''
    const back = await connectYouTube(c)
    expect(decodeURIComponent(back.headers.get('location')!.replaceAll('+', ' '))).toContain(
      'tick the permission',
    )
    up.state.ytScope = 'https://www.googleapis.com/auth/youtube.force-ssl'
    const { url } = await c.ok('channels.connect', { id: 'youtube' })
    // Google gives a sign-in that lasts only when asked this way.
    expect(Object.fromEntries(new URL(url).searchParams)).toMatchObject({
      client_id: 'g-app',
      scope: ['youtube.force-ssl', 'yt-analytics.readonly', 'youtube.readonly']
        .map((x) => `https://www.googleapis.com/auth/${x}`)
        .join(' '),
      access_type: 'offline',
      prompt: 'select_account consent',
    })
    await connectYouTube(c)
    const channel = (await c.ok('state')).channels.find((x: any) => x.id === 'youtube')
    expect(channel).toMatchObject({
      status: 'ok',
      account: { name: 'Me on YouTube', handle: '@me-tube' },
      media: { maxVideoSeconds: 12 * 3600 },
    })
    expect(JSON.stringify(channel)).not.toContain('g-secret')
  })

  test('someone who only manages the channel for its owner is told that the owner has to sign in', async () => {
    up.fail['/youtube/v3/channels'] = { status: 200, body: { items: [] }, times: 9 }
    const back = (await connectYouTube(c)).headers.get('location')
    delete up.fail['/youtube/v3/channels']
    expect(decodeURIComponent(back!)).toContain(
      'its owner has to sign in: you can send them a link',
    )
    await connectYouTube(c)
  })

  test('it takes one video, and says so for anything else', async () => {
    const png = { id: (await uploadPng(c)).id }
    const clip = { id: await film() }
    expect(await problems({})).toEqual(['YouTube needs a video.'])
    expect(await problems({ media: [png] })).toEqual(['YouTube takes a video, not photos.'])
    expect(await problems({ media: [png, clip] })).toEqual([
      'YouTube takes one video on its own, with no images.',
    ])
    expect(await problems({ media: [clip] })).toEqual([])
    // Over 15 minutes, only once the channel has a confirmed phone number.
    up.state.ytLong = 'eligible'
    await c.ok('channels.test', { id: 'youtube' })
    serverDb(s).run('UPDATE media SET seconds = 1000 WHERE id = ?', [clip.id])
    expect(await problems({ media: [clip] })).toEqual([
      'oven.mp4 is 16:40 long; YouTube takes videos up to 15:00. For longer ones, confirm your phone number at youtube.com/verify, then press Test connection in Settings › Channels.',
    ])
    up.state.ytLong = 'allowed'
    await c.ok('channels.test', { id: 'youtube' })
    expect(await problems({ media: [clip] })).toEqual([])
  })

  test('the first line is the title, and the cover, subtitles, labels and first comment go with it', async () => {
    const id = (await upload(c, mp4(20, { width: 360, height: 640 }), 'tall.mp4')).id
    await sendStill(c, id, photo(360, 640))
    await c.ok('media.setSubtitles', {
      id,
      to: { lang: 'vi', text: '1\n00:00:00,500 --> 00:00:01,800\nChào buổi sáng!\n' },
    })
    // A Short takes a cover only once YouTube has worked on it.
    up.state.ytWorking = 1
    const post = await publish({
      text: 'Bread <3 at dawn\n\nFrom flour to crust.\n#baking',
      firstComment: 'The recipe: https://bread.example',
      ai: true,
      paid: true,
      media: [{ id }],
    })
    const [video] = up.state.ytVideos
    expect(post.targets[0]).toMatchObject({
      remoteId: video.id,
      remoteUrl: `https://www.youtube.com/watch?v=${video.id}`,
    })
    expect(video).toMatchObject({
      snippet: { title: 'Bread ‹3 at dawn', description: 'From flour to crust.\n#baking' },
      status: { privacyStatus: 'public', containsSyntheticMedia: true },
      paidProductPlacementDetails: { hasPaidProductPlacement: true },
      captions: { language: 'vi', name: 'Vietnamese', srt: expect.stringContaining('Chào') },
      cover: expect.stringMatching(/^<\d+ bytes>$/),
    })
    expect(up.state.ytThreads[0].snippet).toMatchObject({
      videoId: video.id,
      topLevelComment: { snippet: { textOriginal: 'The recipe: https://bread.example' } },
    })
  })

  test('a video gets the category of your newest one, and goes out without when that cannot be read', async () => {
    const file = async () => [{ id: (await upload(c, mp4(3), 'level.mp4')).id }]
    const snippet = { title: 'Made on YouTube', description: '', categoryId: '20' }
    up.state.ytVideos.unshift({
      id: 'ytown',
      snippet,
      status: { privacyStatus: 'public' },
      at: new Date().toISOString(),
    })
    await publish({ text: 'Level two', media: await file() })
    expect(up.state.ytVideos[0].snippet).toMatchObject({ title: 'Level two', categoryId: '20' })
    up.fail['/youtube/v3/playlistItems'] = { status: 403, body: { error: { message: 'No' } } }
    await publish({ text: 'Level three', media: await file() })
    delete up.fail['/youtube/v3/playlistItems']
    expect(up.state.ytVideos[0].snippet.title).toBe('Level three')
    expect(up.state.ytVideos[0].snippet.categoryId).toBeUndefined()
    up.state.ytVideos = up.state.ytVideos.filter((v) => v.id !== 'ytown')
  })

  test('a long first line is cut for the title and kept in the description; with no words the file’s name is the title', async () => {
    const line = `${'word '.repeat(25)}end`
    await publish({ text: line, media: [{ id: await film() }] })
    const { snippet, paidProductPlacementDetails: paid } = up.state.ytVideos[0]
    const { title, description } = snippet
    expect(title).toMatch(/^(word )+word…$/)
    expect(title.length).toBeLessThanOrEqual(100)
    expect(description).toBe(line)
    // Not a paid partnership: YouTube is told that too.
    expect(paid).toEqual({ hasPaidProductPlacement: false })
    await publish({ text: '', media: [{ id: await film('First loaf.mp4') }] })
    expect(up.state.ytVideos[0].snippet.title).toBe('First loaf')
  })

  test('a large video goes up in pieces, goes on where it was cut off, and is there once', async () => {
    const { id } = await upload(c, mp4(60, { width: 640, height: 360 }, 40_000_000), 'long.mp4')
    const before = up.state.ytVideos.length
    up.clear()
    // The second piece is lost on its way, and the question how far it got. Then the last answer.
    up.fail['/upload/youtube/v3/videos'] = {
      method: 'PUT',
      status: 502,
      body: 'Bad gateway',
      after: 1,
      times: 2,
    }
    await publish({ text: 'All of it', media: [{ id }] })
    const ranges = pieces().map((x) => x.headers['content-range'])
    expect(ranges).toEqual([
      'bytes 0-16777215/40000000',
      'bytes 16777216-33554431/40000000',
      'bytes */40000000',
      'bytes */40000000',
      'bytes 16777216-33554431/40000000',
      'bytes 33554432-39999999/40000000',
    ])
    up.fail['/upload/youtube/v3/videos'] = {
      method: 'PUT',
      status: 502,
      body: 'Bad gateway',
      done: true,
    }
    await publish({ text: 'Once', media: [{ id: await film() }] })
    expect(up.state.ytVideos.length).toBe(before + 2)
  })

  test('a channel that may not have covers yet still gets the video, and the post says why', async () => {
    const id = await film()
    await sendStill(c, id, photo(640, 360))
    up.fail['thumbnails/set'] = {
      status: 403,
      body: { error: { message: 'No', errors: [{ reason: 'forbidden' }] } },
    }
    const post = await publish({ media: [{ id }] })
    expect(JSON.stringify(post)).toContain('youtube.com/verify')
  })

  test('a video can go on a playlist, and be for those with the link or for you alone', async () => {
    up.state.ytPlaylists = [
      { id: 'pl1', title: 'Bread', videos: [] },
      { id: 'pl2', title: 'Cre\u0300mes ', videos: [] },
    ]
    const media = [{ id: await film() }]
    const cake = await publish({ media, playlist: 'Cr\u00e8mes', visibility: 'unlisted' })
    const [video] = up.state.ytVideos
    expect(video.status.privacyStatus).toBe('unlisted')
    expect(up.state.ytPlaylists.map((x) => x.videos)).toEqual([[], [video.id]])
    expect(cake.targets[0].error).toBeNull()

    // One that is gone meanwhile holds nothing up.
    const lost = await publish({ media, playlist: 'Pies' })
    expect(lost.targets[0].error).toBe(
      'YouTube: Not put on a playlist: the channel has none named “Pies”.',
    )

    const alone = { media, visibility: 'private' }
    expect(await problems({ ...alone, firstComment: 'First!' })).toEqual([
      'A private video on YouTube takes no comments. Take the first comment off, or make the video unlisted.',
    ])
    await publish(alone)
    expect(up.state.ytVideos[0].status.privacyStatus).toBe('private')

    // Once the video is there, neither changes with the post.
    // Sending the comment, not the Inbox reading them.
    up.fail['/youtube/v3/commentThreads'] = {
      method: 'POST',
      status: 400,
      body: { error: { message: 'No' } },
    }
    const half = await save({ media, firstComment: 'First!' })
    await waitForPost(c, half.id, 'failed')
    const now = { id: half.id, channels: ['youtube'], text: 'Bread', media, action: 'draft' }
    expect(await c.err('posts.save', { ...now, visibility: 'private' })).toContain(
      'This post is on YouTube already',
    )
  })

  test('a video YouTube refuses or hides minutes later is told, on the post and by a notification', async () => {
    await c.ok('push.saveHook', { url: 'https://ntfy.push.example/video' })
    const told = () =>
      up
        .find((x) => x.path === '/video')
        .map((x) => new TextDecoder().decode(x.body))
        // Of the test before, which comes a second later.
        .filter((words) => !words.startsWith('A post failed'))
    const db = serverDb(s)
    const looks = () => db.query("SELECT * FROM jobs WHERE kind = 'post.stays'").all() as any[]
    db.run("DELETE FROM jobs WHERE kind = 'post.stays'")
    const look = () => db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'post.stays'")
    const media = [{ id: await film() }]

    // Still being worked on ten minutes later: looked at again an hour after that.
    const long = await publish({ media, text: 'All day baking' })
    expect(looks()[0].run_at - +long.publishedAt).toBe(10 * 60_000)
    up.state.ytStatus = { uploadStatus: 'uploaded' }
    look()
    await until(async () => looks()[0].run_at > Date.now() + 50 * 60_000)
    up.clear()
    up.state.ytStatus = { uploadStatus: 'rejected', rejectionReason: 'length' }
    look()
    await until(async () => told().length)
    const why =
      'YouTube: The video was refused. YouTube takes over 15 minutes only from a channel with a confirmed phone number (youtube.com/verify).'
    expect(told()).toEqual([expect.stringContaining(why)])
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Desk')
    await page.goto(`${s.base}?post=${long.id}`)
    await see(page.getByRole('dialog').getByText(why, { exact: false }))
    await shot(page, 'youtube-refused')
    await page.close()

    // One that shows needs no word, and other reasons are told by name.
    up.clear()
    up.state.ytStatus = { uploadStatus: 'processed' }
    const fine = await publish({ media, text: 'Fine' })
    look()
    await until(async () => looks().every((x) => x.status === 'done'))
    up.state.ytStatus = { uploadStatus: 'rejected', rejectionReason: 'termsOfUse' }
    const other = await publish({ media, text: 'Not fine' })
    look()
    // The one before may come twice, when its answer was late.
    await until(async () => told().some((x) => x.includes('(terms of use)')))
    expect((await c.ok('posts.get', { id: other.id })).targets[0].error).toBe(
      'YouTube: The video was refused (terms of use). YouTube Studio says more.',
    )
    expect(told().filter((x) => x.includes(fine.id))).toEqual([])

    // YouTube can lock a video as private: it is out, but nobody sees it. One you sent out as
    // private is as you want it.
    up.clear()
    up.state.ytStatus = { uploadStatus: 'processed', privacyStatus: 'private' }
    await publish({ media, text: 'Only for me', visibility: 'private' })
    await publish({ media, text: 'For everyone' })
    look()
    await until(async () => looks().every((x) => x.status === 'done'))
    expect(new Set(told())).toEqual(
      new Set([expect.stringMatching(/For everyone.*YouTube: The video is private there/)]),
    )
    up.state.ytStatus = { uploadStatus: 'processed' }

    // Music that belongs to someone else can close it to some countries, or to all.
    for (const [countries, says] of [
      [{ blocked: ['DE', 'JP'] }, 'is blocked in Germany and Japan, most likely over music'],
      [{ allowed: ['VN'] }, 'can only be watched in Vietnam'],
      [{ blocked: ['AT', 'BE', 'CH', 'DE', 'FR', 'IT'] }, 'is blocked in 6 countries'],
      [{ allowed: [] }, 'is blocked in every country'],
    ] as const) {
      up.state.ytCountries = countries as any
      const { id } = await publish({ media, text: 'With a song' })
      look()
      await until(async () => looks().every((x) => x.status === 'done'))
      expect((await c.ok('posts.get', { id })).targets[0].error).toStartWith(
        `YouTube: The video ${says}`,
      )
    }
    up.state.ytCountries = undefined
    up.state.ytAdults = true
    const adults = await publish({ media, text: 'Too wild' })
    look()
    await until(async () => looks().every((x) => x.status === 'done'))
    up.state.ytAdults = false
    expect((await c.ok('posts.get', { id: adults.id })).targets[0].error).toStartWith(
      'YouTube: Only adults who are signed in can watch the video.',
    )
    await c.ok('push.removeHook')
  })

  test('comments come to the Inbox, and an answer names whom it is for', async () => {
    const post = await publish({ text: 'Ask me', media: [{ id: await film() }] })
    const videoId = post.targets[0].remoteId
    const comment = (id: string, who: string, text: string, msAgo = 0) => ({
      id,
      snippet: {
        textDisplay: text,
        authorDisplayName: who,
        authorChannelId: { value: who === '@me-tube' ? 'UCme' : `UC${who}` },
        publishedAt: new Date(Date.now() - msAgo).toISOString(),
      },
    })
    const answers = [comment('a1', '@me-tube', 'Rye!', 200), comment('a2', '@ben', 'Me too', 100)]
    up.state.ytThreads.unshift({
      id: 'top1',
      snippet: { videoId, topLevelComment: comment('top1', '@ana', 'Which flour?', 300) },
      replies: { comments: answers.slice(0, 1) },
      answers,
    })
    // YouTube lists only some of the answers with a comment, and says how many there are.
    up.state.ytThreads[0].snippet.totalReplyCount = 2
    await c.ok('inbox.sync')
    const { threads } = await c.ok('inbox.threads', {})
    expect(threads).toHaveLength(1)
    const th = await c.ok('inbox.thread', { key: threads[0].key })
    expect(th.messages.map((m: any) => m.text)).toEqual(['Which flour?', 'Rye!', 'Me too'])
    expect(th.postId).toBe(post.id)
    up.clear()
    await c.ok('inbox.reply', { key: th.key, text: 'Try spelt' })
    expect(up.find((x) => x.path.endsWith('/comments') && x.method === 'POST')[0].body).toEqual({
      snippet: { parentId: 'top1', textOriginal: '@ben Try spelt' },
    })
    await c.ok('inbox.hide', { id: th.messages[2].id, on: true })
    expect(up.state.edits).toContainEqual({ on: 'youtube', id: 'a2', now: 'rejected' })
    // An answer you deleted on YouTube yourself can be deleted here too. One that is still there
    // is not said to be gone.
    const refused = {
      method: 'DELETE',
      status: 400,
      body: { error: { message: 'Failed', errors: [{ reason: 'processingFailure' }] } },
    }
    const mine = (await c.ok('inbox.thread', { key: th.key })).messages.at(-1)
    up.fail['/youtube/v3/comments'] = { ...refused }
    expect(await c.err('inbox.removeReply', { id: mine.id })).toContain('Failed')
    answers.pop()
    up.fail['/youtube/v3/comments'] = { ...refused }
    await c.ok('inbox.removeReply', { id: mine.id })
    // The next look reads the answers again only when there are more.
    up.clear()
    await c.ok('inbox.sync')
    expect(up.find((x) => x.path.endsWith('/comments'))).toEqual([])
  })

  test('a comment YouTube holds for review comes in hidden, and Show it lets everyone see it', async () => {
    const post = await publish({ text: 'Rye bread', media: [{ id: await film() }] })
    const top = {
      id: 'held1',
      snippet: {
        textDisplay: 'Is this damn good?',
        authorDisplayName: '@kim',
        authorChannelId: { value: 'UCkim' },
        publishedAt: new Date().toISOString(),
        moderationStatus: 'heldForReview',
      },
    }
    const videoId = post.targets[0].remoteId
    const snippet = { videoId, topLevelComment: top, totalReplyCount: 0 }
    up.state.ytThreads.unshift({ id: 'held1', snippet })
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 1, failed: [] })
    const kim = async () =>
      (await c.ok('inbox.threads', {})).threads.find((t: any) => t.author === '@kim')
    const { messages } = await c.ok('inbox.thread', { key: (await kim()).key })
    expect(messages).toMatchObject([{ text: 'Is this damn good?', hidden: true }])
    await c.ok('inbox.hide', { id: messages[0].id, on: false })
    expect(up.state.edits).toContainEqual({ on: 'youtube', id: 'held1', now: 'published' })
    expect(await kim()).toMatchObject({ done: false })
    // A busy hour: all of more than one page of comments come.
    const busy = Array.from({ length: 130 }, (_, i) => ({
      id: `busy${i}`,
      snippet: {
        ...snippet,
        topLevelComment: {
          id: `busy${i}`,
          snippet: {
            ...top.snippet,
            publishedAt: new Date(Date.now() - i).toISOString(),
            moderationStatus: 'published',
          },
        },
      },
    }))
    up.state.ytThreads.unshift(...busy)
    expect(await c.ok('inbox.sync')).toMatchObject({ added: 130, failed: [] })
    up.state.ytThreads.splice(0, 130)
    // YouTube does not say which are held: the others still come.
    up.fail['/youtube/v3/commentThreads'] = { status: 500, body: {}, times: 1 }
    expect(await c.ok('inbox.sync')).toMatchObject({ failed: [] })
    up.state.ytThreads.shift()
  })

  test('a first comment is there once, also when YouTube never says it got it', async () => {
    const comments = (text: string) =>
      up.state.ytThreads.filter((t) => t.snippet.topLevelComment.snippet.textOriginal === text)
        .length
    const with500 = (more: object) => {
      up.fail['youtube/v3/commentThreads'] = { method: 'POST', status: 500, body: {}, ...more }
    }
    with500({ done: true })
    await publish({ text: 'Rye', firstComment: 'Got it', media: [{ id: await film() }] })
    expect(comments('Got it')).toBe(1)
    // Not there: YouTube did not find the new video yet.
    with500({ status: 404 })
    const post = await publish({ text: 'Oat', firstComment: 'Soon', media: [{ id: await film() }] })
    expect(comments('Soon')).toBe(1)
    // Deleting a post whose video you deleted on YouTube is no trouble.
    up.state.ytVideos = up.state.ytVideos.filter((v) => v.id !== post.targets[0].remoteId)
    await c.ok('posts.remove', { id: post.id })
    await until(async () => !(await c.ok('posts.list')).some((p: any) => p.id === post.id))
  })

  test('its views and subscribers show in Analytics', async () => {
    const r = await c.ok('analytics.report', { days: 7, channels: ['youtube'] })
    expect(r.kpis.current.posts).toBeGreaterThan(5)
    expect(r.kpis.current.impressions).toBe(1200 * r.kpis.current.posts)
    expect(r.followers).toMatchObject([{ id: 'youtube', count: 1200 }])
  })

  test('how long people watch a video shows once Google lets Wingpost see it', async () => {
    const post = await publish({ text: 'Long loaf', media: [{ id: await film() }] })
    const did = async () => {
      serverDb(s).run('UPDATE metrics SET fetched_at = 0')
      return (await c.ok('analytics.post', { id: post.id }))[0]
    }
    expect(await did()).toMatchObject({ impressions: 1200 })
    expect(up.find((x) => x.host === 'youtubeanalytics.googleapis.com')).toEqual([])
    up.state.ytScope += ' https://www.googleapis.com/auth/yt-analytics.readonly'
    await connectYouTube(c)
    expect(await did()).toMatchObject({
      impressions: 1200,
      watchedSeconds: 95,
      halfLeftAtPercent: 71,
      sawEndPercent: 24,
    })
    // That API is not turned on in the Google app: the other numbers show all the same.
    up.fail['youtubeanalytics.googleapis.com'] = {
      status: 403,
      body: { error: { message: 'YouTube Analytics API has not been used in project 1' } },
      times: 1,
    }
    expect(await did()).toMatchObject({ impressions: 1200, likes: 30 })
    expect(up.fail['youtubeanalytics.googleapis.com'].times).toBe(0)
  })

  test('the title and description of a published video can be changed, and deleting the post deletes it', async () => {
    const post = await publish({ text: 'Bred\nHow to', media: [{ id: await film() }] })
    const id = post.targets[0].remoteId
    await c.ok('posts.reword', { id: post.id, channels: ['youtube'], text: 'Bread\nHow to' })
    const at = () => up.state.ytVideos.find((v) => v.id === id)
    // YouTube takes off what is left out.
    expect(at().snippet).toEqual({
      title: 'Bread',
      description: 'How to',
      categoryId: '22',
      tags: ['kept'],
    })
    await c.ok('posts.remove', { id: post.id })
    await until(async () => !at())
  })

  test('its sign-in, good for an hour, is renewed by itself and kept', async () => {
    const renewals = () => up.find((r) => r.body?.grant_type === 'refresh_token').length
    const works = async () => expect((await c.ok('channels.test', { id: 'youtube' })).ok).toBe(true)
    await works()
    const before = renewals()
    const db = serverDb(s)
    db.run(
      "UPDATE secrets SET value = json_set(value, '$.exp', ?) WHERE name = 'channel:youtube:token'",
      [Date.now() + 60_000],
    )
    db.close()
    await works()
    expect(renewals()).toBe(before + 1)
    await works()
    expect(renewals()).toBe(before + 1)
  })

  test('a sign-in Google dropped early is renewed, and one it ended says what to do', async () => {
    const no = { status: 401, body: { error: { message: 'Invalid Credentials' } } }
    up.fail['youtube/v3/channels'] = { ...no }
    expect((await c.ok('channels.test', { id: 'youtube' })).ok).toBe(true)
    up.fail['youtube/v3/channels'] = { ...no, times: 9 }
    up.fail['oauth2.googleapis.com'] = { status: 400, body: { error: 'invalid_grant' } }
    const { ok, error } = await c.ok('channels.test', { id: 'youtube' })
    expect(ok).toBe(false)
    expect(error).toContain('press Publish app')
    delete up.fail['youtube/v3/channels']
    expect((await c.ok('channels.test', { id: 'youtube' })).ok).toBe(true)
  })

  test('once your app has used up its day, a post waits for the next one', async () => {
    up.fail['/upload/youtube/v3/videos'] = {
      status: 403,
      body: { error: { message: 'Quota', errors: [{ reason: 'quotaExceeded' }] } },
    }
    const { id } = await save({ media: [{ id: await film() }] })
    const wait = await until(async () => {
      const p = await c.ok('posts.get', { id })
      return p.targets[0].error && p
    })
    expect(wait.status).toBe('scheduled')
    expect(wait.targets[0].error).toContain('used up what YouTube allows it in a day')
    await c.ok('posts.remove', { id })
  })

  test('the composer shows it as a video page, with the title apart', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Studio')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await see(dialog.locator('.pvy'), 'YouTube needs a video.')
    await dialog.getByLabel('Post text').fill('Bread at dawn\nFrom flour to crust')
    await dialog
      .locator('input[type=file]')
      .first()
      .setInputFiles({ name: 'oven.mp4', mimeType: 'video/mp4', buffer: FILM })
    await see(dialog.locator('.pvy video'))
    expect(await dialog.locator('.pvy-title').innerText()).toBe('Bread at dawn')
    await see(dialog.locator('.pvy .pv-text'), 'From flour to crust')
    await shot(page, 'youtube')

    await dialog.getByRole('button', { name: 'More options' }).click()
    await dialog.getByRole('button', { name: 'Who can see it' }).click()
    await dialog.getByRole('combobox', { name: 'Who can see it' }).selectOption('Private')
    await see(dialog.getByText('finish it in YouTube Studio', { exact: false }))
    await dialog.getByRole('button', { name: 'Playlist' }).click()
    await dialog.getByRole('combobox', { name: 'Playlist' }).selectOption('Bread')
    await dialog.getByRole('combobox', { name: 'Playlist' }).scrollIntoViewIfNeeded()
    await shot(page, 'youtube-options')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    const [draft] = await c.ok('posts.list', { status: ['draft'] })
    expect(draft).toMatchObject({ visibility: 'private', playlist: 'Bread' })
    await page.close()
    expect(errors).toEqual([])
  })

  test('Quote on a video starts a post for your other channels, which waits for its link', async () => {
    await connectAll(c)
    const at = new Date(Date.now() + 86400_000)
    const plan = { action: 'schedule', scheduledAt: at }
    const video = await save({ text: 'Rye bread', media: [{ id: await film() }], ...plan })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Desk')
    await page.goto(`${s.base}?post=${video.id}`)
    await page.getByRole('button', { name: 'Share its link' }).click()
    const note = page.locator('.cm').getByText('Each channel gets its own link')
    await see(note, 'It is not on X, Facebook, and Bluesky, so the link of its video goes there.')
    await page.keyboard.type('A new video!')
    // This video has no picture, so the card is only its words.
    await see(page.locator('.cm .pvc'), 'Rye bread')
    await gone(page.locator('.cm .pvc img'))
    await shot(page, 'quote-a-video')
    await page.getByRole('button', { name: 'Save draft' }).click()
    await gone(page.locator('.cm'))
    const quote = await until(async () =>
      (await c.ok('posts.list', { status: ['draft'] })).find((x: any) =>
        x.text.startsWith('A new'),
      ),
    )
    expect(quote.channels.toSorted()).toEqual(['bluesky', 'facebook', 'x'])
    const early = { ...quote, media: [], ...plan, scheduledAt: new Date(+at - 60_000) }
    expect((await c.ok('posts.check', early)).problems).toEqual([
      'The post you quote will not be out on YouTube by then. Publish it first, or take its link out.',
    ])
    // At the same time as the video, which takes a while to upload.
    const own = Object.fromEntries(quote.channels.map((id: string) => [id, quote.text]))
    await c.ok('posts.save', { ...quote, text: 'News', overrides: own, media: [], ...plan })
    const db = serverDb(s)
    db.run("UPDATE posts SET status = 'publishing', scheduled_at = ? WHERE id = ?", [
      Date.now(),
      video.id,
    ])
    db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [Date.now(), quote.id])
    /** Once its last try is over, it is due. */
    const go = (id: string) =>
      until(async () => {
        const due = "UPDATE jobs SET run_at = ? WHERE status = 'pending' AND payload LIKE ?"
        return db.run(due, [Date.now(), `%${id}%`]).changes
      })
    await go(quote.id)
    await until(
      async () =>
        (await c.ok('posts.get', { id: quote.id })).failReason ===
        'Waiting for the post it quotes, which is going out now.',
    )
    await go(video.id)
    const link = (await waitForPost(c, video.id, 'published')).targets[0].remoteUrl
    expect(link).toContain('youtube.com/')
    // It follows at once.
    const out = await waitForPost(c, quote.id, 'published')
    await page.goto(`${s.base}?post=${quote.id}`)
    await until(async () => (await page.locator('.pv').innerText()).includes('youtube.com/'))
    const words = `A new video!\n\n${link}`
    expect(out.overrides).toEqual({ x: words, facebook: words, bluesky: words })

    // Late, as after the server was off, it still waits. After half an hour it stops, and says why.
    const stuck = await save({ text: 'Stuck', media: [{ id: await film() }], ...plan })
    const text = `See ${s.base}?post=${stuck.id}`
    const late = await c.ok('posts.save', { channels: ['x'], text, ...plan })
    const ago = Date.now() - 2 * 3600_000
    db.run("UPDATE posts SET status = 'publishing', scheduled_at = ? WHERE id = ?", [ago, stuck.id])
    db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [ago, late.id])
    await go(late.id)
    await until(async () =>
      (await c.ok('posts.get', { id: late.id })).failReason?.startsWith('Waiting for the post'),
    )
    await until(async () => {
      const often = "UPDATE jobs SET waits = 10 WHERE status = 'pending' AND payload LIKE ?"
      return db.run(often, [`%${late.id}%`]).changes
    })
    await go(late.id)
    expect((await waitForPost(c, late.id, 'failed')).failReason).toContain(
      'The post it quotes is not out on YouTube.',
    )
    await page.close()
  })

  test('when an article failed on your website, its video still gives a link to the other channels', async () => {
    await c.ok('channels.add', { platform: 'wordpress' })
    const keys = { site: 'blog.example', username: 'ana', appPassword: 'abcdEFGHijklMNOPqrstUVWX' }
    await c.ok('channels.saveKeys', { id: 'wordpress', keys })
    await c.ok('channels.test', { id: 'wordpress' })
    up.fail['blog.example/wp-json/wp/v2/media'] = { status: 403, body: { message: 'No' } }
    const media = [{ id: await film() }]
    const both = await c.ok('posts.save', {
      channels: ['wordpress', 'youtube'],
      text: 'Oat bread',
      media,
      action: 'now',
    })
    const { targets } = await waitForPost(c, both.id, 'failed')
    const link = targets.find((t: any) => t.channelId === 'youtube').remoteUrl
    expect(link).toContain('youtube.com/')
    const { id } = await c.ok('posts.save', {
      channels: ['x'],
      text: `Look: ${s.base}?post=${both.id}`,
      action: 'now',
    })
    expect((await waitForPost(c, id, 'published')).overrides).toEqual({ x: `Look: ${link}` })
    delete up.fail['blog.example/wp-json/wp/v2/media']
  })

  test('videos you made yourself can be added to Analytics, but not a private one', async () => {
    const up2 = startUpstream()
    const s2 = await startServer({ upstream: up2.url })
    try {
      const c2 = await signIn(s2, 'full', 'API')
      await connectYouTube(c2)
      const bring = async () => (await c2.ok('posts.bringIn', { channel: 'youtube' })).added
      // Google has no list of videos for a channel without any.
      expect(await bring()).toBe(0)
      up2.state.ytVideos = Array.from({ length: 60 }, (_, i) => ({
        id: `mine${i}`,
        snippet: { title: `Loaf ${i}`, description: i ? '' : 'With seeds' },
        status: { privacyStatus: i === 1 ? 'private' : 'public' },
        at: new Date(Date.now() - (i + 1) * 3600_000).toISOString(),
      }))
      expect(await bring()).toBe(59)
      expect(await bring()).toBe(0)
      const texts = (await c2.ok('posts.list', { status: ['published'] })).map((p: any) => p.text)
      expect(texts).toContain('Loaf 0\n\nWith seeds')
      expect(texts).toContain('Loaf 59')
      expect(texts).not.toContain('Loaf 1')
    } finally {
      await s2.stop()
      void up2.stop()
    }
  })

  test('a video sent just before the server crashed is found on the channel, not sent again', async () => {
    const up2 = startUpstream()
    const a = await startServer({ upstream: up2.url })
    const c2 = await signIn(a, 'full', 'API')
    await connectYouTube(c2)
    const videos = () => up2.state.ytVideos
    up2.fail['/upload/youtube/v3/videos'] = {
      method: 'PUT',
      status: 0,
      body: null,
      lost: true,
      hangMs: 60_000,
    }
    const media = [{ id: (await upload(c2, FILM, 'oven.mp4')).id }]
    const text = 'Crust\nHow to'
    const post = await c2.ok('posts.save', { channels: ['youtube'], text, media, action: 'now' })
    await until(async () => videos().length > 0)
    a.proc.kill(9)
    await a.proc.exited
    const b = await startServer({ upstream: up2.url, dataDir: a.dataDir })
    try {
      const { targets } = await waitForPost(await signIn(b, 'full', 'API'), post.id, 'published')
      expect(targets[0].remoteId).toBe(videos()[0].id)
      expect(videos().length).toBe(1)
    } finally {
      await b.stop()
      void up2.stop()
    }
  })

  describe('hours before its post is due', () => {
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
    const video = (id: string) => up.state.ytVideos.find((v) => v.id === id)
    const plan = async (hours: number, more = {}) => {
      const scheduledAt = new Date(Date.now() + hours * 3600_000)
      const media = [{ id: await film() }]
      return save({ media, scheduledAt, action: 'schedule', ...more })
    }
    /** The video of a post, sent ahead. */
    const ahead = async (hours: number, more = {}) => {
      const was = up.state.ytMade
      const post = await plan(hours, more)
      await look()
      await until(async () => up.state.ytMade > was)
      const id = `yt${up.state.ytMade}`
      // What was sent is kept the moment after.
      const db = serverDb(s)
      await until(async () =>
        db.query("SELECT 1 FROM settings WHERE key = 'early' AND value LIKE ?").get(`%"${id}"%`),
      )
      db.close()
      return { post, id }
    }

    test('the video is there, private, and out at its time without being sent again', async () => {
      const later = await plan(5, { text: 'Tomorrow' })
      const { post, id } = await ahead(2, { text: 'Rye\nFirst words', paid: true })
      expect(video(id)).toMatchObject({
        snippet: { title: 'Rye' },
        status: { privacyStatus: 'private' },
      })
      // Neither again, nor the one that is due in five hours.
      const made = up.state.ytMade
      await look()
      await Bun.sleep(200)
      expect(up.state.ytMade).toBe(made)

      const [m] = (await c.ok('posts.get', { id: post.id })).media
      const now = { id: post.id, text: 'Rye bread\nHow to', paid: true, media: [{ id: m.id }] }
      await save({ ...now, visibility: 'unlisted' })
      const { targets } = await waitForPost(c, post.id, 'published')
      expect(targets[0]).toMatchObject({ remoteId: id, error: null })
      expect(up.state.ytMade).toBe(made)
      expect(video(id)).toMatchObject({
        snippet: { title: 'Rye bread', description: 'How to', categoryId: '22', tags: ['kept'] },
        status: { privacyStatus: 'unlisted' },
        paidProductPlacementDetails: { hasPaidProductPlacement: true },
      })
      // It is the post now: no later look takes it away.
      await look()
      expect(video(id)).toBeDefined()
      await c.ok('posts.remove', { id: later.id })
    })

    test('a post deleted, or given another video, takes the private one away', async () => {
      const gone = await ahead(2)
      await c.ok('posts.remove', { id: gone.post.id })
      await look()
      expect(video(gone.id)).toBeUndefined()

      const { post, id } = await ahead(1)
      const media = [{ id: await film('other.mp4') }]
      const scheduledAt = new Date(Date.now() + 3600_000)
      await save({ id: post.id, media, scheduledAt, action: 'schedule' })
      await look()
      await until(async () => video(`yt${up.state.ytMade}`) && !video(id))
      expect(`yt${up.state.ytMade}`).not.toBe(id)
      await c.ok('posts.remove', { id: post.id })
      await look()
    })

    test('a video deleted there, or that could not be sent ahead, is sent at its time', async () => {
      const { post, id } = await ahead(2)
      up.state.ytVideos = up.state.ytVideos.filter((v) => v.id !== id)
      const [m] = (await c.ok('posts.get', { id: post.id })).media
      await save({ id: post.id, media: [{ id: m.id }] })
      const { targets } = await waitForPost(c, post.id, 'published')
      expect(targets[0].remoteId).not.toBe(id)
      expect(video(targets[0].remoteId).status.privacyStatus).toBe('public')

      up.fail['/upload/youtube/v3/videos'] = { status: 503, body: { error: { message: 'No' } } }
      const second = await plan(2)
      await look()
      await Bun.sleep(300)
      delete up.fail['/upload/youtube/v3/videos']
      const got = await c.ok('posts.get', { id: second.id })
      expect(got).toMatchObject({ status: 'scheduled', failReason: null })
      await save({ id: second.id, media: [{ id: got.media[0].id }] })
      await waitForPost(c, second.id, 'published')
    })

    test('a video YouTube cannot use is told before the post is due', async () => {
      await c.ok('push.saveHook', { url: 'https://ntfy.push.example/early' })
      const { post, id } = await ahead(2, { text: 'Old film' })
      up.state.ytStatus = { uploadStatus: 'failed' }
      const db = serverDb(s)
      db.run(
        `UPDATE settings SET value = json_set(value, '$."${post.id} youtube".at', 1) WHERE key = 'early'`,
      )
      db.close()
      await look()
      const why =
        'YouTube: The video could not be read. Save it again as MP4 (H.264) and post it again.'
      expect((await c.ok('posts.get', { id: post.id })).failReason).toBe(why)
      const told = () =>
        up
          .find((x) => x.path === '/early')
          .map((x) => new TextDecoder().decode(x.body))
          .filter((x) => x.includes('Old film'))
      await until(async () => told().length)
      expect(told()).toEqual([expect.stringContaining(why)])
      // Once is enough; and another video takes the note away.
      await look()
      expect(told()).toHaveLength(1)
      up.state.ytStatus = { uploadStatus: 'processed' }
      const made = up.state.ytMade
      const scheduledAt = new Date(Date.now() + 2 * 3600_000)
      await save({
        id: post.id,
        media: [{ id: await film('new.mp4') }],
        scheduledAt,
        action: 'schedule',
      })
      expect((await c.ok('posts.get', { id: post.id })).failReason).toBeNull()
      await look()
      expect(video(id)).toBeUndefined()
      // The other video has arrived, or the next test would count it.
      await until(async () => up.state.ytMade > made)
      await c.ok('push.removeHook')
      await c.ok('posts.remove', { id: post.id })
    })

    test('a post due while its video is still on its way waits for it, and sends no second one', async () => {
      const made = up.state.ytMade
      up.fail['/upload/youtube/v3/videos'] = {
        method: 'PUT',
        status: 200,
        body: null,
        hangMs: 3000,
        lost: true,
        times: 1,
      }
      up.clear()
      const post = await plan(2)
      await look()
      await until(async () => up.find((x) => x.path === '/upload/youtube/v3/videos').length > 0)
      const [m] = (await c.ok('posts.get', { id: post.id })).media
      await save({ id: post.id, media: [{ id: m.id }] })
      await waitForPost(c, post.id, 'published')
      expect(up.state.ytMade).toBe(made + 1)
    })
  })
})
