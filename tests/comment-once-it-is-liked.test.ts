// A comment that goes under a post by itself once enough people like it.
import { beforeAll, beforeEach, describe, expect, test } from 'bun:test'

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
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectMastodon(c)
  await connectTelegram(c)
  await c.ok('settings.finishSetup')
})
beforeEach(() => {
  up.state.bskyLikes = 0
})
const send = async (post: object) => {
  const { id } = await c.ok('posts.save', { action: 'now', ...post })
  return waitForPost(c, id, 'published')
}
const waits = "kind = 'post.liked' AND status = 'pending' AND json_extract(payload, '$.postId') = ?"
/** Minutes until each channel of a post is looked at for likes. */
const looks = (id: string) => {
  const db = serverDb(s)
  const rows = db
    .query<{ run_at: number }, [string]>(`SELECT run_at FROM jobs WHERE ${waits}`)
    .all(id)
  db.close()
  return rows.map((r) => Math.round((r.run_at - Date.now()) / 60_000))
}
/** The next look is now, and `hours` have passed since the post went out. */
const look = (id: string, hours = 1) => {
  const db = serverDb(s)
  db.run('UPDATE metrics SET fetched_at = fetched_at - 3600000 WHERE post_id = ?', [id])
  db.run('UPDATE post_targets SET published_at = ? WHERE post_id = ?', [
    Date.now() - hours * 3600_000,
    id,
  ])
  db.run(`UPDATE jobs SET run_at = ? WHERE ${waits}`, [Date.now(), id])
  db.close()
}
/** A comment under a post of ours on Bluesky. */
const under = (words: string) =>
  up.find((x) => x.path.endsWith('createRecord') && x.body?.record?.text?.includes(words))
const log = async (words: string) =>
  (await c.ok<any[]>('audit.list', {}))
    .map((a: any) => a.summary)
    .filter((t: string) => t.includes(words))

describe('a comment once a post is liked', () => {
  test('goes under it on each channel when it has enough likes there, and once', async () => {
    const p = await send({
      channels: ['bluesky', 'mastodon', 'telegram'],
      text: 'Our new bread',
      thread: ['Baked at night'],
      likedComment: { text: 'Order it: https://cafe.com/order', likes: 6 },
    })
    // Telegram tells no likes.
    expect(looks(p.id)).toEqual([30, 30])
    // Its words can still change there.
    await c.ok('posts.reword', { id: p.id, channels: ['telegram'], text: 'Our newest bread' })
    look(p.id)
    // Mastodon counts 5, Bluesky none.
    await until(async () => looks(p.id).filter((m) => m > 25).length === 2)
    expect(under('Order it')).toEqual([])
    expect((await c.ok('posts.get', { id: p.id })).firstComment).toBeNull()

    up.state.bskyLikes = 6
    look(p.id)
    await until(
      async () => (await log('Added a comment under “Our new bread” on Bluesky')).length === 1,
    )
    await until(async () => looks(p.id)[0] > 25)
    expect(looks(p.id)).toHaveLength(1)
    const now = await c.ok('posts.get', { id: p.id })
    expect(now.firstComment).toBe('Order it: https://cafe.com/order')
    expect(under('Order it')).toHaveLength(1)
    // Under the last post of its thread.
    const { parts } = now.targets.find((t: any) => t.channelId === 'bluesky')
    expect(parts).toBe(3)
    // After a day it looks less often, and after three days no more.
    look(p.id, 30)
    await until(async () => looks(p.id)[0] > 170)
    look(p.id, 73)
    await until(async () => looks(p.id).length === 0)
    expect(
      up.find((x) => x.path === '/api/v1/statuses' && /Order it/.test(x.body?.status)),
    ).toEqual([])
  })

  test('is not added once you took it off, wrote another one or deleted the post', async () => {
    const likedComment = { text: 'The offer', likes: 5 }
    const off = await send({ channels: ['bluesky'], text: 'Called off', likedComment })
    const own = await send({ channels: ['bluesky'], text: 'My own words', likedComment })
    const gone = await send({ channels: ['bluesky'], text: 'Soon gone', likedComment })
    expect((await c.ok('posts.cancelLikedComment', { id: off.id })).likedComment).toBeNull()
    expect((await c.ok('posts.get', { id: own.id })).likedComment).toMatchObject(likedComment)
    expect(await log('Called off the comment that “Called off” was to get')).toHaveLength(1)
    await c.ok('posts.comment', { id: own.id, channels: ['bluesky'], text: 'Something else' })
    await c.ok('posts.remove', { id: gone.id })
    up.state.bskyLikes = 50
    for (const { id } of [off, own, gone]) look(id)
    await until(async () => [off, own, gone].every((p) => !looks(p.id).length))
    expect(under('The offer')).toEqual([])
  })

  test('is tried again when the platform is busy, and says so when it is refused', async () => {
    const likedComment = { text: 'Read more', likes: 5 }
    const p = await send({ channels: ['bluesky'], text: 'A long read', likedComment })
    const plain = await send({ channels: ['bluesky'], text: 'A short read' })
    up.state.bskyLikes = 9
    const make = 'com.atproto.repo.createRecord'
    up.fail[make] = { status: 429, body: { message: 'Slow down' }, times: 1 }
    look(p.id)
    await until(async () => up.fail[make]?.times === 0 && looks(p.id)[0] > 25)
    expect(await log('Could not add the comment')).toEqual([])
    up.fail[make] = { status: 400, body: { message: 'Not allowed' }, times: 1 }
    look(p.id)
    await until(async () => (await log('Could not add the comment to “A long read”')).length === 1)
    expect(looks(p.id)).toEqual([])
    expect((await c.ok('posts.get', { id: p.id })).likedComment.failed).toEqual(['bluesky'])
    expect((await c.ok('posts.get', { id: plain.id })).likedComment).toBeNull()
    expect(under('Read more').length).toBe(2)
  })

  test('says what cannot be before the post goes out', async () => {
    const save = (post: object) =>
      c.err('posts.save', { channels: ['bluesky'], text: 'Hello', action: 'now', ...post })
    const likedComment = { text: 'Later', likes: 5 }
    expect(await save({ likedComment, firstComment: 'Now' })).toContain('takes one comment')
    expect(await save({ likedComment, channels: ['telegram'] })).toContain(
      'No comment can follow once a post is liked on Telegram',
    )
    expect(await save({ likedComment: { text: 'a'.repeat(301), likes: 5 } })).toContain(
      'The comment is 1 character too long',
    )
    expect(await save({ likedComment: { text: 'Later', likes: 0 } })).toContain('at least 1 like')
  })

  test('someone you show the post to reads the comment too', async () => {
    const likedComment = { text: 'Half price today', likes: 100 }
    const { id } = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Ask first',
      likedComment,
      action: 'draft',
    })
    const { link } = await c.ok('posts.share', { id, on: true })
    const page = track(await browser.newPage())
    await page.goto(link)
    await see(page.getByText('Once it has 100 likes, this comment follows: “Half price today”'))
    await page.close()
  })

  test('an AI agent sets it, and an edit that does not say leaves it so', async () => {
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const comment_when_liked = { text: 'The link', likes: 40 }
    const at = async (id: string) =>
      (await tool('list_channels', {})).find((x: any) => x.id === id).options
    expect(await at('x')).toContain('comment_when_liked')
    expect(await at('telegram')).not.toContain('comment_when_liked')
    const draft = await tool('create_draft', {
      channels: ['x'],
      text: 'A try',
      comment_when_liked,
    })
    expect(draft.comment_when_liked).toEqual(comment_when_liked)
    const edited = await tool('update_post', { id: draft.id, text: 'Another try' })
    expect(edited.comment_when_liked).toEqual(comment_when_liked)
    const off = await tool('update_post', { id: draft.id, comment_when_liked: null })
    expect(off.comment_when_liked).toBeUndefined()
  })

  test('the composer offers it, and the post says what it waits for', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Notebook')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('Guess what')
    await dialog.getByRole('button', { name: 'More options' }).click()
    await dialog.getByRole('button', { name: 'Comment once it is liked', exact: true }).click()
    // A post takes one comment.
    expect(await dialog.getByRole('button', { name: 'First comment', exact: true }).count()).toBe(0)
    await dialog.getByRole('textbox', { name: 'Comment once it is liked' }).fill('It is a book')
    await dialog.getByRole('spinbutton').fill('3')
    await see(dialog.getByText('each by its own likes, during its first 3 days.'))
    await see(dialog.getByText('Looking for likes on X costs up to $0.02'))
    await shot(page, '06r-liked-comment')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    await page.goto(s.base + 'queue?filter=draft')
    await page.locator('.qrow', { hasText: 'Guess what' }).click()
    await see(dialog.getByRole('spinbutton'))
    expect(await dialog.getByRole('spinbutton').inputValue()).toBe('3')
    await dialog.getByRole('button', { name: 'Publish now' }).click()
    await gone(dialog)
    const all = await c.ok<any[]>('posts.list', {
      status: ['scheduled', 'publishing', 'published'],
    })
    const { id } = all.find((p) => p.text === 'Guess what')
    await waitForPost(c, id, 'published')
    await page.goto(`${s.base}?post=${id}`)
    await see(dialog.getByText(/^At 3 likes it gets this comment on .*“It is a book”/))
    await shot(page, '06s-liked-comment-waits')
    await dialog.getByRole('button', { name: 'Do not add it' }).click()
    await see(page.locator('.toast', { hasText: 'Comment called off' }))
    expect((await c.ok('posts.get', { id })).likedComment).toBeNull()
    await page.close()
    expect(errors).toEqual([])
  })
})
