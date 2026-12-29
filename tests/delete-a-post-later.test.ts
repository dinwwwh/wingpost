// A post that is deleted by itself some time after it is out.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagram,
  connectMastodon,
  mcpClient,
  serverDb,
  signIn,
  until,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectMastodon(c)
  await connectInstagram(c)
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  await c.ok('settings.finishSetup')
})
const send = async (post: object, state = 'published') => {
  const { id } = await c.ok('posts.save', { action: 'now', ...post })
  return waitForPost(c, id, state)
}
/** So many days have passed since a post went out. */
const later = (id: string, days: number) => {
  using db = serverDb(s)
  db.run('UPDATE post_targets SET published_at = published_at - ? WHERE post_id = ?', [
    days * 24 * 3600_000,
    id,
  ])
  look(db)
}
/** The app looks for posts to delete every five minutes: now, too. */
const look = (db: ReturnType<typeof serverDb>) =>
  db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'posts.remove'")
/** It has looked since. */
const looked = () =>
  until(async () => {
    using db = serverDb(s)
    return db.query("SELECT 1 FROM jobs WHERE kind = 'posts.remove' AND run_at > 0").get()
  })
const listed = async (id: string) =>
  (await c.ok<any[]>('posts.list', {})).some((p: any) => p.id === id)
const log = async (words: string) =>
  (await c.ok<any[]>('audit.list', {}))
    .map((a: any) => a.summary)
    .filter((t: string) => t.includes(words))

describe('a post deleted later', () => {
  test('a week after it is out it comes down on every channel, and here', async () => {
    const channels = ['x', 'bluesky', 'mastodon']
    const p = await send({ channels, text: 'Half price this week', removeAfter: 168 })
    const stays = await send({ channels: ['x'], text: 'Open all year' })
    later(stays.id, 7)
    later(p.id, 6)
    await looked()
    expect(await listed(p.id)).toBe(true)
    later(p.id, 1)
    await until(async () => !(await listed(p.id)))
    expect(await listed(stays.id)).toBe(true)
    const id = (ch: string) => p.targets.find((t: any) => t.channelId === ch).remoteId
    expect(up.find((x) => x.method === 'DELETE' && x.path === `/2/tweets/${id('x')}`)).toHaveLength(
      1,
    )
    expect(up.find((x) => x.path.endsWith('deleteRecord'))).toHaveLength(1)
    expect(
      up.find((x) => x.method === 'DELETE' && x.path === `/api/v1/statuses/${id('mastodon')}`),
    ).toHaveLength(1)
    expect(await log('Half price this week')).toContain(
      'Took down and deleted the post “Half price this week” on X, Bluesky, and Mastodon',
    )
  })

  test('kept after all, it stays', async () => {
    const p = await send({ channels: ['x'], text: 'Back by demand', removeAfter: 24 })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Shop')
    await page.goto(`${s.base}?post=${p.id}`)
    const dialog = page.getByRole('dialog')
    await see(dialog, 'It will be deleted tomorrow')
    // Said there, so not again among what it went out with, where nothing can be switched now.
    expect(await dialog.getByText('Delete it later').count()).toBe(0)
    expect(await dialog.getByRole('switch').count()).toBe(0)
    await shot(page, 'delete-later-out')
    await dialog.getByRole('button', { name: 'Keep it' }).click()
    await see(page.locator('.toast'), 'The post stays')
    later(p.id, 1)
    await looked()
    expect((await c.ok('posts.get', { id: p.id })).status).toBe('published')
    expect(await log('Back by demand')).toContain('Kept “Back by demand”: it is not deleted later')
    await page.close()
  })

  test('where it cannot be deleted by an app, you are told', async () => {
    const image = await uploadPng(c)
    const p = await send({
      channels: ['x', 'instagram'],
      text: 'Tickets',
      media: [{ id: image.id }],
      removeAfter: 24,
    })
    later(p.id, 1)
    await until(async () => (await log('Could not take down the post “Tickets”')).length === 1)
    const { status, targets } = await c.ok('posts.get', { id: p.id })
    expect(status).toBe('deleting')
    expect(targets.map((t: any) => [t.channelId, t.takedown]).toSorted()).toEqual([
      ['instagram', 'manual'],
      ['x', 'done'],
    ])
  })

  test('one that repeats goes on, and each time it is out is deleted', async () => {
    const p = await send({
      channels: ['x'],
      text: 'Menu of the day',
      repeat: 'day',
      removeAfter: 24,
    })
    const next = () =>
      c.ok('posts.list', {}).then((l: any) => l.filter((x: any) => x.text === 'Menu of the day'))
    later(p.id, 1)
    await until(async () => (await next()).length === 1)
    expect(await next()).toMatchObject([{ status: 'scheduled', repeat: 'day', removeAfter: 24 }])

    // Failed on one channel, it is deleted all the same, and still repeats.
    const create = 'com.atproto.repo.createRecord'
    const no = { method: 'POST', status: 400, body: { error: 'InvalidRequest', message: 'No' } }
    up.fail[create] = { ...no, times: 1 }
    const half = await send(
      { channels: ['x', 'bluesky'], text: 'Soup', repeat: 'week', removeAfter: 24 },
      'failed',
    )
    // Given two more days, and tried again in a week: it waits for that.
    const change = {
      id: half.id,
      channels: ['x', 'bluesky'],
      text: 'Soup',
      removeAfter: 72,
      action: 'schedule',
    }
    const week = Date.now() + 7 * 24 * 3600_000
    await c.ok('posts.save', { ...change, scheduledAt: new Date(week) })
    later(half.id, 1)
    await looked()
    later(half.id, 2)
    await looked()
    expect(await listed(half.id)).toBe(true)
    // Failed there again.
    up.fail[create] = { ...no, times: 1 }
    await c.ok('posts.save', { ...change, action: 'now' })
    await waitForPost(c, half.id, 'failed')
    later(half.id, 0)
    await until(async () => !(await listed(half.id)))
    const posts = await c.ok('posts.list', {})
    expect(posts.filter((x: any) => x.text === 'Soup')).toMatchObject([
      { status: 'scheduled', repeat: 'week', channels: ['x', 'bluesky'] },
    ])
  })

  test('one that went out only in part is deleted too, unless you keep it', async () => {
    // Its first post is out on Mastodon, the second is refused.
    up.fail['/api/v1/statuses'] = { method: 'POST', status: 422, body: { error: 'No' }, after: 1 }
    const part = { channels: ['mastodon'], thread: ['More'], removeAfter: 24 }
    const gone = await send({ ...part, text: 'Sold out' }, 'failed')
    up.fail['/api/v1/statuses'] = { method: 'POST', status: 422, body: { error: 'No' }, after: 1 }
    const kept = await send({ ...part, text: 'Still here' }, 'failed')
    delete up.fail['/api/v1/statuses']
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Desk')
    await page.goto(`${s.base}?post=${kept.id}`)
    const dialog = page.getByRole('dialog')
    await see(dialog, 'It will be deleted tomorrow')
    await dialog.getByRole('button', { name: 'Keep it' }).click()
    await see(page.locator('.toast'), 'The post stays')
    await page.close()
    later(gone.id, 1)
    later(kept.id, 1)
    await until(async () => !(await listed(gone.id)))
    expect(await listed(kept.id)).toBe(true)
    // Too late to keep one that is being deleted.
    const image = await uploadPng(c)
    const going = await send({
      channels: ['instagram'],
      text: 'Gone',
      media: [{ id: image.id }],
      removeAfter: 24,
    })
    later(going.id, 1)
    await until(async () => (await c.ok('posts.get', { id: going.id })).status === 'deleting')
    expect(await c.err('posts.cancelRemove', { id: going.id })).toBe(
      '409 It is being deleted already.',
    )
  })

  test('is chosen while writing, on a phone too, and by an AI app', async () => {
    const page = track(await browser.newPage({ viewport: { width: 390, height: 844 } }))
    await login(page, 'write', 'Phone')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('Two for one')
    await dialog.getByRole('button', { name: 'More options' }).click()
    await dialog.getByRole('button', { name: 'Delete it later', exact: true }).click()
    await dialog.getByRole('combobox', { name: 'Delete it later' }).selectOption('72')
    await shot(page, 'delete-later')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    const saved = async () =>
      (await c.ok<any[]>('posts.list', {})).find((x: any) => x.text === 'Two for one')
    await until(async () => (await saved())?.removeAfter === 72)
    await page.close()

    const { token } = await c.ok('tokens.create', { name: 'Agent', scope: 'write' })
    const call = mcpClient(s.base, token)
    const r = await call('tools/call', {
      name: 'create_draft',
      arguments: { channels: ['x'], text: 'Last seats', delete_after_hours: 72 },
    })
    expect(JSON.parse(r.body.result.content[0].text)).toMatchObject({ delete_after_hours: 72 })
    expect(errors).toEqual([])
  })

  test('one channel does not let go: it shows where the post still is, until Try again works', async () => {
    const p = await send({ channels: ['x', 'bluesky', 'mastodon'], text: 'Hard to remove' })
    up.fail['/api/v1/statuses/'] = {
      method: 'DELETE',
      status: 403,
      body: { error: 'This action is not allowed' },
    }
    await c.ok('posts.remove', { id: p.id })
    await until(async () =>
      (await c.ok('posts.get', { id: p.id })).targets.every((t: any) => t.takedown !== 'pending'),
    )
    // An account removed since is named by the site the post was on.
    await c.ok('channels.remove', { id: 'x' })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Desk')
    await page.goto(`${s.base}?post=${p.id}`)
    const dialog = page.getByRole('dialog')
    await see(dialog, 'This post is still up on some channels')
    await see(dialog, 'x.com: Taken down')
    await see(dialog, 'This action is not allowed')
    // It went out the same everywhere: no version of each channel to look through.
    expect(await dialog.locator('.ctab').count()).toBe(0)
    await shot(page, 'still-up')
    await dialog.getByRole('button', { name: 'Try again' }).click()
    await until(async () => !(await listed(p.id)))
    await page.close()
  })
})
