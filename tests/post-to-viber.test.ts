// Viber: posts go to the person's own channel, with the token it shows in its Developer Tools.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  photo,
  PNG,
  sendStill,
  signIn,
  until,
  upload,
  uploadMp4,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

const posts = () => up.state.viber.posts.map(({ auth_token: _, ...x }) => x)
let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
})
const publish = async (text: string, more: object = {}, status = 'published') => {
  const { id } = await c.ok('posts.save', { channels: ['viber'], text, action: 'now', ...more })
  return waitForPost(c, id, status)
}

describe('Viber', () => {
  test('connects with the token of the channel, once the server has a public address', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/channels`)
    await page.getByRole('button', { name: 'Viber', exact: true }).click()
    const about = page.locator('.chan-detail')
    const test = page.getByRole('button', { name: /^(Save and test|Test connection)$/ })
    await page.getByLabel('Channel token').fill('not-this')
    await test.click()
    await see(about, 'Viber does not know this token.')
    await page.getByLabel('Channel token').fill('viber-secret')
    await test.click()
    await see(about, 'Set the public URL in Settings, General.')
    await c.ok('settings.savePublicUrl', { url: 'https://post.example' })
    up.state.viber.opens = false
    await test.click()
    await see(about, 'Viber could not open https://post.example/healthz.')
    up.state.viber.opens = true
    await test.click()
    await see(about, 'Connected as Rye Bakery')
    await shot(page, 'viber-setup')
    // The address it was given answers.
    const given = up.state.viber.webhook!.replace('https://post.example/', s.base)
    expect((await fetch(given, { method: 'POST', body: '{"event":"webhook"}' })).status).toBe(200)
    expect(JSON.stringify(await c.ok('channels.list'))).not.toContain('viber-secret')
    await page.close()
  })

  test('the channel gets the words with the first photo, and every other file after it', async () => {
    await publish('Fresh **bread** at 8\n\nhttps://rye.example')
    expect(posts()).toEqual([
      { type: 'text', from: 'sa1=', text: 'Fresh bread at 8\n\nhttps://rye.example' },
    ])
    const media = [
      await uploadPng(c, 'bread.png'),
      await upload(c, photo(40, 30), 'loaf.png'),
      await uploadMp4(c),
    ]
    await sendStill(c, media[2].id, PNG)
    await publish('Look', { media })
    const [one, two, film] = posts().slice(1)
    expect([one, two, film].map((x) => [x.type, x.text])).toEqual([
      ['picture', 'Look'],
      ['picture', ''],
      ['video', undefined],
    ])
    expect(film).toMatchObject({ size: expect.any(Number) })
    const type = async (url: string) =>
      (await fetch(url.replace('https://post.example/', s.base))).headers.get('content-type')
    expect(await type(one.media)).toBe('image/jpeg')
    expect(await type(film.media)).toBe('video/mp4')
    expect(await type(film.thumbnail)).toBe('image/jpeg')
    // For as long as people scroll back.
    for (const url of [one.media, film.media, film.thumbnail])
      expect(Number(new URL(url).searchParams.get('exp'))).toBeGreaterThan(
        Date.now() + 10 * 365 * 86400_000,
      )
  })

  test('words too long for a photo, or with a video first, are a message of their own', async () => {
    const before = posts().length
    const long = 'Rye '.repeat(200).trim()
    await publish(long, { media: [await uploadPng(c, 'bread.png')] })
    await publish('Watch', { media: [await uploadMp4(c)] })
    expect(
      posts()
        .slice(before)
        .map((x) => [x.type, x.text]),
    ).toEqual([
      ['picture', ''],
      ['text', long],
      ['video', undefined],
      ['text', 'Watch'],
    ])
  })

  test('the preview shows each file as a message of its own, the words under the first photo', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'write', 'Phone')
    const { id } = await c.ok('posts.save', {
      channels: ['viber'],
      text: 'Rye is out #rye',
      media: [await uploadPng(c, 'rye.png'), await upload(c, photo(40, 30), 'loaf.png')],
      action: 'draft',
    })
    await page.goto(`${s.base}?post=${id}`)
    const bubbles = page.locator('.pvt-bubble')
    await until(async () => (await bubbles.count()) === 2)
    await see(bubbles.first(), 'Rye is out #rye')
    expect(await bubbles.nth(1).innerText()).not.toContain('Rye')
    await shot(page, 'viber-preview')
    await page.close()
  })

  test('a post goes on where it stopped, also when Viber forgot the address of the server', async () => {
    const before = posts().length
    up.state.viber.webhook = undefined
    up.fail['chatapi.viber.com/pa/post'] = { status: 503, body: 'Busy', after: 2 }
    const media = [await uploadPng(c, 'one.png'), await upload(c, photo(40, 30), 'two.png')]
    await publish('Both', { media })
    expect(
      posts()
        .slice(before)
        .map((x) => x.text),
    ).toEqual(['Both', ''])
  })

  test('a post whose answer was lost is not sent again on a guess', async () => {
    const before = posts().length
    up.fail['chatapi.viber.com/pa/post'] = { status: 502, body: '', done: true }
    const post = await publish('Once', {}, 'failed')
    expect(post.targets[0].error).toContain('Viber')
    expect(posts()).toHaveLength(before + 1)
  })

  test('says why when Viber takes no posts', async () => {
    up.state.viber.admin = undefined
    const post = await publish('Nobody', {}, 'failed')
    expect(post.targets[0].error).toContain('no superadmin')
    up.state.viber.admin = 'sa1='
    await c.ok('posts.retry', { id: post.id })
    await waitForPost(c, post.id, 'published')
  })
})
