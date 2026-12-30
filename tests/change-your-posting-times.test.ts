// Posts already in the queue follow when a posting time or the time zone is changed.
import { expect, test } from 'bun:test'

import { browser, gone, login, openBrowser, s, see, shot, track } from './browser'
import { connectAll, mcpClient, signIn, until, waitForPost } from './harness'

openBrowser()

test('posts still at an old posting time move to the new one on their own day with one button', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  await c.ok('settings.saveGeneral', { timezone: 'Asia/Saigon' })
  await c.ok('channels.setPostingTimes', { id: 'x', times: ['09:00'] })
  await c.ok('channels.setPostingTimes', { id: 'facebook', times: [] })
  await c.ok('channels.setPostingTimes', { id: 'bluesky', times: ['09:00', '12:00'] })
  // 9:00 in Saigon is 2:00 in UTC.
  const at = (days: number, utc: string) =>
    new Date(`${new Date(Date.now() + days * 86400_000).toISOString().slice(0, 10)}T${utc}Z`)
  const add = async (text: string, when: Date, more: object = {}) =>
    (
      await c.ok('posts.save', {
        channels: ['x'],
        text,
        scheduledAt: when,
        action: 'schedule',
        ...more,
      })
    ).id as string
  const first = await add('First', at(3, '02:00'))
  const second = await add('Second', at(5, '02:00'))
  const noon = await add('Own time', at(3, '05:30'))
  const both = await add('On both', at(6, '02:00'), { channels: ['x', 'bluesky'] })
  const weekly = await add('Weekly', at(7, '02:00'), { repeat: 'week' })
  const page = await add('By the default time', at(4, '02:00'), { channels: ['facebook'] })
  // Two on one day, and one the day after that was written before them.
  const after = await add('The day after', at(11, '02:00'))
  const one = await add('One', at(10, '02:00'))
  const two = await add('Two', at(10, '02:00'))

  const p = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(p, 'full', 'Desk')
  await p.getByRole('link', { name: /^Queue/ }).click()
  await p.getByRole('button', { name: 'Posting times' }).click()
  const times = p.getByRole('region', { name: 'Posting times' })
  const row = (name: string) => times.locator('.qs-row', { hasText: name })
  await see(row('My Page'), 'Default time: 9:00 AM')
  expect(await times.innerText()).not.toContain('old posting time')
  const addTime = async (name: string, time: string) => {
    await row(name).getByRole('button', { name: 'Add time' }).click()
    await row(name).locator('input[type=time]').fill(time)
    await row(name).locator('input[type=time]').press('Enter')
  }
  await times.getByRole('button', { name: 'Remove 9:00 AM for Me on X' }).click()
  await addTime('Me on X', '18:00')
  // The first time of its own takes the place of the default time.
  await addTime('My Page', '08:00')
  await see(times, '6 scheduled posts are still at an old posting time.')
  await shot(p, 'old-times')
  await times.getByRole('button', { name: 'Move them' }).click()
  await times.getByRole('button', { name: 'Click again to move 6 posts' }).click({ delay: 500 })
  await see(p.locator('.toast'), 'Moved 6 posts.')
  await until(async () => !(await times.innerText()).includes('old posting time'))
  const [said] = await c.ok<any[]>('audit.list', { action: 'post.move' })
  expect(said.summary).toBe('Moved 6 posts to the new posting times')

  const when = async (id: string) => (await c.ok('posts.get', { id })).scheduledAt
  expect(await when(first)).toEqual(at(3, '11:00'))
  expect(await when(second)).toEqual(at(5, '11:00'))
  expect(await when(page)).toEqual(at(4, '01:00'))
  // Only one fits on a day: the soonest first, the others go on from there.
  expect(await when(one)).toEqual(at(10, '11:00'))
  expect(await when(two)).toEqual(at(11, '11:00'))
  expect(await when(after)).toEqual(at(12, '11:00'))
  // A time picked by hand, one still a posting time of Bluesky, and one that repeats: as they were.
  expect(await when(noon)).toEqual(at(3, '05:30'))
  expect(await when(both)).toEqual(at(6, '02:00'))
  expect(await when(weekly)).toEqual(at(7, '02:00'))
  await p.context().close()
})

test('after a move abroad, scheduled posts go out at the same moment, or keep their time on the clock when asked', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  await c.ok('settings.saveGeneral', { timezone: 'Asia/Saigon' })
  const day = `${new Date().getUTCFullYear() + 1}-01-05`
  const save = async (more: object) =>
    (await c.ok('posts.save', { channels: ['x'], text: 'Good morning', ...more })).id as string
  const post = await save({ scheduledAt: new Date(`${day}T02:00:00Z`), action: 'schedule' })
  const weekly = await save({
    scheduledAt: new Date(`${day}T03:00:00Z`),
    action: 'schedule',
    repeat: 'week',
  })
  const out = await save({ action: 'now' })
  await waitForPost(c, out, 'published')
  const idea = await save({ action: 'draft' })
  const at = async (id: string) =>
    ((await c.ok('posts.get', { id })).scheduledAt as Date).toISOString().slice(11, 16)

  const p = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(p, 'full', 'Desk')
  await p.goto(`${s.base}settings/general`)
  const already = p.getByLabel('Posts already scheduled')
  const zone = p.getByLabel('Time zone')
  await see(zone)
  expect(await already.count()).toBe(0)
  const change = async (to: string, keep?: string) => {
    await zone.selectOption(to)
    if (keep) await already.selectOption({ label: keep })
    if (keep) await shot(p, 'new-zone')
    await p.getByRole('button', { name: 'Save changes' }).click()
    await until(async () => (await c.ok('state')).general.timezone === to)
    await until(async () => !(await already.count()))
  }
  await change('Asia/Tokyo')
  expect([await at(post), await at(weekly)]).toEqual(['02:00', '03:00'])
  // 11:00 AM in Tokyo stays 11:00 AM in Paris.
  await change('Europe/Paris', 'Keep their time: 9:00 stays 9:00')
  expect([await at(post), await at(weekly)]).toEqual(['10:00', '11:00'])
  expect((await c.ok('posts.get', { id: out })).status).toBe('published')
  expect((await c.ok('posts.get', { id: idea })).scheduledAt).toBe(null)
  // One due within the hour: that time is over in Tokyo, so it stays, and is not counted.
  const soon = new Date(Date.now() + 3600_000)
  const next = await save({ scheduledAt: soon, action: 'schedule' })
  await change('Asia/Tokyo', 'Keep their time: 9:00 stays 9:00')
  expect(await at(next)).toBe(soon.toISOString().slice(11, 16))
  const waiting = await c.ok('posts.list', { status: ['scheduled'] })
  expect((await c.ok('audit.list', { limit: 5 })).map((a: any) => a.summary)).toContain(
    `Moved ${waiting.length - 1} posts to keep their time on the clock`,
  )
  await c.ok('posts.remove', { id: next })
  await p.context().close()
})

test('a posting time can be on some days only: 9:00 on weekdays, 11:00 at the weekend', async () => {
  const c = await signIn(s, 'full', 'Tablet')
  await c.ok('settings.saveGeneral', { timezone: 'Asia/Saigon' })
  for (const id of ['x', 'bluesky', 'facebook'])
    await c.ok('channels.setPostingTimes', { id, times: [] })
  for (const p of await c.ok<any[]>('posts.list', {})) await c.ok('posts.remove', { id: p.id })
  const p = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(p, 'full', 'Desk')
  await p.getByRole('link', { name: /^Queue/ }).click()
  await p.getByRole('button', { name: 'Posting times' }).click()
  const row = p.locator('.qs-row', { hasText: 'Me on X' })
  const press = (name: string) => row.getByRole('button', { name, exact: true }).click()
  await press('Add time')
  await row.locator('input[type=time]').fill('09:00')
  for (const day of ['Sat', 'Sun']) await press(day)
  await press('Add')
  await see(row, /9:00 AM Mon–Fri/)
  await press('Add time')
  await row.locator('input[type=time]').fill('10:00')
  for (const day of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']) await press(day)
  await press('Add')
  // A time is changed where it is.
  await row.getByRole('button', { name: 'Change 10:00 AM Sat, Sun for Me on X' }).click()
  await row.getByLabel('Time for Me on X').fill('11:00')
  await press('Save')
  await see(row, /11:00 AM Sat, Sun/)
  await until(async () => {
    const x = (await c.ok<any[]>('channels.list')).find((a) => a.id === 'x')
    return x.postingTimes.join() === '09:00 12345,11:00 67'
  })
  await shot(p, 'times-on-days')
  // An assistant planning your week knows them too.
  const { token } = await c.ok('tokens.create', { name: 'Planner', scope: 'draft' })
  const seen = await mcpClient(s.base, token)('tools/call', {
    name: 'list_channels',
    arguments: {},
  })
  const times = seen.body.result.structuredContent.items.map((x: any) => [x.id, x.posting_times])
  expect(times).toContainEqual(['x', ['09:00 (Mon–Fri)', '11:00 (Sat, Sun)']])
  // One without its own has the usual one.
  expect(times).toContainEqual(['bluesky', ['09:00']])

  // Add to queue: nine posts are more than a week.
  const got: string[] = []
  for (let i = 0; i < 9; i++) {
    const { scheduledAt } = await c.ok('posts.save', {
      channels: ['x'],
      text: `Post ${i}`,
      action: 'queue',
    })
    // Saigon is UTC+7.
    const there = new Date(+scheduledAt + 7 * 3600_000)
    got.push(`${there.getUTCDay()} ${there.toISOString().slice(11, 16)}`)
  }
  for (const [i, t] of got.entries()) {
    const day = +t[0]
    expect(t.slice(2)).toBe(day === 0 || day === 6 ? '11:00' : '09:00')
    // One each day, none left out.
    if (i) expect(day).toBe((+got[i - 1][0] + 1) % 7)
  }

  // Saturday is taken off: the post of that day is offered a new time, the others stay.
  await row.getByRole('button', { name: 'Change 11:00 AM Sat, Sun for Me on X' }).click()
  await press('Sat')
  await press('Save')
  const sat = got.filter((t) => t[0] === '6').length
  await see(p.getByRole('region', { name: 'Posting times' }), `${sat} scheduled post`)

  // The same time added on more days is one time.
  expect(await c.ok('channels.setPostingTimes', { id: 'x', add: '09:00 67' })).toEqual([
    '09:00',
    '11:00 7',
  ])
  expect(await c.err('channels.setPostingTimes', { id: 'x', add: '09:00 8' })).toContain(
    '09:00 8 is not a time.',
  )
  const audit = (await c.ok('audit.list', {})).map((a: any) => a.summary)
  expect(audit[0]).toBe('Set X posting times to 09:00 and 11:00 (Sun)')
  await p.context().close()
})

test('a posting time can be kept for a label, so each subject has its own times', async () => {
  const c = await signIn(s, 'full', 'Phone')
  await c.ok('settings.saveGeneral', { timezone: 'UTC' })
  for (const p of await c.ok<any[]>('posts.list', {})) await c.ok('posts.remove', { id: p.id })
  for (const id of ['x', 'bluesky', 'facebook'])
    await c.ok('channels.setPostingTimes', { id, times: [] })
  const p = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(p, 'full', 'Desk')
  await p.getByRole('link', { name: /^Queue/ }).click()
  await p.getByRole('button', { name: 'Posting times' }).click()
  const row = p.locator('.qs-row', { hasText: 'Me on X' })
  const press = (name: string) => row.getByRole('button', { name, exact: true }).click()
  await press('Add time')
  await row.locator('input[type=time]').fill('10:00')
  await row.getByLabel('Only for posts with the label').fill('Tips')
  await shot(p, 'time-for-a-label-form')
  await press('Add')
  await see(row, /10:00 AM\s+Tips/)
  // Every other post still has the default time.
  await see(row, 'Other posts: 9:00 AM')
  await until(async () => {
    const x = (await c.ok<any[]>('channels.list')).find((a) => a.id === 'x')
    return x.postingTimes.join() === '10:00 #Tips'
  })

  // Add to queue: a tip goes to its own times, anything else never does.
  const queue = async (text: string, labels: string[], channels = ['x']) => {
    const { scheduledAt } = await c.ok('posts.save', { channels, text, labels, action: 'queue' })
    return new Date(scheduledAt).toISOString().slice(11, 16)
  }
  expect(await queue('Tip one', ['tips'])).toBe('10:00')
  expect(await queue('Tip two', ['Launch', 'Tips'])).toBe('10:00')
  expect(await queue('Tip three', ['Tips'], ['x', 'bluesky'])).toBe('10:00')
  expect(await queue('News', ['Launch'])).toBe('09:00')
  expect(await queue('A thought', [])).toBe('09:00')

  // An open time brings its label, and the composer says when the post would go.
  const free = p.getByRole('button', { name: /^Write a post with the label Tips .* at 10:00 AM/ })
  await see(free.first())
  await shot(p, 'times-for-a-label')
  await free.first().click()
  const dialog = p.getByRole('dialog')
  const labels = dialog.getByRole('textbox', { name: 'Labels', exact: true })
  expect(await labels.inputValue()).toBe('Tips')
  await see(dialog, /next free posting time: .*10:00 AM/)
  await labels.fill('')
  await see(dialog, /next free posting time: .*9:00 AM/)
  await dialog.getByRole('button', { name: 'Close' }).click()
  await gone(dialog)

  // An assistant hears which time is for what.
  const { token } = await c.ok('tokens.create', { name: 'Mixer', scope: 'draft' })
  const { body } = await mcpClient(s.base, token)('tools/call', {
    name: 'list_channels',
    arguments: {},
  })
  const x = body.result.structuredContent.items.find((x: any) => x.id === 'x')
  expect(x.posting_times).toEqual(['09:00', '10:00 for Tips'])

  // The same hour can be for a label on one day and for any post on the others.
  expect(await c.ok('channels.setPostingTimes', { id: 'x', add: '10:00 67' })).toEqual([
    '10:00 #Tips',
    '10:00 67',
  ])
  expect(await c.ok('channels.setPostingTimes', { id: 'x', add: '10:00 1 #tips' })).toEqual([
    '10:00 #Tips',
    '10:00 67',
  ])
  expect(await c.err('channels.setPostingTimes', { id: 'x', add: '10:00 #a, b' })).toContain(
    'is not a time',
  )
  expect((await c.ok('audit.list', {}))[0].summary).toBe(
    'Set X posting times to 10:00 for Tips and 10:00 (Sat, Sun)',
  )
  await press('Remove 10:00 AM for Tips for Me on X')
  await until(async () => {
    const x = (await c.ok<any[]>('channels.list')).find((a) => a.id === 'x')
    return x.postingTimes.join() === '10:00 67'
  })
  await p.context().close()
})
