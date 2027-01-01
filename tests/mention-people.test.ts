// Typing an @name offers the people it may be, and a short one stands for a person everywhere.
import { expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  client,
  connectAll,
  connectInstagram,
  connectMastodon,
  mcpClient,
  signIn,
  startServer,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

test('an @name being typed is finished from the people found', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectMastodon(c)
  await c.ok('settings.finishSetup')
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'draft', 'Desk')
  await page.goto(s.base)
  await page.getByRole('button', { name: 'New post' }).first().click()
  const dlg = page.getByRole('dialog')
  // On Bluesky alone.
  for (const name of ['X', 'Facebook', 'Mastodon'])
    await dlg.getByRole('button', { name, exact: true }).click()
  const text = dlg.getByLabel('Post text')
  await text.pressSequentially('Thanks (@an')
  const people = dlg.getByRole('group', { name: 'People to mention' })
  await see(people, '@ana.bsky.social Ana')
  await shot(page, 'people')
  await people.getByRole('button', { name: '@anatole.bsky.social' }).click()
  expect(await people.count()).toBe(0)
  // Typing goes on after it.
  await page.keyboard.type('for the photo, me@an')
  expect(await text.inputValue()).toBe('Thanks (@anatole.bsky.social for the photo, me@an')
  expect(await people.count()).toBe(0)
  const [asked] = up.find((x) => x.path.endsWith('searchActorsTypeahead'))
  expect(asked.query.q).toBe('an')

  // The same name is someone else on Mastodon: each has its own, on its tab.
  await dlg.getByRole('button', { name: 'Mastodon', exact: true }).click()
  await text.fill('')
  await text.pressSequentially('Hi @an')
  await see(people, 'Who is @an on each platform?')
  expect(await people.getByRole('button', { name: '@ana' }).count()).toBe(0)
  await dlg.locator('.ctab', { hasText: 'Mastodon' }).click()
  await text.press('End')
  await text.pressSequentially('a')
  await see(people, '@anatole@other.example')
  // Not offered for the other words on another tab.
  await dlg.locator('.ctab', { hasText: 'Bluesky' }).click()
  expect(await people.count()).toBe(0)
  await dlg.locator('.ctab', { hasText: 'Mastodon' }).click()
  await people.getByRole('button', { name: '@ana@social.example' }).click()
  expect(await text.inputValue()).toBe('Hi @ana@social.example ')
  expect(errors).toEqual([])
  await page.close()
})

test('a short @name becomes the one the person has on each platform', async () => {
  const c = await signIn(s, 'full', 'Studio')
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'write', 'Couch')
  await page.goto(s.base)
  await page.getByRole('button', { name: 'New post' }).first().click()
  const dlg = page.getByRole('dialog', { name: 'New post' })
  const text = dlg.getByLabel('Post text')
  await text.pressSequentially('We love @Ana')
  const people = dlg.getByRole('group', { name: 'People to mention' })
  await people.getByRole('button', { name: 'Who is @Ana on each platform?' }).click()
  const who = page.getByRole('dialog', { name: 'Who is @Ana?' })
  // Facebook links no @name an app sends.
  expect(await who.getByRole('textbox').count()).toBe(3)
  await who.getByLabel('X', { exact: true }).fill('Ana of the café')
  await who.getByRole('button', { name: 'Save' }).click()
  await see(page.locator('body'), 'Enter the @name alone')
  await who.getByLabel('X', { exact: true }).fill(' https://x.com/ana_x?s=21 ')
  await who
    .getByRole('group', { name: 'People on Bluesky' })
    .getByRole('button', { name: '@ana.bsky.social' })
    .click()
  await shot(page, 'who')
  await who.getByRole('button', { name: 'Save' }).click()
  await gone(who)

  // The preview shows each channel its own; one without a name there gets the word.
  const preview = dlg.locator('.cm-prev')
  for (const [name, words] of [
    ['X', 'We love @ana_x'],
    ['Bluesky', 'We love @ana.bsky.social'],
    ['Mastodon', 'We love Ana'],
    ['Facebook', 'We love Ana'],
  ]) {
    await preview.getByRole('button', { name: `Preview on ${name}`, exact: true }).click()
    await see(preview, words)
  }
  await shot(page, 'who-preview')

  // Next time it is offered, and written in any case. Longer names and addresses stay as typed.
  await text.fill('')
  await text.pressSequentially('Hi @an')
  await people.getByRole('button', { name: '@Ana' }).click()
  await page.keyboard.type('and @ana, not @ana.example, me@ana or https://a.example/?by=@Ana')
  await dlg.getByRole('button', { name: 'Publish now' }).click()
  await gone(dlg)
  const [post] = await c.ok('posts.list', {})
  await waitForPost(c, post.id, 'published')
  const rest = 'not @ana.example, me@ana or https://a.example/?by=@Ana'
  const sent = (path: string) =>
    up.find((x) => x.method === 'POST' && x.path.endsWith(path)).at(-1)!.body
  expect(sent('/2/tweets').text).toBe(`Hi @ana_x and @ana_x, ${rest}`)
  // Bluesky shows a link without its https://.
  const short = rest.replace('https://a.example/', 'a.example')
  expect(sent('createRecord').record.text).toBe(
    `Hi @ana.bsky.social and @ana.bsky.social, ${short}`,
  )
  expect(sent('/statuses').status).toBe(`Hi Ana and Ana, ${rest}`)

  // An assistant knows who can be named.
  const { token } = await c.ok('tokens.create', { name: 'Helper', scope: 'draft' })
  const agent = mcpClient(s.base, token)
  const list = await agent('tools/call', { name: 'list_channels', arguments: {} })
  expect(JSON.stringify(list.body)).toContain('@ana_x')

  // Deleted, it is an @name like any other.
  await page.getByRole('button', { name: 'New post' }).first().click()
  await text.pressSequentially('Hi @ana')
  await people.getByRole('button', { name: 'Who is @Ana on each platform?' }).click()
  await who.getByRole('button', { name: 'Delete' }).click()
  // A double click is not a yes.
  await page.waitForTimeout(600)
  await who.getByRole('button', { name: 'Click again to delete' }).click()
  await gone(who)
  await preview.getByRole('button', { name: 'Preview on X', exact: true }).click()
  await see(preview, 'Hi @ana')
  const log = JSON.stringify(await c.ok('audit.list', {}))
  expect(log).toContain('Set who @Ana is on each platform')
  expect(log).toContain('Deleted who @Ana is on each platform')
  // The refusal above.
  expect(errors.filter((e) => !e.includes('400'))).toEqual([])
  errors.length = 0
  await page.close()
})

test('a post keeps the names it went out with, in every part of it', async () => {
  const own = await startServer({ upstream: up.url })
  const c = await signIn(own, 'full', 'Laptop')
  await connectAll(c)
  await connectInstagram(c)
  await c.ok('settings.finishSetup')
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  const name = (name: string, handle: string) =>
    c.ok('mentions.save', { name, on: { x: handle, instagram: `${handle}.ig` } })
  await name('José', 'jose_1')
  up.clear()
  up.fail['/2/tweets'] = { status: 403, body: { detail: 'No' }, after: 1, times: 1, method: 'POST' }
  const post = {
    channels: ['x', 'facebook'],
    text: 'By @josé',
    thread: ['And @José'],
  }
  const p = await c.ok('posts.save', { ...post, action: 'now' })
  await waitForPost(c, p.id, 'failed')
  // Named only once the first part is out, and the other has another name since.
  await name('Mia', 'mia_x')
  await name('José', 'jose_2')
  await c.ok('posts.save', { ...post, id: p.id, thread: ['And @José and @Mia'], action: 'now' })
  await waitForPost(c, p.id, 'published')
  const tweets = up.find((x) => x.path.endsWith('/2/tweets') && x.method === 'POST')
  expect(tweets.map((x) => x.body.text)).toEqual([
    'By @jose_1',
    'And @jose_1',
    'And @jose_1 and @mia_x',
  ])
  // Whoever gets its link sees what went out.
  const { link } = await c.ok('posts.share', { id: p.id, on: true })
  const seen = await client(own.base).ok('posts.shared', {
    key: new URL(link).pathname.replace('/p/', ''),
  })
  const onX = seen.posts[0].channels.find((x: { id: string }) => x.id === 'x')
  expect([onX.words, onX.thread]).toEqual(['By @jose_1', ['And @jose_1 and @mia_x']])

  // The words shown on a story too.
  const media = [{ id: (await uploadPng(c, 'open.png')).id }]
  const story = { channels: ['instagram'], text: 'With @José', media, story: true, storyText: true }
  await waitForPost(c, (await c.ok('posts.save', { ...story, action: 'now' })).id, 'published')
  expect(up.find((x) => x.body?.media_type === 'STORIES').at(-1)!.body.caption).toBe(
    'With @jose_2.ig',
  )
  // Instagram takes 20 mentions: someone with no name there is none.
  await c.ok('mentions.save', { name: 'Bo', on: { x: 'bo' } })
  const check = (text: string) =>
    c.ok('posts.check', { channels: ['instagram'], text, media, action: 'now' })
  expect((await check('@Bo '.repeat(21))).problems).toEqual([])
  expect((await check('@Mia '.repeat(21))).problems).toHaveLength(1)
  await own.stop()
})

test('a platform that does not answer is no trouble while typing', async () => {
  const c = await signIn(s, 'full', 'Tablet')
  up.fail['searchActorsTypeahead'] = { status: 500, body: {}, times: 1 }
  expect(await c.ok('posts.people', { channel: 'bluesky', words: 'an' })).toEqual([])
  // One that cannot tell is not asked.
  expect(await c.ok('posts.people', { channel: 'x', words: 'an' })).toEqual([])
  delete up.fail['searchActorsTypeahead']
  const p = await c.ok('posts.save', {
    channels: ['bluesky'],
    text: 'Hi @ana.bsky.social',
    action: 'now',
  })
  await waitForPost(c, p.id, 'published')
})
