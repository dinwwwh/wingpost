// A post for several channels can go out on each at the next posting time of its own.
import { expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track } from './browser'
import { connectAll, connectTelegram, cutOff, signIn } from './harness'

openBrowser()

test('a post goes out on each channel at its own next posting time', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  await c.ok('settings.saveGeneral', { timezone: 'UTC' })
  for (const [id, times] of [
    ['x', ['09:00']],
    ['facebook', ['12:30']],
    ['bluesky', ['12:30']],
  ])
    await c.ok('channels.setPostingTimes', { id, times })
  const plan = async () =>
    (await c.ok('posts.list', {}))
      .map((p: any) => ({
        text: p.overrides.facebook ?? p.text,
        at: p.scheduledAt?.toISOString().slice(11, 16) ?? null,
        to: p.channels.toSorted(),
        status: p.status,
      }))
      .toSorted((a: any, b: any) => a.to.length - b.to.length)

  // One that is a draft already, with words of its own for Facebook.
  const draft = await c.ok('posts.save', {
    channels: ['x', 'facebook', 'bluesky'],
    text: 'Fresh bread',
    overrides: { facebook: 'Fresh bread, dear neighbours' },
    labels: ['Bakery'],
    action: 'draft',
  })
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'write', 'Desk')
  await page.goto(`${s.base}?post=${draft.id}`)
  const dialog = page.getByRole('dialog')
  const apart = dialog.getByRole('button', { name: 'Each channel at its own next time' })
  await see(apart, '')
  const line = dialog.locator('p').filter({ hasText: 'at its own next time' })
  await see(line, /X .*9:00 AM/)
  await see(line, /Facebook and Bluesky .*12:30 PM/)
  await shot(page, 'own-times')
  // Those with the same next time stay one post, so there is nothing to offer.
  await dialog.getByRole('button', { name: 'X', exact: true }).click()
  await gone(apart)
  await dialog.getByRole('button', { name: 'X', exact: true }).click()
  await page.setViewportSize({ width: 360, height: 740 })
  await apart.scrollIntoViewIfNeeded()
  expect(await cutOff(page, 360)).toEqual([])
  await shot(page, 'own-times-phone')
  await apart.click()
  await see(page.locator('.toast'), 'Scheduled as 2 posts')
  await gone(dialog)
  expect(await plan()).toEqual([
    { text: 'Fresh bread', at: '09:00', to: ['x'], status: 'scheduled' },
    {
      text: 'Fresh bread, dear neighbours',
      at: '12:30',
      to: ['bluesky', 'facebook'],
      status: 'scheduled',
    },
  ])
  const both = await c.ok('posts.list', {})
  expect(both.map((p: any) => p.labels)).toEqual([['Bakery'], ['Bakery']])
  // The draft is one of them.
  expect(both.map((p: any) => p.id)).toContain(draft.id)
  expect(errors).toEqual([])
  await page.close()
})

test('pressed again after a lost answer, no channel gets the post twice', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  for (const p of await c.ok('posts.list', {})) await c.ok('posts.remove', { id: p.id })
  const post = {
    channels: ['x', 'facebook', 'bluesky'],
    text: 'Once',
    action: 'queue',
    key: 'a-key-of-this-composer',
  }
  const times = (r: any) => r.posts.map((p: any) => [p.channels.join(), +p.scheduledAt])
  // Another one, sent the same way, stays as it is.
  const other = { ...post, text: 'Another', key: 'a-key-of-another-composer' }
  const before = times(await c.ok('posts.saveApart', other))
  const first = await c.ok('posts.saveApart', post)
  expect(first.posts).toHaveLength(2)
  expect(times(await c.ok('posts.saveApart', post))).toEqual(times(first))
  const others = (await c.ok('posts.list', {})).filter((p: any) => p.text === 'Another')
  expect(times({ posts: others }).toSorted()).toEqual(before.toSorted())
  for (const p of others) await c.ok('posts.remove', { id: p.id })
  // Changed before it was pressed again: the last press counts.
  const less = await c.ok('posts.saveApart', { ...post, channels: ['x'], text: 'Only on X' })
  expect(less.posts).toHaveLength(1)
  const left = await c.ok('posts.list', {})
  expect(left.map((p: any) => [p.text, p.channels.join()])).toEqual([['Only on X', 'x']])

  // One that cannot go out on some channel is not half saved.
  expect(
    await c.err('posts.saveApart', { ...post, key: undefined, text: 'Too long '.repeat(60) }),
  ).toContain('X')
  expect(await c.ok('posts.list', {})).toHaveLength(1)
  // Nor by someone who may only write drafts.
  const guest = await signIn(s, 'draft', 'Guest')
  expect(await guest.err('posts.saveApart', post)).toContain('403')
})

test('the first comment goes along to the channels that take one', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  for (const p of await c.ok('posts.list', {})) await c.ok('posts.remove', { id: p.id })
  await connectTelegram(c)
  await c.ok('channels.setPostingTimes', { id: 'telegram', times: ['20:00'] })
  const { posts } = await c.ok('posts.saveApart', {
    channels: ['x', 'telegram'],
    text: 'Fresh bread',
    firstComment: 'The recipe: https://example.com',
    action: 'queue',
  })
  const comments = Object.fromEntries(posts.map((p: any) => [p.channels.join(), p.firstComment]))
  expect(comments).toEqual({ x: 'The recipe: https://example.com', telegram: null })
})
