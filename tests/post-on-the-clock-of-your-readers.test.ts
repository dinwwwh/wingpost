// You live in one place and your readers in another: a channel's posting times are on their clock.
import { beforeAll, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track } from './browser'
import { type Client, connectAll, cutOff, mcpClient, signIn, until } from './harness'

openBrowser()
const NEW_YORK = 'America/New_York'
const clock = (d: Date, timeZone: string) =>
  new Date(d).toLocaleTimeString('en-GB', { timeZone, hour: '2-digit', minute: '2-digit' })
let c: Client
/** The year of the next 1 March, when New York is not on summer time yet. */
const year = new Date().getUTCFullYear() + 1

const open = async (...dates: string[]) =>
  Object.values(
    await c.ok<Record<string, any[]>>('posts.openTimes', { dates, channels: ['x'] }),
  ).map((day) => day.map((o) => o.time))

beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  await c.ok('settings.saveGeneral', { timezone: 'Asia/Ho_Chi_Minh' })
  await c.ok('channels.setPostingTimes', { id: 'x', times: ['09:00'] })
})

test('you pick their time zone, and see their clock beside yours', async () => {
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'full', 'Desk')
  await page.goto(new URL('settings/channels', s.base).href)
  const zone = page.getByLabel('Time zone of its posting times')
  await zone.selectOption('America/New_York')
  await see(page.locator('.toast'), 'Saved. Posts already scheduled stay at their time.')
  await until(async () => (await zone.inputValue()) === 'America/New_York')
  await shot(page, 'readers-time-zone')
  await page.getByRole('link', { name: /^Queue/ }).click()
  await page.getByRole('button', { name: 'Posting times' }).click()
  const row = page.locator('.qs-row')
  await see(row.filter({ hasText: 'Me on X' }), 'In New York:')
  expect(await row.filter({ hasText: 'My Page' }).innerText()).not.toContain('New York')
  await shot(page, 'readers-posting-times')

  await page.getByRole('button', { name: 'New post', exact: true }).click()
  const box = page.getByRole('dialog')
  await box.getByLabel('Date').fill(`${year}-03-01`)
  await box.getByLabel('Time', { exact: true }).fill('08:00')
  // The evening before, there.
  await see(box, ' 8:00 PM in New York)')
  await shot(page, 'readers-clock')
  await page.setViewportSize({ width: 360, height: 740 })
  expect(await cutOff(page, 360)).toEqual([])
  await shot(page, 'readers-clock-phone')
  await page.close()
  expect((await c.ok('audit.list', { action: 'channel.timezone' }))[0].summary).toBe(
    'Set X posting times to the time in America/New York',
  )
})

test('9:00 there stays 9:00, also when their clocks change and yours do not', async () => {
  // Clocks in New York go an hour ahead in the middle of March.
  expect(await open(`${year}-03-01`, `${year}-03-20`)).toEqual([['21:00'], ['20:00']])
  // Monday evening there is Tuesday morning here.
  await c.ok('channels.setPostingTimes', { id: 'x', times: ['20:00 1'] })
  const monday = [1, 2, 3, 4, 5, 6, 7].find(
    (d) => new Date(Date.UTC(year, 1, d)).getUTCDay() === 1,
  )!
  expect(await open(`${year}-02-0${monday}`, `${year}-02-0${monday + 1}`)).toEqual([[], ['08:00']])
})

test('Add to queue goes by their clock, on each channel by its own', async () => {
  await c.ok('channels.setPostingTimes', { id: 'x', times: ['09:15'] })
  await c.ok('channels.setPostingTimes', { id: 'bluesky', times: ['07:30'] })
  const at = async (channel: string, text: string) =>
    (await c.ok('posts.save', { channels: [channel], text, action: 'queue' })).scheduledAt as Date
  const first = await at('x', 'Good morning, New York')
  const second = await at('x', 'And again')
  expect([first, second].map((d) => clock(d, NEW_YORK))).toEqual(['09:15', '09:15'])
  expect(+new Date(second)).toBeGreaterThan(+new Date(first))
  expect(clock(await at('bluesky', 'Chào buổi sáng'), 'Asia/Ho_Chi_Minh')).toBe('07:30')

  // An assistant hears whose clock it is.
  const { token } = await c.ok('tokens.create', { name: 'Reader', scope: 'read' })
  const list = await mcpClient(s.base, token)('tools/call', {
    name: 'list_channels',
    arguments: {},
  })
  const { items } = list.body.result.structuredContent
  expect(items.find((x: any) => x.id === 'x').posting_times_zone).toBe('America/New_York')
  expect(items.find((x: any) => x.id === 'bluesky')).not.toHaveProperty('posting_times_zone')

  // A posting time changed: the posts still at the old one are found by that clock too.
  await c.ok('channels.setPostingTimes', { id: 'x', times: ['10:00'] })
  const old = [{ channel: 'x', time: '09:15' }]
  expect(await c.ok('posts.atOldTimes', old)).toBe(2)
  expect(await c.ok('posts.leaveOldTimes', old)).toBe(2)
  const moved = (await c.ok<any[]>('posts.list', { channels: ['x'] })).map((p) => p.scheduledAt)
  expect(moved.map((d) => clock(d, NEW_YORK))).toEqual(['10:00', '10:00'])

  // You move, they do not: what goes to them only stays at its moment.
  await c.ok('settings.saveGeneral', { timezone: 'Europe/Paris', keepClock: true })
  const later = await c.ok<any[]>('posts.list', { channels: ['x', 'bluesky'] })
  expect(
    later
      .map((p) => clock(p.scheduledAt, p.channels[0] === 'x' ? 'America/New_York' : 'Europe/Paris'))
      .toSorted(),
  ).toEqual(['07:30', '10:00', '10:00'])
  expect(await c.err('channels.setTimezone', { id: 'x', timezone: 'Mars/Base' })).toContain(
    'Unknown time zone',
  )
})

test('a post that repeats stays at 9:00 for them too, unless it also goes to readers elsewhere', async () => {
  await c.ok('settings.saveGeneral', { timezone: 'Asia/Ho_Chi_Minh' })
  // 9:00 in New York, some weeks before their clocks change.
  const start = new Date(`${year}-02-20T14:00:00Z`)
  const times = async (channels: string[], repeatUntil?: string) => {
    const { id } = await c.ok('posts.save', {
      channels,
      text: `Weekly on ${channels.join()} ${repeatUntil}`,
      scheduledAt: start,
      action: 'schedule',
      repeat: 'week',
      repeatUntil,
    })
    const to = new Date(+start + 36 * 86400_000)
    const all = await c.ok<any[]>('posts.calendar', { from: start, to })
    return all.filter((p) => p.id === id && p.again).map((p) => clock(p.scheduledAt, NEW_YORK))
  }
  expect(await times(['x'])).toEqual(Array(5).fill('09:00'))
  expect(await times(['x', 'bluesky'])).toContain('10:00')
  // Its last day is one on your calendar.
  expect(await times(['x'], `${year}-03-06`)).toHaveLength(2)
})
