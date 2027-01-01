// A link that shows a client or a sponsor how posts did, without signing in.
import { expect, test } from 'bun:test'

import {
  browser,
  errors,
  gone,
  login,
  openBrowser,
  s,
  see,
  shot,
  track,
  translatePage,
  up,
} from './browser'
import {
  client,
  connectAll,
  cutOff,
  mcpClient,
  serverDb,
  signIn,
  until,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

const keyOf = (link: string) => link.split('/p/')[1]
const anyone = () => client(s.base)

test('a client sees how the posts on their channels did, for any days, and nothing of the others', async () => {
  const c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
  await connectAll(c)
  const send = async (text: string, channels: string[], more = {}) => {
    const { id } = await c.ok('posts.save', { channels, text, action: 'now', ...more })
    return waitForPost(c, id, 'published')
  }
  const { id: photo } = await uploadPng(c, 'secret-name.png', 'Bread on a table')
  const bread = await send('Fresh bread', ['facebook', 'bluesky'], {
    media: [{ id: photo }],
    labels: ['Offers for later'],
  })
  await send('For someone else', ['x'])
  const group = await c.ok('groups.save', { name: 'Bakery', channels: ['facebook', 'bluesky'] })

  // Who writes to you is between you and them.
  for (const id of ['1', '2', '3'])
    serverDb(s).run(
      `INSERT INTO inbox (id, channel_id, remote_id, thread_key, author_name, text, created_at)
       VALUES (?1, 'bluesky', ?1, ?1, 'Regular Rita', 'Hi', ?2)`,
      [`rita${id}`, Date.now() - 3600_000],
    )

  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'write', 'Agency')
  await page.goto(s.base + 'analytics')
  await page.getByRole('button', { name: 'Bakery', exact: true }).click()
  await see(page.getByText('Regular Rita'))
  await page.getByRole('button', { name: 'Share', exact: true }).click()
  const sheet = page.getByRole('dialog', { name: 'Share these numbers of Bakery' })
  await see(sheet, 'Anyone with this link sees this page')
  await sheet.getByRole('button', { name: 'Make a link' }).click()
  const box = page.getByLabel('Link to share')
  await see(box)
  await shot(page, 'numbers-share')
  const link = await box.inputValue()

  // The same in a spreadsheet, which reads it again by itself.
  await sheet.getByText('Use them in Google Sheets or Excel').click()
  const cell = sheet.locator('.in-sheets code')
  await see(cell, `=IMPORTDATA("${link}.csv")`)
  await shot(page, 'numbers-in-sheets')
  const table = async (query = '') => {
    const res = await fetch(`${link}.csv${query}`)
    return { status: res.status, lines: (await res.text()).trim().split('\r\n') }
  }
  const { lines } = await table()
  expect(lines[0]).toBe(
    'Date,Channel,Account,Post,Link,Impressions,Engagements,Likes,Reposts,Replies,Saves,Clicks,Watched (seconds),Skipped (%)',
  )
  const posts = lines.slice(1).map((l) => l.split(','))
  expect(posts.map((p) => p[3])).toEqual(['Fresh bread', 'Fresh bread'])
  expect(new Set(posts.map((p) => p[1]))).toEqual(new Set(['Bluesky', 'Facebook']))
  expect((await table('?month=2026-01')).lines).toEqual([lines[0]])
  await sheet.getByRole('button', { name: 'Followers by day' }).click()
  await see(cell, `=IMPORTDATA("${link}.csv?of=followers")`)
  const fans = (await table('?of=followers')).lines
  expect(fans[0]).toBe('Date,Channel,Account,Followers')
  expect(fans.slice(1).join()).toMatch(/^\d{4}-\d\d-\d\d,(Facebook|Bluesky),.*,\d+$/)
  expect((await table('?days=5')).status).toBe(400)

  const guest = track(
    await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage(),
  )
  await guest.goto(link)
  await see(guest.getByRole('heading', { name: 'How posts did' }))
  await see(guest.getByText('On the channels for Bakery'))
  await see(guest.locator('.kpi').first(), '1')
  expect(await guest.getByText('Regular Rita').count()).toBe(0)
  // The post itself opens on the platform, with its photo beside it here.
  const post = guest.locator('.tops').getByRole('link', { name: 'Fresh bread' })
  expect(bread.targets.map((t: any) => t.remoteUrl)).toContain(await post.getAttribute('href'))
  await until(() =>
    guest
      .locator('.tops img.thumb')
      .evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0),
  )
  const said = await guest.locator('main').innerText()
  expect(said).not.toContain('someone else')
  expect(said).not.toContain('Offers for later')
  // Nothing to press that is not for them.
  for (const name of [/CSV/, /^Posting times/, /^Add my other/, /^Share/, 'All channels'])
    expect(await guest.getByRole('button', { name }).count()).toBe(0)
  await shot(guest, 'numbers-page')
  // Other days: a year ago nothing went out.
  await guest.getByRole('button', { name: 'Month', exact: true }).click()
  await see(guest.getByText('No published posts in this range.'))
  await guest.getByRole('button', { name: '7 days' }).click()
  await see(guest.locator('.tops'), 'Fresh bread')
  await guest.setViewportSize({ width: 320, height: 700 })
  expect(await cutOff(guest, 320)).toEqual([])
  await shot(guest, 'numbers-page-phone')

  // What the page is given has no more in it than it shows.
  const given = JSON.stringify(await anyone().ok('analytics.shared', { key: keyOf(link) }))
  for (const secret of ['Offers for later', 'someone else', 'secret-name', '"x"'])
    expect(given).not.toContain(secret)
  // A post without words is not named by its file, and its photo is one that went to them.
  const { id: other, path } = await uploadPng(c, 'other-secret.png', 'A cake')
  const wordless = await send('', ['facebook', 'x'], {
    media: [{ id: photo, skip: ['facebook'] }, { id: other }],
  })
  const { top } = await anyone().ok('analytics.shared', { key: keyOf(link) })
  expect(JSON.stringify(top)).not.toContain('secret')
  const shown = top.find((x: any) => x.postId === wordless.id)
  expect(shown.text).toBe('(no text)')
  expect(shown.file.path).toContain(path.split('/').at(-1))
  await c.ok('posts.remove', { id: wordless.id })
  // A chat it is sent in says what it is.
  const html = await (await anyone().fetch(new URL(link).pathname.slice(1))).text()
  expect(html).toContain('<meta property="og:title" content="How posts did for Bakery">')

  // It is the same link another day, until it is stopped.
  await page.reload()
  await page.getByRole('button', { name: 'Shared', exact: true }).click()
  await see(box)
  // An AI assistant gives you the same one.
  const { token } = await c.ok('tokens.create', { name: 'Planner', scope: 'write' })
  const ask = async (args: object) =>
    (await mcpClient(s.base, token)('tools/call', { name: 'share_preview', arguments: args })).body
      .result.content[0].text
  expect(await ask({ group: group.id, numbers: true })).toContain(link)
  expect(await ask({ id: bread.id, numbers: true })).toContain('Give either')
  expect(await box.inputValue()).toBe(link)
  // What you say of them stands above, for whoever opens it.
  await page.getByLabel('Words above the numbers').fill('A good month.\nMore bread in January.')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await until(async () => (await c.ok('state')).sharedReports[0].note.startsWith('A good month.'))
  await shot(page, 'numbers-share-note')
  await guest.reload()
  await see(guest.locator('.report-note'), 'More bread in January.')
  await guest.setViewportSize({ width: 390, height: 700 })
  await shot(guest, 'numbers-page-note')
  expect(await ask({ group: group.id, numbers: true, note: 'Bread did best.' })).toContain(link)
  await guest.reload()
  await see(guest.locator('.report-note'), 'Bread did best.')
  await ask({ group: group.id, numbers: true, note: '' })
  await guest.reload()
  await see(guest.locator('.tops'), 'Fresh bread')
  expect(await guest.locator('.report-note').count()).toBe(0)
  // It can be stopped on days without posts too.
  await sheet.getByRole('button', { name: 'Close' }).click()
  await page.getByRole('button', { name: 'Month', exact: true }).click()
  await see(page.getByText('No published posts on these channels in this range.'))
  await page.getByRole('button', { name: 'Shared', exact: true }).click()
  await page.getByRole('button', { name: 'Stop sharing' }).click()
  await gone(box)
  // Someone who has it open sees that when they come back to it a minute later.
  await guest.clock.setFixedTime(Date.now() + 60_000)
  await guest.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
  await see(guest.getByText('This link does not work any more.'))
  expect(await anyone().err('analytics.shared', { key: keyOf(link) })).toContain('any more')
  expect((await table()).status).toBe(404)
  const log = (await c.ok<any[]>('audit.list', { action: 'report.*' })).map((x) => x.summary)
  expect(log).toContain('Shared the numbers of Bakery')
  expect(log).toContain('Stopped sharing the numbers of Bakery')
  expect(log).toContain('Changed the words above the numbers of Bakery')
  await page.close()
  await guest.context().close()
  expect(errors).toEqual([])
})

test('a link to the numbers of every channel is no key to a plan, and costs you nothing on X', async () => {
  const c = await signIn(s, 'full', 'Phone')
  const group = await c.ok('groups.save', { name: 'Shoes', channels: ['x'] })
  const share = async (id: string) => keyOf((await c.ok('analytics.share', { id, on: true })).link)
  const [all, shoes] = [await share('all'), await share(group.id)]
  expect(await c.err('analytics.share', { id: 'nobody', on: true })).toContain('not found')
  // The numbers on X are old enough to be read again: only you do that, as it costs money.
  serverDb(s).run('UPDATE metrics SET fetched_at = fetched_at - 7200000')
  serverDb(s).run('DELETE FROM metrics WHERE channel_id = ?', ['x'])
  const reads = () => up.find((x) => x.method === 'GET' && x.path.endsWith('/tweets')).length
  const before = reads()
  const seen = await anyone().ok('analytics.shared', { key: all, days: 7 })
  expect(seen).toMatchObject({ name: null, kpis: { current: { posts: 2 } } })
  expect(await (await fetch(`${s.base}p/${all}.csv`)).text()).toContain('For someone else')
  expect(reads()).toBe(before)
  // It says that they are missing, not that nobody liked them.
  expect(seen.notRead).toEqual(['X'])

  for (const key of [
    all.replace('all', group.id),
    shoes.replace(group.id, 'all'),
    all.replace('report-', ''),
    `${all}0`,
  ]) {
    expect(await anyone().err('analytics.shared', { key })).toContain('any more')
    expect((await fetch(`${s.base}p/${key}.csv`)).ok).toBe(false)
  }
  expect(await anyone().err('posts.shared', { key: shoes })).toContain('any more')
  expect(await anyone().err('posts.shared', { key: shoes.replace('report-', 'plan-') })).toContain(
    'any more',
  )
  // Days that make no sense get an answer, not a fault.
  expect(
    await anyone().err('analytics.shared', { key: all, from: '2026-02-02', to: '2026-01-01' }),
  ).toContain('after the last')
  // With its group gone, the link is too.
  await c.ok('groups.remove', { id: group.id })
  expect(await anyone().err('analytics.shared', { key: shoes })).toContain('any more')
  expect((await c.ok('state')).sharedReports).toEqual([{ id: 'all', note: '' }])
})

test('they can let their browser translate the page: other days still show their own numbers', async () => {
  const c = await signIn(s, 'full', 'Desk')
  const { link } = await c.ok('analytics.share', { id: 'all', on: true })
  // One of the posts went out two weeks ago.
  const [old] = await c.ok<any[]>('posts.list', { q: 'Fresh bread' })
  serverDb(s).run(
    'UPDATE post_targets SET published_at = published_at - 1209600000 WHERE post_id = ?',
    [old.id],
  )
  const guest = track(
    await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage(),
  )
  await guest.goto(link)
  await see(guest.getByText('The newest posts on X are not counted yet.'))
  const count = guest.locator('.kpi-v').first()
  await see(count, '2')
  await translatePage(guest)
  await see(count, '~2')
  await guest.getByRole('button', { name: '~7 days' }).click()
  await see(count, '~1')
  await gone(guest.locator('.tops').getByText('Fresh bread'))
  await guest.getByRole('button', { name: '~30 days' }).click()
  await see(count, '~2')
  // The name of the month too.
  await guest.getByRole('button', { name: '~Month', exact: true }).click()
  const month = guest.locator('.an-month')
  const last = await month.innerText()
  await guest.getByRole('button', { name: 'Previous month' }).click()
  await until(async () => (await month.innerText()) !== last)
  await guest.context().close()
  expect(errors).toEqual([])
})

test('a photo posted without words keeps its name to itself in the table too', async () => {
  const c = await signIn(s, 'full', 'Camera')
  const { id: photo } = await uploadPng(c, 'secret-loaf.png', 'A loaf')
  const { id } = await c.ok('posts.save', {
    channels: ['facebook'],
    text: '',
    action: 'now',
    media: [{ id: photo }],
  })
  await waitForPost(c, id, 'published')
  const { link } = await c.ok('analytics.share', { id: 'all', on: true })
  const table = await (await fetch(`${link}.csv?days=7`)).text()
  expect(table).toContain('(no text)')
  expect(table).not.toContain('secret-loaf')
})
