// "Comment GUIDE and I send you the link": who says the word gets the answer by itself.
import { beforeAll, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectMastodon,
  mcpClient,
  serverDb,
  signIn,
  until,
  waitForPost,
} from './harness'

openBrowser()

const ANSWER = 'Here it is: https://cafe.com/guide'
let c: Client
let post: any
/** One that answers no word. */
let other: any
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectMastodon(c)
  await c.ok('settings.finishSetup')
  await c.ok('push.saveHook', { url: 'https://ntfy.push.example/word' })
  await c.ok('push.changeHook', { hears: 'news' })
  other = await c.ok('posts.save', { channels: ['bluesky'], text: 'Open today', action: 'now' })
  other = await waitForPost(c, other.id, 'published')
  const { id } = await c.ok('posts.save', {
    channels: ['bluesky', 'x'],
    text: 'Comment GUIDE and I send you the link',
    wordAnswer: { word: ' guide ', answer: ANSWER },
    action: 'now',
  })
  post = await waitForPost(c, id, 'published')
})
let n = 0
/** Someone comments on Bluesky: their conversation in the Inbox. */
async function says(text: string | string[], who = `guest${++n}`) {
  const at = new Date().toISOString()
  const root = post.targets.find((t: any) => t.channelId === 'bluesky').remoteId
  up.state.bskyNotifications = [text].flat().map((text) => ({
    uri: `at://did:plc:${who}/app.bsky.feed.post/r${++n}`,
    cid: `c${who}`,
    reason: 'reply',
    indexedAt: at,
    author: { did: `did:plc:${who}`, handle: `${who}.bsky.social`, displayName: who },
    record: {
      text,
      createdAt: at,
      reply: { root: { uri: root, cid: 'c' }, parent: { uri: root, cid: 'c' } },
    },
  }))
  await c.ok('inbox.sync')
  const both = await Promise.all(
    ['all', 'done'].map(async (filter) => (await c.ok('inbox.threads', { filter })).threads),
  )
  return both.flat().find((x: any) => x.author === who)
}
const thread = (key: string) => c.ok('inbox.thread', { key })
const answers = () =>
  up.find((x) => x.path.endsWith('createRecord') && x.body?.record?.text?.startsWith('Here it is'))
/** What the phone was told, but for the note that it works. */
const pushed = () =>
  up
    .find((x) => x.host === 'ntfy.push.example')
    .map((x) => String.fromCharCode(...Object.values<number>(x.body)))
    .filter((x) => !x.includes('You will hear'))

test('a comment that says the word is answered, and is done with', async () => {
  const t = await says('Guide!')
  await until(async () => (await thread(t.key)).messages.length === 2)
  const now = await thread(t.key)
  expect(now.messages[1]).toMatchObject({ mine: true, text: ANSWER })
  await until(async () => (await thread(t.key)).done)
  expect(answers()).toHaveLength(1)
  expect(answers()[0].body.record.reply.parent.uri).toContain('did:plc:guest1')
  expect((await c.ok('audit.list', { action: 'inbox.*' }))[0]).toMatchObject({
    actor: 'System',
    summary: expect.stringContaining('Replied to guest1 on Bluesky: “Here it is'),
  })
  // Nothing for you to look at.
  expect(pushed()).toEqual([])
})

test('one that says more is answered, and still waits for you', async () => {
  const t = await says('guide please, and do you open on Sundays?')
  await until(async () => (await thread(t.key)).messages.length === 2)
  await Bun.sleep(200)
  expect((await thread(t.key)).done).toBe(false)
  // Also when that came as a second comment.
  const two = await says(['guide', 'Do you open on Sundays?'], 'sunday')
  await until(async () => (await thread(two.key)).messages.length === 3)
  await Bun.sleep(200)
  expect((await thread(two.key)).done).toBe(false)
})

test('each person gets it once, and other comments get nothing', async () => {
  const before = answers().length
  const first = await says('GUIDE', 'ana')
  await until(async () => (await thread(first.key)).messages.length === 2)
  await says('guide guide', 'ana')
  await says(['guide', 'guide'], 'twice')
  await until(async () => answers().length === before + 2)
  const other = await says('What a guidebook')
  await Bun.sleep(400)
  expect((await thread(other.key)).messages).toHaveLength(1)
  expect(answers()).toHaveLength(before + 2)
  // That one is told as ever.
  await until(async () => pushed().some((x) => x.includes('What a guidebook')))
})

test('a busy platform is asked again, and an answer that may be out is not sent twice', async () => {
  const before = answers().length
  const make = 'com.atproto.repo.createRecord'
  up.fail[make] = { status: 429, body: { message: 'Slow down' }, times: 1 }
  const t = await says('guide', 'busy')
  // Not before five minutes have passed.
  const db = serverDb(s)
  const waits = () =>
    db
      .query<{ run_at: number }, []>(
        "SELECT run_at FROM jobs WHERE kind = 'inbox.answer' AND status = 'pending' AND waits = 1",
      )
      .get()
  await until(async () => (waits()?.run_at ?? 0) > Date.now() + 250_000)
  db.run("UPDATE jobs SET run_at = ? WHERE kind = 'inbox.answer' AND status = 'pending'", [
    Date.now(),
  ])
  db.run("DELETE FROM settings WHERE key = 'rest:bluesky'")
  db.close()
  await until(async () => (await thread(t.key)).messages.length === 2)
  expect(answers()).toHaveLength(before + 2)
  // Deleted by who wrote it: nothing to say.
  up.fail[make] = { status: 404, body: { message: 'Not found' }, times: 1 }
  await says('guide', 'shy')
  await until(async () => up.fail[make]?.times === 0)
  await Bun.sleep(200)
  expect(pushed().filter((x) => x.includes('not answered'))).toEqual([])
  up.fail[make] = { status: 502, body: {}, times: 1, done: true }
  await says('guide', 'lost')
  await until(async () =>
    (await c.ok<any[]>('audit.list', { action: 'inbox.*' })).some((a) =>
      a.summary.startsWith('Could not answer lost, who said the word. Bluesky: Not sure'),
    ),
  )
  await until(async () => pushed().some((x) => x.includes('A comment is not answered')))
  expect(answers()).toHaveLength(before + 4)
  // Said again, it still may be out: nothing more is sent.
  await says('guide!', 'lost')
  await Bun.sleep(400)
  expect(answers()).toHaveLength(before + 4)
})

test('it can be stopped, also from the post itself', async () => {
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'write', 'Notebook')
  await page.goto(`${s.base}?post=${post.id}`)
  const dialog = page.getByRole('dialog')
  await see(dialog.getByText(/^Comments that say “guide” on Bluesky get this answer/))
  await shot(page, '06u-word-answered')
  await dialog.getByRole('button', { name: 'Stop', exact: true }).click()
  await see(page.locator('.toast', { hasText: 'Comments are not answered' }))
  await page.close()
  const before = answers().length
  const t = await says('guide')
  await Bun.sleep(400)
  expect((await thread(t.key)).messages).toHaveLength(1)
  expect(answers()).toHaveLength(before)
  expect(errors).toEqual([])
})

test('it can be turned on for a post that is out, also for the comments that wait', async () => {
  const waits = await says('Guide?', 'late')
  // Whom you answered yourself needs no other.
  const mine = await says('Guide please', 'served')
  await c.ok('inbox.reply', { key: mine.key, text: 'I sent it by mail' })
  // Nor who is hidden.
  const rude = await says('Guide, you fools', 'rude')
  const [{ id }] = (await thread(rude.key)).messages
  await c.ok('inbox.hide', { id, on: true })
  const before = answers().length
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'write', 'Tablet')
  await page.goto(`${s.base}?post=${post.id}`)
  const dialog = page.getByRole('dialog')
  await shot(page, 'word-answer-off')
  await dialog.getByRole('button', { name: 'Auto-answer', exact: true }).click()
  await dialog.getByLabel('Word to answer').fill('guide')
  await dialog.getByLabel('Answer to the word').fill('a'.repeat(301))
  await dialog.getByRole('button', { name: 'Turn on' }).click()
  await see(dialog.getByText('The answer to the word is 1 character too long for Bluesky.'))
  await dialog.getByLabel('Answer to the word').fill(ANSWER)
  await shot(page, 'word-answer-on')
  await dialog.getByRole('button', { name: 'Turn on' }).click()
  // Of the tests before, two did not get it. Who had it, or may have it, gets no other.
  await see(page.locator('.toast', { hasText: 'On: 3 comments answered now' }))
  await until(async () => (await thread(waits.key)).messages.length === 2)
  await until(async () => answers().length === before + 3)
  // Its words can change. Who had the one before gets no other.
  await dialog.getByRole('button', { name: 'Change', exact: true }).click()
  await dialog.getByLabel('Answer to the word').fill(`${ANSWER}-2`)
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await gone(dialog.getByRole('button', { name: 'Save', exact: true }))
  await see(dialog.getByText(`${ANSWER}-2`))
  await says('guide', 'later')
  await until(async () => answers().at(-1)?.body.record.text.endsWith('-2'))
  expect(answers()).toHaveLength(before + 4)
  // None of them, old or new, counts as how long people wait for you.
  expect((await c.ok('analytics.report', { days: 7 })).answers).toBeNull()
  expect((await c.ok('posts.get', { id: other.id })).wordAnswer).toBeNull()
  const [last] = await c.ok('audit.list', { action: 'post.answer.on' })
  expect(last.summary).toStartWith('Comments that say “guide” under “Comment GUIDE')
  const draft = await c.ok('posts.save', { channels: ['bluesky'], text: 'Later', action: 'draft' })
  const wordAnswer = { word: 'guide', answer: ANSWER }
  expect(await c.err('posts.answerWord', { id: draft.id, wordAnswer })).toContain('on no channel')
  expect(errors).toEqual([])
  await page.close()
})

test('the wordings of an answer take turns, so that not everyone gets the same words', async () => {
  const all = ['Here it is', 'Here it is, enjoy', 'Here it is for you']
  const [answer, ...others] = all
  const before = answers().length
  await c.ok('posts.answerWord', {
    id: post.id,
    wordAnswer: { word: 'guide', answer, others: [...others, ' '] },
  })
  for (const who of ['one', 'two', 'three']) {
    const t = await says('guide', who)
    await until(async () => (await thread(t.key)).messages.length === 2)
  }
  const sent = answers().slice(before)
  expect(new Set(sent.map((x) => x.body.record.text))).toEqual(new Set(all))
  const long = { word: 'guide', answer, others: ['a'.repeat(301)] }
  expect(await c.err('posts.answerWord', { id: post.id, wordAnswer: long })).toContain(
    '1 character too long',
  )
})

test('a word with accents is also found in comments of people who leave them all out', async () => {
  const wordAnswer = { word: 'giá', answer: 'Here it is: 20k' }
  await c.ok('posts.answerWord', { id: post.id, wordAnswer })
  for (const text of ['“gia” bao nhieu shop oi', 'GIÁ?', 'cho hỏi gia\u0301 với']) {
    const t = await says(text)
    await until(async () => (await thread(t.key)).messages.length === 2)
  }
  // Who does write them means another word.
  const family = await says('gia đình mình thích lắm')
  await Bun.sleep(300)
  expect((await thread(family.key)).messages).toHaveLength(1)
})

test('the composer offers it where comments can be answered for free', async () => {
  const looks = (id: string, minutes: number) => c.ok('channels.setInboxEvery', { id, minutes })
  await looks('facebook', 180)
  await looks('bluesky', 0)
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
  await login(page, 'write', 'Desk')
  await page.getByRole('button', { name: 'New post', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Post text').fill('Say BREAD')
  await dialog.getByRole('button', { name: 'More options' }).click()
  await dialog.getByRole('button', { name: 'Auto-answer', exact: true }).click()
  await dialog.getByLabel('Word to answer').fill('BREAD')
  await see(dialog.getByText(/Not on .*, where each answer costs up to \$0\.20\./))
  await see(dialog.getByText(/On Facebook that can take up to 3 hours: .* On Bluesky it does not/))
  // Without its answer it cannot be saved.
  await dialog.getByRole('button', { name: 'Save draft' }).click()
  await see(page.getByText('Write the answer first.').first())
  await dialog.getByLabel('Answer to the word').fill('The recipe')
  await dialog.getByRole('button', { name: 'Another wording' }).click()
  await dialog.getByLabel('Other wording 1').fill('Here you go')
  await shot(page, '06t-answer-a-word')
  await dialog.getByRole('button', { name: 'Save draft' }).click()
  await gone(dialog)
  const drafts = await c.ok<any[]>('posts.list', { status: ['draft'] })
  const draft = drafts.find((p) => p.text === 'Say BREAD')
  expect(draft.wordAnswer).toEqual({
    word: 'BREAD',
    answer: 'The recipe',
    others: ['Here you go'],
  })
  const { link } = await c.ok('posts.share', { id: draft.id, on: true })
  // Another word is another post to agree to.
  const wordAnswer = { word: 'RYE', answer: 'The recipe', others: ['Here you go'] }
  const now = { id: draft.id, channels: draft.channels, text: draft.text, action: 'draft' }
  const changed = await c.ok('posts.save', { ...now, wordAnswer })
  expect(changed.version).not.toBe(draft.version)
  await page.goto(link)
  await see(
    page.getByText('Comments that say “RYE” get this answer: “The recipe” or “Here you go”'),
  )
  for (const id of ['facebook', 'bluesky']) await looks(id, 5)
  await page.close()
})

test('it says what cannot be, and an AI agent can set it', async () => {
  const save = (more: object) =>
    c.err('posts.save', { channels: ['bluesky'], text: 'Hello', action: 'now', ...more })
  const wordAnswer = { word: 'guide', answer: ANSWER }
  expect(await save({ wordAnswer, channels: ['x'] })).toContain('cannot be answered by themselves')
  expect(await save({ wordAnswer: { word: 'guide', answer: 'a'.repeat(301) } })).toContain(
    'The answer to the word is 1 character too long',
  )
  // Emoji of many bytes.
  expect(await save({ wordAnswer: { word: 'guide', answer: '👨‍👩‍👧‍👦'.repeat(200) } })).toContain(
    'The answer to the word is 5000 bytes',
  )
  expect(await save({ wordAnswer: { word: ' ', answer: 'a' } })).toContain('Which word')
  const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
  const agent = mcpClient(s.base, token)
  const tool = async (name: string, args: object) =>
    JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
  const draft = await tool('create_draft', {
    channels: ['bluesky'],
    text: 'Say guide',
    answer_word: wordAnswer,
  })
  expect(draft.answer_word).toEqual(wordAnswer)
  const all = await tool('list_channels', {})
  expect(all.find((x: any) => x.id === 'bluesky').options).toContain('answer_word')
  expect(all.find((x: any) => x.id === 'x').options).not.toContain('answer_word')
})
