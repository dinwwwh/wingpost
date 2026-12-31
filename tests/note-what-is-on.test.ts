// Your own notes on the days of the Calendar: a sale, a photo shoot, a day off.
import { expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track } from './browser'
import { connectAll, mcpClient, signIn, until } from './harness'

openBrowser()

const date = (days: number) => new Date(Date.now() + days * 86400_000).toISOString().slice(0, 10)

test('a note shows on its days in the Calendar and while you write, and goes again', async () => {
  const c = await signIn(s, 'full', 'Desk')
  await c.ok('settings.finishSetup')
  await connectAll(c)
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'draft', 'Browser')
  await shot(page, 'day-notes-button')
  await page.getByRole('button', { name: 'Notes' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Note', { exact: true }).fill('Photo  shoot')
  expect(await dialog.getByLabel('Day', { exact: true }).inputValue()).toBe(date(0))
  await dialog.getByRole('button', { name: 'Add note' }).click()
  await see(dialog.getByRole('list', { name: 'Your notes' }), 'Photo shoot')
  // One of several days, and one that ends before it begins.
  await dialog.getByLabel('Note', { exact: true }).fill('Winter sale')
  await dialog.getByLabel('Day', { exact: true }).fill(date(2))
  await dialog.getByLabel('Last day (optional)').fill(date(4))
  await dialog.getByRole('button', { name: 'Add note' }).click()
  await see(dialog.getByRole('listitem').nth(1), 'Winter sale')
  const wrong = await c.call('dayNotes.add', { title: 'No', first: date(4), last: date(2) })
  expect(wrong.error.message).toBe('The last day is before the first.')
  await shot(page, 'day-notes')
  await page.setViewportSize({ width: 390, height: 844 })
  await shot(page, 'day-notes-phone')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await gone(dialog)
  await shot(page, 'day-notes-week-phone')
  await page.setViewportSize({ width: 1280, height: 900 })
  await see(page.locator('.dh-today .dh-other'), 'Photo shoot')
  await shot(page, 'day-notes-week')
  await page.getByRole('button', { name: 'Month' }).click()
  await see(page.locator('.mday-other', { hasText: 'Winter sale' }))
  await page.getByRole('button', { name: 'New post' }).first().click()
  await page.getByLabel('Date', { exact: true }).fill(date(3))
  await see(page.locator('.cm-dialog'), 'That day: Winter sale.')

  // An AI app reads them with the posts of those days.
  const { token } = await c.ok('tokens.create', { name: 'Planner', scope: 'draft' })
  const args = { from: date(0), to: date(3) }
  const r = await mcpClient(s.base, token)('tools/call', { name: 'list_posts', arguments: args })
  expect(r.body.result.content[0].text).toContain('Winter sale')

  expect((await c.ok('dayNotes.list')).map((n: any) => n.title)).toEqual([
    'Photo shoot',
    'Winter sale',
  ])
  const said = (await c.ok('audit.list', { q: 'Winter sale' })).map((x: any) => x.summary)
  expect(said[0]).toStartWith('Added the note “Winter sale” to ')

  await page.goto(s.base)
  await page.getByRole('button', { name: 'Notes' }).click()
  await dialog.getByRole('button', { name: 'Remove Photo shoot' }).click()
  await until(async () => (await c.ok('dayNotes.list')).length === 1)
  await dialog.getByRole('button', { name: 'Close' }).click()
  await gone(page.locator('.dh-today .dh-other'))
  expect(errors).toEqual([])
})
