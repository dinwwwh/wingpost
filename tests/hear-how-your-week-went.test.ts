// Once a week, one notification says how your posts did.
import { expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import { connectAll, phoneKeys, serverDb, signIn, until, waitForPost } from './harness'

openBrowser()

/** The server looks every hour whether the week is over: here, now. */
async function look() {
  const db = serverDb(s)
  const next = "FROM jobs WHERE kind = 'week' AND status = 'pending'"
  const { id } = db.query(`SELECT id ${next}`).get() as { id: number }
  db.run('UPDATE jobs SET run_at = 0 WHERE id = ?', [id])
  await until(async () => {
    const row = db.query(`SELECT id ${next}`).get() as { id: number } | null
    return row && row.id !== id
  })
  const { value } = db.query("SELECT value FROM settings WHERE key = 'weekEnds'").get() as {
    value: string
  }
  db.close()
  return new Date(Number(value))
}
/** As if the week ended this many hours ago. */
function over(hours: number) {
  const db = serverDb(s)
  db.run("UPDATE settings SET value = ? WHERE key = 'weekEnds'", [
    String(Date.now() - hours * 3600_000),
  ])
  db.close()
}

test('at the end of a week, your phone says how your posts did, and opens that week', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  const phone = phoneKeys()
  await c.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
  const heard = () =>
    up
      .find((x) => x.path === '/phone')
      .map((x) => phone.read(x.body))
      .filter((m) => m.tag === 'week')

  // 6 PM on the last day of the week, on the person's clock.
  const ends = (d: Date, timeZone: string) =>
    d.toLocaleString('en-US', { timeZone, weekday: 'long', hour: 'numeric', minute: '2-digit' })
  await c.ok('settings.saveGeneral', { timezone: 'Asia/Tokyo' })
  expect(ends(await look(), 'Asia/Tokyo')).toBe('Sunday 6:00 PM')
  await c.ok('settings.saveGeneral', { timezone: 'America/New_York', weekStart: 'Sunday' })
  expect(ends(await look(), 'America/New_York')).toBe('Saturday 6:00 PM')

  // Nothing went out: nothing to say.
  over(1)
  await look()
  expect(heard()).toEqual([])

  const out = async (text: string, channels: string[]) => {
    const { id } = await c.ok('posts.save', { channels, text, action: 'now' })
    await waitForPost(c, id, 'published')
    return id as string
  }
  await out('Our new shop is open', ['x', 'bluesky'])
  await out('Two for one', ['x'])
  const before = await out('Opening soon', ['bluesky'])
  const db = serverDb(s)
  db.run('UPDATE post_targets SET published_at = published_at - ? WHERE post_id = ?', [
    8 * 86400_000,
    before,
  ])
  // Someone pressed a link to the website.
  db.run("INSERT INTO counted_links VALUES ('a1b2c3d4', 'https://shop.com', ?, 'bluesky')", [
    before,
  ])
  db.run("INSERT INTO link_visits VALUES ('go/a1b2c3d4', ?, 4)", [
    new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }),
  ])
  // My Page's was counted too long ago to say what came this week.
  for (const [channel, ago, count] of [
    ['bluesky', 7, 1150],
    ['facebook', 40, 100],
  ] as const)
    db.run(
      'INSERT INTO followers (channel_id, account_id, day, count) SELECT id, account_id, ?, ? FROM channels WHERE id = ?',
      [new Date(Date.now() - ago * 86400_000).toISOString().slice(0, 10), count, channel],
    )
  db.close()
  up.clear()
  over(1)
  await look()
  await until(async () => heard().length > 0)
  expect(heard()[0]).toMatchObject({
    title: 'Your week: 2 posts',
    body: '13 engagements, 4 clicks to your website, and 50 more followers. 13 engagements the week before. The best: “Our new shop is open”. Nothing is planned for the next 7 days yet. Open it for the newest numbers from X.',
    url: `${s.base}analytics?days=7`,
  })
  // X bills each read, so it is only asked when someone looks.
  expect(up.find((x) => x.host === 'api.x.com')).toEqual([])
  // Said once, and not a day late (the server was off).
  await look()
  over(30)
  await look()
  expect(heard()).toHaveLength(1)

  // The days below are those of UTC: in New York it may still be the day before.
  await c.ok('settings.saveGeneral', { timezone: 'UTC', weeklyGoal: 2 })
  // The next time it says what is planned, which channel has nothing yet, and which holidays come.
  const day = (days: number) => new Date(Date.now() + days * 86400_000)
  const ics = (d: Date) => d.toISOString().slice(0, 10).replaceAll('-', '')
  up.state.feeds['/holidays.ics'] = [
    'BEGIN:VCALENDAR',
    ...[
      [`DTSTART;VALUE=DATE:${ics(day(9))}`, `DTEND;VALUE=DATE:${ics(day(12))}`, 'SUMMARY:Tet'],
      [`DTSTART:${ics(day(5))}T170000Z`, `DTEND:${ics(day(7))}T170000Z`, 'SUMMARY:Fair'],
      [`DTSTART;VALUE=DATE:${ics(day(40))}`, 'SUMMARY:Far away'],
      // One that is on today comes again.
      [`DTSTART;VALUE=DATE:${ics(day(0))}`, 'SUMMARY:Market'],
      [`DTSTART;VALUE=DATE:${ics(day(10))}`, 'SUMMARY:Market'],
    ].flatMap((e) => ['BEGIN:VEVENT', ...e, 'END:VEVENT']),
    'END:VCALENDAR',
  ].join('\r\n')
  await c.ok('otherCalendars.add', { url: 'https://files.example/holidays.ics' })
  for (const [text, days] of [
    ['Three for two', 3],
    ['Next month', 30],
  ] as const) {
    const scheduledAt = new Date(Date.now() + days * 86400_000)
    await c.ok('posts.save', { channels: ['x'], text, scheduledAt, action: 'schedule' })
  }
  up.clear()
  over(1)
  await look()
  await until(async () => heard().length > 0)
  const [tet, market] = [9, 10].map((n) =>
    day(n).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }),
  )
  expect(heard()[0].body).toContain(
    `You reached your goal. Planned for the next 7 days: 1 post, none on Bluesky yet. Your goal is 2. Coming up: Tet on ${tet} and Market on ${market}.`,
  )

  const page = track(await browser.newPage())
  await login(page, 'full', 'Desk')
  await page.goto(heard()[0].url)
  await see(page.getByRole('button', { name: '7 days', exact: true, pressed: true }))
  await shot(page, 'week')
})
