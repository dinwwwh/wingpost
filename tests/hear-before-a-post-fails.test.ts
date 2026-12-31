// What a post needs can change after it is scheduled: you hear of it before the post is due.
import { expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import { connectAll, phoneKeys, serverDb, signIn, signInOn, until, waitForPost } from './harness'

openBrowser()

/** The server looks every hour: here, now. */
async function look(kind = 'posts.ahead') {
  const db = serverDb(s)
  const next = `FROM jobs WHERE kind = '${kind}' AND status = 'pending'`
  const waiting = () => db.query(`SELECT id ${next}`).get() as { id: number } | null
  const { id } = await until(async () => waiting())
  db.run('UPDATE jobs SET run_at = 0 WHERE id = ?', [id])
  await until(async () => {
    const row = waiting()
    return row && row.id !== id
  })
  db.close()
}

test('a post that will not go out tomorrow says so today, and your phone tells you once', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  up.state.xSubscription = 'Premium'
  await connectAll(c)
  await c.ok('settings.finishSetup')
  const phone = phoneKeys()
  await c.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
  const heard = () => up.find((x) => x.path === '/phone').map((x) => phone.read(x.body))
  const plan = async (text: string, hours: number, channel = 'x') =>
    (
      await c.ok('posts.save', {
        channels: [channel],
        text,
        scheduledAt: new Date(Date.now() + hours * 3600_000),
        action: 'schedule',
      })
    ).id as string
  const why = async (id: string) => (await c.ok('posts.get', { id })).failReason
  const long = `Our whole story. ${'word '.repeat(80)}end`
  const soon = await plan(long, 20)
  const later = await plan(long, 40)
  const fine = await plan('Short', 10)
  await look()
  expect(heard()).toEqual([])

  // X Premium ends.
  up.state.xSubscription = 'None'
  await c.ok('channels.test', { id: 'x' })
  await look()
  const reason = /^Will not go out: The X version is 140 characters too long/
  expect(await why(soon)).toMatch(reason)
  expect([await why(later), await why(fine)]).toEqual([null, null])
  await until(async () => heard().length > 0)
  await look()
  expect(heard()).toHaveLength(1)
  expect(heard()[0]).toMatchObject({
    title: 'A post will not go out',
    body: expect.stringMatching(/^“Our whole story.*”, due .*: The X version is/),
    url: `${s.base}?post=${soon}`,
  })

  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'write', 'Desk')
  await page.getByRole('link', { name: /^Queue/ }).click()
  await see(page.locator('.qline', { hasText: 'Our whole story' }).first(), 'Will not go out: ')
  await shot(page, 'will-not-go-out')
  // On the calendar it is red, as a failed one is. In its own month: tomorrow may be the next one.
  const day = new Date(Date.now() + 20 * 3600_000).toLocaleDateString('en-CA')
  await page.goto(`${s.base}calendar?d=${day}`)
  await page.getByRole('button', { name: 'Month', exact: true }).click()
  const red = page.locator('.mev-failed', { hasText: 'Our whole story' })
  await see(red, 'Will not go out')
  expect(await red.count()).toBe(1)
  await see(page.locator('body'), '1 will not go out')
  await shot(page, 'will-not-calendar')
  await page.context().close()

  // Changed, it is fine again.
  await c.ok('posts.save', { id: soon, channels: ['x'], text: 'Our story', action: 'schedule' })
  expect(await why(soon)).toBe(null)

  // What you turn off yourself shows on its posts, with no word to your phone; on again, it is gone.
  const blue = await plan('To Bluesky', 5, 'bluesky')
  await c.ok('channels.setEnabled', { id: 'bluesky', enabled: false })
  expect(await why(blue)).toBe('Will not go out: Bluesky is turned off.')
  await look()
  expect(heard()).toHaveLength(1)
  await c.ok('channels.setEnabled', { id: 'bluesky', enabled: true })
  expect(await why(blue)).toBe(null)
  await c.ok('posts.move', { id: blue, at: new Date(Date.now() + 1000) })
  await waitForPost(c, blue, 'published')

  // Removed, it holds nothing back any more: the post goes to the channel it has left.
  const both = { channels: ['x', 'bluesky'], text: 'To both', action: 'schedule' }
  const { id } = await c.ok('posts.save', { ...both, scheduledAt: new Date(Date.now() + 5e6) })
  await c.ok('channels.setEnabled', { id: 'bluesky', enabled: false })
  expect(await why(id)).toBe('Will not go out: Bluesky is turned off.')
  await c.ok('channels.remove', { id: 'bluesky' })
  expect(await why(id)).toBe(null)
})

test('a post says so as soon as you sign in to an account that takes less, and is fine once it takes more again', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  const signInWith = (plan: string) => {
    up.state.xSubscription = plan
    return signInOn(c, 'x')
  }
  await signInWith('Premium')
  const { id } = await c.ok<{ id: string }>('posts.save', {
    channels: ['x'],
    text: `Our long story. ${'word '.repeat(80)}end`,
    scheduledAt: new Date(Date.now() + 9 * 3600_000),
    action: 'schedule',
  })
  const why = async () => (await c.ok('posts.get', { id })).failReason
  await signInWith('None')
  await until(async () => (await why())?.startsWith('Will not go out: The X version is '))
  await signInWith('Premium')
  await until(async () => (await why()) === null)
  await c.ok('posts.remove', { id })
})

test('posts that waited in a paused queue say at once, when you resume it, that they will not go out', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.setQueuePaused', { paused: true })
  const { id } = await c.ok<{ id: string }>('posts.save', {
    channels: ['x'],
    text: 'Bread at nine',
    scheduledAt: new Date(Date.now() + 9 * 3600_000),
    action: 'schedule',
  })
  const why = async () => (await c.ok('posts.get', { id })).failReason
  await c.ok('channels.setEnabled', { id: 'x', enabled: false })
  expect(await why()).toBe(null)
  await c.ok('settings.setQueuePaused', { paused: false })
  await until(async () => (await why()) === 'Will not go out: X is turned off.')
  await c.ok('channels.setEnabled', { id: 'x', enabled: true })
  await c.ok('posts.remove', { id })
})

test('when your X credits run out, the posts of the next day say so, and your phone tells you once', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  const x = (await c.ok<any[]>('channels.list')).find((ch) => ch.platform === 'x')
  const phone = phoneKeys()
  await c.ok('push.subscribe', { endpoint: 'https://push.example/broke', keys: phone.keys })
  const heard = () => up.find((r) => r.path === '/broke').map((r) => phone.read(r.body))
  const scheduledAt = new Date(Date.now() + 9 * 3600_000)
  const post = { channels: [x.id], text: 'Rye at nine', scheduledAt, action: 'schedule' }
  const { id } = await c.ok('posts.save', post)
  const why = async () => (await c.ok('posts.get', { id })).failReason
  const title = 'CreditsDepleted'
  up.fail['api.x.com/2/users/42/mentions'] = { status: 402, body: { title }, times: 1 }
  await c.ok('inbox.sync')
  await look()
  const says =
    'Your X API credits are used up, or your spending limit is reached. Add credits or raise the limit at console.x.com. Then test X in Settings.'
  expect(await why()).toBe(`Will not go out: ${says}`)
  await until(async () => heard().length > 0)
  await look()
  expect(heard()).toHaveLength(1)
  expect(heard()[0].body).toContain(says)

  // Credits are there again.
  await c.ok('channels.test', { id: x.id })
  expect(await why()).toBe(null)

  // A post that finds it out says so for those after it, until one goes out.
  up.fail['api.x.com/2/tweets'] = { status: 402, body: { title }, method: 'POST', times: 1 }
  const first = await c.ok('posts.save', { ...post, text: 'The first', action: 'now' })
  await waitForPost(c, first.id, 'failed')
  await look()
  expect(await why()).toBe(`Will not go out: ${says}`)
  await c.ok('posts.retry', { id: first.id })
  await waitForPost(c, first.id, 'published')
  await look()
  expect(await why()).toBe(null)
  await c.ok('posts.remove', { id })
})

test('a server whose clock is wrong says so: posts would go out late or early', async () => {
  const open = async (off: number, name: string) => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'read', name)
    await page.clock.setSystemTime(Date.now() + off)
    await page.goto(s.base + 'queue')
    await see(page.getByRole('heading', { name: 'Queue' }))
    return page
  }
  const bar = 'The server’s clock is'
  // After a night's sleep of the computer, Docker's clock stands where it was.
  const late = await open(8 * 3600_000, 'Late')
  await see(late.getByText(`${bar} 8 hours behind this device’s`))
  await shot(late, 'clock')
  const early = await open(-12 * 60_000, 'Early')
  await see(early.getByText(`${bar} 12 minutes ahead of this device’s`))
  const right = await open(0, 'Right')
  await right.waitForLoadState('networkidle')
  expect(await right.getByText(bar).count()).toBe(0)
  for (const p of [late, early, right]) await p.close()
  expect(errors).toEqual([])
})

test('a draft planned for tomorrow that nobody scheduled is told of today, once', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  const phone = phoneKeys()
  await c.ok('push.subscribe', { endpoint: 'https://push.example/drafts', keys: phone.keys })
  const heard = () => up.find((x) => x.path === '/drafts').map((x) => phone.read(x.body))
  const plan = async (text: string, hours: number | null, action = 'draft') =>
    (
      await c.ok('posts.save', {
        channels: ['x'],
        text,
        action,
        scheduledAt: hours && new Date(Date.now() + hours * 3600_000),
      })
    ).id as string
  const bread = await plan('Bread day', 20)
  await plan('Next week', 170)
  await plan('Only an idea', null)
  await plan('Pie week', 21, 'schedule')
  await look('posts.drafts')
  await until(async () => heard().length > 0)
  await look('posts.drafts')
  expect(heard()).toHaveLength(1)
  expect(heard()[0]).toMatchObject({
    title: 'A draft is not scheduled',
    body: expect.stringMatching(/^“Bread day” is planned for .+\. It stays a draft until you/),
    url: `${s.base}?post=${bread}`,
  })
})
