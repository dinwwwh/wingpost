// You or your team plan in a spreadsheet, such as a Google Sheet, or in Notion or Airtable: its rows become posts, and change with it.
import { beforeAll, expect, test } from 'bun:test'
import { runInNewContext } from 'node:vm'

import { strToU8, unzipSync, zipSync } from 'fflate'
import { parse } from 'papaparse'

import { SHEET_SCRIPT } from '../src/app/plan/sheet-script'
import { browser, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, connectAll, PNG, serverDb, signIn, until } from './harness'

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
/** An Excel file with one sheet, as plain as can be. */
const excel = (tab: string, rows: (string | boolean)[][]) => {
  const cell = (v: string | boolean) =>
    typeof v === 'boolean'
      ? `<c t="b"><v>${+v}</v></c>`
      : `<c t="inlineStr"><is><t>${v}</t></is></c>`
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const files = {
    'xl/workbook.xml': `<workbook xmlns="${main}" xmlns:r="${rel}"><sheets><sheet name="${tab}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${main}"><sheetData>${rows
      .map(
        (r, y) =>
          `<row r="${y + 1}">${r.map((v, x) => cell(v).replace('<c', `<c r="${'ABCDEFGHI'[x]}${y + 1}"`)).join('')}</row>`,
      )
      .join('')}</sheetData></worksheet>`,
  }
  return zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])))
}
const byText = (a: string[], b: string[]) => byName(a[1], b[1])
const byName = (a: string, b: string) => (a < b ? -1 : 1)
const posts = (): Promise<any[]> => c.ok('posts.list', {})
const of = async (text: string) => (await posts()).filter((p) => p.text === text)
const said = async () =>
  (await posts()).map((p): string => `${p.status}: ${p.text}`).toSorted(byName)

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
  await page.getByRole('button', { name: 'Bring in a plan' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Your plan').fill(LINK)
  await dialog.getByRole('switch', { name: 'Follow this plan' }).click()
  await dialog.getByRole('button', { name: 'Posts at their times' }).click()
  await shot(page, 'sheet-follow')
  await dialog.getByRole('button', { name: 'Follow', exact: true }).click()
  await see(page.locator('.toast').first(), 'Followed.')
  await gone(dialog)
  // Approved without a time, it takes the next free one.
  const first = ['draft: Tea time', 'scheduled: An idea', 'scheduled: Winter menu']
  await until(async () => (await said()).join() === first.join())
  const [out] = await of('Winter menu')
  expect(out).toMatchObject({ channels: ['x'], scheduledAt: new Date('2031-05-04T10:00:00Z') })
  expect(out.media).toHaveLength(1)
  const [idea] = await of('An idea')
  // Deleted here, it does not come back.
  await c.ok('posts.remove', { id: idea.id })

  up.state.folders.half = [
    ['private', 'Mine.png', 'image/png'],
    ['shared1', 'Ours.png', 'image/png'],
  ]
  // One is approved, one reworded, one is new, and one has the words of nothing else.
  fill(
    heads,
    menu
      .replace('Winter menu', 'Spring menu')
      // A folder, with two photos in it.
      .replace('files.example/dot.png', 'drive.google.com/drive/folders/spring'),
    tea.replace('In review', '✅ Approved'),
    ',,An idea,Approved,',
    old,
    '2031-05-06 10:00,X,Quiz night,Approved,https://files.example/none.png https://drive.google.com/drive/folders/half',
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
  expect((await of('Spring menu'))[0].media).toMatchObject([
    { name: 'plain.png' },
    { name: 'Beach.png' },
  ])
  const [quiz] = await of('Quiz night')
  expect(quiz.note).toContain('https://files.example/none.png')
  // Of a folder, what can be had comes along.
  expect(quiz.note).toContain('/file/d/private')
  expect(quiz.media).toMatchObject([{ name: 'Beach.png' }])
  const ids = async () => new Set((await posts()).map((p): string => p.id))
  const before = await ids()
  await look()
  expect(await ids()).toEqual(before)
  expect(await error()).toContain('did not become a post')

  // A sheet emptied by mistake takes nothing with it, and says so. Nor does one that gets its posts
  // from another, while it cannot.
  fill('#REF!')
  await look()
  expect(await posts()).toHaveLength(3)
  expect(await error()).toContain('This plan shows “#REF!” where its posts should be.')
  fill(heads)
  await look()
  expect(await posts()).toHaveLength(3)
  await page.goto(`${s.base}/settings/planning`)
  await see(page.getByText('There are no posts in this plan.'))
  await shot(page, 'sheet-followed')
  // A row taken out or cancelled takes its post with it.
  fill(heads, tea.replace('In review', 'Cancelled'), ',,An idea,Approved,')
  await page.getByRole('button', { name: 'Look now' }).click()
  await see(page.locator('.toast').first(), 'Up to date.')
  expect(await posts()).toEqual([])
  await gone(page.getByText('There are no posts in this plan.'))
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await page.getByRole('button', { name: 'Click again to stop' }).click({ delay: 500 })
  await see(page.locator('.toast').first(), 'Followed no more.')
  expect(await c.ok('followedSheets.list')).toEqual([])
  const log = (await c.ok<any[]>('audit.list', {})).map((x) => x.summary)
  expect(log).toContain('Follows the plan Plan 2027: its rows go out at their times')
  expect(log).toContain('Stopped following the plan Plan 2027')
  await page.close()
})

test('what you did to a post here stays when someone changes its row', async () => {
  const heads = 'Date,Channel,Caption,Status,Image'
  const open = '2031-07-04 10:00,X,Open on Sunday,Approved,https://files.example/dot.png'
  const jam = '2031-07-05 10:00,X,Jam day,Approved,'
  const quiz = '2031-07-05 10:00,Bluesky,Quiz day,Approved,'
  fill(heads, open, jam, quiz)
  await c.ok('followedSheets.add', { link: LINK, channels: [], become: 'now', dayFirst: false })
  await until(async () => (await posts()).length === 3)
  const save = async (text: string, change: (p: any) => object) => {
    const [p] = await of(text)
    return c.ok('posts.save', { ...p, action: 'schedule', ...change(p) })
  }
  const [jams] = await of('Jam day')
  const mine = await save('Open on Sunday', (p) => ({
    overrides: { x: 'Open on Sunday, all day' },
    media: [{ id: p.media[0].id, alt: 'Our door' }],
  }))
  const now = async () => (await posts()).find((p) => p.id === mine.id)

  // A mistake is put right there, and two at the same time change places.
  const files = (await c.ok('media.list')).total
  fill(heads, open.replace('Sunday', 'Sundays'), jam.replace('Jam', 'Plum jam'), quiz)
  await look()
  expect(await now()).toMatchObject({
    text: 'Open on Sundays',
    overrides: { x: 'Open on Sunday, all day' },
    media: [{ alt: 'Our door' }],
    status: 'scheduled',
    note: 'You changed its text here. “Plan 2027” says now: Open on Sundays',
  })
  expect((await of('Plum jam day'))[0].id).toBe(jams.id)
  expect(await posts()).toHaveLength(3)
  // Its picture was here already.
  expect((await c.ok('media.list')).total).toBe(files)

  // Its words are changed here, and its time there; then its words there too.
  await save('Open on Sundays', () => ({ text: 'Open each Sunday', overrides: {}, note: null }))
  const later = open.replace('Sunday', 'Sundays').replace('10:00', '12:00')
  fill(heads, later, jam.replace('Jam', 'Plum jam'), quiz)
  await look()
  expect(await now()).toMatchObject({
    text: 'Open each Sunday',
    scheduledAt: new Date('2031-07-04T12:00:00Z'),
    note: null,
  })
  fill(heads, later.replace('Open', 'We open'), jam.replace('Jam', 'Plum jam'), quiz)
  await look()
  expect(await now()).toMatchObject({
    text: 'Open each Sunday',
    note: 'You changed its text here. “Plan 2027” says now: We open on Sundays',
    status: 'scheduled',
  })

  // A row that is taken out takes its post with it, but not your work.
  fill(heads, quiz)
  await look()
  expect(await said()).toEqual(['draft: Open each Sunday', 'scheduled: Quiz day'])

  // The post goes with its words to another day, and what is new on its day gets one of its own.
  const [quizzes] = await of('Quiz day')
  const rye = quiz.replace('Quiz', 'Rye')
  fill(heads, rye, quiz.replace('07-05', '07-06'))
  await look()
  expect((await of('Quiz day')).map((p) => p.id)).toEqual([quizzes.id])
  // Of two at the same time nobody can tell which became which: yours stays beside them.
  fill(heads, rye, rye.replace('Rye', 'Oat'))
  await look()
  await save('Oat day', () => ({ warning: 'Gluten' }))
  fill(heads, rye.replace('Rye', 'Bun'), rye.replace('Rye', 'Pie'))
  await look()
  expect(await said()).toEqual([
    'draft: Oat day',
    'draft: Open each Sunday',
    'scheduled: Bun day',
    'scheduled: Pie day',
  ])
  expect((await now()).note).toContain('Its row is not in “Plan 2027” any more.')
  await c.ok('followedSheets.remove', { id: (await c.ok('followedSheets.list'))[0].id })
  for (const p of await posts()) await c.ok('posts.remove', { id: p.id })
})

test('a plan that says only Monday is for the next one when it is added once, and has no days when it is followed', async () => {
  fill('Day,Channel,Caption', 'Monday 10:00,X,Start of the week', 'Wed,X,Middle of the week')
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'full', 'Days')
  await page.goto(`${s.base}/queue?filter=draft`)
  await page.getByRole('button', { name: 'Bring in a plan' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Your plan').fill(LINK)
  const found = dialog.getByRole('list', { name: 'Posts found' }).getByRole('listitem')
  await see(found.nth(0), /10:00 AMStart of the week/)
  const follow = dialog.getByRole('switch', { name: 'Follow this plan' })
  await follow.click()
  await see(found.nth(0), /^Start of the week|No time/)
  await follow.click()
  await dialog.getByRole('button', { name: 'Add 2 drafts' }).click()
  await gone(dialog)
  const days = (await posts()).map((p) => new Date(p.scheduledAt).getUTCDay())
  expect(days.toSorted((a, b) => a - b)).toEqual([1, 3])
  for (const p of await posts()) await c.ok('posts.remove', { id: p.id })
})

test('a changed row never makes more of its post than it says, nor puts a picture elsewhere', async () => {
  const at = 'files.example/plans/careful.csv'
  const follow = async (rows: string[], channels = ['x'], first = 1) => {
    up.state.sheets[at] = rows.join('\n')
    const sheet = { link: `https://${at}`, channels, become: 'now', dayFirst: false }
    await c.ok('followedSheets.add', sheet)
    await until(async () => (await posts()).length >= first)
  }
  const change = async (...rows: string[]) => {
    up.state.sheets[at] = rows.join('\n')
    await look()
  }
  const stop = async () => {
    await c.ok('followedSheets.remove', { id: (await c.ok('followedSheets.list')).at(-1).id })
    for (const p of await posts()) await c.ok('posts.remove', { id: p.id })
  }

  // An idea with no day, in a plan without a Status, stays one.
  const ideas = 'Date,Caption,Labels'
  await follow([ideas, ',An idea,old'])
  await change(ideas, ',An idea,new')
  expect((await of('An idea'))[0]).toMatchObject({ status: 'draft', labels: ['new'] })
  await stop()

  // What is out does not go out again when someone writes a note beside it.
  const noted = (note: string) => `,Only once,Approved,${note}`
  await follow(['Date,Caption,Status,Notes', noted('')])
  const its = serverDb(s)
  its.run("UPDATE posts SET status = 'published' WHERE id = ?", [(await of('Only once'))[0].id])
  its.run("UPDATE post_targets SET status = 'published'")
  its.close()
  for (const note of ['Went well', 'Went well!'])
    await change('Date,Caption,Status,Notes', noted(note))
  expect((await of('Only once')).map((p) => p.status)).toEqual(['published'])
  await stop()

  // Approved, and its day is taken out: it takes the next free time.
  const heads = 'Date,Channel,Caption,Status,Image,Facebook image'
  const row = (date: string, caption: string, more = ',') => `${date},X,${caption},Approved,${more}`
  await follow([heads, row('2031-11-04', 'Dated'), row('2031-11-05', 'Moved here')], [], 2)
  const [dated] = await of('Dated')
  await change(heads, row('', 'Dated'), row('2031-11-05', 'Moved here'))
  const [next] = await of('Dated')
  expect(next).toMatchObject({ id: dated.id, status: 'scheduled' })
  expect(+next.scheduledAt).toBeLessThan(+dated.scheduledAt)
  // There, it keeps that.
  await change(
    heads,
    row('', 'Dated', 'https://files.example/dot.png,'),
    row('2031-11-05', 'Moved here'),
  )
  expect((await of('Dated'))[0]).toMatchObject({
    id: dated.id,
    scheduledAt: next.scheduledAt,
    media: [{}],
  })
  // You moved one to Bluesky: a picture for Facebook alone does not go there.
  const [moved] = await of('Moved here')
  await c.ok('posts.save', { ...moved, channels: ['bluesky'], action: 'schedule' })
  await change(
    heads,
    row('', 'Dated', 'https://files.example/dot.png,'),
    row('2031-11-05', 'Moved here', ',https://files.example/dot.png').replace(',X,', ',Facebook,'),
  )
  expect((await of('Moved here'))[0]).toMatchObject({ channels: ['bluesky'], media: [] })
  await stop()

  // With another day and other words at once, it is known by most of its words.
  await follow(['Date,Caption', '2031-11-09,Come and taste our rye bread', ',An idea for May'])
  const [taste] = await of('Come and taste our rye bread')
  await c.ok('posts.save', { ...taste, warning: 'Gluten', action: 'schedule' })
  const [idea] = await of('An idea for May')
  await change('Date,Caption', '2031-11-10,Come and taste our new rye bread', ',An idea for June')
  expect((await posts()).map((p) => [p.id, p.text, p.warning]).toSorted(byText)).toEqual([
    [idea.id, 'An idea for June', null],
    [taste.id, 'Come and taste our new rye bread', 'Gluten'],
  ])
  await stop()

  // A reply that comes with a picture, beside one that you changed.
  const threads = 'Date,Caption,Thread 2,Thread 3,Thread 3 image'
  await follow([threads, '2031-11-06,Trip,Day one,,'])
  const [trip] = await of('Trip')
  await c.ok('posts.save', { ...trip, thread: ['My day one'], action: 'schedule' })
  await change(threads, '2031-11-06,Trip,Day one,Day two,https://files.example/dot.png')
  expect((await of('Trip'))[0]).toMatchObject({
    id: trip.id,
    thread: ['My day one', 'Day two'],
    media: [{ part: 2 }],
  })
  await stop()

  // A change in all of a long plan keeps each post, though it takes two looks.
  const long = (end = '') =>
    Array.from({ length: 103 }, (_, i) => `2031-12-${10 + (i % 20)},Number ${i} of many${end}`)
  await follow(['Date,Caption', ...long()], ['x'], 100)
  await look()
  const ids = new Set((await posts()).map((p) => p.id))
  expect(ids.size).toBe(103)
  await change('Labels,Date,Caption', ...long().map((r) => `tips,${r}`))
  await look()
  const all = await posts()
  expect(new Set(all.map((p) => p.id))).toEqual(ids)
  expect(all.every((p) => p.labels[0] === 'tips')).toBe(true)
  await stop()

  // Approved there, but you made it a draft again: it waits for you, with the new words.
  await follow(['Date,Caption,Status', '2031-11-11,Not so fast,Approved'])
  const [fast] = await of('Not so fast')
  await c.ok('posts.save', { ...fast, action: 'draft' })
  await change('Date,Caption,Status', '2031-11-11,Not so fast!,Approved')
  expect((await of('Not so fast!'))[0]).toMatchObject({ id: fast.id, status: 'draft' })
  await stop()

  // Followed since before Wingpost remembered what you changed.
  await follow(['Date,Caption', '2031-11-07,Edited before', '2031-11-08,As it came'], ['x'], 2)
  const [edited] = await of('Edited before')
  await c.ok('posts.save', { ...edited, warning: 'Nuts', action: 'schedule' })
  const db = serverDb(s)
  db.run(`UPDATE settings SET value = json_remove(value, '$[#-1].made') WHERE key = 'sheets'`)
  db.close()
  await change('Date,Caption', '2031-11-07,Edited there', '2031-11-08,Changed there')
  expect(await said()).toEqual([
    'draft: Edited before',
    'scheduled: Changed there',
    'scheduled: Edited there',
  ])
  await stop()
}, 90_000)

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
  // The other is the one you have, with its new words.
  await until(async () => pushed().includes('Plan 2027 wrote a draft'))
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
  expect(pushed()).not.toContain('needs a look')
  const later = serverDb(s)
  later.run(
    `UPDATE settings SET value = json_set(value, '$[0].badSince', 1000) WHERE key = 'sheets'`,
  )
  later.close()
  for (const _ of [1, 2]) await look()
  await until(async () => pushed().split('Plan 2027 needs a look').length === 2)
  const other = { ...sheet, link: 'https://files.example/plan' }
  expect(await c.err('followedSheets.add', other)).toContain('not the link of a plan')
})

test('a post that waits past its time, or failed, still does what its row says', async () => {
  const link = 'https://docs.google.com/spreadsheets/d/1PausedPausedPausedPausedPaused/edit?gid=0'
  const write = (...rows: string[]) => {
    up.state.sheets['1PausedPausedPausedPausedPaused/export?format=csv&gid=0'] = [
      'Date,Channel,Caption,Status',
      ...rows,
    ].join('\r\n')
  }
  const mine = async () => (await said()).filter((x) => x.includes('Soup'))
  const soon = new Date(Date.now() + 3600_000).toISOString()
  const cold = '2031-07-04 10:00,X,Soup cold,Approved'
  // The last row ends before its Status.
  write(`${soon},X,Soup hot,Approved`, cold, '2031-07-05 10:00,X,Soup of whom')
  await c.ok('settings.setQueuePaused', { paused: true })
  const sheet = { link, channels: [], become: 'now', dayFirst: false }
  await c.ok('followedSheets.add', sheet)
  const first = ['draft: Soup of whom', 'scheduled: Soup cold', 'scheduled: Soup hot']
  await until(async () => (await mine()).join() === first.join())
  // Two hours later.
  const past = new Date(Math.floor(Date.now() / 60_000 - 120) * 60_000)
  const db = serverDb(s)
  const [hot] = await of('Soup hot')
  db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [+past, hot.id])
  const [failed] = await of('Soup cold')
  db.run("UPDATE posts SET status = 'failed' WHERE id = ?", [failed.id])
  db.run("UPDATE post_targets SET status = 'failed' WHERE post_id = ?", [failed.id])
  db.close()
  write(`${past.toISOString()},X,Soup warm,Approved`, '2031-07-05 10:00,X,Soup of whom')
  await look()
  expect(await mine()).toEqual(['draft: Soup of whom', 'scheduled: Soup warm'])
  const { id } = (await c.ok('followedSheets.list')).at(-1)
  await c.ok('followedSheets.remove', { id })
  for (const p of await posts())
    if (p.text.includes('Soup')) await c.ok('posts.remove', { id: p.id })
  await c.ok('settings.setQueuePaused', { paused: false })
})

test('of a sheet with several tabs, the one you picked is followed', async () => {
  const id = '1ManyTabsManyTabsManyTabsManyTabs'
  const excel = `${id}/export?format=xlsx`
  up.state.sheets[excel] = Bun.file(`${import.meta.dir}/plan.xlsx`)
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'full', 'Tablet')
  await page.goto(`${s.base}/queue?filter=draft`)
  await page.getByRole('button', { name: 'Bring in a plan' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Your plan').fill(`https://docs.google.com/spreadsheets/d/${id}/edit`)
  await dialog.getByLabel('Tab', { exact: true }).selectOption('June')
  await dialog.getByRole('switch', { name: 'Follow this plan' }).click()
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
  expect((await last()).error).toBe('This plan has no tab called June any more.')
  expect(await of('Excel in June')).toHaveLength(1)
  await page.close()
})

test('a spreadsheet can be a file too, in your Nextcloud or on any site', async () => {
  const plan = Bun.file(`${import.meta.dir}/plan.xlsx`)
  const cloud = 'cloud.example/s/PlanPlanPlanPla'
  up.state.sheets[`${cloud}/download`] = plan
  up.state.sheets['files.example/plans/Week%201.csv'] =
    'Date;Caption\r\n2031-07-04 10:00;From a file'
  const from = async (link: string) =>
    (await c.ok<any[]>('posts.fromSheet', { link })).map((t) => t.name)
  expect(await from(`https://${cloud}`)).toEqual(['Read me', 'May', 'June', 'Empty'])
  const link = 'https://files.example/plans/Week%201.csv'
  await c.ok('followedSheets.add', { link, channels: ['x'], become: 'now', dayFirst: false })
  await until(async () => (await of('From a file')).length === 1)
  expect((await of('From a file'))[0].status).toBe('scheduled')
  const { title } = (await c.ok('followedSheets.list')).at(-1)
  expect(title).toBe('Week 1')
  // Held back past its time, and cancelled then: it does not go out, and is not lost either.
  const db = serverDb(s)
  db.run("UPDATE posts SET scheduled_at = ? WHERE text = 'From a file'", [
    Date.now() - 2 * 3600_000,
  ])
  db.close()
  up.state.sheets['files.example/plans/Week%201.csv'] = 'Date;Caption\r\n2031-07-05 10:00;Next'
  await look()
  expect((await of('From a file'))[0].status).toBe('draft')
  expect((await of('Next'))[0].status).toBe('scheduled')
  // Not one, and not there.
  up.state.sheets['files.example/plan.xlsx'] = 'PK, but no Excel file'
  const wrong = (link: string) => c.err('posts.fromSheet', { link })
  expect(await wrong('https://files.example/plan.xlsx')).toContain('cannot read this file')
  // In letters that only a person's own computer can tell.
  up.state.sheets['files.example/old.csv'] = new Blob([
    Buffer.from('Date;Caption\r\n2031-07-06;Café', 'latin1'),
  ])
  expect(await wrong('https://files.example/old.csv')).toContain('“CSV UTF-8”')
  expect(await wrong('https://cloud.example/s/NotSharedAtAll1')).toContain('It opens a page')
})

test('a plan in Notion is followed like a sheet, with what you wrote in each page', async () => {
  const id = (n: number) => String(n).padStart(32, '0')
  const words = (plain_text: string) => [{ plain_text }]
  const row = (n: number, title: string, status: string, start: string | null, more = {}) => ({
    object: 'page',
    id: id(n),
    last_edited_time: new Date().toISOString(),
    properties: {
      'Due': { type: 'date', date: { start: '2031-08-01' } },
      'Name': { type: 'title', title: words(title) },
      'Publish date': { type: 'date', date: start && { start } },
      'Platforms': { type: 'multi_select', multi_select: [{ name: 'X' }, { name: 'Bluesky' }] },
      'Stage': { type: 'status', status: { name: status } },
      'Editor': { type: 'people', people: [] },
      ...more,
    },
  })
  let signed = 0
  // Its links work for an hour, and are others each time.
  const file = () =>
    `https://files.example/dot.png?X-Amz-Date=${++signed}&X-Amz-Signature=${signed}`
  const caption = { Caption: { type: 'rich_text', rich_text: words('Said in the column') } }
  const creative = {
    'Creative brief': {
      type: 'files',
      files: [{ file: { url: file() } }, { external: { url: file() } }],
    },
  }
  let rows = [
    row(1, 'Loaf post', 'Ready', '2031-08-04T10:00:00.000+02:00'),
    row(2, 'Notes inside', 'In progress', '2031-08-05', { ...caption, ...creative }),
    row(3, 'Only a title', 'Ready', null),
    row(4, 'Was out', 'Published', '2031-08-06'),
  ]
  const said = (type: string, text = '', more = {}, as = {}) => ({
    id: `${type} ${text}`,
    type,
    [type]: { rich_text: text ? [{ plain_text: text, ...as }] : [], ...more },
  })
  const pages: Record<string, () => object[]> = {
    [id(1)]: () => [
      {
        type: 'heading_2',
        heading_2: {
          rich_text: [
            { plain_text: 'Fresh ' },
            { plain_text: 'bread ', annotations: { bold: true } },
            { plain_text: 'not ', annotations: { strikethrough: true } },
            { plain_text: 'here', href: 'https://bakery.com/here' },
          ],
        },
      },
      said(
        'paragraph',
        'Costs 5 * 2 [not 9].\nSee https://bakery.com/a',
        {},
        { href: 'https://bakery.com/a' },
      ),
      said('image', '', { file: { url: file() }, caption: words('A loaf') }),
      said('bulleted_list_item', 'rye'),
      said('bulleted_list_item', 'wheat'),
      said('table_of_contents'),
      { ...said('callout', 'Come'), id: 'callout', has_children: true },
      said('divider'),
      said('numbered_list_item', 'The second part'),
      said('paragraph'),
    ],
    callout: () => [
      said('bookmark', '', { url: 'https://bakery.com/map' }),
      said('video', '', { external: { url: 'https://youtu.be/loaf1234567' } }),
    ],
    [id(2)]: () => [said('paragraph', 'Ask Ann for the photo')],
    [id(3)]: () => [said('paragraph')],
  }
  const plan = {
    id: id(9),
    title: words('Content plan'),
    data_sources: [{ id: 's1', name: 'Posts' }],
  }
  up.state.notion = (path, body) => {
    const [what, which] = path.split('/')
    // The link is of the page that the database stands on.
    if (path === `blocks/${id(8)}/children`)
      return {
        results: [
          { id: 'p', type: 'paragraph' },
          { id: id(9), type: 'child_database' },
        ],
      }
    if (path === `databases/${id(9)}`) return plan
    if (what === 'blocks') return pages[which] && { results: pages[which]() }
    if (what !== 'data_sources') return undefined
    return body.start_cursor
      ? { results: rows.slice(2), has_more: false }
      : { results: rows.slice(0, 2), has_more: true, next_cursor: 'more' }
  }
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'full', 'Desk')
  await page.goto(`${s.base}/queue?filter=draft`)
  await page.getByRole('button', { name: 'Bring in a plan' }).click()
  const dialog = page.getByRole('dialog')
  const link = `https://app.notion.com/p/team/Marketing-${id(8)}?source=copy_link`
  await dialog.getByLabel('Your plan').fill(link)
  await shot(page, 'notion-key')
  await dialog.getByLabel('Your Notion key').fill('wrong')
  await dialog.getByRole('button', { name: 'Get the posts' }).click()
  await see(page.locator('.toast').first(), 'Notion does not know this key.')
  await dialog.getByLabel('Your Notion key').fill('ntn_key')
  await dialog.getByRole('button', { name: 'Get the posts' }).click()
  await see(dialog.getByText('Said in the column'))
  await dialog.getByRole('switch', { name: 'Follow this plan' }).click()
  await dialog.getByRole('button', { name: 'Posts at their times' }).click()
  await shot(page, 'notion-follow')
  await dialog.getByRole('button', { name: 'Follow', exact: true }).click()
  await gone(dialog)
  const mine = async () => (await posts()).filter((p) => p.channels.length === 2)
  await until(async () => (await mine()).length === 3)
  const [bread] = (await mine()).filter((p) => p.thread.length)
  expect(bread).toMatchObject({
    status: 'scheduled',
    scheduledAt: new Date('2031-08-04T08:00:00Z'),
    text: [
      '## Fresh **bread** [here](https://bakery.com/here)',
      'Costs 5 * 2 [not 9].\nSee https://bakery.com/a',
      '- rye\n- wheat',
      'Come',
      'https://bakery.com/map',
      'https://youtu.be/loaf1234567',
    ].join('\n\n'),
    thread: ['1. The second part'],
  })
  expect(bread.media).toMatchObject([{ alt: 'A loaf' }])
  const [column] = await of('Said in the column')
  expect(column.media).toHaveLength(2)
  expect(column.scheduledAt).toEqual(new Date('2031-08-05T09:00:00Z'))
  expect((await of('Only a title'))[0].status).toBe('scheduled')

  // The links of its files are new each time: that changes nothing.
  const ids = async () => (await mine()).map((p): string => p.id).toSorted()
  const before = await ids()
  rows = rows.map((r) => ({ ...r, last_edited_time: '2031-01-01T00:00:00.000Z' }))
  await look()
  expect(await ids()).toEqual(before)
  rows = rows.slice(1)
  await look()
  expect(await mine()).toHaveLength(2)

  // Once its post is out, the row says so, with its link.
  const db = serverDb(s)
  const [title] = await of('Only a title')
  db.run("UPDATE posts SET status = 'published' WHERE id = ?", [title.id])
  db.run(
    "UPDATE post_targets SET status = 'published', remote_url = 'https://x.com/a/1' WHERE post_id = ?",
    [title.id],
  )
  const set: object[] = []
  const rest = up.state.notion
  up.state.notion = (path, body) => {
    if (path !== `pages/${id(3)}`)
      return path === 'data_sources/s1'
        ? {
            properties: {
              Stage: { status: { options: [{ name: 'Ready' }, { name: '🎉 Live' }] } },
            },
          }
        : rest(path, body)
    if (body) set.push(body)
    return {
      parent: { data_source_id: 's1' },
      properties: { ...rows[1].properties, 'Post link': { type: 'url', url: null } },
    }
  }
  for (const _ of [1, 2]) await look()
  expect(set).toEqual([
    {
      properties: {
        'Stage': { status: { name: '🎉 Live' } },
        'Post link': { url: 'https://x.com/a/1' },
      },
    },
  ])
  db.close()

  // Read only in part, it changes nothing either.
  const whole = up.state.notion
  up.state.notion = (path, body) => (body?.start_cursor ? undefined : whole(path, body))
  await look()
  expect((await c.ok('followedSheets.list')).at(-1).error).toContain('object_not_found')
  expect(await mine()).toHaveLength(2)
  up.state.notion = whole

  // The key is shown to nobody, and a new one takes its place when it has ended.
  up.state.notionKey = 'ntn_new'
  await look()
  const list = await c.ok('followedSheets.list')
  const its = list.at(-1)
  expect(its.title).toBe('Content plan')
  expect(its.error).toContain('Notion does not know this key.')
  const sheet = { link, tab: 'Posts', channels: [], become: 'now', dayFirst: false }
  expect(await c.err('followedSheets.add', sheet)).toContain('Paste your Notion key.')
  await c.ok('followedSheets.add', { ...sheet, key: 'ntn_new' })
  const now = async () => (await c.ok('followedSheets.list')).at(-1)
  await until(async () => (await now()).error === null)
  expect(await ids()).toHaveLength(2)
  expect(JSON.stringify([list, await c.ok('audit.list', {}), await c.ok('state')])).not.toContain(
    'ntn_',
  )
  // One who is not let in.
  up.state.notion = () => undefined
  expect(await c.err('posts.fromSheet', { link, key: 'ntn_new' })).toContain(
    'press ••• › Connections',
  )
  await c.ok('followedSheets.remove', { id: its.id })
  const after = serverDb(s)
  expect(after.query("SELECT 1 FROM secrets WHERE name LIKE 'sheet:%'").all()).toEqual([])
  after.close()
  await page.close()
})

test('a page in Notion keeps its lines, lists, quotes and links', async () => {
  const link = `https://www.notion.so/${'a'.repeat(32)}?v=${'b'.repeat(32)}`
  const words = (plain_text: string, annotations = {}) => ({ plain_text, annotations })
  const block = (type: string, ...rich_text: object[]) => ({ type, [type]: { rich_text } })
  const text = (x: string) => block('paragraph', words(x))
  let n = 0
  up.fail['api.notion.com/v1/databases'] = { status: 429, body: {}, times: 1 }
  const read = async (properties: object, ...blocks: object[]) => {
    const row = { object: 'page', id: `page${++n}`, last_edited_time: '', properties }
    up.state.notion = (path) => {
      if (path.startsWith('databases/'))
        return { title: [], data_sources: [{ id: 's', name: 'Plan' }] }
      return { results: path.startsWith('data_sources/') ? [row] : blocks }
    }
    const [tab] = await c.ok<{ csv: string }[]>('posts.fromSheet', { link, key: 'ntn_new' })
    const [heads, ...rows] = parse<string[]>(tab.csv).data
    return Object.fromEntries(heads.map((h, i) => [h, rows[0][i]]))
  }
  const name = { Name: { type: 'title', title: [words('A title')] } }
  // With a line left empty, the others are close to each other.
  const spaced = await read(
    name,
    text('One'),
    text('Two'),
    block('paragraph'),
    block('paragraph'),
    block('paragraph'),
    block('paragraph', words('Three', { bold: true, italic: true })),
    block('paragraph'),
  )
  // Told to wait, it asked again.
  expect(up.find((x) => x.path.includes(`databases/${'a'.repeat(32)}`))).toHaveLength(2)
  expect(spaced.Caption).toBe('One\nTwo\n\n**_Three_**')
  const all = await read(
    name,
    text('One'),
    block('numbered_list_item', words('first')),
    block('numbered_list_item', words('second')),
    block('quote', words('Said\ntwice')),
    block('code', words('a * b')),
    block('numbered_list_item', words('again')),
    block('paragraph', words('run()', { code: true })),
    { type: 'image', image: { external: { url: 'https://files.example/a' } } },
    { type: 'video', video: { external: { url: 'https://files.example/a.mp4?x=1' } } },
    { type: 'divider', divider: {} },
    { type: 'divider', divider: {} },
  )
  expect(all.Caption).toBe(
    'One\n\n1. first\n2. second\n\n> Said\n> twice\n\n```\na * b\n```\n\n1. again\n\n`run()`',
  )
  expect(all['media in it']).toBe('https://files.example/a\nhttps://files.example/a.mp4?x=1')
  expect(Object.keys(all)).not.toContain('Thread 2')
  const cells = await read({
    ...name,
    'Created': { type: 'formula', formula: { type: 'date', date: { start: '2031-01-01' } } },
    'Mood': { type: 'formula', formula: { type: 'string', string: 'Happy' } },
    'Part': { type: 'formula', formula: { type: 'number', number: 0 } },
    'X': { type: 'checkbox', checkbox: true },
    'Bluesky': { type: 'checkbox', checkbox: false },
    'Cover': { type: 'files', files: [{ external: { url: 'https://files.example/c.png' } }] },
    'Alt text': { type: 'rich_text', rich_text: [words('A cat')] },
    'Filmed': { type: 'date', date: { start: '2031-02-01' } },
    'Shoot day': { type: 'date', date: { start: '2031-01-01' } },
  })
  expect(cells).toEqual({
    'Caption': 'A title',
    'Date': '2031-02-01',
    'Mood': 'Happy',
    'Part': '0',
    'X': 'Yes',
    'Bluesky': '',
    'Alt text': 'A cat',
    'Its row there': expect.any(String),
  })
})

test('a row in Notion may say where it goes by a page of another database', async () => {
  const title = (words: string) => ({ Name: { type: 'title', title: [{ plain_text: words }] } })
  const row = {
    object: 'page',
    id: 'linked',
    last_edited_time: '',
    properties: {
      ...title('Goes by a page'),
      Channels: { type: 'relation', relation: [{ id: 'one' }, { id: 'two' }] },
      // Not shown to the key, and no reason to stop.
      Campaign: { type: 'relation', relation: [{ id: 'hidden' }] },
      Editor: { type: 'relation', relation: [{ id: 'ann' }] },
    },
  }
  const pages: Record<string, string> = { one: 'Bluesky' }
  up.state.notion = (path) => {
    const [what, id] = path.split('/')
    if (what === 'pages') return id in pages ? { properties: title(pages[id]) } : undefined
    if (what === 'databases') return { title: [], data_sources: [{ id: 's', name: 'Plan' }] }
    return { results: what === 'data_sources' ? [row] : [] }
  }
  const link = `https://www.notion.so/${'d'.repeat(32)}`
  const sheet = { link, channels: ['x'], become: 'draft', dayFirst: false, key: 'ntn_new' }
  // Else it would go to other channels than it says.
  expect(await c.err('followedSheets.add', sheet)).toContain('what “Channels” leads to')
  pages.two = 'Facebook'
  await c.ok('followedSheets.add', sheet)
  await until(async () => (await of('Goes by a page')).length === 1)
  expect((await of('Goes by a page'))[0].channels.toSorted()).toEqual(['bluesky', 'facebook'])
  expect(up.find((x) => x.path.endsWith('/pages/ann'))).toEqual([])
})

test('a plan in Airtable is followed too, and its rows say when their posts are out', async () => {
  const id = (kind: string, name: string) => kind + name.padEnd(14, '0')
  const base = id('app', 'Base')
  const plan = id('tbl', 'Plan')
  const places = id('tbl', 'Places')
  const field = (name: string, type: string, options = {}) => ({ id: name, name, type, options })
  const status = { choices: ['Idea', 'Approved', 'Posted "live"'].map((name) => ({ name })) }
  const fields = [
    field('Topic', 'singleLineText'),
    field('Words', 'multilineText'),
    field('Channel', 'multipleRecordLinks', { linkedTableId: places }),
    field('Publish date', 'dateTime'),
    field('Status', 'singleSelect', status),
    field('Designs', 'multipleAttachments'),
    field('Cover', 'multipleAttachments'),
    field('Made', 'createdTime'),
    field('Owner', 'singleCollaborator'),
    field('Live link', 'url'),
    field('Our page', 'url'),
    field('Posted', 'checkbox'),
    field('Checked', 'checkbox'),
    field('Newsletter', 'singleSelect', { choices: [{ name: 'Sent' }] }),
    field('Mood by AI', 'aiText'),
    field('Budget', 'currency'),
  ]
  const tables = [
    { id: plan, name: 'Our posts', primaryFieldId: 'Topic', fields },
    { id: places, name: 'Places', primaryFieldId: 'Name', fields: [field('Name', 'formula')] },
  ]
  let signed = 0
  // Its links work for two hours, and are others each time.
  const file = (id: string) => ({
    id,
    filename: 'loaf.png',
    url: `https://v5.airtableusercontent.com/v3/u/${++signed}/loaf`,
  })
  const row = (n: string, words: string, state: string, more = {}) => ({
    id: id('rec', n),
    createdTime: '2026-01-01T00:00:00.000Z',
    fields: {
      'Topic': `Topic ${n}`,
      'Words': words,
      'Status': state,
      'Publish date': '2031-11-03T08:00:00.000Z',
      'Made': '2026-01-01T00:00:00.000Z',
      'Owner': { id: 'usr1', email: 'ann@bakery.com', name: 'Ann' },
      ...more,
    },
  })
  const on = { Channel: [id('rec', 'X'), id('rec', 'Blue')] }
  let rows = () => [
    row('1', 'Kept in a table', 'Approved', {
      ...on,
      Designs: [file('att1'), file('att9')],
      Cover: [file('c')],
    }),
    row('2', 'Still only an idea', 'Idea', on),
  ]
  const set: object[] = []
  up.state.airtable = (path, fields) => {
    if (path === `meta/bases/${base}/tables`) return { tables }
    if (fields) set.push({ path, fields })
    if (path.startsWith(`${base}/${plan}/`)) return rows()[0]
    if (path === `${base}/${places}`)
      return {
        records: [
          { id: id('rec', 'X'), fields: { Name: 'X' } },
          { id: id('rec', 'Blue'), fields: { Name: 'Bluesky' } },
        ],
      }
    return path === `${base}/${plan}` ? { records: rows() } : undefined
  }
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'full', 'Tablet')
  await page.goto(`${s.base}/queue?filter=draft`)
  await page.getByRole('button', { name: 'Bring in a plan' }).click()
  const dialog = page.getByRole('dialog')
  // What others were sent is not the table itself.
  await dialog.getByLabel('Your plan').fill(`https://airtable.com/${base}/shrSharedByAnn001`)
  await see(page.locator('.toast').first(), 'Open the table itself in Airtable')
  const view = id('viw', 'Mine')
  const link = `https://airtable.com/${base}/${plan}/${view}?blocks=hide`
  await dialog.getByLabel('Your plan').fill(link)
  await shot(page, 'airtable-token')
  await dialog.getByLabel('Your Airtable token').fill('wrong')
  await dialog.getByRole('button', { name: 'Get the posts' }).click()
  await see(page.getByText('Airtable does not know this token.'))
  await dialog.getByLabel('Your Airtable token').fill('pat_key')
  await dialog.getByRole('button', { name: 'Get the posts' }).click()
  await see(dialog.getByText('Kept in a table'))
  await dialog.getByRole('switch', { name: 'Follow this plan' }).click()
  await dialog.getByRole('button', { name: 'Posts at their times' }).click()
  await dialog.getByRole('button', { name: 'Follow', exact: true }).click()
  await gone(dialog)
  await until(async () => (await of('Kept in a table')).length === 1)
  const [first] = await of('Kept in a table')
  expect(first).toMatchObject({
    status: 'scheduled',
    scheduledAt: new Date('2031-11-03T08:00:00Z'),
  })
  expect(first.channels.toSorted()).toEqual(['bluesky', 'x'])
  expect(first.media).toHaveLength(2)
  expect((await of('Still only an idea'))[0].status).toBe('draft')

  const key = 'pat_key'
  // What its cells say, over several pages of rows and after being told to wait.
  const whole = up.state.airtable
  up.state.airtable = (path, fields) => {
    const more = path === `${base}/${plan}` && !up.find((x) => x.query.offset === 'next').length
    return { ...whole(path, fields), ...(more && { offset: 'next' }) }
  }
  const mood = { state: 'generated', value: 'Happy', isStale: false }
  const all = rows
  rows = () => [row('3', 'Cells', 'Idea', { 'Mood by AI': mood, 'Budget': 12.5, 'Checked': true })]
  up.fail[`api.airtable.com/v0/${base}/${plan}`] = {
    status: 429,
    headers: { 'retry-after': '1' },
    body: { error: { type: 'RATE_LIMIT_REACHED' } },
    times: 1,
  }
  const [tab] = await c.ok<{ csv: string }[]>('posts.fromSheet', { link, key })
  const [heads, ...lines] = parse<string[]>(tab.csv).data
  expect(lines).toHaveLength(2)
  expect(Object.fromEntries(heads.map((h, i) => [h, lines[1][i]]))).toEqual({
    'Topic': 'Topic 3',
    'Words': 'Cells',
    'Channel': '',
    'Publish date': '2031-11-03T08:00:00.000Z',
    'Status': 'Idea',
    'Media (Designs)': '',
    'Live link': '',
    'Our page': '',
    'Posted': '',
    'Checked': 'Yes',
    'Newsletter': '',
    'Mood by AI': 'Happy',
    'Budget': '12.5',
    'Its row there': id('rec', '3'),
  })
  rows = all
  up.state.airtable = whole

  // It asks for the rows of that view that may still go out, as each hundred is a request.
  const asked = () => up.find((x) => x.path === `/v0/${base}/${plan}`)
  expect(asked().at(-1)!.query).toMatchObject({
    view,
    filterByFormula:
      'AND({Status}!="Posted \\"live\\"",NOT({Posted}),NOT(AND(IF({Publish date},IS_BEFORE({Publish date},DATEADD(TODAY(),-30,"days")),0))))',
  })
  // The free plan of Airtable allows few requests: it looks once an hour, or when you ask it to.
  const before = asked().length
  await look()
  expect(asked()).toHaveLength(before)
  const its = (await c.ok('followedSheets.list')).at(-1)
  expect(its.title).toBe('Our posts')
  await c.ok('followedSheets.look', { id: its.id })
  expect(asked()).toHaveLength(before + 1)
  expect((await of('Kept in a table')).map((p) => p.id)).toEqual([first.id])
  // A column it asks for got another name, which Airtable says with an error.
  const date = fields.find((f) => f.name === 'Publish date')!
  date.name = 'Goes out on'
  up.fail[`/v0/${base}/${plan}`] = {
    status: 422,
    body: { error: { type: 'INVALID_FILTER_BY_FORMULA', message: 'Unknown field names' } },
    times: 1,
  }
  await c.ok('followedSheets.look', { id: its.id })
  expect(asked().at(-1)!.query.filterByFormula).toContain('{Goes out on}')
  date.name = 'Publish date'
  // Another file in the row, and a column that is new.
  const was = rows
  rows = () => [
    row('1', 'Kept in a table', 'Approved', {
      ...on,
      'Designs': [file('att2')],
      'First comment': 'Said below',
    }),
    was()[1],
  ]
  fields.push(field('First comment', 'singleLineText'))
  await c.ok('followedSheets.look', { id: its.id })
  const [second] = await of('Kept in a table')
  expect(second.id).toBe(first.id)
  expect(second.media[0].id).not.toBe(first.media[0].id)
  expect(second.firstComment).toBe('Said below')

  const db = serverDb(s)
  db.run("UPDATE posts SET status = 'published' WHERE id = ?", [second.id])
  db.run(
    "UPDATE post_targets SET status = 'published', remote_url = 'https://x.com/a/2' WHERE post_id = ?",
    [second.id],
  )
  db.close()
  for (const _ of [1, 2]) await c.ok('followedSheets.look', { id: its.id })
  expect(set).toEqual([
    {
      path: `${base}/${plan}/${id('rec', '1')}`,
      fields: { 'Status': 'Posted "live"', 'Live link': 'https://x.com/a/2', 'Posted': true },
    },
  ])

  // All of them out is not an empty table.
  const some = up.state.airtable
  let asks = 0
  up.state.airtable = (path, fields) =>
    path === `${base}/${plan}`
      ? { records: ++asks % 2 ? [] : [row('1', 'Kept in a table', 'Posted "live"')] }
      : some(path, fields)
  await c.ok('followedSheets.look', { id: its.id })
  expect(await of('Still only an idea')).toEqual([])

  up.fail[`api.airtable.com/v0/${base}`] = {
    status: 429,
    body: { errors: [{ error: 'PUBLIC_API_BILLING_LIMIT_EXCEEDED' }] },
  }
  expect(await c.err('followedSheets.look', { id: its.id })).toContain(
    'no more requests this month',
  )
  up.clear()
  up.state.airtable = () => undefined
  const other = link.replace(base, id('app', 'Other'))
  expect(await c.err('posts.fromSheet', { link: other, key: 'pat_key' })).toContain(
    'add this base under Access',
  )
  expect(await c.err('posts.fromSheet', { link })).toContain('Paste your Airtable token.')
  const shown = [await c.ok('followedSheets.list'), await c.ok('audit.list', {})]
  expect(JSON.stringify(shown)).not.toContain('pat_')
  await c.ok('followedSheets.remove', { id: its.id })
})

test('a sheet that is not shared is read through a script in it, which marks the rows that are out', async () => {
  const photo = 'https://drive.google.com/file/d/1SoupSoupSoupSoupSoup/view'
  const rows: (string | boolean)[][] = [
    ['Our plan for winter'],
    [],
    ['Date', 'Channel', 'Caption', 'Status', 'Posted', 'Live link', 'Notes', 'Photo', 'Mood'],
    ['2031-06-01 10:00', 'X', 'Soup is back', 'Live on X', true, 'https://x.com/old', ''],
    ['2031-06-09 10:00', 'X', 'Soup is back', 'Ready', false, '', 'Post'],
    ['2031-06-02 10:00', 'X', 'Soup is back', 'Ready', false, '', 'again', photo, ''],
    ['2031-06-03 10:00', 'X', 'Soup', 'Ready', false, '', ''],
  ]
  // What Google gives a script: run as it is copied.
  const range = (y: number, x: number) => ({
    // Its list only warns of other words, so it would take them.
    getDataValidation: () => x === 4 && { getCriteriaValues: () => [['Ready', 'Posted'], true] },
    setValue(words: string) {
      rows[y - 1][x - 1] = words
    },
  })
  const book = {
    getId: () => 'privateSheet',
    getName: () => 'Winter',
    getSheetByName: (name: string) => name === 'Plan' && { getRange: range },
    createTextFinder: (words: string) => ({
      findNext: () => rows.flat().find((v) => `${v}`.includes(words)),
    }),
  }
  const { doGet, doPost } = runInNewContext(`${SHEET_SCRIPT}; ({ doGet, doPost })`, {
    SpreadsheetApp: { getActiveSpreadsheet: () => book, flush: () => {} },
    ContentService: { createTextOutput: (text: string) => text },
    ScriptApp: { getOAuthToken: () => 'mine' },
    UrlFetchApp: {
      fetch: (url: string, { headers }: { headers: object }) => {
        expect(url).toBe('https://docs.google.com/spreadsheets/d/privateSheet/export?format=xlsx')
        expect({ ...headers }).toEqual({ Authorization: 'Bearer mine' })
        return { getContent: () => excel('Plan', rows) }
      },
    },
    DriveApp: {
      getFileById: () => ({
        getBlob: () => ({
          getName: () => 'súp.png',
          getContentType: () => 'image/png',
          getBytes: () => PNG,
        }),
      }),
    },
    Utilities: { base64Encode: (bytes: Uint8Array) => bytes.toBase64() },
  })
  let isAway = true
  up.state.script = (body, file) => {
    if (!body) return doGet({ parameter: { file } })
    if (!isAway) return doPost({ postData: { contents: body } })
    isAway = false
    return '<title>Error</title>'
  }

  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'full', 'Cellar')
  await page.goto(`${s.base}/queue?filter=draft`)
  await page.getByRole('button', { name: 'Bring in a plan' }).click()
  const dialog = page.getByRole('dialog')
  // It is not shared with everyone.
  const own = 'https://docs.google.com/spreadsheets/d/1PrivatePrivatePrivate/edit'
  await dialog.getByLabel('Your plan').fill(own)
  await see(dialog.getByRole('button', { name: 'Copy the script' }))
  await shot(page, 'sheet-script')
  const app = `https://script.google.com/macros/s/AKfycb${'x'.repeat(40)}/exec`
  await dialog.getByLabel('Your plan').fill(app)
  await see(dialog.getByText('Soup is back'))
  await dialog.getByRole('switch', { name: 'Follow this plan' }).click()
  await dialog.getByRole('button', { name: 'Posts at their times' }).click()
  await dialog.getByRole('button', { name: 'Follow', exact: true }).click()
  await gone(dialog)
  await until(async () => (await of('Soup')).length === 1)
  // The one further down comes first, with the same words.
  const first = (await of('Soup is back')).find(
    (p) => +new Date(p.scheduledAt) < Date.UTC(2031, 5, 8),
  )!
  expect(first.status).toBe('scheduled')
  expect(first.media).toMatchObject([{ name: 'súp.png' }])
  const its = (await c.ok('followedSheets.list')).at(-1)
  expect(its).toMatchObject({ title: 'Winter', link: null })

  const isOut = (id: string) => {
    const db = serverDb(s)
    db.run("UPDATE posts SET status = 'published' WHERE id = ?", [id])
    db.run(
      "UPDATE post_targets SET status = 'published', remote_url = 'https://x.com/a/9' WHERE post_id = ?",
      [id],
    )
    db.close()
  }
  isOut(first.id)
  // Someone put a row above it meanwhile.
  rows.splice(3, 0, ['2031-05-30 10:00', 'X', 'Bread', 'Idea', false, '', ''])
  for (const _ of [1, 2]) await c.ok('followedSheets.look', { id: its.id })
  expect(isAway).toBe(false)
  expect(rows[6]).toEqual([
    '2031-06-02 10:00',
    'X',
    'Soup is back',
    'Posted',
    true,
    'https://x.com/a/9',
    'again',
    photo,
    '',
  ])
  expect(rows[4][3]).toBe('Live on X')
  expect(rows[5][3]).toBe('Ready')
  expect(rows[7].slice(2)).toEqual(['Soup', 'Ready', false, '', ''])
  // A thread, all in one cell.
  rows.push(['2031-06-04 10:00', 'X', '1/ Hot soup\n2/ Cold soup', 'Ready', false, '', ''])
  await c.ok('followedSheets.look', { id: its.id })
  const [thread] = await of('1/ Hot soup')
  expect(thread.thread).toEqual(['2/ Cold soup'])
  isOut(thread.id)
  await c.ok('followedSheets.look', { id: its.id })
  expect(rows[8].slice(3, 6)).toEqual(['Posted', true, 'https://x.com/a/9'])

  const shown = [its, await c.ok('audit.list', {})]
  expect(JSON.stringify(shown)).not.toContain('AKfycb')
  await c.ok('followedSheets.remove', { id: its.id })
  up.state.script = () => '<title>Sign in</title>'
  expect(await c.err('posts.fromSheet', { link: app })).toContain('does not answer')
})

test('a private board in Trello is followed too, and a card is ticked off once its post is out', async () => {
  const card = (id: string, name: string, idList: string, more = {}) => ({
    id,
    name,
    desc: '',
    due: '2031-12-03T08:00:00.000Z',
    dueComplete: false,
    closed: false,
    isTemplate: false,
    idList,
    labels: [{ name: 'Bluesky' }, { name: 'Autumn' }],
    customFieldItems: [],
    attachments: [],
    ...more,
  })
  const photo = 'https://trello.com/1/cards/c1/attachments/a1/download/oven.png'
  const list = (name: string) => ({ id: name, name, closed: false })
  const lists = [list('Ideas'), list('Ready'), list('Published 🎉')]
  let cards = [
    card('c1', 'The oven', 'Ready', {
      desc: 'Our oven is a hundred\n\n[https://bakery.com](https://bakery.com "smartCard-inline")',
      attachments: [{ url: photo }, { url: 'https://docs.google.com/document/d/1' }],
    }),
    card('c2', 'Maybe a party', 'Ideas'),
    card('c3', 'Was in May', 'Ready', { dueComplete: true }),
    card('c4', 'Out long ago', 'Published 🎉'),
    card('c5', 'Not for long', 'Ready'),
  ]
  const set: object[] = []
  const attached = [{ url: photo }]
  up.state.trello = (path, body) => {
    if (body) {
      set.push({ path, ...body })
      return {}
    }
    if (path === 'boards/aB3dE6gH/lists') return lists
    if (path.endsWith('/attachments')) return attached
    return path === 'boards/aB3dE6gH' ? { name: 'Our cards', lists, cards } : undefined
  }
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'full', 'Kitchen')
  await page.goto(`${s.base}/queue?filter=draft`)
  await page.getByRole('button', { name: 'Bring in a plan' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Your plan').fill('https://trello.com/b/aB3dE6gH/our-cards')
  await see(dialog.getByText('This board is private'))
  await dialog.getByLabel('Your Trello key').fill('ab12'.repeat(8))
  expect(await dialog.getByRole('link', { name: 'let Wingpost in' }).getAttribute('href')).toBe(
    `https://trello.com/1/authorize?expiration=never&scope=read%2Cwrite&response_type=token&name=Wingpost&key=${'ab12'.repeat(8)}`,
  )
  await shot(page, 'trello-key')
  await dialog.getByLabel('Your Trello token').fill('wrong')
  await dialog.getByRole('button', { name: 'Get the posts' }).click()
  await see(page.getByText('Trello does not show this board to your key.'))
  await dialog.getByLabel('Your Trello token').fill('ATTA_token')
  await dialog.getByRole('button', { name: 'Get the posts' }).click()
  await see(dialog.getByText('Our oven is a hundred'))
  await dialog.getByRole('switch', { name: 'Follow this plan' }).click()
  await dialog.getByRole('button', { name: 'Posts at their times' }).click()
  await shot(page, 'trello-follow')
  await dialog.getByRole('button', { name: 'Follow', exact: true }).click()
  await gone(dialog)
  const text = 'Our oven is a hundred\n\nhttps://bakery.com'
  await until(async () => (await of('Maybe a party')).length === 1)
  const [first] = await of(text)
  expect(first).toMatchObject({
    status: 'scheduled',
    scheduledAt: new Date('2031-12-03T08:00:00Z'),
    channels: ['bluesky'],
    labels: ['Autumn'],
  })
  expect(first.media).toHaveLength(1)
  expect((await of('Maybe a party'))[0].status).toBe('draft')
  expect([...(await of('Was in May')), ...(await of('Out long ago'))]).toEqual([])

  // Nothing changed there, and then the idea is moved.
  const its = (await c.ok('followedSheets.list')).at(-1)
  expect(its.title).toBe('Our cards')
  await c.ok('followedSheets.look', { id: its.id })
  expect((await of(text)).map((p) => p.id)).toEqual([first.id])
  cards = cards.with(1, card('c2', 'Maybe a party', 'Ready'))
  await c.ok('followedSheets.look', { id: its.id })
  expect((await of('Maybe a party')).map((p) => p.status)).toEqual(['scheduled'])

  const publishedAt = async (words: string, link: string) => {
    const [{ id }] = await of(words)
    const db = serverDb(s)
    db.run("UPDATE posts SET status = 'published' WHERE id = ?", [id])
    db.run("UPDATE post_targets SET status = 'published', remote_url = ? WHERE post_id = ?", [
      link,
      id,
    ])
    db.close()
  }
  await publishedAt(text, 'https://bsky.app/a/3')
  for (const _ of [1, 2]) await c.ok('followedSheets.look', { id: its.id })
  expect(set).toEqual([
    { path: 'cards/c1/attachments', url: 'https://bsky.app/a/3' },
    { path: 'cards/c1', dueComplete: true, idList: 'Published 🎉' },
  ])
  // One that someone has given its link by hand does not get it again.
  attached.push({ url: 'https://bsky.app/a/4' })
  await publishedAt('Maybe a party', 'https://bsky.app/a/4')
  await c.ok('followedSheets.look', { id: its.id })
  expect(set.slice(2)).toEqual([{ path: 'cards/c2', dueComplete: true, idList: 'Published 🎉' }])
  // All of them done.
  expect(await of('Not for long')).toHaveLength(1)
  cards = []
  await c.ok('followedSheets.look', { id: its.id })
  expect(await of('Not for long')).toEqual([])
  const shown = [await c.ok('followedSheets.list'), await c.ok('audit.list', {})]
  expect(JSON.stringify(shown)).not.toMatch(/ATTA_|ab12/)
  await c.ok('followedSheets.remove', { id: its.id })
  up.state.trello = () => undefined
})

test('a plan kept in a calendar is followed too: each event with words is a post at its time', async () => {
  const event = (uid: string, title: string, at: string, ...more: string[]) =>
    ['BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${title}`, `DTSTART${at}`, ...more, 'END:VEVENT'].join(
      '\r\n',
    )
  const soon = new Date(Date.now() + 86400_000 * 30).toISOString().slice(0, 10)
  const day = soon.replaceAll('-', '')
  const calendar = (...events: string[]) => {
    up.state.feeds['/secret-key/basic.ics'] = [
      'BEGIN:VCALENDAR',
      'X-WR-CALNAME:Our socials',
      ...events,
      'END:VCALENDAR',
    ].join('\r\n')
  }
  const others = [
    event('dentist', 'Dentist', `:${day}T100000Z`),
    event('maybe', 'X | Maybe', `:${day}T110000Z`, 'STATUS:TENTATIVE', 'DESCRIPTION:Not sure yet'),
    event('old', 'X: Long ago', ':20260101T100000Z', 'DESCRIPTION:Was last year'),
  ]
  const bake = (words: string, hour: string) =>
    event(
      'bake',
      '[Bluesky + X] Bake sale',
      `;TZID=Asia/Saigon:${day}T${hour}0000`,
      `DESCRIPTION:${words}`,
      'ATTACH;FILENAME=a.png;FMTTYPE=image/png:https://files.example/dot.png',
      'ATTACH;FILENAME=Notes;FMTTYPE=application/pdf:https://files.example/n.pdf',
      'CATEGORIES:Autumn',
    )
  calendar(
    bake('Fresh &amp\\; warm<br>See <a href="https://bakery.com">our page</a>', '17'),
    ...others,
  )
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'full', 'Wall')
  await page.goto(`${s.base}/queue?filter=draft`)
  await page.getByRole('button', { name: 'Bring in a plan' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Your plan').fill('https://files.example/secret-key/basic.ics')
  await see(dialog.getByText('Dentist'))
  await dialog.getByRole('switch', { name: 'Follow this plan' }).click()
  await dialog.getByRole('button', { name: 'Posts at their times' }).click()
  await see(dialog.getByText('goes out when it begins'))
  await shot(page, 'calendar-plan')
  await dialog.getByRole('button', { name: 'Follow', exact: true }).click()
  await gone(dialog)
  const text = 'Fresh & warm\nSee [our page](https://bakery.com)'
  await until(async () => (await of('Dentist')).length === 1)
  const [first] = await of(text)
  expect(first).toMatchObject({
    status: 'scheduled',
    scheduledAt: new Date(`${soon}T10:00:00Z`),
    labels: ['Autumn'],
  })
  expect(first.channels.toSorted()).toEqual(['bluesky', 'x'])
  expect(first.media).toHaveLength(1)
  const states = [...(await of('Dentist')), ...(await of('Not sure yet'))].map((p) => p.status)
  expect(states).toEqual(['draft', 'draft'])
  expect(await of('Was last year')).toEqual([])

  // Moved to another hour there.
  calendar(bake('All is fresh', '19'), ...others)
  const its = (await c.ok('followedSheets.list')).at(-1)
  expect(its).toMatchObject({ title: 'Our socials', link: null })
  await c.ok('followedSheets.look', { id: its.id })
  expect(await of(text)).toEqual([])
  expect((await of('All is fresh')).map((p) => p.scheduledAt)).toEqual([
    new Date(`${soon}T12:00:00Z`),
  ])
  // Nothing more is planned there.
  calendar()
  await c.ok('followedSheets.look', { id: its.id })
  expect([...(await of('All is fresh')), ...(await of('Dentist'))]).toEqual([])
  await page.goto(`${s.base}/settings/planning`)
  await see(page.getByText('Calendar. Its events go out at their times.'))
  const shown = [its, await c.ok('audit.list', {})]
  expect(JSON.stringify(shown)).not.toContain('secret-key')
  await c.ok('followedSheets.remove', { id: its.id })

  // One that comes again each week is there for the next 60 days, and another further ahead too.
  const on = (days: number) => new Date(Date.now() + 86400_000 * days).toISOString().slice(0, 10)
  const at = (days: number) => `:${on(days).replaceAll('-', '')}T100000Z`
  calendar(
    event('weekly', 'X: Bread day', at(-9), 'RRULE:FREQ=WEEKLY', 'DESCRIPTION:Bread day!'),
    event('party', 'X: Party', at(90), 'DESCRIPTION:Party!'),
    event('words', '', at(3), 'DESCRIPTION:Only words'),
    event('long', 'X: Our story', at(4), `DESCRIPTION:Long ${'ago '.repeat(40_000)}`),
  )
  const [{ csv }] = await c.ok('posts.fromSheet', {
    link: 'https://files.example/secret-key/basic.ics',
  })
  const rows = parse<Record<string, string>>(csv, { header: true }).data
  const days = (text: string) => rows.filter((r) => r.Text === text).map((r) => r.Date.slice(0, 10))
  expect(days('Bread day!')).toEqual([5, 12, 19, 26, 33, 40, 47, 54].map(on))
  expect(days('Party!')).toEqual([on(90)])
  expect(days('Only words')).toEqual([on(3)])
  // Too long for a post, so it was cut.
  expect(rows.filter((r) => r.Status === 'Draft').map((r) => r.Text.slice(0, 8))).toEqual([
    'Long ago',
  ])
})

test('the posts of a tab named after a network go there', async () => {
  const row = (id: string, title: string) => ({
    object: 'page',
    id,
    last_edited_time: '',
    properties: { Name: { type: 'title', title: [{ plain_text: title }] } },
  })
  up.state.notion = (path) => {
    if (path.startsWith('databases/'))
      return {
        title: [{ plain_text: 'Plan' }],
        data_sources: ['Facebook posts', 'Ideas'].map((name) => ({ id: name, name })),
      }
    if (path.startsWith('data_sources/'))
      return { results: [row(path, `In ${decodeURI(path.split('/')[1])}`)] }
    return { results: [] }
  }
  const link = `https://www.notion.so/${'c'.repeat(32)}`
  const sheet = { link, channels: ['x'], become: 'draft', dayFirst: false, key: 'ntn_new' }
  for (const tab of ['Facebook posts', 'Ideas']) await c.ok('followedSheets.add', { ...sheet, tab })
  const on = async (text: string) => (await of(text)).map((p) => p.channels)
  await until(async () => (await on('In Ideas')).length === 1)
  expect(await on('In Ideas')).toEqual([['x']])
  await until(async () => (await on('In Facebook posts')).length === 1)
  expect(await on('In Facebook posts')).toEqual([['facebook']])
})

test('a plan laid out like the templates of others is read: heads each week, days a photo is due', async () => {
  const follow = async (id: string, ...rows: string[]) => {
    const long = id.repeat(4)
    up.state.sheets[`${long}/export?format=csv&gid=0`] = rows.join('\r\n')
    const link = `https://docs.google.com/spreadsheets/d/${long}/edit?gid=0`
    await c.ok('followedSheets.add', { link, channels: [], become: 'draft', dayFirst: false })
  }
  const on = async (text: string) => (await of(text)).map((p) => [p.channels, p.scheduledAt])
  // Semrush: the heads of the second week are not quite those of the first.
  await follow(
    'weeksweeks',
    'Week 1,,,,,,',
    'Channel,Status,Date,Time (GMT),Copy,Visual Type,Visual (Drive Link)',
    'Twitter,Draft,2031-09-01,08:00,First week,Photo,https://files.example/dot.png',
    'Week 2,,,,,,',
    'Channel,,Date,Time (GMT),Copy,Visual Type,Image/Video',
    'Facebook,Draft,2031-09-08,08:00,Second week,Photo,',
  )
  await until(async () => (await of('Second week')).length === 1)
  expect(await on('First week')).toEqual([[['x'], new Date('2031-09-01T08:00:00Z')]])
  expect((await of('First week'))[0].media).toHaveLength(1)
  expect(await on('Second week')).toEqual([[['facebook'], new Date('2031-09-08T08:00:00Z')]])
  expect(await of('Copy')).toEqual([])
  // The column with the networks has a name of its own.
  await follow(
    'ownnames12',
    'Goes live on,Date,Caption',
    '"X, Facebook",2031-09-20,Own names',
    ',,No place',
  )
  await until(async () => (await of('Own names')).length === 1)
  expect((await of('Own names'))[0].channels.toSorted()).toEqual(['facebook', 'x'])
  // No column says that it has the words: the longest has them.
  await follow(
    'ideasideas',
    'Ideation,,,Execution,,',
    'Post Idea,Creative Description,Design Due Date,Platform,Publish Date,Status',
    'Earth Day,Our best loaf on the longest day of spring,2031-09-10,X,2031-09-15,Review',
    'Bread day,A loaf without a day yet,2031-09-11,X,TBD,Review',
  )
  const words = 'Our best loaf on the longest day of spring'
  await until(async () => (await of(words)).length === 1)
  expect(await on(words)).toEqual([[['x'], new Date('2031-09-15T09:00:00Z')]])
  expect((await on('A loaf without a day yet'))[0][1]).toBeNull()
  expect(await of('Creative Description')).toEqual([])
  await follow(
    'longerlong',
    'Idea,Day,Hashtags,First comment',
    'Short words,2031-10-20,a b,The longest of them all is the first comment',
  )
  await until(async () => (await of('Short words\n\n#a #b')).length === 1)
  // What a plan is about is a label here, in as many columns as it has.
  await follow(
    'aboutabout',
    'Campaign,Caption,Content Pillar,Link to assets',
    'Spring,About bread,"Tips, Spring",https://files.example/dot.png',
  )
  await until(async () => (await of('About bread')).length === 1)
  expect((await of('About bread'))[0]).toMatchObject({
    labels: ['Spring', 'Tips'],
    media: [{ kind: 'image' }],
  })
  // What looks like one of these, and is not.
  await follow(
    'rolesroles',
    'Caption,Labels,Due Date,Publishing Status',
    'A label,Facebook,2031-09-25,Draft',
    'Caption,,,',
  )
  await until(async () => (await of('A label')).length === 1)
  expect(await on('A label')).toEqual([[[], new Date('2031-09-25T09:00:00Z')]])
  expect(await of('Caption')).toHaveLength(1)
  await follow(
    'ticksticks',
    'Date,Topic,X,Facebook',
    '2031-10-15,Spring launch,yes,n/a',
    '2031-10-16,Autumn launch,yes,n/a',
  )
  await until(async () => (await of('Autumn launch')).length === 1)
  expect(await on('Spring launch')).toEqual([[['x'], new Date('2031-10-15T09:00:00Z')]])
})

test('a row that cannot go out as it is becomes a draft that says why, and your phone hears of it', async () => {
  const at = 'files.example/plans/not-ready.csv'
  const HEADS = 'Date,Channel,Caption,Status'
  const long = `Too long ${'for it '.repeat(60)}`.trim()
  up.state.sheets[at] = [
    HEADS,
    `2031-08-01 10:00,Bluesky,${long},Approved`,
    '2031-08-02 10:00,Bluesky and X,Fits on both,Approved',
    '2031-08-03 10:00,The shop,Goes nowhere,Approved',
    '2031-08-03 11:00,Bluesky and TikTok,Partly here,Approved',
    '2031-08-03 12:00,Friends and X,To a group,Approved',
    '2031-08-04 10:00,X,Not approved yet,Draft',
  ].join('\n')
  await c.ok('groups.save', { name: 'Friends and X', channels: ['bluesky'] })
  const before = pushed().length
  await c.ok('followedSheets.add', {
    link: `https://${at}`,
    channels: [],
    become: 'now',
    dayFirst: false,
  })
  await until(async () => (await of('Not approved yet')).length === 1)
  const told = async (text: string) => {
    const [p] = await of(text)
    return [p.status, p.channels.toSorted(), p.note]
  }
  const [status, , note] = await told(long)
  expect(status).toBe('draft')
  expect(note).toContain('It did not go out by itself. ')
  expect(note).toContain('Bluesky')
  expect(await told('Fits on both')).toEqual(['scheduled', ['bluesky', 'x'], null])
  expect(await told('Goes nowhere')).toEqual(['draft', [], 'No channel here is called “The shop”.'])
  expect(await told('Partly here')).toEqual([
    'scheduled',
    ['bluesky'],
    'No channel here is called “TikTok”.',
  ])
  expect(await told('To a group')).toEqual(['scheduled', ['bluesky'], null])
  expect(await told('Not approved yet')).toEqual(['draft', ['x'], null])
  await until(async () => pushed().slice(before).includes('2 drafts'))
  const page = track(await browser.newPage({ viewport: { width: 390, height: 800 } }))
  await login(page, 'full', 'Pocket')
  await page.goto(`${s.base}/queue?filter=draft`)
  await see(page.getByText('No channel here is called “The shop”.'))
  await shot(page, 'why-a-draft')
  await page.close()
  // One added just before its time, read just after it, still goes out. Not to a channel turned off.
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
  await c.ok('channels.setEnabled', { id: 'x', enabled: false })
  up.state.sheets[at] = [
    HEADS,
    `${ago(5)},Bluesky,Just in time,Approved`,
    `${ago(90)},Bluesky,Far too late,Approved`,
    '2031-08-05 10:00,X,To one that is off,Approved',
  ].join('\n')
  await look()
  await until(async () => (await of('Just in time'))[0]?.status === 'published')
  expect(await of('Far too late')).toEqual([])
  expect(await told('To one that is off')).toEqual(['draft', [], 'No channel here is called “X”.'])
  await c.ok('channels.setEnabled', { id: 'x', enabled: true })
  // A time or day nobody can tell holds even an approved one back.
  up.state.sheets[at] = [
    'Date,Time,Channel,Caption,Status',
    '6. August 2031,2.30pm,Bluesky,In the afternoon,Approved',
    'mercredi 6 août 2031,,Bluesky,In French,Approved',
    '2031-08-06,TBD,Bluesky,Nobody knows when,Approved',
    'After the fair,10:00,Bluesky,Nobody knows the day,Approved',
    '2031-08-07,,Bluesky,Good to go,Good to go',
    ...['Ready for review', 'Approved?', 'Approved - do not post yet', 'Sent to client'].map(
      (status) => `2031-08-07,,Bluesky,${status},${status}`,
    ),
  ].join('\n')
  await look()
  await until(async () => (await of('Sent to client')).length === 1)
  expect((await of('In the afternoon'))[0]).toMatchObject({
    status: 'scheduled',
    scheduledAt: new Date('2031-08-06T14:30:00Z'),
  })
  expect((await of('In French'))[0].scheduledAt).toEqual(new Date('2031-08-06T09:00:00Z'))
  // Said with a doubt, it is not approved.
  expect((await told('Good to go'))[0]).toBe('scheduled')
  for (const status of [
    'Ready for review',
    'Approved?',
    'Approved - do not post yet',
    'Sent to client',
  ])
    expect(await told(status)).toEqual(['draft', ['bluesky'], null])
  const untold = (what: string) => `Nobody can tell its time from “${what}”.`
  expect(await told('Nobody knows when')).toEqual(['draft', ['bluesky'], untold('TBD')])
  expect(await told('Nobody knows the day')).toEqual([
    'draft',
    ['bluesky'],
    untold('After the fair'),
  ])
})

test('the cards of a Trello board become drafts, less those that are done', async () => {
  const label = (name: string) => ({ id: name, name, color: 'green' })
  const card = (name: string, more = {}) => ({
    name,
    desc: '',
    due: null,
    dueComplete: false,
    closed: false,
    isTemplate: false,
    idList: 'next',
    labels: [] as object[],
    attachments: [] as object[],
    ...more,
  })
  const board = {
    name: 'Content',
    customFields: [{ options: [{ id: 'b', value: { text: 'Facebook' } }] }, { type: 'checkbox' }],
    lists: [
      { id: 'next', name: 'Next week', closed: false },
      { id: 'bs', name: 'Bluesky posts', closed: false },
      { id: 'out', name: 'Published', closed: false },
      { id: 'old', name: 'Last year', closed: true },
    ],
    cards: [
      card('Rye teaser', {
        desc: 'Rye \\[new\\] from a **board**\n\nCome by [https://bakery.com/rye](https://bakery.com/rye "smartCard-inline")',
        due: '2031-10-02T07:30:00.000Z',
        labels: [label('Instagram'), label('Bluesky'), label('Spring'), label('')],
        attachments: [
          { url: 'https://files.example/dot.png', name: 'dot.png' },
          { url: 'https://docs.google.com/document/d/1', name: 'Brief' },
        ],
      }),
      card('An idea from a board'),
      card('Picked on a board', { customFieldItems: [{ idValue: 'b' }, { idValue: null }] }),
      card('In a list of a board', { idList: 'bs' }),
      card('Done on a board', { dueComplete: true }),
      card('Put away on a board', { closed: true }),
      card('Sample on a board', { isTemplate: true }),
      card('Out, from a board', { idList: 'out' }),
      card('Old, from a board', { idList: 'old' }),
    ],
  }
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'draft', 'From Trello')
  await page.goto(`${s.base}/queue?filter=draft`)
  await page.getByRole('button', { name: 'Bring in a plan' }).click()
  const buffer = Buffer.from(JSON.stringify(board))
  await page
    .locator('.gd input[type=file]')
    .setInputFiles({ name: 'board.json', mimeType: 'application/json', buffer })
  await page.getByRole('button', { name: 'Add 4 drafts' }).click()
  await gone(page.getByRole('dialog'))
  const made = (await posts()).filter((p) => p.text.includes('board'))
  expect(made).toHaveLength(4)
  const on = (text: string) => made.find((p) => p.text === text).channels
  expect(on('Picked on a board')).toEqual(['facebook'])
  expect(on('In a list of a board')).toEqual(['bluesky'])
  expect(made.find((p) => p.text.startsWith('Rye'))).toMatchObject({
    text: 'Rye [new] from a **board**\n\nCome by https://bakery.com/rye',
    scheduledAt: new Date('2031-10-02T07:30:00.000Z'),
    channels: ['bluesky'],
    labels: ['Spring'],
    media: [{ name: 'dot.png' }],
  })
  await page.close()
})

test('a plan from Asana or ClickUp goes by the day a task is due, not the day it was worked on', async () => {
  const at = (id: string, rows: string[]) => {
    up.state.sheets[`files.example/plans/${id}.csv`] = rows.join('\n')
    return {
      link: `https://files.example/plans/${id}.csv`,
      channels: [],
      become: 'draft',
      dayFirst: false,
    }
  }
  await c.ok(
    'followedSheets.add',
    at('asana', [
      'Task ID,Created At,Completed At,Last Modified,Name,Assignee,Start Date,Due Date,Tags,Notes,Channel',
      '12,2030-12-20,,2030-12-30,Teaser,Ana,2031-02-20,2031-11-02,"food,rye",Our menu of this spring is here,X',
    ]),
  )
  await c.ok(
    'followedSheets.add',
    at('clickup', [
      'Task ID,Task Name,Task Content,Status,Date Created,Date Created Text,Due Date,Due Date Text,Tags,Platform (drop down)',
      '86a,Teaser,Said in a task,scheduled,1766000000000,"12/20/2026, 9:00:00 AM GMT+1",1930294800000,"11/3/2031, 9:00:00 AM GMT+1","[rye, food]",Bluesky',
    ]),
  )
  await until(async () => (await of('Said in a task')).length === 1)
  expect(await of('Said in a task')).toMatchObject([
    {
      scheduledAt: new Date('2031-11-03T08:00:00Z'),
      channels: ['bluesky'],
      labels: ['rye', 'food'],
    },
  ])
  await until(async () => (await of('Our menu of this spring is here')).length === 1)
  expect(await of('Our menu of this spring is here')).toMatchObject([
    { scheduledAt: new Date('2031-11-02T09:00:00Z'), channels: ['x'], labels: ['food', 'rye'] },
  ])
})

test('a file of monday.com, Microsoft Planner, Jira or Todoist is read as the plan it is', async () => {
  const first = (await posts()).length
  const read = async (id: string, last: string, ...rows: string[]) => {
    up.state.sheets[`files.example/plans/${id}.csv`] = rows.join('\n')
    const link = `https://files.example/plans/${id}.csv`
    await c.ok('followedSheets.add', { link, channels: [], become: 'draft', dayFirst: false })
    await until(async () => (await of(last)).length === 1)
    const [p] = await of(last)
    return [p.channels.join(), p.labels.join(), p.scheduledAt.toISOString().slice(0, 10)]
  }
  // monday.com: each group has its name and the heads again, and "Subitems" are longer than the words.
  const heads = 'Name,Subitems,Owner,Status,Date,Channel,Last updated'
  expect(
    await read(
      'monday',
      'We open at ten',
      'Our social media,,,,,,',
      'This week,,,,,,',
      heads,
      'Monday rye,"A version for Facebook, a version for LinkedIn",Ana,Done,2031-01-06,Facebook,Ana Lee 2031-01-02 10:22:00 UTC',
      ',,,,,,',
      'Next week,,,,,,',
      heads,
      'We open at ten,,Ben,Stuck,2031-01-14,X,Ben 2031-01-02 10:22:00 UTC',
      'Powered by monday.com,,,,,,',
    ),
  ).toEqual(['x', '', '2031-01-14'])
  expect(await of('Monday rye')).toHaveLength(1)
  // Planner: a task with no description has its words in its name, and a label says where it goes.
  expect(
    await read(
      'planner',
      'Come on Sunday',
      'Plan name,Social media',
      'Task ID,Task Name,Bucket Name,Progress,Created Date,Start date,Due date,Labels,Description',
      'a1,Rye,January,Not started,01/02/2031,01/05/2031,01/13/2031,Facebook;X,The rye of Planner',
      'a2,Come on Sunday,January,Not started,01/02/2031,,01/14/2031,X,',
    ),
  ).toEqual(['x', '', '2031-01-14'])
  expect((await of('The rye of Planner'))[0].channels.toSorted()).toEqual(['facebook', 'x'])
  expect(
    await read(
      'jira',
      'The rye of Jira',
      'Summary,Issue key,Status,Created,Due date,Labels,Description',
      'Rye,SOC-1,To Do,02/Jan/31 9:10 AM,13/Jan/31 12:00 AM,bread,The rye of Jira',
    ),
  ).toEqual(['', 'bread', '2031-01-13'])
  expect(
    await read(
      'todoist',
      'The rye of Todoist',
      'TYPE,CONTENT,DESCRIPTION,PRIORITY,INDENT,AUTHOR,DATE',
      'section,January,,,,,',
      'task,The rye of Todoist,,4,1,Ana (123),13 Jan 2031 10:00',
    ),
  ).toEqual(['', '', '2031-01-13'])
  // Nothing else: no group, no last line, no section.
  expect(await posts()).toHaveLength(first + 6)
  for (const { id } of (await c.ok('followedSheets.list')).slice(-4))
    await c.ok('followedSheets.remove', { id })
})

test('a plan may have other words, or another picture, for some networks', async () => {
  const at = 'files.example/plans/own-words.csv'
  const link = `https://${at}`
  const heads = 'Date,Channel,Copy,Facebook copy,X,Hashtags,Status'
  const plan = (...rows: string[]) => (up.state.sheets[at] = [heads, ...rows].join('\n'))
  plan(
    '2031-10-01,"Facebook, X, Bluesky",Said to all,Said on Facebook,Short on X,#rye,Draft',
    '2031-10-02,Bluesky,Only on Bluesky,Not on Facebook,,,Draft',
    '2031-10-03,,,Facebook alone,,,Draft',
  )
  await c.ok('followedSheets.add', { link, channels: [], become: 'draft', dayFirst: false })
  const [all] = await until(async () => {
    const found = await of('Said to all\n\n#rye')
    return found.length === 1 && found
  })
  expect(all.overrides).toEqual({
    facebook: 'Said on Facebook\n\n#rye',
    x: 'Short on X\n\n#rye',
  })
  expect((await of('Only on Bluesky'))[0].overrides).toEqual({})
  expect((await of('Facebook alone'))[0]).toMatchObject({ channels: ['facebook'], overrides: {} })
  // Changed there, the post follows. A version written here stays.
  plan('2031-10-01,"Facebook, X, Bluesky",Said to all,Changed on Facebook,,#rye,Draft')
  await look()
  const now = (await of('Said to all\n\n#rye'))[0]
  expect(now).toMatchObject({ id: all.id })
  expect(now.overrides).toEqual({ facebook: 'Changed on Facebook\n\n#rye' })
  await c.ok('posts.save', { ...now, action: 'draft', overrides: { x: 'Mine on X' } })
  plan('2031-10-01,"Facebook, X, Bluesky",Said to all,Once more,,#rye,Draft')
  await look()
  const [mine] = await of('Said to all\n\n#rye')
  expect(mine.overrides).toEqual({ x: 'Mine on X' })
  expect(mine.note).toContain('You changed its text here.')
  expect(mine.note).toContain('Once more')
  const { id } = (await c.ok('followedSheets.list')).at(-1)
  await c.ok('followedSheets.remove', { id })

  up.state.sheets['files.example/wide.png'] = new Blob([PNG], { type: 'image/png' })
  // In any order, and in your language.
  const cells =
    'Ngày đăng,Nội dung Facebook,Nội dung cho X,Hình Facebook\n2031-10-04,Bánh nhà,Bánh,https://files.example/dot.png'
  up.state.sheets['files.example/plans/rieng.csv'] = cells
  const vi = { link: 'https://files.example/plans/rieng.csv', channels: [], become: 'draft' }
  await c.ok('followedSheets.add', { ...vi, dayFirst: true })
  await until(async () => (await of('Bánh')).length === 1)
  expect((await of('Bánh'))[0]).toMatchObject({ channels: ['x'], media: [] })
  expect((await of('Bánh nhà'))[0]).toMatchObject({ channels: ['facebook'], media: [{}] })
  await c.ok('followedSheets.remove', { id: (await c.ok('followedSheets.list')).at(-1).id })

  // The window says so before they are added. Here each network has words and a picture of its own.
  const page = track(await browser.newPage())
  await login(page, 'full', 'Own words')
  await page.goto(`${s.base}/queue?filter=draft`)
  await page.getByRole('button', { name: 'Bring in a plan' }).click()
  const dialog = page.getByRole('dialog')
  await dialog
    .getByLabel('Your plan')
    .fill(
      [
        'Date\tCaption\tX copy\tChannel',
        '2031-10-05\tIn the window\tShort in the window\tX and Facebook',
      ].join('\n'),
    )
  await see(dialog.getByText('other words on X'))
  // As an assistant writes them. What is the same under each is where to find you.
  const post = (n: number, end = 'Instagram: @bakery') =>
    `Post ${n}\nCaption: Told ${n}\nX: Short ${n}\n${end}`
  await dialog.getByLabel('Your plan').fill([post(1), post(2)].join('\n\n'))
  await see(dialog.getByText('other words on X').nth(1))
  await see(dialog.getByText('Told 1', { exact: true }))
  await shot(page, 'plan-own-words')
  await dialog
    .getByLabel('Your plan')
    .fill(
      [
        'Date\tX caption\tX image\tFB caption\tImage',
        '2031-10-06\tPictured on X\thttps://files.example/dot.png\tWith the common one\thttps://files.example/wide.png',
      ].join('\n'),
    )
  await dialog.getByRole('button', { name: 'Add 2 drafts' }).click()
  await gone(dialog)
  // Or words for all, and one network with a picture that only it gets.
  await page.getByRole('button', { name: 'Bring in a plan' }).click()
  await dialog
    .getByLabel('Your plan')
    .fill(
      [
        'Date\tChannel\tCaption\tImage\tFacebook image',
        '2031-10-07\tX and Facebook\tPictured twice\thttps://files.example/dot.png\thttps://files.example/wide.png',
      ].join('\n'),
    )
  await dialog.getByRole('button', { name: 'Add 1 draft' }).click()
  await gone(dialog)
  const [twice] = await of('Pictured twice')
  expect(twice.media.map((m: { skip: string[] }) => m.skip)).toEqual([['facebook'], ['x']])
  expect((await of('Pictured on X'))[0]).toMatchObject({ channels: ['x'], media: [{}] })
  const [common] = await of('With the common one')
  expect(common).toMatchObject({ channels: ['facebook'], media: [{ name: 'wide.png' }] })
  expect((await of('Pictured on X'))[0].media).toHaveLength(1)
  await page.close()
})

test('a network that stands above its columns or its rows, or down the side, is where those posts go', async () => {
  const on = async (id: string, texts: string[], ...rows: string[]) => {
    up.state.sheets[`files.example/plans/${id}.csv`] = rows.join('\n')
    const link = `https://files.example/plans/${id}.csv`
    await c.ok('followedSheets.add', {
      link,
      channels: ['bluesky'],
      become: 'draft',
      dayFirst: false,
    })
    await until(async () => (await of(texts.at(-1)!)).length > 0)
    const { id: followed } = (await c.ok('followedSheets.list')).at(-1)
    await c.ok('followedSheets.remove', { id: followed })
    const found = await Promise.all(texts.map(of))
    return found.map(([p]) => `${p.channels} ${p.scheduledAt.toISOString().slice(5, 16)}`)
  }
  const sides = on(
    'columns',
    ['Above one', 'Above two'],
    ',Facebook,,X,',
    'Date,Caption,Image,Caption,Image',
    '2031-10-11,Above one,https://files.example/dot.png,Above two,',
  )
  expect(await sides).toEqual(['facebook 10-11T09:00', 'x 10-11T09:00'])
  expect((await of('Above one'))[0].media).toHaveLength(1)
  const single = on(
    'single',
    ['Single one', 'Single two'],
    ',Facebook,X',
    'Date,Caption,Caption',
    '2031-10-12,Single one,Single two',
  )
  expect(await single).toEqual(['facebook 10-12T09:00', 'x 10-12T09:00'])
  const sections = on(
    'sections',
    ['Section one', 'Section two', 'Section three'],
    'Facebook content plan,,',
    'Date,Time,Post',
    '2031-10-13,10:00,Section one',
    'X,,',
    'Date,Time,Post',
    '2031-10-13,11:00,Section two',
    'Week 2,,',
    '2031-10-20,12:00,Section three',
  )
  expect(await sections).toEqual(['facebook 10-13T10:00', 'x 10-13T11:00', 'x 10-20T12:00'])
  const days = on(
    'days',
    ['Day one', 'Day two', 'Day three'],
    'Platform,2031-10-15,2031-10-16',
    'Facebook,Day one,Day two',
    'X,,Day three',
  )
  expect(await days).toEqual(['facebook 10-15T09:00', 'facebook 10-16T09:00', 'x 10-16T09:00'])
  // One text for two, of which one has a picture of its own.
  up.state.sheets['files.example/wide.png'] = new Blob([PNG], { type: 'image/png' })
  await on(
    'pair',
    ['For a pair'],
    'Date,Facebook and X caption,Facebook image,Image',
    '2031-10-17,For a pair,https://files.example/wide.png,https://files.example/dot.png',
  )
  const pair = await of('For a pair')
  expect(pair.map((p) => `${p.channels} ${p.media[0].name}`).toSorted(byName)).toEqual([
    'facebook wide.png',
    'x dot.png',
  ])
  // A link goes with the words for X too, where the others have it already.
  const link = 'https://rye.example/day'
  await on(
    'link',
    [`Rye day ${link}`],
    'Date,Caption,X copy,Link,Channel',
    `2031-10-18,Rye day ${link},Rye,${link},"X, Facebook"`,
  )
  expect((await of(`Rye day ${link}`))[0].overrides).toEqual({ x: `Rye\n\n${link}` })
})

test('a plan may name its networks as people do, and say that a post is a story', async () => {
  const at = 'files.example/plans/names.csv'
  const photo = 'https://files.example/dot.png'
  up.state.sheets[at] = [
    'Date,Channel,Caption,Format,Image,Status',
    '2031-09-01,X post,On the one,,,Approved',
    '2031-09-02,FB Page • Blue Sky,On two,,' + photo + ',Approved',
    '2031-09-03,📘 FB Tweet,On two more,Carousel,' + photo + ',Approved',
    '2031-09-03,Facebok and X (feed),On one of two,,,Approved',
    '2031-09-04,All channels,On those picked,,,Approved',
    '2031-09-05,Our blog,On none of them,,,Approved',
    '2031-09-06,Facebook Story,Seen for a day,,' + photo + ',Approved',
    '2031-09-07,FB,Seen for a day too,Story,' + photo + ',Approved',
    '2031-09-09,"Bluesky (@me.bsky.social), X only",On that account,,,Approved',
    '2031-09-08,X,A tale to tell,Story,,Approved',
  ].join('\n')
  await c.ok('followedSheets.add', {
    link: `https://${at}`,
    channels: ['x', 'bluesky'],
    become: 'now',
    dayFirst: false,
  })
  await until(async () => (await of('A tale to tell')).length === 1)
  const made = async (text: string) => {
    const [p] = await of(text)
    return [p.status, p.channels.toSorted(), p.story, p.note]
  }
  expect(await made('On the one')).toEqual(['scheduled', ['x'], false, null])
  expect(await made('On two')).toEqual(['scheduled', ['bluesky', 'facebook'], false, null])
  expect(await made('On two more')).toEqual(['scheduled', ['facebook', 'x'], false, null])
  expect(await made('On one of two')).toEqual([
    'scheduled',
    ['x'],
    false,
    'No channel here is called “Facebok”.',
  ])
  expect(await made('On those picked')).toEqual(['scheduled', ['bluesky', 'x'], false, null])
  // Not on every channel because nobody knows the one it names.
  expect(await made('On none of them')).toEqual([
    'draft',
    ['bluesky', 'x'],
    false,
    'No channel here is called “Our blog”.',
  ])
  expect(await made('Seen for a day')).toEqual(['scheduled', ['facebook'], true, null])
  expect(await made('Seen for a day too')).toEqual(['scheduled', ['facebook'], true, null])
  expect(await made('On that account')).toEqual(['scheduled', ['bluesky', 'x'], false, null])
  expect(await made('A tale to tell')).toEqual(['scheduled', ['x'], false, null])
  // Columns to tick: some are networks, others are no place at all.
  up.state.sheets[at] = [
    'Date,Caption,Facebook,X,Evergreen,Status',
    '2031-09-10,On the ticked one,y,,x,Approved',
    '2031-09-11,Ticked for no place,,,x,Approved',
  ].join('\n')
  await look()
  await until(async () => (await of('Ticked for no place')).length === 1)
  expect(await made('On the ticked one')).toEqual(['scheduled', ['facebook'], false, null])
  expect(await made('Ticked for no place')).toEqual(['scheduled', ['bluesky', 'x'], false, null])
})

test('a picture may be a word with its link behind it; one that is only named keeps its row back', async () => {
  // A cell over some rows, as a day beside all its posts, counts for each of them.
  up.state.sheets['files.example/joined.xlsx'] = Bun.file(`${import.meta.dir}/joined.xlsx`)
  const joined = await c.ok('posts.fromSheet', { link: 'https://files.example/joined.xlsx' })
  // Not the tab that is hidden.
  expect(joined).toHaveLength(1)
  expect(joined[0].csv.split('\r\n')).toEqual([
    'Date,Channel,Caption,Image',
    '2031-11-03 10:00,X,One for both,',
    '2031-11-03 10:00,Facebook,One for both,',
    '2031-11-03 10:00,X,Later that day,',
    '2031-11-04 10:00,X,With two rows,First idea',
    '2031-11-04 10:00,X,,Second idea',
    '2031-11-05 10:00,X,Not joined,',
    ',X,No day known,',
    // Words struck through are taken out. Of a whole row, they say that it is off.
    '2031-11-07 10:00,X,Rye at noon,',
    '~~2031-11-08 10:00~~,~~X~~,~~Called off~~,',
    '2031-11-09 10:00,X,Another picture,~~old.jpg~~',
  ])
  // The same sheet, saved by LibreOffice.
  up.state.sheets['files.example/joined.ods'] = Bun.file(`${import.meta.dir}/joined.ods`)
  const [saved] = await c.ok('posts.fromSheet', { link: 'https://files.example/joined.ods' })
  // A damaged one says how often a row comes again: less than never.
  const row = `<table:table-row table:number-rows-repeated="-1"><table:table-cell table:number-columns-repeated="1.5"><text:p>Rye</text:p></table:table-cell></table:table-row>`
  const damaged = `<office:spreadsheet><table:table table:name="Plan">${row}</table:table></office:spreadsheet>`
  up.state.sheets['files.example/damaged.ods'] = new Blob([
    zipSync({ 'content.xml': strToU8(damaged) }),
  ])
  expect(
    await c.ok('posts.fromSheet', { link: 'https://files.example/damaged.ods' }),
  ).toMatchObject([{ name: 'Plan', csv: 'Rye' }])
  // Excel keeps days and times as numbers: days since 1900, and parts of one.
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const styles = [0, 14, 22, 20].map((n) => `<xf numFmtId="${n}" applyNumberFormat="1"/>`)
  const at = (style: number, n: number) => `<c s="${style}"><v>${n}</v></c>`
  const dated = unzipSync(excel('Plan', []))
  dated['xl/styles.xml'] = strToU8(
    `<styleSheet xmlns="${main}"><cellXfs count="4">${styles.join('')}</cellXfs></styleSheet>`,
  )
  // The third of November 2031, and 8:00 as a part of it.
  const row1 = [at(1, 48_155), at(2, 48_155 + 1 / 3), at(3, 1 / 3), at(0, 48_155)]
  dated['xl/worksheets/sheet1.xml'] = strToU8(
    `<worksheet xmlns="${main}"><sheetData><row r="1">${row1.join('')}</row></sheetData></worksheet>`,
  )
  up.state.sheets['files.example/dated.xlsx'] = new Blob([zipSync(dated)])
  expect(await c.ok('posts.fromSheet', { link: 'https://files.example/dated.xlsx' })).toMatchObject(
    [{ csv: '2031-11-03,2031-11-03 08:00,08:00,48155' }],
  )
  // One holds so much that nothing else would fit in the memory.
  const blank = new Uint8Array(50_000_000)
  const huge = Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((n) => [`xl/media/${n}.png`, blank]))
  const bomb = zipSync({ ...unzipSync(excel('Plan', [['Rye']])), ...huge })
  up.state.sheets['files.example/huge.xlsx'] = new Blob([bomb])
  expect(await c.err('posts.fromSheet', { link: 'https://files.example/huge.xlsx' })).toContain(
    'far larger than a plan',
  )
  // Without its pictures a post would go out with only its words.
  const large = '1LargeLargeLargeLargeLargeLarge'
  up.state.sheets[`${large}/export?format=xlsx`] = new Blob([blank, blank])
  up.state.sheets[`${large}/export?format=csv`] = 'Date,Caption,Photo\n2031-05-01,Rye,\n'
  expect(
    await c.err('posts.fromSheet', {
      link: `https://docs.google.com/spreadsheets/d/${large}/edit`,
    }),
  ).toContain('With its pictures it is over 50 MB')
  // Another begins a cell a million times and ends none: it is looked through once.
  const begun = unzipSync(excel('Plan', [['Rye']]))
  const cells = `<worksheet><sheetData>${'<c '.repeat(1_000_000)}</sheetData></worksheet>`
  begun['xl/worksheets/sheet1.xml'] = strToU8(cells)
  up.state.sheets['files.example/begun.xlsx'] = new Blob([zipSync(begun)])
  expect(await c.err('posts.fromSheet', { link: 'https://files.example/begun.xlsx' })).toContain(
    'This file is damaged',
  )
  // One of Excel has a cell so far off that all those before it would fill the memory.
  const one = (at: string) => `<c${at}><v>1</v></c>`
  for (const [far, says] of [
    [one(' r="A1"') + one(' r="XFD1048576"'), 'far larger'],
    [`${one('').repeat(16_384)}</row><row r='1048576'>${one('')}`, 'far larger'],
    ...['ZZZZZZZ1', 'A1048577', 'A999999999', 'A1e9'].map((x) => [one(` r='${x}'`), 'damaged']),
  ]) {
    const file = unzipSync(excel('Plan', []))
    file['xl/worksheets/sheet1.xml'] = strToU8(
      `<worksheet xmlns="${main}"><sheetData><row r="1">${far}</row></sheetData></worksheet>`,
    )
    up.state.sheets['files.example/far.xlsx'] = new Blob([zipSync(file)])
    expect(await c.err('posts.fromSheet', { link: 'https://files.example/far.xlsx' })).toContain(
      says,
    )
  }
  const tidy = (csv: string) => csv.replace(/,+$/gm, '')
  expect(tidy(saved.csv)).toBe(tidy(joined[0].csv))
  await c.ok('followedSheets.add', {
    link: 'https://files.example/joined.xlsx',
    channels: [],
    become: 'now',
    dayFirst: false,
  })
  await until(async () => (await of('Another picture')).length === 1)
  expect(await of('Another picture')).toMatchObject([{ status: 'scheduled', media: [] }])
  expect(await of('Called off')).toEqual([])
  up.state.sheets['files.example/linked.xlsx'] = Bun.file(`${import.meta.dir}/linked.xlsx`)
  await c.ok('followedSheets.add', {
    link: 'https://files.example/linked.xlsx',
    channels: ['x'],
    become: 'now',
    dayFirst: false,
  })
  await until(async () => (await of('Needs none')).length === 1)
  const made = async (text: string) => {
    const [p] = await of(text)
    return [p.status, p.media.length, p.note]
  }
  expect(await made('Linked picture')).toEqual(['scheduled', 1, null])
  expect(await made('Picture by formula\n\nhttps://files.example/article')).toEqual([
    'scheduled',
    1,
    null,
  ])
  expect(await made('Without the start')).toEqual(['scheduled', 1, null])
  expect(await made('Needs none')).toEqual(['scheduled', 0, null])
  expect(await made('Only a name')).toEqual(['draft', 0, 'Photo or video to add: IMG_2024.jpg'])
  // A picture that lies on the sheet, in that column, comes along.
  expect(await made('It lies on the sheet')).toEqual(['scheduled', 1, null])
})

test('a draft keeps what its plan says the picture is to show', async () => {
  const noteOf = async (q: string) => (await c.ok('posts.list', { q }))[0].note
  const page = track(await browser.newPage())
  await login(page, 'full', 'Picture ideas')
  await page.goto(`${s.base}/queue?filter=draft`)
  await page.getByRole('button', { name: 'Bring in a plan' }).click()
  const dialog = page.getByRole('dialog')
  const idea = 'Close-up of warm crusts on a wooden board, morning light from the left'
  await dialog
    .getByLabel('Your plan')
    .fill(
      [
        'Here is your plan:',
        '**Monday, Oct 6, 2031 – X**\nCaption: Crusty mornings\nVisual idea: Jo at the oven',
        `**Tuesday, Oct 7, 2031 – X**\nCaption: Crusty evenings\nImage: ${idea}`,
        '**Wednesday, Oct 8, 2031 – Pinterest**\nCaption: Crusty nights',
      ].join('\n\n'),
    )
  const rows = dialog.getByRole('list', { name: 'Posts found' }).getByRole('listitem')
  await see(rows.nth(0), 'Visual idea: Jo at the oven')
  // The note does not push out the words.
  await see(rows.nth(1).getByText('Crusty evenings', { exact: true }))
  await dialog.getByRole('button', { name: 'Add 3 drafts' }).click()
  await gone(dialog)
  await see(page.getByText('Visual idea: Jo at the oven'))
  await see(page.getByText('No channel yet'))
  expect(await noteOf('Crusty mornings')).toBe('Visual idea: Jo at the oven')
  expect(await noteOf('Crusty evenings')).toBe(`Photo or video to add: ${idea}`)
  expect(await noteOf('Crusty nights')).toBeNull()
  // A whole script is cut where a note ends, and no person of a family is lost.
  const script = `${'a'.repeat(985)}👨‍👩‍👧‍👦`
  await page.getByRole('button', { name: 'Bring in a plan' }).click()
  await dialog.getByLabel('Your plan').fill(`Caption\tVisual idea\nCrusty script\t${script}`)
  await dialog.getByRole('button', { name: 'Add 1 draft' }).click()
  await gone(dialog)
  expect(await noteOf('Crusty script')).toBe(`Visual idea: ${'a'.repeat(985)}`)
  await page.close()

  // In another language, in a plan that is followed. With a picture there is nothing left to make.
  up.state.sheets['files.example/plans/y-tuong.csv'] =
    'Ngày đăng,Nội dung,Ý tưởng hình ảnh,Hình ảnh\n2031-10-09,Bánh giòn sáng,Jo bên lò nướng,\n' +
    '2031-10-10,Bánh giòn tối,Kệ bánh,https://files.example/dot.png'
  const link = 'https://files.example/plans/y-tuong.csv'
  await c.ok('followedSheets.add', { link, channels: ['x'], become: 'draft', dayFirst: true })
  await until(async () => (await c.ok('posts.list', { q: 'Bánh giòn' })).length === 2)
  expect(await noteOf('Bánh giòn sáng')).toBe('Ý tưởng hình ảnh: Jo bên lò nướng')
  expect(await noteOf('Bánh giòn tối')).toBeNull()
  await c.ok('followedSheets.remove', { id: (await c.ok('followedSheets.list')).at(-1).id })
})

test('plans for videos and threads, as an assistant writes them, keep each part where it belongs', async () => {
  const page = track(await browser.newPage())
  await login(page, 'full', 'Reels')
  await page.goto(`${s.base}/queue?filter=draft`)
  await page.getByRole('button', { name: 'Bring in a plan' }).click()
  const dialog = page.getByRole('dialog')
  const rows = dialog.getByRole('list', { name: 'Posts found' }).getByRole('listitem')
  const words = async (...lines: string[]) => {
    await dialog.getByLabel('Your plan').fill(lines.join('\n'))
  }
  const text = (n: number, said: string) =>
    see(rows.nth(n).getByText(said, { exact: true }).first())

  // A numbered title over each, and a list with numbers in one.
  await words(
    '1. **LinkedIn Post** – “Old bread”',
    'Visual: 5 slides, warm tones',
    'Caption: Keep it fresh:',
    '1. Paper bag',
    '2. Cut side down',
    '',
    '2. **X Thread** – “The oven”',
    'Visual: the oven in 1946',
    'Caption: 1/ Our oven is 80 years old.',
    '2/ It came from Lyon.',
  )
  await text(0, 'Keep it fresh: 1. Paper bag 2. Cut side down')
  await text(1, '1/ Our oven is 80 years old.')
  await see(rows.nth(1), 'thread of 2')

  // What stands between the day and the caption is no part of the caption before it.
  await words(
    '**Mon | X | 6 PM**',
    '🎬 Concept: Jo kneading in slow motion',
    '📝 Caption: Good things take time.',
    '#️⃣ Hashtags: #sourdough',
    '',
    '**Thu | Facebook | 9 AM**',
    '🎬 Concept: The whole team',
    '📝 Caption: We grew to twelve people.',
    '#️⃣ Hashtags: #team',
  )
  await text(0, 'Good things take time. #sourdough')
  await see(rows.nth(0), 'Concept: Jo kneading in slow motion')
  await see(rows.nth(0), '6:00 PM')
  await text(1, 'We grew to twelve people. #team')

  // A name may say how long its part is.
  await words(
    '**Platform:** X',
    '**Hook (0–3 sec):** Hear this?',
    '**Caption:** Sound on.',
    '',
    '**Platform:** Facebook',
    '**Hook (0–3 sec):** Stop!',
    '**Caption:** Three uses for crusts.',
  )
  await text(1, 'Three uses for crusts.')
  await see(rows.nth(0).getByTitle(/^X/))

  // What a picture shows is not said in the post.
  await words(
    'Post 1 (X)',
    'Rye is back on the shelf.',
    'Alt text: a dark loaf on a board',
    '',
    'Post 2 (Facebook)',
    'Our café opens at 7 now.',
    'Image idea: the door of the café',
  )
  await text(0, 'Rye is back on the shelf.')
  await text(1, 'Our café opens at 7 now.')
  await see(rows.nth(1), 'Image idea: the door of the café')

  // The name of a network over some posts, or behind each.
  await words(
    '## X',
    '**Post 1**',
    'Rye is back!',
    '**Post 2**',
    'Meet Jo.',
    '## Facebook',
    '**Post 1**',
    'We baked rye for ten years.',
  )
  await text(1, 'Meet Jo.')
  await see(rows.nth(1).getByTitle(/^X/))
  await see(rows.nth(2).getByTitle('Facebook'))
  await words(
    'Week 1: Awareness',
    '- Mon: Share the story of the oven (Facebook)',
    '- Wed: Poll: rye or wheat? (X)',
  )
  await text(0, 'Share the story of the oven')
  await see(rows.nth(0), 'Mon')
  await see(rows.nth(1).getByTitle(/^X/))

  // A day before each, the network in brackets or between the two.
  await words('Mar 4, 2031: Rye, warm. (X)', '03/05/2031 18:00 - Facebook - Oats, too.')
  await see(rows.nth(0), /Mar 4, 2031,\s*9:00 AMRye, warm\./)
  await see(rows.nth(0).getByTitle(/^X/))
  await see(rows.nth(1), /Mar 5, 2031,\s*6:00 PMOats, too\./)
  await see(rows.nth(1).getByTitle('Facebook'))
  await words(
    'Montag, 17.03.2031 (X + Facebook), 11 Uhr',
    'Text: Das Roggenbrot ist zurück!',
    'Bild: Laib auf Holzbrett',
    '',
    'Mittwoch, 19.03.2031 (X), 12 Uhr',
    'Text: Wir suchen zwei Bäckerinnen.',
  )
  await see(rows.nth(0), /Mar 17, 2031,\s*11:00 AMDas Roggenbrot ist zurück!/)
  await see(rows.nth(1), /Mar 19, 2031,\s*12:00 PMWir suchen zwei/)

  // What is no part of one post may be one of another.
  await words(
    '**Monday | X**',
    'Price: 4',
    'Caption: Rye, warm.',
    '',
    '**Tuesday | X**',
    'Caption: Oats, too.',
    'Price: 5',
  )
  await text(0, 'Rye, warm.')
  await text(1, 'Oats, too. Price: 5')

  // What an assistant says of a post is not in it.
  await words(
    '**X (Twitter)** · 92 characters',
    '',
    '> Our oven is older than our bakers.',
    '',
    '*Why it works: short and funny.*',
    '',
    '**Facebook** · 120 characters',
    '',
    '> Ten years ago we bought an oven.',
    '>',
    '> It still bakes.',
  )
  await text(0, 'Our oven is older than our bakers.')
  await text(1, 'Ten years ago we bought an oven. It still bakes.')
  await page.close()
})

test('a plan may have a column for each post, and more than one that could be its text', async () => {
  for (const { id } of (await c.ok('followedSheets.list')).slice(-2))
    await c.ok('followedSheets.remove', { id })
  const follow = async (name: string, rows: string[]) => {
    up.state.sheets[`files.example/${name}.csv`] = rows.join('\n')
    const link = `https://files.example/${name}.csv`
    await c.ok('followedSheets.add', { link, channels: ['x'], become: 'now', dayFirst: false })
  }
  const on = async (text: string) => {
    const [p] = await of(text)
    return p && [p.status, p.scheduledAt?.toISOString().slice(0, 16), p.channels.join()]
  }
  await follow('turned', [
    'Our next weeks,,',
    ',2031-09-02,2031-09-03',
    'Platform,X,Facebook',
    'Caption,Turned rye,Turned oats',
    'Status,Approved,Draft',
    ',,',
    ',2031-09-09,',
    'Platform,X,',
    'Caption,A week later in a column,',
    'Status,Approved,',
  ])
  await until(async () => (await of('A week later in a column')).length === 1)
  expect(await on('Turned rye')).toEqual(['scheduled', '2031-09-02T09:00', 'x'])
  expect(await on('Turned oats')).toEqual(['draft', '2031-09-03T09:00', 'facebook'])
  expect(await on('A week later in a column')).toEqual(['scheduled', '2031-09-09T09:00', 'x'])
  // "Content" says what it is about here, and "Post" only counts them.
  await follow('two-texts', [
    'Post,Date,Content,Caption,Status',
    'Post 1,2031-09-16,A photo of the oven,Our oven is new,Approved',
  ])
  await until(async () => (await of('Our oven is new')).length === 1)
  expect(await of('A photo of the oven')).toEqual([])
  expect(await of('Post 1')).toEqual([])
})

test('an approved row that still has something to replace waits as a draft', async () => {
  const starting = async (text: string) => (await posts()).filter((p) => p.text.startsWith(text))
  up.state.sheets['files.example/left.csv'] = [
    'Date,Caption,Tags,CTA link,First comment,Status',
    '2031-11-01 10:00,Rye is back at [insert shop],#rye,,,Approved',
    '2031-11-02 10:00,Tags to come,TBD,,,Approved',
    '2031-11-03 10:00,Link to come,#rye,TBC,,Approved',
    '2031-11-04 10:00,Comment to come,,,to be added,Approved',
    // While Google Sheets still gets it from elsewhere, and where that failed.
    '2031-11-04 11:00,Loading...,,,,Approved',
    '2031-11-04 12:00,#REF!,,,,Approved',
    '2031-11-05 10:00,All is there,#rye #oats,,Come by,Approved',
    // These only look like it.
    '2031-11-06 10:00,我的TODO清单,,https://bakery.com/xx%20rye,`TBD`,Approved',
  ].join('\n')
  await c.ok('followedSheets.add', {
    link: 'https://files.example/left.csv',
    channels: ['x'],
    become: 'now',
    dayFirst: false,
  })
  await until(async () => (await starting('我的')).length === 1)
  const made = async (q: string) => {
    const [p] = await starting(q)
    return [p.status, p.text, p.note]
  }
  for (const error of ['Loading...', '#REF!'])
    expect((await made(error)).slice(0, 2)).toEqual(['draft', error])
  expect(await made('Rye is back')).toEqual([
    'draft',
    'Rye is back at [insert shop]\n\n#rye',
    '“[insert shop]” is still in it.',
  ])
  expect(await made('Tags to come')).toEqual(['draft', 'Tags to come', '“TBD” is still in it.'])
  expect((await made('Link to come'))[2]).toBe('“TBC” is still in it.')
  expect((await made('Comment to come'))[2]).toBe('“to be added” is still in it.')
  expect(await made('All is there')).toEqual(['scheduled', 'All is there\n\n#rye #oats', null])
  expect((await made('我的'))[0]).toBe('scheduled')
  // Cancelled there, they go, also while a formula fails.
  up.state.sheets['files.example/left.csv'] = 'Date,Caption,Status\n2031-11-04,#REF!,Cancelled'
  await look()
  expect(await starting('All is there')).toEqual([])
})

test('a plan may be in another language: its columns, its days and what its Status says', async () => {
  // 20 at most can be followed.
  for (const { id } of (await c.ok('followedSheets.list')).slice(-3))
    await c.ok('followedSheets.remove', { id })
  const follow = async (name: string, rows: string[]) => {
    up.state.sheets[`files.example/${name}.csv`] = rows.join('\n')
    const link = `https://files.example/${name}.csv`
    await c.ok('followedSheets.add', { link, channels: ['x'], become: 'now', dayFirst: false })
  }
  const made = async (text: string) => {
    const [p] = (await posts()).filter((x) => x.text.startsWith(text))
    return p && [p.status, p.scheduledAt?.toISOString(), p.channels, p.labels, p.media.length]
  }
  await follow('vi', [
    'STT,Thứ,Ngày đăng,Khung giờ,Kênh,Chủ đề,Thông điệp / Nội dung,Ảnh/Video,Trạng thái',
    '1,Thứ 3,4/11/2031,9h30,Fanpage,Sản phẩm,Bánh mới ra lò,https://files.example/dot.png,Đã duyệt',
    '2,Thứ 4,5/11/2031,20h,Facebook và X,Mẹo,Giữ bánh tươi,không,Đã gửi khách duyệt',
    '3,Thứ 5,6/11/2031,8h,Tất cả,Mẹo,Bánh hôm qua,,Đã đăng',
  ])
  await follow('pt', [
    'Data,Horário,Rede social,Legenda,Hashtags,Status de produção',
    '07/11/2031,18h,Bluesky,Pão novo,"pão, aveia",Agendado',
    '08/11/2031,18h,Bluesky,Pão de ontem,,Publicado',
    '09/11/2031,18h,Bluesky,Pão de amanhã,,Pronto para revisão',
  ])
  // Without the signs on its letters, and a day with its time.
  await follow('es', ['Publicacion,Fecha,Red', 'Pan nuevo,10/11/2031 9:00,Facebook'])
  for (const last of ['Pan nuevo', 'Pão de amanhã', 'Giữ bánh tươi', 'Bánh mới ra lò'])
    await until(async () => !!(await made(last)))
  const day = (d: number, h: string) => `2031-11-${String(d).padStart(2, '0')}T${h}:00.000Z`
  expect(await made('Bánh mới ra lò')).toEqual([
    'scheduled',
    day(4, '09:30'),
    ['facebook'],
    ['Sản phẩm'],
    1,
  ])
  expect(await made('Giữ bánh tươi')).toEqual([
    'draft',
    day(5, '20:00'),
    ['x', 'facebook'],
    ['Mẹo'],
    0,
  ])
  expect(await made('Bánh hôm qua')).toBeUndefined()
  expect(await made('Pão novo\n\n#pão #aveia')).toEqual([
    'scheduled',
    day(7, '18:00'),
    ['bluesky'],
    [],
    0,
  ])
  expect(await made('Pão de ontem')).toBeUndefined()
  expect((await made('Pão de amanhã'))[0]).toBe('draft')
  expect(await made('Pan nuevo')).toEqual(['scheduled', day(10, '09:00'), ['facebook'], [], 0])
})

test('a plan for each month may give only the number of the day, and next month is followed too', async () => {
  for (const { id } of (await c.ok('followedSheets.list')).slice(-5))
    await c.ok('followedSheets.remove', { id })
  const follow = (link: string, tab?: string) =>
    c.ok('followedSheets.add', { link, tab, channels: ['x'], become: 'now', dayFirst: false })
  const day = async (text: string) => {
    const [p] = await of(text)
    return p?.scheduledAt.toISOString().slice(0, 10)
  }
  // The month is the name of the tab.
  up.state.sheets['files.example/months.xlsx'] = Bun.file(`${import.meta.dir}/months.xlsx`)
  await follow('https://files.example/months.xlsx', 'January 2031')
  await until(async () => !!(await day('Corn bread day')))
  expect(await day('Rye is back')).toBe('2031-01-05')
  expect(await day('Oats all week')).toBe('2031-01-06')
  expect(await day('Corn bread day')).toBe('2031-02-01')
  expect(await day('Last loaf of the year')).toBeUndefined()
  // Given another name, its rows are not taken for deleted.
  const followed = (await c.ok('followedSheets.list')).at(-1).id
  const called = (from: string, to: string) => {
    const db = serverDb(s)
    db.run(`UPDATE settings SET value = replace(value, '"tab":"${from}"', '"tab":"${to}"')`)
    db.close()
  }
  called('January 2031', 'January 2030')
  expect(await c.err('followedSheets.look', { id: followed })).toContain(
    'no tab called January 2030',
  )
  // The tab of a month that is over may go: the plan goes on.
  called('January 2030', 'November 2026')
  await c.ok('followedSheets.look', { id: followed })
  expect(await day('Rye is back')).toBe('2031-01-05')
  // Or it is said above, or in a column, at its first row only.
  up.state.sheets['files.example/month.csv'] = [
    'KẾ HOẠCH THÁNG 3/2031,,',
    'Ngày,Thứ,Nội dung',
    '5,Thứ 4,Bánh tháng ba',
    '6,Thứ 5,Bánh ngày sáu',
  ].join('\n')
  await follow('https://files.example/month.csv')
  up.state.sheets['files.example/column.csv'] = [
    'Month,Date,Post',
    'April 2031,7,Spring rolls',
    ',8,Spring buns',
    'May 2031,1,May bread',
    'June 2031,,',
    ',2,June bread',
  ].join('\n')
  await follow('https://files.example/column.csv')
  // As in the templates of Smartsheet: a row for each day of the year, most of them empty.
  up.state.sheets['files.example/year.csv'] = [
    'CONTENT CALENDAR,JANUARY,FEBRUARY,MARCH',
    'JULY 2031,,,',
    'DATE,CONTENT TITLE,AUTHOR,COMMENTS',
    '1,,,',
    '2,Second of July,Ana,',
    '3,,,',
    '4,,,',
    '5,,,',
    'AUGUST 2031,,,',
    'DATE,CONTENT TITLE,AUTHOR,COMMENTS',
    '1,First of August,Ana,',
    '2,,,',
  ].join('\n')
  await follow('https://files.example/year.csv')
  for (const last of ['Bánh ngày sáu', 'June bread', 'First of August'])
    await until(async () => !!(await day(last)))
  expect(await day('Bánh tháng ba')).toBe('2031-03-05')
  expect(await day('Spring buns')).toBe('2031-04-08')
  expect(await day('May bread')).toBe('2031-05-01')
  expect(await day('Second of July')).toBe('2031-07-02')
  expect(await day('First of August')).toBe('2031-08-01')
  // Alone in a row, above its days.
  expect(await day('June bread')).toBe('2031-06-02')
})

test('a plan laid out like a calendar on the wall is read: days across, posts below them', async () => {
  for (const { id } of (await c.ok('followedSheets.list')).slice(-5))
    await c.ok('followedSheets.remove', { id })
  const on = async (text: string) => {
    const [p] = await of(text)
    return p && [p.scheduledAt?.toISOString().slice(0, 16), p.channels, p.media.length]
  }
  const follow = async (name: string, rows: string[]) => {
    up.state.sheets[`files.example/${name}.csv`] = rows.join('\n')
    const link = `https://files.example/${name}.csv`
    await c.ok('followedSheets.add', {
      link,
      channels: ['bluesky'],
      become: 'now',
      dayFirst: false,
    })
  }
  // The last days of June stand there too.
  await follow('wall', [
    'JULY 2031,,,,,,',
    'SUNDAY,MONDAY,TUESDAY,WEDNESDAY,THURSDAY,FRIDAY,SATURDAY',
    '29,30,1,2,3,4,5',
    'Facebook:,Facebook: June buns,Facebook: July rye,Facebook:,Facebook:,,',
    'Twitter:,Twitter:,Twitter: July oats,Twitter:,Twitter:,,',
    '6,7,8,9,10,11,12',
    ',"10am - Buns at ten",,July corn,,,',
    // Below the words of a day, or above them where it comes first.
    ',,https://example.com/spelt,https://example.com/corn,,,',
    ',,July spelt,,,,',
    ',,July emmer,,,,',
    ',,https://example.com/emmer,,,,',
  ])
  // A week, with what each row is for before it.
  await follow('week', [
    ',Mon,Tue,Wed,Thu,Fri',
    'Date,2031-08-04,2031-08-05,2031-08-06,2031-08-07,2031-08-08',
    'Platform,X,Facebook,,,',
    'Caption,Week of rye,Week of oats,,Early on Thursday,',
    'Image,https://files.example/dot.png,,,,',
    'Time,18:00,19:00,,,',
    'Platform,Bluesky,,,X,',
    'Caption,Later on Monday,,,Later on Thursday,',
  ])
  // Weeks below each other, in a year that their Mondays tell.
  await follow('weeks', [
    'Week of September 1 2031,,,,,',
    ',Mon,Tue,Wed,Thu,Fri',
    'X,,September rye,,,',
    // The cell of X is as high as two rows.
    ',,,September buns,,',
    'Week of 9/8/2031,,,,,',
    ',Mon,Tue,Wed,Thu,Fri',
    'Facebook,,,September oats,,',
    'Week 3,,,,,',
    ',Mon,Tue,Wed,Thu,Fri',
    'Facebook,,,September corn,,',
    'Week of September 22 2031,,,,,',
    ',Thứ 2,Thứ 3,Thứ 5,Thứ 7,Chủ nhật',
    'X,,,September spelt,,September emmer',
  ])
  await follow('no-week', [
    'Week of February 30 2031,,,,,',
    ',Sun,Mon,Tue,Wed,Thu',
    'X,Some Sunday,,,,',
    ',Mon,Tue,Wed,Thu,Fri',
    ',2031-10-06,2031-10-07,2031-10-08,2031-10-09,2031-10-10',
    'X,First Monday,,,,',
    ',Mon,Tue,Wed,Thu,Fri',
    'X,Some Monday,,,,',
  ])
  // Two months side by side.
  await follow('beside', [
    ',November 2031,,,,,,,,December 2031,,,,,,',
    ',Mon,Tue,Wed,Thu,Fri,Sat,Sun,,Mon,Tue,Wed,Thu,Fri,Sat,Sun',
    ',,,,,,1,2,,1,2,3,4,5,6,7',
    ',,,,,,,November rye,,,,,December rye,,,',
    ',3,4,5,6,7,8,9,,8,9,10,11,12,13,14',
    'Facebook,November oats,,,,,,,,,,,,,,December oats',
    ',,November corn',
  ])
  await until(async () => !!(await on('December oats')))
  for (const [day, text, channel] of [
    ['11-02', 'November rye', 'bluesky'],
    ['11-03', 'November oats', 'facebook'],
    ['11-04', 'November corn', 'facebook'],
    ['12-04', 'December rye', 'bluesky'],
    ['12-14', 'December oats', 'facebook'],
  ])
    expect(await on(text)).toEqual([`2031-${day}T09:00`, [channel], 0])
  await until(async () => !!(await on('Some Monday')))
  expect(await on('September rye')).toEqual(['2031-09-02T09:00', ['x'], 0])
  expect(await on('September buns')).toEqual(['2031-09-03T09:00', ['x'], 0])
  // Not every day of the week has a column.
  expect(await on('September spelt')).toEqual(['2031-09-25T09:00', ['x'], 0])
  expect(await on('September emmer')).toEqual(['2031-09-28T09:00', ['x'], 0])
  expect(await on('September oats')).toEqual(['2031-09-10T09:00', ['facebook'], 0])
  expect((await of('September corn'))[0]).toMatchObject({ status: 'draft', scheduledAt: null })
  expect(await on('First Monday')).toEqual(['2031-10-06T09:00', ['x'], 0])
  for (const day of ['Some Sunday', 'Some Monday'])
    expect((await of(day))[0]).toMatchObject({ status: 'draft', scheduledAt: null })
  for (const last of ['Buns at ten', 'Week of oats']) await until(async () => !!(await on(last)))
  expect(await on('July rye')).toEqual(['2031-07-01T09:00', ['facebook'], 0])
  expect(await on('July oats')).toEqual(['2031-07-01T09:00', ['x'], 0])
  expect(await on('Buns at ten')).toEqual(['2031-07-07T10:00', ['bluesky'], 0])
  for (const [day, what] of [
    ['08', 'spelt'],
    ['08', 'emmer'],
    ['09', 'corn'],
  ])
    expect(await on(`July ${what}\nhttps://example.com/${what}`)).toEqual([
      `2031-07-${day}T09:00`,
      ['bluesky'],
      0,
    ])
  expect((await of('June buns'))[0]).toMatchObject({ status: 'draft', scheduledAt: null })
  expect(await on('Week of rye')).toEqual(['2031-08-04T18:00', ['x'], 1])
  expect(await on('Later on Monday')).toEqual(['2031-08-04T09:00', ['bluesky'], 0])
  expect(await on('Early on Thursday')).toEqual(['2031-08-07T09:00', ['bluesky'], 0])
  expect(await on('Later on Thursday')).toEqual(['2031-08-07T09:00', ['x'], 0])
  expect(await on('Week of oats')).toEqual(['2031-08-05T19:00', ['facebook'], 0])
})

test('what a team writes to each other in a plan is never posted', async () => {
  for (const { id } of (await c.ok('followedSheets.list')).slice(-4))
    await c.ok('followedSheets.remove', { id })
  const follow = async (name: string, rows: string[]) => {
    up.state.sheets[`files.example/${name}.csv`] = rows.join('\n')
    const link = `https://files.example/${name}.csv`
    await c.ok('followedSheets.add', {
      link,
      channels: ['bluesky'],
      become: 'now',
      dayFirst: false,
    })
  }
  // No column says that it has the words of the post, and the longest is none.
  await follow('team', [
    'MONTH,March 2031,,,,,',
    'WEEK 1,,,,,,',
    'SOCIAL PLATFORM,DATE OF POSTING,SUBJECT,CONTENT TYPE,PERSON RESPONSIBLE,STATUS,COMMENTS',
    'Facebook,2031-03-04,Rye for the team,Photo,Ana Lopez,Approved,"Boss said no to the first one, so please post this"',
  ])
  // "Fill out" is no month, though October is "out" in Portuguese.
  await follow('goals', [
    'MONTH,March 2031,,,',
    'CAMPAIGN 1,,,Fill out the goal,',
    'DATE,PLATFORM,SUMMARY,GOALS,NOTES',
    '5,X,Oats for the team,Sell twice as many oats as last spring,Ana writes it and Bob reads it',
    '6,,,,',
    '7,,,,',
    '8,,,,',
  ])
  // The names of the weeks are in a column of their own, below the same head.
  await follow('weeks-beside', [
    'SOCIAL NETWORK,,DATE,TIME (EST),TOPIC,SOCIAL COPY,NOTES',
    'WEEK 1: 7-13th March,,,,,,',
    ',FACEBOOK,2031-03-09,11:00,Team,Corn for the team,',
  ])
  const on = async (text: string) => {
    const [p] = await of(text)
    return p && [p.scheduledAt?.toISOString().slice(0, 10), p.channels]
  }
  for (const last of ['Rye for the team', 'Oats for the team', 'Corn for the team'])
    await until(async () => !!(await on(last)))
  expect(await on('Corn for the team')).toEqual(['2031-03-09', ['facebook']])
  expect(await on('Rye for the team')).toEqual(['2031-03-04', ['facebook']])
  expect(await on('Oats for the team')).toEqual(['2031-03-05', ['x']])
  // A note of the team is the note of the draft, for you alone.
  expect((await of('Oats for the team'))[0].note).toBe('Ana writes it and Bob reads it')
  expect((await said()).filter((p) => /Boss said|Sell twice|Ana writes/.test(p))).toEqual([])
})

test('a plan can be a table in a Google Doc, and is followed like a sheet', async () => {
  for (const { id } of (await c.ok('followedSheets.list')).slice(-2))
    await c.ok('followedSheets.remove', { id })
  const id = '1DocWithATableDocWithATableDocWith'
  const p = (...words: string[]) => words.map((w) => `<p class="c1"><span>${w}</span></p>`).join('')
  const row = (...cells: string[]) =>
    `<tr class="c2">${cells.map((x) => `<td class="c3" colspan="1" rowspan="1">${x}</td>`).join('')}</tr>`
  const a = (to: string, words: string) =>
    `<a class="c4" href="https://www.google.com/url?q=${encodeURIComponent(to)}&amp;sa=D">${words}</a>`
  const heads = row(...['DATE', 'PLATFORM', 'COPY', 'PICTURE', 'STATUS'].map((x) => p(x)))
  const week = (title: string, ...rows: string[]) =>
    `<h2 class="c5"><span>${title}</span></h2><table class="c6">${heads}${rows.join('')}</table>`
  const doc = (...weeks: string[]) => {
    up.state.sheets[`${id}/export?format=html`] =
      `<html><head><style>.c8{color:#000}.c9{text-decoration:line-through;font-size:11pt}</style></head><body class="c7"><p>Hello team</p>${weeks.join('')}<table>${row(p('Ana &amp; Bob'), p('Our names'))}</table></body></html>`
  }
  const one = row(
    p('Oct 6, 2031'),
    p('X'),
    p('Rye &amp; oats', 'Come by: ') +
      `<ul><li>${a('https://bread.example/?a=1', 'our shop')}</li></ul>`,
    p(a('https://files.example/dot.png', 'dot.png')),
    p('Approved'),
  )
  // A picture in the document comes along, where it is one that posts can have.
  const two = row(
    p('Oct 13, 2031'),
    p('Facebook'),
    // Words struck through are taken out.
    '<p class="c1"><span>Corn </span><span class="c8 c9">&amp; wheat </span><span>bread</span><sup><a href="#cmnt1" id="cmnt_ref1">[a]</a></sup></p>',
    p(`<img alt="A round &amp; dark loaf" src="data:image/png;base64,${PNG.toString('base64')}">`),
    p('Approved'),
  )
  const three = row(
    p('Oct 14, 2031'),
    p('X'),
    p('Only drawn'),
    p('<img src="data:image/svg+xml;base64,AAAA">'),
    p('Approved'),
  )
  const four = row(
    p('Oct 15, 2031'),
    p('X'),
    p('One of two'),
    p(
      `<img src="data:image/png;base64,${PNG.toString('base64')}"><img src="data:image/svg+xml;base64,AAAA">`,
    ),
    p('Approved'),
  )
  doc(week('Week 1', one), week('Week 2', two, three, four))
  const link = `https://docs.google.com/document/d/${id}/edit?usp=sharing`
  const [tab, other] = await c.ok('posts.fromSheet', { link })
  expect([tab.name, other.name]).toEqual(['Week 1', 'Table 2'])
  await c.ok('followedSheets.add', {
    link,
    tab: 'Week 1',
    channels: [],
    become: 'now',
    dayFirst: false,
  })
  const text = 'Rye & oats\nCome by:\n[our shop](https://bread.example/?a=1)'
  await until(async () => (await of('Corn bread')).length === 1)
  expect(await of(text)).toMatchObject([
    {
      status: 'scheduled',
      scheduledAt: new Date('2031-10-06T09:00:00Z'),
      channels: ['x'],
      media: [{ name: 'dot.png' }],
    },
  ])
  expect(await of('Corn bread')).toMatchObject([
    {
      status: 'scheduled',
      channels: ['facebook'],
      media: [{ kind: 'image', alt: 'A round & dark loaf' }],
    },
  ])
  expect(await of('Only drawn')).toMatchObject([
    {
      status: 'draft',
      note: 'Its picture is only in the sheet. Add it here, or put a link to it in the sheet.',
    },
  ])
  expect(await of('One of two')).toMatchObject([{ status: 'draft', media: [{ kind: 'image' }] }])
  expect((await c.ok('followedSheets.list')).at(-1)).toMatchObject({
    title: 'PlanMay, Week 1',
    error: null,
  })
  // A row that was taken out takes its post along.
  doc(week('Week 1'), week('Week 2', two, three, four))
  await look()
  expect(await of(text)).toEqual([])
  // Without a table, its posts may stand below each other.
  const lines = (...words: string[]) => `<html><body>${p(...words)}</body></html>`
  up.state.sheets[`${id}/export?format=html`] = lines(
    'Hello team',
    'Date: 2031-10-20',
    'Caption: Rye',
    'in two lines',
    'Date: 2031-10-21',
    'Caption: Oats',
    '',
    'Image:',
    '<img src="data:image/svg+xml;base64,AAAA">',
  )
  expect(await c.ok('posts.fromSheet', { link })).toMatchObject([
    {
      csv: 'Date,Caption,Image\r\n2031-10-20,"Rye\nin two lines",\r\n2031-10-21,Oats,[photo]',
    },
  ])
  // What only looks like a name or a title is a part of the text, and what an assistant says is not.
  up.state.sheets[`${id}/export?format=html`] = lines(
    'Caption: First',
    '**Hotline:** 12345',
    'Day 1 of our sale',
    'Monday',
    'Bread keeps well.',
    '',
    'Post 2',
    'caption: Second',
    'Order by Friday.',
    'Would you like me to add hashtags?',
  )
  expect(await c.ok('posts.fromSheet', { link })).toMatchObject([
    {
      csv: 'Caption\r\n"First\n**Hotline:** 12345\nDay 1 of our sale\nMonday\nBread keeps well."\r\n"Second\nOrder by Friday."',
    },
  ])
  // With a number and what it is about over each.
  up.state.sheets[`${id}/export?format=html`] = lines(
    'Posts for May',
    'Post 1: New arrival',
    'Rye, warm.',
    'Post 2: Tip',
    'Keep it dry.',
  )
  expect(await c.ok('posts.fromSheet', { link })).toMatchObject([
    { csv: 'Caption\r\n"Rye, warm."\r\nKeep it dry.' },
  ])
  up.state.sheets[`${id}/export?format=html`] = lines('Hello team')
  expect(await c.err('posts.fromSheet', { link })).toContain('There is no plan in this document.')
  expect(
    await c.err('posts.fromSheet', {
      link: 'https://docs.google.com/document/d/1NotSharedNotSharedNotShared/edit',
    }),
  ).toContain('press Share')
})
