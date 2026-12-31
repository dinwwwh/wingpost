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
