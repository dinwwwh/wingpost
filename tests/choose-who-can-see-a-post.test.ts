// Who can see a post: fewer than everyone on Mastodon, Pixelfed and LinkedIn (YouTube has its own file).
import { expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectLinkedIn,
  connectMastodon,
  mcpClient,
  signIn,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
const CHANNELS = ['mastodon', 'linkedin', 'x']
const onMastodon = () => [...up.state.mastoStatuses.values()].map((x) => [x.status, x.visibility])
const onLinkedIn = () =>
  up
    .find((x) => x.path === '/rest/posts' && x.method === 'POST')
    .map((x) => [x.body.commentary, x.body.visibility])

test('a private post is for followers on Mastodon and connections on LinkedIn, with its thread', async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectMastodon(c)
  await connectLinkedIn(c)
  await c.ok('settings.finishSetup')
  const send = async (post: object) =>
    waitForPost(
      c,
      (await c.ok('posts.save', { channels: CHANNELS, action: 'now', ...post })).id,
      'published',
    )
  await send({ text: 'Family news', thread: ['More of it'], visibility: 'private' })
  expect(onMastodon()).toEqual([
    ['Family news', 'private'],
    ['More of it', 'private'],
  ])
  await send({ text: 'A small thing', visibility: 'unlisted' })
  await send({ text: 'For all' })
  expect(onMastodon().slice(2)).toEqual([
    ['A small thing', 'unlisted'],
    ['For all', undefined],
  ])
  // LinkedIn has no unlisted posts.
  expect(onLinkedIn()).toEqual([
    ['Family news', 'CONNECTIONS'],
    ['A small thing', 'PUBLIC'],
    ['For all', 'PUBLIC'],
  ])
})

test('while its thread is half out on Mastodon, who can see it stays', async () => {
  up.fail['social.example/api/v1/statuses'] = {
    method: 'POST',
    status: 422,
    body: { error: 'Not now' },
    after: 1,
  }
  const post = {
    channels: ['mastodon'],
    text: 'Half out',
    thread: ['The rest'],
    visibility: 'private',
  }
  const { id } = await c.ok('posts.save', { ...post, action: 'now' })
  await waitForPost(c, id, 'failed')
  expect(await c.err('posts.save', { ...post, id, visibility: null, action: 'now' })).toContain(
    'This post is on Mastodon already: who can see it stays as sent.',
  )
  // The composer holds the choice too.
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'write', 'Tower')
  await page.goto(`${s.base}queue?filter=failed`)
  await page.locator('.qrow', { hasText: 'Half out' }).click()
  const dialog = page.getByRole('dialog')
  const pick = dialog.getByRole('combobox', { name: 'Who can see it' })
  await see(pick)
  expect(await pick.isDisabled()).toBe(true)
  expect(await dialog.getByRole('switch', { name: 'Who can see it' }).isDisabled()).toBe(true)
  await page.close()

  await c.ok('posts.save', { ...post, id, action: 'now' })
  await waitForPost(c, id, 'published')
  expect(onMastodon().at(-1)).toEqual(['The rest', 'private'])
})

test('out on Mastodon and not yet on LinkedIn, it stays too', async () => {
  up.fail['api.linkedin.com/rest/posts'] = {
    method: 'POST',
    status: 422,
    body: { message: 'Not now' },
  }
  const post = { channels: ['mastodon', 'linkedin'], text: 'One of two' }
  const { id } = await c.ok('posts.save', { ...post, action: 'now' })
  await waitForPost(c, id, 'failed')
  expect(
    await c.err('posts.save', { ...post, id, visibility: 'private', action: 'now' }),
  ).toContain('This post is on Mastodon already: who can see it stays as sent.')
  await c.ok('posts.save', { ...post, id, action: 'now' })
  await waitForPost(c, id, 'published')
  expect(onLinkedIn().at(-1)).toEqual(['One of two', 'PUBLIC'])
})

test('the composer says whom each choice means on each channel', async () => {
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'write', 'Desk')
  await page.goto(`${s.base}queue`)
  await page.getByRole('button', { name: 'New post', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Post text').fill('Only for you')
  await dialog.getByRole('button', { name: 'More options' }).click()
  await dialog.getByRole('button', { name: 'Who can see it' }).click()
  const pick = dialog.getByRole('combobox', { name: 'Who can see it' })
  expect(await pick.inputValue()).toBe('unlisted')
  await see(dialog.getByText(/: everyone, but it is not in public timelines/))
  await see(dialog.getByText('Everyone sees it on X, Facebook, LinkedIn, and Bluesky.'))
  await pick.selectOption('Private')
  await see(dialog.getByText(/: your followers\./))
  await see(dialog.getByText(/: your connections\./))
  await see(dialog.getByText('Everyone sees it on X, Facebook, and Bluesky.'))
  await pick.scrollIntoViewIfNeeded()
  await shot(page, 'who-can-see-it')
  await dialog.getByRole('button', { name: 'Save draft' }).click()
  await gone(dialog)
  const [draft] = await c.ok('posts.list', { status: ['draft'] })
  expect(draft.visibility).toBe('private')
  expect(errors).toEqual([])
  await page.close()
})

test('an AI agent can choose it too', async () => {
  const { token } = await c.ok('tokens.create', { name: 'Planner', scope: 'write' })
  const call = mcpClient(s.base, token)
  const tool = (name: string, args: object = {}) =>
    call('tools/call', { name, arguments: args }).then((r) => r.body.result.structuredContent)
  const { items } = await tool('list_channels')
  const has = items.filter((x: any) => x.options.includes('visibility')).map((x: any) => x.id)
  expect(has.toSorted()).toEqual(['linkedin', 'mastodon'])
  const post = { channels: ['mastodon'], text: 'From an agent', visibility: 'private' }
  const { id } = await tool('publish_now', post)
  await waitForPost(c, id, 'published')
  expect(onMastodon().at(-1)).toEqual(['From an agent', 'private'])
})
