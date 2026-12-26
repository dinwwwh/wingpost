// Posts already in the queue follow when a posting time or the time zone is changed.
import { expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track } from './browser'
import { connectAll, signIn, until } from './harness'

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

  const p = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(p, 'full', 'Desk')
  await p.getByRole('button', { name: /^Queue/ }).click()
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
  await see(times, '3 scheduled posts are still at an old posting time.')
  await shot(p, 'old-times')
  await times.getByRole('button', { name: 'Move them' }).click()
  await times.getByRole('button', { name: 'Click again to move 3 posts' }).click({ delay: 500 })
  await see(p.locator('.toast'), 'Moved 3 posts.')
  await until(async () => !(await times.innerText()).includes('old posting time'))

  const when = async (id: string) => (await c.ok('posts.get', { id })).scheduledAt
  expect(await when(first)).toEqual(at(3, '11:00'))
  expect(await when(second)).toEqual(at(5, '11:00'))
  expect(await when(page)).toEqual(at(4, '01:00'))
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
  await p.context().close()
})
