// LINE: a post goes to everyone who has the person's LINE Official Account as a friend.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  PNG,
  sendStill,
  serverDb,
  signIn,
  until,
  uploadMp4,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

const line = () => up.state.line
const sent = () => [...line().sent.values()]
let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
})
const publish = async (text: string, more: object = {}, status = 'published') => {
  const { id } = await c.ok('posts.save', { channels: ['line'], text, action: 'now', ...more })
  return waitForPost(c, id, status)
}
/** The next try comes now. */
const hurry = () => {
  const db = serverDb(s)
  db.run('UPDATE post_targets SET retry_at = NULL')
  db.run("UPDATE jobs SET run_at = ? WHERE status = 'pending' AND kind LIKE 'post%'", [Date.now()])
  db.close()
}

describe('LINE', () => {
  test('connects with the channel ID and secret, and says when they are wrong', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/channels`)
    await page.getByRole('button', { name: 'LINE', exact: true }).click()
    const about = page.locator('.chan-detail')
    const test = page.getByRole('button', { name: /^(Save and test|Test connection)$/ })
    await page.getByLabel('Channel ID').fill('2001')
    await page.getByLabel('Channel secret').fill('not-this')
    await test.click()
    await see(about, 'LINE does not know this channel ID and secret.')
    await page.getByLabel('Channel secret').fill('line-secret')
    await test.click()
    await see(about, 'Connected as Rye Bakery')
    await shot(page, 'line-setup')
    expect(JSON.stringify(await c.ok('channels.list'))).not.toContain('line-secret')
    await page.close()
  })

  test('all friends get the text with its photos and video in one message', async () => {
    await publish('Fresh bread at 8\n\nhttps://rye.example', { silent: true })
    expect(sent()).toMatchObject([
      {
        messages: [{ type: 'text', text: 'Fresh bread at 8\n\nhttps://rye.example' }],
        notificationDisabled: true,
      },
    ])
    const media = [await uploadPng(c, 'bread.png'), await uploadMp4(c)]
    const post = { channels: ['line'], text: 'Look', media, action: 'now' }
    // The phones of the friends load them from here.
    expect(await c.err('posts.save', post)).toContain(
      'LINE shows photos and videos from this server, so it needs a public address',
    )
    await c.ok('settings.savePublicUrl', { url: 'https://post.example' })
    expect(await c.err('posts.save', post)).toContain('has no cover, and LINE needs one')
    await sendStill(c, media[1].id, PNG)
    await publish('Look', { media })
    await publish('Look first', { media, textAbove: true })
    const [, below, above] = sent().map((x) => x.messages)
    expect(below.map((m) => m.type)).toEqual(['image', 'video', 'text'])
    expect(above.map((m) => m.type)).toEqual(['text', 'image', 'video'])
    const load = (url: string) => fetch(url.replace('https://post.example/', s.base))
    for (const m of below.slice(0, 2)) {
      expect((await load(m.originalContentUrl)).headers.get('content-type')).toBe(
        m.type === 'image' ? 'image/jpeg' : 'video/mp4',
      )
      expect((await load(m.previewImageUrl)).headers.get('content-type')).toBe('image/jpeg')
    }
  })

  test('the preview shows each as a message of its own', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'write', 'Phone')
    const { id } = await c.ok('posts.save', {
      channels: ['line'],
      text: 'Rye is out #rye',
      media: [await uploadPng(c, 'rye.png'), await uploadPng(c, 'loaf.png')],
      action: 'draft',
    })
    await page.goto(`${s.base}?post=${id}`)
    const bubbles = page.locator('.pvt-bubble')
    await until(async () => (await bubbles.count()) === 3)
    await see(bubbles.nth(2), 'Rye is out #rye')
    expect(await bubbles.first().innerText()).not.toContain('Rye')
    await shot(page, 'line-preview')
    await page.close()
  })

  test('a post whose answer was lost goes to nobody twice', async () => {
    const at = 'api.line.me/v2/bot/message/broadcast'
    // The first is out, the second is not: LINE tells when it is asked again.
    for (const done of [true, false]) {
      const before = sent().length
      up.fail[at] = { status: 500, body: '', times: 1, done }
      const { id } = await c.ok('posts.save', {
        channels: ['line'],
        text: `Lost ${done}`,
        action: 'now',
      })
      await until(async () => up.fail[at].times === 0)
      await until(async () => {
        hurry()
        return (await c.ok('posts.get', { id })).status === 'published'
      })
      expect(sent().length).toBe(before + 1)
      expect(sent().at(-1)!.messages[0].text).toBe(`Lost ${done}`)
    }
  })

  test('a post whose answer stays lost is not sent once more the day after', async () => {
    const at = 'api.line.me/v2/bot/message/broadcast'
    const before = sent().length
    up.fail[at] = { status: 500, body: '', times: 99, done: true }
    const { id } = await c.ok('posts.save', { channels: ['line'], text: 'Twice', action: 'now' })
    const db = serverDb(s)
    const sentAt = () =>
      db
        .query<{ at: number }, [string]>('SELECT sent_at at FROM post_targets WHERE post_id = ?')
        .get(id)!.at
    /** The first try was so many hours ago, and the next one is now. */
    const ago = (hours: number) =>
      until(async () =>
        db.transaction(() => {
          const wait =
            "UPDATE jobs SET run_at = ? WHERE status = 'pending' AND kind = 'post.publish'"
          if (!db.run(wait, [Date.now()]).changes) return false
          const then = Date.now() - hours * 3600_000
          db.run('UPDATE post_targets SET sent_at = ?, retry_at = NULL WHERE post_id = ?', [
            then,
            id,
          ])
          return then
        })(),
      )
    const left = () => up.fail[at].times!
    await until(async () => left() < 99)
    const then = await ago(15)
    const tries = left()
    // LINE still knows the post, so it is asked again. That does not count as a new first try.
    await until(async () => left() < tries)
    expect(sentAt()).toBe(then)
    await ago(25)
    const asked = left()
    const post = await waitForPost(c, id, 'failed')
    expect(left()).toBe(asked)
    expect(post.targets[0].error).toContain('Not sure LINE got the post.')
    delete up.fail[at]
    db.close()
    expect(sent().length).toBe(before + 1)
  })

  test('says when the plan has too few messages left for all friends', async () => {
    line().used = 190
    const p = await publish('One too many', {}, 'failed')
    expect(p.targets[0].error).toContain(
      'LINE has too few messages left this month to reach all your friends (10 of 200)',
    )
    line().used = 0
    await c.ok('posts.retry', { id: p.id })
    await waitForPost(c, p.id, 'published')
    // Nobody can take it back: the friends have it.
    await c.ok('posts.remove', { id: p.id })
    expect(sent().at(-1)!.messages[0].text).toBe('One too many')
  })

  test('says why LINE does not take a post', async () => {
    const at = 'api.line.me/v2/bot/message/broadcast'
    for (const [body, why] of [
      [
        { message: 'The request body has 1 error(s)', details: [{ message: 'May not be empty' }] },
        'LINE post failed (400): May not be empty',
      ],
      [{ message: 'The property is unknown' }, 'The property is unknown'],
    ] as const) {
      up.fail[at] = { status: 400, body, times: 1 }
      const p = await publish(`Refused: ${why}`, {}, 'failed')
      expect(p.targets[0].error).toContain(why)
      // Nothing is out, so Retry is safe.
      expect(p.targets[0].error).not.toContain('Not sure')
    }
  })

  test('Analytics shows your friends, and how many opened a message and its links', async () => {
    const p = await publish('Counted')
    line().seen[p.targets[0].remoteId] = { uniqueImpression: 24, uniqueClick: 21 }
    const db = serverDb(s)
    db.run('UPDATE metrics SET fetched_at = 0')
    db.close()
    await until(async () => {
      const { each, followers } = await c.ok('analytics.report', { days: 7, all: true })
      const it = each.find((x: any) => x.postId === p.id)
      return it?.impressions === 24 && it.clicks === 21 && followers[0]?.count === 30
    })
  })
})
