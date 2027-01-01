// A link, a date or a plan changed: all the posts still to go out can change at once.
import { expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import { connectAll, serverDb, signIn, until, uploadPng, waitForPost } from './harness'

openBrowser()

test('words found in the Queue are replaced in all waiting posts at once, or those posts become drafts', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  const at = (days: number) => new Date(Date.now() + days * 86400_000)
  const add = async (post: object) =>
    (
      await c.ok('posts.save', {
        channels: ['x'],
        scheduledAt: at(3),
        action: 'schedule',
        ...post,
      })
    ).id as string
  const get = (id: string) => c.ok('posts.get', { id })
  const file = await uploadPng(c, 'shoes.png')
  const everywhere = await add({
    channels: ['x', 'bluesky'],
    text: 'New shoes: https://old.shop/a?b=1',
    thread: ['Again: https://OLD.shop/a?b=1 and https://old.shop/a?b=1'],
    overrides: { bluesky: 'For you: https://old.shop/a?b=1' },
    media: [{ id: file.id, alt: 'Red shoes' }],
  })
  const full = `${'long '.repeat(45)}https://old.shop/a?b=1` // nearly the most Bluesky takes
  const tight = await add({ channels: ['bluesky'], text: `${full} ${'x'.repeat(50)}` })
  const other = await add({ text: 'Nothing to change' })
  const draft = await add({ text: 'Draft https://old.shop/a?b=1', action: 'draft' })
  const out = await add({ text: 'Out https://old.shop/a?b=1', action: 'now' })
  await waitForPost(c, out, 'published')

  const p = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(p, 'write', 'Desk')
  await p.getByRole('link', { name: /^Queue/ }).click()
  const by = p.getByPlaceholder('Replace with')
  await see(p.locator('.qrow').first())
  expect(await by.count()).toBe(0)
  await p.getByRole('searchbox', { name: 'Find posts' }).fill('https://old.shop/a?b=1')
  // Most people search to find one post: what changes all of them is folded.
  await p.getByText('Change these 2', { exact: true }).click()
  await see(p.getByRole('button', { name: 'Remove it from these 2' }))
  const link = `https://new.shop/$& ${'y'.repeat(30)}`
  await by.fill(link)
  await shot(p, 'replace')
  await p.getByRole('button', { name: 'Replace in these 2' }).click()
  await p.getByRole('button', { name: 'Click again to change 2 posts' }).click({ delay: 500 })
  await see(p.locator('.toast'), /Changed 1 post\. 1 post left as before\. .*Bluesky/)

  const post = await get(everywhere)
  expect(post).toMatchObject({
    status: 'scheduled',
    scheduledAt: expect.any(Date),
    text: `New shoes: ${link}`,
    thread: [`Again: ${link} and ${link}`],
    overrides: { bluesky: `For you: ${link}` },
  })
  expect(post.media[0].alt).toBe('Red shoes')
  for (const id of [tight, draft, out]) expect((await get(id)).text).toContain('old.shop')
  expect((await get(other)).text).toBe('Nothing to change')
  expect(JSON.stringify(await c.ok('audit.list', {}))).toContain(
    'Replaced “https://old.shop/a?b=1”',
  )

  // The one left is called off: a draft, its time kept.
  await p.getByRole('button', { name: 'Turn this post into a draft' }).click()
  await p.getByRole('button', { name: 'Click again to change 1 post' }).click({ delay: 500 })
  await see(p.locator('.toast'), 'Made drafts of 1 post.')
  expect(await get(tight)).toMatchObject({ status: 'draft', scheduledAt: expect.any(Date) })

  // In drafts too; with nothing to put there, the words go.
  await p
    .getByRole('radio', { name: /^Drafts/ })
    .or(p.getByRole('button', { name: /^Drafts/ }))
    .first()
    .click()
  await p.getByText('Change these 2', { exact: true }).click()
  await p.getByRole('button', { name: 'Remove it from these 2' }).click()
  await p.getByRole('button', { name: 'Click again to change 2 posts' }).click({ delay: 500 })
  await see(p.locator('.toast'), 'Changed 2 posts.')
  expect((await get(draft)).text).toBe('Draft')
  const said = (await c.ok<any[]>('audit.list', {})).slice(0, 2).map((a) => a.summary)
  expect(said).toEqual([
    'Took “https://old.shop/a?b=1” out of 2 posts',
    'Made a scheduled post a draft',
  ])
  await p.context().close()
})

test('a launch slips: its posts are found by their label and all move by some days, each at its own time of day', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.saveGeneral', { timezone: 'America/New_York' })
  const add = async (post: object) =>
    (
      await c.ok('posts.save', {
        channels: ['x'],
        labels: ['Launch'],
        action: 'schedule',
        ...post,
      })
    ).id as string
  const when = async (id: string) => (await c.ok('posts.get', { id })).scheduledAt?.toISOString()
  // Clocks change on March 14: 9:00 stays 9:00.
  const year = new Date().getFullYear() + 2
  const march = new Date(Date.UTC(year, 2, 1))
  const change = 8 + ((7 - march.getUTCDay()) % 7)
  const day = (d: number, hour: string) =>
    new Date(`${year}-03-${String(d).padStart(2, '0')}T${hour}:00.000Z`)
  const teaser = await add({ text: 'Soon', scheduledAt: day(change - 1, '14:00') })
  const live = await add({ text: 'It is here', scheduledAt: day(change - 1, '20:30') })
  const other = await add({ text: 'Not that', labels: [], scheduledAt: day(change - 1, '15:00') })
  const near = await add({ text: 'Tomorrow', scheduledAt: new Date(Date.now() + 86400_000) })
  const draft = await add({ text: 'Idea', action: 'draft' })

  const p = track(await browser.newPage({ viewport: { width: 390, height: 844 } }))
  await login(p, 'write', 'Phone')
  await p.getByRole('link', { name: /^Queue/ }).click()
  await see(p.locator('.qrow').first())
  expect(await p.getByLabel('Days').count()).toBe(0)
  await p.getByRole('searchbox', { name: 'Find posts' }).fill('launch')
  await p.getByText('Change these 3', { exact: true }).click()
  await see(p.getByRole('button', { name: 'Move these 3' }))
  await p.getByLabel('Days').fill('7')
  await shot(p, 'move-days')
  // Pressed twice on a slow line, they move once.
  await p.route('**/moveDays', async (r) => {
    await Bun.sleep(400)
    await r.continue()
  })
  await p.getByRole('button', { name: 'Move these 3' }).click({ clickCount: 2 })
  await see(p.locator('.toast'), 'Moved 3 posts.')
  expect(await when(teaser)).toBe(day(change + 6, '13:00').toISOString())
  expect(await when(live)).toBe(day(change + 6, '19:30').toISOString())
  expect(await when(other)).toBe(day(change - 1, '15:00').toISOString())
  expect(await when(draft)).toBeUndefined()
  const later = await when(near)

  // Back again, and more: the one that would be in the past stays.
  await p.getByLabel('Days').fill('10')
  await p.getByLabel('Later or earlier').selectOption('days earlier')
  await p.getByRole('button', { name: 'Move these 3' }).click()
  await see(p.locator('.toast'), 'Moved 2 posts. 1 post left as before. That time is in the past.')
  expect(await when(teaser)).toBe(day(change - 4, '14:00').toISOString())
  expect(await when(live)).toBe(day(change - 4, '20:30').toISOString())
  expect(await when(near)).toBe(later)
  // One line each in the activity log, not one for every post.
  const log = await c.ok<any[]>('audit.list', { action: 'post.move' })
  expect(log.map((e) => e.summary)).toEqual([
    'Moved 2 posts 10 days earlier',
    'Moved 3 posts 7 days later',
  ])

  // One that a channel has already stays where it is, here while Bluesky asks to wait.
  up.fail['repo.createRecord'] = {
    status: 429,
    body: { error: 'RateLimitExceeded' },
    headers: { 'ratelimit-reset': String(Math.ceil((Date.now() + 3 * 3600_000) / 1000)) },
  }
  const half = await add({ channels: ['x', 'bluesky'], text: 'Half', labels: [], action: 'now' })
  const { targets } = await until(async () => {
    const post = await c.ok('posts.get', { id: half })
    return post.failReason?.includes('Trying again at') && post
  })
  expect(targets.map((t: any) => t.status).toSorted()).toEqual(['pending', 'published'])
  expect(await c.ok('posts.moveDays', { ids: [half], days: 1 })).toEqual({
    done: 0,
    left: 1,
    why: ['A channel has it already.'],
  })
  delete up.fail['repo.createRecord']
  await p.context().close()
})

test('what changes many posts at once changes only those you picked, and never one that is out', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  for (const p of await c.ok('posts.list', {})) await c.ok('posts.remove', { id: p.id })
  await c.ok('settings.saveGeneral', { timezone: 'UTC' })
  await c.ok('channels.setPostingTimes', { id: 'x', times: ['09:00'] })
  const nine = new Date(Date.now() + 3 * 86400_000)
  nine.setUTCHours(9, 0, 0, 0)
  const ids: Record<string, string> = {}
  const add = async (name: string, more: object) => {
    const post = { channels: ['x'], text: `Shoes, ${name}`, scheduledAt: nine, ...more }
    ids[name] = (await c.ok('posts.save', post)).id
  }
  for (const who of ['', ' left alone']) {
    await add(`draft${who}`, { action: 'draft' })
    await add(`planned${who}`, { action: 'schedule' })
  }
  await add('weekly', { action: 'schedule', repeat: 'week' })
  for (const name of ['out', 'half out']) {
    await add(name, { action: 'now', channels: ['x', 'facebook'], scheduledAt: null })
    await waitForPost(c, ids[name], 'published')
  }
  // Out on X, and to go out on Facebook later.
  const db = serverDb(s)
  db.run("UPDATE posts SET status = 'scheduled', scheduled_at = ? WHERE id = ?", [
    +nine,
    ids['half out'],
  ])
  db.run(
    `UPDATE post_targets SET status = 'pending', remote_id = NULL, remote_parts = NULL
     WHERE post_id = ? AND channel_id = 'facebook'`,
    [ids['half out']],
  )
  db.close()

  const all = async () => {
    const posts = await c.ok<any[]>('posts.list', {})
    return new Map(
      Object.entries(ids).map(([name, id]) => {
        const p = posts.find((x) => x.id === id)
        return [name, p && JSON.stringify([p.status, p.text, p.scheduledAt, p.channels])]
      }),
    )
  }
  /** The posts that this changed. */
  const changed = async (proc: string, input: object) => {
    const before = await all()
    await c.ok(proc, input)
    const now = await all()
    return Object.keys(ids).filter((name) => before.get(name) !== now.get(name))
  }
  const picked = ['draft', 'planned', 'out', 'half out'].map((name) => ids[name])
  const both = ['draft', 'planned']
  const words = { ids: picked, find: 'Shoes', by: 'Boots' }
  expect(await changed('posts.replaceWords', words)).toEqual(both)
  const old = { channel: 'x', time: '09:00' }
  await c.ok('channels.setPostingTimes', { id: 'x', times: ['10:00'] })
  expect(await c.ok('posts.atOldTimes', [old])).toBe(2)
  expect(await changed('posts.leaveOldTimes', [old])).toEqual(['planned', 'planned left alone'])
  expect(await changed('posts.moveDays', { ids: picked, days: 2 })).toEqual(both)
  expect(await changed('posts.addChannel', { channel: 'bluesky' })).toEqual([
    'planned',
    'planned left alone',
    'weekly',
  ])
  const abroad = { timezone: 'Asia/Tokyo', keepClock: true }
  expect(await changed('settings.saveGeneral', abroad)).toEqual([
    'planned',
    'planned left alone',
    'weekly',
  ])
  expect(await changed('posts.toDrafts', { ids: picked })).toEqual(['planned'])
  expect(await changed('posts.scheduleAll', { ids: picked })).toEqual(both)
  await c.ok('posts.toDrafts', { ids: picked })
  expect(await changed('posts.removeDrafts', { ids: picked })).toEqual(both)
  await c.ok('settings.saveGeneral', { timezone: 'UTC' })
})

test('the posts of a campaign, also last year’s, are copied to other days as drafts', async () => {
  const c = await signIn(s, 'full', 'Shop')
  await c.ok('settings.saveGeneral', { timezone: 'Europe/Berlin' })
  const add = async (post: object) =>
    (await c.ok('posts.save', { channels: ['x', 'bluesky'], labels: ['Advent'], ...post })).id
  const file = await uploadPng(c, 'candle.png')
  const first = await add({
    text: 'The first candle',
    overrides: { bluesky: 'One candle' },
    thread: ['And a song'],
    media: [{ id: file.id, alt: 'A candle' }],
    action: 'now',
  })
  await waitForPost(c, first, 'published')
  // It went out last year, at 9 in the morning there.
  const db = serverDb(s)
  const year = new Date().getFullYear()
  db.run('UPDATE posts SET published_at = ?, scheduled_at = NULL WHERE id = ?', [
    Date.UTC(year - 1, 10, 30, 8),
    first,
  ])
  db.close()
  const scheduledAt = new Date(Date.UTC(year + 2, 11, 1, 8))
  await add({ text: 'The second candle', action: 'schedule', scheduledAt })
  await add({ text: 'Open each week', action: 'schedule', scheduledAt, repeat: 'week' })

  const p = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(p, 'write', 'Counter')
  await p.goto(`${s.base}queue?filter=published`)
  const find = p.getByRole('searchbox', { name: 'Find posts' })
  await find.fill('Advent')
  await p.getByText('Change this post', { exact: true }).click()
  await p.getByLabel('Days').fill('728')
  await shot(p, 'copy-days-out')
  await p.getByRole('button', { name: 'Copy this post as a draft' }).click()
  await see(p.locator('.toast'), 'Made a draft of 1 post.')
  await p.goto(`${s.base}queue`)
  await find.fill('Advent')
  await p.getByText('Change these 2', { exact: true }).click()
  await p.getByLabel('Days').fill('7')
  await shot(p, 'copy-days')
  await p.getByRole('button', { name: 'Copy these 2 as drafts' }).click()
  await see(
    p.locator('.toast'),
    'Made a draft of 1 post. 1 post left as before. It repeats by itself.',
  )
  const made = await c.ok<any[]>('posts.list', { status: ['draft'], q: 'Advent' })
  const of = (text: string) => made.find((x) => x.text === text)
  expect(made).toHaveLength(2)
  expect(of('The first candle')).toMatchObject({
    channels: ['x', 'bluesky'],
    overrides: { bluesky: 'One candle' },
    thread: ['And a song'],
    labels: ['Advent'],
    media: [{ id: file.id, alt: 'A candle' }],
  })
  // The same day of the week, and still at 9.
  expect(of('The first candle').scheduledAt).toEqual(new Date(Date.UTC(year - 1, 10, 30 + 728, 8)))
  expect(of('The second candle').scheduledAt).toEqual(new Date(Date.UTC(year + 2, 11, 8, 8)))
  expect((await c.ok('posts.get', { id: first })).status).toBe('published')
  const log = await c.ok<any[]>('audit.list', { action: 'post.drafts' })
  expect(log.slice(0, 2).map((x) => x.summary)).toEqual([
    'Copied a post 7 days later',
    'Copied a post 728 days later',
  ])
  // Sent again after a lost answer, it is copied once.
  const input = { ids: [first], days: 735, key: 'the-same-key-as-before' }
  for (const _ of [1, 2]) await c.ok('posts.copyDays', input)
  expect(await c.ok('posts.list', { status: ['draft'], q: 'Advent' })).toHaveLength(3)
  expect((await c.ok('posts.copyDays', { ...input, days: 7 })).why).toEqual([
    'That time is in the past.',
  ])
  // One whose photo is not here says so, or the copy would go out without.
  const gone = await c.ok('posts.save', {
    channels: ['x'],
    text: 'Lost candle',
    note: 'With the carol',
    action: 'now',
  })
  await waitForPost(c, gone.id, 'published')
  const again = serverDb(s)
  again.run("UPDATE posts SET files_were = 'photo' WHERE id = ?", [gone.id])
  again.close()
  await c.ok('posts.copyDays', { ids: [gone.id], days: 9, key: 'another-key-for-this' })
  const [lost] = await c.ok('posts.list', { status: ['draft'], q: 'Lost candle' })
  expect(lost.note).toBe('With the carol\nIts photo is only on the channel it was on. Add it here.')
  await c.ok('settings.saveGeneral', { timezone: 'UTC' })
  await p.close()
})

test('words are found and replaced however their accents were typed', async () => {
  const c = await signIn(s, 'full', 'Quán')
  const post = { channels: ['bluesky'], text: 'Cà phê sữa đá', action: 'draft' }
  const { id } = await c.ok('posts.save', post)
  const find = 'Cà phê'.normalize('NFD')
  await c.ok('posts.replaceWords', { ids: [id], find, by: 'Trà'.normalize('NFD') })
  expect((await c.ok('posts.get', { id })).text).toBe('Trà sữa đá')
})

test('words typed on a phone are found and replaced in a post written on a computer', async () => {
  const c = await signIn(s, 'full', 'iPhone')
  const text = 'We\'re open ❤ "Soup" at nine'
  const { id } = await c.ok('posts.save', { channels: ['bluesky'], text, action: 'draft' })
  const found = async (q: string) =>
    (await c.ok<any[]>('posts.list', { q })).filter((p) => p.id === id).length
  expect(await Promise.all(['we’re', '❤️', '“soup”', 'where’s'].map(found))).toEqual([1, 1, 1, 0])
  await c.ok('posts.replaceWords', { ids: [id], find: 'we’re open', by: 'We’re closed' })
  await c.ok('posts.replaceWords', { ids: [id], find: '“soup”', by: '' })
  expect((await c.ok('posts.get', { id })).text).toBe('We’re closed ❤ at nine')
})
