// A link, a date or a plan changed: all the posts still to go out can change at once.
import { expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import { connectAll, signIn, until, uploadPng, waitForPost } from './harness'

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
