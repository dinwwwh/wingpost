// Someone on Instagram invites you to be a collaborator on their post.
import { beforeAll, expect, test } from 'bun:test'

import { browser, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagramFb,
  connectZernio,
  mcpClient,
  serverDb,
  signIn,
} from './harness'

openBrowser()

let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectInstagramFb(c)
  await c.ok('settings.finishSetup')
})
const list = async () =>
  (await Promise.all(['all', 'done'].map((filter) => c.ok('inbox.threads', { filter })))).flatMap(
    (x) => x.threads,
  )
const from = async (author: string) => (await list()).find((t: any) => t.author === author)
const invite = (id: string, by: string, caption?: string) => ({
  media_id: id,
  media_owner_username: by,
  caption,
  media_url: 'https://files.example/avatars/photo.png',
})
/** As if the last look at them was a while ago. */
const check = () => {
  serverDb(s).run("DELETE FROM settings WHERE key LIKE 'inbox:invites:%'")
  return c.ok('inbox.sync')
}

test('it waits in the Inbox once, and one press accepts it', async () => {
  up.state.igInvites = [invite('71', 'cafe.lena', 'Our new menu'), invite('72', 'spam.bob')]
  expect(await check()).toMatchObject({ added: 2, failed: [] })
  expect(await check()).toMatchObject({ added: 0, failed: [] })

  const page = track(await browser.newPage({ viewport: { width: 1280, height: 800 } }))
  await login(page, 'write', 'Desk')
  await page.goto(`${s.base}inbox`)
  await page.getByText('Our new menu').first().click()
  await see(page.getByText('With your yes, the post is on your profile too'))
  expect(await page.getByRole('textbox', { name: 'Reply' }).count()).toBe(0)
  await see(page.getByRole('link', { name: 'Photo' }).getByRole('img'))
  await shot(page, 'invite')
  await page.getByRole('button', { name: 'Accept' }).click()
  await see(page.locator('.toast'), 'Accepted: the post is on your profile too')
  await gone(page.getByRole('button', { name: 'Accept' }))
  expect(up.state.igInvites.map((x) => x.media_id)).toEqual(['72'])
  expect(up.find((x) => x.path.endsWith('/collaboration_invites') && x.method === 'POST')).toEqual([
    expect.objectContaining({ body: expect.objectContaining({ media_id: '71', accept: 'true' }) }),
  ])
  await page.close()
  expect(await from('cafe.lena')).toMatchObject({ invite: 'yes', done: true })
  const [log] = await c.ok('audit.list', { action: 'inbox.invite' })
  expect(log.summary).toBe('Accepted the invite of cafe.lena to be a collaborator with Instagram')
})

test('one you do not want is declined', async () => {
  const { key } = await from('spam.bob')
  await c.ok('inbox.answerInvite', { key, yes: false })
  expect(await from('spam.bob')).toMatchObject({ invite: 'no', done: true })
  expect(await c.err('inbox.answerInvite', { key, yes: true })).toContain('not open any more')
})

test('one answered in the Instagram app, or taken back, no longer waits', async () => {
  up.state.igInvites = [invite('73', 'cafe.lena', 'Brunch'), invite('74', 'guest.ann', 'Cake')]
  expect(await check()).toMatchObject({ added: 2 })
  const { key } = await from('guest.ann')
  up.state.igInvites = [invite('73', 'cafe.lena', 'Brunch')]
  // Pressed before the next look.
  expect(await c.err('inbox.answerInvite', { key, yes: true })).toContain('not open any more')
  await check()
  expect(await from('guest.ann')).toMatchObject({ invite: 'gone', done: true })
  expect((await list()).filter((t: any) => t.invite === 'open')).toHaveLength(1)
})

test('one sent again waits again', async () => {
  const again = invite('72', 'spam.bob')
  up.state.igInvites.push(again)
  expect(await check()).toMatchObject({ added: 1 })
  expect(await from('spam.bob')).toMatchObject({ invite: 'open', done: false, unread: true })
  await c.ok('inbox.answerInvite', { key: (await from('spam.bob')).key, yes: false })
})

test('with more than one list of them, those on the next one keep waiting', async () => {
  up.state.igInvitesMore = true
  const was = up.state.igInvites
  up.state.igInvites = []
  await check()
  expect(await from('cafe.lena')).toMatchObject({ done: false })
  up.state.igInvitesMore = false
  up.state.igInvites = was
})

test('comments still arrive when Instagram does not tell of invites', async () => {
  up.fail['/99/collaboration_invites'] = {
    status: 400,
    body: { error: { message: 'Unsupported get request', code: 100 } },
  }
  up.state.igFbPosts = ['igm1']
  up.state.igComments.igm1 = [
    { id: 'c1', username: 'bea', text: 'Open today?', timestamp: new Date().toISOString() } as any,
  ]
  expect(await check()).toMatchObject({ added: 1, failed: [] })
  // Those here keep waiting.
  expect((await list()).filter((t: any) => t.invite === 'open')).toHaveLength(1)
  // Refused once, they are not asked for at every check, until the account is connected again.
  up.clear()
  const asked = () => up.find((x) => x.path.endsWith('/99/collaboration_invites')).length
  await c.ok('inbox.sync')
  expect(asked()).toBe(0)
  await connectInstagramFb(c)
  await c.ok('inbox.sync')
  expect(asked()).toBe(1)
})

test('an AI assistant sees it, and that the person answers it', async () => {
  const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'write' })
  const read = await mcpClient(s.base, token)('tools/call', { name: 'read_inbox', arguments: {} })
  const { items } = JSON.parse(read.body.result.content[0].text)
  expect(items.find((t: any) => t.author === 'cafe.lena').collaboration_invite).toBe('open')
})

test('it works for an account connected through Zernio too', async () => {
  up.state.igInvites = [invite('75', 'bakery.jo', 'Rye week')]
  up.state.zAccounts.push({ ...up.state.zAccounts[0], id: 'zig', platform: 'instagram' })
  await connectZernio(c, 'zernio-instagram')
  await check()
  const all = (await list()).filter((t: any) => t.author === 'bakery.jo')
  const { key } = all.find((t: any) => t.channelId === 'zernio-instagram')
  await c.ok('inbox.answerInvite', { key, yes: true })
  expect(up.find((x) => x.path.endsWith('/collaboration-invites/75/responses'))).toEqual([
    expect.objectContaining({ body: { action: 'accept' } }),
  ])
})
