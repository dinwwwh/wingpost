// Typing an @name offers the people it may be.
import { expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import { connectAll, connectMastodon, signIn, waitForPost } from './harness'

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
  await see(dlg.locator('.people'), 'write it on the tab of a channel')
  expect(await people.count()).toBe(0)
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
