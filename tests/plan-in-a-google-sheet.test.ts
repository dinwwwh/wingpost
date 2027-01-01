// You or your team plan in a Google Sheet: its rows become posts, and change with it.
import { beforeAll, expect, test } from 'bun:test'

import { browser, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, connectAll, serverDb, signIn, until } from './harness'

openBrowser()

let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  await c.ok('push.saveHook', { url: 'https://ntfy.push.example/plan' })
  await c.ok('push.changeHook', { hears: 'news' })
})
const SHEET = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'
const LINK = `https://docs.google.com/spreadsheets/d/${SHEET}/edit?gid=0#gid=0`
const fill = (...rows: string[]) => {
  up.state.sheets[`${SHEET}/export?format=csv&gid=0`] = rows.join('\r\n')
}
const posts = (): Promise<any[]> => c.ok('posts.list', {})
const of = async (text: string) => (await posts()).filter((p) => p.text === text)
const said = async () =>
  (await posts()).map((p): string => `${p.status}: ${p.text}`).toSorted((a, b) => (a < b ? -1 : 1))

/** What the phone was told. */
const pushed = () =>
  up
    .find((x) => x.host === 'ntfy.push.example')
    .map((x) => String.fromCharCode(...Object.values<number>(x.body)))
    .join('\n')

/** The ten minutes until the next look are over; waits until it is done. */
async function look() {
  const db = serverDb(s)
  db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'sheets' AND status = 'pending'")
  const next = db.query(
    "SELECT 1 FROM jobs WHERE kind = 'sheets' AND status = 'pending' AND run_at > ?",
  )
  await until(async () => !!next.get(Date.now()))
  db.close()
}

test('the rows of a followed sheet go out at their times, and follow what it says', async () => {
  const heads = 'Date,Channel,Caption,Status,Image'
  const menu = '2031-05-04 10:00,X,Winter menu,Approved,https://files.example/dot.png'
  const tea = '2031-05-05 10:00,Bluesky,Tea time,In review,'
  const old = '2020-05-05 10:00,X,Long ago,Approved,'
  fill(heads, menu, tea, ',,An idea,Approved,', old)
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'full', 'Notebook')
  await page.goto(`${s.base}/queue?filter=draft`)
  await page.getByRole('button', { name: 'Add from a spreadsheet' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Rows').fill(LINK)
  await dialog.getByRole('switch', { name: 'Follow this sheet' }).click()
  await dialog.getByRole('button', { name: 'Posts at their times' }).click()
  await shot(page, 'sheet-follow')
  await dialog.getByRole('button', { name: 'Follow', exact: true }).click()
  await see(page.locator('.toast').first(), 'Followed.')
  await gone(dialog)
  const first = ['draft: An idea', 'draft: Tea time', 'scheduled: Winter menu']
  await until(async () => (await said()).join() === first.join())
  const [out] = await of('Winter menu')
  expect(out).toMatchObject({ channels: ['x'], scheduledAt: new Date('2031-05-04T10:00:00Z') })
  expect(out.media).toHaveLength(1)
  const [idea] = await of('An idea')
  // Deleted here, it does not come back.
  await c.ok('posts.remove', { id: idea.id })

  // One is approved, one reworded, one is new, and one has the words of nothing else.
  fill(
    heads,
    menu.replace('Winter menu', 'Spring menu'),
    tea.replace('In review', '✅ Approved'),
    ',,An idea,Approved,',
    old,
    '2031-05-06 10:00,X,Quiz night,Approved,https://files.example/none.png',
    `2031-05-07 10:00,X,${'Far too long. '.repeat(5001)},Approved,`,
  )
  await look()
  const error = async () => (await c.ok('followedSheets.list'))[0].error
  expect(await error()).toStartWith('“Far too long.')
  // Without its picture it does not go out by itself.
  expect(await said()).toEqual([
    'draft: Quiz night',
    'scheduled: Spring menu',
    'scheduled: Tea time',
  ])
  expect((await of('Quiz night'))[0].note).toContain('https://files.example/none.png')
  const ids = async () => new Set((await posts()).map((p): string => p.id))
  const before = await ids()
  await look()
  expect(await ids()).toEqual(before)
  expect(await error()).toContain('did not become a post')

  // A sheet emptied by mistake takes nothing with it, and says so.
  fill(heads)
  await look()
  expect(await posts()).toHaveLength(3)
  await page.goto(`${s.base}/settings/planning`)
  await see(page.getByText('There are no posts in this sheet.'))
  await shot(page, 'sheet-followed')
  // A row taken out or cancelled takes its post with it.
  fill(heads, tea.replace('In review', 'Cancelled'), ',,An idea,Approved,')
  await page.getByRole('button', { name: 'Look now' }).click()
  await see(page.locator('.toast').first(), 'Up to date.')
  expect(await posts()).toEqual([])
  await gone(page.getByText('There are no posts in this sheet.'))
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await page.getByRole('button', { name: 'Click again to stop' }).click({ delay: 500 })
  await see(page.locator('.toast').first(), 'Followed no more.')
  expect(await c.ok('followedSheets.list')).toEqual([])
  const log = (await c.ok<any[]>('audit.list', {})).map((x) => x.summary)
  expect(log).toContain('Follows the Google Sheet Plan 2027: its rows go out at their times')
  expect(log).toContain('Stopped following the Google Sheet Plan 2027')
  await page.close()
})

test('as drafts, one you scheduled stays as it is when its row changes', async () => {
  fill('Date,Caption', '2031-06-04 10:00,Cake day', '2031-06-05 10:00,Bread day', ',Here before')
  await c.ok('posts.save', { channels: ['x'], text: 'Here before', action: 'draft' })
  const sheet = { link: LINK, channels: ['bluesky'], become: 'draft', dayFirst: false }
  await c.ok('followedSheets.add', sheet)
  expect(await c.err('followedSheets.add', sheet)).toContain('followed already')
  await until(async () => (await posts()).length === 3)
  // You have just asked for these.
  expect(pushed()).not.toContain('2 drafts')
  const [cake] = await of('Cake day')
  expect(cake).toMatchObject({ status: 'draft', channels: ['bluesky'] })
  await c.ok('posts.scheduleAll', { ids: [cake.id] })
  fill('Date,Caption', '2031-06-04 10:00,Pie day', '2031-06-05 10:00,Rye day', ',Here before')
  await look()
  expect(await said()).toEqual([
    'draft: Here before',
    'draft: Pie day',
    'draft: Rye day',
    'scheduled: Cake day',
  ])
  await until(async () => pushed().includes('Plan 2027 wrote 2 drafts'))
  // Nobody approved it in time: the draft stays, as its row makes no other now.
  const db = serverDb(s)
  const [pie] = await of('Pie day')
  db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [Date.now() - 2 * 3600_000, pie.id])
  db.close()
  fill('Date,Caption', '2020-06-04 10:00,Pie day!', '2031-06-05 10:00,Rye day', ',Here before')
  await look()
  expect(await of('Pie day')).toHaveLength(1)
  // Shared with nobody any more.
  delete up.state.sheets[`${SHEET}/export?format=csv&gid=0`]
  await look()
  expect((await c.ok('followedSheets.list'))[0].error).toContain('Google does not give this sheet')
  expect(await posts()).toHaveLength(4)
  expect(pushed()).not.toContain('could not be read')
  const later = serverDb(s)
  later.run(
    `UPDATE settings SET value = json_set(value, '$[0].badSince', 1000) WHERE key = 'sheets'`,
  )
  later.close()
  for (const _ of [1, 2]) await look()
  await until(async () => pushed().split('Plan 2027 could not be read for a day').length === 2)
  const other = { ...sheet, link: 'https://files.example/plan' }
  expect(await c.err('followedSheets.add', other)).toContain('not the link of a Google Sheet')
})

test('of a sheet with several tabs, the one you picked is followed', async () => {
  const id = '1ManyTabsManyTabsManyTabsManyTabs'
  const excel = `${id}/export?format=xlsx`
  up.state.sheets[excel] = Bun.file(`${import.meta.dir}/plan.xlsx`)
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'full', 'Tablet')
  await page.goto(`${s.base}/queue?filter=draft`)
  await page.getByRole('button', { name: 'Add from a spreadsheet' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Rows').fill(`https://docs.google.com/spreadsheets/d/${id}/edit`)
  await dialog.getByLabel('Tab', { exact: true }).selectOption('June')
  await dialog.getByRole('switch', { name: 'Follow this sheet' }).click()
  await dialog.getByRole('button', { name: 'Follow', exact: true }).click()
  await gone(dialog)
  await until(async () => (await of('Excel in June')).length === 1)
  expect((await posts()).filter((p) => p.text.startsWith('Excel'))).toHaveLength(1)
  const last = async () => (await c.ok('followedSheets.list')).at(-1)
  expect(await last()).toMatchObject({ title: 'Plan 2027, June', error: null })
  // The tab was deleted.
  up.state.sheets[`${id}/export?format=csv`] = 'Date,Caption\r\n2031-06-04 10:00,Other tab'
  delete up.state.sheets[excel]
  await look()
  expect((await last()).error).toBe('This sheet has no tab called June any more.')
  expect(await of('Excel in June')).toHaveLength(1)
  await page.close()
})
