// Problems sent to another app (ntfy, Discord, Gotify), also from a server without https.
import { beforeEach, describe, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagramFb,
  phoneKeys,
  serverDb,
  signIn,
  signInOn,
  startServer,
  until,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

const NTFY = 'https://ntfy.push.example/my-secret-topic'
let c: Client
beforeEach(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  await c.ok('push.removeHook')
  up.clear()
})
const sentTo = (path: string) => up.find((x) => x.path === path).map((x) => x.body)
const words = (b: unknown) =>
  typeof b === 'string' ? b : new TextDecoder().decode(b as Uint8Array)
async function failAPost(text: string) {
  up.fail['com.atproto.repo.createRecord'] = { status: 400, body: { message: 'Bad' }, times: 9 }
  const p = await c.ok('posts.save', { channels: ['bluesky'], text, action: 'now' })
  await waitForPost(c, p.id, 'failed')
  delete up.fail['com.atproto.repo.createRecord']
  return p.id as string
}

describe('problems sent to a chat', () => {
  test('an ntfy topic hears of a failed post, and its address is never shown again', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
    await login(page, 'full', 'Notebook')
    await page.goto(`${s.base}settings/notifications`)
    const box = page.getByLabel('Address of the topic or webhook')
    const connect = page.getByRole('button', { name: 'Connect' })
    // One that takes nothing is not kept.
    await box.fill('https://discord.com/api/webhooks/9/wrong')
    await connect.click()
    await see(page.locator('.toast'), 'The first message did not get there')
    // Nor the link of a Discord channel: that answers "fine" with a web page.
    up.fail['discord.com/channels/9/8'] = { status: 200, body: '<!DOCTYPE html><html></html>' }
    await box.fill('https://discord.com/channels/9/8')
    await connect.click()
    await see(page.locator('.toast'), 'A web page answered. Copy the address of the webhook')
    expect((await c.ok('push.hook')).updatedAt).toBeNull()
    await box.fill(NTFY)
    await shot(page, 'problems-new')
    await connect.click()
    await see(page.locator('.toast'), 'Connected. A first message is there.')
    await see(page.locator('.sec'), 'Saved')
    await shot(page, 'problems')
    expect(words(sentTo('/my-secret-topic')[0])).toContain('You will hear from Wingpost here')

    const id = await failAPost('Fresh bread, càng sớm càng tốt')
    const got = await until(async () => {
      const x = sentTo('/my-secret-topic')
      return x.length > 1 && x
    })
    // It says which post.
    expect(words(got[1])).toStartWith(
      'A post failed\n“Fresh bread, càng sớm càng tốt”: Bluesky post failed',
    )
    expect(words(got[1])).toEndWith(`${s.base}?post=${id}`)

    // Set or not, and since when: nothing else is told, to anyone.
    expect(await c.ok('push.hook')).toEqual({
      updatedAt: expect.any(Date),
      error: null,
      hears: 'problems',
    })
    expect(await page.content()).not.toContain('my-secret-topic')
    expect(JSON.stringify(await c.ok('audit.list', {}))).not.toContain('my-secret-topic')
    expect((await c.ok('state')).notified).toBe(true)

    await page.getByRole('button', { name: 'Remove the address' }).click()
    await page.getByRole('button', { name: 'Click again to remove' }).press('Enter')
    await see(page.locator('.toast'), 'Address removed')
    await see(box)
    const log = await c.ok('audit.list', { action: 'settings.notifications', limit: 2 })
    expect(log.map((x: any) => x.summary)).toEqual([
      'Removed the address notifications were sent to',
      'Set an address to send notifications to',
    ])
    up.clear()
    await failAPost('Nobody hears')
    await Bun.sleep(1500)
    expect(sentTo('/my-secret-topic')).toEqual([])
    await page.close()
    expect(errors).toEqual([])
  })

  test('Discord and Slack get it their own way, and what is only good to know stays out', async () => {
    const heard = async (path: string, n: number) =>
      until(async () => {
        const x = sentTo(path)
        return x.length >= n && x
      })
    await c.ok('push.saveHook', { url: 'https://hooks.slack.com/services/T/B/x' })
    await failAPost('Hello')
    const slack = await heard('/services/T/B/x', 2)
    expect(slack[1].text).toStartWith('A post failed\n')

    await c.ok('push.saveHook', { url: 'https://discord.com/api/webhooks/111/dc-secret' })
    await failAPost('@everyone')
    const discord = await heard('/api/webhooks/111/dc-secret', 2)
    expect(discord[1]).toMatchObject({ allowed_mentions: { parse: [] } })
    expect(discord[1].content).toStartWith('A post failed\n')
    // It says yes only once the message is really there.
    expect(up.find((x) => x.path.endsWith('/111/dc-secret')).at(-1)!.query).toEqual({
      wait: 'true',
    })
    expect(sentTo('/services/T/B/x')).toHaveLength(2)

    // The last scheduled post went out: "Your queue is empty" is for phones.
    const phone = phoneKeys()
    await c.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
    await c.ok('channels.setPostingTimes', { id: 'x', times: ['09:00'] })
    const p = await c.ok('posts.save', {
      channels: ['x'],
      text: 'The last one',
      scheduledAt: new Date(Date.now() + 86400_000),
      action: 'schedule',
    })
    const db = serverDb(s)
    db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [Date.now(), p.id])
    db.run('UPDATE jobs SET run_at = ? WHERE dedupe_key = ?', [Date.now(), `post:${p.id}`])
    db.close()
    const [empty] = await heard('/phone', 1)
    expect(phone.read(empty).title).toBe('Your queue is empty')
    expect(sentTo('/api/webhooks/111/dc-secret')).toHaveLength(2)
  })

  test('Gotify, Apprise and Mattermost get it their own way too', async () => {
    const heard = async (url: string) => {
      await c.ok('push.saveHook', { url })
      const id = await failAPost('Hello @channel')
      const path = new URL(url).pathname
      const [, got] = await until(async () => {
        const x = sentTo(path)
        return x.length > 1 && x
      })
      return { got, link: `${s.base}?post=${id}` }
    }
    const gotify = await heard('https://gotify.push.example/message?token=g')
    expect(gotify.got).toEqual({
      title: 'A post failed',
      message: expect.stringMatching(/^[^\n]+\n/),
      priority: 5,
    })
    expect(gotify.got.message).toEndWith(gotify.link)
    const apprise = await heard('https://apprise.push.example/notify/me')
    expect(apprise.got).toEqual({ title: 'A post failed', body: expect.any(String) })
    expect(apprise.got.body).toEndWith(apprise.link)
    const mattermost = await heard('https://chat.push.example/hooks/abc')
    expect(mattermost.got).toEqual({ text: expect.stringMatching(/^A post failed\n/) })
    // Words of a post never call everyone.
    expect(mattermost.got.text).not.toContain('@channel')
  })

  test('it can also get each published post, with its links', async () => {
    await c.ok('push.saveHook', { url: 'https://ntfy.push.example/out' })
    const page = track(await browser.newPage())
    await login(page, 'full', 'Laptop')
    await page.goto(s.base + 'settings/notifications')
    const gets = page.getByRole('combobox', { name: 'What it gets' })
    await see(gets)
    expect(await gets.inputValue()).toBe('problems')
    const post = async (text: string) => {
      const p = await c.ok('posts.save', { channels: ['x', 'bluesky'], text, action: 'now' })
      return waitForPost(c, p.id, 'published')
    }
    await post('In silence')
    await gets.selectOption('Everything, also each published post')
    await see(page.locator('.toast').first(), 'Saved')
    await gets.scrollIntoViewIfNeeded()
    await shot(page, 'hook-all')
    const p = await post('Out in the world')
    const said = await until(async () => sentTo('/out').map(words)[1])
    expect(said).toBe(
      [
        'Published on X and Bluesky',
        'Out in the world',
        ...p.targets.map((t: any) => t.remoteUrl),
      ].join('\n'),
    )
    expect((await c.ok<any[]>('audit.list')).map((x) => x.summary)).toContain(
      'Set what the address for notifications gets to “Everything, also each published post”',
    )
    await page.close()
  })

  test('a post written only for its channels is named by those words everywhere', async () => {
    await c.ok('push.saveHook', { url: 'https://ntfy.push.example/own' })
    await c.ok('push.changeHook', { hears: 'all' })
    const own = { channels: ['bluesky'], text: '', overrides: { bluesky: 'Only for the sky' } }
    const p = await c.ok('posts.save', { ...own, action: 'now' })
    await waitForPost(c, p.id, 'published')
    const told = await until(async () => sentTo('/own').map(words)[1])
    expect(told).toStartWith('Published on Bluesky\nOnly for the sky\n')
    await c.ok('posts.remove', { id: p.id })
    const lines = async () => (await c.ok<any[]>('audit.list')).map((x) => x.summary)
    await until(async () => (await lines())[0].includes('deleted'))
    const about = (await lines()).filter((x) => x.includes('“Only for the sky” on Bluesky'))
    expect(about.length).toBeGreaterThan(2)
    expect((await lines()).filter((x) => x.includes('(no text)'))).toEqual([])
  })

  test('a post without words is named by its photo', async () => {
    const { id } = await uploadPng(c, 'beach.png')
    const only = { channels: ['bluesky'], text: '', media: [{ id }] }
    await c.ok('push.saveHook', { url: 'https://ntfy.push.example/own' })
    await c.ok('push.changeHook', { hears: 'all' })
    const p = await c.ok('posts.save', { ...only, action: 'now' })
    await waitForPost(c, p.id, 'published')
    const told = await until(async () => sentTo('/own').map(words)[1])
    expect(told).toStartWith('Published on Bluesky\nbeach.png\n')
    const [last] = await c.ok('audit.list')
    expect(last.summary).toBe('Published “beach.png” on Bluesky')
    const draft = await c.ok('posts.save', { ...only, action: 'draft' })
    await c.ok('posts.remove', { id: draft.id })
    const [gone] = await c.ok('audit.list')
    expect(gone.summary).toBe('Deleted the post “beach.png” on Bluesky')
  })

  test('one that cannot be reached for a while gets it later, and Settings says why', async () => {
    await c.ok('push.saveHook', { url: NTFY })
    up.fail['ntfy.push.example/my-secret-topic'] = { status: 503, body: {}, times: 1000 }
    await failAPost('Hello')
    await until(async () => (await c.ok('push.hook')).error?.includes('503'))
    delete up.fail['ntfy.push.example/my-secret-topic']
    await until(async () => {
      const db = serverDb(s)
      db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'push.again' AND status = 'pending'")
      db.close()
      return (await c.ok('push.hook')).error === null
    })
    expect(words(sentTo('/my-secret-topic').at(-1))).toStartWith('A post failed\n')

    // A topic that is gone is not asked again and again.
    up.clear()
    up.fail['ntfy.push.example/my-secret-topic'] = { status: 404, body: {}, times: 1 }
    await failAPost('Hello again')
    await until(async () => (await c.ok('push.hook')).error?.includes('404'))
    const db = serverDb(s)
    expect(
      db.query("SELECT 1 FROM jobs WHERE kind = 'push.again' AND status = 'pending'").all(),
    ).toEqual([])
    db.close()
  })

  test('after a new address is set, the old news does not go there', async () => {
    await c.ok('push.unsubscribe', { endpoint: 'https://push.example/phone' })
    await c.ok('push.saveHook', { url: NTFY })
    expect((await c.ok('state')).notified).toBe(true)
    up.clear()
    up.fail['ntfy.push.example/my-secret-topic'] = { status: 503, body: {}, times: 1000 }
    await failAPost('A secret plan')
    await until(async () => (await c.ok('push.hook')).error)
    // Its next try waits until the new address is set, however slow this machine is.
    using held = serverDb(s)
    await until(
      async () =>
        held.run(
          "UPDATE jobs SET run_at = run_at + 3600000 WHERE kind = 'push.again' AND status = 'pending'",
        ).changes,
    )
    delete up.fail['ntfy.push.example/my-secret-topic']
    // Nobody hears now: the Calendar offers notifications on this device again.
    expect((await c.ok('state')).notified).toBe(false)

    // On a slow machine it may have been tried again before it was held.
    const before = sentTo('/my-secret-topic').length

    await c.ok('push.saveHook', { url: 'https://ntfy.push.example/another-topic' })
    expect(await c.ok('push.hook')).toMatchObject({ error: null })
    const waiting = () => {
      const db = serverDb(s)
      try {
        // Counted first: once its time has come, it is done in an instant.
        const n = db
          .query("SELECT 1 FROM jobs WHERE kind = 'push.again' AND status IN ('pending','running')")
          .all().length
        db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'push.again' AND status = 'pending'")
        return n
      } finally {
        db.close()
      }
    }
    expect(waiting()).toBe(1)
    await until(async () => !waiting())
    expect(sentTo('/another-topic')).toHaveLength(1)
    expect(sentTo('/my-secret-topic')).toHaveLength(before)
  })
})

test('a changed Facebook password: the Calendar names every account it signed out', async () => {
  await connectInstagramFb(c)
  const { id: side } = await c.ok('channels.add', { platform: 'facebook', app: 'facebook' })
  await signInOn(c, side, 'facebook')
  const error = { message: 'The user changed their password', type: 'OAuthException', code: 190 }
  up.fail['graph.facebook.com'] = { status: 400, body: { error }, times: 99 }
  for (const id of ['facebook', side, 'instagram-fb']) await c.ok('channels.test', { id })
  delete up.fail['graph.facebook.com']

  const page = track(await browser.newPage({ viewport: { width: 390, height: 844 } }))
  await login(page, 'full', 'Phone')
  const bar = page.locator('.fail-bar', { hasText: 'signed Wingpost out' })
  await see(
    bar,
    'Facebook (@mypage), Facebook (@sidepage), and Instagram signed Wingpost out. Posts there will fail until you reconnect them.',
  )
  await shot(page, 'signed-out')
  // Close under the one on failed posts, so the day's posts stay in sight.
  const failed = (await page.locator('.fail-bar', { hasText: 'failed to publish' }).boundingBox())!
  expect((await bar.boundingBox())!.y - failed.y - failed.height).toBeLessThan(12)
  // Signing in once is enough for both Pages.
  await signInOn(c, 'facebook')
  await page.reload()
  await see(bar, 'Instagram signed Wingpost out. Posts there will fail until you reconnect it.')
  expect(await bar.textContent()).not.toContain('Facebook')
  await page.close()
  for (const id of [side, 'instagram-fb']) await c.ok('channels.remove', { id })
  expect(errors).toEqual([])
})

test('a changed Facebook password makes one notification, not one for each account', async () => {
  const own = await startServer({ upstream: up.url, env: { WINGPOST_RETRY_BASE_MS: '3000' } })
  try {
    const c = await signIn(own, 'full', 'Laptop')
    await connectAll(c)
    await connectInstagramFb(c)
    const { id: side } = await c.ok('channels.add', { platform: 'facebook', app: 'facebook' })
    await signInOn(c, side, 'facebook')
    await c.ok('push.saveHook', { url: NTFY })
    const error = { message: 'The user changed their password', type: 'OAuthException', code: 190 }
    const signedOut = async () => {
      up.clear()
      up.fail['graph.facebook.com'] = { status: 400, body: { error }, times: 99 }
      await c.ok('inbox.sync')
      delete up.fail['graph.facebook.com']
    }
    const told = () => sentTo('/my-secret-topic').map(words)

    await signedOut()
    await until(async () => told().length)
    expect(told()).toEqual([
      `Reconnect 3 channels\nFacebook (@mypage), Facebook (@sidepage), and Instagram signed Wingpost out. Scheduled posts there will fail until you reconnect them.\n${own.base}settings/channels`,
    ])

    // One of them reconnected before the notification went out is left out of it.
    await signInOn(c, 'facebook')
    await signInOn(c, 'instagram-fb')
    await signedOut()
    await signInOn(c, 'facebook')
    await until(async () => told().length)
    expect(told()).toEqual([
      `Reconnect Instagram\nInstagram signed Wingpost out. Scheduled posts there will fail until you reconnect it.\n${own.base}settings/channels?ch=instagram-fb`,
    ])
  } finally {
    await own.stop()
  }
})

test('an account whose password was wrong from the start is not connected, rather than signed out', async () => {
  const own = await startServer({ upstream: up.url })
  try {
    const c = await signIn(own, 'full', 'Laptop')
    await c.ok('settings.finishSetup')
    await c.ok('push.saveHook', { url: NTFY })
    await c.ok('channels.add', { platform: 'bluesky' })
    const keys = { handle: 'me.bsky.social', appPassword: 'mistyped' }
    await c.ok('channels.saveKeys', { id: 'bluesky', keys })
    await c.ok('channels.test', { id: 'bluesky' })
    const page = track(await browser.newPage())
    await page.goto(own.base)
    await page.locator('#code-in').fill(await own.code('full', 'Desk'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    const bar = page.locator('.fail-bar')
    await see(bar, 'Bluesky is not connected. Posts there will fail until you connect it.')
    up.clear()
    await c.ok('inbox.sync')
    const told = () => sentTo('/my-secret-topic').map(words)
    await until(async () => told().length)
    expect(told()).toEqual([
      `Connect Bluesky\nBluesky is not connected. Scheduled posts there will fail until you connect it.\n${own.base}settings/channels?ch=bluesky`,
    ])

    await page.reload()
    await bar.getByRole('button', { name: 'Set up' }).click()
    await see(page.getByRole('heading', { name: 'Bluesky is not connected' }))
    await see(page.locator('.st'), 'Test failed')
    await page.getByLabel('App password').fill(up.state.blueskyPassword)
    await page.getByRole('button', { name: 'Save and test' }).click()
    await see(page.locator('.st'), 'Connected')
    await gone(bar)
    await page.close()
    expect(errors).toEqual([])
  } finally {
    await own.stop()
  }
})
