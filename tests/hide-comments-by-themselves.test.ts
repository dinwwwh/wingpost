// Comments with a phone number, a link or a word of yours are hidden from others as they come in.
import { beforeAll, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, connectAll, signIn, until, waitForPost } from './harness'

openBrowser()

let c: Client
let root: string
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  await c.ok('push.saveHook', { url: 'https://ntfy.push.example/hide' })
  const { id } = await c.ok('posts.save', { channels: ['bluesky'], text: 'Cake', action: 'now' })
  root = (await waitForPost(c, id, 'published')).targets[0].remoteId
})
let n = 0
/** Someone comments: what the Inbox then has of it, once nothing more is to be done. */
async function says(text: string) {
  const who = `guest${++n}`
  const at = new Date().toISOString()
  up.state.bskyNotifications = [
    {
      uri: `at://did:plc:${who}/app.bsky.feed.post/r1`,
      cid: `c${who}`,
      reason: 'reply',
      indexedAt: at,
      author: { did: `did:plc:${who}`, handle: `${who}.bsky.social`, displayName: who },
      record: {
        text,
        createdAt: at,
        reply: { root: { uri: root, cid: 'c' }, parent: { uri: root, cid: 'c' } },
      },
    },
  ]
  await c.ok('inbox.sync')
  const { threads } = await c.ok('inbox.threads', { filter: 'all' })
  return threads.find((x: any) => x.author === who)
}
const comment = async (key: string) => (await c.ok('inbox.thread', { key })).messages[0]
const hidden = () => up.state.bskyGates.at(-1)?.value.hiddenReplies ?? []

test('nothing is hidden until you ask for it', async () => {
  const t = await says('Call me: 0912 345 678')
  await Bun.sleep(300)
  expect(await comment(t.key)).toMatchObject({ hidden: false })
  expect(hidden()).toHaveLength(0)
})

test('a comment with a phone number is hidden from others, and still waits for your answer', async () => {
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'full', 'Desk')
  await page.goto(`${s.base}inbox`)
  await page.getByRole('link', { name: 'Hide or find by words' }).click()
  const card = page.locator('.card', { hasText: 'Hide comments for me' })
  // Only the channels you have are named.
  await see(card.getByText(/Works on (X|Facebook|Bluesky)[^.]*\.$/))
  await shot(page, 'inbox-rules')
  await card.getByRole('switch', { name: 'Hide comments with a phone number' }).click()
  await card.getByLabel('Words to hide').fill('Crypto, win a prize,, giá rẻ')
  await card.scrollIntoViewIfNeeded()
  await shot(page, 'hide-comments')
  await card.getByRole('button', { name: 'Save what to hide' }).click()
  await see(page.locator('.toast'), 'Saved for comments to come')

  const t = await says('Do you deliver? 0912.345.678')
  await until(async () => (await comment(t.key)).hidden)
  expect(hidden()).toHaveLength(1)
  const there = await c.ok('inbox.threads', { filter: 'all' })
  expect(there.threads.find((x: any) => x.key === t.key)).toBeTruthy()
  expect((await c.ok('audit.list', { action: 'inbox.*' }))[0]).toMatchObject({
    actor: 'System',
    summary: `Hid a reply from ${t.author} on Bluesky: it has a phone number`,
  })
  await page.goto(`${s.base}inbox?c=${encodeURIComponent(t.key)}`)
  await see(page.getByRole('button', { name: 'Hidden. Show it' }))
  // Shown again by you, it stays so.
  await page.getByRole('button', { name: 'Hidden. Show it' }).click()
  await until(async () => !(await comment(t.key)).hidden)
  await c.ok('inbox.sync')
  await Bun.sleep(300)
  expect((await comment(t.key)).hidden).toBe(false)
  await page.close()
})

test('it knows phone numbers from prices, and your words from others', async () => {
  const hides = [
    '+84 (0)912 345 678',
    '(555) 123-4567',
    'sdt0912345678',
    'CRYPTO!',
    'Giá rẻ nhé',
    '𝗖𝗿𝘆𝗽𝘁𝗼 now',
    '0️⃣9️⃣1️⃣2️⃣3️⃣4️⃣5️⃣6️⃣7️⃣8️⃣',
  ]
  const leaves = ['10.500.000 for 3?', 'On 05/01/2027 at 08:00', 'Cryptography', 'gia re', '12 345']
  const keys: string[] = []
  for (const text of [...hides, ...leaves]) keys.push((await says(text)).key)
  const which = async () => {
    const all = await Promise.all(keys.map(comment))
    return all.flatMap((m) => (m.hidden ? m.text : []))
  }
  await until(async () => (await which()).length >= hides.length)
  expect(await which()).toEqual(hides)
})

test('a comment that gets a phone number later is hidden then', async () => {
  const t = await says('Lovely cake!')
  up.state.bskyNotifications[0].record.text = 'Cheaper at 0987 654 321'
  await c.ok('inbox.sync')
  await until(async () => (await comment(t.key)).hidden)
})

test('you are told of one that could not be hidden', async () => {
  up.fail['com.atproto.repo.putRecord'] = {
    status: 400,
    body: { error: 'InvalidRequest', message: 'No room' },
    times: 4,
  }
  const t = await says('0987 654 321')
  const told = () => up.find((x) => x.path === '/hide').map((x) => new TextDecoder().decode(x.body))
  await until(async () => told().some((x) => x.includes(`Could not hide a reply from ${t.author}`)))
  expect((await c.ok('audit.list', { action: 'inbox.*' }))[0].summary).toContain('No room')
  expect((await comment(t.key)).hidden).toBe(false)
})

test('links are hidden too when you want that, and nothing once it is off', async () => {
  await c.ok('inbox.setHiding', { numbers: false, links: true, words: [] })
  const link = await says('Look at cheap-cakes.example.com')
  await until(async () => (await comment(link.key)).hidden)
  const number = await says('0912 345 678')
  await c.ok('inbox.setHiding', { numbers: false, links: false, words: [] })
  const free = await says('https://cheap.example.com')
  await Bun.sleep(300)
  for (const t of [number, free]) expect((await comment(t.key)).hidden).toBe(false)
  const log = (await c.ok('audit.list', { action: 'settings.*' })).map((e: any) => e.summary)
  expect(log.slice(0, 3)).toEqual([
    'Turned off hiding comments by themselves',
    'Set comments to be hidden by themselves: those with a link',
    'Set comments to be hidden by themselves: those with a phone number and 3 words',
  ])
})
