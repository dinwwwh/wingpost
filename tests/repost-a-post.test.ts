// A post reposted by itself some hours after it is out.
import { describe, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectLinkedIn,
  connectMastodon,
  connectThreads,
  connectZernio,
  mcpClient,
  serverDb,
  signIn,
  until,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
const ready = async () => {
  if (c) return c
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectThreads(c)
  await connectMastodon(c)
  await connectZernio(c, 'zernio-x')
  await c.ok('settings.finishSetup')
  return c
}
const send = async (post: object) => {
  const c = await ready()
  const { id } = await c.ok('posts.save', { action: 'now', ...post })
  return waitForPost(c, id, 'published')
}
/** Hours from now until each repost of a post that still waits. */
const waiting = (id: string) => {
  const db = serverDb(s)
  const rows = db
    .query<{ run_at: number }, [string]>(
      "SELECT run_at FROM jobs WHERE kind = 'post.repost' AND status = 'pending' AND json_extract(payload, '$.postId') = ?",
    )
    .all(id)
  db.close()
  return rows.map((r) => Math.round((r.run_at - Date.now()) / 3600_000))
}
/** Whether every repost of a post was made, or left out. */
const over = async (id: string) => {
  const db = serverDb(s)
  try {
    return !db
      .query(
        "SELECT 1 FROM jobs WHERE kind = 'post.repost' AND status IN ('pending', 'running') AND json_extract(payload, '$.postId') = ?",
      )
      .get(id)
  } finally {
    db.close()
  }
}
/** The hours have passed. */
const later = (id: string) => {
  const db = serverDb(s)
  db.run(
    "UPDATE jobs SET run_at = ? WHERE kind = 'post.repost' AND status = 'pending' AND json_extract(payload, '$.postId') = ?",
    [Date.now(), id],
  )
  db.close()
}
const log = async (words: string) =>
  (await c.ok<any[]>('audit.list', {}))
    .map((a: any) => a.summary)
    .filter((t: string) => t.includes(words))

describe('reposting a post later', () => {
  test('on LinkedIn a repost is a post of its own: made once, and deleted with the post', async () => {
    const c = await ready()
    await connectLinkedIn(c)
    const asked = (method: string) =>
      up.seen.filter((r) => r.path.startsWith('/rest/posts') && r.method === method)
    const other = await send({ channels: ['linkedin'], text: 'Another one' })
    const p = await send({ channels: ['linkedin'], text: 'Read me again', repost: 24 })
    const { remoteId } = p.targets[0]
    // Busy for once: it goes out a little later, by itself.
    up.fail['/rest/posts'] = { status: 503, body: {}, times: 1, method: 'POST' }
    later(p.id)
    await until(async () => (await log('Reposted “Read me again” on LinkedIn')).length === 1)
    expect(asked('POST')).toHaveLength(4)
    expect(asked('POST').at(-1)!.body).toMatchObject({
      commentary: ' ',
      visibility: 'PUBLIC',
      reshareContext: { parent: remoteId },
    })
    // One without a repost goes alone.
    await c.ok('posts.remove', { id: other.id })
    await until(async () => !serverDb(s).query('SELECT 1 FROM posts WHERE id = ?').get(other.id))
    expect(asked('DELETE').map((r) => r.path)).toEqual([
      expect.stringContaining(encodeURIComponent(other.targets[0].remoteId)),
    ])
    await c.ok('posts.remove', { id: p.id })
    await until(async () => asked('DELETE').length === 3)
    expect(asked('DELETE').at(-1)!.path).toEndWith(encodeURIComponent(remoteId))

    // No answer: never asked for again, as it may be out twice then.
    const unsure = await send({ channels: ['linkedin'], text: 'Maybe twice', repost: 24 })
    const before = asked('POST').length
    up.fail['/rest/posts'] = { status: 502, body: {}, times: 1, done: true, method: 'POST' }
    later(unsure.id)
    await until(async () => (await log('Could not repost “Maybe twice”')).length === 1)
    expect(await log('“Maybe twice”. LinkedIn did not answer, so it may be reposted')).toHaveLength(
      1,
    )
    expect(waiting(unsure.id)).toEqual([])
    expect(asked('POST')).toHaveLength(before + 1)
    await c.ok('posts.remove', { id: unsure.id })
    await until(
      async () => (await c.ok('posts.get', { id: unsure.id })).targets[0].takedown === 'manual',
    )
    expect((await c.ok('posts.get', { id: unsure.id })).targets[0].error).toContain(
      'cannot tell whether its repost is out',
    )
    await c.ok('posts.remove', { id: unsure.id, byHand: true })
  })

  test('a day after it is out it is reposted, once, wherever there are reposts', async () => {
    await ready()
    const channels = ['x', 'threads', 'bluesky', 'mastodon', 'zernio-x', 'facebook']
    const p = await send({ channels, text: 'Worth seeing twice', thread: ['More'], repost: 24 })
    expect(waiting(p.id)).toEqual([24, 24, 24, 24, 24])
    expect(up.state.reposts.size).toBe(0)
    // Its answer is lost: asked again, it is still one repost.
    for (const call of ['/retweets', '/reblog'])
      up.fail[call] = { status: 502, body: {}, times: 1, done: true }
    later(p.id)
    await until(async () => (await log('Reposted “Worth seeing twice”')).length === 5)
    const ids = p.targets
      .filter((t: any) => t.channelId !== 'facebook')
      .map((t: any) => `${t.channelId} ${t.remoteId}`)
    expect([...up.state.reposts].toSorted()).toEqual(ids.toSorted())
    expect(waiting(p.id)).toEqual([])
  })

  test('one that cannot be reposted says why, and one deleted meanwhile is left alone', async () => {
    const c = await ready()
    up.state.reposts.clear()
    const p = await send({ channels: ['mastodon', 'x'], text: 'Not twice', repost: 8 })
    up.fail['/reblog'] = { status: 422, body: { error: 'Validation failed' }, times: 1 }
    up.fail['/retweets'] = { status: 404, body: {}, times: 1 }
    later(p.id)
    await until(async () => (await log('Could not repost “Not twice”. Mastodon')).length === 1)
    await until(() => over(p.id))
    // Deleted on X itself: nothing to say.
    expect(await log('repost “Not twice”')).toEqual([expect.stringContaining('Validation failed')])
    const gone = await send({ channels: ['threads'], text: 'Soon gone', repost: 168 })
    expect(waiting(gone.id)).toEqual([168])
    await c.ok('posts.remove', { id: gone.id })
    later(gone.id)
    await until(() => over(gone.id))
    expect(await log('repost “Soon gone”')).toEqual([])
    expect(up.state.reposts.size).toBe(0)
  })

  test('it waits as long as the platform says, and says when the account needs a new sign-in', async () => {
    const c = await ready()
    up.state.reposts.clear()
    const p = await send({ channels: ['mastodon', 'x'], text: 'Busy hour', repost: 8 })
    // Turned off meanwhile: nothing goes out there.
    await c.ok('channels.setEnabled', { id: 'x', enabled: false })
    const reset = new Date(Date.now() + 5 * 3600_000).toISOString()
    up.fail['/reblog'] = {
      status: 429,
      body: { error: 'Too many requests' },
      headers: { 'x-ratelimit-reset': reset },
      times: 1,
    }
    later(p.id)
    await until(async () => waiting(p.id)[0] === 5)
    up.fail['/reblog'] = { status: 401, body: { error: 'The access token was revoked' }, times: 1 }
    later(p.id)
    await until(async () => (await log('Could not repost “Busy hour”. Mastodon')).length === 1)
    const { channels } = await c.ok('state')
    expect(channels.find((x: any) => x.id === 'mastodon').status).toBe('expired')
    expect(up.state.reposts.size).toBe(0)
    await c.ok('channels.setEnabled', { id: 'x', enabled: true })
    await c.ok('channels.test', { id: 'mastodon' })
  })

  test('while the queue is paused, a repost waits', async () => {
    const c = await ready()
    up.state.reposts.clear()
    const p = await send({ channels: ['bluesky'], text: 'Quiet week', repost: 72 })
    await c.ok('settings.setQueuePaused', { paused: true })
    later(p.id)
    await Bun.sleep(1500)
    expect(up.state.reposts.size).toBe(0)
    await c.ok('settings.setQueuePaused', { paused: false })
    await until(async () => up.state.reposts.size === 1)
  })

  test('one more than a day late, as the server was off, is left out', async () => {
    await ready()
    up.state.reposts.clear()
    const old = await send({ channels: ['bluesky'], text: 'Old news', repost: 8 })
    const recent = await send({ channels: ['bluesky'], text: 'Still news', repost: 8 })
    const db = serverDb(s)
    for (const [id, hours] of [
      [old.id, 8 + 25],
      [recent.id, 8 + 23],
    ])
      db.run('UPDATE post_targets SET published_at = ? WHERE post_id = ?', [
        Date.now() - Number(hours) * 3600_000,
        id,
      ])
    db.close()
    later(old.id)
    later(recent.id)
    await until(async () => (await log('Did not repost “Old news” on Bluesky')).length === 1)
    await until(async () => (await log('Reposted “Still news” on Bluesky')).length === 1)
    expect(up.state.reposts.size).toBe(1)
  })

  test('a post whose answer was lost, or that you left partly out, is reposted too', async () => {
    const c = await ready()
    const create = 'com.atproto.repo.createRecord'
    up.fail[create] = { status: 502, body: {}, times: 1, done: true }
    const lost = await send({ channels: ['bluesky'], text: 'No answer', repost: 24 })
    expect(waiting(lost.id)).toEqual([24])
    up.fail[create] = { status: 400, body: { message: 'No' }, times: 1, after: 1 }
    const thread = { text: 'First', thread: ['Second'], repost: 24 }
    const { id } = await c.ok('posts.save', { channels: ['bluesky'], ...thread, action: 'now' })
    await waitForPost(c, id, 'failed')
    expect(waiting(id)).toEqual([])
    await c.ok('posts.markPublished', { id })
    expect(waiting(id)).toEqual([24])
  })

  test('an AI agent sets it, and an edit that does not say leaves it so', async () => {
    const c = await ready()
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const draft = await tool('create_draft', {
      channels: ['x'],
      text: 'A try',
      repost_after_hours: 8,
    })
    expect(draft.repost_after_hours).toBe(8)
    const edited = await tool('update_post', { id: draft.id, text: 'Another try' })
    expect(edited.repost_after_hours).toBe(8)
    const off = await tool('update_post', { id: draft.id, repost_after_hours: null })
    expect(off.repost_after_hours).toBeUndefined()
  })

  test('the composer offers it, and keeps it', async () => {
    await ready()
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Notebook')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('Twice is nice')
    await dialog.getByRole('button', { name: 'More options' }).click()
    await dialog.getByRole('button', { name: 'Repost', exact: true }).click()
    const pick = dialog.getByRole('combobox', { name: 'Repost it' })
    expect(await pick.inputValue()).toBe('24')
    await pick.selectOption('3 days after it is out')
    await see(dialog.getByText('by itself, so people who missed it see it.'))
    await shot(page, '06p-repost')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    await see(page.locator('.toast'), 'Draft saved')
    await page.goto(s.base + 'queue?filter=draft')
    await page.locator('.qrow', { hasText: 'Twice is nice' }).click()
    await see(pick)
    expect(await pick.inputValue()).toBe('72')
    // Once it is out, it says when it is reposted, and that can be called off.
    await dialog.getByRole('button', { name: 'Publish now' }).click()
    await gone(dialog)
    const [{ id }] = await c
      .ok<any[]>('posts.list', { status: ['draft', 'scheduled', 'publishing', 'published'] })
      .then((all) => all.filter((p) => p.text === 'Twice is nice'))
    await waitForPost(c, id, 'published')
    await page.goto(s.base + 'queue?filter=published')
    await page.locator('.qrow', { hasText: 'Twice is nice' }).click()
    await see(dialog.getByText(/^It will be reposted .* on X/))
    // Said once. Every channel has the same words, and the post has links of its own by now.
    expect(await pick.count()).toBe(0)
    expect(await dialog.locator('.ctab').count()).toBe(0)
    expect(await dialog.getByRole('button', { name: 'Share this preview' }).count()).toBe(0)
    await shot(page, '06q-repost-to-come')
    await dialog.getByRole('button', { name: 'Do not repost' }).click()
    await see(page.locator('.toast', { hasText: 'Repost called off' }))
    later(id)
    await until(() => over(id))
    expect(await log('Took the repost off “Twice is nice”')).toHaveLength(1)
    expect(await log('Reposted “Twice is nice”')).toEqual([])
    await page.close()
    expect(errors).toEqual([])
  })
})
