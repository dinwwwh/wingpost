// A goal of so many posts a week, and how each week stands against it.
import { expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track } from './browser'
import { connectAll, mcpClient, serverDb, signIn, waitForPost } from './harness'

openBrowser()

const DAY = 86400_000

test('the Calendar says how this week and the next stand against your goal', async () => {
  const c = await signIn(s, 'full', 'Desk')
  await c.ok('settings.finishSetup')
  await c.ok('settings.saveGeneral', { timezone: 'UTC' })
  await connectAll(c)
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'full', 'Browser')
  const line = page.locator('.cal-mix', { hasText: 'This week' })
  await gone(line)
  expect(await c.ok('posts.goal')).toBeNull()

  await page.goto(`${s.base}settings`)
  await page.getByLabel('Posts a week you aim for').selectOption('2')
  await shot(page, 'goal-setting')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await see(page.locator('body'), 'Settings saved')
  await page.goto(`${s.base}calendar`)
  await see(line, 'This week: 0 of 2 posts out. Next week: 0 of 2 planned.')

  // On two channels it is still one post. A draft is not planned yet.
  const now = { channels: ['bluesky', 'x'], text: 'Fresh bread', action: 'now' }
  const { id } = await c.ok('posts.save', now)
  await waitForPost(c, id, 'published')
  const at = (days: number) => new Date(Date.now() + days * DAY)
  const later = { channels: ['bluesky'], text: 'New cakes', scheduledAt: at(7) }
  await c.ok('posts.save', { ...later, action: 'schedule' })
  await c.ok('posts.save', { ...later, action: 'draft' })
  await page.reload()
  await see(line, 'This week: 1 of 2 posts out. Next week: 1 of 2 planned.')

  // The goal reached this week and in the two before it, and not in the one before those.
  for (const weeks of [0, 1, 1, 2, 2, 3]) {
    const p = await c.ok('posts.save', { ...now, channels: ['bluesky'] })
    await waitForPost(c, p.id, 'published')
    const db = serverDb(s)
    db.run('UPDATE posts SET published_at = published_at - ? WHERE id = ?', [weeks * 7 * DAY, p.id])
    db.close()
  }
  await page.reload()
  await see(
    line,
    'This week: 2 of 2 posts out, goal reached 3 weeks in a row. Next week: 1 of 2 planned.',
  )
  await shot(page, 'goal')
  // For one to send again.
  await line.getByRole('button', { name: 'Your best posts of the last year' }).click()
  await see(page.getByRole('button', { name: '1 year', pressed: true }))
  await see(page.locator('.tpost').first(), 'Fresh bread')
  await page.goBack()
  await page.setViewportSize({ width: 390, height: 844 })
  await shot(page, 'goal-phone')

  // One that goes out every week is planned for the next one too.
  const weekly = { ...later, scheduledAt: new Date(Date.now() + 3600_000), repeat: 'week' }
  await c.ok('posts.save', { ...weekly, action: 'schedule' })
  expect((await c.ok('posts.goal')).next).toBe(2)

  // The week begins on the day picked: what went out two days ago may be of the one before.
  const before = await c.ok('posts.save', { ...now, channels: ['bluesky'] })
  await waitForPost(c, before.id, 'published')
  const db = serverDb(s)
  db.run('UPDATE posts SET published_at = ? WHERE id = ?', [Date.now() - 2 * DAY, before.id])
  db.close()
  for (const [weekStart, first] of [
    ['Monday', 1],
    ['Sunday', 0],
    ['Saturday', 6],
  ] as const) {
    await c.ok('settings.saveGeneral', { weekStart })
    const into = (new Date().getUTCDay() - first + 7) % 7
    expect((await c.ok('posts.goal')).out).toBe(into >= 2 ? 3 : 2)
  }

  const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'read' })
  const start = await mcpClient(s.base, token)('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  })
  expect(start.body.result.instructions).toContain('The person aims for 2 posts a week.')
  const said = (await c.ok('audit.list', { action: 'settings.*' })).map((x: any) => x.summary)
  expect(said).toContain('Changed the goal to 2 a week')
  expect(errors).toEqual([])
})
