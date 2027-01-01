// The events in a calendar become posts by themselves, some days before each.
import { beforeAll, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, connectAll, serverDb, signIn, until } from './harness'

openBrowser()

let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  await c.ok('settings.saveGeneral', { timezone: 'Asia/Saigon' })
})
const posts = (): Promise<any[]> => c.ok('posts.list', {})

const HOUR = 3600_000
/** The day in Saigon (UTC+7) some hours from now, and the time there. */
const there = (hours: number) => new Date(Date.now() + (7 + hours) * HOUR).toISOString()
const day = (days: number, at = there(-1)) =>
  new Date(Date.parse(at.slice(0, 10)) + days * 24 * HOUR).toISOString().slice(0, 10)
const ics = (...events: string[][]) =>
  [
    'BEGIN:VCALENDAR',
    'X-WR-CALNAME:Gigs',
    ...events.flatMap((e) => ['BEGIN:VEVENT', ...e, 'END:VEVENT']),
    'END:VCALENDAR',
  ].join('\r\n')
const event = (uid: string, title: string, date: string, ...more: string[]) => [
  `UID:${uid}`,
  `SUMMARY:${title}`,
  `DTSTART:${date.replaceAll('-', '')}T190000`,
  `DTEND:${date.replaceAll('-', '')}T210000`,
  ...more,
]

/** The time until the next look is over; waits until it is done. */
async function look(kind = 'feeds') {
  const db = serverDb(s)
  db.run("UPDATE jobs SET run_at = 0 WHERE kind = ? AND status = 'pending'", [kind])
  const next = db.query("SELECT 1 FROM jobs WHERE kind = ? AND status = 'pending' AND run_at > ?")
  await until(async () => !!next.get(kind, Date.now()))
  db.close()
}

test('each event in a calendar becomes a post three days before, with its day, place and page', async () => {
  const weekly = event('open', 'Open stage', day(-4), 'RRULE:FREQ=WEEKLY')
  up.state.feeds['/gigs.ics'] = ics(
    event(
      'jazz',
      'Jazz night',
      day(3),
      'LOCATION:Cafe Lan',
      'URL:https://files.example/article',
      'DESCRIPTION:<b>Free</b> entry',
    ),
    event(
      'call',
      'Zoom talk',
      day(3),
      'LOCATION:https://us02web.zoom.us/j/123',
      'DESCRIPTION:Join at https://meet.google.com/abc. Tickets: https://files.example/hero.',
    ),
    event('later', 'Poetry', day(6)),
    event('off', 'Rock night', day(3)),
    weekly,
  )
  await c.ok('otherCalendars.add', { url: 'https://files.example/gigs.ics' })

  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
  await login(page, 'full', 'Notebook')
  await page.goto(`${s.base}/settings/planning`)
  await page.getByRole('button', { name: 'Add a source' }).click()
  await page.getByLabel('From').selectOption({ label: 'The events in Gigs' })
  await page.getByLabel('Days before the event').selectOption('3 days before')
  const time = there(-1).slice(11, 16)
  await page.getByLabel('Time', { exact: true }).fill(time)
  await page.getByRole('checkbox', { name: 'Bluesky' }).check()
  await page.getByRole('button', { name: 'Posts', exact: true }).click()
  await shot(page, 'events')
  await page.getByRole('button', { name: 'Add', exact: true }).click()
  await see(page.locator('.toast'), 'Each event becomes a post 3 days before')
  await see(page.locator('.feed'), 'Events in Gigs')
  await see(page.locator('.feed'), 'Out 3 days before at')
  await see(page.locator('.feed'), 'Next: Poetry')

  // One is called off at the last moment.
  up.state.feeds['/gigs.ics'] = up.state.feeds['/gigs.ics'].replace(
    'SUMMARY:Rock night',
    'STATUS:CANCELLED\r\nSUMMARY:Rock night',
  )
  await look()
  await until(async () => (await posts()).length === 3)
  const made = (await posts()).toSorted((a, b) => a.text.localeCompare(b.text))
  const date = new Date(`${day(3)}T12:00:00Z`).toLocaleDateString('en-US', {
    dateStyle: 'full',
    timeZone: 'UTC',
  })
  expect(made[0].text).toBe(
    `Jazz night\n\n${date} at 7:00 PM\nCafe Lan\n\nhttps://files.example/article`,
  )
  expect(made[1].text).toBe(`Open stage\n\n${date} at 7:00 PM`)
  // The link to join a call is not for everyone.
  expect(made[2].text).toBe(`Zoom talk\n\n${date} at 7:00 PM\n\nhttps://files.example/hero`)
  // It goes out once, also from a calendar that gives its events a new id each time.
  up.state.feeds['/gigs.ics'] = up.state.feeds['/gigs.ics'].replaceAll('UID:', 'UID:new-')
  await look('calendars')
  await look()
  expect(await posts()).toHaveLength(3)

  // Without the calendar there is nothing left to follow.
  const [cal] = await c.ok('otherCalendars.list')
  await c.ok('otherCalendars.remove', { id: cal.id })
  expect(await c.ok('feeds.list')).toEqual([])
  await page.close()
})

test('the post of an event waits for its minute, as a draft if you like, and in your language', async () => {
  const soon = there(0.2)
  up.state.feeds['/club.ics'] = ics([
    'UID:fair',
    'SUMMARY:Book fair',
    `DTSTART;VALUE=DATE:${day(1, soon).replaceAll('-', '')}`,
  ])
  await c.ok('otherCalendars.add', { url: 'https://files.example/club.ics' })
  const [cal] = await c.ok('otherCalendars.list')
  const source = {
    calendar: cal.id,
    channels: ['bluesky'],
    before: 1,
    time: soon.slice(11, 16),
    lang: 'vi',
  }
  const before = (await posts()).length
  await c.ok('feeds.add', { ...source, become: 'now', text: '{title}: {when}' })
  await look()
  const fair = async () => (await posts()).filter((p) => p.text.startsWith('Book fair'))
  await until(async () => (await posts()).length === before + 1)
  const [p] = await fair()
  expect(p.status).toBe('scheduled')
  expect(new Date(p.scheduledAt).toISOString().slice(0, 16)).toBe(
    new Date(Date.parse(soon) - 7 * HOUR).toISOString().slice(0, 16),
  )
  const [year, month, date] = day(1, soon).split('-').map(Number)
  expect(p.text).toContain(`${date} tháng ${month}, ${year}`)

  const [f] = await c.ok('feeds.list')
  await c.ok('feeds.remove', { id: f.id })
  await c.ok('feeds.add', { ...source, become: 'draft', text: 'Draft: {title}' })
  await look()
  await until(async () =>
    (await posts()).some((x) => x.text === 'Draft: Book fair' && x.status === 'draft'),
  )
  expect(await c.err('feeds.add', { ...source, become: 'draft', text: '{title}' })).toContain(
    'in the list already',
  )
  // A week before is another post.
  await c.ok('feeds.add', { ...source, before: 7, become: 'draft', text: 'Soon: {title}' })
  expect(await c.ok('feeds.list')).toHaveLength(2)
})

test('the post of an event is out an hour before it begins at the latest, in English for a rare language', async () => {
  const begins = there(4 / 3)
  up.state.feeds['/talk.ics'] = ics([
    'UID:talk',
    'SUMMARY:A talk',
    `DTSTART:${begins.slice(0, 16).replace(/[-:]/g, '')}00`,
  ])
  await c.ok('otherCalendars.add', { url: 'https://files.example/talk.ics' })
  const [cal] = (await c.ok<any[]>('otherCalendars.list')).toReversed()
  const on = { channels: ['bluesky'], become: 'now', text: '{title}: {when}', lang: 'haw' }
  await c.ok('feeds.add', { ...on, calendar: cal.id, before: 0, time: '23:59' })
  await look()
  const talk = async () => (await posts()).find((p) => p.text.startsWith('A talk'))
  await until(talk)
  const at = Date.parse(`${begins.slice(0, 16)}Z`) - 8 * HOUR
  expect(+new Date((await talk()).scheduledAt)).toBe(at)
  expect((await talk()).text).toMatch(/: \w+day, \w+ \d+, \d{4} at \d+:\d\d [AP]M$/)
})
