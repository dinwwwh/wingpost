// People speak of you without naming your account: their posts are found by words you pick.
import { describe, expect, test } from 'bun:test'

import { nsecEncode } from 'nostr-tools/nip19'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectMastodon,
  connectTumblr,
  mcpClient,
  serverDb,
  signIn,
  until,
} from './harness'
import { nostrKey } from './upstream'

openBrowser()

let c: Client
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
const DAY = 24 * 60
const NAMES: Record<string, string> = { me: 'me.bsky.social', work: 'work.bsky.social' }
/** A post on Bluesky by `who`, whose server tells the time it came `minutes` ago. */
const said = (who: string, text: string, minutes: number, more = {}) => ({
  uri: `at://did:plc:${who}/app.bsky.feed.post/${who}${minutes}`,
  cid: `cid-${who}`,
  author: { did: `did:plc:${who}`, handle: NAMES[who] ?? `${who}.example`, displayName: who },
  record: { $type: 'app.bsky.feed.post', text },
  indexedAt: ago(minutes),
  ...more,
})
const talks = async () => (await c.ok('inbox.threads', {})).threads as any[]
const from = async (who: string) => (await talks()).find((x) => x.author === who)

describe('posts about you', () => {
  test('a post with your name in it comes to the Inbox, where you answer it', async () => {
    c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await connectMastodon(c)
    await c.ok('settings.finishSetup')
    up.state.bskyPosts = [
      said('ann', 'The rye at Rye & Salt is the best in town', 2 * DAY),
      said('old', 'Rye & Salt opened today', 9 * DAY),
      // Yours are not news to you.
      said('me', 'Rye & Salt is open', 60),
      said('bob', 'Just some bread', 60),
    ]
    up.state.mastoTagged['RyeSalt'] = [
      {
        id: '880',
        url: 'https://social.example/@cy/880',
        created_at: ago(30),
        content: '<p>Lunch at #RyeSalt</p>',
        account: { id: '77', username: 'cy', acct: 'cy', display_name: 'Cy' },
        visibility: 'public',
      },
    ]
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/inbox`)
    await page.getByLabel('Words to watch for').fill('Rye & Salt')
    await page.getByLabel('Words to watch for').scrollIntoViewIfNeeded()
    await shot(page, 'words-to-watch')
    await page.getByRole('button', { name: 'Save words' }).click()
    await see(page.locator('.toast'), 'Saved. Posts of the last week come in a moment')
    await until(async () => (await talks()).length === 2)
    await page.goto(`${s.base}inbox`)
    const row = page.locator('.th', { hasText: 'best in town' })
    await see(row, 'Has “Rye & Salt”')
    await row.click()
    await see(page.getByText('Found by your word “Rye & Salt”. They did not write to you.'))
    // It is not under a post of yours, so it is not yours to hide.
    expect(await page.getByRole('button', { name: 'Hide', exact: true }).count()).toBe(0)
    await shot(page, 'found-post')
    const box = page.getByLabel('Reply')
    await box.fill('Thank you, Ann!')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await until(
      async () =>
        up.find(
          (x) =>
            x.path.endsWith('createRecord') &&
            x.body.record.text === 'Thank you, Ann!' &&
            x.body.record.reply.parent.uri.startsWith('at://did:plc:ann/'),
        ).length === 1,
    )
    expect(errors).toEqual([])
    await page.close()
  })

  test('later posts come with the next check, each once', async () => {
    up.state.bskyPosts.unshift(said('dee', 'Is Rye & Salt open on Sunday?', 0))
    const { added } = await c.ok('inbox.sync')
    expect(added).toBe(1)
    expect(await from('dee')).toMatchObject({ foundBy: 'Rye & Salt', unread: true })
    expect((await c.ok('inbox.sync')).added).toBe(0)
    // Only what is new is asked for.
    const since = up.find((x) => x.path.endsWith('searchPosts')).at(-1)!.query.since
    expect(Date.now() - Date.parse(since)).toBeLessThan(3600_000)
  })

  test('one that also names your account is a mention, not a find', async () => {
    const post = said('eve', 'Lunch at Rye & Salt with @me.bsky.social', 0)
    up.state.bskyPosts.unshift(post)
    up.state.bskyNotifications = [{ ...post, reason: 'mention' }]
    await c.ok('inbox.sync')
    expect(await from('eve')).toMatchObject({ foundBy: null })
  })

  test('with two accounts there, each post comes once, and none of your own', async () => {
    const { id } = await c.ok('channels.add', { platform: 'bluesky' })
    const keys = { handle: 'work.bsky.social', appPassword: 'app-pass-1234' }
    await c.ok('channels.saveKeys', { id, keys })
    await c.ok('channels.test', { id })
    up.state.bskyNotifications = []
    up.state.bskyPosts = [said('hal', 'Rye & Salt at noon', 0), said('work', 'We at Rye & Salt', 0)]
    expect((await c.ok('inbox.sync')).added).toBe(1)
    expect((await talks()).filter((x) => x.author === 'hal')).toHaveLength(1)
    await c.ok('channels.remove', { id })
  })

  test('once they answer you, it is a conversation like any other', async () => {
    // It may have come in on the account just removed, and have gone with it.
    up.state.bskyPosts = [said('hal', 'Rye & Salt at noon', 0)]
    await c.ok('inbox.sync')
    const hal = await from('hal')
    await c.ok('inbox.reply', { key: hal.key, text: 'See you then!' })
    const db = serverDb(s)
    const { remote_id: uri } = db
      .query("SELECT remote_id FROM inbox WHERE text = 'See you then!'")
      .get() as { remote_id: string }
    db.close()
    const reply = { root: { uri: up.state.bskyPosts[0].uri }, parent: { uri } }
    const again = said('hal', 'Table for two?', 0)
    up.state.bskyNotifications = [
      {
        ...again,
        uri: again.uri + 'b',
        reason: 'reply',
        record: { ...again.record, reply },
      },
    ]
    await c.ok('inbox.sync')
    expect(await from('hal')).toMatchObject({ foundBy: null, count: 3 })
  })

  test('when a search fails, replies still come, and the next check makes up for it', async () => {
    up.fail['searchPosts'] = { status: 502, body: {} }
    up.state.bskyPosts.unshift(said('fay', 'Rye & Salt again', 0))
    up.state.bskyNotifications = [said('gus', 'Hello', 0, { reason: 'mention' })]
    expect((await c.ok('inbox.sync')).failed).toEqual([])
    expect(up.fail['searchPosts'].times).toBe(0)
    expect(await from('gus')).toBeDefined()
    expect(await from('fay')).toBeUndefined()
    await c.ok('inbox.sync')
    expect(await from('fay')).toBeDefined()
  })

  test('on Tumblr and Nostr they are found by hashtag too', async () => {
    await connectTumblr(c)
    await c.ok('channels.add', { platform: 'nostr' })
    await c.ok('channels.saveKeys', {
      id: 'nostr',
      keys: { privateKey: nsecEncode(nostrKey('ana')) },
    })
    await c.ok('channels.test', { id: 'nostr' })
    const post = (blog_name: string, minutes: number) => ({
      id_string: `70${minutes}`,
      blog_name,
      timestamp: Math.floor(Date.now() / 1000) - minutes * 60,
      post_url: `https://www.tumblr.com/${blog_name}/70${minutes}`,
      content: [{ type: 'text', text: 'Best rye in town' }],
    })
    up.state.tb.tagged['RyeSalt'] = [post('ivy', 1), post('breads', 2), post('jo', 9 * DAY)]
    up.state.nostr.say('kim', 1, 'Breakfast at #RyeSalt', [['t', 'ryesalt']])
    up.state.nostr.say('ana', 1, 'We are open #RyeSalt', [['t', 'ryesalt']])
    up.state.nostr.say('lea', 1, 'Something else #bread', [['t', 'bread']])
    await c.ok('inbox.sync')
    const on = async (id: string) =>
      (await talks())
        .filter((x) => x.channelId === id)
        .map((x) => [x.snippet, x.foundBy, x.onlyThere])
    expect(await on('tumblr')).toEqual([['Best rye in town', 'Rye & Salt', true]])
    expect(await on('nostr')).toEqual([['Breakfast at #RyeSalt', 'Rye & Salt', false]])
  })

  test('an agent sees that they did not write to you', async () => {
    const { token } = await c.ok('tokens.create', { name: 'Reader', scope: 'read' })
    const { body } = await mcpClient(s.base, token)('tools/call', {
      name: 'read_inbox',
      arguments: {},
    })
    const all = JSON.stringify(body.result.structuredContent)
    expect(all).toContain('"found_by_word":"Rye & Salt"')
  })

  test('up to five words, and none when you empty the field', async () => {
    const many = ['a1', 'b1', 'c1', 'd1', 'e1', 'f1']
    expect(await c.err('inbox.setWatching', many)).toContain('Up to 5 words.')
    expect(await c.err('inbox.setWatching', ['&!'])).toContain('needs a letter or a number')
    const asked = () => up.find((x) => x.path.endsWith('searchPosts')).length
    const first = asked()
    expect(await c.ok('inbox.setWatching', [' Rye ', 'Rye', ''])).toEqual(['Rye'])
    // It looks at once, on its own.
    await until(async () => asked() > first)
    expect(await c.ok('inbox.setWatching', [])).toEqual([])
    const before = asked()
    await c.ok('inbox.sync')
    expect(asked()).toBe(before)
    const [last] = await c.ok('audit.list', { action: 'settings.inbox' })
    expect(JSON.stringify(last)).toContain('Stopped watching for words')
  })
})
