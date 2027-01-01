// An announcement pinned to the top of a channel or profile as soon as it is out.
import { expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectMastodon,
  connectTelegram,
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
  await connectMastodon(c)
  await connectTelegram(c)
  await c.ok('settings.finishSetup')
  return c
}
const send = async (post: object) => {
  const c = await ready()
  const { id } = await c.ok('posts.save', { action: 'now', ...post })
  return waitForPost(c, id, 'published')
}
const log = async (words: string) =>
  (await c.ok<any[]>('audit.list', {}))
    .map((a: any) => a.summary)
    .filter((t: string) => t.includes(words))

test('a post is pinned on Telegram, Bluesky and Mastodon as soon as it is out', async () => {
  await ready()
  up.state.bskyProfile = { cid: 'cid0', value: { displayName: 'Mai', description: 'Bread' } }
  const channels = ['x', 'telegram', 'bluesky', 'mastodon']
  const p = await send({ channels, text: 'We are open', pin: true })
  await until(async () => (await log('Pinned “We are open”')).length === 3)
  const idOn = (ch: string) => p.targets.find((t: any) => t.channelId === ch).remoteId
  expect(up.state.pins.toSorted()).toEqual([
    `mastodon ${idOn('mastodon')}`,
    `telegram ${idOn('telegram')}`,
  ])
  // Its name and words stay.
  expect(up.state.bskyProfile.value).toMatchObject({
    displayName: 'Mai',
    description: 'Bread',
    pinnedPost: { uri: idOn('bluesky') },
  })

  // Nor days later, from an old backup: something newer may be pinned there by now.
  up.state.pins = []
  const db = serverDb(s)
  db.run('UPDATE post_targets SET published_at = published_at - 172800000 WHERE post_id = ?', [
    p.id,
  ])
  db.run(
    `INSERT INTO jobs (kind, payload, run_at, max_attempts, created_at, updated_at) VALUES ('post.pin', ?, 0, 8, 0, 0)`,
    [JSON.stringify({ postId: p.id, channelId: 'telegram' })],
  )
  await until(
    async () => !db.query(`SELECT 1 FROM jobs WHERE kind = 'post.pin' AND status <> 'done'`).get(),
  )
  expect(up.state.pins).toEqual([])

  // Not one that was not to be.
  await send({ channels, text: 'Any other day' })
  await Bun.sleep(500)
  expect(up.state.pins).toEqual([])
})

test('a profile that changed meanwhile keeps the change', async () => {
  await ready()
  up.state.bskyProfile = undefined
  up.fail['repo.putRecord'] = {
    status: 400,
    body: { error: 'InvalidSwap', message: 'Record was at cid9' },
    times: 1,
  }
  const p = await send({ channels: ['bluesky'], text: 'Second try', pin: true })
  await until(async () => (await log('Pinned “Second try” on Bluesky')).length === 1)
  expect(up.state.bskyProfile).toMatchObject({
    value: { pinnedPost: { uri: p.targets[0].remoteId } },
  })
})

test('where it may not pin, the post is out all the same, and it says what to do', async () => {
  const c = await ready()
  up.state.pins = []
  up.state.tgCannotPin = true
  up.state.mastoScopes = ['write:statuses', 'write:media', 'read']
  const p = await send({ channels: ['telegram', 'mastodon'], text: 'Not up there', pin: true })
  await until(async () => (await log('Could not pin “Not up there”')).length === 2)
  expect((await log('Could not pin')).join(' ')).toContain('turn on Edit messages')
  expect((await log('Could not pin')).join(' ')).toContain('Reconnect the channel to allow it')
  // Mastodon has room for five.
  delete up.state.mastoScopes
  up.fail['/pin'] = {
    status: 422,
    body: { error: 'Validation failed: You have already pinned the maximum number of posts' },
    times: 1,
  }
  await send({ channels: ['mastodon'], text: 'The sixth', pin: true })
  await until(async () => (await log('Could not pin “The sixth”')).length === 1)
  expect((await log('Could not pin “The sixth”'))[0]).toContain('Unpin an older one there')
  expect(p.targets.map((t: any) => t.status)).toEqual(['published', 'published'])
  // Posting works as before.
  const { channels } = await c.ok('state')
  for (const id of ['telegram', 'mastodon'])
    expect(channels.find((x: any) => x.id === id).status).toBe('ok')
  up.state.tgCannotPin = false
  up.state.mastoScopes = undefined
})

test('the composer offers it where a channel can', async () => {
  const c = await ready()
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'write', 'Pins')
  const draft = async (channels: string[]) => {
    const { id } = await c.ok('posts.save', { action: 'draft', channels, text: 'We moved' })
    await page.goto(`${s.base}?post=${id}`)
    return id
  }
  const dialog = page.getByRole('dialog')
  const pinIt = dialog.getByRole('button', { name: 'Pin it' })
  await draft(['x'])
  await dialog.getByRole('button', { name: 'More options' }).click()
  await see(dialog.getByRole('button', { name: 'Repost' }))
  expect(await pinIt.count()).toBe(0)

  const id = await draft(['telegram', 'bluesky', 'x'])
  await dialog.getByRole('button', { name: 'More options' }).click()
  await pinIt.click()
  await see(dialog, 'On Bluesky and Telegram, at the top as soon as it is out.')
  await see(dialog, 'it takes the place of the one pinned now')
  await shot(page, 'pin-it')
  await dialog.getByRole('button', { name: 'Save draft' }).click()
  await gone(dialog)
  expect((await c.ok('posts.get', { id })).pin).toBe(true)
  await page.close()
  expect(errors).toEqual([])
})

test('an assistant can ask for it', async () => {
  const c = await ready()
  const { token } = await c.ok('tokens.create', { name: 'Agent', scope: 'draft' })
  const { body } = await mcpClient(s.base, token)('tools/call', {
    name: 'create_draft',
    arguments: { channels: ['telegram'], text: 'Up there', pin: true },
  })
  const { id } = JSON.parse(body.result.content[0].text)
  expect((await c.ok('posts.get', { id })).pin).toBe(true)
})
