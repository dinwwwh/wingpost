// Typing an @name offers the people it may be, and a short one stands for a person everywhere.
import { expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import { connectAll, connectMastodon, mcpClient, signIn, waitForPost } from './harness'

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
  await who.getByLabel('X', { exact: true }).fill('https://x.com/ana')
  await who.getByRole('button', { name: 'Save' }).click()
  await see(page.locator('body'), 'Enter the @name alone')
  await who.getByLabel('X', { exact: true }).fill(' @ana_x ')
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
  await page.keyboard.type('and @ana, not @ana.example or me@ana')
  await dlg.getByRole('button', { name: 'Publish now' }).click()
  await gone(dlg)
  const [post] = await c.ok('posts.list', {})
  await waitForPost(c, post.id, 'published')
  const rest = 'not @ana.example or me@ana'
  const sent = (path: string) => up.find((x) => x.path.endsWith(path)).at(-1)!.body
  expect(sent('/2/tweets').text).toBe(`Hi @ana_x and @ana_x, ${rest}`)
  expect(sent('createRecord').record.text).toBe(`Hi @ana.bsky.social and @ana.bsky.social, ${rest}`)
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
