import { expect, test } from 'bun:test'

import { browser, gone, login, openBrowser, s, see, shot, up } from './browser'
import { connectAll, mcpClient, serverDb, signIn, until } from './harness'

openBrowser()

const DAY = 86400_000
const date = (days: number) => new Date(Date.now() + days * DAY).toISOString().slice(0, 10)
const compact = (iso: string) => iso.replaceAll('-', '')
const event = (...lines: string[]) => ['BEGIN:VEVENT', ...lines, 'END:VEVENT']
const calendar = (name: string, ...events: string[][]) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `X-WR-CALNAME:${name}`,
    ...events.flat(),
    'END:VCALENDAR',
  ].join('\r\n')

test('the link Google gives to share a calendar works, and for a private one you read which to copy', async () => {
  const c = await signIn(s, 'full', 'Shelf')
  const at = (id: string) =>
    `calendar.google.com/calendar/ical/${encodeURIComponent(id)}/public/basic.ics`
  up.state.sheets[at('gigs@group.calendar.google.com')] = calendar(
    'Gigs',
    event('UID:1', `DTSTART;VALUE=DATE:${compact(date(3))}`, 'SUMMARY:Jazz'),
  )
  const google = 'https://calendar.google.com/calendar'
  const cid = btoa('gigs@group.calendar.google.com')
  expect(await c.ok('otherCalendars.add', { url: `${google}/u/0?cid=${cid}` })).toEqual({
    name: 'Gigs',
  })
  up.fail['ann%40gmail.com/public'] = { status: 404, body: {} }
  expect(
    await c.err('otherCalendars.add', { url: `${google}/embed?src=ann%40gmail.com&ctz=UTC` }),
  ).toContain('copy the “Secret address in iCal format”')
  // Outlook gives the link of a page beside the one for other apps.
  up.state.sheets['outlook.live.com/owa/calendar/1/2/calendar.ics'] = calendar('Shifts')
  const url = 'https://outlook.live.com/owa/calendar/1/2/calendar.html'
  expect(await c.ok('otherCalendars.add', { url })).toEqual({ name: 'Shifts' })
  for (const { id } of await c.ok('otherCalendars.list'))
    await c.ok('otherCalendars.remove', { id })
})

test('public holidays and your own events are on the days of the Calendar', async () => {
  const c = await signIn(s, 'full', 'Desk')
  await c.ok('settings.finishSetup')
  await connectAll(c)
  up.state.feeds['/holidays/vn.ics'] = calendar(
    'Vietnam Holidays',
    event(
      'UID:1',
      `DTSTART;VALUE=DATE:${compact(date(0))}`,
      `DTEND;VALUE=DATE:${compact(date(2))}`,
      'SUMMARY:Vietnam: Tet\\, the first days',
    ),
    event('UID:2', `DTSTART;VALUE=DATE:${compact(date(40))}`, 'SUMMARY:Vietnam: Reunification Day'),
    event('UID:3', 'DTSTART;VALUE=DATE:20190101', 'SUMMARY:Vietnam: Long ago'),
  )
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  await login(page, 'full', 'Browser')
  await page.goto(`${s.base}settings/planning`)
  const card = page.locator('.card', { hasText: 'Holidays and events in your Calendar' })
  const field = card.getByLabel('Address of a calendar')
  // A page that is not a calendar.
  up.state.feeds['/shop'] = '<html>Shop</html>'
  await field.fill('https://files.example/shop')
  await card.getByRole('button', { name: 'Add calendar' }).click()
  await see(page.locator('.toast'), 'There is no calendar at this address.')
  await field.fill('webcal://files.example/holidays/vn.ics?key=s3cret-address')
  await card.getByRole('button', { name: 'Add calendar' }).click()
  await see(page.locator('.toast'), 'Vietnam Holidays added')
  await see(card.locator('.sec'), 'files.example · 2 events')
  await card.scrollIntoViewIfNeeded()
  await shot(page, 'other-calendars-settings')

  // In the week, today and tomorrow, without the name of the country before each.
  await page.goto(s.base)
  const today = page.locator('.dh-today .dh-other')
  await see(today, 'Tet, the first days')
  expect(await today.innerText()).toBe('Tet, the first days')
  await shot(page, 'other-calendars-week')
  await page.getByRole('button', { name: 'Month' }).click()
  await see(page.locator('.mday-today .mday-other'), 'Tet')
  await shot(page, 'other-calendars-month')
  await page.setViewportSize({ width: 390, height: 844 })
  await see(page.getByRole('button', { name: /Tet, the first days\. Show its week/ }).first())
  await shot(page, 'other-calendars-phone-month')
  await page.getByRole('button', { name: 'Week', exact: true }).click()
  await see(page.locator('.ag-today .ag-other'), 'Tet, the first days')
  await shot(page, 'other-calendars-phone')

  // While a post gets its day.
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.getByRole('button', { name: 'New post' }).first().click()
  await page.getByLabel('Date', { exact: true }).fill(date(40))
  await see(page.locator('.cm-dialog'), 'That day: Reunification Day.')

  // Someone who may only read sees the days, not where they come from.
  const reader = await signIn(s, 'read', 'Phone')
  const on = await reader.ok('otherCalendars.days', { from: date(0), to: date(1) })
  expect(on).toEqual(
    [date(0), date(1)].map((d) => ({ date: d, time: null, title: 'Tet, the first days' })),
  )
  expect((await reader.call('otherCalendars.list')).status).toBe(403)
  // The address may be the key to a private calendar: nobody gets it again.
  const said = [
    await c.ok('otherCalendars.list'),
    await c.ok('state'),
    await c.ok('audit.list', {}),
  ]
  expect(JSON.stringify(said)).toContain('Vietnam Holidays')
  expect(JSON.stringify(said)).not.toContain('s3cret-address')

  // An AI app that reads the posts of those days hears of them; one for one group does not.
  const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'read' })
  const ask = async (args: object) => {
    const r = await mcpClient(s.base, token)('tools/call', { name: 'list_posts', arguments: args })
    return JSON.parse(r.body.result.content[0].text)
  }
  expect((await ask({ from: date(0), to: date(3) })).also_on).toEqual(
    [date(0), date(1)].map((d) => ({ date: d, title: 'Tet, the first days' })),
  )
  expect(await ask({})).not.toHaveProperty('also_on')
  // A moment is on the day it is here: that evening two hours west of here is the day after.
  expect(
    await ask({ from: `${date(1)}T23:30:00-02:00`, to: `${date(2)}T10:00:00Z` }),
  ).not.toHaveProperty('also_on')
  expect(await ask({ from: date(0), to: date(3), channel: 'x' })).toHaveProperty('also_on')

  await page.goto(`${s.base}settings/planning`)
  await card.getByRole('button', { name: 'Remove Vietnam Holidays' }).click()
  await page.waitForTimeout(700)
  await card.getByRole('button', { name: 'Click again to remove' }).click()
  await gone(card.locator('.sec'))
  const log = (await c.ok('audit.list', {})).map((x: any) => x.summary)
  expect(log).toContain('Added the calendar “Vietnam Holidays”')
  expect(log).toContain('Removed the calendar “Vietnam Holidays”')
  expect(await c.ok('otherCalendars.days', { from: date(0), to: date(1) })).toEqual([])
  expect(
    serverDb(s).query("select count(*) n from secrets where name like 'calendar.%'").get(),
  ).toEqual({ n: 0 })
})

test('what comes back for many years, takes months or was moved far is there too', async () => {
  const c = await signIn(s, 'full', 'Desk')
  const day = (n: number) => `;VALUE=DATE:${compact(date(n))}`
  up.state.feeds['/old.ics'] = calendar(
    'Old',
    event('UID:a', 'DTSTART;VALUE=DATE:20000101', 'RRULE:FREQ=DAILY', 'SUMMARY:Open'),
    event(
      'UID:b',
      `DTSTART;VALUE=DATE:1972${compact(date(20)).slice(4)}`,
      'RRULE:FREQ=YEARLY',
      'SUMMARY:Founded',
    ),
    event('UID:c', `DTSTART${day(-90)}`, 'RRULE:FREQ=DAILY;COUNT=2', 'SUMMARY:Sale'),
    event('UID:c', `RECURRENCE-ID${day(-90)}`, `DTSTART${day(20)}`, 'SUMMARY:Sale (moved)'),
    event(
      'UID:d',
      `DTSTART${day(-80)}`,
      `DTEND${day(40)}`,
      'RRULE:FREQ=YEARLY',
      'SUMMARY:Exhibition',
    ),
  )
  await c.ok('otherCalendars.add', { url: 'https://files.example/old.ics' })
  const found = await c.ok('otherCalendars.days', { from: date(20), to: date(20) })
  expect(found.map((d: any) => d.title)).toEqual(['Exhibition', 'Founded', 'Open', 'Sale (moved)'])
})

test('a calendar with a weekly class shows each one, moved and left out as in your own app', async () => {
  const c = await signIn(s, 'full', 'Desk')
  await c.ok('settings.saveGeneral', { timezone: 'Asia/Ho_Chi_Minh' })
  const at = (days: number, time: string) => `;TZID=Asia/Tokyo:${compact(date(days))}T${time}00`
  const weekly = calendar(
    'Shop',
    event(
      'UID:class',
      `DTSTART${at(-70, '1000')}`,
      `DTEND${at(-70, '1200')}`,
      'RRULE:FREQ=WEEKLY',
      `EXDATE${at(7, '1000')}`,
      'SUMMARY:Baking class',
    ),
    event(
      'UID:class',
      `RECURRENCE-ID${at(14, '1000')}`,
      `DTSTART${at(15, '1500')}`,
      `DTEND${at(15, '1600')}`,
      'SUMMARY:Baking class (moved)',
    ),
    event(
      'UID:off',
      `DTSTART;VALUE=DATE:${compact(date(2))}`,
      'STATUS:CANCELLED',
      'SUMMARY:Called off',
    ),
    event(
      'UID:night',
      `DTSTART:${compact(date(3))}T150000Z`,
      `DTEND:${compact(date(3))}T170000Z`,
      'SUMMARY:Night market',
    ),
    // Outlook has names of its own for time zones, and says in the file what they are.
    [
      'BEGIN:VTIMEZONE',
      'TZID:Tokyo Standard Time',
      'BEGIN:STANDARD',
      'DTSTART:16010101T000000',
      'TZOFFSETFROM:+0900',
      'TZOFFSETTO:+0900',
      'END:STANDARD',
      'END:VTIMEZONE',
    ],
    event(
      'UID:outlook',
      `DTSTART;TZID=Tokyo Standard Time:${compact(date(5))}T110000`,
      `DTEND;TZID=Tokyo Standard Time:${compact(date(5))}T113000`,
      'SUMMARY:Tasting',
    ),
    event('UID:loop', `DTSTART:${compact(date(1))}T000000Z`, 'RRULE:FREQ=MINUTELY', 'SUMMARY:Tick'),
    event('UID:bad', 'DTSTART:nonsense', 'SUMMARY:Broken'),
  )
  up.state.feeds['/shop.ics'] = weekly
  for (const x of await c.ok('otherCalendars.list'))
    await c.ok('otherCalendars.remove', { id: x.id })
  await c.ok('otherCalendars.add', { url: 'https://files.example/shop.ics' })
  const all = () => c.ok('otherCalendars.days', { from: date(0), to: date(16) })
  expect(await all()).toEqual([
    { date: date(0), time: '08:00', title: 'Baking class' },
    // Until midnight here: not on the next day.
    { date: date(3), time: '22:00', title: 'Night market' },
    { date: date(5), time: '09:00', title: 'Tasting' },
    { date: date(15), time: '13:00', title: 'Baking class (moved)' },
  ])
  expect(
    (await c.call('otherCalendars.add', { url: 'https://files.example/shop.ics' })).status,
  ).toBe(409)

  // Not every program writes them by the book: with a mark at the start, several in one file, or a
  // line that makes no sense.
  const loose = (n: string, ...more: string[]) =>
    calendar(
      n,
      event(`UID:${n}`, ...more, `DTSTART;VALUE=DATE:${compact(date(20))}`, `SUMMARY:${n}`),
    )
  up.state.feeds['/loose.ics'] =
    `\uFEFF${loose('Market', 'no colon here')}\r\n${loose('Fair', 'DESCRIPTION:long', ' and longer')}\r\n${loose('Fair')}\r\n`
  expect(await c.ok('otherCalendars.add', { url: 'https://files.example/loose.ics' })).toEqual({
    name: 'Market',
  })
  const later = await c.ok('otherCalendars.days', { from: date(20), to: date(20) })
  expect(later.map((x: any) => x.title).toSorted()).toEqual(['Fair', 'Market'])

  // One on a server at home. A public address cannot lead there.
  up.state.feeds['/home.ics'] = calendar(
    'Home',
    event('UID:h', `DTSTART;VALUE=DATE:${compact(date(30))}`, 'SUMMARY:Cleaning'),
  )
  const added = await c.ok('otherCalendars.add', {
    url: 'http://me:s3cret@192.168.1.9:5232/home.ics',
  })
  expect(added).toEqual({ name: 'Home' })
  const [asked] = up.find((x) => x.path === '/home.ics')
  expect(asked.headers.authorization).toBe(`Basic ${btoa('me:s3cret')}`)
  expect(JSON.stringify(await c.ok('otherCalendars.list'))).not.toContain('s3cret')
  expect(await c.err('otherCalendars.add', { url: 'https://files.example/to-metadata' })).toContain(
    'is a private address',
  )

  // Read again now and then. When it cannot be read, what was there stays.
  // Once the last reading is over: until then the job sets its own next time.
  const again = () =>
    until(
      async () =>
        serverDb(s)
          .query("update jobs set run_at = 0 where kind = 'calendars' and status = 'pending'")
          .run().changes,
    )
  up.state.feeds['/shop.ics'] = weekly.replace('Night market', 'Day market')
  await again()
  await until(async () => (await all()).some((x: any) => x.title === 'Day market'))
  up.fail['files.example/shop.ics'] = { status: 503, body: 'down' }
  await again()
  await until(async () => (await c.ok('otherCalendars.list'))[0].error?.includes('503'))
  expect(await all()).toHaveLength(4)
  delete up.fail['files.example/shop.ics']
})
