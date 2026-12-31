// A post that goes out again and again: every day, week, two weeks or month, or back into the queue.
import { beforeEach, describe, expect, test } from 'bun:test'

import { addDays, fromZoned } from '../src/app/time'
import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  dayIn,
  mcpClient,
  nextClockChange,
  serverDb,
  signIn,
  until,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

const ZONE = 'America/New_York'
const DAY = 86400_000
let c: Client
beforeEach(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  await c.ok('settings.saveGeneral', { timezone: ZONE })
  for (const p of await c.ok('posts.list', { status: ['scheduled', 'failed'] }))
    await c.ok('posts.remove', { id: p.id })
})
const waiting = (): Promise<any[]> => c.ok('posts.list', { status: ['scheduled'] })
const clock = (t: Date | string) =>
  new Date(t).toLocaleTimeString('en-GB', { timeZone: ZONE, timeStyle: 'short' })

/** Makes a waiting post's turn come now. It must have one: a post without it would never go out. */
function comeDue(id: string) {
  const db = serverDb(s)
  const { changes } = db.run('UPDATE jobs SET run_at = ? WHERE dedupe_key = ?', [
    Date.now(),
    `post:${id}`,
  ])
  db.close()
  expect(changes).toBe(1)
}

/** Makes the next time of a repeating post that failed come now. */
async function nextComes(id: string) {
  const db = serverDb(s)
  const key = `repeat:${id}`
  const job: any = db.query('SELECT payload FROM jobs WHERE dedupe_key = ?').get(key)
  expect(JSON.parse(job.payload).at).toBeGreaterThan(Date.now())
  db.run('UPDATE jobs SET run_at = ? WHERE dedupe_key = ?', [Date.now(), key])
  db.close()
  await until(async () => (await waiting()).length > 0)
}

/** Schedules a post, then makes its time `was`, with its turn come now. */
async function due(was: Date, more: object) {
  const p = await c.ok('posts.save', {
    channels: ['bluesky'],
    text: 'Weekly notes',
    scheduledAt: new Date(Date.now() + DAY),
    action: 'schedule',
    ...more,
  })
  const db = serverDb(s)
  db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [+was, p.id])
  db.close()
  comeDue(p.id)
  return p.id as string
}

describe('a post that repeats', () => {
  test('goes out, and the same post waits for the same time a week later, until it is deleted', async () => {
    const png = await uploadPng(c, 'desk.png')
    const p = await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Office hours today',
      overrides: { x: 'Office hours on X' },
      thread: ['Bring questions'],
      firstComment: 'See you there',
      media: [{ id: png.id, alt: 'My desk' }],
      repeat: 'week',
      action: 'now',
    })
    const out = await waitForPost(c, p.id, 'published')
    expect(out.repeat).toBeNull()
    const [next, ...more] = await waiting()
    expect(more).toEqual([])
    expect(next).toMatchObject({
      repeat: 'week',
      channels: ['x', 'bluesky'],
      text: 'Office hours today',
      overrides: { x: 'Office hours on X' },
      thread: ['Bring questions'],
      firstComment: 'See you there',
      media: [{ id: png.id, alt: 'My desk' }],
      publishedAt: null,
    })
    expect(next.targets.map((t: any) => [t.status, t.remoteUrl])).toEqual([
      ['pending', null],
      ['pending', null],
    ])
    expect(clock(next.scheduledAt)).toBe(clock(p.scheduledAt))
    expect(dayIn(ZONE, new Date(next.scheduledAt))).toBe(
      dayIn(ZONE, +new Date(p.scheduledAt) + 7 * DAY),
    )
    const log = await c.ok('audit.list', {})
    expect(JSON.stringify(log)).toContain('again for')

    await c.ok('posts.remove', { id: next.id })
    expect(await waiting()).toEqual([])
  })

  /** A daily post at `was` that its platform refused. */
  async function refused(was: Date, text: string) {
    up.fail['com.atproto.repo.createRecord'] = {
      status: 400,
      body: { error: 'InvalidRequest', message: 'No' },
    }
    const id = await due(was, { text, repeat: 'day' })
    await waitForPost(c, id, 'failed')
    return id
  }
  const texts = async () => (await waiting()).map((x) => [x.text, x.repeat])

  test('one that failed is mended once, and all later ones are too, at the usual time', async () => {
    const was = new Date(Date.now() - 3 * 3600_000)
    const tomorrow = +was + DAY
    const id = await refused(was, 'Daily tpi')
    // It is the one that repeats still, on the calendar too.
    expect(await waiting()).toEqual([])
    // An hour off when the clocks change tonight.
    const range = { from: new Date(tomorrow - 7200_000), to: new Date(tomorrow + 7200_000) }
    expect((await c.ok('posts.calendar', range)).map((p: any) => [p.status, p.again])).toEqual([
      ['scheduled', true],
    ])
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Notebook')
    await page.goto(`${s.base}?post=${id}`)
    const dialog = page.getByRole('dialog')
    expect(await dialog.getByLabel('Repeat').inputValue()).toBe('day')
    await dialog.getByLabel('Post text').fill('Daily tip')
    await dialog.getByRole('button', { name: 'Publish now' }).click()
    await waitForPost(c, id, 'published')
    const [next, ...more] = await waiting()
    expect(more).toEqual([])
    expect([next.text, next.repeat, clock(next.scheduledAt)]).toEqual([
      'Daily tip',
      'day',
      clock(was),
    ])
    expect(+new Date(next.scheduledAt)).toBeGreaterThan(Date.now())
    await page.close()
    expect(errors).toEqual([])
  })

  test('one that failed and is tried again keeps to its usual time', async () => {
    const was = new Date(Date.now() - 3 * 3600_000)
    const id = await refused(was, 'Daily tip')
    // Refused again, then taken.
    up.fail['com.atproto.repo.createRecord'] = {
      status: 400,
      body: { error: 'InvalidRequest', message: 'Still no' },
    }
    await c.ok('posts.retry', { id })
    expect((await waitForPost(c, id, 'failed')).failReason).toContain('Still no')
    await c.ok('posts.retry', { id })
    await waitForPost(c, id, 'published')
    expect((await waiting()).map((x) => clock(x.scheduledAt))).toEqual([clock(was)])
  })

  test('one tried again and then mended keeps to its usual time, unless it is given another', async () => {
    const was = new Date(Date.now() - 3 * 3600_000)
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Notebook')
    const dialog = page.getByRole('dialog')
    // Not this very minute, which the composer shows already: that would change nothing.
    for (const time of [undefined, clock(new Date(Date.now() + 5 * 3600_000))]) {
      const id = await refused(was, 'Daily tpi')
      up.fail['com.atproto.repo.createRecord'] = {
        status: 400,
        body: { error: 'InvalidRequest', message: 'Still no' },
      }
      await c.ok('posts.retry', { id })
      expect((await waitForPost(c, id, 'failed')).failReason).toContain('Still no')
      await page.goto(`${s.base}?post=${id}`)
      await dialog.getByLabel('Post text').fill('Daily tip')
      if (time) await dialog.getByLabel('Time', { exact: true }).fill(time)
      await dialog.getByRole('button', { name: 'Publish now' }).click()
      await waitForPost(c, id, 'published')
      const [next] = await waiting()
      expect(clock(next.scheduledAt)).toBe(time ?? clock(was))
      await c.ok('posts.remove', { id: next.id })
    }
    await page.close()
    expect(errors).toEqual([])
  })

  test('one that failed and is left so does not stop the next, and deleting it does', async () => {
    const id = await refused(new Date(Date.now() - 3 * 3600_000), 'Daily tip')
    await nextComes(id)
    expect(await texts()).toEqual([['Daily tip', 'day']])
    expect((await c.ok('posts.get', { id })).repeat).toBeNull()
    // Tried again, it makes no second one.
    await c.ok('posts.retry', { id })
    await waitForPost(c, id, 'published')
    expect(await texts()).toHaveLength(1)

    await c.ok('posts.remove', { id: (await waiting())[0].id })
    const gone = await refused(new Date(Date.now() - 3 * 3600_000), 'Not again')
    await c.ok('posts.remove', { id: gone })
    const day = { from: new Date(), to: new Date(Date.now() + 3 * DAY) }
    expect(await c.ok('posts.calendar', day)).toEqual([])
  })

  test('published now, it goes out again when the composer says', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Notebook')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('Monday notes')
    await dialog.getByLabel('Date').fill(dayIn(ZONE, Date.now() + 2 * DAY))
    await dialog.getByLabel('Time', { exact: true }).fill('09:15')
    await dialog.getByLabel('Repeat').selectOption('Every week')
    await see(dialog.getByText('Goes out again'), '9:15 AM')
    await dialog.getByRole('button', { name: 'Publish now' }).click()
    // Not the post itself, about to go out.
    const next = await until(async () =>
      (await waiting()).find((p) => +new Date(p.scheduledAt) > Date.now() + DAY),
    )
    expect([dayIn(ZONE, new Date(next.scheduledAt)), clock(next.scheduledAt)]).toEqual([
      dayIn(ZONE, Date.now() + 9 * DAY),
      '09:15',
    ])
    await page.close()
    expect(errors).toEqual([])
  })

  test('three weeks late, it goes out once, and next at a time still to come', async () => {
    const text = 'Three weeks late'
    const out = async () =>
      (await c.ok('posts.list', { status: ['published', 'failed'] })).filter(
        (p: any) => p.text === text,
      )
    const was = new Date(Date.now() - 20 * DAY)
    await waitForPost(c, await due(was, { text, repeat: 'week' }), 'published')
    const next = await waiting()
    expect(next).toHaveLength(1)
    expect(dayIn(ZONE, new Date(next[0].scheduledAt))).toBe(dayIn(ZONE, +was + 21 * DAY))
    expect(await out()).toHaveLength(1)

    // The next one goes out too, and one more waits after it.
    comeDue(next[0].id)
    await waitForPost(c, next[0].id, 'published')
    expect(await waiting()).toHaveLength(1)
    expect(await out()).toHaveLength(2)
  })

  test('keeps its time of day when the clocks change, and its day of the month', async () => {
    const change = nextClockChange(ZONE, true)
    const before = new Date(+change - 12 * 3600_000)
    await waitForPost(c, await due(before, { repeat: 'day' }), 'published')
    const [day] = await waiting()
    expect(clock(day.scheduledAt)).toBe(clock(before))
    expect(+new Date(day.scheduledAt) - +before).toBe(DAY - 3600_000)
    await c.ok('posts.remove', { id: day.id })

    // From a January 31: February has none, so it is March 31, and so on to the first still to come.
    const year = new Date().getUTCFullYear()
    const was = new Date(`${year - 1}-01-31T17:00:00Z`)
    await waitForPost(c, await due(was, { repeat: 'month' }), 'published')
    const [month] = await waiting()
    expect(dayIn(ZONE, new Date(month.scheduledAt))).toEndWith('-31')
    expect(clock(month.scheduledAt)).toBe('12:00')
    expect(+new Date(month.scheduledAt) - Date.now()).toBeWithin(0, 63 * DAY)
  })

  test('is set in the composer, shown in the queue, and stopped there', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Notebook')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('Newsletter is out')
    const day = dayIn(ZONE, Date.now() + 3 * DAY)
    await dialog.getByLabel('Date').fill(day)
    await dialog.getByLabel('Time', { exact: true }).fill('09:15')
    await dialog.getByLabel('Repeat').selectOption('Every 2 weeks')
    await see(dialog.getByText('Goes out again'), '9:15 AM')
    await see(dialog.getByText('X and Facebook may refuse the same words twice.'))
    await dialog.getByLabel('Repeat').scrollIntoViewIfNeeded()
    await shot(page, 'repeat')
    // Closed by accident, it comes back.
    await page.goto(s.base + 'queue')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    expect(await dialog.getByLabel('Repeat').inputValue()).toBe('2 weeks')
    await dialog.getByRole('button', { name: 'Schedule for' }).click()
    await gone(dialog)
    await see(page.locator('.toast'), 'Scheduled for')
    await page.goto(s.base + 'queue')
    const row = page.locator('.qrow', { hasText: 'Newsletter is out' })
    await see(row, 'Every 2 weeks')
    await shot(page, 'repeat-queue')
    await row.click()
    await dialog.getByLabel('Repeat').selectOption('Never')
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await gone(dialog)
    expect((await waiting()).map((x) => x.repeat)).toEqual([null])
    await page.close()
    expect(errors).toEqual([])
  })

  test('the calendar shows its later times, and it moves only by its next one', async () => {
    const at = fromZoned(addDays(dayIn(ZONE, Date.now()), 1), '09:00', ZONE)
    await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Good morning',
      scheduledAt: at,
      action: 'schedule',
      repeat: 'week',
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'write', 'Notebook')
    const day = (n: number) => dayIn(ZONE, +at + n * DAY)
    await page.goto(`${s.base}?d=${day(21)}`)
    const card = page.locator('.ev')
    await see(card, 'Good morning')
    expect(await card.count()).toBe(1)
    await see(card, '9:00 AM')
    await see(card, 'Goes out again')
    expect(await card.getAttribute('draggable')).toBe('false')
    await see(page.locator('.cal-sum'), '1 repeat')
    await shot(page, 'repeat-week')
    // It opens the post itself, which stays at its next time.
    await card.click()
    const dialog = page.getByRole('dialog')
    expect(await dialog.getByLabel('Date').inputValue()).toBe(day(0))
    await page.keyboard.press('Escape')
    await gone(dialog)
    // The month: each week from its next time on, never before.
    await page.getByRole('button', { name: 'Month', exact: true }).click()
    await until(async () => (await page.locator('.mev').count()) > 1)
    await shot(page, 'repeat-month')
    const { from, to } = { from: at, to: fromZoned(day(43), '00:00', ZONE) }
    const seen = await c.ok('posts.calendar', { from, to })
    expect(seen.map((p: any) => [dayIn(ZONE, new Date(p.scheduledAt)), p.again])).toEqual(
      [0, 7, 14, 21, 28, 35, 42].map((n) => [day(n), n > 0]),
    )
    // Only of the channels shown, and none once it no longer repeats.
    expect(await c.ok('posts.calendar', { from, to, channels: ['x'] })).toEqual([])
    const [p] = await waiting()
    await c.ok('posts.save', { ...p, media: [], action: 'schedule', repeat: null })
    expect(await c.ok('posts.calendar', { from, to })).toHaveLength(1)
    await page.close()
    expect(errors).toEqual([])
  })

  test('its later times are not free posting times', async () => {
    await c.ok('channels.setPostingTimes', { id: 'bluesky', times: ['09:00', '15:00'] })
    const day = (n: number) => addDays(dayIn(ZONE, Date.now()), n)
    const at = (n: number, time: string) => fromZoned(day(n), time, ZONE)
    const save = (more: object) =>
      c.ok('posts.save', { channels: ['bluesky'], text: 'Good morning', ...more })
    const p = await save({ scheduledAt: at(1, '09:00'), action: 'schedule', repeat: 'day' })
    const open = await c.ok('posts.openTimes', { dates: [day(3), day(100)], channels: ['bluesky'] })
    for (const n of [3, 100]) expect(open[day(n)].map((o: any) => o.time)).toEqual(['15:00'])
    // "Add to queue" keeps to the times left, day after day.
    const queued: string[] = []
    for (let i = 0; i < 4; i++)
      queued.push(clock((await save({ text: `Queued ${i}`, action: 'queue' })).scheduledAt))
    expect(queued.slice(1)).toEqual(['15:00', '15:00', '15:00'])
    // On another channel they are free, and here too once it no longer repeats.
    const x = await c.ok('posts.openTimes', { dates: [day(3)], channels: ['x'] })
    expect(x[day(3)]).toHaveLength(1)
    await c.ok('posts.save', { ...p, media: [], action: 'schedule', repeat: null })
    const after = await c.ok('posts.openTimes', { dates: [day(100)], channels: ['bluesky'] })
    expect(after[day(100)].map((o: any) => o.time)).toEqual(['09:00', '15:00'])
  })

  test('a change saved in a window opened before the next one took over is refused', async () => {
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Tip',
      repeat: 'day',
      scheduledAt: new Date(Date.now() + DAY),
      action: 'schedule',
    })
    up.fail['com.atproto.repo.createRecord'] = {
      status: 400,
      body: { error: 'InvalidRequest', message: 'No' },
    }
    const db = serverDb(s)
    db.run('UPDATE jobs SET run_at = ? WHERE dedupe_key = ?', [Date.now(), `post:${p.id}`])
    db.close()
    await waitForPost(c, p.id, 'failed')
    await nextComes(p.id)
    const again = { ...p, media: [], action: 'schedule', text: 'Tip 2' }
    expect(await c.err('posts.save', again)).toContain('This post changed since you opened it')
    expect(await waiting()).toHaveLength(1)
  })

  test('an AI agent sets it, keeps it while it changes the words, and takes it off', async () => {
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const draft = await tool('create_draft', { channels: ['x'], text: 'Hi', repeat: 'month' })
    expect(draft.repeat).toBe('month')
    const { id } = draft
    expect(await tool('update_post', { id, text: 'Hello' })).toMatchObject({ repeat: 'month' })
    const last = { repeat_until: '2027-06-30' }
    expect(await tool('update_post', { id, ...last })).toMatchObject({ repeat: 'month', ...last })
    const words = { repeat_texts: ['Hey', 'Good day'] }
    expect(await tool('update_post', { id, ...words })).toMatchObject({ text: 'Hello', ...words })
    const off = await tool('update_post', { id, repeat: null })
    expect([off.repeat, off.repeat_texts]).toEqual([undefined, undefined])
  })

  test('words put right after it was out on one channel only are the words of the next one everywhere', async () => {
    up.fail['com.atproto.repo.createRecord'] = { status: 400, body: { message: 'No' }, times: 1 }
    const p = await c.ok('posts.save', {
      channels: ['x', 'bluesky', 'facebook'],
      text: 'Wekly tip',
      overrides: { facebook: 'For the page' },
      repeat: 'week',
      action: 'now',
    })
    const failed = await waitForPost(c, p.id, 'failed')
    // As a composer that has it open saves it: with all it got.
    await c.ok('posts.save', { ...failed, text: 'Weekly tip', media: [], action: 'now' })
    const out = await waitForPost(c, p.id, 'published')
    // What X shows is what went out there.
    expect(out.overrides).toEqual({ x: 'Wekly tip', facebook: 'For the page' })
    expect(await waiting()).toEqual([
      expect.objectContaining({ text: 'Weekly tip', overrides: { facebook: 'For the page' } }),
    ])
  })

  test('goes back into the queue when asked, so a set of posts takes turns in your posting times', async () => {
    await c.ok('channels.setPostingTimes', { id: 'bluesky', times: ['10:00 #Tips'] })
    const tip = async (n: number, action = 'queue') =>
      (
        await c.ok('posts.save', {
          channels: ['bluesky'],
          text: `Tip ${n}`,
          labels: ['Tips'],
          repeat: 'queue',
          action,
        })
      ).id as string
    // Tip 1 is out: a week later at the soonest, at a time for tips.
    await waitForPost(c, await tip(1, 'now'), 'published')
    const [again, ...more] = await waiting()
    expect(more).toEqual([])
    expect(again).toMatchObject({ text: 'Tip 1', labels: ['Tips'], repeat: 'queue' })
    expect(clock(again.scheduledAt)).toBe('10:00')
    const soonest = Date.now() + 7 * DAY
    expect(+again.scheduledAt).toBeGreaterThan(soonest - 60_000)
    expect(+again.scheduledAt).toBeLessThan(soonest + DAY + 3600_000)

    // With the next nine days taken by others, Tip 2 waits behind all of them.
    const second = await tip(2)
    for (let n = 3; n < 12; n++) await tip(n)
    comeDue(second)
    await waitForPost(c, second, 'published')
    const turn = (await waiting()).toSorted((a, b) => +a.scheduledAt - +b.scheduledAt)
    expect(turn.at(-1)).toMatchObject({ text: 'Tip 2', repeat: 'queue' })
    expect(new Set(turn.map((p) => +p.scheduledAt)).size).toBe(11)
    await c.ok('channels.setPostingTimes', { id: 'bluesky', times: [] })
  })

  test('back in the queue, it takes the same posting time a week later, though it went out a little after it', async () => {
    const was = new Date(Math.floor(Date.now() / 60_000 - 3) * 60_000)
    const day = dayIn(ZONE, was)
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay() || 7
    await c.ok('channels.setPostingTimes', { id: 'bluesky', times: [`${clock(was)} ${weekday}`] })
    await waitForPost(c, await due(was, { repeat: 'queue' }), 'published')
    const [again] = await waiting()
    expect(clock(again.scheduledAt)).toBe(clock(was))
    expect(dayIn(ZONE, new Date(again.scheduledAt))).toBe(addDays(day, 7))
    await c.ok('channels.setPostingTimes', { id: 'bluesky', times: [] })
  })

  test('is sent back into the queue from the composer too', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Tablet')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('Always true')
    await dialog.getByLabel('Repeat').selectOption('Back into the queue')
    await see(dialog.getByText('for the next free posting time a week later or more'))
    await dialog.getByLabel('Repeat').scrollIntoViewIfNeeded()
    await shot(page, 'repeat-in-queue')
    await dialog.getByRole('button', { name: 'Add to queue' }).click()
    await gone(dialog)
    await page.goto(s.base + 'queue')
    await see(page.locator('.qrow', { hasText: 'Always true' }), 'Back into the queue')
    await page.close()
    expect(errors).toEqual([])
  })

  test('stops by itself after its last day', async () => {
    const save = (more: object) =>
      c.ok('posts.save', { channels: ['bluesky'], text: 'Sale', action: 'now', ...more })
    const inDays = (n: number) => dayIn(ZONE, Date.now() + n * DAY)
    const p = await save({ repeat: 'day', repeatUntil: inDays(1) })
    await waitForPost(c, p.id, 'published')
    const [next, ...more] = await waiting()
    expect(more).toEqual([])
    expect(next).toMatchObject({ repeat: 'day', repeatUntil: inDays(1) })
    // No free posting time is lost to days it does not go out on, and the calendar shows none.
    const later = await c.ok('posts.calendar', {
      from: new Date(),
      to: new Date(Date.now() + 9 * DAY),
    })
    expect(later.filter((x: any) => x.again)).toEqual([])
    comeDue(next.id)
    const last = await waitForPost(c, next.id, 'published')
    expect(last).toMatchObject({ repeat: null, repeatUntil: null })
    expect(await waiting()).toEqual([])

    // Back into the queue: never past its last day either.
    const q = await save({ repeat: 'queue', repeatUntil: inDays(5) })
    await waitForPost(c, q.id, 'published')
    expect(await waiting()).toEqual([])
    const longer = await save({ repeat: 'queue', repeatUntil: inDays(12) })
    await waitForPost(c, longer.id, 'published')
    expect(await waiting()).toMatchObject([{ repeat: 'queue', repeatUntil: inDays(12) }])
    expect(await save({ repeat: 'day', repeatUntil: '2027-02-30' }).catch(String)).toContain(
      'The last day to repeat on must be a real date',
    )
  })

  test('its last day is set in the composer and shown in the queue', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Desk')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('Winter sale')
    const day = dayIn(ZONE, Date.now() + 3 * DAY)
    await dialog.getByLabel('Date').fill(day)
    await dialog.getByLabel('Time', { exact: true }).fill('09:15')
    expect(await dialog.getByLabel('Last day').count()).toBe(0)
    await dialog.getByLabel('Repeat').selectOption('Every day')
    await see(dialog.getByText(/^Goes out again .+ until you delete it or set Repeat to Never\./))
    await dialog.getByLabel('Last day').fill(day)
    await see(dialog.getByText('Goes out once: the next time is after its last day.'))
    await dialog.getByLabel('Last day').fill(addDays(day, 4))
    await see(dialog.getByText(/^Goes out again .+, and so on, until \w+, \w+ \d+(, \d+)?\./))
    await dialog.getByLabel('Last day').scrollIntoViewIfNeeded()
    await shot(page, 'repeat-until')
    await dialog.getByRole('button', { name: 'Schedule for' }).click()
    await gone(dialog)
    await page.goto(s.base + 'queue')
    await see(page.locator('.qrow', { hasText: 'Winter sale' }), /Every day until \w+, \w+ \d+/)
    await shot(page, 'repeat-until-queue')
    expect(await waiting()).toMatchObject([{ repeat: 'day', repeatUntil: addDays(day, 4) }])
    await page.close()
    expect(errors).toEqual([])
  })

  // The last one: X is gone after it.
  test('with several wordings, each time takes the next, then the first comes again', async () => {
    let id = await due(new Date(Date.now() - 1000), {
      text: 'Come to the market',
      channels: ['bluesky', 'x'],
      overrides: { x: 'Market on Saturday' },
      repeat: 'week',
      repeatTexts: ['See you at the market', 'Fresh bread on Saturday'],
    })
    const said = []
    for (let i = 0; i < 4; i++) {
      const { text } = await waitForPost(c, id, 'published')
      said.push(text)
      await until(async () => (await waiting()).length === 1)
      ;[{ id }] = await waiting()
      comeDue(id)
    }
    expect(said).toEqual([
      'Come to the market',
      'See you at the market',
      'Fresh bread on Saturday',
      'Come to the market',
    ])
    const [next] = await until(async () => {
      const all = await waiting()
      return all.length === 1 && all[0].id !== id && all
    })
    expect(next).toMatchObject({
      text: 'Fresh bread on Saturday',
      overrides: { x: 'Market on Saturday' },
      repeatTexts: ['Come to the market', 'See you at the market'],
    })
    // The calendar says which words come when.
    const on = async (from: number, to: number) => {
      const day = (n: number) => new Date(+new Date(next.scheduledAt) + n * DAY)
      const all = await c.ok('posts.calendar', { from: day(from), to: day(to) })
      return all.map((p: any) => p.text)
    }
    expect(await on(1, 22)).toEqual([
      'Come to the market',
      'See you at the market',
      'Fresh bread on Saturday',
    ])
    expect(await on(8, 15)).toEqual(['See you at the market'])
    await c.ok('posts.save', { id: next.id, ...next, repeat: 'day', action: 'schedule' })
    expect(await on(200, 201)).toEqual((await on(150, 201)).slice(-1))
    // What is wrong whatever it says is told once.
    const check = await c.ok('posts.check', {
      channels: ['facebook'],
      text: 'Hi',
      storyToo: true,
      repeat: 'week',
      repeatTexts: ['Hello', 'Hey'],
      action: 'schedule',
    })
    expect(check.problems).toEqual(['To go out as a story too, the post needs a photo or video.'])
  })

  test('a wording too long for a channel it is out on already is refused: the next goes there too', async () => {
    up.fail['com.atproto.repo.createRecord'] = { status: 400, body: { message: 'No' }, times: 1 }
    const id = await due(new Date(Date.now() - 1000), {
      channels: ['x', 'bluesky'],
      repeat: 'week',
    })
    await waitForPost(c, id, 'failed')
    const long = 'word '.repeat(57)
    const { problems } = await c.ok('posts.check', {
      id,
      channels: ['x', 'bluesky'],
      text: 'Weekly notes',
      repeat: 'week',
      repeatTexts: ['Fine', long],
      action: 'schedule',
    })
    expect(problems).toEqual([
      expect.stringMatching(/^“word .*…”: The X version is 5 characters too long/),
    ])
  })

  test('the other wordings are written in the composer, and one too long says so', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Notebook')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('The shop is open')
    await dialog.getByLabel('Date').fill(dayIn(ZONE, Date.now() + 3 * DAY))
    await dialog.getByLabel('Repeat').selectOption('Every week')
    await see(dialog.getByText('X and Facebook may refuse the same words twice.'))
    const more = dialog.getByRole('button', { name: 'Other words for next time' })
    await more.click()
    const [first, second] = [1, 2].map((n) => dialog.getByLabel(`Other words ${n}`))
    // It starts from the text.
    expect(await first.inputValue()).toBe('The shop is open')
    await first.fill('Open again this week')
    expect(await dialog.getByText('may refuse the same words twice').count()).toBe(0)
    await more.click()
    await second.fill('word '.repeat(70))
    await see(dialog.getByRole('alert'), /“word word .*…”: The X version is/)
    await second.scrollIntoViewIfNeeded()
    await shot(page, 'wordings')
    await second.fill('')
    // A channel with words of its own says those each time.
    await dialog.getByRole('button', { name: 'Me on X' }).last().click()
    await dialog.getByLabel('Post text').fill('Open, says X')
    await see(dialog.getByText('X may refuse the same words twice.'))
    await see(dialog.getByText('A channel’s own version stays the same.'))
    await dialog.getByRole('button', { name: 'Use main text' }).click()
    await gone(dialog.getByText('may refuse the same words twice'))
    await dialog.getByRole('button', { name: 'Schedule for' }).click()
    await gone(dialog)
    expect(await waiting()).toMatchObject([
      { text: 'The shop is open', repeatTexts: ['Open again this week'] },
    ])
    await page.goto(s.base + 'queue')
    await see(page.locator('.qrow'), 'Every week, 2 wordings in turn')
    await page.locator('.qrow').click()
    await see(first)
    await dialog.getByLabel('Repeat').selectOption('Never')
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await gone(dialog)
    expect(await waiting()).toMatchObject([{ repeat: null, repeatTexts: null }])
    await page.close()
    expect(errors).toEqual([])
  })

  test('an account removed meanwhile is left out of the next one', async () => {
    up.fail['com.atproto.repo.createRecord'] = { status: 400, body: { message: 'No' }, times: 1 }
    const p = await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'Weekly tip',
      repeat: 'week',
      action: 'now',
    })
    await waitForPost(c, p.id, 'failed')
    await c.ok('channels.remove', { id: 'x' })
    await c.ok('posts.retry', { id: p.id })
    await waitForPost(c, p.id, 'published')
    expect(await waiting()).toEqual([
      expect.objectContaining({ text: 'Weekly tip', repeat: 'week', channels: ['bluesky'] }),
    ])
  })
})
