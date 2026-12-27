// A new post can link to one of yours, also before that one is out: each channel gets its own link.
import { expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  connectAll,
  connectLinkedIn,
  connectMastodon,
  connectThreads,
  photo,
  serverDb,
  signIn,
  until,
  upload,
  waitForPost,
} from './harness'

openBrowser()

const inDays = (n: number) => new Date(Date.now() + n * 86400_000)

test('Quote starts a post that links to yours on each channel, and leaves the link out where yours is not', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectMastodon(c)
  await c.ok('settings.finishSetup')
  const first = await c.ok('posts.save', {
    channels: ['x', 'bluesky'],
    text: 'Our new shoes are out',
    media: [{ id: (await upload(c, photo(400, 300), 'shoes.jpg', 'Red shoes')).id }],
    scheduledAt: inDays(1),
    action: 'schedule',
  })

  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'write', 'Desk')
  await page.goto(`${s.base}?post=${first.id}`)
  await page.getByRole('button', { name: 'Quote', exact: true }).click()
  await see(page.getByRole('heading', { name: 'New post' }))
  await see(
    page.locator('.cm'),
    'Each channel gets its own link to your post “Our new shoes are out”.',
  )
  // A day after the other one, which is not out yet.
  expect(+new Date(await page.getByLabel('Date', { exact: true }).inputValue())).toBeGreaterThan(
    +inDays(1),
  )
  // The words go above the link.
  await page.keyboard.type('Have you seen them?')
  const box = page.getByRole('textbox', { name: 'Post text' })
  expect(await box.inputValue()).toBe(`Have you seen them?\n\n${s.base}?post=${first.id}`)
  await page.locator('.chps').getByRole('button', { name: 'Facebook' }).click()
  await see(page.locator('.cm'), 'It is not on Facebook, so the link is left out there.')
  // It shows below the words, as on X.
  const card = page.locator('.cm .pvc')
  await see(card, 'Our new shoes are out')
  expect(await card.locator('img').count()).toBe(1)
  expect(await page.locator('.cm .pv-text').first().innerText()).not.toContain('?post=')
  await shot(page, 'quote')
  // Mastodon shows quotes too, but there is none for it.
  const mastodon = page.locator('.chps').getByRole('button', { name: 'Mastodon' })
  await mastodon.click()
  await page.getByRole('button', { name: 'Preview on Mastodon' }).click()
  await gone(card)
  await mastodon.click()
  await page.getByRole('button', { name: 'Save draft' }).click()
  // Closing the composer goes back a step, which would stop a page opened meanwhile.
  await gone(page.locator('.cm'))
  const quote = await until(async () => (await c.ok('posts.list', { status: ['draft'] }))[0])
  expect(quote.channels.toSorted()).toEqual(['bluesky', 'facebook', 'x'])

  // Not before the other one.
  const plan = (when: object) => c.call('posts.save', { ...quote, media: [], ...when })
  const early = await plan({ action: 'schedule', scheduledAt: inDays(0.5) })
  expect(early.error?.message).toContain('The post you quote will not be out on X by then.')
  expect((await plan({ action: 'now' })).error?.message).toContain('Publish it first')
  await c.ok('posts.save', { ...quote, media: [], action: 'schedule', scheduledAt: inDays(2) })
  // Lists and messages say its words, not the long link.
  await page.goto(`${s.base}queue`)
  const row = page.locator('.qr-text', { hasText: 'Have you seen them?' })
  await see(row)
  expect(await row.innerText()).toBe('Have you seen them?')
  const said = (await c.ok('audit.list', {})).map((a: any) => a.summary ?? JSON.stringify(a)).join()
  expect(said).toContain('Have you seen them?')
  expect(said).not.toContain('?post=')

  await c.ok('posts.save', { ...first, action: 'now' })
  const { targets } = await waitForPost(c, first.id, 'published')
  const link = (id: string) => targets.find((t: any) => t.channelId === id).remoteUrl
  // The preview has the link of the channel now.
  await page.goto(`${s.base}?post=${quote.id}`)
  await see(page.locator('.cm'), 'Each channel gets its own link')
  await until(async () => (await page.locator('.pv').innerText()).includes('/status/'))
  await see(card, 'Our new shoes are out')
  await page.keyboard.press('Escape')

  const again = await c.ok('posts.get', { id: quote.id })
  await c.ok('posts.save', { ...again, media: [], action: 'now' })
  const out = await waitForPost(c, quote.id, 'published')
  expect(out.overrides).toEqual({
    x: `Have you seen them?\n\n${link('x')}`,
    bluesky: `Have you seen them?\n\n${link('bluesky')}`,
    facebook: 'Have you seen them?',
  })
  const sent = up.find((r) => r.path === '/2/tweets' && r.method === 'POST').at(-1)
  expect(JSON.stringify(sent?.body)).toContain(link('x'))
  expect(JSON.stringify(up.find(() => true))).not.toContain(`post=${first.id}`)
  // One with words of its own on each channel is named by those.
  const own = { channels: ['x'], text: '', overrides: { x: 'Only written for X' } }
  const { id } = await c.ok('posts.save', { ...own, scheduledAt: inDays(4), action: 'schedule' })
  await page.goto(`${s.base}?post=${id}`)
  await page.getByRole('button', { name: 'Quote', exact: true }).click()
  await see(page.locator('.cm'), 'its own link to your post “Only written for X”.')
  await c.ok('posts.remove', { id })
  await page.context().close()
  expect(errors).toEqual([])
})

test('a post that quotes one of yours not out by then says so, and goes out once that one is', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  const add = (text: string, hours: number) =>
    c.ok('posts.save', {
      channels: ['x'],
      text,
      scheduledAt: inDays(hours / 24),
      action: 'schedule',
    })
  const first = await add('Open from Monday', 1)
  const quote = await add(`Today! ${s.base}?post=${first.id}`, 3)
  await c.ok('posts.save', { ...first, media: [], scheduledAt: inDays(0.5), action: 'schedule' })

  const db = serverDb(s)
  db.run(`UPDATE jobs SET run_at = 0 WHERE kind = 'posts.ahead'`)
  await until(async () =>
    (await c.ok('posts.get', { id: quote.id })).failReason?.startsWith(
      'Will not go out: The post you quote will not be out on X by then.',
    ),
  )
  db.run(`UPDATE jobs SET run_at = ? WHERE payload LIKE ?`, [Date.now(), `%${quote.id}%`])
  db.close()
  const failed = await waitForPost(c, quote.id, 'failed')
  expect(failed.failReason).toContain('The post it quotes is not out on X.')

  const now = await c.ok('posts.get', { id: first.id })
  await c.ok('posts.save', { ...now, media: [], action: 'now' })
  const { targets } = await waitForPost(c, first.id, 'published')
  await c.ok('posts.retry', { id: quote.id })
  const out = await waitForPost(c, quote.id, 'published')
  expect(out.overrides.x).toBe(`Today! ${targets[0].remoteUrl}`)

  // Deleted, it has no link any more. In a thread, a link would be the same on every channel.
  const refused = (post: object) =>
    c.err('posts.save', { channels: ['x'], scheduledAt: inDays(1), action: 'schedule', ...post })
  const link = `${s.base}?post=${first.id}`
  expect(await refused({ text: 'Again', thread: [link] })).toContain('works in the first post only')
  await c.ok('posts.remove', { id: first.id })
  await until(async () => (await c.err('posts.get', { id: first.id })).startsWith('404'))
  expect(await refused({ text: `Again ${link}` })).toContain('take its link out')
  // Another site has posts too.
  const other = `Look https://shop.example/?post=${first.id}`
  const kept = await c.ok('posts.save', { channels: ['x'], text: other, action: 'now' })
  expect((await waitForPost(c, kept.id, 'published')).overrides).toEqual({})
})

test('on LinkedIn it shows as a quote, or as a link when LinkedIn refuses that', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await connectLinkedIn(c)
  const now = async (text: string) => {
    const { id } = await c.ok('posts.save', { channels: ['linkedin'], text, action: 'now' })
    return waitForPost(c, id, 'published')
  }
  const first = await now('We are hiring')
  const { remoteId, remoteUrl } = first.targets[0]
  const sent = () => up.find((r) => r.path === '/rest/posts' && r.method === 'POST')
  up.clear()
  await now(`Still looking ${s.base}?post=${first.id}`)
  expect(sent().map((r) => r.body.reshareContext)).toEqual([{ parent: remoteId }])
  expect(sent()[0].body.commentary).toContain(remoteUrl.slice(0, 40))
  // As a phone types it.
  up.clear()
  await now(`Again ${remoteUrl.replace('https', 'Https')}`)
  expect(sent().map((r) => r.body.reshareContext)).toEqual([{ parent: remoteId }])
  up.clear()
  up.fail['api.linkedin.com/rest/posts'] = { status: 403, body: { message: 'No' }, times: 1 }
  await now(`Last days ${s.base}?post=${first.id}`)
  expect(sent().map((r) => r.body.reshareContext)).toEqual([{ parent: remoteId }, undefined])
  // One that is there already is not sent again as a link.
  up.clear()
  const message = 'Content is a duplicate of urn:li:share:7200000000000000000'
  up.fail['api.linkedin.com/rest/posts'] = { status: 422, body: { message }, times: 1 }
  const text = `Last days ${s.base}?post=${first.id}`
  const again = await c.ok('posts.save', { channels: ['linkedin'], text, action: 'now' })
  const { targets } = await waitForPost(c, again.id, 'failed')
  expect(targets[0].error).toStartWith('LinkedIn already has a post with these words')
  expect(sent()).toHaveLength(1)
})

test('on Threads it shows as a quote beside photos too, or as a link when Threads refuses that', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await connectThreads(c)
  // Threads downloads photos from an address it can reach.
  await c.ok('settings.savePublicUrl', { url: 'https://wingpost.example.com/' })
  const files = await Promise.all(
    ['a.jpg', 'b.jpg'].map((name, i) => upload(c, photo(40 + i, 30), name, 'Shoes')),
  )
  const now = async (text: string, photos: number) => {
    up.clear()
    const media = files.slice(0, photos).map((m) => ({ id: m.id }))
    const { id } = await c.ok('posts.save', { channels: ['threads'], text, media, action: 'now' })
    const out = await waitForPost(c, id, 'published')
    const made = up.find((r) => r.path === '/v1.0/77/threads' && r.method === 'POST')
    return { ...out.targets[0], id, quoted: made.map((r) => r.body.quote_post_id) }
  }
  const first = await now('Our new shoes are out', 0)
  const link = `https://wingpost.example.com/?post=${first.id}`
  expect((await now(`See ${link}`, 1)).quoted).toEqual([first.remoteId])
  // The photos of a carousel quote nothing themselves.
  expect((await now(`Both ${link}`, 2)).quoted).toEqual([undefined, undefined, first.remoteId])
  expect((await now('So true! https://www.threads.com/@ana.b/post/C8x-1', 1)).quoted).toEqual([
    undefined,
  ])
  const db = serverDb(s)
  db.run(`UPDATE post_targets SET remote_id = 'noquotes' WHERE post_id = ?`, [first.id])
  db.close()
  expect((await now(`Again ${link}`, 1)).quoted).toEqual(['noquotes', undefined])
  await c.ok('settings.savePublicUrl', { url: s.base })
})

test('on Bluesky it shows as a quote at once, also when Bluesky does not list the first post yet', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  const now = async (text: string) => {
    const { id } = await c.ok('posts.save', { channels: ['bluesky'], text, action: 'now' })
    return waitForPost(c, id, 'published')
  }
  const first = await now('Doors open at nine')
  up.clear()
  up.fail['app.bsky.feed.getPosts'] = { status: 200, body: { posts: [] }, times: 9 }
  await now(`See you there ${s.base}?post=${first.id}`)
  delete up.fail['app.bsky.feed.getPosts']
  const [made] = up.find((r) => r.path.endsWith('createRecord'))
  expect(made.body.record.embed).toMatchObject({
    $type: 'app.bsky.embed.record',
    record: { uri: first.targets[0].remoteId },
  })
})

test('after it went out or failed, a quote still follows a change of its words on every channel', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  const save = (post: object) => c.ok('posts.save', { channels: ['x'], action: 'now', ...post })
  const { id } = await save({ text: 'Our new hats' })
  const first = await waitForPost(c, id, 'published')
  const link = `${s.base}?post=${id}`
  const sent = () => up.find((r) => r.path === '/2/tweets' && r.method === 'POST').at(-1)?.body.text
  const real = first.targets[0].remoteUrl

  // Refused, then written anew.
  up.fail['api.x.com/2/tweets'] = { status: 403, body: { detail: 'No' }, times: 1 }
  const bad = await waitForPost(c, (await save({ text: `Bad ${link}` })).id, 'failed')
  expect(bad.overrides).toEqual({})
  // A composer opened while it was sent still holds the words with the real link.
  const held = { overrides: { x: `Bad ${real}` }, media: [], action: 'now' }
  await save({ ...bad, ...held, text: `Better ${link}` })
  await waitForPost(c, bad.id, 'published')
  expect(sent()).toBe(`Better ${real}`)

  // The next one of a post that repeats; words written for one channel stay its own.
  const weekly = await save({
    channels: ['x', 'bluesky', 'facebook'],
    text: `Every week ${link}`,
    overrides: { bluesky: 'Only here' },
    repeat: 'week',
  })
  await waitForPost(c, weekly.id, 'published')
  const next = (await c.ok('posts.list', { status: ['scheduled'] })).find((p: any) => p.repeat)
  expect(next.overrides).toEqual({ bluesky: 'Only here' })

  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'write', 'Desk')
  await page.goto(`${s.base}?post=${weekly.id}`)
  await page.getByRole('button', { name: 'Duplicate' }).click()
  await see(page.getByRole('heading', { name: 'New post' }))
  await page.getByRole('button', { name: 'Save draft' }).click()
  const copy = await until(async () => (await c.ok('posts.list', { status: ['draft'] }))[0])
  expect(copy.overrides).toEqual({ bluesky: 'Only here' })
  expect(copy.text).toBe(`Every week ${link}`)
  await page.context().close()
  expect(errors).toEqual([])
})
