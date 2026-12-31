// Videos and photos for TikTok, through a Zernio account.
import { beforeAll, expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectZernio,
  photo,
  sendStill,
  serverDb,
  signIn,
  until,
  uploadMp4,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
beforeAll(async () => {
  up.state.zAccounts.push({
    ...up.state.zAccounts[0],
    id: 'zk1',
    platform: 'tiktok',
    username: 'me.tok',
    displayName: 'Me on TikTok',
  })
  c = await signIn(s, 'full', 'Laptop')
  await connectZernio(c, 'zernio-tiktok')
  await c.ok('settings.finishSetup')
})
const channels = ['zernio-tiktok']
/** Posts now, and gives what Zernio was sent. */
const send = async (post: object) => {
  up.clear()
  const { id } = await c.ok('posts.save', { channels, action: 'now', ...post })
  await waitForPost(c, id, 'published')
  const [{ body }] = up.find((x) => x.path === '/v2/posts' && x.method === 'POST')
  const [to] = body.platforms
  expect(to).toMatchObject({ platform: 'tiktok', accountId: 'zk1' })
  return { id, body, options: to.platformOptions }
}
const target = async (id: string) => (await c.ok('posts.get', { id })).targets[0]
const askAgain = () =>
  serverDb(s).run("UPDATE jobs SET run_at = 0 WHERE kind = 'post.link' AND status = 'pending'")

test('a video goes out with its cover and labels, and gets its link once TikTok gives it one', async () => {
  const clip = await uploadMp4(c)
  expect((await sendStill(c, clip.id, photo(90, 160), 2)).status).toBe(200)
  const { id, body, options } = await send({
    text: 'How we bake #bread',
    media: [{ id: clip.id }],
    ai: true,
    paid: true,
    replyFrom: 'nobody',
  })
  expect(body.content).toBe('How we bake #bread')
  expect(body.mediaItems).toEqual([expect.objectContaining({ type: 'video' })])
  expect(options).toEqual({
    videoCoverTimestampMs: 2000,
    videoMadeWithAi: true,
    commercialContentType: 'brand_content',
    allowComment: false,
  })
  expect(await target(id)).toMatchObject({ status: 'published', remoteUrl: null })
  // TikTok needs some minutes to name it.
  askAgain()
  const looks = () => up.find((x) => /^\/v2\/posts\/zpost\d+$/.test(x.path)).length
  const before = looks()
  await until(async () => looks() > before)
  up.state.zNamed = true
  await until(async () => {
    askAgain()
    return !!(await target(id)).remoteUrl
  })
  const { remoteUrl } = await target(id)
  expect(remoteUrl).toStartWith('https://www.tiktok.com/@me/video/73')
  // Its numbers and comments are found by the id it has now.
  up.state.zMetrics[remoteUrl!.split('/').at(-1)!] = { views: 1200, likes: 80 }
  const report = await c.ok('analytics.report', { days: 7 })
  expect(report.top[0]).toMatchObject({ impressions: 1200 })
})

test('photos go out together, their first line as the title', async () => {
  const media = [
    { id: (await uploadPng(c, 'one.png')).id },
    { id: (await uploadPng(c, 'two.png')).id },
  ]
  const titled = await send({ text: 'Our Saturday\n\nBread, then more bread. #bread', media })
  expect(titled.body.content).toBe('Our Saturday')
  expect(titled.body.mediaItems).toHaveLength(2)
  expect(titled.options).toEqual({ description: 'Bread, then more bread. #bread' })
  // TikTok would take the hashtag out of a title.
  const plain = await send({ text: 'Our #saturday\nBread', media })
  expect(plain.body.content).toBeUndefined()
  expect(plain.options).toEqual({ description: 'Our #saturday\nBread' })
  // It refuses photos without a song, and adds none itself to those someone pays for.
  const paid = await send({ text: 'Oats by Mill & Sons', media, paid: true })
  expect(paid.options).toEqual({
    commercialContentType: 'brand_content',
    description: 'Oats by Mill & Sons',
    musicSoundInfo: { musicSoundId: '800' },
  })
  expect((await target(paid.id)).error).toContain('one from its charts plays with these.')
  // Where the account cannot pick one, it goes as it is.
  up.fail['/v2/accounts/zk1/sounds'] = { status: 400, body: { error: { message: 'Not here' } } }
  const without = await send({ text: 'Rye by Mill & Sons', media, paid: true })
  expect(without.options).not.toHaveProperty('musicSoundInfo')
  delete up.fail['/v2/accounts/zk1/sounds']
  expect(
    await c.err('posts.save', { channels, text: 'Not real', media, ai: true, action: 'now' }),
  ).toContain('takes the “made with AI” label only for a video')
})

test('words alone cannot go out there', async () => {
  expect(await c.err('posts.save', { channels, text: 'Just words', action: 'now' })).toContain(
    'needs a photo or video',
  )
})

test('a post TikTok never shows is told of', async () => {
  up.state.zNamed = false
  up.state.zUnconfirmed = true
  const { id } = await send({ text: 'Seen?', media: [{ id: (await uploadMp4(c)).id }] })
  await until(async () => {
    askAgain()
    return !!(await target(id)).error
  })
  expect((await target(id)).error).toContain('TikTok took the post, but may not show it.')
  up.state.zUnconfirmed = false
})

test('a deleted post is for you to delete there', async () => {
  const { id } = await send({ text: 'Gone soon', media: [{ id: (await uploadMp4(c)).id }] })
  await c.ok('posts.remove', { id })
  await until(async () => (await target(id)).takedown === 'manual')
  expect((await target(id)).error).toBe(
    'TikTok lets no app delete posts. Delete it in the TikTok app.',
  )
  expect(up.find((x) => x.path.endsWith('/platform-deletions'))).toHaveLength(0)
})

test('a post can wait in the TikTok app, to add a sound there', async () => {
  up.state.zNamed = false
  await c.ok('push.saveHook', { url: 'https://ntfy.push.example/mine' })
  const told = () =>
    up
      .find((x) => x.path === '/mine')
      .map((x) => (typeof x.body === 'string' ? x.body : new TextDecoder().decode(x.body)))
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
  await login(page, 'full', 'Desk')
  const clip = await uploadMp4(c)
  const { id } = await c.ok('posts.save', {
    channels,
    text: 'Dough at dawn',
    media: [{ id: clip.id }],
    paid: true,
    action: 'draft',
  })
  await page.goto(`${s.base}?post=${id}`)
  await page.getByRole('button', { name: 'More options' }).click()
  await page.getByRole('button', { name: 'Finish it in the TikTok app' }).click()
  await see(page.locator('#x-finish'), 'it is not posted for you.')
  await shot(page, 'finish-in-tiktok')
  up.clear()
  await page.getByRole('button', { name: 'Publish now' }).click()
  await see(page.locator('.toast'), 'Post it yourself on TikTok via Zernio')
  await until(async () => (await target(id)).remoteId === '')
  const [{ body }] = up.find((x) => x.path === '/v2/posts' && x.method === 'POST')
  // The rest is set in the app.
  expect(body.platforms[0].platformOptions).toEqual({ draft: true })
  await until(async () => told().some((x) => x.includes('It waits in the inbox of the app.')))
  // It is not out, so nobody asks for its numbers.
  up.clear()
  const report = await c.ok('analytics.report', { days: 7 })
  const asked = up.find((x) => x.path.endsWith('/metrics/posts'))
  expect(asked.flatMap((x) => x.query.platformPostId.split(','))).not.toContain('')
  expect(JSON.stringify(report.top)).not.toContain('Dough at dawn')
  expect(report.notRead).toEqual([])
  // Nothing tells TikTok's app that it is posted yet.
  askAgain()
  await until(async () => up.find((x) => /^\/v2\/posts\/zpost\d+$/.test(x.path)).length > 0)
  expect((await target(id)).remoteId).toBe('')

  await page.goto(`${s.base}?post=${id}`)
  const box = page.locator('.by-hand')
  await see(box, 'It waits in the inbox of the TikTok app')
  await see(box.getByRole('button', { name: 'Copy' }))
  expect(await box.getByRole('link', { name: 'Save video' }).count()).toBe(0)
  await shot(page, 'waits-in-tiktok')
  // Skipped, it is a draft again, and going out once more it is sent once more.
  await box.getByRole('button', { name: 'Skip' }).click()
  await Bun.sleep(600)
  await box.getByRole('button', { name: 'Click again' }).click()
  await until(async () => (await c.ok('posts.get', { id })).status === 'draft')
  up.clear()
  await c.ok('posts.save', {
    id,
    channels,
    text: 'Dough at dawn',
    media: [{ id: clip.id }],
    action: 'now',
  })
  await until(async () => (await target(id)).remoteId === '')
  expect(up.find((x) => x.path === '/v2/posts' && x.method === 'POST')).toHaveLength(1)
  // Once it is posted in the app, it has its link by itself.
  up.state.zNamed = true
  await until(async () => {
    askAgain()
    return !!(await target(id)).remoteUrl
  })
  expect((await c.ok('state')).waiting).toEqual([])

  // Or the person says so first.
  up.state.zNamed = false
  const again = await c.ok('posts.save', {
    channels,
    text: 'Oven on',
    media: [{ id: (await uploadPng(c, 'oven.png')).id }],
    finish: true,
    action: 'now',
  })
  await until(async () => (await target(again.id)).remoteId === '')
  await c.ok('posts.posted', { id: again.id, channel: channels[0] })
  expect((await target(again.id)).remoteId).toStartWith('zpost')
  up.state.zNamed = true
  await until(async () => {
    askAgain()
    return !!(await target(again.id)).remoteUrl
  })
  expect(errors).toEqual([])
  await page.close()
})

test('the composer shows the words over the video, as on a phone', async () => {
  const page = track(await browser.newPage())
  await login(page, 'full', 'Desk')
  const clip = await uploadMp4(c)
  const said = 'Bread at six. '.repeat(12).trim()
  const { id } = await c.ok('posts.save', {
    channels,
    text: said,
    media: [{ id: clip.id }],
    action: 'draft',
  })
  await page.goto(`${s.base}?post=${id}`)
  const seen = page.locator('.pv-story')
  await see(seen, 'me.tok')
  await see(seen.locator('video'))
  expect((await seen.innerText()).length).toBeLessThan(120)
  await seen.getByRole('button', { name: 'more' }).click()
  await see(seen, said)
  await page.getByRole('button', { name: 'More options' }).click()
  await page.getByRole('button', { name: 'Who can reply' }).click()
  await see(page.locator('#x-replyFrom'), 'On TikTok via Zernio, comments are turned off.')
  await shot(page, 'tiktok-in-the-composer')
  await c.ok('posts.remove', { id })
  expect(errors).toEqual([])
  await page.close()
})

test('a song from its charts plays with a video or with photos', async () => {
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'write', 'Song desk')
  const clip = await uploadMp4(c)
  const media = [{ id: clip.id }]
  const draft = await c.ok('posts.save', { channels, action: 'draft', text: 'Dough', media })
  await page.goto(`${s.base}?post=${draft.id}`)
  const dlg = page.getByRole('dialog', { name: 'Edit draft' })
  await dlg.getByRole('button', { name: 'More options' }).click()
  await dlg.getByRole('button', { name: 'Music on TikTok' }).click()
  const songs = dlg.getByRole('list', { name: 'Trending songs' })
  await see(songs, 'Rolling Dough · Baker Street0:30')
  await dlg.getByLabel('Find a song').fill('crumbs')
  await dlg.getByRole('button', { name: 'Night Oven · The Crumbs' }).click()
  await see(dlg.locator('.cm-prev'), '♫ Night Oven · The Crumbs')
  await shot(page, 'tiktok-song')
  await dlg.getByRole('button', { name: 'Save draft' }).click()
  await dlg.waitFor({ state: 'detached' })
  await page.close()
  expect(errors).toEqual([])
  const { sound } = await c.ok('posts.get', { id: draft.id })
  expect(sound).toEqual({ id: '801', title: 'Night Oven', artist: 'The Crumbs', only: false })
  // The part that plays can be heard first.
  const song = await fetch(`${s.base}api/song?channel=zernio-tiktok&id=801`, {
    headers: { cookie: c.cookie },
  })
  expect((await song.arrayBuffer()).byteLength).toBe(up.state.song.length)

  // TikTok leaves out the sound of the video itself unless told.
  const both = await send({ text: 'Dough', media, sound })
  expect(both.options).toMatchObject({
    musicSoundInfo: { musicSoundId: '801' },
    videoOriginalSoundVolume: 100,
  })
  const only = await send({ text: 'Dough again', media, sound: { ...sound, only: true } })
  expect(only.options).not.toHaveProperty('videoOriginalSoundVolume')
  const photos = await send({
    text: 'Loaves',
    media: [{ id: (await uploadPng(c, 'loaf.png')).id }],
    sound,
  })
  expect(photos.options).toEqual({
    description: 'Loaves',
    musicSoundInfo: { musicSoundId: '801' },
  })
  // Finished in the app, it gets its song there.
  const { problems } = await c.ok('posts.check', {
    channels,
    action: 'now',
    text: 'Dough',
    media,
    sound,
    finish: true,
  })
  expect(problems.join()).toContain('gets its music there')
})

test('photos take a longer text than a video', async () => {
  const text = `Our bread\n\n${'Rye. '.repeat(700)}`.trim()
  const photos = [{ id: (await uploadPng(c, 'rye.png')).id }]
  const { options } = await send({ text, media: photos })
  expect(options.description).toHaveLength(text.length - 'Our bread\n\n'.length)
  const check = async (media: object[], text: string) =>
    (await c.ok('posts.check', { channels, action: 'now', text, media })).problems.join()
  expect(await check(photos, text + 'x'.repeat(600))).toContain('too long')
  expect(await check([{ id: (await uploadMp4(c)).id }], text)).toContain('too long')

  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'write', 'Long desk')
  const draft = await c.ok('posts.save', { channels, action: 'draft', text, media: photos })
  await page.goto(`${s.base}?post=${draft.id}`)
  const dlg = page.getByRole('dialog', { name: 'Edit draft' })
  await see(dlg, String(4000 - text.length))
  await page.close()
  expect(errors).toEqual([])
})
