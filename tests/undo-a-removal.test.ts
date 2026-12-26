// Taken out of a post by mistake: Undo puts it back.
import { expect, test } from 'bun:test'

import { browser, gone, login, openBrowser, s, see, shot, track } from './browser'
import { connectAll, signIn, uploadPng } from './harness'

openBrowser()

test('what is removed from a post comes back with Undo', async () => {
  const c = await signIn(s, 'full', 'API')
  await c.ok('settings.finishSetup')
  await connectAll(c)
  const cover = await uploadPng(c, 'cover.png', 'A red door')
  const cake = await uploadPng(c, 'cake.png', 'A cake')
  const { id } = await c.ok('posts.save', {
    channels: ['x', 'bluesky'],
    text: 'First words',
    overrides: { x: 'Words for X' },
    thread: ['Second words', 'Third words'],
    media: [{ id: cover.id }, { id: cake.id, part: 1 }],
    action: 'draft',
  })
  const page = track(await browser.newPage({ viewport: { width: 390, height: 844 } }))
  await login(page, 'full', 'Phone')
  await page.goto(`${s.base}?post=${id}`)
  const dialog = page.getByRole('dialog')
  const undo = page.getByRole('button', { name: 'Undo' })
  const second = dialog.getByRole('textbox', { name: 'Thread post 2' })
  const third = dialog.getByRole('textbox', { name: 'Thread post 3' })

  // A post of the thread, with its photo; the one after it was changed meanwhile.
  await dialog.getByRole('button', { name: 'Remove post 2' }).click()
  await gone(third)
  expect(await second.inputValue()).toBe('Third words')
  await second.fill('Third words, better')
  await see(page.getByText('Post 2 removed'))
  await shot(page, 'undo')
  await undo.click()
  await see(third)
  expect(await second.inputValue()).toBe('Second words')
  expect(await third.inputValue()).toBe('Third words, better')
  expect(await dialog.getByLabel('Alt text for cake.png').inputValue()).toBe('A cake')
  await gone(undo)

  // A photo, with its alt text.
  await dialog.getByRole('button', { name: 'Remove cover.png' }).click()
  await gone(dialog.getByLabel('Alt text for cover.png'))
  await undo.click()
  expect(await dialog.getByLabel('Alt text for cover.png').inputValue()).toBe('A red door')
  await gone(undo)

  // The words written for one channel.
  await dialog.getByRole('button', { name: /^X.*customized/ }).click()
  const words = dialog.getByLabel('Post text')
  expect(await words.inputValue()).toBe('Words for X')
  await dialog.getByRole('button', { name: 'Use main text' }).click()
  expect(await words.inputValue()).toBe('First words')
  await undo.click()
  expect(await words.inputValue()).toBe('Words for X')

  // Back as it was saved: nothing is left to undo once the post is closed.
  await dialog.getByRole('button', { name: 'Remove post 3' }).click()
  await see(undo)
  await dialog.getByRole('button', { name: 'Close' }).click()
  await gone(undo)
  await page.close()
})
