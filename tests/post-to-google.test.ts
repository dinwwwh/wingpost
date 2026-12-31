// Updates for a business on Google, through a Zernio account, and answers to its reviews.
import { beforeAll, expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectZernio,
  mcpClient,
  photo,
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

test('what Google does not take is said before the post is due', async () => {
  const { id: small } = await upload(c, photo(300, 200, false, true), 'small.png', 'Small')
  const { id: clip } = await uploadMp4(c)
  const why = (id: string) =>
    c.err('posts.save', { channels, text: 'Rye', media: [{ id }], action: 'now' })
  expect(await why(small)).toContain('takes images from 400 × 300 up')
  expect(await why(clip)).toContain('takes no videos')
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

  expect(await c.ok('inbox.sync')).toEqual({ added: 2, failed: [], off: [] })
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
  expect(await c.err('inbox.reply', { key, text: 'And again' })).toContain('one answer to a review')
  const { messages } = await c.ok('inbox.thread', { key })
  await c.ok('inbox.removeReply', { id: messages.at(-1).id })
  expect(up.state.zReviews[2].reply).toBeNull()
  await c.ok('inbox.reply', { key, text: 'And again' })
  expect(up.state.zReviews[2].reply.text).toBe('And again')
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
  await shot(page, 'google-in-the-composer')
  await page.getByRole('button', { name: 'Save draft' }).click()
  await until(async () => (await c.ok('posts.get', { id })).button === 'order')
  expect(errors).toEqual([])
  await page.close()
})
