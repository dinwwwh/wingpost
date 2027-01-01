// Your accounts beside others like them: who follows them, how often they post, what works for them.
import { describe, expect, test } from 'bun:test'

import { devices } from 'playwright'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagramFb,
  connectMastodon,
  connectYouTube,
  mcpClient,
  serverDb,
  signIn,
  until,
} from './harness'

openBrowser()

let c: Client
const compared = async (id: string) =>
  (await c.ok('analytics.compared')).find((x: any) => x.id === id)?.accounts
/** Posts of the last weeks, one a week, and one from long ago that counts for nothing. */
const posts = (...likes: number[]): [number, string, number][] => [
  ...likes.map((n, i): [number, string, number] => [i * 7 + 1, `Loaf number ${i + 1}`, n]),
  [200, 'An old one', 9000],
]
/** As if a day went by: every account is looked at again. */
const nextDay = () => {
  const db = serverDb(s)
  db.run(
    `UPDATE settings SET value = json_set(value, '$.day', '2026-01-01') WHERE key LIKE 'compared:%'`,
  )
  db.run(`UPDATE followers SET day = date(day, '-1 day')`)
  db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'followers' AND status = 'pending'")
  db.close()
}

describe('accounts like yours', () => {
  test('another bakery stands beside your own account in Analytics', async () => {
    c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    await c.ok('settings.saveGeneral', { timezone: 'UTC' })
    up.state.others = {
      'me.bsky.social': { id: 'did:plc:me', followers: 120, posts: posts(4) },
      'rye.example': { id: 'did:plc:rye', followers: 2400, posts: posts(10, 50, 30) },
    }
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Desk')
    await page.goto(`${s.base}analytics`)
    const part = page.getByRole('region', { name: 'Accounts like yours' })
    // X is not among them: reading there costs money.
    await see(part)
    expect(await part.getByRole('combobox').count()).toBe(0)
    const name = part.getByLabel('Account to compare with')
    await name.fill('nobody.example')
    await name.press('Enter')
    await see(page.getByText('There is no account “nobody.example” on Bluesky. Check the name.'))
    await name.fill('https://bsky.app/profile/rye.example')
    await name.press('Enter')
    const row = (who: string) => part.locator('.peer', { hasText: who })
    await see(row('The rye.example'), '2.4K')
    expect(await name.inputValue()).toBe('')
    // Three posts in four weeks; the one in the middle got 30 likes, a repost and a reply.
    expect((await row('The rye.example').innerText()).split('\n')).toEqual([
      'The rye.example',
      'Best (52): Loaf number 2',
      '2.4K',
      '0.8',
      '32',
      'Remove',
    ])
    await see(row('The me.bsky.social'), 'You')
    expect(await row('Loaf number 2').getByRole('link').last().getAttribute('href')).toBe(
      'https://bsky.app/profile/rye.example/post/p1',
    )
    await shot(page, 'accounts-like-yours')
    await name.fill('@rye.example')
    await name.press('Enter')
    await see(page.getByText('You compare with @rye.example already.'))
    await name.fill('me.bsky.social')
    await name.press('Enter')
    await see(page.getByText('This is your own account. Enter another one.'))

    const phone = track(await browser.newPage(devices['iPhone 13']))
    await login(phone, 'read', 'Phone')
    await phone.goto(`${s.base}analytics`)
    const same = phone.getByRole('region', { name: 'Accounts like yours' })
    await see(same.getByText('The rye.example'))
    // Who may only look changes nothing.
    expect(await same.getByRole('button').count()).toBe(0)
    await shot(phone, 'accounts-like-yours-phone')
    await phone.close()
    expect(errors).toEqual([])
    await page.close()
  })

  test('they are looked at again each day, and one that is gone stays as it was', async () => {
    up.state.others['rye.example'] = { id: 'did:plc:rye', followers: 2450, posts: posts(7) }
    nextDay()
    const rye = async () => (await compared('bluesky')).find((x: any) => x.id === 'did:plc:rye')
    await until(async () => (await rye()).followers === 2450)
    expect(await rye()).toMatchObject({ change: 50, usual: 9, aWeek: 0.3, mine: false })
    // Under another name it is still the same account.
    up.state.others = {
      'me.bsky.social': up.state.others['me.bsky.social'],
      'rye.example': { id: 'did:plc:new', followers: 3, posts: [] },
      'bread.example': { id: 'did:plc:rye', followers: 2460, posts: posts(7) },
    }
    nextDay()
    await until(async () => (await rye()).followers === 2460)
    expect((await rye()).handle).toBe('bread.example')
    delete up.state.others['bread.example']
    up.state.others['me.bsky.social'].followers = 121
    nextDay()
    await until(async () => (await compared('bluesky')).some((x: any) => x.followers === 121))
    expect(await rye()).toMatchObject({ followers: 2460, usual: 9 })
  })

  test('someone who posts many times a day is measured by the days read', async () => {
    up.state.others = {
      'me.bsky.social': { id: 'did:plc:me', followers: 120, posts: [] },
      'busy.example': {
        id: 'did:plc:busy',
        followers: 10,
        posts: Array.from({ length: 40 }, (_, i) => [(i + 1) / 10, '', i]),
      },
    }
    await c.ok('analytics.compare', { channel: 'bluesky', account: 'busy.example' })
    const busy = (await compared('bluesky')).find((x: any) => x.handle === 'busy.example')
    // 40 in four days.
    expect(busy).toMatchObject({ aWeek: 70, change: null })
  })

  test('an account taken off is forgotten, and both stand in the activity log', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Desk')
    await page.goto(`${s.base}analytics`)
    const off = page.getByRole('button', { name: 'Remove The busy.example' })
    await off.click()
    const sure = page.getByText('Click again')
    await see(sure)
    await page.waitForTimeout(600)
    await sure.click()
    await gone(page.getByText('The busy.example'))
    await page.close()
    const said = JSON.stringify(await c.ok('audit.list', { action: 'compare.*' }))
    expect(said).toContain('"Compares Bluesky with @busy.example"')
    expect(said).toContain('"Compares Bluesky with @busy.example no more"')
    const db = serverDb(s)
    expect(db.query("SELECT * FROM followers WHERE account_id = 'did:plc:busy'").all()).toEqual([])
    // The count of your own stays.
    expect(
      db.query("SELECT 1 FROM followers WHERE account_id = 'did:plc:me'").all().length,
    ).toBeGreaterThan(1)
    db.close()
  })

  test('it works on Mastodon, PeerTube, YouTube and Instagram, by a name or a link', async () => {
    await connectMastodon(c)
    await connectYouTube(c)
    await connectInstagramFb(c)
    const add = async (channel: string, account: string) =>
      (await c.ok('analytics.compare', { channel, account }))[0].accounts.find((x: any) => !x.mine)
    const only = (name: string, id: string) =>
      (up.state.others = { [name]: { id, followers: 500, posts: posts(8, 6, 20) } })
    const like = { followers: 500, aWeek: 0.8, usual: 10 }

    only('rye@bread.example', '77')
    expect(await add('mastodon', 'https://bread.example/@rye')).toMatchObject({
      ...like,
      handle: 'rye@bread.example',
      best: { text: 'Loaf number 3', url: 'https://social.example/o/2', engagements: 22 },
    })
    // One on your own server needs no server in its name.
    only('ana', '78')
    expect(
      (await c.ok('analytics.compare', { channel: 'mastodon', account: '@ana' }))[0],
    ).toMatchObject({
      accounts: expect.arrayContaining([expect.objectContaining({ handle: 'ana@social.example' })]),
    })
    expect(
      await c.err('analytics.compare', { channel: 'mastodon', account: 'bob@far.example' }),
    ).toContain(
      'There is no account “bob@far.example” on Mastodon. If it is on another server, open its profile on yours once, then try again.',
    )

    // These show how often each was seen, too.
    const seen = { ...like, usualViews: 800 }
    await c.ok('channels.add', { platform: 'peertube' })
    await c.ok('channels.saveKeys', {
      id: 'peertube',
      keys: { server: 'tube.example', username: 'ana', password: 'rye  and spelt' },
    })
    await c.ok('channels.test', { id: 'peertube' })
    only('rye@far.tube', '90')
    expect(await add('peertube', 'https://far.tube/c/rye/videos')).toMatchObject({
      ...seen,
      handle: 'rye@far.tube',
      best: { url: 'https://tube.example/w/o2', engagements: 22 },
    })
    expect(await c.err('analytics.compare', { channel: 'peertube', account: 'nobody' })).toContain(
      'There is no account “nobody” on PeerTube. Check the name.',
    )

    only('@rye-tv', 'UCrye')
    expect(await add('youtube', 'https://www.youtube.com/@rye-tv/videos')).toMatchObject({
      ...seen,
      handle: 'rye-tv',
      best: { url: 'https://www.youtube.com/watch?v=o2' },
    })
    expect(await c.err('analytics.compare', { channel: 'youtube', account: 'no-such' })).toContain(
      'There is no account “no-such” on YouTube.',
    )

    only('rye.bakes', '1784')
    expect(
      await add('instagram-fb', 'https://www.instagram.com/rye.bakes/reels/?hl=en'),
    ).toMatchObject({
      ...seen,
      handle: 'rye.bakes',
      best: { url: 'https://www.instagram.com/p/o2/' },
    })
    for (const name of ['private.one', 'a){id}'])
      expect(
        await c.err('analytics.compare', { channel: 'instagram-fb', account: name }),
      ).toContain(
        `There is no account “${name}” on Instagram. It must be a Business or Creator account.`,
      )
    expect(await c.err('analytics.compare', { channel: 'x', account: 'jack' })).toContain(
      'X does not show apps the accounts of others.',
    )

    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Desk')
    await page.goto(`${s.base}analytics`)
    const part = page.getByRole('region', { name: 'Accounts like yours' })
    const tube = part.locator('.peers', { hasText: 'The @rye-tv' })
    await see(tube, 'Views a post')
    await see(tube.locator('.peer', { hasText: 'The @rye-tv' }), '800')
    // Mastodon shows nobody how often a post was seen.
    await gone(
      part.locator('.peers', { hasText: 'The rye@bread.example' }).getByText('Views a post'),
    )
    await shot(page, 'views-of-others')
    await page.setViewportSize({ width: 390, height: 844 })
    await tube.scrollIntoViewIfNeeded()
    await shot(page, 'views-of-others-phone')
    await page.close()
  })

  test('an agent reads them with the numbers', async () => {
    const { token } = await c.ok('tokens.create', { name: 'Reader', scope: 'read' })
    const read = await mcpClient(s.base, token)('tools/call', {
      name: 'get_analytics',
      arguments: { channel: 'youtube' },
    })
    expect(read.body.result.structuredContent.others).toMatchObject([
      {
        name: 'YouTube',
        accounts: [
          { handle: 'me-tube', mine: true },
          { handle: 'rye-tv', mine: false },
        ],
      },
    ])
  })
})
