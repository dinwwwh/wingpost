// Someone's post that tags your account on Instagram or Facebook, such as a guest's photo.
import { beforeAll, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, connectAll, connectInstagramFb, mcpClient, signIn } from './harness'

openBrowser()

let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectInstagramFb(c)
  await c.ok('settings.finishSetup')
})
const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString()
const list = async () => (await c.ok('inbox.threads', {})).threads
const photo = (id: string, username: string, caption: string, hours: number) => ({
  id,
  username,
  caption,
  timestamp: ago(hours),
  media_type: 'IMAGE',
  media_url: 'https://files.example/avatars/photo.png',
  permalink: `https://www.instagram.com/p/${id}/`,
})

test('their posts wait in the Inbox, each once, with a link to answer them there', async () => {
  up.state.igTags = [
    photo('t1', 'guest.ann', 'Best croissants in town', 1),
    photo('t2', 'me.insta', 'Our own', 2),
    photo('t3', 'guest.bob', 'Long ago', 24 * 30),
  ]
  up.state.fbTagged = [
    {
      id: '9_1',
      message: 'Lunch!',
      created_time: ago(3),
      permalink_url: 'https://www.facebook.com/9/posts/1',
    },
  ]
  expect(await c.ok('inbox.sync')).toMatchObject({ added: 2, failed: [] })
  expect(await c.ok('inbox.sync')).toMatchObject({ added: 0, failed: [] })
  expect((await list()).map((t: any) => [t.author, t.snippet])).toEqual([
    ['guest.ann', 'Tagged you in a post: Best croissants in town'],
    ['Someone', 'Tagged you in a post: Lunch!'],
  ])

  const page = track(await browser.newPage({ viewport: { width: 1280, height: 800 } }))
  await login(page, 'write', 'Desk')
  await page.goto(`${s.base}inbox`)
  await page.getByText('Best croissants in town').first().click()
  await see(page.getByText('Instagram lets no app answer a post that tags you.'))
  expect(await page.getByRole('link', { name: 'Answer it there' }).getAttribute('href')).toBe(
    'https://www.instagram.com/p/t1/',
  )
  expect(await page.getByRole('textbox', { name: 'Reply' }).count()).toBe(0)
  expect(await page.getByRole('button', { name: 'Hide', exact: true }).count()).toBe(0)
  await see(page.getByRole('link', { name: 'Photo' }).getByRole('img'))
  await shot(page, 'tagged')
  await page.setViewportSize({ width: 390, height: 800 })
  await shot(page, 'tagged-phone')
  await page.close()
})

test('an AI assistant hears that it cannot answer them', async () => {
  const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'write' })
  const call = mcpClient(s.base, token)
  const read = await call('tools/call', { name: 'read_inbox', arguments: {} })
  const [t] = JSON.parse(read.body.result.content[0].text).items
  expect(t.answer_only_in_its_app).toBe(true)
  const { thread_key, last_read } = t
  const said = await call('tools/call', {
    name: 'reply_to_comment',
    arguments: { thread_key, last_read, text: 'Thank you!' },
  })
  expect(said.body.result.content[0].text).toContain('lets no app answer a post that tags you')
})

test('when Meta is away for a moment, they are read at the next check', async () => {
  up.state.igTags = [photo('t4', 'guest.cy', 'Brunch', 0)]
  up.fail['graph.facebook.com/v25.0/99/tags'] = { status: 503, body: {} }
  const first = await c.ok('inbox.sync')
  expect(first).toMatchObject({ added: 0 })
  expect(first.failed).toHaveLength(1)
  expect(await c.ok('inbox.sync')).toMatchObject({ added: 1, failed: [] })
})

test('a post on a later page is found too', async () => {
  const lunch = (n: number) => ({ id: `9_p${n}`, message: `Lunch ${n}`, created_time: ago(n) })
  up.state.fbTagged = [lunch(1), lunch(2), lunch(3)]
  up.state.tagsAPage = 2
  expect(await c.ok('inbox.sync')).toMatchObject({ added: 3, failed: [] })
  up.state.tagsAPage = 50
})

test('comments still arrive when the app may not read who tags you', async () => {
  up.fail['graph.facebook.com/v25.0/99/tags'] = {
    status: 400,
    body: { error: { message: 'Unsupported get request', code: 100 } },
  }
  up.state.igFbPosts = ['igm1']
  up.state.igComments.igm1 = [
    { id: 'c1', username: 'bea', text: 'Open today?', timestamp: ago(0) } as any,
  ]
  expect(await c.ok('inbox.sync')).toMatchObject({ added: 1, failed: [] })
  // Refused once, it is not asked at every check.
  up.clear()
  await c.ok('inbox.sync')
  expect(up.find((x) => x.path.endsWith('/99/tags'))).toEqual([])
  expect(up.find((x) => x.path.endsWith('/555/tagged'))).toHaveLength(1)
})
