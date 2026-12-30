// How many people follow each channel, and how many more than before.
import { describe, expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectDiscord,
  connectInstagram,
  connectInstagramFb,
  connectMastodon,
  connectTelegram,
  connectThreads,
  connectZernio,
  mcpClient,
  serverDb,
  signIn,
  until,
} from './harness'

openBrowser()

let c: Client
const ready = async () => {
  if (c) return c
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectInstagram(c)
  await connectInstagramFb(c)
  await connectThreads(c)
  await connectMastodon(c)
  await connectTelegram(c)
  await connectDiscord(c)
  await connectZernio(c)
  await c.ok('settings.finishSetup')
  return c
}
const report = async (channel?: string) =>
  (
    await (
      await ready()
    ).ok('analytics.report', { days: 30, channels: channel ? [channel] : undefined })
  ).followers
const day = (ago: number) => new Date(Date.now() - ago * 86400_000).toISOString().slice(0, 10)
/** What an earlier look at Analytics found. */
const earlier = (channel: string, ago: number, count: number) => {
  const db = serverDb(s)
  db.run(
    'INSERT INTO followers (channel_id, account_id, day, count) SELECT id, account_id, ?, ? FROM channels WHERE id = ?',
    [day(ago), count, channel],
  )
  db.close()
}

describe('followers', () => {
  test('every channel that tells says how many it has, asked once a day', async () => {
    await ready()
    up.clear()
    const all = await report()
    // Discord has none.
    expect(all.map((x: any) => [x.id, x.count, x.change]).toSorted()).toEqual(
      [
        'bluesky',
        'facebook',
        'instagram',
        'instagram-fb',
        'mastodon',
        'telegram',
        'threads',
        'x',
        'zernio-x',
      ].map((id) => [id, 1200, null]),
    )
    up.state.followers = 1300
    expect((await report('x')).map((x: any) => [x.id, x.count])).toEqual([['x', 1200]])
    // X charges for each look.
    expect(up.find((x) => x.path === '/2/users/me')).toHaveLength(1)
  })

  test('Analytics shows how many came or went, by the days it was opened', async () => {
    const c = await ready()
    await report()
    earlier('x', 40, 1000)
    earlier('x', 35, 1100)
    earlier('x', 10, 1150)
    earlier('x', 3, 1190)
    earlier('facebook', 5, 1203)
    earlier('bluesky', 5, 1200)
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'read', 'Phone')
    await page.goto(`${s.base}analytics`)
    const fan = (name: string) => page.locator('.fan', { hasText: name })
    const on = (ago: number) =>
      new Date(Date.now() - ago * 86400_000).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        timeZone: 'UTC',
      })
    // From the last count before the 30 days shown.
    await see(fan('Me on X'), `1,200+100 since ${on(35)}`)
    await see(fan('My Page'), `1,200−3 since ${on(5)}`)
    await see(fan('Me on Bluesky'), `1,200No change since ${on(5)}`)
    expect(await fan('Me on Mastodon').innerText()).not.toContain('since')
    // Three counts or more are drawn as a line, from the one it is compared with.
    const line = (name: string) => fan(name).locator('polyline')
    expect((await line('Me on X').getAttribute('points'))!.split(' ')).toHaveLength(4)
    expect(await line('My Page').count()).toBe(0)
    await page.locator('.fans').scrollIntoViewIfNeeded()
    await shot(page, 'followers')
    await page.getByRole('button', { name: '7 days' }).click()
    await see(fan('Me on X'), `1,200+50 since ${on(10)}`)
    // An AI assistant reads them too.
    const { token } = await c.ok('tokens.create', { name: 'Reader', scope: 'read' })
    const read = await mcpClient(s.base, token)('tools/call', {
      name: 'get_analytics',
      arguments: { channel: 'x' },
    })
    expect(read.body.result.structuredContent.followers).toMatchObject([
      { id: 'x', count: 1200, change: 100, since: day(35) },
    ])
    expect(read.body.result.structuredContent.followers[0].days).toBeUndefined()
    await page.close()
  })

  test('they are counted on days nobody looks too, but on X, which charges for it', async () => {
    const c = await ready()
    const db = serverDb(s)
    db.run('DELETE FROM followers')
    up.clear()
    db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'followers' AND status = 'pending'")
    const counted = () =>
      db.query('SELECT channel_id AS id FROM followers ORDER BY 1').all() as { id: string }[]
    await until(async () => counted().length >= 7)
    expect(counted().map((x) => x.id)).not.toContain('x')
    expect(counted().map((x) => x.id)).not.toContain('zernio-x')
    expect(up.find((x) => x.path === '/2/users/me')).toEqual([])
    db.close()
    // Counted already: looking asks only X.
    up.clear()
    await c.ok('analytics.report', { days: 30 })
    expect(up.find((x) => x.path.endsWith('getChatMemberCount'))).toEqual([])
    expect(up.find((x) => x.path === '/2/users/me')).toHaveLength(1)
  })

  test('a channel that does not answer is left out, and asked again the next time', async () => {
    const c = await ready()
    await c.ok('channels.remove', { id: 'telegram' })
    await connectTelegram(c)
    up.fail['getChatMemberCount'] = { status: 500, body: { ok: false }, times: 1 }
    const ids = async () => (await report()).map((x: any) => x.id)
    expect(await ids()).not.toContain('telegram')
    expect(await ids()).toContain('telegram')
    expect(errors).toEqual([])
  })

  test('two devices that open Analytics at the same moment both see the count', async () => {
    const c = await ready()
    await c.ok('channels.remove', { id: 'telegram' })
    await connectTelegram(c)
    up.clear()
    const asked = until(
      async () => up.find((x) => x.path.endsWith('/getChatMemberCount')).length === 2,
    )
    up.fail['getChatMemberCount'] = { status: 200, body: {}, lost: true, until: asked }
    const both = await Promise.all([report('telegram'), report('telegram')])
    delete up.fail['getChatMemberCount']
    expect(both.map(([x]: any) => x.count)).toEqual([1300, 1300])
  })
})
