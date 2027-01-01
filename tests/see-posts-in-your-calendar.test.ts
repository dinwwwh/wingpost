// Posts shown in Apple Calendar, Google Calendar or Outlook, by a link.
import { expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track } from './browser'
import { connectAll, signIn, waitForPost } from './harness'

openBrowser()

/** What a calendar app reads: long lines put together again, each event by its name. */
async function read(link: string) {
  const r = await fetch(link)
  if (!r.ok) return r.status
  expect(r.headers.get('content-type')).toBe('text/calendar; charset=utf-8')
  const text = await r.text()
  for (const line of text.split('\r\n')) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75)
  const events = text.replaceAll('\r\n ', '').split('BEGIN:VEVENT\r\n').slice(1)
  return events.map((e) =>
    Object.fromEntries(
      e
        .split('\r\n')
        .filter((l) => l.includes(':'))
        .map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1)]),
    ),
  )
}

test('your posts show in your own calendar app by a link, until you turn it off', async () => {
  const c = await signIn(s, 'full', 'API')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  const now = Math.floor(Date.now() / 1000) * 1000
  const day = (n: number) => new Date(now + n * 86400_000)
  const stamp = (d: Date) => d.toISOString().replace(/[-:]|\.000/g, '')
  const later = await c.ok('posts.save', {
    channels: ['x', 'bluesky'],
    text: 'Big news, soon; really 🎉\nMột bài viết dài để xem dòng có được chia đúng chỗ hay không nhé',
    action: 'schedule',
    scheduledAt: day(2),
  })
  await c.ok('posts.save', { channels: ['x'], text: 'No time yet', action: 'draft' })
  const out = await c.ok('posts.save', { channels: ['x'], text: 'Out already', action: 'now' })
  await waitForPost(c, out.id, 'published')
  await c.ok('posts.save', {
    channels: ['x'],
    text: 'Every month',
    action: 'schedule',
    // On a day that each month has.
    scheduledAt: [3, 4, 5, 6].map(day).find((d) => d.getUTCDate() <= 28)!,
    repeat: 'month',
  })

  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'full', 'Laptop')
  await page.goto(s.base + 'settings/planning')
  const card = page.locator('.card', { hasText: 'Posts in your own calendar' })
  await card.getByRole('button', { name: 'Make a link' }).click()
  await see(card, 'it is not shown again')
  await shot(page, 'calendar-link')
  const link = await card.locator('code').innerText()
  expect(await card.getByRole('link', { name: 'this device' }).getAttribute('href')).toBe(
    link.replace('http', 'webcal'),
  )

  const events = (await read(link)) as Record<string, string>[]
  const named = (name: string) => events.filter((e) => e.SUMMARY.startsWith(name))
  expect(named('Big news')).toEqual([
    expect.objectContaining({
      DTSTART: stamp(day(2)),
      SUMMARY: expect.stringContaining('Big news\\, soon\\; really 🎉 Một bài'),
      DESCRIPTION:
        'X\\, Bluesky\\n\\nBig news\\, soon\\; really 🎉\\nMột bài viết dài để xem dòng có được chia đúng chỗ hay không nhé',
      URL: `${s.base}?post=${later.id}`,
    }),
  ])
  expect(named('Out already')).toHaveLength(1)
  // One that repeats is there at each time to come, each with an id of its own.
  const monthly = named('Every month')
  expect(monthly.length).toBeGreaterThanOrEqual(5)
  expect(new Set(monthly.map((e) => e.UID)).size).toBe(monthly.length)
  expect(named('No time yet')).toEqual([])

  // Shown once. A new one replaces it.
  await page.reload()
  await see(card, 'On')
  expect(await card.innerText()).not.toContain(link)
  expect(JSON.stringify(await c.ok('calendarLink.get'))).not.toContain('ics')
  await card.getByRole('button', { name: 'Make a new link' }).click()
  await card.getByRole('button', { name: 'Click again' }).click({ delay: 500 })
  await see(card, 'it is not shown again')
  const second = await card.locator('code').innerText()
  expect(await read(link)).toBe(404)
  expect(await read(second)).toHaveLength(events.length)

  await page.reload()
  // The button moves while the cards above it load.
  await page.waitForLoadState('networkidle')
  await card.getByRole('button', { name: 'Turn off' }).click()
  await card.getByRole('button', { name: 'Click again' }).click({ delay: 500 })
  await see(card.getByRole('button', { name: 'Make a link' }))
  expect(await read(second)).toBe(404)
  const said = (await c.ok<any[]>('audit.list', { action: 'settings.calendar' })).map(
    (a) => a.summary,
  )
  expect(said).toEqual([
    'Turned the calendar link off',
    'Made a new calendar link. The old one stopped working',
    'Made a calendar link',
  ])
})
