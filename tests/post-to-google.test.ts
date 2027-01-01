// Updates for a business on Google, through a Zernio account, and answers to its reviews.
import { beforeAll, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectZernio,
  mcpClient,
  photo,
  serverDb,
  signIn,
  until,
  upload,
  uploadMp4,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
const channels = ['zernio-google']
beforeAll(async () => {
  up.state.zAccounts.push({
    ...up.state.zAccounts[0],
    id: 'zg1',
    platform: 'googlebusiness',
    username: null,
    displayName: 'The Corner Bakery',
  })
  c = await signIn(s, 'full', 'Laptop')
  await connectZernio(c, channels[0])
  await c.ok('settings.finishSetup')
})
/** Posts now, and gives what Zernio was sent. */
const send = async (post: object) => {
  up.clear()
  const { id } = await c.ok('posts.save', { channels, action: 'now', ...post })
  await waitForPost(c, id, 'published')
  const [{ body }] = up.find((x) => x.path === '/v2/posts' && x.method === 'POST')
  return { id, body, options: body.platforms[0].platformOptions }
}
const bread = () => upload(c, photo(800, 600, false, true), 'bread.png', 'Bread')

test('an update goes out with its photo, and its link as a button', async () => {
  const { id: photoId } = await bread()
  const { id, body, options } = await send({
    text: 'Fresh rye all week.\nhttps://bakery.example/rye',
    media: [{ id: photoId }],
  })
  expect(body.content).toBe('Fresh rye all week.')
  expect(body.mediaItems).toHaveLength(1)
  expect(options).toEqual({
    callToAction: { type: 'LEARN_MORE', url: 'https://bakery.example/rye' },
  })
  // Its words can change once it is out, and it can be taken down.
  await c.ok('posts.reword', {
    id,
    channels,
    text: 'Fresh rye until Friday.\nhttps://bakery.example/rye',
  })
  await until(async () => up.state.edits.at(-1)?.text === 'Fresh rye until Friday.')
  await c.ok('posts.remove', { id })
  await until(async () => up.find((x) => x.path.endsWith('/platform-deletions')).length === 1)

  // Words alone do too.
  const plain = await send({ text: 'Closed on Monday.' })
  expect(plain.body).toMatchObject({ content: 'Closed on Monday.' })
  expect(plain.options).toBeUndefined()
  // A link alone is said and is the button, as Google takes no post without words or a photo.
  const link = await send({ text: 'https://bakery.example/rye' })
  expect(link.body.content).toBe('https://bakery.example/rye')
})

test('the button can say something else, or call the business', async () => {
  const link = 'https://bakery.example/order'
  const order = await send({ text: `Cakes for Sunday ${link}`, button: 'order' })
  expect(order.options).toEqual({ callToAction: { type: 'ORDER', url: link } })
  // It calls: the link stays in the words.
  const call = await send({ text: `Ask us ${link}`, button: 'call' })
  expect(call.body.content).toBe(`Ask us ${link}`)
  expect(call.options).toEqual({ callToAction: { type: 'CALL' } })
  expect(
    await c.err('posts.save', { channels, text: 'Cakes', button: 'book', action: 'now' }),
  ).toContain('“Book” on Google Business via Zernio needs a link')
  // An AI assistant picks it too.
  const { token } = await c.ok('tokens.create', { name: 'Helper', scope: 'draft' })
  const { body } = await mcpClient(s.base, token)('tools/call', {
    name: 'create_draft',
    arguments: { channels, text: `Tables free ${link}`, google_button: 'book' },
  })
  expect(JSON.parse(body.result.content[0].text).google_button).toBe('book')
})

test('an event has its title and days, an offer its code and terms', async () => {
  const on = (days: number) => new Date(Date.now() + days * 86400_000).toISOString().slice(0, 10)
  const day = (iso: string) => {
    const [year, month, date] = iso.split('-').map(Number)
    return { year, month, day: date }
  }
  const link = 'https://bakery.example/fair'
  const event = { title: ' Bread fair ', from: on(3), start: '09:00', to: on(4), end: '17:30' }
  const fair = await send({ text: `Taste them all. ${link}`, event })
  expect(fair.body.content).toBe('Taste them all.')
  expect(fair.options).toEqual({
    topicType: 'EVENT',
    event: {
      title: 'Bread fair',
      schedule: {
        startDate: day(on(3)),
        startTime: { hours: 9, minutes: 0 },
        endDate: day(on(4)),
        endTime: { hours: 17, minutes: 30 },
      },
    },
    callToAction: { type: 'LEARN_MORE', url: link },
  })
  // On one day without times, it is the whole day.
  const one = await send({ text: 'Come by.', event: { title: 'Open day', from: on(2), to: on(2) } })
  expect(one.options.event.schedule).toMatchObject({
    startTime: { hours: 0, minutes: 0 },
    endTime: { hours: 23, minutes: 59 },
  })
  const deal = { title: 'Rye week', from: on(0), to: on(7), offer: true, code: 'RYE20' }
  const offer = await send({ text: `A fifth off. ${link}`, event: { ...deal, terms: 'One each.' } })
  expect(offer.options).toEqual({
    topicType: 'OFFER',
    event: { title: 'Rye week', schedule: { startDate: day(on(0)), endDate: day(on(7)) } },
    offer: { couponCode: 'RYE20', redeemOnlineUrl: link, termsConditions: 'One each.' },
  })

  // Once it is over, its words can still be put right.
  const db = serverDb(s)
  db.run('UPDATE posts SET event = json_set(event, ?, ?, ?, ?) WHERE id = ?', [
    '$.from',
    on(-9),
    '$.to',
    on(-8),
    offer.id,
  ])
  db.close()
  await c.ok('posts.reword', { id: offer.id, channels, text: `A quarter off. ${link}` })
  await until(async () => up.state.edits.at(-1)?.text === 'A quarter off.')

  // What is wrong with one is said before.
  const why = (changed: object, post = {}) =>
    c.err('posts.save', {
      channels,
      text: `Rye ${link}`,
      event: { ...deal, ...changed },
      action: 'now',
      ...post,
    })
  expect(await why({ title: '', offer: false })).toContain('Give the event on Google a title')
  expect(await why({ title: 'x'.repeat(60) })).toContain('2 characters too long for Google')
  expect(await why({ to: '' })).toContain('a first and a last day')
  expect(await why({ start: '09:00' })).toContain('both times, or none')
  expect(await why({ start: '09:00', end: '25:00' })).toContain('both times, or none')
  const backwards = { to: on(0), start: '17:00', end: '09:00' }
  expect(await why(backwards)).toContain('ends before it starts')
  expect(await why({ from: on(9) })).toContain('ends before it starts')
  expect(await why({ from: on(-9), to: on(-8) })).toContain('is over before the post goes out')
  // It is over today, or by the next free time in the queue.
  const over = { from: on(-1), to: on(0), start: '09:00', end: '00:00' }
  expect(await why(over)).toContain('is over before the post goes out')
  await c.ok('channels.setPostingTimes', { id: channels[0], times: ['00:00'] })
  const today = { to: on(0) }
  expect(await why(today, { action: 'queue' })).toContain('is over before the post goes out')
  expect(await why({}, { button: 'book' })).toContain('has its own button. Take “Book” off')
  expect(await why({}, { repeat: 'day' })).toContain('Let the post repeat until then at most')
  // An AI assistant writes one too.
  const { token } = await c.ok('tokens.create', { name: 'Host', scope: 'draft' })
  const { body } = await mcpClient(s.base, token)('tools/call', {
    name: 'create_draft',
    arguments: { channels, text: 'Taste them all.', google_event: event },
  })
  expect(JSON.parse(body.result.content[0].text).google_event).toMatchObject({
    title: 'Bread fair',
    offer: false,
  })
})

test('what Google does not take is said before the post is due', async () => {
  const { id: small } = await upload(c, photo(300, 200, false, true), 'small.png', 'Small')
  const { id: clip } = await uploadMp4(c)
  const why = (id: string) =>
    c.err('posts.save', { channels, text: 'Rye', media: [{ id }], action: 'now' })
  expect(await why(small)).toContain('takes images from 400 × 300 up')
  expect(await why(clip)).toContain('takes no videos')
})

test('a phone number, an email address or a link to social media may cost you the post', async () => {
  const text = 'Call (555) 123-4567 or write to hi@bakery.com'
  const { id } = await c.ok('posts.save', { channels, text, action: 'draft' })
  const page = track(await browser.newPage())
  await login(page, 'full', 'Desk')
  await page.goto(`${s.base}?post=${id}`)
  const note = page.locator('.link-cost')
  await see(note, 'may take down a post with a phone number and an email address.')
  await see(note, 'To show your number, pick “Call now”')
  await shot(page, 'google-phone-number')
  const words = page.locator('#cm-text')
  await words.fill('See us on www.instagram.com/bakery')
  await see(note, 'may take down a post with a link to social media.')
  await words.fill('Rye at 10.500.000 on https://netflix.com')
  await gone(note)
  expect(errors).toEqual([])
  await page.close()

  const { token } = await c.ok('tokens.create', { name: 'Helper', scope: 'draft' })
  const { body } = await mcpClient(s.base, token)('tools/call', {
    name: 'create_draft',
    arguments: { channels, text },
  })
  const { notes } = JSON.parse(body.result.content[0].text)
  expect(notes.join(' ')).toContain('may take down a post with a phone number')
})

test('reviews are in the inbox, each with one answer', async () => {
  const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString()
  const review = (id: string, rating: number, text: string | null, hours: number) => ({
    id: `zg1:${id}`,
    platform: 'googlebusiness',
    rating,
    text,
    createdAt: ago(hours),
    updatedAt: ago(hours),
    reviewer: { id: null, name: `${id} Guest`, profileImage: null, isAnonymous: false },
    hasReply: false,
    reply: null as null | { text: string; updatedAt: string },
  })
  const old = review('Old', 1, 'Years ago', 9000)
  // Answered today on Google itself, long after it was written.
  old.reply = { text: 'Come again', updatedAt: ago(1) }
  const thanked = review('Tom', 4, null, 5)
  thanked.reply = { text: 'Thank you, Tom', updatedAt: ago(2) }
  up.state.zReviews = [old, thanked, review('Ana', 5, 'The best rye in town', 3)]

  // It reads them by itself too, a while after it starts.
  expect(await c.ok('inbox.sync')).toMatchObject({ failed: [], off: [] })
  const page = track(await browser.newPage())
  await login(page, 'write', 'Till')
  await page.goto(`${s.base}inbox`)
  await see(page.getByText('★★★★★ The best rye in town'))
  const list = async () => (await c.ok('inbox.threads', {})).threads
  expect((await list()).map((x: any) => x.author).toSorted()).toEqual(['Ana Guest', 'Tom Guest'])
  const tom = (await list()).find((x: any) => x.author === 'Tom Guest')
  const said = (await c.ok('inbox.thread', { key: tom.key })).messages
  expect(said.map((m: any) => m.text)).toEqual(['★★★★☆', 'Thank you, Tom'])

  await page.getByText('★★★★★ The best rye in town').first().click()
  await page.getByRole('textbox', { name: /reply/i }).fill('See you soon, Ana')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await until(async () => up.state.zReviews[2].reply?.text === 'See you soon, Ana')
  await shot(page, 'google-review')
  // A second answer would take the place of the first.
  const { key } = (await list()).find((x: any) => x.author === 'Ana Guest')
  await until(async () =>
    (await c.err('inbox.reply', { key, text: 'And again' })).includes('one answer to a review'),
  )
  const { messages } = await c.ok('inbox.thread', { key })
  await c.ok('inbox.removeReply', { id: messages.at(-1).id })
  expect(up.state.zReviews[2].reply).toBeNull()
  await c.ok('inbox.reply', { key, text: 'And again' })
  expect(up.state.zReviews[2].reply.text).toBe('And again')
  // Its author took the review back: the answer went with it.
  up.state.zReviews.pop()
  const { messages: now } = await c.ok('inbox.thread', { key })
  await c.ok('inbox.removeReply', { id: now.at(-1).id })
  expect((await c.ok('inbox.thread', { key })).messages).toHaveLength(1)
  expect(errors).toEqual([])
  await page.close()
})

test('the composer shows the update with its button', async () => {
  const { id: photoId } = await bread()
  const text = 'Fresh rye all week. https://bakery.example/rye'
  const { id } = await c.ok('posts.save', {
    channels,
    text,
    media: [{ id: photoId }],
    action: 'draft',
  })
  const page = track(await browser.newPage())
  await login(page, 'full', 'Desk')
  await page.goto(`${s.base}?post=${id}`)
  const look = page.locator('.pv-p-google')
  await see(look, 'Learn more')
  await see(look, 'Leads to bakery.example/rye')
  await page.getByRole('button', { name: 'More options' }).click()
  await page.getByRole('button', { name: 'Button on Google' }).click()
  await page.locator('#x-button select').selectOption('Order online')
  await see(look, 'Order online')
  await page.getByRole('button', { name: 'Event or offer on Google' }).click()
  await page.getByLabel('Title', { exact: true }).fill('Bread fair')
  await page.getByLabel('First day').fill('2099-05-15')
  await page.getByLabel('From (optional)').fill('09:00')
  await page.getByLabel('Last day').fill('2099-05-16')
  await page.getByLabel('Until (optional)').fill('17:30')
  await see(look, 'May 15, 2099, 9:00 AM to May 16, 2099, 5:30 PM')
  await shot(page, 'google-in-the-composer')
  await page.getByRole('button', { name: 'Save draft' }).click()
  await until(async () => (await c.ok('posts.get', { id })).button === 'order')
  expect((await c.ok('posts.get', { id })).event).toMatchObject({ title: 'Bread fair' })
  await gone(look)
  // An offer has a code.
  await page.goto(`${s.base}?post=${id}`)
  // It leads to the link, whatever the button was before.
  await page.locator('#x-button select').selectOption('Call now')
  await page.getByRole('button', { name: 'Offer', exact: true }).click()
  await see(look, 'Leads to bakery.example/rye')
  await page.getByLabel('Code (optional)').fill('RYE20')
  await see(look, 'Code: RYE20')
  await see(look, 'View offer')
  await shot(page, 'google-offer')
  expect(errors).toEqual([])
  await page.close()
})
