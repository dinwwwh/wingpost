// The calendar and the queue in the browser: finding, moving and retrying posts.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { strToU8, zipSync } from 'fflate'
import { type Browser, devices, type Locator, type Page } from 'playwright'

import { fromZoned, zoned } from '../src/app/time'
import { type Scope, SCOPE_LABEL } from '../src/core/scopes'
import {
  browser,
  copied,
  errors,
  gone,
  launch,
  login,
  openBrowser,
  s,
  see,
  shot,
  T,
  track,
  up,
} from './browser'
import {
  type Client,
  connectAll,
  connectBuffer,
  connectLinkedIn,
  nextClockChange,
  PNG,
  type Server,
  serverDb,
  signIn,
  startServer,
  until,
  uploadPng,
  waitForPost,
  yearLike,
} from './harness'
import { startUpstream } from './upstream'

openBrowser()

describe('the calendar and the queue', () => {
  test('a post that failed because its account was disconnected offers to set it up', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectLinkedIn(api)
    await api.ok('settings.finishSetup')
    const p = await api.ok('posts.save', {
      channels: ['linkedin'],
      text: 'Lost its account',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 1500),
    })
    await api.ok('channels.disconnect', { id: 'linkedin' })
    await waitForPost(api, p.id, 'failed')
    const page = track(await browser.newPage())
    await login(page, 'full', 'Laptop')
    // A link with an unknown list opens the scheduled posts.
    await page.goto(s.base + 'queue?filter=nonsense')
    await see(page.locator('.seg-on'), 'Scheduled')
    await page.goto(s.base + 'queue?filter=failed')
    await page.locator('.qrow', { hasText: 'Lost its account' }).click()
    await see(page.locator('.fail-box'), 'Connect your LinkedIn account first')
    await page.getByRole('button', { name: 'Set up LinkedIn' }).click()
    // Settings opens on that account.
    await see(page.locator('.cd-title'), /^LinkedIn$/)
    expect(new URL(page.url()).pathname).toEndWith('settings/channels')
    await api.ok('posts.remove', { id: p.id })
    await api.ok('channels.remove', { id: 'linkedin' })
    await page.close()
  })

  test('a failed post is reviewed from the strip, on the calendar or the queue, and retried; a paused queue says so until resumed', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    up.fail['api.x.com/2/tweets'] = {
      status: 403,
      body: { detail: 'You are not allowed to create a Tweet with duplicate content.' },
      times: 2,
    }
    const p = await api.ok('posts.save', { channels: ['x'], text: 'Try me again', action: 'now' })
    await waitForPost(api, p.id, 'failed')
    const p2 = await api.ok('posts.save', { channels: ['x'], text: 'Try me too', action: 'now' })
    await waitForPost(api, p2.id, 'failed')
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Laptop')
    await see(page.locator('.fail-bar'), 'posts failed to publish. See why')
    await api.ok('posts.remove', { id: p2.id })
    // The strip on the calendar leads to the failed post, which says why: even while showing
    // another channel's posts, since it counts them all.
    await page.getByLabel('Show posts for').selectOption({ label: 'Bluesky' })
    await page.getByRole('button', { name: 'Review' }).click()
    const failed = page.locator('.qrow', { hasText: 'Try me again' })
    await see(failed)
    expect(await page.getByLabel('Show posts for').inputValue()).toBe('all')
    // And on another tab of the queue, it opens the Failed tab.
    await page.getByRole('button', { name: /^Scheduled/ }).click()
    await gone(failed)
    await page.getByRole('button', { name: 'Review' }).click()
    await failed.click()
    await see(page.locator('.fail-box'), 'duplicate content')
    // Reworded so X takes it: Retry sends the new words, not the ones X refused.
    await page.locator('#cm-text').fill('Try me again, reworded')
    await page.getByRole('button', { name: 'Retry now' }).click()
    await waitForPost(api, p.id, 'published')
    const sent = up.find((x) => x.path === '/2/tweets' && x.method === 'POST').at(-1)!
    expect(sent.body.text).toBe('Try me again, reworded')
    await gone(page.locator('.qrow', { hasText: 'Try me again' }))

    // Pausing from Posting times shows a strip; Resume says what goes out now.
    await page.getByRole('button', { name: 'Posting times' }).click()
    await page.getByRole('switch', { name: 'Queue is running' }).click()
    await see(page.locator('.qpaused'), 'The queue is paused')
    // Publish now says it waits for the queue.
    const held = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Held',
      action: 'draft',
    })
    await page.getByRole('button', { name: /^Drafts/ }).click()
    await page.locator('.qrow', { hasText: 'Held' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Publish now' }).click()
    await see(page.locator('.toast'), 'The queue is paused: this post goes out when you resume it')
    // The Calendar says so too, and resumes it.
    await page.getByRole('link', { name: /^Calendar/ }).click()
    await see(page.locator('.qpaused'), '1 post came due meanwhile: publish it now, or at')
    await page
      .locator('.qpaused')
      .getByRole('button', { name: 'Resume and publish now', exact: true })
      .click()
    await see(page.locator('.toast, [role="status"]'), '1 post that came due goes out now')
    await gone(page.locator('.qpaused'))
    await waitForPost(api, held.id, 'published')
    await page.close()
  })

  test('after a pause, the posts that came due can take the next free posting times instead of all going out at once', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    await api.ok('channels.setPostingTimes', { id: 'bluesky', times: ['09:00', '17:00'] })
    await api.ok('settings.setQueuePaused', { paused: true })
    const ids: string[] = []
    for (const text of ['Holiday one', 'Holiday two', 'Holiday three'])
      ids.push((await api.ok('posts.save', { channels: ['bluesky'], text, action: 'now' })).id)
    // They came due over a week away, a day apart.
    const db = serverDb(s)
    const day = 86400_000
    for (const [i, id] of ids.entries()) {
      const t = Date.now() - (7 - i) * day
      db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [t, id])
      db.run("UPDATE jobs SET run_at = ? WHERE dedupe_key = 'post:' || ?", [t, id])
    }
    db.run("UPDATE settings SET value = ? WHERE key = 'queuePausedAt'", [
      String(Date.now() - 8 * day),
    ])
    const page = track(await browser.newPage(devices['iPhone 13']))
    try {
      await login(page, 'full', 'Phone')
      const bar = page.locator('.qpaused')
      await see(
        bar,
        '3 posts came due meanwhile: publish them now, or at the next free posting times.',
      )
      await shot(page, '05e-phone-resume')
      expect(await page.evaluate(() => document.documentElement.scrollWidth - screen.width)).toBe(0)
      await bar.getByRole('button', { name: 'Resume with new times' }).click()
      await see(page.locator('.toast'), 'Queue resumed: 3 posts that came due have new times')
      await gone(bar)
      const at = await Promise.all(
        ids.map(async (id) => (await api.ok('posts.get', { id })).scheduledAt),
      )
      // Each at its own posting time still to come, in the order they were due.
      expect(at.map((t) => t.getUTCHours()).every((h) => h === 9 || h === 17)).toBe(true)
      expect(+at[0]).toBeGreaterThan(Date.now())
      expect(+at[1]).toBeGreaterThan(+at[0])
      expect(+at[2]).toBeGreaterThan(+at[1])
      await Bun.sleep(600)
      expect((await api.ok('posts.get', { id: ids[0] })).status).toBe('scheduled')
    } finally {
      await page.close()
      await api.ok('settings.setQueuePaused', { paused: false })
      for (const id of ids) await api.ok('posts.remove', { id })
      await api.ok('channels.setPostingTimes', { id: 'bluesky', times: [] })
    }
  })

  test('on a phone, the week starts at the days that matter, and Today brings today into view', async () => {
    const api = await signIn(s, 'full', 'API')
    await api.ok('settings.finishSetup')
    // The next Sunday: the last day of the week. Not today: it has the posts of the tests above.
    const sunday = new Date()
    sunday.setUTCDate(sunday.getUTCDate() + 7 - sunday.getUTCDay())
    sunday.setUTCHours(12)
    const page = track(await browser.newPage(devices['iPhone 13']))
    await page.clock.install({ time: sunday })
    await login(page, 'full', 'iPhone')
    // Days gone by without a post are left out: nothing can be planned there.
    await see(page.locator('.ag-today'), 'No posts')
    const today = page.locator('.ag-today')
    expect(await page.locator('.ag-day', { hasText: 'No posts' }).count()).toBe(1)
    // A busy Saturday above it.
    const drafts = []
    for (let i = 0; i < 12; i++)
      drafts.push(
        await api.ok('posts.save', {
          channels: [],
          text: `Saturday ${i}`,
          action: 'draft',
          scheduledAt: new Date(+sunday - 86400_000),
        }),
      )
    await page.reload()
    await see(page.locator('.ag-row').first())
    const top = () => today.evaluate((e) => e.getBoundingClientRect().top)
    const height = page.viewportSize()!.height
    expect(await top()).toBeGreaterThan(height)
    const go = page.getByRole('button', { name: 'Today', exact: true })
    await go.click()
    expect(await top()).toBeLessThan(height - 100)
    // From another week too, where every day is listed.
    await page.getByRole('button', { name: 'Next week' }).click()
    await until(async () => (await page.locator('.ag-day').count()) === 7)
    await go.click()
    await until(async () => (await today.count()) === 1 && (await top()) < height)
    await page.close()
    for (const p of drafts) await api.ok('posts.remove', { id: p.id })
  })

  test('on a tablet, the whole week is seen at once', async () => {
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 768, height: 1024 } }))
    await login(page, 'full', 'Tablet')
    await page.goto(s.base + 'calendar')
    await see(page.locator('.cal-scroll'))
    const beyond = () => page.locator('.cal-scroll').evaluate((e) => e.scrollWidth - e.clientWidth)
    await until(async () => (await beyond()) === 0)
    await shot(page, 'calendar-tablet')
    await page.close()
  })

  test('failed posts can be tried again all at once, except one that may be out already', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    up.fail['api.x.com/2/tweets'] = { status: 403, body: { detail: 'Nope' }, times: 3 }
    const ids: string[] = []
    for (const text of ['Weekend one', 'Weekend two', 'Maybe out']) {
      const p = await api.ok('posts.save', { channels: ['x'], text, action: 'now' })
      await waitForPost(api, p.id, 'failed')
      ids.push(p.id)
    }
    // As after an answer that never came.
    const db = serverDb(s)
    db.run('update post_targets set sending = 0 where post_id = ?', [ids[2]])
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 800 } }))
    await login(page, 'full', 'Monday')
    await page.goto(s.base + 'queue?filter=failed')
    await see(page.locator('.qrow'), 'Weekend one')
    await shot(page, '04b-queue-failed')
    await page.getByRole('button', { name: 'Retry these 3 now' }).click()
    await page.waitForTimeout(600)
    await page.getByRole('button', { name: 'Click again to publish 3 posts now' }).click()
    await see(
      page.locator('.toast'),
      'Trying 2 posts again. A post that may be out already is left: open it to check.',
    )
    for (const id of ids.slice(0, 2)) await waitForPost(api, id, 'published')
    expect((await api.ok('posts.get', { id: ids[2] })).status).toBe('failed')
    // One left: it is opened and retried as before.
    await until(async () => (await page.locator('.qrow').count()) === 1)
    expect(await page.getByRole('button', { name: /^Retry these/ }).count()).toBe(0)

    // Why the others are left is said once.
    await api.ok('channels.setEnabled', { id: 'x', enabled: false })
    db.run("update post_targets set sending = null, status = 'failed' where channel_id = 'x'")
    db.run("update posts set status = 'failed' where id in (?, ?)", ids.slice(0, 2))
    expect(await api.ok('posts.retryAll', { ids })).toEqual({
      retried: 0,
      why: ['X is turned off.'],
    })
    await api.ok('channels.setEnabled', { id: 'x', enabled: true })
    await page.close()
    for (const id of ids) await api.ok('posts.remove', { id })
  })

  test('failed posts can wait for the next free posting times instead of all going out at once', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    await api.ok('channels.setPostingTimes', { id: 'x', times: ['09:00'] })
    // Only new posts: those of the last test may still be on their way out.
    up.fail['api.x.com/2/tweets'] = {
      method: 'POST',
      status: 403,
      body: { detail: 'Nope' },
      times: 2,
    }
    const ids: string[] = []
    // The second is out on Bluesky: only X is still to come.
    for (const [text, ...rest] of [['Missed one'], ['Missed two', 'bluesky']]) {
      const p = await api.ok('posts.save', { channels: ['x', ...rest], text, action: 'now' })
      await waitForPost(api, p.id, 'failed')
      ids.push(p.id)
    }
    up.clear()
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 800 } }))
    await login(page, 'full', 'Tuesday')
    await page.goto(s.base + 'queue?filter=failed')
    await see(page.locator('.qrow'), 'Missed one')
    await shot(page, 'retry-later')
    await page.getByRole('button', { name: 'Retry at the next free times' }).click()
    await see(page.locator('.toast'), '2 posts moved to the next free posting times.')
    const all = await Promise.all(ids.map((id) => api.ok('posts.get', { id })))
    expect(all.map((p) => p.status)).toEqual(['scheduled', 'scheduled'])
    const [one, two] = all.map((p) => +new Date(p.scheduledAt))
    expect(one).toBeGreaterThan(Date.now())
    expect(two - one).toBe(86400_000)
    expect(up.find((x) => x.path === '/2/tweets')).toEqual([])
    await page.close()
    for (const id of ids) await api.ok('posts.remove', { id })
  })

  test('all drafts can be scheduled at once: at their own time, or the next free posting times', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    await api.ok('channels.setPostingTimes', { id: 'x', times: ['09:00'] })
    const later = new Date(Date.now() + 10 * 86400_000)
    const ids: string[] = []
    for (const d of [
      { channels: ['x'], text: 'Written first', thread: ['And more', ' '] },
      {
        channels: ['x'],
        text: 'Written second',
        poll: { options: ['Tea', 'Coffee'], days: 1 as const },
      },
      {
        channels: ['x'],
        text: 'Has its own time',
        thread: ['And more', ''],
        media: [{ id: (await uploadPng(api)).id, part: 2 }],
        scheduledAt: later,
      },
      {
        channels: ['x'],
        text: 'Its time has passed',
        scheduledAt: new Date(Date.now() - 3600_000),
      },
      { channels: [], text: 'Not ready' },
    ])
      ids.push((await api.ok('posts.save', { ...d, action: 'draft' })).id)
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 800 } }))
    await login(page, 'write', 'Drafts')
    await page.goto(s.base + 'queue?filter=draft')
    // Who wrote each, as it was not this device: an AI agent goes by its token's name.
    await see(page.locator('.qrow', { hasText: 'Written first' }), 'Written by API')
    // Not under today: it is planned for no day.
    const untimed = page.locator('.qg', { has: page.getByRole('heading', { name: 'No time yet' }) })
    await see(untimed, 'Written first')
    expect(await untimed.innerText()).not.toContain('Has its own time')
    // What the first words do not show.
    await see(page.locator('.qrow', { hasText: 'Written first' }), 'Thread of 2')
    // A post of the thread with a photo only is one too.
    await see(page.locator('.qrow', { hasText: 'Has its own time' }), 'Thread of 3')
    await see(page.locator('.qrow', { hasText: 'Written second' }), 'Poll')
    await shot(page, '04c-queue-drafts')
    await page.setViewportSize({ width: 375, height: 800 })
    await shot(page, '04c-phone-queue-drafts')
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.getByRole('button', { name: 'Schedule these 5' }).click()
    await page.waitForTimeout(600)
    await page.getByRole('button', { name: 'Click again to schedule 5 posts' }).click()
    await see(page.locator('.toast'), 'Scheduled 4 of 5 posts. Pick at least one channel.')
    const [said] = await api.ok<any[]>('audit.list', { action: 'post.schedule' })
    expect(said.summary).toBe('Scheduled 4 drafts')
    // The one not ready is left, to open and finish.
    await until(async () => (await page.locator('.qrow').count()) === 1)
    await see(page.locator('.qrow'), 'Not ready')
    const at = []
    for (const id of ids.slice(0, 4)) {
      const p = await api.ok('posts.get', { id })
      expect(p.status).toBe('scheduled')
      at.push(+p.scheduledAt)
    }
    // A day apart, the one written first the soonest.
    expect(at[1] - at[0]).toBe(86400_000)
    expect(at[3] - at[1]).toBe(86400_000)
    expect(at[2]).toBe(+later)
    // Hundreds may each have something to mend: what they say stays short.
    for (const [on, more] of [
      ['x', 5],
      ['x', 60],
      ['bluesky', 25],
      ['bluesky', 60],
    ] as const) {
      const text = `Not ready ${'a'.repeat(280 + more)}`
      ids.push((await api.ok('posts.save', { channels: [on], text, action: 'draft' })).id)
    }
    await page.reload()
    await page.getByRole('button', { name: 'Schedule these 5' }).click()
    await page.waitForTimeout(600)
    await page.getByRole('button', { name: 'Click again to schedule 5 posts' }).click()
    await see(
      page.locator('.toast'),
      'No post is scheduled. Pick at least one channel. The X version is too long. Open each to see what else is wrong.',
    )
    await page.close()
    for (const id of ids) await api.ok('posts.remove', { id })
  })

  test('drafts added by mistake can be deleted at once, only those found by their words', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const posts = ['Wrong plan, one', 'Wrong plan, two', 'Wrong plan, three', 'A good idea'].map(
      (text) => ({ text, scheduledAt: null, channels: ['x'] }),
    )
    Object.assign(posts[1], { thread: ['And more'], warning: 'Spoilers' })
    await api.ok('posts.saveDrafts', { posts, key: 'added-by-mistake' })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 800 } }))
    await login(page, 'draft', 'Tidy')
    // With no time yet, they are on no day of the calendar: it says where they are.
    await see(page.locator('.cal-sum'), '4 drafts with no time')
    expect(await page.getByText(/Wrong plan|A good idea/).count()).toBe(0)
    await shot(page, '02b-calendar-undated')
    await page.getByRole('button', { name: '4 drafts with no time' }).click()
    await see(page.getByRole('button', { name: 'Delete these 4' }))
    await page.getByLabel('Find posts').fill('wrong plan')
    await page.getByRole('button', { name: 'Delete these 3' }).click()
    // One of them is scheduled elsewhere just now: it stays.
    const [kept] = await api.ok('posts.list', { q: 'wrong plan three' })
    const at = new Date(Date.now() + 5 * 86400_000)
    await api.ok('posts.save', { ...kept, media: [], action: 'schedule', scheduledAt: at })
    await page.waitForTimeout(600)
    await page.getByRole('button', { name: 'Click again to delete 3 drafts' }).click()
    await see(page.locator('.toast'), 'Deleted 2 drafts')
    await page.getByLabel('Find posts').fill('')
    await see(page.locator('.qrow'), 'A good idea')
    const left = [kept, ...(await api.ok('posts.list', { q: 'good idea' }))]
    expect((await api.ok('posts.list', { q: 'wrong plan' })).map((p: any) => p.id)).toEqual([
      kept.id,
    ])
    expect((await api.ok('audit.list', { limit: 1 }))[0]).toMatchObject({
      summary: 'Deleted 2 drafts',
      actor: 'Tidy (Draft)',
    })
    // Not meant: the two are back with all they had, and the one kept is not there twice.
    await page.getByRole('button', { name: 'Undo' }).click()
    await see(page.locator('.toast'), 'The drafts are back')
    const back = await api.ok('posts.list', { q: 'wrong plan', status: ['draft'] })
    expect(back.map((p: any) => [p.text, p.channels, p.thread, p.warning])).toEqual([
      ['Wrong plan, one', ['x'], [], null],
      ['Wrong plan, two', ['x'], ['And more'], 'Spoilers'],
    ])
    expect((await api.ok('audit.list', { limit: 1 }))[0].summary).toBe('Put back 2 drafts')
    await page.close()
    for (const p of [...left, ...back]) await api.ok('posts.remove', { id: p.id })
  })

  test('posts planned in a spreadsheet are added as drafts, pasted or from a CSV file', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const tz = (await api.ok('state')).timezone
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'draft', 'Planner')
    await page.goto(s.base + 'queue?filter=draft')
    const open = () => page.getByRole('button', { name: 'Bring in a plan' }).click()
    const found = page.getByRole('list', { name: 'Posts found' }).getByRole('listitem')
    const rows = page.getByLabel('Your plan')

    // Copied cells: the text, then its date and time.
    await open()
    await rows.fill(
      'Hello, planned world\t2031-03-04 14:30\n"Two lines,\nstill one post"\t\nAnd another\tWed, Mar 5, 2031',
    )
    await until(async () => (await found.count()) === 3)
    await see(found.nth(0), /Mar 4.*2:30 PM/)
    await see(found.nth(1), 'No time')
    await see(found.nth(2), /Mar 5.*9:00 AM/)
    // A year mistyped is told before the posts are added.
    await rows.fill('Late already\t2020-03-04 14:30\nIn time\t2031-03-04 14:30')
    await see(found.nth(0), 'In the past')
    expect(await found.nth(1).innerText()).not.toContain('In the past')
    // A time as programs write it says its own zone, and so does a column for it.
    const clock = (iso: string) =>
      new Date(iso).toLocaleTimeString('en-US', { timeZone: tz, timeStyle: 'short' })
    await rows.fill(
      [
        'Text\tDate\tTime zone',
        'From a program\t2031-03-04T14:30:00Z\t',
        'From another\t2031-03-04T14:30-05:30\t',
        'In words\t2031-03-04 9:30 AM GMT+2\t',
        'In Paris\t2031-03-04 14:30\tEurope/Paris',
        'Who knows\t2031-03-04 14:30\tMoon',
        'Here\t2031-03-04 14:30\t',
        // PM too many.
        'Said twice\t2031-03-04 14:30 PM\t',
        'Midnight\t2031-03-04 24:00\t',
      ].join('\n'),
    )
    await until(async () => (await found.count()) === 8)
    await see(found.nth(0), clock('2031-03-04T14:30:00Z'))
    await see(found.nth(1), clock('2031-03-04T20:00:00Z'))
    await see(found.nth(2), clock('2031-03-04T07:30:00Z'))
    await see(found.nth(3), clock('2031-03-04T13:30:00Z'))
    await see(found.nth(4), 'No time')
    await see(found.nth(5), '2:30 PM')
    await see(found.nth(6), '2:30 PM')
    await see(found.nth(7), /Mar 5.*12:00 AM/)
    // Times as people write them.
    const said = [
      ['2.30pm', /Mar 4.*2:30 PM/],
      ['14h30', /Mar 4.*2:30 PM/],
      ['14 Uhr', /Mar 4.*2:00 PM/],
      ['1430', /Mar 4.*2:30 PM/],
      ['9-10 AM', /Mar 4.*9:00 AM/],
      ['11-1 PM', /Mar 4.*11:00 AM/],
      ['Evening, 7pm sharp', /Mar 4.*7:00 PM/],
      ['3:00 chiều', /Mar 4.*3:00 PM/],
      // What Excel writes for PM and AM in Vietnamese.
      ['2:00 CH', /Mar 4.*2:00 PM/],
      ['9:00 SA', /Mar 4.*9:00 AM/],
      ['8 Uhr abends', /Mar 4.*8:00 PM/],
      ['8h du soir', /Mar 4.*8:00 PM/],
      ['8 de la noche', /Mar 4.*8:00 PM/],
      ['9 de la mañana', /Mar 4.*9:00 AM/],
      ['5 p. m.', /Mar 4.*5:00 PM/],
      ['10', /Mar 4.*10:00 AM/],
      ['９：３０', /Mar 4.*9:30 AM/],
      ['15時30分', /Mar 4.*3:30 PM/],
      ['5 – 7:30 pm', /Mar 4.*5:00 PM/],
      ['Noon', /Mar 4.*12:00 PM/],
      ['12 noon', /Mar 4.*12:00 PM/],
      ['12 midnight', /Mar 4.*12:00 AM/],
      ['3 posts', 'No time: “3 posts”?'],
      ['', /Mar 4.*9:00 AM/],
      ['TBD', 'No time: “TBD”?'],
      ['8 PM TBC', 'No time: “8 PM TBC”?'],
      ['Not before 5pm', 'No time: “Not before 5pm”?'],
      ['Quarter to 3pm', 'No time: “Quarter to 3pm”?'],
    ] as const
    await rows.fill(
      ['Text\tDate\tTime', ...said.map(([time]) => `A post\t2031-03-04\t${time}`)].join('\n'),
    )
    await until(async () => (await found.count()) === said.length)
    for (const [i, [, shown]] of said.entries()) await see(found.nth(i), shown)
    await rows.fill(
      'Text\tWhen\nA post\t2031-03-04 14h30\nAnother\t2031-03-04 at noon\nThird\t2031-03-04 after 5pm news\nFourth\t2031-03-04 14:30 Uhr MEZ',
    )
    await until(async () => (await found.count()) === 4)
    await see(found.nth(2), 'No time')
    await see(found.nth(3), clock('2031-03-04T13:30:00Z'))
    await see(found.nth(0), /Mar 4.*2:30 PM/)
    await see(found.nth(1), /Mar 4.*12:00 PM/)
    // And days.
    const days = [
      'Tue, Mar 4th, 2031',
      '4th of March 2031',
      'Mar 4, 2031 (Tue)',
      'Tue 2031/3/4',
      '2031-03-04 (T3)',
      '4. März 2031',
      'le 4 mars 2031',
      'Tue (Mar 4, 2031)',
      '4 de março de 2031',
      '4 tháng 3, 2031',
      '2031年3月4日',
    ]
    await rows.fill(['Text\tDate', ...days.map((day) => `A post\t${day}`)].join('\n'))
    await until(async () => (await found.count()) === days.length)
    for (const i of days.keys()) await see(found.nth(i), /Mar 4, 2031.*9:00 AM/)
    // Each row with what is shown of it: a day or time that nobody can tell gives none.
    const table = async (heads: string, ...shown: [string, string | RegExp][]) => {
      await rows.fill([`Text\t${heads}`, ...shown.map(([cells]) => `A post\t${cells}`)].join('\n'))
      await until(async () => (await found.count()) === shown.length)
      for (const [i, [, what]] of shown.entries()) await see(found.nth(i), what)
    }
    await table(
      'When',
      ['2031-03-04 (2pm)', /Mar 4.*2:00 PM/],
      ['2031-03-04 (moved)', 'No time: “2031-03-04 (moved)”?'],
      ['2031-02-31', 'No time: “2031-02-31”?'],
      ['2031-03-04 noon GMT+2', clock('2031-03-04T10:00:00Z')],
      ['2031-03-04 2.30pm GMT+05:30', clock('2031-03-04T09:00:00Z')],
    )
    // The day of the week tells which number is the month.
    await table(
      'Date\tDay',
      ['05/02/2031\tWednesday', /Wed, Feb 5, 2031/],
      ['06/02/2031\tThursday', /Thu, Feb 6, 2031/],
    )
    await table('Date', ['Fri 05/02/2031', /Fri, May 2, 2031/])
    await table('Date', ['TBD', 'No time: “TBD”?'], ['Next week', 'No time: “Next week”?'])
    await table(
      'Date\tTime of day\tTime',
      ['2031-03-04\tMorning\t14:30', /2:30 PM/],
      ['2031-03-04\tEvening\t', /7:00 PM/],
      ['2031-03-04 09:00\t\tTBD', 'No time: “TBD”?'],
    )
    await table(
      'Date\tTime',
      ['2031-03-04\t10:00', /Mar 4.*10:00 AM/],
      ['\t11:00', /Mar 4.*11:00 AM/],
      ['After the fair\t10:00', 'No time: “After the fair”?'],
      ['\t11:00', 'No time: “After the fair”?'],
      ['2031-03-06\t10:00', /Mar 6.*10:00 AM/],
      ['\t11:00', /Mar 6.*11:00 AM/],
    )
    // The words may be under other names, and not in the longest column.
    for (const head of ['Final copy', 'Description', 'Instagram caption']) {
      await rows.fill(
        `Due date\tTopic\t${head}\n2031-03-04\tThe launch of our new menu, in detail\tCome and eat\nTBD\tAnother topic that is a long one\tStay a while`,
      )
      await until(async () => (await found.count()) === 2)
      await see(found.nth(0), /Mar 4.*Come and eat/s)
      await see(found.nth(1), /No time: “TBD”\?.*Stay a while/s)
    }
    // Lines of text alone are a post each, commas and all.
    await rows.fill('Hello, you\nBye, you')
    await until(async () => (await found.count()) === 2)
    await see(found.nth(0), 'Hello, you')
    await rows.fill('')

    // A file: its first row says which column is what, and a date may have its day first.
    const file = page.locator('.gd input[type=file]')
    const csv = (name: string, buffer: Buffer) => ({ name, mimeType: 'text/csv', buffer })
    await file.setInputFiles(csv('plan.xls', Buffer.from('d0cf11e0a1b11ae10000', 'hex')))
    await see(
      page.locator('.toast'),
      'Wingpost cannot read plan.xls. Save it as “CSV UTF-8” and try again.',
    )
    // What Excel calls “CSV”, without “UTF-8”.
    await file.setInputFiles(
      csv('old.csv', Buffer.from('Text,Date\r\nCafé crème,2031-01-02\r\n', 'latin1')),
    )
    await see(found.first(), 'Café crème')
    // And “Unicode Text”.
    await file.setInputFiles(
      csv('unicode.txt', Buffer.from('\uFEFFText\tDate\r\nBánh mì\t2031-01-02\r\n', 'utf16le')),
    )
    await see(found.first(), 'Bánh mì')
    // In a file, a comma ends a cell, also when nothing else says what is what.
    await file.setInputFiles(
      csv('links.csv', Buffer.from('First words,https://a.co/1\nSecond words,https://a.co/2\n')),
    )
    await until(async () => (await found.count()) === 2)
    expect(await found.nth(0).innerText()).toEndWith('First words https://a.co/1')
    await file.setInputFiles(
      csv(
        'plan.csv',
        Buffer.from(
          'Date,Time,Status,Caption\r\n04/03/2031,2:30 PM,ok,"First, from a file"\r\n25/03/2031,08:05,ok,Second from a file\r\n,,later,Third from a file\r\n',
        ),
      ),
    )
    await until(async () => (await found.count()) === 3)
    await see(found.nth(0), 'First, from a file')
    await shot(page, '04d-queue-spreadsheet')
    // Only to X.
    for (const c of (await api.ok('state')).channels)
      if (c.enabled && c.id !== 'x')
        await page.locator('.gd').getByRole('button', { name: c.name, exact: true }).click()
    await page.getByRole('button', { name: 'Add 3 drafts' }).click()
    await see(page.locator('.toast'), 'Added 3 drafts')
    await until(async () => (await page.locator('.qrow', { hasText: 'from a file' }).count()) === 3)

    const made = (await api.ok('posts.list', { status: ['draft'], q: 'from a file' })).toSorted(
      (a: any, b: any) => (a.id < b.id ? -1 : 1),
    )
    expect(made.map((p: any) => [p.text, p.channels, p.scheduledAt && +p.scheduledAt])).toEqual([
      ['First, from a file', ['x'], +fromZoned('2031-03-04', '14:30', tz)],
      ['Second from a file', ['x'], +fromZoned('2031-03-25', '08:05', tz)],
      ['Third from a file', ['x'], null],
    ])
    expect((await api.ok('audit.list', { limit: 1 }))[0].summary).toBe('Added 3 drafts from a plan')
    await page.close()

    // Sent again after its answer was lost, nothing is added twice. With one bad row, none is.
    const key = 'spreadsheet-key-1'
    const more = { posts: [{ text: 'Only once', scheduledAt: null, channels: [] }], key }
    await api.ok('posts.saveDrafts', more)
    await api.ok('posts.saveDrafts', more)
    expect(await api.ok('posts.list', { q: 'Only once' })).toHaveLength(1)
    const bad = [...more.posts, { text: 'x', scheduledAt: new Date(NaN), channels: [] }]
    await api.call('posts.saveDrafts', { ...more, posts: bad, key: key + 'a' })
    expect(await api.ok('posts.list', { q: 'Only once' })).toHaveLength(1)
    const reader = await signIn(s, 'read', 'Reader')
    expect((await reader.call('posts.saveDrafts', { ...more, key: key + 'b' })).status).toBe(403)
    for (const p of await api.ok('posts.list', { status: ['draft'] }))
      await api.ok('posts.remove', { id: p.id })
  })

  test('a file from Buffer, Hootsuite or another scheduler brings its pictures, links and networks along', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'draft', 'Mover')
    await page.goto(s.base + 'queue?filter=draft')
    const found = page.getByRole('list', { name: 'Posts found' }).getByRole('listitem')
    const load = async (name: string, ...lines: string[]) => {
      await page.getByRole('button', { name: 'Bring in a plan' }).click()
      const buffer = Buffer.from(lines.join('\n'))
      await page
        .locator('.gd input[type=file]')
        .setInputFiles({ name, mimeType: 'text/csv', buffer })
      await see(found.first())
    }
    const add = async (n: string) => {
      await page.getByRole('button', { name: `Add ${n}` }).click()
      await see(page.locator('.toast', { hasText: `Added ${n}` }).first())
      await until(async () => (await page.locator('.gd').count()) === 0)
    }
    const post = async (words: string) => (await api.ok('posts.list', { q: words }))[0]

    const drive = (id: string) => `https://drive.google.com/file/d/${id}/view?usp=sharing`
    const buffer = (id: string) => [
      'Text,Image URL,Tags,Posting Time',
      'A plain dot,https://files.example/dot.png,Spring,2031-04-06 09:00',
      `The beach,${drive(id)},,`,
    ]
    await load('buffer.csv', ...buffer('private'))
    await see(found.first(), '1 file')
    await shot(page, 'sheet-files')
    // One that cannot be had stops it before anything is added.
    up.clear()
    await page.getByRole('button', { name: 'Add 2 drafts' }).click()
    await see(
      page.locator('.toast'),
      `Could not add ${drive('private')}. It opens a page, not a file. Is it shared with anyone who has the link?`,
    )
    expect(await post('plain dot')).toBeUndefined()
    await page.getByLabel('Your plan').fill(buffer('shared1').join('\n'))
    await add('2 drafts')
    expect((await post('plain dot')).media).toMatchObject([{ name: 'dot.png' }])
    expect((await post('The beach')).media).toMatchObject([{ name: 'Beach.png' }])
    // The one that worked was not fetched twice.
    expect(up.find((x) => x.path === '/dot.png')).toHaveLength(1)

    // The link of a folder gives all photos in it.
    await load(
      'folder.csv',
      'Text,Image URL',
      'Spring days,https://drive.google.com/drive/folders/spring?usp=sharing',
      'A run,https://files.example/dot.png',
    )
    await add('2 drafts')
    expect((await post('Spring days')).media).toMatchObject([
      { name: 'plain.png' },
      { name: 'Beach.png' },
    ])

    await load(
      'hootsuite.csv',
      '04/16/2031 15:00,Read our news,https://news.example/1',
      '04/17/2031 15:00,No link here,https://[broken',
      '04/18/2031 15:00,On bread,https://wiki.example/Bread_(food)',
    )
    await add('3 drafts')
    expect((await post('our news')).text).toBe('Read our news\n\nhttps://news.example/1')
    expect((await post('On bread')).text).toBe('On bread\n\nhttps://wiki.example/Bread_(food)')

    await load(
      'publer.csv',
      'Date,Text,Link(s),Media URL(s),Title,Label(s),Alt text(s),Comment(s)',
      '2031/04/18 10:00,Two dots,,"https://files.example/dot.png,https://www.dropbox.com/s/abc/two.png?dl=0",,Spring,A dot || Another dot,',
    )
    await add('1 draft')
    expect((await post('Two dots')).media).toMatchObject([
      { name: 'dot.png', alt: 'A dot' },
      { name: 'two.png', alt: 'Another dot' },
    ])

    await load(
      'metricool.csv',
      'Text,Date,Time,Draft,Facebook,Twitter/X,LinkedIn,Bluesky,Picture Url 1,Picture Url 2,Alt text picture 1,Video Thumbnail Url,First Comment Text',
      'To two networks,2031-04-19,10:30:00,TRUE,TRUE,FALSE,FALSE,TRUE,https://files.example/dot.png,,The dot,https://files.example/thumb.png,More soon',
    )
    await add('1 draft')
    const two = await post('two networks')
    expect(two).toMatchObject({
      channels: ['facebook', 'bluesky'],
      media: [{ alt: 'The dot' }],
      firstComment: 'More soon',
    })
    expect(+two.scheduledAt).toBe(
      +fromZoned('2031-04-19', '10:30', (await api.ok('state')).timezone),
    )

    await load(
      'gohighlevel.csv',
      'postAtSpecificTime (YYYY-MM-DD HH:mm:ss),content,link (OGmetaUrl),imageUrls,gifUrl,videoUrls,applyWatermark (true/false),tags (comma-separated),followUpComment',
      '2031-04-18 21:30:00,From the planner,https://news.example/2,"https://files.example/dot.png,https://www.dropbox.com/s/abc/two.png?dl=0",,,true,"Spring, Tea",Ask us',
    )
    await add('1 draft')
    const planned = await post('From the planner')
    expect(planned).toMatchObject({
      text: 'From the planner\n\nhttps://news.example/2',
      media: [{ name: 'dot.png' }, { name: 'two.png' }],
      labels: ['Spring', 'Tea'],
      firstComment: 'Ask us',
    })

    await load(
      'agorapulse.csv',
      'post_content,post_link,video_url,image_url,scheduled_date,scheduled_time,post_label',
      'Hi,https://news.example/a-very-long-address,,https://files.example/dot.png,2031-04-18,10:00,Tea',
    )
    await add('1 draft')
    expect(await post('Hi')).toMatchObject({
      text: 'Hi\n\nhttps://news.example/a-very-long-address',
      media: [{ name: 'dot.png' }],
      labels: ['Tea'],
    })

    await load(
      'airtable.csv',
      'OUR PLAN,,,',
      'Post copy,Scheduled,Platform,Attachments',
      'Soup today,18.4.2031 10:00,Facebook,"dot.png (https://files.example/dot.png),b (1).png (https://www.dropbox.com/s/abc/two.png?dl=0)"',
    )
    await add('1 draft')
    const soup = await post('Soup today')
    expect(soup).toMatchObject({
      text: 'Soup today',
      channels: ['facebook'],
      media: [{ name: 'dot.png' }, { name: 'two.png' }],
    })
    expect(zoned(new Date(soup.scheduledAt), (await api.ok('state')).timezone).date).toBe(
      '2031-04-18',
    )

    // A table as an AI writes it, and a day as Notion does.
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    await page
      .getByLabel('Your plan')
      .fill(
        'Here is your plan:\n\n| Date | Platform | Caption | Hashtags |\n|---|:---:|---|---|\n| 2031-04-20 | Bluesky | Fresh rolls<br>at seven | #rolls, bread |\n| April 21, 2031 → April 22, 2031 | Bluesky | Fresh buns | |\n\nShall I add more?',
      )
    await until(async () => (await found.count()) === 2)
    await see(found.nth(1), /Apr 21/)
    await add('2 drafts')
    expect(await post('Fresh rolls')).toMatchObject({
      text: 'Fresh rolls\nat seven\n\n#rolls #bread',
      channels: ['bluesky'],
    })

    await load(
      'exported-from-hootsuite.csv',
      'Scheduled Time,Social Network,Social Profile,Content,Media Links',
      '2031-04-18 10:00,Facebook,Ana’s bakery,Out of the planner,https://files.example/dot.png',
    )
    await add('1 draft')
    expect(await post('Out of the planner')).toMatchObject({
      channels: ['facebook'],
      media: [{ name: 'dot.png' }],
    })

    // Names of your own; a post can be a picture alone, and an empty row is none.
    await load(
      'mine.csv',
      'Idea,When,Photo',
      'Walk in the park,2031-04-20 09:00,',
      ',2031-04-21 09:00,https://files.example/avatars/My%20caf%C3%A9.png',
      ' ,2031-04-22 09:00,none yet',
    )
    await add('2 drafts')
    expect((await post('Walk in')).text).toBe('Walk in the park')
    const [alone] = (await api.ok<any[]>('posts.list', { status: ['draft'] })).filter(
      (p) => !p.text,
    )
    expect(alone.media).toMatchObject([{ name: 'My café.png' }])
    for (const p of await api.ok('posts.list', { status: ['draft'] }))
      await api.ok('posts.remove', { id: p.id })
    await page.close()
  })

  test('the posts that wait in Postiz become drafts, with their dates, channels, pictures and labels', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'draft', 'From Postiz')
    await page.goto(s.base + 'queue?filter=draft')
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    const load = (name: string, buffer: Buffer) =>
      page
        .locator('.gd input[type=file]')
        .setInputFiles({ name, mimeType: 'application/json', buffer })
    await load('other.json', Buffer.from('{"rows":[]}'))
    await see(
      page.locator('.toast'),
      'other.json is not a list of posts from Postiz, nor a board from Trello.',
    )

    // As its API lists them: a post once for each channel, and one that repeats for each time.
    const post = (name: string, on: string, content: string, more = {}) => ({
      id: `${name}-${on}`,
      group: `${name}-${on}`,
      content,
      publishDate: '2031-06-02T09:30:00.000Z',
      state: 'QUEUE',
      intervalInDays: null,
      integration: { id: `i-${on}`, providerIdentifier: on, name: 'Ana', picture: '' },
      attachments: [],
      tags: [],
      ...more,
    })
    // An older Postiz says nothing of the pictures.
    await load(
      'old.json',
      Buffer.from(
        JSON.stringify({ posts: [{ ...post('g0', 'x', 'Plain'), attachments: undefined }] }),
      ),
    )
    await see(page.getByRole('button', { name: 'Add 1 draft' }))
    await see(page.locator('.toast', { hasText: 'This list has no pictures.' }))
    const tea =
      '<p><strong>Tea</strong> &amp; cake from Postiz</p><p></p><ul><li><p>one</p></li><li><p>two</p></li></ul><p>See <a target="_blank" href="https://tea.example/?a=1&amp;b=2">the shop</a></p>'
    const files = {
      attachments: [{ id: 'm', path: 'https://files.example/dot.png', alt: 'A dot' }],
      tags: [{ tag: { name: 'Spring', color: '#fff' } }],
    }
    const posts = [
      post('g1', 'x', tea, files),
      post('g1', 'bluesky', tea, files),
      post('g2', 'x', '<p>Daily from Postiz</p>', { intervalInDays: 1 }),
      post('g2', 'x', '<p>Daily from Postiz</p>', {
        intervalInDays: 1,
        publishDate: '2031-06-03T09:30:00.000Z',
      }),
      post('g3', 'x', '<p>Out already</p>', { state: 'PUBLISHED' }),
      // Postiz at home: its pictures are out of reach.
      post('g4', 'x', '<p>Home, from Postiz</p>', {
        attachments: [{ path: 'http://localhost:4007/uploads/home.png' }],
      }),
    ]
    await load('postiz.json', Buffer.from(JSON.stringify({ posts, total: 5, hasMore: false })))
    await page.getByRole('button', { name: 'Add 3 drafts' }).click()
    await see(page.locator('.toast', { hasText: 'http://localhost:4007/uploads/home.png' }))
    await shot(page, 'sheet-postiz')
    // In a low window the list ends above the buttons, and no note lies over them.
    await page.setViewportSize({ width: 1100, height: 600 })
    const lastRow = page.locator('.sheet-rows li').last()
    await lastRow.evaluate((el) => el.closest('[role=dialog]')!.scrollTo(0, 1e6))
    const [row, foot] = [await lastRow.boundingBox(), await page.locator('.gd-foot').boundingBox()]
    expect(row!.y + row!.height).toBeLessThanOrEqual(foot!.y)
    await page.getByRole('button', { name: 'Leave out files that fail' }).click()
    await see(page.locator('.toast', { hasText: 'Added 3 drafts, without 1 file' }))
    const made = await api.ok('posts.list', { status: ['draft'], q: 'from Postiz' })
    const at = +new Date('2031-06-02T09:30:00.000Z')
    expect(made.find((p: any) => p.text.startsWith('Tea'))).toMatchObject({
      text: 'Tea & cake from Postiz\n\n- one\n- two\nSee https://tea.example/?a=1&b=2',
      channels: ['x', 'bluesky'],
      labels: ['Spring'],
      media: [{ name: 'dot.png', alt: 'A dot' }],
    })
    expect(made.map((p: any) => +p.scheduledAt)).toEqual([at, at, at])
    expect(made.find((p: any) => p.text.startsWith('Home')).media).toEqual([])
    expect(made.find((p: any) => p.text === 'Daily from Postiz').channels).toEqual(['x'])

    // More than the server takes in one call.
    await gone(page.locator('.gd'))
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    await page
      .getByLabel('Your plan')
      .fill(Array.from({ length: 501 }, (_, i) => `Many ${i}`).join('\n'))
    await page.getByRole('button', { name: 'Add 501 drafts' }).click()
    await see(page.locator('.toast', { hasText: 'Added 501 drafts' }))
    const many = await api.ok('posts.list', { status: ['draft'], q: 'Many ' })
    expect(new Set(many.map((p: any) => p.text)).size).toBe(501)
    await api.ok('posts.removeDrafts', { ids: many.map((p: any) => p.id) })
    await page.close()
  })

  test('the posts and ideas that wait in Buffer become drafts, with their threads, pictures, labels and first comments', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const image = (name: string, altText = '') => ({
      source: `https://files.example/${name}.png`,
      image: { altText },
    })
    const post = (channelService: string, text: string, more = {}) => ({
      text,
      dueAt: '2031-07-02T09:30:00.000Z',
      channelService,
      tags: [],
      assets: [],
      metadata: null,
      ...more,
    })
    const tea = { tags: [{ name: 'Spring' }], assets: [image('dot', 'A dot')] }
    const thread = [
      { text: 'Buffer one', assets: [] },
      { text: 'and two', assets: [image('dot', 'Again'), image('avatars/two')] },
      { text: 'and three', assets: [] },
    ]
    up.state.bufferPosts = [
      post('twitter', 'Buffer tea,\n"for all"', tea),
      post('bluesky', 'Buffer tea,\n"for all"', { ...tea, metadata: { linkAttachment: null } }),
      post('twitter', 'Buffer one', { metadata: { thread } }),
      post('facebook', 'Buffer news', {
        dueAt: null,
        metadata: {
          firstComment: 'Ask us',
          linkAttachment: { url: 'https://news.example/3' },
        },
      }),
    ]
    const content = {
      title: 'Buffer idea',
      text: 'A day with the baker',
      date: null,
      services: [],
      tags: [{ name: 'Spring' }],
      media: [{ url: 'https://files.example/dot.png', alt: null }],
    }
    up.state.bufferIdeas = [{ content }]
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'draft', 'From Buffer')
    await page.goto(s.base + 'queue?filter=draft')
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    await page.getByRole('button', { name: 'Bring in what waits in Buffer' }).click()
    const key = page.getByLabel('Your Buffer API key')
    await key.fill('another-key')
    await shot(page, 'sheet-buffer-key')
    await key.press('Enter')
    await see(page.locator('.toast'), 'Buffer does not know this key.')
    await key.fill('buffer-key')
    await page.getByRole('button', { name: 'Get the posts' }).click()
    const found = page.getByRole('list', { name: 'Posts found' }).getByRole('listitem')
    await see(found.nth(1), 'thread of 3')
    await gone(key)
    await shot(page, 'sheet-buffer')
    await page.getByRole('button', { name: 'Add 4 drafts' }).click()
    await see(page.locator('.toast', { hasText: 'Added 4 drafts' }))
    const made = await api.ok<any[]>('posts.list', { status: ['draft'], q: 'Buffer' })
    const one = (words: string) => made.find((p) => p.text.startsWith(words))
    const at = new Date('2031-07-02T09:30:00.000Z')
    expect(one('Buffer tea')).toMatchObject({
      text: 'Buffer tea,\n"for all"',
      scheduledAt: at,
      channels: ['x', 'bluesky'],
      labels: ['Spring'],
      media: [{ alt: 'A dot', part: 0 }],
      thread: [],
    })
    expect(one('Buffer one')).toMatchObject({
      channels: ['x'],
      thread: ['and two', 'and three'],
      media: [
        { name: 'dot.png', alt: 'Again', part: 1 },
        { name: 'two.png', part: 1 },
      ],
    })
    expect(one('Buffer news')).toMatchObject({
      text: 'Buffer news\n\nhttps://news.example/3',
      scheduledAt: null,
      channels: ['facebook'],
      firstComment: 'Ask us',
    })
    expect(one('Buffer idea')).toMatchObject({
      text: 'Buffer idea\n\nA day with the baker',
      scheduledAt: null,
      labels: ['Spring'],
      media: [{ name: 'dot.png' }],
    })
    // The key is nowhere: not in what is kept, nor in what the server says.
    const files = [...new Bun.Glob('**').scanSync({ cwd: s.dataDir, dot: true })]
    for (const f of files)
      expect(await Bun.file(`${s.dataDir}/${f}`).text()).not.toContain('buffer-key')
    for (const p of made) await api.ok('posts.remove', { id: p.id })

    // With a channel through Buffer here, no key is asked for.
    await connectBuffer(api)
    up.state.bufferIdeas = 'not allowed'
    // The window takes its step in the history back as it closes.
    await gone(page.getByRole('dialog'))
    await page.goto(s.base + 'queue?filter=draft')
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    await page.getByRole('button', { name: 'Bring in what waits in Buffer' }).click()
    await see(found.nth(1), 'thread of 3')
    await gone(key)
    await api.ok('channels.remove', { id: 'buffer-x' })
    await page.close()
  })

  test('a cell that shows the name of a picture is the link behind it', async () => {
    const page = track(await browser.newPage())
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await login(page, 'draft', 'Links in cells')
    await page.goto(s.base + 'queue?filter=draft')
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    const rows = page.getByLabel('Your plan')
    const a = (to: string, words: string) => `<a class="in-cell-link" href="${to}">${words}</a>`
    const paste = async (table: string[][], text: string[][]) => {
      const html = table.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')
      await copied(page, `<table>${html}</table>`, text.map((r) => r.join('\t')).join('\n'))
      await rows.fill('')
      await rows.press('ControlOrMeta+v')
      return (await rows.inputValue()).split('\n').map((r) => r.split('\t'))
    }
    const one = 'https://files.example/one?id=1'
    const two = 'https://files.example/two'
    const words = [
      ['Text', 'Image', 'Note'],
      ['See our menu', 'Beach', 'Ana'],
      ['Plain', 'Beach, Hills', 'b.jpg'],
    ]
    expect(
      await paste(
        [
          ['Text', 'Image', 'Note'],
          [a(two, 'See our menu'), a(one, 'Beach'), a(two, 'Ana')],
          ['Plain', `${a(one, 'Beach')}, ${a(two, 'Hills')}`, a(two, 'b.jpg')],
        ],
        words,
      ),
    ).toEqual([
      ['Text', 'Image', 'Note'],
      // The words of a post, and a column that is no picture, stay as they are.
      ['See our menu', one, 'Ana'],
      ['Plain', `${one} ${two}`, two],
    ])
    await see(page.locator('.gd'), 'Add 2 drafts')
    // A cell over two rows, as the day beside all its posts, counts for both.
    await copied(
      page,
      '<table><tr><td>Date</td><td>Text</td></tr><tr><td rowspan="2">2031-11-03</td><td>Rye</td></tr><tr><td>Oats</td></tr></table>',
      'Date\tText\n2031-11-03\tRye\n\tOats',
    )
    await rows.fill('')
    await rows.press('ControlOrMeta+v')
    expect((await rows.inputValue()).split(/\r?\n/)).toEqual([
      'Date\tText',
      '2031-11-03\tRye',
      '2031-11-03\tOats',
    ])
    // What is struck through is taken out: some words of a post, or all of it.
    const off = 'style="text-decoration:line-through;"'
    expect(
      await paste(
        [
          ['Text', 'Image', 'Note'],
          [`Rye <span ${off}>and oats</span>`, '', ''],
          [
            `<span ${off}>Called off ~50%</span>`,
            `<a href="https://files.example/new.jpg"><span ${off}>old</span>new.jpg</a>`,
            '',
          ],
          [
            `<span class="xl65">Called off in Excel</span>`,
            '',
            '<style>.xl65 {text-decoration:line-through;}</style>',
          ],
        ],
        [
          ['Text', 'Image', 'Note'],
          ['Rye and oats', '', ''],
          ['Called off ~50%', 'oldnew.jpg', ''],
          ['Called off in Excel', '', ''],
        ],
      ),
    ).toEqual([
      ['Text', 'Image', 'Note'],
      ['Rye', '', ''],
      ['~~Called off ~50%~~', 'https://files.example/new.jpg', ''],
      ['~~Called off in Excel~~'],
    ])
    await see(page.getByText('2 posts are marked as published or cancelled, and left out.'))

    // Of a table in Google Docs, each paragraph is copied as a line.
    const p = (words: string) => `<p dir="ltr"><span>${words}</span></p>`
    const row = (...cells: string[]) => `<tr>${cells.map((c) => `<td>${c}</td>`).join('')}</tr>`
    const table = (title: string, ...rows: string[]) =>
      `${p(title)}<div dir="ltr" align="left"><table><tbody>${rows.join('')}</tbody></table></div>`
    const html =
      '<b style="font-weight:normal;" id="docs-internal-guid-1">' +
      table(
        'January 2031',
        row(p('Date'), p('Caption'), p('Image')),
        row(p('5'), p('Rye is back') + p('Come by'), p(a(one, 'rye.jpg'))),
      ) +
      table(
        'February 2031',
        row(p('Date'), p('Caption'), p('Image')),
        row(p('1'), p('Oats'), p('')),
      ) +
      '</b>'
    await copied(page, html, 'January 2031\nDate\nCaption\nImage\n5\nRye is back\nCome by\nrye.jpg')
    await rows.fill('')
    await rows.press('ControlOrMeta+v')
    const list = page.locator('.gd')
    await see(list, 'Add 2 drafts')
    await see(list, 'Sun, Jan 5, 2031')
    await see(list, 'Sat, Feb 1, 2031')
    expect(await rows.inputValue()).toContain(`"Rye is back\nCome by"\t${one}`)
    await page.close()
  })

  test('the link of a shared Google Sheet brings its posts', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const sheet = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'
    const week1 =
      'Date,Channel,Caption\r\n2031-05-04 10:00,X,"From the sheet,\nwith a comma"\r\n,Bluesky,Second of the sheet\r\n'
    up.state.sheets = {
      [`${sheet}/export?format=csv&gid=7`]: week1,
      [`${sheet}/export?format=csv`]: '\r\n',
      'e/2PACX-1vQabcdefghijk/pub?output=csv&gid=0': 'Published to the web\r\n',
    }
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'draft', 'Sheets')
    await page.goto(s.base + 'queue?filter=draft')
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    const rows = page.getByLabel('Your plan')
    const found = page.getByRole('list', { name: 'Posts found' }).getByRole('listitem')
    const at = (path: string) => `https://docs.google.com/spreadsheets/d/${path}`
    await rows.fill(at('1NotSharedNotSharedNotShared/edit?usp=sharing'))
    await see(page.locator('.toast'), 'Google does not give this sheet.')
    expect(await found.count()).toBe(0)
    await rows.fill(at(`${sheet}/edit?usp=sharing`))
    await see(page.locator('.toast').first(), 'There is nothing in it.')
    await rows.fill(at('e/2PACX-1vQabcdefghijk/pubhtml?gid=0&single=true'))
    await see(found.first(), 'Published to the web')
    await rows.fill(at(`${sheet}/edit?gid=7#gid=7`))
    await until(async () => (await found.count()) === 2)
    await see(found.nth(0), /May 4.*10:00 AM/)
    await shot(page, 'sheet-google')
    await page.getByRole('button', { name: 'Add 2 drafts' }).click()
    await see(page.locator('.toast').first(), 'Added 2 drafts')
    const [made] = await api.ok('posts.list', { q: 'From the sheet' })
    expect(made).toMatchObject({ text: 'From the sheet,\nwith a comma', channels: ['x'] })
    // Next week, with a row more: those of before are left out, unless you want them again.
    up.state.sheets[`${sheet}/export?format=csv&gid=7`] =
      `${week1}2031-05-11 10:00,X,A week later\r\n`
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    await rows.fill(at(`${sheet}/edit?gid=7#gid=7`))
    await see(page.getByText('2 posts are here already, and left out.'))
    await see(found.first(), 'A week later')
    await shot(page, 'sheet-again')
    await page.getByRole('button', { name: 'Add too' }).click()
    await see(page.getByRole('button', { name: 'Add 3 drafts' }))
    await page.getByRole('button', { name: 'Leave out' }).click()
    await page.getByRole('button', { name: 'Add 1 draft' }).click()
    const of = (q: string) => api.ok<any[]>('posts.list', { q })
    await until(async () => (await of('A week later')).length === 1)
    expect(await of('From the sheet')).toHaveLength(1)
    // What the sheet says is out already, or never will be, in words or with a tick.
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    await rows.fill(
      'Caption\tStatus\tPosted?\nOut by hand\t✅ Published\tFALSE\nTicked off\t\tTRUE\nNo more\tCancelled\tFALSE\n' +
        'Still to go\tNot published\tFALSE\nA week later\tReady\tFALSE',
    )
    await see(
      page.getByText('4 posts are here already or marked as published or cancelled, and left out.'),
    )
    expect(await found.allTextContents()).toEqual(['No timeStill to go'])
    await shot(page, 'sheet-status')
    await page.keyboard.press('Escape')
    await page.close()
    for (const p of await api.ok('posts.list', { status: ['draft'] }))
      await api.ok('posts.remove', { id: p.id })
  })

  test('posts as ChatGPT or a colleague writes them below each other become a draft each', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'draft', 'Written')
    await page.goto(s.base + 'queue?filter=draft')
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    const rows = page.getByLabel('Your plan')
    const found = page.getByRole('list', { name: 'Posts found' }).getByRole('listitem')
    await rows.fill(`Here are two posts for your bakery:

### Post 1 – Monday, May 5, 2031
**Platform:** Facebook
**Caption:**
> Good morning! Rye is back.
>
> Address: 12 Mill Street
**Hashtags:** #rye #bread
**CTA:** Visit us

---

### Post 2 – Tuesday, May 6, 2031
📱 **Platform:** X
✍️ **Caption:** “Needed: flour, salt and time.”
**CTA:** Call us

Let me know if you would like any changes!`)
    await see(found.nth(0), /May 5, 2031,\s*9:00 AMGood morning! Rye is back\./)
    await see(found.nth(1), /May 6, 2031,\s*9:00 AMNeeded: flour, salt and time\./)
    await see(page.locator('.gd'), 'CTA')
    await shot(page, 'sheet-written')
    await page.getByRole('button', { name: 'Add 2 drafts' }).click()
    await gone(page.getByRole('dialog'))
    const made = () => api.ok<any[]>('posts.list', { status: ['draft'] })
    expect((await made()).map((p) => [p.channels.join(), p.text])).toEqual([
      ['facebook', 'Good morning! Rye is back.\n\nAddress: 12 Mill Street\n\n#rye #bread'],
      ['x', 'Needed: flour, salt and time.'],
    ])
    // In a table, with the names of the days alone: the next Monday, and the one after it.
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    await rows.fill(`| **Day** | **Platform** | **Caption** |
| --- | --- | --- |
| **Monday**<br>10:30 AM | **X** | Oats this week! |
| | **Facebook** | Our **oats** are in |
| Fri | X | No oats |
| Sunset | X | Oats some day |
| **Mon** | X | Oats again! |`)
    await page.getByRole('button', { name: 'Add 5 drafts' }).click()
    await gone(page.getByRole('dialog'))
    const oats = (await made()).filter((p) => /oats/i.test(p.text))
    const timed = oats.filter((p) => p.scheduledAt)
    expect(timed.map((p) => `${p.channels}: ${p.text}`)).toEqual([
      'facebook: Our **oats** are in',
      'x: Oats this week!',
      'x: No oats',
      'x: Oats again!',
    ])
    const at = timed.map((p) => +p.scheduledAt)
    expect(at[0]).toBeGreaterThan(Date.now())
    expect(at.map((t) => new Date(t).getUTCDay())).toEqual([1, 1, 5, 1])
    expect((at[3] - at[0]) / 86_400_000).toBe(7)
    for (const p of oats) await api.ok('posts.remove', { id: p.id })
    // Each day over a table of its own, or the days across.
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    await rows.fill(`### Monday: Motivation
| Time | Platform | Caption |
|---|---|---|
| 9 AM | X | Get up and bake. |
| 5 PM | Facebook | Warm rolls for the way home. |

### Tuesday: Tips
| Time | Platform | Caption |
|---|---|---|
| 11 AM | X | Salt your dough late. |`)
    await see(found.nth(0), /9:00 AMGet up and bake\..*X/s)
    await see(found.nth(1), /5:00 PMWarm rolls.*Facebook/s)
    await see(found.nth(2), /11:00 AMSalt your dough late\./)
    await rows.fill(`| | Monday | Tuesday |
|---|---|---|
| **X** | Rye is back | Ask us anything |
| **Facebook** | Our story, part one |`)
    await see(page.getByRole('button', { name: 'Add 3 drafts' }))
    await see(found.nth(0), /9:00 AMRye is back.*X/s)
    await see(found.nth(2), /9:00 AMOur story, part one.*Facebook/s)
    // In a week that it names, with signs before the names.
    await rows.fill(`## Week of May 5, 2031
| 📅 Day | 📱 Platform | ✍️ Caption | 🕐 Time |
|---|---|---|---|
| 🟢 Tuesday | 📸 X | Rye is back | 🕘 9:30 AM |`)
    await see(found.nth(0), /May 6, 2031,\s*9:30 AMRye is back.*X/s)
    await rows.fill(`### Monday
* **9:00 AM – X:** Rye is back.
* **5:00 PM – Facebook:** Warm rolls for the way home.`)
    await see(found.nth(1), /5:00 PMWarm rolls for the way home\..*Facebook/s)
    // Also over posts that are in no table, and in other languages.
    await rows.fill(
      '## Week of May 5, 2031\n\n**Tuesday, 9 AM – X (Twitter)**\nRye is back.\n\n## Week of May 19, 2031\n\n**Monday – X**\nOats.',
    )
    await see(page.getByRole('button', { name: 'Add 2 drafts' }))
    await see(found.nth(0), /May 6, 2031,\s*9:00 AMRye is back\..*X/s)
    await see(found.nth(1), /May 19, 2031,\s*9:00 AMOats\..*X/s)
    await rows.fill(
      '## Week of May 5, 2031\n\n**Monday:** Sourdough workshop with Ana\n**Wednesday:** Kids bake cookies with us',
    )
    await see(found.nth(1), /May 7, 2031,\s*9:00 AMKids bake cookies with us/)
    await rows.fill(
      '## Week of May 5, 2031\nDate: Monday\nChannel: X\nCaption: Rye\n\n## Week of 19/05/2031 – 25/05/2031\nDate: Monday\nChannel: X\nCaption: Oats',
    )
    await see(found.nth(1), /May 19, 2031,\s*9:00 AMOats.*X/s)
    await rows.fill(
      '## Week of May 5, 2031\n| Caption | Channel |\n|---|---|\n| Monday: fresh bread is back! | X |',
    )
    await see(found.nth(0), /No timeMonday: fresh bread is back!.*X/s)
    // The channel of a row with its times across.
    await rows.fill(
      '| Channel | Date | 9 AM | 5 PM |\n|---|---|---|---|\n| X | May 5, 2031 | Rye | Oats |',
    )
    await see(found.nth(1), /5:00 PMOats.*X/s)
    await rows.fill('Date: May 5, 2031\nChannel: Facebook, X\n\nRye.\n\nDate: May 6, 2031\n\nOats.')
    await see(found.nth(0), /9:00 AMRye\.(?=.*Facebook)(?=.*X)/s)
    for (const [plan, nth, shows] of [
      [
        '## Tuần 1 (20/05 – 26/05)\n| Ngày | Kênh | Nội dung | Giờ đăng |\n|---|---|---|---|\n| Thứ 3 | Facebook | Bánh mì nóng đây. | 20h |\n| Thứ 5 | Facebook | Bánh mới. | 8h |',
        0,
        /May \d+,?.*8:00 PMBánh mì nóng đây\..*Facebook/s,
      ],
      [
        '| Tag | Uhrzeit | Plattform | Beitragstext |\n|---|---|---|---|\n| **Montag** | 9:30 Uhr | X | Frisches Brot. |\n| **Mittwoch** | 18 Uhr | X | Suppe. |',
        1,
        /6:00 PMSuppe\..*X/s,
      ],
      [
        '**Lundi 5 mai 2031 à 9h – Facebook**\nDu pain.\n\n**Mercredi 7 mai 2031 à 18h30 – X**\nDe la soupe.',
        1,
        /May 7, 2031,\s*6:30 PMDe la soupe\..*X/s,
      ],
      [
        '| 曜日 | 時間 | 媒体 | 投稿文 |\n|---|---|---|---|\n| 月曜日 | 9:00 | X | パンです。 |\n| 水曜日 | 12:30 | X | スープ。 |',
        1,
        /12:30 PMスープ。.*X/s,
      ],
      // A day with its date behind it, in brackets or with dots.
      [
        '| Ngày | Giờ | Kênh | Nội dung |\n|---|---|---|---|\n| T2 (18/5) | 19h00 - 21h00 | Facebook | Bánh mì. |\n| T4 (20/5) | 11h-12h | Facebook | Bánh mới. |',
        0,
        /May 18,?.*7:00 PMBánh mì\./s,
      ],
      [
        '**Mo, 18.05., 9:00 Uhr – X**\nBrot.\n\n**Mi, 20.05., 18:00 Uhr – Facebook**\nSuppe.',
        1,
        /May 20,?.*6:00 PMSuppe\..*Facebook/s,
      ],
      [
        '1. **Monday, May 18 – X:** Rye is back.\n2. **Wednesday, May 20 – Facebook:** Oats are in.',
        1,
        /May 20,?.*9:00 AMOats are in\..*Facebook/s,
      ],
    ] as const) {
      await rows.fill(plan)
      await see(page.getByRole('button', { name: 'Add 2 drafts' }))
      await see(found.nth(nth), shows)
    }
    await page.keyboard.press('Escape')
    await gone(page.getByRole('dialog'))
    // Or only a name over each text. A text that only names networks stays one.
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    await rows.fill('**Facebook:**\nAfter a long winter:\n\nrye.\n\n**X (Twitter):**\nRye!')
    await see(page.getByRole('button', { name: 'Add 2 drafts' }))
    await see(found.nth(0), /After a long winter:\s*rye\..*Facebook/s)
    await see(found.nth(1), /Rye!.*X/)
    // Several on one day, whose name and time stand above them, and a list with numbers.
    await rows.fill(
      'Mon May 5, 2031 at 2:00 PM\nIG: Rye!\nFB: Monday rye.\n\nTue May 6, 2031\nIG: Oats!',
    )
    await see(page.getByRole('button', { name: 'Add 3 drafts' }))
    await see(found.nth(1), /May 5, 2031,\s*2:00 PMMonday rye\..*Facebook/s)
    await see(found.nth(2), /May 6, 2031,\s*9:00 AMOats!/)
    await rows.fill(
      '1. "Rye is back"\n\n2. "Oats too\n#oats"\n\nIf you’d like, I can also write hashtags for each!',
    )
    await see(page.getByRole('button', { name: 'Add 2 drafts' }))
    await see(found.nth(0), /No timeRye is back/)
    await see(found.nth(1), /Oats too\s*#oats$/)
    // A CSV file stays one.
    await rows.fill('Caption,Date\nCaption: rye,2031-05-05\nCaption: oats,2031-05-06')
    await see(found.nth(1), /May 6, 2031,\s*9:00 AMCaption: oats/)
    // In a table, a "|" of the words has a \ before it.
    await rows.fill(
      '| Date | Caption |\n|---|---|\n| 2031-05-05 | Rye \\| oats |\n| 2031-05-06 | "Oats", they said |',
    )
    await see(found.nth(0), /9:00 AMRye \| oats/)
    await see(found.nth(1), /9:00 AM"Oats", they said/)
    // As JSON, with a thread and words for each network.
    const posts = [
      {
        scheduledAt: '2031-05-05T14:00',
        platforms: ['x'],
        tweets: ['Rye is back', 'Warm until 9'],
      },
      {
        date: '2031-05-06',
        content: { facebook: 'Oats for all: `OATS`', x: 'Oats!' },
        media: [{ url: 'https://files.example/dot.png', alt_text: 'A dot' }],
      },
    ]
    await rows.fill('Here it is:\n\n```json\n' + JSON.stringify({ posts }, null, 2) + '\n```')
    await see(page.getByRole('button', { name: 'Add 2 drafts' }))
    await see(found.nth(0), /May 5, 2031,\s*2:00 PMRye is back.*X/s)
    await see(found.nth(1), /May 6, 2031,\s*9:00 AMOats for all/)
    await shot(page, 'sheet-json')
    await rows.fill(
      '{"schedule":{"date":"2031-05-05","time":"14:00"},"posts":[{"text":"Rye"},{"text":"Oats"}]}',
    )
    await see(found.nth(1), /May 5, 2031,\s*2:00 PMOats/)
    // Its posts in a list for each day, or for each network.
    const days = [
      {
        date: '2031-05-05',
        posts: [
          { platform: 'x', text: 'Rye!' },
          { platform: 'facebook', text: 'Monday rye' },
        ],
      },
      { date: '2031-05-06', posts: [{ platform: 'x', text: 'Oats!' }] },
    ]
    await rows.fill('```json\r\n' + JSON.stringify({ days }) + '\r\n```')
    await see(page.getByRole('button', { name: 'Add 3 drafts' }))
    await see(found.nth(1), /May 5, 2031,\s*9:00 AMMonday rye.*Facebook/s)
    await see(found.nth(2), /May 6, 2031,\s*9:00 AMOats!.*X/s)
    await rows.fill(JSON.stringify({ x: [{ text: 'Rye!' }], facebook: [{ text: 'Monday rye' }] }))
    await see(page.getByRole('button', { name: 'Add 2 drafts' }))
    await see(found.nth(1), /Monday rye.*Facebook/s)
    // What stands below a line is still a part of the text.
    await rows.fill(
      'For Facebook: Rye\nFor X: Rye!\n---\nAllergens: wheat.\n\n---\nTips: post at 9.',
    )
    await see(page.getByRole('button', { name: 'Add 2 drafts' }))
    await see(found.nth(1), /Rye!\s*---\s*Allergens: wheat\./)
    // A week of them, and a list: each on the next such day.
    const week = `Here are some posts for your week:

**Monday – Fresh start**
Rye, warm.
#rye

**Wednesday – Behind the scenes**
*Image idea:* our oven
36 hours, and worth it.

Want me to add emojis?`
    await rows.fill(week)
    await see(page.getByRole('button', { name: 'Add 2 drafts' }))
    await see(found.nth(0), /Mon.*9:00 AMRye, warm\.\s*#rye/)
    await see(
      found.nth(1),
      /Wed.*9:00 AM36 hours, and worth it\.Image idea: our oven(?![\s\S]*emojis)/,
    )
    // The first line of a post is no title, and its last may ask something.
    await rows.fill(
      'Post 1: Rye is **back**\nFresh every morning.\n\nPost 2: Oats are warm\nAll day.\n\n¿Quieres que te guardemos uno? Escríbenos.',
    )
    await see(found.nth(0), /Rye is \*\*back\*\*\s*Fresh every morning\./)
    await see(found.nth(1), /Oats are warm\s*All day\.\s*¿Quieres que te guardemos uno/)
    await rows.fill('**Monday: The return**\n\nRye.\n\n**Wednesday: The process**\n\n36 hours.')
    await see(page.getByRole('button', { name: 'Add 2 drafts' }))
    await see(found.nth(1), /Wed.*9:00 AM36 hours\./)
    for (const text of [
      'Find us:\nFacebook: bakery\nX: @bakery',
      'Open\nMonday\n8–5\nTuesday\n8–5',
    ]) {
      await rows.fill(`"${text}"`)
      await see(page.getByRole('button', { name: 'Add 1 draft' }))
    }
    await page.keyboard.press('Escape')
    await gone(page.getByRole('dialog'))
    // Pasted in a new post, they are offered as a draft each.
    await page.getByRole('button', { name: /^Scheduled/ }).click()
    await page.getByRole('button', { name: 'New post' }).first().click()
    const words = page.getByLabel('Post text')
    const offer = page.getByRole('button', { name: 'Make a draft of each' })
    for (const one of [
      'Classes:\nMonday\nYoga\nTuesday\nPilates',
      '1. Feed it\n2. Bake',
      '1. Measure five hundred grams of flour into a bowl.\n\n2. Add enough warm water to make a soft dough.\n\n3. Leave it in a warm place for an hour or two.',
      'Here are 2 tips for better posts:\n1. Be kind.\n2. Be short.',
      'Opening hours:\n\nMonday: 8–5\nTuesday: closed',
      'Week of May 5\n\n**Monday:** sourdough workshop with Ana\n**Wednesday:** kids bake cookies with us',
      'Our trip:\n\nDay 1: We flew to Rome.\nDay 2: Pizza!',
      '5 years of baking taught me:\n\n1. Start small.\n\n2. Know your numbers.\n\nAnd you?',
      'New in 2027\n\n**X**\nLong posts.\n\n**Threads**\nPolls.',
      'Rye Week is here! #RyeWeek\n\nMeet our bakers.\n\nJoin us: https://bakery.example #RyeWeek',
      'Rye',
    ]) {
      await words.fill(one)
      await see(page.getByRole('dialog'), one.split('\n')[0])
      expect(await offer.count()).toBe(0)
    }
    await words.fill(week)
    await see(page.getByText('This looks like 2 posts.'))
    for (const list of [
      'Here are 3 tweets:\n\n1️⃣ Bake, then rest.\n\n2️⃣ Rye!\n\n3️⃣ Oats!',
      '**Bài 1: Giới thiệu**\nRye!\n\n**Bài 2: Hậu trường**\nOats!\n\n**Bài 3**\nSpelt, and emmer.',
      '**Week 1: Meet us**\n* **Post 1 (Mon):** Rye!\n* **Post 2:** Oats!\n\n**Week 2: Win**\n* **Post 3:** Spelt!',
      // As an organisation gives them to its members, to share.
      'Share these with the hashtag #RyeWeek.\n\nSample tweets for partners:\n\n* Rye is in season! #RyeWeek\n\n* Meet our bakers. #RyeWeek\n\n* How is rye baked? https://bakery.example/rye\n\n#RyeWeek',
    ]) {
      await words.fill(list)
      await see(page.getByText('This looks like 3 posts.'))
      expect(await page.getByText('like a thread').count()).toBe(0)
    }
    for (const list of [
      '📅 Monday\nTheme: Motivation\n"Start your week with a warm loaf."\n\n📅 Tuesday\nTheme: Tip\n"Store bread cut-side down."',
      'Monday, May 5, 2031 – 9:00 AM\nPlatform: Instagram\nRye!\n\nTuesday, May 6, 2031\nPlatform: Facebook\nOats!',
    ]) {
      await words.fill('')
      await gone(offer)
      await words.fill(list)
      await see(page.getByText('This looks like 2 posts.'))
    }
    await words.fill('**Instagram Caption:**\n\nRye is back!\n\n**Hashtags:**\n\n#rye')
    await page.getByRole('button', { name: 'Keep only the post' }).click()
    expect(await words.inputValue()).toBe('Rye is back!\n\n#rye')
    await page.getByRole('button', { name: 'Undo' }).click()
    await words.fill('Title: How we bake\nDescription: From starter to crust.')
    await page.getByRole('button', { name: 'Keep only the post' }).click()
    expect(await words.inputValue()).toBe('How we bake\n\nFrom starter to crust.')
    await page.getByRole('button', { name: 'Undo' }).last().click()
    // One with the names of its parts is that post.
    await words.fill(
      '**Date:** May 7, 2031\n**Hook:** Rye?\n**Body:** It is back.\n**Hashtags:** #rye',
    )
    await page.getByRole('button', { name: 'Keep only the post' }).click()
    expect(await words.inputValue()).toBe('Rye?\n\nIt is back.\n\n#rye')
    expect(await page.getByLabel('Date').inputValue()).toBe('2031-05-07')
    await page.getByRole('button', { name: 'Undo' }).click()
    expect(await words.inputValue()).toStartWith('**Date:**')
    // What its picture is to show becomes its note.
    await words.fill(
      '**Caption:** Rye is back.\n**Visual idea:** Jo at the oven\n**Hashtags:** #rye',
    )
    await page.getByRole('button', { name: 'Keep only the post' }).click()
    expect(await words.inputValue()).toBe('Rye is back.\n\n#rye')
    const note = page.getByRole('textbox', { name: 'Note to yourself' })
    expect(await note.inputValue()).toBe('Visual idea: Jo at the oven')
    await page.getByRole('button', { name: 'Undo' }).last().click()
    await gone(note)
    // What is for a channel that is not here goes to no other.
    await words.fill('Channel: TikTok\nCaption: Rye\nHashtags: #rye')
    await page.getByRole('button', { name: 'Keep only the post' }).click()
    await see(page.getByText('Kept only the post. TikTok is not here'))
    await see(page.getByText('0 of 3 selected'))
    await page.getByRole('button', { name: 'Undo' }).last().click()
    await see(page.getByText('3 of 3 selected'))
    // With a picture, or for no channel we know, a text is a post of its own.
    for (const more of ['Image: https://files.example/dot.png\n\nChannel: X', '\nChannel: All']) {
      await words.fill(`Channel: Facebook\nCaption: Rye\n${more}\nCaption: Oats`)
      await see(page.getByText('This looks like 2 posts.'))
    }
    // A text for each network may also be one post.
    await words.fill(
      'Here’s a version for each platform:\n\n**Facebook (longer):**\nBarley, all day.\n\n---\n\n### Caption for X\nBarley!\n\n---\n\n**📱 TikTok:**\nLook!\n\n---\n\nWould you like me to add emojis?',
    )
    await page.getByRole('button', { name: 'Put each on its channel' }).click()
    await see(page.getByText('Left out the text for TikTok, which is not here'))
    expect(await words.inputValue()).toBe('Barley, all day.')
    await page.locator('.ctab', { hasText: 'Me on X' }).click()
    expect(await words.inputValue()).toBe('Barley!')
    await see(page.getByText('2 of 3 selected'))
    await shot(page, 'composer-each')
    await page.getByRole('button', { name: 'Undo' }).click()
    await shot(page, 'composer-many')
    await offer.click()
    await page.getByRole('button', { name: 'Add 3 drafts' }).click()
    await gone(page.getByRole('dialog'))
    // There they are, to look over.
    await see(page.locator('.qrow', { hasText: 'Barley, all day.' }))
    // Back goes to what was open before, with no window on the way.
    await page.goBack()
    await page.getByRole('button', { name: /^Scheduled/, pressed: true }).waitFor({ timeout: T })
    expect(await page.getByRole('dialog').count()).toBe(0)
    await page.goForward()
    await see(page.locator('.qrow', { hasText: 'Barley, all day.' }))
    expect((await made()).map((p) => p.text)).toContain('Barley, all day.')
    await page.getByRole('button', { name: 'New post' }).first().click()
    expect(await words.inputValue()).toBe('')
    // They go where the post was to go.
    await page.locator('.chp', { hasText: /^f/ }).click()
    await words.fill('Caption: Spelt\n\nCaption: Emmer')
    await offer.click()
    await page.getByRole('button', { name: 'Add 2 drafts' }).click()
    await gone(page.getByRole('dialog'))
    const spelt = (await made()).find((p) => p.text === 'Spelt')
    expect(spelt.channels.toSorted()).toEqual(['bluesky', 'x'])
    // A file with a plan, dropped on a new post, opens as one. What is written there stays.
    await page.getByRole('button', { name: 'New post' }).first().click()
    await words.fill('Still to finish')
    const dataTransfer = await page.evaluateHandle(() => {
      const dt = new DataTransfer()
      dt.items.add(new File(['Date,Caption\n2031-05-05,Rye\n2031-05-06,Oats'], 'plan.csv'))
      return dt
    })
    await page.locator('.editor').dispatchEvent('drop', { dataTransfer })
    await see(page.getByRole('button', { name: 'Add 2 drafts' }))
    await page.keyboard.press('Escape')
    await gone(page.getByRole('dialog'))
    // From a copy of a post, they leave it too.
    await page.goto(`${s.base}?post=${spelt.id}`)
    await page.getByRole('button', { name: 'Duplicate' }).click()
    await see(page.locator('.toast'), 'A copy of the post, as a new post')
    await words.fill('Caption: Millet\n\nCaption: Teff')
    await offer.click()
    await page.getByRole('button', { name: 'Add 2 drafts' }).click()
    await gone(page.getByRole('dialog'))
    await page.getByRole('button', { name: 'New post' }).first().click()
    expect(await words.inputValue()).toBe('Still to finish')
    await words.fill('')
    await page.keyboard.press('Escape')
    await page.close()
    for (const p of await made()) await api.ok('posts.remove', { id: p.id })
  })

  test('photos dropped on a day of the calendar start a post on that day', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'draft', 'Dropper')
    await page.getByRole('button', { name: 'Month', exact: true }).click()
    await page.getByRole('button', { name: 'Next month' }).click()
    const day = page.locator('.mday', { has: page.getByText('15', { exact: true }) })
    const dataTransfer = await page.evaluateHandle(
      (png) => {
        const dt = new DataTransfer()
        for (const name of ['loaf.png', 'oven.png'])
          dt.items.add(new File([new Uint8Array(png)], name, { type: 'image/png' }))
        return dt
      },
      [...PNG],
    )
    // Not on a window that lies over the calendar.
    await page.getByRole('button', { name: 'Notes', exact: true }).click()
    await page.getByRole('dialog').locator('h2').dispatchEvent('drop', { dataTransfer })
    expect(await page.getByRole('dialog').count()).toBe(1)
    await page.keyboard.press('Escape')
    await gone(page.getByRole('dialog'))
    await day.dispatchEvent('dragover', { dataTransfer })
    await see(page.locator('.mday-over'), '15')
    await day.dispatchEvent('drop', { dataTransfer })
    const dialog = page.getByRole('dialog')
    await see(dialog.locator('.mname', { hasText: 'oven.png' }))
    expect(await dialog.locator('.mname').count()).toBe(2)
    expect(await dialog.getByLabel('Date').inputValue()).toEndWith('-15')
    await page.close()
  })

  test('files dropped anywhere on the queue start a post, or open as a plan', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'draft', 'Dropper')
    await page.getByRole('link', { name: 'Queue' }).click()
    const drop = async (on: string, ...files: [name: string, bytes: Uint8Array][]) =>
      page.locator(on).dispatchEvent('drop', {
        dataTransfer: await page.evaluateHandle(
          (files) => {
            const dt = new DataTransfer()
            for (const [name, bytes] of files) dt.items.add(new File([new Uint8Array(bytes)], name))
            return dt
          },
          files.map(([name, bytes]) => [name, [...bytes]] as const),
        ),
      })
    const plan = (text: string) => new TextEncoder().encode(`Date,Caption\n2031-05-05,${text}\n`)
    await drop('main h1', ['plan.csv', plan('Rye is back')])
    const dialog = page.getByRole('dialog', { name: 'Bring in a plan' })
    await see(dialog, 'Rye is back')
    // Another one, dropped on the window itself: it takes the place of the first.
    await drop('.gd-body', ['next.csv', plan('Buns on Friday')])
    await see(dialog, 'Buns on Friday')
    expect(await dialog.getByLabel('Your plan').inputValue()).not.toContain('Rye')
    await dialog.getByRole('button', { name: 'Close' }).click()
    await gone(dialog)
    // With a photo beside it, the plan is not for this post, and says so.
    await drop('main h1', ['loaf.png', PNG], ['plan.csv', plan('Rye is back')])
    await see(page.getByRole('dialog').locator('.mname', { hasText: 'loaf.png' }))
    await see(page.locator('.toast'), 'plan.csv is no photo or video')
    // That post waits, for all channels. A plan dropped while only Bluesky shows is for Bluesky.
    await page.keyboard.press('Escape')
    await gone(page.getByRole('dialog'))
    await page.getByLabel('Show posts for').selectOption({ label: 'Bluesky' })
    await drop('main h1', ['plan.csv', plan('Rye is back')])
    await see(dialog, 'Rye is back')
    expect(await dialog.locator('.chp-on').count()).toBe(1)
    await page.close()
  })

  test('a Word file with one post in it, dropped on a new post, gives its words and pictures', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'draft', 'Word')
    await page.getByRole('button', { name: 'New post' }).first().click()
    await page
      .locator('.cm input[type=file]')
      .first()
      .setInputFiles(join(import.meta.dir, 'one-post.docx'))
    await until(
      async () =>
        (await page.getByLabel('Post text').inputValue()) ===
        'Our spring menu is here!\n\nCome and taste:\n\n• Rye bread\n• Plum cake\n\nSee you on Friday 🌷',
    )
    await until(async () => (await page.locator('.mitem').count()) === 1)
    const alt = () => page.getByLabel(/^Alt text for/).inputValue()
    await until(async () => (await alt()) === 'A loaf of rye & butter')
    await shot(page, 'word-post')
    // So does one saved by LibreOffice.
    await page.getByLabel('Post text').fill('')
    await page
      .getByRole('button', { name: /^Remove / })
      .first()
      .click()
    await until(async () => (await page.locator('.mitem').count()) === 0)
    await page
      .locator('.cm input[type=file]')
      .first()
      .setInputFiles(join(import.meta.dir, 'one-post.odt'))
    await until(
      async () =>
        (await page.getByLabel('Post text').inputValue()) ===
        'Our spring menu is here!\n\nCome and taste:\n\n• Rye bread\n• Plum cake\n\nSee you on Friday 🌷',
    )
    await until(async () => (await page.locator('.mitem').count()) === 1)
    await until(async () => (await alt()) === 'A loaf of rye & butter')
    // A text file does the same. What was written before stays above it.
    await page.keyboard.press('Escape')
    await gone(page.getByRole('dialog'))
    await page.evaluate(() => {
      const files = new DataTransfer()
      files.items.add(new File(['Open on Sunday!\n\nFrom 9:00.\n'], 'sunday.txt'))
      const drop = new DragEvent('drop', { dataTransfer: files, bubbles: true, cancelable: true })
      document.querySelector('.e-page')!.dispatchEvent(drop)
    })
    await until(async () =>
      (await page.getByLabel('Post text').inputValue()).endsWith(
        '🌷\n\nOpen on Sunday!\n\nFrom 9:00.',
      ),
    )
    // Words that no plan takes lie in a table: they are of the post too.
    await page.getByLabel('Post text').fill('')
    const row = ['We bake at night.', 'Come and see!'].map(
      (w) => `<w:tc><w:p><w:r><w:t>${w}</w:t></w:r></w:p></w:tc>`,
    )
    const doc = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p><w:tbl><w:tr>${row.join('')}</w:tr></w:tbl></w:body></w:document>`
    await page
      .locator('.cm input[type=file]')
      .first()
      .setInputFiles({
        name: 'table.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        buffer: Buffer.from(
          zipSync({
            'word/document.xml': strToU8(doc),
            'word/_rels/document.xml.rels': strToU8('<Relationships/>'),
          }),
        ),
      })
    await until(
      async () =>
        (await page.getByLabel('Post text').inputValue()) ===
        'Hello\n\nWe bake at night.\n\nCome and see!',
    )
    await page.close()
  })

  test('the table in a Word file becomes drafts', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'draft', 'Word')
    await page.goto(s.base + 'queue?filter=draft')
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    const pick = page.locator('input[type=file][accept*=csv]')
    await pick.setInputFiles({ name: 'old.docx', mimeType: '', buffer: Buffer.from('not one') })
    await see(page.locator('.toast').first(), 'Wingpost cannot read old.docx.')
    await pick.setInputFiles(join(import.meta.dir, 'plan.docx'))
    await see(page.getByText('1 post is marked as published or cancelled, and left out.'))
    await shot(page, 'sheet-word')
    await page.getByRole('button', { name: 'Add 4 drafts' }).click()
    await gone(page.getByRole('dialog'))
    const made = await api.ok<any[]>('posts.list', { q: 'Word', status: ['draft'] })
    // A date over two rows is that of both. What was taken out of a text stays out.
    expect(
      made
        .map((p) => [p.scheduledAt?.toISOString().slice(0, 10), p.channels.join(), p.text])
        .toSorted((a, b) => (a.join() < b.join() ? -1 : 1)),
    ).toEqual([
      [
        '2032-05-17',
        'facebook',
        'Word in the morning\nA second paragraph, see [our menu](https://files.example/menu)',
      ],
      ['2032-05-17', 'x', 'Word on X, same day'],
      ['2032-05-19', 'x', 'Word with changes'],
      ['2032-05-24', 'facebook', 'Word a week later'],
    ])
    // A link to a picture, and pictures in the file itself: beside the words, or right below them.
    const media = (text: string) => made.find((p) => p.text.startsWith(text)).media.length
    expect(media('Word in the morning')).toBe(1)
    expect(media('Word on X')).toBe(1)
    expect(media('Word with changes')).toBe(0)
    expect(media('Word a week later')).toBe(1)
    for (const p of made) await api.ok('posts.remove', { id: p.id })
    // So does one that lies on a Google Sheet.
    up.state.sheets = {
      '1PlanWithAPictureOnItOnIt/export?format=xlsx': Bun.file(
        join(import.meta.dir, 'linked.xlsx'),
      ),
    }
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    await page
      .getByLabel('Your plan')
      .fill('https://docs.google.com/spreadsheets/d/1PlanWithAPictureOnItOnIt/edit')
    await page.getByRole('button', { name: 'Add 6 drafts' }).click()
    await until(async () => (await api.ok('posts.list', { q: 'It lies on' })).length === 1)
    const [lying] = await api.ok('posts.list', { q: 'It lies on' })
    expect(lying.media).toMatchObject([{ kind: 'image', width: 8, alt: 'Rye bread sliced' }])
    await page.close()
    for (const p of await api.ok('posts.list', { status: ['draft'] }))
      await api.ok('posts.remove', { id: p.id })
  })

  test('an Excel file, or a Google Sheet, with several tabs: the one with the plan is read, or the one you pick', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'draft', 'Excel')
    await page.goto(s.base + 'queue?filter=draft')
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    const found = page.getByRole('list', { name: 'Posts found' }).getByRole('listitem')
    const pick = page.locator('input[type=file][accept*=csv]')
    await pick.setInputFiles({
      name: 'old.xlsx',
      mimeType: '',
      buffer: Buffer.from('not one at all'),
    })
    await see(page.locator('.toast').first(), 'Wingpost cannot read old.xlsx.')
    const plan = join(import.meta.dir, 'plan.xlsx')
    await pick.setInputFiles(plan)
    await see(page.getByText('1 post is marked as published or cancelled, and left out.'))
    await see(found.nth(0), /May 3, 2032,\s*8:00 AMExcel in the morning/)
    await see(found.nth(1), /May 3, 2032,\s*5:30 PMExcel in the evening/)
    await shot(page, 'sheet-excel')
    const tab = page.getByLabel('Tab', { exact: true })
    expect(await tab.locator('option').allTextContents()).toEqual(['Read me', 'May', 'June'])
    await tab.selectOption('June')
    await see(found.first(), 'Excel in June')
    await page.getByRole('button', { name: 'Add 1 draft' }).click()
    await gone(page.getByRole('dialog'))
    const [june] = await api.ok('posts.list', { q: 'Excel in June' })
    expect(june.channels).toEqual(['x'])

    const sheet = '1ManyTabsManyTabsManyTabsManyTabs'
    up.state.sheets = { [`${sheet}/export?format=xlsx`]: Bun.file(plan) }
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    await page
      .getByLabel('Your plan')
      .fill(`https://docs.google.com/spreadsheets/d/${sheet}/edit?usp=sharing`)
    await see(found.nth(1), 'Excel in the evening')
    expect(await tab.locator('option:checked').textContent()).toBe('May')
    // Other rows are of no tab.
    await page.getByLabel('Your plan').fill('Something else')
    await gone(tab)
    await page.close()
    await api.ok('posts.remove', { id: june.id })
  })

  test('a calendar made from a template is read as it is laid out', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'draft', 'Templates')
    await page.goto(s.base + 'queue?filter=draft')
    const zone = (await api.ok('state')).timezone
    const added = async (rows: string[][], ...made: [string, string, string | null][]) => {
      await page.getByRole('button', { name: 'Bring in a plan' }).click()
      await page.getByLabel('Your plan').fill(rows.map((r) => r.join('\t')).join('\n'))
      await shot(page, `sheet-${made[0][0]}`)
      await page.getByRole('button', { name: `Add ${made.length} drafts` }).click()
      await gone(page.getByRole('dialog'))
      for (const [q, channel, at] of made) {
        const [post] = await api.ok<any[]>('posts.list', { status: ['draft'], q })
        expect(post.channels).toEqual([channel])
        const [date, time] = at?.split(' ') ?? []
        expect(post.scheduledAt).toEqual(at && fromZoned(date, time, zone))
      }
    }
    // As Hootsuite's: a day above its posts, a network beside several, and how dates are written.
    await added(
      [
        ['SOCIAL NETWORK', 'DATE (DAY/MONTH/YEAR)', 'TIME', 'COPY / HASHTAGS'],
        ['Wednesday', '01/02/2034', '', ''],
        ['FACEBOOK', '', '', ''],
        ['', '', '8:00 AM', 'Hoot one'],
        ['BLUESKY', '', '12:00 PM', 'Hoot two'],
        ['', '', '', 'Hoot three'],
        ['Thursday', '02/02/2034', '', ''],
        ['TWITTER', '', '5:00 PM', 'Hoot four'],
      ],
      ['Hoot one', 'facebook', '2034-02-01 08:00'],
      ['Hoot two', 'bluesky', '2034-02-01 12:00'],
      ['Hoot three', 'bluesky', '2034-02-01 09:00'],
      ['Hoot four', 'x', '2034-02-02 17:00'],
    )
    // As Buffer's: a month with its weeks beside each other.
    const heads = ['Time', 'Platform', 'Text', 'Status']
    await added(
      [
        ['May', '2034'],
        [...heads, ...heads],
        ['Monday', '', '', '1/5/2034', 'Monday', '', '', '22/5/2034'],
        ['9:00', 'Facebook', 'Week one', 'Idea', '', 'Twitter/X', 'Week two', 'Idea'],
        ['', 'Bluesky', '', 'Idea', '', 'Bluesky', '', 'Idea'],
      ],
      ['Week one', 'facebook', '2034-05-01 09:00'],
      ['Week two', 'x', '2034-05-22 09:00'],
    )
    // A column to tick for each network, by hand.
    await added(
      [
        ['Date', 'Text', 'Facebook', 'X', 'Approved'],
        ['2034-05-30', 'Ticked once', 'x', '', 'yes'],
        ['2034-05-31', 'Ticked again', '', '✔️', ''],
      ],
      ['Ticked once', 'facebook', '2034-05-30 09:00'],
      ['Ticked again', 'x', '2034-05-31 09:00'],
    )
    // A column of words for each network.
    await added(
      [
        ['Date', 'Notes', 'FB', 'Twitter/X', 'Bluesky'],
        ['2034-06-01', 'Launch', 'Own words', 'Short ones', ''],
        ['2034-06-02', '', '', '', 'Sky only'],
      ],
      ['Own words', 'facebook', '2034-06-01 09:00'],
      ['Short ones', 'x', '2034-06-01 09:00'],
      ['Sky only', 'bluesky', '2034-06-02 09:00'],
    )
    await added(
      [
        ['Date', 'Substack Notes', 'X'],
        ['2034-06-03', '', 'Not a note'],
        ['2034-06-04', '', 'Nor this'],
      ],
      ['Not a note', 'x', '2034-06-03 09:00'],
      ['Nor this', 'x', '2034-06-04 09:00'],
    )
    // A week with its days beside each other, and the heads again above the next one.
    const week = ['Channel', 'Content', 'URL', 'Time', 'Content', 'URL', 'Time']
    await added(
      [
        ['', 'January'],
        week,
        ['FB', 'Sunday words', '', '', 'Monday words', '', ''],
        ['Week 2', 'Sunday', '', '', 'Monday', '', ''],
        week,
        ['TW', 'A week on', '', '', '', '', ''],
      ],
      ['Sunday words', 'facebook', null],
      ['Monday words', 'facebook', null],
      ['A week on', 'x', null],
    )
    // Times of one day, which the sheet writes once. Ideas at the end have no day.
    await added(
      [
        ['Date', 'Time', 'Text'],
        ['2034-07-01', '8:00', 'Morning bake'],
        ['', '18:00', 'Evening bake'],
        ['2034-07-02', '', ''],
        ['', '', 'Bake some day'],
      ].map((r) => (r[2] && r[2] !== 'Text' ? [...r, 'X'] : [...r, r[2] && 'Channel'])),
      ['Morning bake', 'x', '2034-07-01 08:00'],
      ['Evening bake', 'x', '2034-07-01 18:00'],
      ['Bake some day', 'x', null],
    )
    // Times with the letters of their place, all the year round.
    const ny = (date: string, time: string) => {
      const { date: d, time: t } = zoned(fromZoned(date, time, 'America/New_York'), zone)
      return `${d} ${t}`
    }
    await added(
      [
        ['Publish date', 'Publishing time', 'Social network', 'Post copy'],
        ['2034-08-01', '10:00 AM EST', 'X', 'In New York'],
        ['2034-08-02', '12:00 (GMT)', 'X', 'In Greenwich'],
      ],
      ['In New York', 'x', ny('2034-08-01', '10:00')],
      ['In Greenwich', 'x', ny('2034-08-02', '08:00')],
    )
    await page.close()
    for (const p of await api.ok('posts.list', { status: ['draft'] }))
      await api.ok('posts.remove', { id: p.id })
  })

  test('columns of a spreadsheet that are not used are named', async () => {
    const page = track(await browser.newPage())
    await login(page, 'draft', 'Columns')
    await page.goto(s.base + 'queue?filter=draft')
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    const box = page.getByRole('dialog')
    const row = (...cells: string[]) => cells.join('\t')
    await box
      .getByLabel('Your plan')
      .fill(
        [
          row(
            '#',
            'Day',
            'Date',
            'Caption',
            'Call to action',
            'Kunde',
            'Thread 2',
            'Posted',
            'Owner',
          ),
          row('1', 'Mon', '2034-08-07', 'Rye', 'Come by', 'Ana', 'And oats', 'no', ''),
        ].join('\n'),
      )
    await see(box, 'Not used: Call to action and Kunde.')
    await page.close()
  })

  test('a cell of a spreadsheet that says “N/A”, “none” or “-” is empty', async () => {
    const page = track(await browser.newPage())
    await login(page, 'draft', 'Empty cells')
    await page.goto(s.base + 'queue?filter=draft')
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    const box = page.getByRole('dialog')
    await box
      .getByLabel('Your plan')
      .fill(
        [
          'Date\tCaption\tHashtags\tFirst comment\tThread 2\tLabels',
          '2034-09-04\tRye without extras\tN/A\tfalse\t-\tnone',
          '2034-09-05\tn/a\t\t\t\t',
          '2034-09-06\tRye at [shop name]\trye bread, oats\t\t\t',
        ].join('\n'),
      )
    await see(box, 'still has “[shop name]”')
    await box.getByRole('button', { name: 'Add 2 drafts' }).click()
    await box.waitFor({ state: 'hidden' })
    const api = await signIn(s, 'full', 'API')
    const [tagged] = await api.ok('posts.list', { status: ['draft'], q: 'shop name' })
    expect(tagged.text).toBe('Rye at [shop name]\n\n#ryebread #oats')
    const [post] = await api.ok('posts.list', { status: ['draft'], q: 'without extras' })
    expect(post).toMatchObject({
      text: 'Rye without extras',
      firstComment: null,
      thread: [],
      labels: [],
    })
    await page.close()
  })

  test('a spreadsheet can say where each post goes: a platform, an account or a group', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    await api.ok('groups.save', { name: 'Cà phê', channels: ['x', 'bluesky'] })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'draft', 'Planner two')
    await page.goto(s.base + 'queue?filter=draft')
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    const box = page.locator('.gd')
    // Every row says where it goes: nothing is left to pick.
    await see(box, 'Post to')
    await box.getByLabel('Your plan').fill('Platform\tPost idea\nX\tHello')
    await gone(box.getByText(/^Post (to|the others to)$/))
    await box
      .getByLabel('Your plan')
      .fill(
        [
          'Platform\tPost idea\tDate',
          'Twitter, FB\tRow to two\t2031-03-04',
          `${'cà phê'.normalize('NFD')}\tRow to a group\t2031-03-05`,
          'Our page\tRow to the picked ones\t2031-03-06',
          'TikTok\tRow to a place not here\t2031-03-07',
          '\tRow to the picked ones too\t',
        ].join('\n'),
      )
    await see(box, 'Post the others to')
    const found = page.getByRole('list', { name: 'Posts found' }).getByRole('listitem')
    expect(await found.count()).toBe(5)
    await see(box, 'No channel here for TikTok.')
    await see(found.nth(3), 'No channel')
    await shot(page, 'sheet-where')
    // The others go to Bluesky only.
    for (const c of (await api.ok('state')).channels)
      if (c.enabled && c.id !== 'bluesky')
        await box.getByRole('button', { name: c.name, exact: true }).click()
    await see(found.nth(4).locator('.sheet-to'), 'Bluesky')
    expect(await found.nth(4).locator('.tile').count()).toBe(1)
    await page.getByRole('button', { name: 'Add 5 drafts' }).click()
    await see(page.locator('.toast'), 'Added 5 drafts')
    const made = await api.ok<any[]>('posts.list', { status: ['draft'], q: 'Row to' })
    expect(Object.fromEntries(made.map((p) => [p.text, p.channels.toSorted()]))).toEqual({
      'Row to two': ['facebook', 'x'],
      'Row to a group': ['bluesky', 'x'],
      'Row to the picked ones': ['bluesky'],
      'Row to a place not here': [],
      'Row to the picked ones too': ['bluesky'],
    })
    for (const p of made) await api.ok('posts.remove', { id: p.id })
    const { groups } = await api.ok('state')
    await api.ok('groups.remove', { id: groups.find((g: any) => g.name === 'Cà phê').id })
    await page.close()
  })

  test('the queue shows open posting times for each day of the coming week, even days with no posts', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const before = (await api.ok('state')).channels.find(
      (c: any) => c.id === 'bluesky',
    ).postingTimes
    await api.ok('channels.setPostingTimes', { id: 'bluesky', times: ['15:47'] })
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Laptop')
    // The posts come late: the days still show all at once, not today alone first.
    await page.route('**/api/rpc/posts/list', async (r) => {
      await Bun.sleep(500)
      await r.continue()
    })
    let asked = 0
    page.on('request', (r) => {
      if (r.url().endsWith('/posts/openTimes')) asked++
    })
    await page.getByRole('link', { name: /^Queue/ }).click()
    const days = page.locator('.qg', { has: page.locator('.qopen', { hasText: '3:47 PM' }) })
    await see(days)
    // Today's time may have passed already.
    expect(await days.count()).toBeGreaterThanOrEqual(6)
    expect(asked).toBe(1)
    // A time opens the composer on that day and time.
    // Each names its day, so a screen reader can tell them apart; the days are headings.
    await see(page.getByRole('heading', { name: 'Tomorrow' }))
    await days
      .last()
      .getByRole('button', { name: /^Write a post for .+ at 3:47 PM on Bluesky$/ })
      .click()
    expect(await page.getByRole('dialog').getByLabel('Time').inputValue()).toBe('15:47')
    await page.close()
    // A browser set to a 24-hour clock shows times that way, in the queue and the week.
    const vi = track(
      await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'vi-VN' }),
    )
    await login(vi, 'full', 'Laptop')
    await see(vi.locator('.hours .hl'), '14:00')
    await vi.getByRole('link', { name: /^Queue/ }).click()
    await see(vi.locator('.qopen'), '15:47')
    expect(await vi.locator('.qopen', { hasText: /[AP]M/ }).count()).toBe(0)
    // Dates that can only have the month first are read so, though this browser has the day first.
    await vi.goto(new URL('queue?filter=draft', s.base).href)
    await vi.getByRole('button', { name: 'Bring in a plan' }).click()
    const found = vi.getByRole('list', { name: 'Posts found' }).getByRole('listitem')
    await vi.getByLabel('Your plan').fill('Our tea day\t07/04/2031')
    await see(found, 'Apr 7, 2031')
    await vi.getByLabel('Your plan').fill('Our tea day\t07/04/2031\nThe day after\t07/15/2031')
    await see(found.first(), 'Jul 4, 2031')
    await vi.keyboard.press('Escape')
    // So do the times in what the server wrote, but not in the words of a post.
    const doors = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Doors 7:00 PM',
      action: 'schedule',
      scheduledAt: new Date(Date.UTC(new Date().getUTCFullYear() + 1, 2, 3, 15, 5)),
    })
    await vi.goto(new URL('settings/activity', s.base).href)
    await see(vi.locator('.log-what').first(), /“Doors 7:00 PM”.* [012]\d:05 \(/)
    await api.ok('posts.remove', { id: doors.id })
    await vi.close()
    await api.ok('channels.setPostingTimes', { id: 'bluesky', times: before })
  })

  test('a post dragged on the calendar moves to that hour, or to that day at the same time', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectLinkedIn(api)
    await api.ok('settings.finishSetup')
    const { timezone } = await api.ok('settings.saveGeneral', {})
    await api.ok('settings.saveGeneral', { timezone: 'UTC' })
    // Monday next week at 10:00 UTC: always in the future, and on the "Next week" page.
    const now = new Date()
    const ahead = (8 - now.getUTCDay()) % 7 || 7
    const day = (n: number, hour: number) =>
      new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + ahead + n, hour),
      )
    const p = await api.ok('posts.save', {
      channels: ['linkedin'],
      text: 'Drag me',
      action: 'schedule',
      scheduledAt: day(0, 10),
    })
    const movedTo = (d: Date) =>
      until(
        async () =>
          new Date((await api.ok('posts.get', { id: p.id })).scheduledAt).getTime() === d.getTime(),
      )

    // Another post already sits at Tuesday 2 PM, over that hour.
    const tue = day(1, 14)
    const there = await api.ok('posts.save', {
      channels: ['linkedin'],
      text: 'Already there',
      action: 'schedule',
      scheduledAt: tue,
    })

    // Tall enough for a month of six weeks: a drag that has to scroll the page is lost.
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
    await login(page, 'full', 'Laptop')
    await page.getByRole('button', { name: 'Next week' }).click()
    // Week view: drop it on Tuesday at 2 PM, onto the other post (force: no check of what is on top).
    await page.locator('.ev', { hasText: 'Drag me' }).dragTo(
      page.getByRole('button', {
        name: `New post on Tue ${tue.getUTCDate()} at 2 PM`,
        exact: true,
      }),
      { force: true },
    )
    await see(page.locator('.toast'), 'Moved to')
    await movedTo(tue)

    // Month view (the month of that week): drop it on Thursday, and it keeps 2 PM.
    const thu = day(3, 14)
    await page
      .getByRole('group', { name: 'Calendar view' })
      .getByRole('button', { name: 'Month' })
      .click()
    const mon = thu.toLocaleString('en', { month: 'short', timeZone: 'UTC' })
    await page.locator('.mev', { hasText: 'Drag me' }).dragTo(
      page.locator('.mday', {
        has: page.getByRole('button', {
          name: `New post on ${mon} ${thu.getUTCDate()}`,
          exact: true,
        }),
      }),
    )
    await movedTo(thu)
    // Undo takes it back to the time it had. (The move before may still be said, with its own.)
    await page
      .locator('.toast', { hasText: `${mon} ${thu.getUTCDate()}` })
      .getByRole('button', { name: 'Undo' })
      .click()
    await see(page.locator('.toast', { hasText: 'Back to' }))
    await movedTo(tue)
    // Let go on its own day: nothing moves, and Activity says nothing.
    await page.mouse.move(0, 0)
    await gone(page.locator('.toast'))
    const moves = async () => (await api.ok<any[]>('audit.list', { action: 'post.move' })).length
    const before = await moves()
    const card = page.locator('.mev', { hasText: 'Drag me' })
    await card.dragTo(page.locator('.mday', { has: card }), { targetPosition: { x: 10, y: 60 } })
    await page.waitForTimeout(500)
    expect(await page.locator('.toast').count()).toBe(0)
    expect(await moves()).toBe(before)
    // Nor when asked for the time it has already.
    await api.ok('posts.move', { id: p.id, at: tue })
    expect(await moves()).toBe(before)

    await page
      .getByRole('group', { name: 'Calendar view' })
      .getByRole('button', { name: 'Week' })
      .click()
    await api.ok('posts.remove', { id: p.id })
    await api.ok('posts.remove', { id: there.id })
    await api.ok('channels.remove', { id: 'linkedin' })
    await api.ok('settings.saveGeneral', { timezone })
    await page.close()
  })

  test('a busy day in the month view opens its week with every post in view, on a computer and on a phone', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const { timezone } = await api.ok('settings.saveGeneral', {})
    await api.ok('settings.saveGeneral', { timezone: 'UTC' })
    // Away from the hour now, where posts from other tests sit too.
    const now = new Date()
    const base = now.getUTCHours() < 12 ? 15 : 8
    const at = (h: number) =>
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), base + h))
    const ids = []
    const photo = await uploadPng(api)
    for (const [h, text] of [
      [0, 'Busy A'],
      [1, 'Busy B'],
      [2, 'Busy C'],
      [3, 'Busy D'],
      [3, 'Also with D'],
    ] as const)
      ids.push(
        (
          await api.ok('posts.save', {
            channels: ['bluesky'],
            text,
            media: ['Busy A', 'Busy D'].includes(text) ? [{ id: photo.id }] : [],
            action: 'draft',
            scheduledAt: at(h),
          })
        ).id,
      )
    const month = async (page: Page) => {
      await page
        .getByRole('group', { name: 'Calendar view' })
        .getByRole('button', { name: 'Month' })
        .click()
    }
    // On a computer a day shows three posts and "+N more", which opens the week with all of them.
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Laptop')
    await month(page)
    // The grid shows the start of next month too; its posts count for next month only.
    const sum = page.locator('.cal-range + span')
    await see(sum.filter({ hasText: /\w/ }))
    const before = await sum.textContent()
    const next = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Next month',
      action: 'draft',
      scheduledAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 12)),
    })
    ids.push(next.id)
    await page.reload()
    await month(page)
    await see(sum.filter({ hasText: /\w/ }))
    expect(await sum.textContent()).toBe(before)
    await page.getByRole('button', { name: 'Next month', exact: true }).click()
    await see(sum.filter({ hasText: /draft/ }))
    await page.getByRole('button', { name: 'Previous month', exact: true }).click()
    await page
      .locator('.mday-today')
      .getByRole('button', { name: /^\d+ more on [A-Z][a-z]{2} \d+$/ })
      .click()
    await see(page.locator('.ev', { hasText: 'Busy D' }))
    // A day wide enough shows the photo beside the words.
    await see(page.locator('.ev', { hasText: 'Busy A' }).locator('img.thumb'))
    await shot(page, 'week-photos')
    // Two posts at the same time sit side by side, so neither hides the other.
    const [a, b] = await Promise.all(
      ['Busy D', 'Also with D'].map(
        async (t) => (await page.locator('.ev', { hasText: t }).boundingBox())!,
      ),
    )
    expect(a.x + a.width <= b.x || b.x + b.width <= a.x).toBe(true)
    await page.close()
    // On a phone the day shows dots: tapping it opens the week.
    const ctx = await browser.newContext({ ...devices['iPhone 13'] })
    const phone = track(await ctx.newPage())
    await login(phone, 'full', 'iPhone')
    await month(phone)
    await phone
      .locator('.mday-today')
      .getByRole('button', { name: /posts\. Show its week$/ })
      .click()
    await see(phone.locator('.ag-row', { hasText: 'Busy D' }).locator('img.thumb'))
    await shot(phone, 'phone-week')
    await ctx.close()
    for (const id of ids) await api.ok('posts.remove', { id })
    await api.ok('settings.saveGeneral', { timezone })
  })

  test('Back from a day opened in the month goes to that month, also by way of the Queue', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const now = new Date()
    const ids: string[] = []
    for (let i = 0; i < 4; i++) {
      const scheduledAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 15, 9 + i))
      const post = { channels: ['bluesky'], text: `Mid-month ${i}`, action: 'draft', scheduledAt }
      ids.push((await api.ok('posts.save', post)).id)
    }
    for (const device of [{}, devices['iPhone 13']]) {
      const ctx = await browser.newContext(device)
      const page = track(await ctx.newPage())
      await login(page, 'full', 'Back to the month')
      await page.getByRole('button', { name: 'Month', exact: true }).click()
      await page.getByRole('button', { name: 'Next month', exact: true }).click()
      const range = page.locator('.cal-range')
      const month = (await range.textContent())!
      await page.getByRole('button', { name: / more on | 15: 4 posts/ }).click()
      await gone(range.filter({ hasText: month }))
      const week = (await range.textContent())!
      await page.getByRole('link', { name: /^Queue/ }).click()
      await see(page.getByRole('heading', { name: 'Queue', level: 1 }))
      await page.goBack()
      await see(range.filter({ hasText: week }))
      await page.goBack()
      await see(range.filter({ hasText: month }))
      await page.goForward()
      await see(range.filter({ hasText: week }))
      await ctx.close()
    }
    for (const id of ids) await api.ok('posts.remove', { id })
  })

  test('a post early in the morning or late at night shows at its own hour in the week', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const { timezone } = await api.ok('settings.saveGeneral', {})
    await api.ok('settings.saveGeneral', { timezone: 'UTC' })
    // A day no other test posts on (52 weeks ahead): their posts near now would crowd the hour
    // when the test runs between 5 and 7 AM UTC, folding these into "+N more".
    const day = new Date(Date.now() + 364 * 86400_000)
    const at = (h: number, m: number) =>
      new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h, m))
    const ids = []
    for (const [h, m, text] of [
      [6, 30, 'Early bird'],
      [22, 30, 'Night owl'],
    ] as const)
      ids.push(
        (
          await api.ok('posts.save', {
            channels: ['bluesky'],
            text,
            action: 'draft',
            scheduledAt: at(h, m),
          })
        ).id,
      )
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Laptop')
    await page.goto(`${s.base}?d=${day.toISOString().slice(0, 10)}`)
    for (const [text, hour] of [
      ['Early bird', '6 AM'],
      ['Night owl', '10 PM'],
    ]) {
      const card = page.locator('.ev', { hasText: text })
      await card.scrollIntoViewIfNeeded()
      const slot = (await page
        .getByRole('button', { name: new RegExp(` ${day.getUTCDate()} at ${hour}$`) })
        .boundingBox())!
      const box = (await card.boundingBox())!
      expect(box.y).toBeGreaterThan(slot.y)
      expect(box.y).toBeLessThan(slot.y + slot.height)
    }
    await page.close()
    for (const id of ids) await api.ok('posts.remove', { id })
    await api.ok('settings.saveGeneral', { timezone })
  })

  test('a long list in the queue shows 100 posts, and more on request', async () => {
    const api = await signIn(s, 'full', 'API')
    await api.ok('settings.finishSetup')
    const before = (await api.ok('state')).counts.draft
    const ids: string[] = []
    for (let i = 0; i < 105 - before; i++)
      ids.push(
        (await api.ok('posts.save', { channels: [], text: `Idea ${i}`, action: 'draft' })).id,
      )
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Long list')
    await page.goto(s.base + 'queue?filter=draft')
    await see(page.locator('.qmore:not(.qretry)'), '100 of 105')
    expect(await page.locator('.qrow').count()).toBe(100)
    await page.getByRole('button', { name: 'Show more' }).click()
    await gone(page.locator('.qmore:not(.qretry)'))
    expect(await page.locator('.qrow').count()).toBe(105)
    await page.close()
    for (const id of ids) await api.ok('posts.remove', { id })
  })

  test('a post is found by its words in the queue, with or without accents, and each tab says how many it has', async () => {
    const api = await signIn(s, 'full', 'API')
    await api.ok('settings.finishSetup')
    const draft = async (text: string, more = {}) =>
      (await api.ok('posts.save', { channels: [], text, action: 'draft', ...more })).id
    const photo = await uploadPng(api, 'Biển Mỹ Khê.png', 'A fishing boat at dawn')
    const ids = [
      await draft('Cà phê sáng ở Đà Lạt'),
      await draft('Opening hours', { thread: ['Fresh CÀ PHÊ all day'] }),
      await draft('Tea only, 50% off'),
      await draft('Kawa w Łodzi, smørrebrød i Straße'),
      await draft('𝗡𝗲𝘄 𝑜𝑝𝑒𝑛𝑖𝑛𝑔 ℎ𝑜𝑢𝑟𝑠'),
      // Named by its photo, so it is found by that too, and by what the photo shows.
      await draft('', { media: [{ id: photo.id }] }),
    ]
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'read', 'Finder')
    await page.goto(s.base + 'queue?filter=draft')
    const rows = page.locator('.qrow')
    const box = page.getByRole('searchbox', { name: 'Find posts' })
    const tab = page.getByRole('button', { name: /^Drafts/ })
    await box.fill('phe ca')
    await until(async () => (await rows.count()) === 2)
    await see(tab, 'Drafts 2')
    await box.fill('da lat')
    await until(async () => (await rows.count()) === 1)
    await see(rows, 'Cà phê sáng ở Đà Lạt')
    await box.fill('50%')
    await see(rows, 'Tea only')
    expect(await rows.count()).toBe(1)
    await box.fill('lodz smorre strasse')
    await see(rows, 'Kawa w Łodzi')
    // Letters drawn bold or italic are found by plain ones.
    await box.fill('new hours')
    await see(rows, '𝗡𝗲𝘄')
    expect(await rows.count()).toBe(1)
    for (const words of ['my khe', 'boat dawn']) {
      await box.fill(words)
      await see(rows, 'Biển Mỹ Khê.png')
      expect(await rows.count()).toBe(1)
      await see(tab, 'Drafts 1')
    }
    await box.fill('coffee')
    await see(page.locator('.empty'), 'No draft post has these words.')
    await box.fill('')
    await until(async () => (await rows.count()) >= 3)
    await page.close()
    for (const id of ids) await api.ok('posts.remove', { id })
  })

  test('drafts are listed by their planned time, then those without one, and a day in another year shows its year', async () => {
    const api = await signIn(s, 'full', 'API')
    await api.ok('settings.finishSetup')
    const year = new Date().getFullYear() + 2
    const draft = async (text: string, at?: string) =>
      (
        await api.ok('posts.save', {
          channels: [],
          text,
          action: 'draft',
          scheduledAt: at ? new Date(`${year}-${at}Z`) : null,
        })
      ).id
    const ids = [
      await draft('Further off', '03-12T12:00:00'),
      await draft('Not planned, written first, off'),
      await draft('Far off', '03-10T12:00:00'),
      await draft('Far off, early', '03-10T08:00:00'),
      await draft('Not planned, off'),
    ]
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Far ahead')
    await page.goto(s.base + 'queue?filter=draft')
    const day = page.locator('.qg', { hasText: 'Far off' }).locator('.qg-label')
    await see(day, `Mar 10, ${year}`)
    const texts = await page.locator('.qrow .qr-text').allInnerTexts()
    expect(texts.filter((t) => t.includes(' off'))).toEqual([
      'Far off, early',
      'Far off',
      'Further off',
      'Not planned, off',
      'Not planned, written first, off',
    ])
    await page.close()
    for (const id of ids) await api.ok('posts.remove', { id })
  })

  test('with a keyboard and a screen reader: posts say their status, focus stays in place, and results are said', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const { timezone } = await api.ok('settings.saveGeneral', {})
    await api.ok('settings.saveGeneral', { timezone: 'UTC' })
    const now = new Date()
    const ahead = (8 - now.getUTCDay()) % 7 || 7
    // Sunday next week: the last day, behind every hour of the week before it.
    const sunday = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + ahead + 6, 18),
    )
    const p = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Say my status',
      action: 'schedule',
      scheduledAt: sunday,
    })
    await uploadPng(api, 'keyboard.png')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 860 } }))
    await login(page, 'full', 'Keyboard')
    const lost = () => page.evaluate(() => document.activeElement === document.body)
    await page.getByRole('button', { name: 'Next week' }).click()
    // A card says what the colour shows, and its day.
    await see(
      page.getByRole('button', {
        name: new RegExp(`Say my status Scheduled, Sun ${sunday.getUTCDate()}$`),
      }),
    )
    // Tab reaches it without stopping at every empty hour of the week.
    await page.getByRole('button', { name: 'Today', exact: true }).focus()
    let tabs = 0
    while (tabs < 40) {
      await page.keyboard.press('Tab')
      tabs++
      if (await page.evaluate(() => document.activeElement?.textContent?.includes('Say my status')))
        break
    }
    expect(tabs).toBeLessThan(40)

    // The composer: a file picked from the library leaves focus on its alt text; a file removed,
    // on the text.
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Library' }).click()
    const lib = dialog.getByRole('group', { name: 'Media library' })
    await lib.locator('.lib-item', { hasText: 'keyboard.png' }).first().press('Enter')
    await see(dialog.getByLabel('Alt text for keyboard.png'))
    await until(async () => !(await lost()))
    expect(await page.evaluate(() => document.activeElement?.id)).toStartWith('alt-')
    await dialog.getByRole('button', { name: 'Remove keyboard.png' }).press('Enter')
    await gone(dialog.getByLabel('Alt text for keyboard.png'))
    await until(async () => (await page.evaluate(() => document.activeElement?.id)) === 'cm-text')
    await page.keyboard.press('Escape')
    await gone(dialog)

    // Testing a channel keeps focus on the button, and says how it went.
    await page.goto(s.base + 'settings/channels?ch=bluesky')
    await page.locator('summary', { hasText: 'Setup' }).press('Enter')
    const testIt = page.getByRole('button', { name: 'Test connection' })
    await testIt.press('Enter')
    await see(page.getByRole('status').filter({ hasText: 'Connected as' }))
    expect(await lost()).toBe(false)
    // Each step of a guide is read out: focus moves to its title, also going Back.
    await page.getByRole('button', { name: 'Step-by-step guide' }).click()
    const guide = page.getByRole('dialog')
    await guide.getByRole('button', { name: 'Next' }).press('Enter')
    await until(async () => page.evaluate(() => document.activeElement?.classList.contains('gd-t')))
    await guide.getByRole('button', { name: 'Back' }).press('Enter')
    await until(async () => page.evaluate(() => document.activeElement?.classList.contains('gd-t')))
    await page.keyboard.press('Escape')
    await api.ok('posts.remove', { id: p.id })
    await api.ok('settings.saveGeneral', { timezone })
    await page.close()
  })

  test('no errors in the browser console', () => {
    expect(errors).toEqual([])
  })
})

describe('the calendar and queue over time', () => {
  let s2: Server
  let up2: ReturnType<typeof startUpstream>
  beforeAll(async () => {
    up2 = startUpstream()
    s2 = await startServer({ upstream: up2.url })
  })
  afterAll(async () => {
    await s2.stop()
    void up2.stop()
  })
  /** A signed-in page in a new browser, its clock faked from `time` on (null: the real clock). */
  async function open(time?: Date | null, timezoneId = 'UTC') {
    const page = await (
      await browser.newContext({ viewport: { width: 1440, height: 900 }, timezoneId })
    ).newPage()
    if (time !== null) await page.clock.install(time ? { time } : {})
    await page.goto(s2.base)
    await page.getByRole('button', { name: SCOPE_LABEL.full, exact: true }).click()
    await page.locator('#code-in').fill(await s2.code('full', 'Laptop'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await gone(page.locator('#code-in'))
    return page
  }
  async function setUp(timezone: string) {
    const api = await signIn(s2, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    await api.ok('settings.saveGeneral', { timezone })
    return api
  }

  test('a calendar left open past midnight moves on to the new day, and Today shows this week', async () => {
    await setUp('UTC')
    const page = await open(new Date('2026-12-06T23:57:00Z'))
    await see(page.locator('.cal-range'), 'Nov 30 – Dec 6, 2026')
    await page.clock.fastForward('05:00')
    await see(page.locator('.cal-range'), 'Dec 7 – 13, 2026')
    // A week picked stays, and Today comes back to this one.
    await page.getByRole('button', { name: 'Previous week' }).click()
    await see(page.locator('.cal-range'), 'Nov 30 – Dec 6, 2026')
    await page.clock.fastForward('05:00')
    await see(page.locator('.cal-range'), 'Nov 30 – Dec 6, 2026')
    await page.getByRole('button', { name: 'Today', exact: true }).click()
    await see(page.locator('.cal-range'), 'Dec 7 – 13, 2026')
    await page.context().close()
  })

  test('late in the evening the now line still moves with the clock, and Week in the queue opens the week', async () => {
    await setUp('UTC')
    const page = await open(new Date('2026-12-02T21:45:00Z'))
    const today = page.locator('.dcol-today')
    await see(today.locator('.now'))
    const nine = (await today.getByRole('button', { name: / at 9 PM$/ }).boundingBox())!
    const line = (await today.locator('.now').boundingBox())!
    // 9:45 PM is three quarters down the 9 PM row.
    expect(line.y).toBeGreaterThan(nine.y + nine.height / 2)
    // The Calendar opens in the view it had last, but Week in the queue asks for the week.
    const views = page.getByRole('group', { name: 'Calendar view' })
    await views.getByRole('button', { name: 'Month' }).click()
    await see(page.locator('.calm'))
    await views.getByRole('button', { name: 'List' }).click()
    await see(page.locator('.queue'))
    await page.getByRole('group', { name: 'View' }).getByRole('button', { name: 'Week' }).click()
    await see(page.locator('.calw'))
    await page.context().close()
  })

  test('a post just made is in view on the Calendar, however late in the week it goes out', async () => {
    const api = await setUp('UTC')
    const page = await open(null)
    const now = new Date()
    const friday = new Date(+now + (((8 - now.getUTCDay()) % 7 || 7) + 4) * 86_400_000) // next week
    for (const [text, width, height] of [
      ['Late on a laptop', 1280, 600],
      ['Late on a phone', 390, 500],
    ] as const) {
      await page.setViewportSize({ width, height })
      await page.goto(s2.base)
      await page.getByRole('button', { name: 'Next week' }).click()
      await page.getByRole('button', { name: 'New post', exact: true }).click()
      const dialog = page.getByRole('dialog')
      await dialog.locator('.ed-text').fill(text)
      await dialog.getByLabel('Date').fill(friday.toISOString().slice(0, 10))
      await dialog.getByLabel('Time', { exact: true }).fill('22:30')
      await dialog.getByRole('button', { name: 'Schedule for' }).click()
      const post = page.locator('[data-post]:visible', { hasText: text })
      await see(post)
      const whole = () =>
        post.evaluate((e) => {
          const { top, bottom } = e.getBoundingClientRect()
          return top > 60 && bottom < innerHeight - 50
        })
      await until(whole)
      await shot(page, `new-post-in-view-${width}`)
      await api.ok('posts.remove', { id: await post.getAttribute('data-post') })
    }
    await page.context().close()
  })

  test('a post moved by someone else while you drag it ends the drag, and other posts still open', async () => {
    const api = await setUp('UTC')
    const now = new Date()
    const ahead = (8 - now.getUTCDay()) % 7 || 7 // next Monday
    const day = (n: number, hour: number) =>
      new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + ahead + n, hour),
      )
    const p = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Drag me',
      action: 'schedule',
      scheduledAt: day(1, 10),
    })
    await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Other post',
      action: 'schedule',
      scheduledAt: day(3, 11),
    })
    const page = await open()
    await page.getByRole('button', { name: 'Next week' }).click()
    const card = page.locator('.ev', { hasText: 'Drag me' })
    const b = (await card.boundingBox())!
    await page.mouse.move(b.x + 10, b.y + 10)
    await page.mouse.down()
    await page.mouse.move(b.x + 30, b.y + 30, { steps: 5 })
    // An agent moves it two weeks on; the calendar hears of it on its next refresh.
    await api.ok('posts.move', { id: p.id, at: day(15, 10) })
    await page.clock.fastForward('00:31')
    await card.waitFor({ state: 'detached' })
    await page.mouse.move(5, 5, { steps: 10 })
    await page.mouse.up()
    await page.locator('.ev', { hasText: 'Other post' }).click()
    expect(await page.locator('#cm-text').inputValue()).toBe('Other post')
    await page.context().close()
  })

  test('an open time in the queue taken meanwhile is offered no more', async () => {
    const api = await setUp('UTC')
    for (const id of ['bluesky', 'x', 'facebook'])
      await api.ok('channels.setPostingTimes', { id, times: ['15:47'] })
    const page = await open()
    await page.getByRole('link', { name: /^Queue/ }).click()
    await see(page.locator('.qg', { hasText: 'Tomorrow' }).locator('.qopen'))
    const d = new Date()
    await api.ok('posts.save', {
      channels: ['bluesky', 'x', 'facebook'],
      text: 'Agent took it',
      action: 'schedule',
      scheduledAt: new Date(
        Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 15, 47),
      ),
    })
    await page.clock.fastForward('00:31')
    // Its day by the post: at midnight UTC, the page's tomorrow is another day by now.
    const day = page.locator('.qg', { hasText: 'Agent took it' })
    await see(day)
    await gone(day.locator('.qopen'))
    for (const id of ['bluesky', 'x', 'facebook'])
      await api.ok('channels.setPostingTimes', { id, times: [] })
    await page.context().close()
  })

  test('on a laptop, the last days of a month are in sight in the month view', async () => {
    await setUp('UTC')
    const page = await open(new Date('2027-04-30T10:00:00Z'))
    await page.setViewportSize({ width: 1280, height: 720 })
    await page.getByRole('button', { name: 'Month', exact: true }).click()
    const today = page.locator('.mday-today')
    await see(today, '30')
    const { y, height } = (await today.boundingBox())!
    expect(y + height).toBeLessThan(720)
    await page.context().close()
  })

  test('today can be read in the month after it too', async () => {
    await setUp('UTC')
    const page = await open(new Date('2027-04-30T10:00:00Z'))
    await page.getByRole('button', { name: 'Month', exact: true }).click()
    const today = page.locator('.mday-today .mday-num')
    const colour = () => today.evaluate((e) => getComputedStyle(e).color)
    await see(today, '30')
    const own = await colour()
    await page.getByRole('button', { name: 'Next month' }).click()
    await see(page.getByText('May 2027', { exact: true }))
    expect(await colour()).toBe(own)
    await page.context().close()
  })

  test('a day with nothing planned takes one line in the Queue on a phone', async () => {
    await setUp('UTC')
    const page = await open()
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('link', { name: /^Queue/ }).click()
    // Of the week ahead, at most a few days have a post of the tests before.
    const empty = page.locator('.qg', { hasNot: page.locator('.qrow') })
    await see(empty.filter({ hasText: 'Open times' }).nth(2))
    for (const day of await empty.all()) expect((await day.boundingBox())!.height).toBeLessThan(40)
    await shot(page, 'next-week')
    await page.context().close()
  })

  test('an open time that a post takes on one channel shows the channels it is still free on', async () => {
    const api = await setUp('UTC')
    const ids = ['bluesky', 'x', 'facebook']
    for (const id of ids) await api.ok('channels.setPostingTimes', { id, times: ['15:47'] })
    const at = new Date(Date.now() + 3 * 86400_000)
    at.setUTCHours(15, 47, 0, 0)
    const post = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Only on Bluesky',
      action: 'schedule',
      scheduledAt: at,
    })
    const page = await open()
    await page.getByRole('link', { name: /^Queue/ }).click()
    const free = page.getByRole('button', {
      name: /at 3:47 PM on (X and Facebook|Facebook and X)$/,
    })
    await until(async () => (await free.locator('.tile').count()) === 2)
    // Free on every channel, a time shows none.
    expect(await page.locator('.qopen-chip .tile').count()).toBe(2)
    await shot(page, 'open-times')
    await free.click()
    await until(async () => (await page.locator('.chp-on').count()) === 2)
    await api.ok('posts.remove', { id: post.id })
    for (const id of ids) await api.ok('channels.setPostingTimes', { id, times: [] })
    await page.context().close()
  })

  test('editing the words of a post at the second 1:30 AM, the night clocks go back, keeps its time', async () => {
    const api = await setUp('America/New_York')
    // 1:30 AM EST, after 1:30 AM EDT: half an hour after the clocks go back.
    const at = new Date(+nextClockChange('America/New_York', false) + 30 * 60_000)
    const p = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Second half hour',
      action: 'schedule',
      scheduledAt: at,
    })
    const page = await open()
    await page.goto(s2.base + `?post=${p.id}`)
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('Second half hour, typo fixed')
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await gone(dialog)
    expect(new Date((await api.ok('posts.get', { id: p.id })).scheduledAt)).toEqual(at)
    await api.ok('posts.remove', { id: p.id })
    await page.context().close()
  })

  test('a time zone changed in Settings while a post is open does not move the post', async () => {
    const api = await setUp('Asia/Ho_Chi_Minh')
    const at = new Date(`${new Date().getUTCFullYear() + 1}-01-05T02:00:00Z`) // 9:00 AM in Saigon
    const p = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Typo heer',
      action: 'schedule',
      scheduledAt: at,
    })
    const page = await open()
    await page.goto(s2.base + `?post=${p.id}`)
    const dialog = page.getByRole('dialog')
    await see(dialog.getByLabel('Post text'))
    // Changed in another tab; this one learns of it at its next look at the server.
    await api.ok('settings.saveGeneral', { timezone: 'UTC' })
    await page.clock.fastForward('00:31')
    await dialog.getByLabel('Post text').fill('Typo here')
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await gone(dialog)
    expect(new Date((await api.ok('posts.get', { id: p.id })).scheduledAt)).toEqual(at)
    await api.ok('posts.remove', { id: p.id })
    await page.context().close()
  })

  test('away from home, the composer also says what the time is there', async () => {
    await setUp('Asia/Ho_Chi_Minh')
    for (const [timezoneId, says] of [
      ['Europe/Paris', 'Asia/Ho Chi Minh (3:00 AM here)'],
      ['America/New_York', 'Asia/Ho Chi Minh (Mon 9:00 PM here)'],
      ['Asia/Bangkok', 'Asia/Ho Chi Minh'], // the same clock
    ]) {
      const page = await open(null, timezoneId)
      await page.getByRole('button', { name: 'New post' }).first().click()
      const dialog = page.getByRole('dialog')
      await dialog.getByLabel('Date').fill('2027-01-05') // a Tuesday
      await dialog.getByLabel('Time', { exact: true }).fill('09:00')
      await until(
        async () => (await dialog.locator('.cm-label .small').last().innerText()).trim() === says,
      )
      await page.context().close()
    }
  })

  test('a week with early posts does not jump down while it loads', async () => {
    const api = await setUp('UTC')
    const at = new Date(Date.now() + 3 * 86400_000)
    at.setUTCHours(5, 0, 0, 0)
    const p = await api.ok('posts.save', {
      channels: ['x'],
      text: 'Early bird',
      action: 'schedule',
      scheduledAt: at,
    })
    const page = await open(null)
    const hours = page.locator('.hours .hl')
    const week = s2.base + `?d=${at.toISOString().slice(0, 10)}`
    await page.goto(week)
    await see(page.locator('.ev', { hasText: 'Early bird' }))
    // Opened again, its posts come late: its hours are there from the start.
    const held = Promise.withResolvers<void>()
    await page.route('**/api/rpc/posts/calendar', async (r) => (await held.promise, r.continue()))
    await page.goto(week)
    // 5 AM to 10 PM.
    await until(async () => (await hours.count()) === 17)
    held.resolve()
    await see(page.locator('.ev', { hasText: 'Early bird' }))
    expect(await hours.count()).toBe(17)
    // Another week without early posts shows its own hours: from 8 AM.
    await page.getByRole('button', { name: 'Next week' }).click()
    await until(async () => (await hours.count()) === 14)
    await api.ok('posts.remove', { id: p.id })
    await page.context().close()
  })

  test('a date in a spreadsheet is understood as people write it, also without a year', async () => {
    await setUp('UTC')
    const page = await open(new Date('2026-12-30T15:20:00Z'))
    await page.goto(s2.base + 'queue?filter=draft')
    await page.getByRole('button', { name: 'Bring in a plan' }).click()
    const found = page.getByRole('list', { name: 'Posts found' }).getByRole('listitem')
    const read = async (cells: string[]) => {
      await page.getByLabel('Your plan').fill(cells.map((c) => `A post\t${c}`).join('\n'))
      await until(async () => (await found.count()) === cells.length)
      return (await found.allInnerTexts()).map((x) => x.replace(/\s*A post$/, ''))
    }
    expect(
      await read(['Dec 29', 'Jan 5', '5-Jan', '1/5 10:00', '5-Jan-28', '1/5/28', 'Nov 3rd, 2 PM']),
    ).toEqual([
      'yesterday, 9:00 AM\nIn the past',
      'Tue, Jan 5, 2027, 9:00 AM',
      'Tue, Jan 5, 2027, 9:00 AM',
      'Tue, Jan 5, 2027, 10:00 AM',
      'Wed, Jan 5, 2028, 9:00 AM',
      'Wed, Jan 5, 2028, 9:00 AM',
      'Wed, Nov 3, 2027, 2:00 PM',
    ])
    expect(await read(['Mark 5', 'Part 2', '31 February'])).toEqual([
      'No time',
      'No time',
      'No time: “31 February”?',
    ])
    // Numbered posts, one a line: no dates.
    await page.getByLabel('Your plan').fill('Tips for writers, 1/2\nMore tips, 2/2')
    await until(async () => (await found.count()) === 2)
    await see(found.nth(0), 'Tips for writers, 1/2')
    await page.context().close()
  })

  test('a week over New Year names both years, and a new post on today after the default time starts at the next hour', async () => {
    await setUp('UTC')
    const page = await open(new Date('2026-12-30T15:20:00Z'))
    await see(page.locator('.cal-range'), 'Dec 28, 2026 – Jan 3, 2027')
    await page.getByRole('button', { name: 'Month', exact: true }).click()
    await page.getByRole('button', { name: 'New post on Dec 30', exact: true }).click()
    const dialog = page.getByRole('dialog')
    expect(await dialog.getByLabel('Date').inputValue()).toBe('2026-12-30')
    expect(await dialog.getByLabel('Time').inputValue()).toBe('16:00')
    await page.context().close()
  })

  test('a scheduled post with its date cleared asks for a date instead of keeping the old one', async () => {
    const api = await setUp('UTC')
    const at = new Date(Date.now() + 3 * 86400_000)
    at.setUTCHours(10, 0, 0, 0)
    const p = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Clear my date',
      action: 'schedule',
      scheduledAt: at,
    })
    const page = await open()
    await page.goto(s2.base + `?post=${p.id}`)
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Date', { exact: true }).click()
    await page.keyboard.press('Backspace')
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await see(dialog.getByText('Pick a date and time.'))
    await api.ok('posts.remove', { id: p.id })
    await page.context().close()
  })
  test('the queue counts and badge follow a post as it goes out, and another tab never shows this one’s posts', async () => {
    const api = await setUp('UTC')
    const soon = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Going out soon',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 8_000),
    })
    const page = await open(null)
    await page.goto(s2.base + 'queue')
    const tabs = page.getByRole('group', { name: 'Filter posts' })
    const tab = async (name: string) =>
      (await tabs.getByRole('button', { name: new RegExp(`^${name}`) }).innerText()).replace(
        /\s+/g,
        ' ',
      )
    await see(page.locator('.qrow'), 'Going out soon')
    const scheduled = Number((await tab('Scheduled')).split(' ')[1])
    // It goes out: the count and the badge drop with the list, not half a minute later.
    await waitForPost(api, soon.id, 'published')
    await page
      .locator('.qrow', { hasText: 'Going out soon' })
      .waitFor({ state: 'hidden', timeout: 8_000 })
    await until(async () => (await tab('Scheduled')) === `Scheduled ${scheduled - 1}`, 6_000)
    await api.ok('posts.remove', { id: soon.id })
    // On a slow line, the Failed tab starts empty while it loads, not with the scheduled posts.
    const later = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Next week',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 7 * 86400_000),
    })
    await page.reload()
    await see(page.locator('.qrow'), 'Next week')
    await page.route('**/api/rpc/posts/list', async (r) => {
      await new Promise((ok) => setTimeout(ok, 2000))
      await r.continue()
    })
    await tabs.getByRole('button', { name: /^Failed/ }).click()
    await page.waitForTimeout(500)
    expect(await page.locator('.qrow').count()).toBe(0)
    await api.ok('posts.remove', { id: later.id })
    await page.context().close()
  })
})

describe('the Calendar and Queue screens', () => {
  const up2 = startUpstream()
  let s2: Server
  let browser2: Browser
  const T = 10_000
  const shows = (l: Locator, text?: string | RegExp) =>
    (text ? l.filter({ hasText: text }) : l).first().waitFor({ timeout: T })
  beforeAll(async () => {
    s2 = await startServer({ upstream: up2.url })
    browser2 = await launch()
    const api = await signIn(s2, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    await api.ok('settings.saveGeneral', { timezone: 'UTC' })
  })
  afterAll(async () => {
    await browser2?.close()
    await s2.stop()
    void up2.stop()
  })
  /** A signed-in page, the browser in UTC, its clock faked from `time` when given. */
  async function open(opts: { time?: Date; scope?: Scope } = {}) {
    const ctx = await browser2.newContext({
      viewport: { width: 1440, height: 900 },
      timezoneId: 'UTC',
    })
    const page = await ctx.newPage()
    if (opts.time) await page.clock.install({ time: opts.time })
    await page.goto(s2.base)
    const scope = opts.scope ?? 'full'
    await page.getByRole('button', { name: SCOPE_LABEL[scope], exact: true }).click()
    await page.locator('#code-in').fill(await s2.code(scope, 'Laptop'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await page.locator('#code-in').waitFor({ state: 'hidden', timeout: T })
    return page
  }
  const failOnX = async (text: string) => {
    const api = await signIn(s2, 'full', 'API')
    up2.fail['api.x.com/2/tweets'] = {
      status: 403,
      body: { detail: 'Duplicate content.' },
      times: 1,
    }
    const p = await api.ok('posts.save', { channels: ['x'], text, action: 'now' })
    await waitForPost(api, p.id, 'failed')
    return { api, id: p.id }
  }

  test('the Failed tab showing other channels says a post failed on another one, and shows all', async () => {
    const { api, id } = await failOnX('Failed on X')
    const page = await open()
    await page.goto(s2.base + 'queue')
    await page.getByLabel('Show posts for').selectOption({ label: 'Bluesky' })
    await page
      .getByRole('group', { name: 'Filter posts' })
      .getByRole('button', { name: /^Failed/ })
      .click()
    await shows(page.locator('.empty'), '1 post failed on other channels.')
    await page.getByRole('button', { name: 'Show all channels' }).click()
    await shows(page.locator('.qrow', { hasText: 'Failed on X' }))
    await api.ok('posts.remove', { id })
    await page.context().close()
  })

  test('on a slow line a bar says that what you pressed is on its way: a post opening, a setting being saved', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    await c.ok('posts.save', { channels: ['x'], text: 'Opens slowly', action: 'draft' })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Slow line')
    const bar = page.getByRole('progressbar', { name: 'Working' })
    const held = async (path: string, press: () => Promise<void>, then: Locator) => {
      const answer = Promise.withResolvers<void>()
      await page.route(`**/api/rpc/${path}`, (r) => answer.promise.then(() => r.continue()), {
        times: 1,
      })
      await press()
      await see(bar)
      answer.resolve()
      await see(then)
      await gone(bar)
    }
    await page.goto(s.base + 'queue?filter=draft')
    const row = page.locator('.qrow', { hasText: 'Opens slowly' })
    await held('posts/get', () => row.click(), page.getByRole('dialog').getByLabel('Post text'))
    await page.goto(s.base + 'settings/general')
    const save = page.getByRole('button', { name: 'Save changes' })
    await page.getByLabel('Workspace name').fill('Slowly')
    await held('settings/saveGeneral', () => save.click(), page.locator('.toast'))
    await page.close()
  })

  test('on a slow line, the week stays where it is when its posts come in', async () => {
    const api = await signIn(s2, 'full', 'API')
    for (const [day, action] of [
      [15, 'schedule'],
      [16, 'schedule'],
      [17, 'draft'],
    ] as const)
      await api.ok('posts.save', {
        channels: ['x'],
        text: `June ${day}`,
        action,
        scheduledAt: new Date(`2099-06-${day}T12:00:00Z`),
      })
    const page = await open()
    await page.setViewportSize({ width: 1200, height: 900 })
    const answer = Promise.withResolvers<void>()
    await page.route('**/api/rpc/posts/calendar', async (r) => {
      await answer.promise
      await r.continue()
    })
    await page.goto(s2.base + '?d=2099-06-16')
    await shows(page.locator('.cal-range'), 'Jun 15 – 21, 2099')
    const top = async () => (await page.locator('.calw').boundingBox())!.y
    const before = await top()
    answer.resolve()
    await shows(page.locator('.cal-tool'), '2 scheduled · 1 draft')
    expect(await top()).toBe(before)
    await page.context().close()
  })

  test('a calendar link with a mistyped date opens this week', async () => {
    const page = await open({ time: new Date('2027-03-03T12:00:00Z') })
    await page.goto(s2.base + '?d=2027-13-01')
    await shows(page.locator('.cal-range'), 'Mar 1 – 7, 2027')
    await page.context().close()
  })

  test('tapping Calendar or Queue again keeps the week or tab, in the address too, with no step for Back', async () => {
    const page = await open({ time: new Date('2027-03-03T12:00:00Z') })
    const nav = page.getByRole('navigation', { name: 'Main' })
    const range = page.locator('.cal-range')
    await page.getByRole('button', { name: 'Next week' }).click()
    await shows(range, 'Mar 8 – 14, 2027')
    const steps = await page.evaluate(() => history.length)
    await nav.getByRole('link', { name: /^Calendar/ }).click()
    expect(new URL(page.url()).search).toBe('?d=2027-03-10')
    expect(await page.evaluate(() => history.length)).toBe(steps)
    await page.reload()
    await shows(range, 'Mar 8 – 14, 2027')
    await nav.getByRole('link', { name: /^Queue/ }).click()
    const tabs = page.getByRole('group', { name: 'Filter posts' })
    await tabs.getByRole('button', { name: /^Failed/ }).click()
    await nav.getByRole('link', { name: /^Queue/ }).click()
    expect(new URL(page.url()).search).toBe('?filter=failed')
    await page.reload()
    await shows(tabs.getByRole('button', { name: /^Failed/, pressed: true }))
    await page.context().close()
  })

  test('a screen reader hears a post’s channel by name, and its day in the month view', async () => {
    const api = await signIn(s2, 'full', 'API')
    // A year to come with March 10 on a Wednesday.
    const y = yearLike(2027)
    const p = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Name my day',
      action: 'schedule',
      scheduledAt: new Date(`${y}-03-10T14:00:00Z`),
    })
    const page = await open({ time: new Date(`${y}-03-03T12:00:00Z`) })
    await page.getByRole('button', { name: 'Next week' }).click()
    await shows(
      page.getByRole('button', {
        name: '2:00 PM Bluesky Name my day Scheduled, Wed 10',
        exact: true,
      }),
    )
    // Each day is a heading, with its posts before its empty hours.
    expect(await page.locator('.dcol', { hasText: 'Name my day' }).ariaSnapshot()).toStartWith(
      '- heading "Wed 10" [level=2]\n- button "2:00 PM Bluesky Name my day Scheduled, Wed 10"\n- button "New post on',
    )
    await page
      .getByRole('group', { name: 'Calendar view' })
      .getByRole('button', { name: 'Month' })
      .click()
    await shows(
      page.getByRole('button', { name: '2:00 PM Name my day Scheduled, Wed Mar 10', exact: true }),
    )
    await api.ok('posts.remove', { id: p.id })
    await page.context().close()
  })

  test('a Draft session is not told to try a failed post again or to resume the queue', async () => {
    const { api, id } = await failOnX('Failed, seen by Draft')
    await api.ok('settings.setQueuePaused', { paused: true })
    const page = await open({ scope: 'draft' })
    await shows(page.locator('.fail-bar'), '1 post failed to publish. See why.')
    await shows(page.locator('.qpaused'), 'Nothing will be published until it is resumed.')
    await api.ok('settings.setQueuePaused', { paused: false })
    await api.ok('posts.remove', { id })
    await page.context().close()
  })
})

describe('the Queue and Calendar with a keyboard and on a phone', () => {
  let s: Server, up: ReturnType<typeof startUpstream>, browser: Browser
  let c: Awaited<ReturnType<typeof signIn>>
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    await c.ok('settings.saveGeneral', { timezone: 'UTC' })
    browser = await launch()
  })
  afterAll(async () => {
    await browser?.close()
    await s.stop()
    void up.stop()
  })
  /** A signed-in page, the browser in UTC like the workspace. */
  async function open(scope: Scope = 'full', viewport = { width: 1440, height: 900 }) {
    const page = await (await browser.newContext({ viewport, timezoneId: 'UTC' })).newPage()
    await page.goto(s.base)
    await page.getByRole('button', { name: SCOPE_LABEL[scope], exact: true }).click()
    await page.locator('#code-in').fill(await s.code(scope, 'Laptop'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await gone(page.locator('#code-in'))
    return page
  }
  /** Focus fell to the page itself: a keyboard user starts again from the top. */
  const lost = (page: Page) => page.evaluate(() => document.activeElement === document.body)

  test('Add to queue while the queue is paused says the post waits', async () => {
    await c.ok('settings.setQueuePaused', { paused: true })
    const page = await open()
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.locator('#cm-text').fill('Queued while paused')
    const add = dialog.getByRole('button', { name: 'Add to queue' })
    await until(async () => add.isEnabled())
    // When that is, also on a phone, where nothing shows on hovering over the button.
    expect(await dialog.locator('.when').innerText()).toMatch(
      /Add to queue takes the next free posting time: .*\d:\d\d [AP]M\./,
    )
    await add.click()
    const toast = page.locator('.toast').first()
    await toast.waitFor({ timeout: T })
    const said = await toast.innerText()
    await page.context().close()
    await c.ok('settings.setQueuePaused', { paused: false })
    for (const x of await c.ok<any[]>('posts.list', { status: ['scheduled'] }))
      if (x.text === 'Queued while paused') await c.ok('posts.remove', { id: x.id })
    // As Publish now does, and as an agent is told: nothing goes out until it is resumed.
    expect(said).toMatch(/paused/i)
  })

  test('Resume pressed with the keyboard keeps focus on the page', async () => {
    await c.ok('settings.setQueuePaused', { paused: true })
    const page = await open()
    await page.goto(s.base + 'queue')
    await see(page.locator('.qpaused'))
    // On a slow line the strip can go well before the rest of the page is up to date.
    await page.route('**/api/rpc/posts/**', () => {})
    await page.locator('.qpaused').getByRole('button', { name: 'Resume' }).press('Enter')
    await page.locator('.qpaused').waitFor({ state: 'hidden', timeout: T })
    await Bun.sleep(300)
    const gone = await lost(page)
    await page.context().close()
    await c.ok('settings.setQueuePaused', { paused: false })
    expect(gone).toBe(false)
  })

  test('removing a posting time keeps focus in the posting times', async () => {
    await c.ok('channels.setPostingTimes', { id: 'x', times: ['07:30', '12:00'] })
    const page = await open()
    await page.goto(s.base + 'queue')
    await page.getByRole('button', { name: 'Posting times' }).click()
    await page.getByRole('button', { name: /^Remove 7:30 AM/ }).press('Enter')
    await page.getByRole('button', { name: /^Remove 7:30 AM/ }).waitFor({ state: 'hidden' })
    await Bun.sleep(300)
    const gone = await lost(page)
    await page.context().close()
    await c.ok('channels.setPostingTimes', { id: 'x', times: [] })
    expect(gone).toBe(false)
  })

  for (const how of ['Escape', 'Cancel', 'Add'] as const)
    test(`closing a new posting time with ${how} puts focus back on Add time`, async () => {
      const page = await open()
      await page.goto(s.base + 'queue')
      await page.getByRole('button', { name: 'Posting times' }).click()
      const row = page.locator('.qs-row', { hasText: 'Bluesky' })
      await row.getByRole('button', { name: 'Add time' }).press('Enter')
      const input = row.locator('input[type=time]')
      if (how === 'Escape') await input.press('Escape')
      else {
        await input.fill('21:15')
        await row.getByRole('button', { name: how, exact: true }).press('Enter')
      }
      await row.getByRole('button', { name: 'Add time' }).waitFor({ timeout: T })
      await Bun.sleep(300)
      const gone = await lost(page)
      await page.context().close()
      await c.ok('channels.setPostingTimes', { id: 'bluesky', times: [] })
      expect(gone).toBe(false)
    })

  test('a day in the month view says a post on it failed', async () => {
    up.fail['api.x.com/2/tweets'] = {
      status: 403,
      body: { detail: 'Duplicate content.' },
      times: 1,
    }
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Failed on X', action: 'now' })
    await waitForPost(c, p.id, 'failed')
    const page = await open('full', { width: 390, height: 844 })
    await page
      .getByRole('group', { name: 'Calendar view' })
      .getByRole('button', { name: 'Month' })
      .click()
    // The red dot is the only sign: a screen reader hears "1 post", not that it failed. (Waits
    // for the post: before the month loads the day says "0 posts".)
    const day = page.locator('.mday-today').getByRole('button', { name: /^\w+ \d+: 1 post\b/ })
    await day.waitFor({ timeout: T })
    const name = await day.getAttribute('aria-label')
    await page.context().close()
    await c.ok('posts.remove', { id: p.id })
    expect(name).toMatch(/failed/i)
  })
})

describe('many posts at one time, and Back after a closed post', () => {
  let s: Server, up: ReturnType<typeof startUpstream>, browser: Browser, api: Client
  const T = 10_000

  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    browser = await launch()
    api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    await api.ok('settings.saveGeneral', { timezone: 'UTC' })
  })
  afterAll(async () => {
    await browser?.close()
    await s.stop()
    void up.stop()
  })

  async function open(name: string): Promise<Page> {
    const ctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      timezoneId: 'UTC',
    })
    const page = await ctx.newPage()
    await page.goto(s.base)
    await page.getByRole('button', { name: SCOPE_LABEL.full, exact: true }).click()
    await page.locator('#code-in').fill(await s.code('full', name))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await page.locator('#code-in').waitFor({ state: 'hidden', timeout: T })
    return page
  }

  /** Monday next week, at this hour (UTC): always in the future, on the "Next week" page. */
  function nextWeek(n: number, hour: number) {
    const now = new Date()
    const ahead = (8 - now.getUTCDay()) % 7 || 7
    return new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + ahead + n, hour),
    )
  }

  describe('calendar and queue', () => {
    test('six posts at the same time in the week show two with their whole time, and list the rest', async () => {
      const at = nextWeek(2, 10)
      const ids: string[] = []
      const save = async (ch: string, text: string, scheduledAt: Date) =>
        ids.push(
          (await api.ok('posts.save', { channels: [ch], text, action: 'schedule', scheduledAt }))
            .id,
        )
      for (const ch of ['bluesky', 'x', 'facebook', 'bluesky', 'x', 'facebook'])
        await save(ch, `Launch on ${ch}`, at)
      // The hour after is crowded too.
      for (const ch of ['bluesky', 'x', 'facebook'])
        await save(ch, `Recap on ${ch}`, nextWeek(2, 11))
      const page = await open('Laptop')
      await page.getByRole('button', { name: 'Next week' }).click()
      const cards = page.locator('.ev', { hasText: 'Launch on' })
      await cards.nth(1).waitFor({ timeout: T })
      // Each card's time ("10:00") fits inside the card, not cut off at its edge.
      const cut = () =>
        cards.evaluateAll((els) =>
          els.map((ev) => {
            const t = ev.querySelector('.ev-time')!
            const r = document.createRange()
            r.selectNodeContents(t)
            const { right } = r.getBoundingClientRect()
            return right > ev.getBoundingClientRect().right || t.scrollWidth > t.clientWidth
          }),
        )
      expect(await cut()).toEqual([false, false])
      // The other four are a tap away, each opening its post.
      const more = page.getByRole('button', { name: /^4 more posts from 10:00 AM/ })
      // In a smaller window too, and in a narrow one its words stay in its box.
      const { width, height } = page.viewportSize()!
      await page.setViewportSize({ width: 900, height })
      expect(await cut()).toEqual([false, false])
      await page.setViewportSize({ width: 720, height })
      expect(await more.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
      await page.setViewportSize({ width, height })
      await more.click()
      const items = page.locator('.ev-more-item')
      expect(await items.count()).toBe(4)
      // The open list sits over the next hour's "+1 more", and each post in it can be dragged.
      const onTop = await items.evaluateAll((els) =>
        els.map((el) => {
          const r = el.getBoundingClientRect()
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
          return el.contains(hit) && el.getAttribute('draggable') === 'true'
        }),
      )
      expect(onTop).toEqual([true, true, true, true])
      await items.first().click()
      await page.getByRole('dialog').waitFor({ timeout: T })
      await page.context().close()
      for (const id of ids) await api.ok('posts.remove', { id })
    })

    test('after closing a post in the queue and picking another tab, Back leaves the queue in one press', async () => {
      const p = await api.ok('posts.save', {
        channels: ['bluesky'],
        text: 'Open and close me',
        action: 'schedule',
        scheduledAt: nextWeek(1, 11),
      })
      const page = await open('Laptop')
      const nav = page.getByRole('navigation', { name: 'Main' })
      await nav.getByRole('link', { name: /^Queue/ }).click()
      await page.locator('.qrow', { hasText: 'Open and close me' }).click()
      const dialog = page.getByRole('dialog')
      await dialog.waitFor({ timeout: T })
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden', timeout: T })
      const tabs = page.getByRole('group', { name: 'Filter posts' })
      await tabs.getByRole('button', { name: /^Drafts/ }).click()
      await nav.getByRole('link', { name: /^Calendar/ }).click()
      await page.locator('.cal-range').waitFor({ timeout: T })
      // Back: the queue, on the Drafts tab it was left on.
      await page.goBack()
      await tabs.getByRole('button', { name: /^Drafts/, pressed: true }).waitFor({ timeout: T })
      // Back again: the calendar the queue was opened from, not the queue a second time.
      await page.goBack()
      await page.waitForTimeout(300)
      expect(new URL(page.url()).pathname).toBe(new URL(s.base).pathname)
      expect(await page.locator('.cal-range').count()).toBe(1)
      await page.context().close()
      await api.ok('posts.remove', { id: p.id })
    })
    test('Back from the queue returns to the week looked at, also after a post was opened and closed there', async () => {
      const p = await api.ok('posts.save', {
        channels: ['bluesky'],
        text: 'Peek at me',
        action: 'schedule',
        scheduledAt: nextWeek(1, 12),
      })
      const page = await open('Laptop')
      const range = page.locator('.cal-range')
      await page.getByRole('button', { name: 'Next week' }).click()
      await page.locator('.ev', { hasText: 'Peek at me' }).click()
      const dialog = page.getByRole('dialog')
      await dialog.waitFor({ timeout: T })
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden', timeout: T })
      await page.getByRole('button', { name: 'Next week' }).click()
      const looked = await range.textContent()
      await page
        .getByRole('navigation', { name: 'Main' })
        .getByRole('link', { name: /^Queue/ })
        .click()
      await page.locator('.queue').waitFor({ timeout: T })
      await page.goBack()
      await range.waitFor({ timeout: T })
      await page.waitForTimeout(300)
      expect(await range.textContent()).toBe(looked)
      await page.context().close()
      await api.ok('posts.remove', { id: p.id })
    })
  })
})

// On a phone: what a person needs next is on screen, not under the tab bar, the composer's
// buttons or a message.
describe('what is next stays in view on a phone', () => {
  let s: Server, up: ReturnType<typeof startUpstream>, browser: Browser
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    browser = await launch()
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    await api.ok('settings.saveGeneral', { timezone: 'UTC' })
  })
  afterAll(async () => {
    await browser?.close()
    await s.stop()
    void up.stop()
  })

  async function phone(device = 'iPhone 13') {
    const ctx = await browser.newContext({ ...devices[device] })
    const page = await ctx.newPage()
    await page.goto(s.base)
    await page.locator('#code-in').fill(await s.code('full', 'Phone'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await page.locator('#code-in').waitFor({ state: 'hidden', timeout: T })
    return { ctx, page }
  }
  /** What a tap in the middle of the element lands on: true when it is the element itself. */
  const tappable = (page: Page, selector: string) =>
    page.evaluate((sel) => {
      const e = document.querySelector(sel)!
      const r = e.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return !!hit && (hit === e || e.contains(hit))
    }, selector)

  describe('on a phone', () => {
    test('a long conversation opens with its reply box and Send above the tab bar', async () => {
      const api = await signIn(s, 'full', 'API')
      const p = await api.ok('posts.save', { channels: ['x'], text: 'Long talk', action: 'now' })
      const conv = (await waitForPost(api, p.id, 'published')).targets[0].remoteId
      up.state.xMentions = Array.from({ length: 12 }, (_, i) => ({
        id: String(500 + i),
        text: `Message ${i}, long enough to take two lines on a phone screen like this one`,
        author_id: '7',
        conversation_id: conv,
        created_at: new Date(Date.now() - (20 - i) * 60_000).toISOString(),
      }))
      await api.ok('inbox.sync')
      const { ctx, page } = await phone()
      await page.goto(s.base + 'inbox')
      await page.locator('.th', { hasText: 'Message 11' }).click()
      await page.locator('#reply-in').waitFor({ timeout: T })
      await page.waitForTimeout(500)
      // Tapping the reply box or Send reaches them, not the tab bar over them.
      expect(await tappable(page, '#reply-in')).toBe(true)
      expect(await tappable(page, '.replybox button[type=submit]')).toBe(true)
      await ctx.close()
    })

    test('a post that cannot be saved says why where it can be seen, not under the buttons', async () => {
      const { ctx, page } = await phone()
      await page.getByRole('button', { name: 'New post' }).first().click()
      await page.locator('#cm-text').fill('Written on the train')
      await page.waitForTimeout(600)
      await ctx.setOffline(true)
      await page.getByRole('button', { name: 'Save draft' }).click()
      const err = page.locator('.cm-dialog .err', { hasText: "Can't reach Wingpost" })
      await err.waitFor({ timeout: T })
      await page.waitForTimeout(1000) // the smooth scroll to it
      expect(await tappable(page, '.cm-dialog .err')).toBe(true)
      await ctx.setOffline(false)
      await ctx.close()
    })

    test('a long message over the composer leaves its Close button free to tap', async () => {
      const { ctx, page } = await phone()
      await page.getByRole('button', { name: 'New post' }).first().click()
      await page
        .locator('.cm-dialog input[type=file]')
        .first()
        .setInputFiles({
          name: 'IMG_0001 from the holiday at the beach.HEIC',
          mimeType: 'image/heic',
          buffer: Buffer.from('not a photo a browser can read'),
        })
      await page.locator('.toast').waitFor({ timeout: T })
      await page.waitForTimeout(300)
      expect(await tappable(page, '.cm-head button[aria-label=Close]')).toBe(true)
      await ctx.close()
    })

    test('a day tapped in the month view opens its week at that day', async () => {
      const api = await signIn(s, 'full', 'API')
      // A post on each day of a week ahead, so the week is longer than the screen.
      const now = new Date()
      const toMonday = (8 - now.getUTCDay()) % 7 || 7
      const d = now.getUTCDate() + toMonday + 7
      const monday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), d, 10)
      for (let i = 0; i < 7; i++)
        await api.ok('posts.save', {
          channels: ['bluesky'],
          text: `Day ${i} of the week`,
          action: 'draft',
          scheduledAt: new Date(monday + i * 86_400_000),
        })
      const sunday = new Date(monday + 6 * 86_400_000)
      const { ctx, page } = await phone()
      await page
        .getByRole('group', { name: 'Calendar view' })
        .getByRole('button', { name: 'Month' })
        .click()
      if (sunday.getUTCMonth() !== now.getUTCMonth())
        await page.getByRole('button', { name: 'Next month', exact: true }).click()
      const mon = sunday.toLocaleString('en', { month: 'short', timeZone: 'UTC' })
      await page
        .getByRole('button', { name: new RegExp(`^${mon} ${sunday.getUTCDate()}: 1 post`) })
        .click()
      const row = page.locator('.ag-row', { hasText: 'Day 6 of the week' })
      await row.waitFor({ timeout: T })
      await page.waitForTimeout(500)
      // The day tapped is on screen, under the top bar and above the tab bar.
      const r = (await row.boundingBox())!
      const top = (await page.locator('.e-top').boundingBox())!
      const nav = (await page.locator('.e-nav').boundingBox())!
      expect({
        belowTopBar: r.y >= top.y + top.height,
        aboveTabBar: r.y + r.height <= nav.y,
      }).toEqual({
        belowTopBar: true,
        aboveTabBar: true,
      })
      await ctx.close()
    })
  })
})

describe('the Calendar and Queue from the keyboard and when dropping', () => {
  const T = 10_000
  const up = startUpstream()
  let s: Server
  let browser: Browser
  const see = (l: Locator, text?: string | RegExp) =>
    (text ? l.filter({ hasText: text }) : l).first().waitFor({ timeout: T })
  const onBody = (page: Page) => page.evaluate(() => document.activeElement === document.body)

  beforeAll(async () => {
    s = await startServer({ upstream: up.url })
    browser = await launch()
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    await api.ok('settings.saveGeneral', { timezone: 'UTC' })
  })
  afterAll(async () => {
    await browser?.close()
    await s.stop()
    void up.stop()
  })

  async function open(path = '') {
    const ctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      timezoneId: 'UTC',
    })
    const page = await ctx.newPage()
    await page.goto(s.base)
    await page.getByRole('button', { name: SCOPE_LABEL.full, exact: true }).click()
    await page.locator('#code-in').fill(await s.code('full', 'Laptop'))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await page.locator('#code-in').waitFor({ state: 'hidden', timeout: T })
    if (path) await page.goto(s.base + path)
    return page
  }

  /** Monday next week (UTC) at `hour`, plus `n` days: always ahead, and on the "Next week" page. */
  const nextWeek = (n: number, hour: number, min = 0) => {
    const now = new Date()
    const ahead = (8 - now.getUTCDay()) % 7 || 7
    return new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + ahead + n, hour, min),
    )
  }

  test('after Show more loads the last posts with the keyboard, focus stays in the queue', async () => {
    const api = await signIn(s, 'full', 'API')
    const before = (await api.ok('state')).counts.draft
    const ids: string[] = []
    for (let i = 0; i < 101 - before; i++)
      ids.push(
        (await api.ok('posts.save', { channels: [], text: `Paged idea ${i}`, action: 'draft' })).id,
      )
    const page = await open('queue?filter=draft')
    try {
      await see(page.locator('.qmore:not(.qretry)'), '100 of 101')
      await page.getByRole('button', { name: 'Show more' }).focus()
      await page.keyboard.press('Enter')
      await page.locator('.qmore:not(.qretry)').waitFor({ state: 'hidden', timeout: T })
      expect(await page.locator('.qrow').count()).toBe(101)
      await page.waitForTimeout(300)
      expect(await onBody(page)).toBe(false)
    } finally {
      await page.context().close()
      for (const id of ids) await api.ok('posts.remove', { id })
    }
  })

  test('after deleting a post opened from the queue with the keyboard, focus stays in the queue', async () => {
    const api = await signIn(s, 'full', 'API')
    const keep = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Stays in the queue',
      action: 'schedule',
      scheduledAt: nextWeek(1, 11),
    })
    const p = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Delete me from the queue',
      action: 'schedule',
      scheduledAt: nextWeek(1, 12),
    })
    const page = await open('queue')
    try {
      const row = page.locator('.qrow', { hasText: 'Delete me from the queue' })
      await see(row)
      await row.focus()
      await page.keyboard.press('Enter')
      const dialog = page.getByRole('dialog')
      await see(dialog)
      const del = dialog.getByRole('button', { name: /Delete/ })
      await del.waitFor({ timeout: T })
      await del.focus()
      await page.keyboard.press('Enter')
      await dialog.getByRole('button', { name: /Click again/ }).press('Enter')
      await see(page.locator('.toast'), 'Post deleted')
      await row.waitFor({ state: 'hidden', timeout: T })
      await page.waitForTimeout(300)
      expect(await onBody(page)).toBe(false)
    } finally {
      await page.context().close()
      await api.ok('posts.remove', { id: keep.id })
      await api.call('posts.remove', { id: p.id })
    }
  })

  test('a post dropped on the "+2 more" of a busy hour in the week moves to that hour', async () => {
    const api = await signIn(s, 'full', 'API')
    const busy = nextWeek(0, 10)
    const ids: string[] = []
    for (const t of ['Busy one', 'Busy two', 'Busy three', 'Busy four']) {
      ids.push(
        (
          await api.ok('posts.save', {
            channels: ['bluesky'],
            text: t,
            action: 'schedule',
            scheduledAt: busy,
          })
        ).id,
      )
    }
    const mover = await api.ok('posts.save', {
      channels: ['x'],
      text: 'Move me to the busy hour',
      action: 'schedule',
      scheduledAt: nextWeek(1, 15),
    })
    ids.push(mover.id)
    const page = await open()
    try {
      await page.getByRole('button', { name: 'Next week' }).click()
      const more = page.locator('.ev-more-btn', { hasText: '+2 more' })
      await see(more)
      await page.locator('.ev', { hasText: 'Move me to the busy hour' }).dragTo(more)
      await see(page.locator('.toast'), 'Moved to')
      await until(
        async () => +new Date((await api.ok('posts.get', { id: mover.id })).scheduledAt) === +busy,
      )
    } finally {
      await page.context().close()
      for (const id of ids) await api.ok('posts.remove', { id })
    }
  })

  test('a post at 10:30 let go in its own hour of the week stays at 10:30', async () => {
    const api = await signIn(s, 'full', 'API')
    const at = nextWeek(2, 10, 30)
    const p = await api.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Half past',
      action: 'schedule',
      scheduledAt: at,
    })
    const page = await open()
    try {
      await page.getByRole('button', { name: 'Next week' }).click()
      const card = page.locator('.ev', { hasText: 'Half past' })
      await see(card)
      const slot = page.getByRole('button', {
        name: `New post on Wed ${at.getUTCDate()} at 10 AM`,
        exact: true,
      })
      await card.dragTo(slot, { force: true, targetPosition: { x: 10, y: 5 } })
      await page.waitForTimeout(800)
      expect(+new Date((await api.ok('posts.get', { id: p.id })).scheduledAt)).toBe(+at)
    } finally {
      await page.context().close()
      await api.ok('posts.remove', { id: p.id })
    }
  })

  test('after opening a post from "+2 more" with the keyboard and closing it, focus is back in the week', async () => {
    const api = await signIn(s, 'full', 'API')
    const busy = nextWeek(3, 16)
    const ids: string[] = []
    for (const t of ['Crowd one', 'Crowd two', 'Crowd three', 'Crowd four'])
      ids.push(
        (
          await api.ok('posts.save', {
            channels: ['bluesky'],
            text: t,
            action: 'schedule',
            scheduledAt: busy,
          })
        ).id,
      )
    const page = await open()
    try {
      await page.getByRole('button', { name: 'Next week' }).click()
      const more = page.locator('.ev-more-btn', { hasText: '+2 more' })
      await see(more)
      await more.focus()
      await page.keyboard.press('Enter')
      const item = page.locator('.ev-more-item').first()
      await see(item)
      await item.focus()
      await page.keyboard.press('Enter')
      const dialog = page.getByRole('dialog')
      await see(dialog)
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden', timeout: T })
      await page.waitForTimeout(300)
      expect(await onBody(page)).toBe(false)
    } finally {
      await page.context().close()
      for (const id of ids) await api.ok('posts.remove', { id })
    }
  })
})
