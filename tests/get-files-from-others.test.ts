// The cook has the photos, you write the posts: a link with which others send you files.
import { beforeAll, expect, test } from 'bun:test'

import { devices } from 'playwright'

import { browser, login, openBrowser, s, see, shot, track, translatePage, up } from './browser'
import {
  type Client,
  cutOff,
  mp4,
  phoneKeys,
  photo,
  serverDb,
  signIn,
  until,
  uploadPng,
} from './harness'

openBrowser()
let c: Client
let link = ''
const phone = phoneKeys()

beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
  await c.ok('settings.saveGeneral', { workspaceName: 'Bean & Co.' })
  await c.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
})
const send = (key: string, name = 'x.png') =>
  fetch(`${s.base}api/media?${new URLSearchParams({ name, pass: key })}`, {
    method: 'POST',
    body: photo(30, 30),
  })
const keyOf = (url: string) => url.split('/u/')[1]

test('you make the link in Media, and staff send photos and videos without signing in', async () => {
  await uploadPng(c, 'secret-plan.png')
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'full', 'Desk')
  await page.goto(new URL('media', s.base).href)
  await page.getByRole('button', { name: 'Get files from others' }).click()
  await page.getByRole('button', { name: 'Make a link' }).click()
  link = await page.getByLabel('Link to share').inputValue()
  await see(page.getByRole('dialog'), 'The link works until you stop it.')
  await shot(page, 'files-link')
  // Later the files come first, and the link is one press away.
  await page.reload()
  await page.getByRole('button', { name: 'Get files from others' }).click()
  expect(await page.getByLabel('Link to share').inputValue()).toBe(link)
  await page.setViewportSize({ width: 360, height: 740 })
  expect(await cutOff(page, 360)).toEqual([])
  await shot(page, 'files-link-phone')
  await page.setViewportSize({ width: 1280, height: 900 })

  const cook = track(await (await browser.newContext(devices['iPhone 13'])).newPage())
  const loaded: string[] = []
  cook.on('request', (r) => loaded.push(new URL(r.url()).pathname))
  await cook.goto(link)
  const main = cook.getByRole('main')
  await see(
    main,
    'Bean & Co. asks you for photos and videos to post on social media. Only they see what you send.',
  )
  await shot(cook, 'send-files')
  expect(loaded.join()).toContain('/assets/AddFiles-')
  expect(loaded.join()).not.toContain('/assets/App-')
  expect(await (await fetch(link)).text()).toContain('Add photos and videos · Bean &amp; Co.')
  await cook.getByLabel('Your name (optional)').fill('Minh')
  // They read it in their own language.
  await translatePage(cook)
  const choose = async (button: string, ...list: [string, Uint8Array, string][]) => {
    const picker = cook.waitForEvent('filechooser')
    await cook.getByRole('button', { name: button }).click()
    await (
      await picker
    ).setFiles(list.map(([name, b, mimeType]) => ({ name, mimeType, buffer: Buffer.from(b) })))
  }
  await choose(
    'Choose files',
    ['cake.png', photo(40, 40), 'image/png'],
    ['oven.mp4', mp4(5), 'video/mp4'],
  )
  await see(main, 'Thank you, they have arrived. You can close this page.')
  await see(cook.getByRole('list', { name: 'Sent' }), 'oven.mp4')
  await choose('Send more', ['bread.png', photo(41, 41), 'image/png'])
  await see(cook.getByRole('list', { name: 'Sent' }), 'bread.png')
  await shot(cook, 'files-sent')
  expect(await main.innerText()).not.toContain('secret-plan')
  await cook.close()

  // They are in your library, and Activity says from whom.
  const { items } = await c.ok('media.list')
  expect(items.map((m: any) => m.name)).toEqual([
    'bread.png',
    'oven.mp4',
    'cake.png',
    'secret-plan.png',
  ])
  const [last] = await c.ok('audit.list', { action: 'media.*' })
  expect(last).toMatchObject({
    summary: 'Uploaded bread.png',
    actor: expect.stringContaining('Minh, with your link for files'),
  })
  expect(JSON.stringify(await c.ok('audit.list', {}))).not.toContain(keyOf(link))
  await page.close()
})

/** What your phone said of files that came. */
const heard = (of = 'files') =>
  up
    .find((x) => x.path === '/phone')
    .map((x) => phone.read(x.body))
    .filter((m) => m.tag.startsWith(of))
/** As if no file had come for two minutes. */
const quiet = () => {
  const n = heard().length
  serverDb(s).run("UPDATE jobs SET run_at = 0 WHERE kind = 'files.got'")
  return until(async () => heard()[n])
}

test('your phone says once what came, not for each file', async () => {
  expect(heard()).toEqual([])
  expect(await quiet()).toMatchObject({
    title: 'Minh sent you 3 files',
    url: new URL('media', s.base).href,
  })
})

test('the link opens nothing else, and ends when you stop it', async () => {
  const key = keyOf(link)
  const guest = (path: string) => fetch(s.base + path)
  const [cake] = (await c.ok('media.list')).items
  expect((await guest(`${cake.path}?pass=${key}`)).status).toBe(401)
  expect((await guest(`api/rpc/media/list?pass=${key}`)).status).toBeGreaterThanOrEqual(400)
  // Your own files keep their covers.
  const mine = (await c.ok('media.list')).items.at(-1)
  const cover = async (id: string) =>
    (
      await fetch(`${s.base}api/media/${id}/still?pass=${key}`, {
        method: 'POST',
        body: photo(9, 9),
      })
    ).status
  expect(await cover(mine.id)).toBe(401)
  expect((await send(key.replace(/.$/, (x) => (x === '0' ? '1' : '0')))).status).toBe(400)
  const film = await fetch(`${s.base}api/media?name=film.mp4&pass=${key}`, {
    method: 'POST',
    body: mp4(3),
  }).then((r) => r.json())
  expect(await cover(film.id)).toBe(200)
  expect((await quiet()).title).toBe('Someone sent you a file')
  // At a party many send something: not all their names.
  for (const by of ['Ann', 'Bo', 'Cy', 'Di'])
    await fetch(`${s.base}api/media?name=${by}.png&pass=${key}&by=${by}`, {
      method: 'POST',
      body: photo(9, 9),
    })
  expect((await quiet()).title).toBe('4 people sent you 4 files')

  // Those who only read, or write drafts, do not make one.
  const draft = await signIn(s, 'draft', 'Helper')
  expect((await draft.call('media.setLink', { on: true })).status).toBe(403)

  await c.ok('media.setLink', { on: false })
  const no = await send(key)
  expect([no.status, await no.text()]).toEqual([
    400,
    expect.stringContaining('Ask the person who sent it to you for a new one.'),
  ])
  const page = track(await browser.newPage())
  await page.goto(link)
  await see(page.getByRole('main'), 'This link does not work any more')
  await page.close()
  // Made again, it is another one.
  const again = await c.ok('media.setLink', { on: true })
  expect(again.link).not.toBe(link)
  expect((await send(key)).status).toBe(400)
  expect((await send(keyOf(again.link))).status).toBe(200)
  expect((await c.ok('audit.list', { action: 'media.link' })).map((x: any) => x.summary)).toEqual([
    'Made a link for others to send files',
    'Stopped the link to send files',
    'Made a link for others to send files',
  ])
})

test('to put up in the kitchen, the link has a QR code, once others can open its address', async () => {
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'full', 'Wall')
  const open = async () => {
    await page.goto(new URL('media', s.base).href)
    await page.getByRole('button', { name: 'Get files from others' }).click()
    await see(page.getByRole('dialog'), 'The link works until you stop it.')
  }
  const code = page.getByRole('img', { name: 'QR code of this link' })
  await open()
  expect(await code.count()).toBe(0)
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  await open()
  await see(code)
  await shot(page, 'files-link-qr')
  await page.close()
})

test('what someone adds to a shared folder you follow comes to Media by itself', async () => {
  const spring = 'https://drive.google.com/drive/folders/team?usp=sharing'
  await c.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
  up.state.folders.team = [['shared1', 'Before.png', 'image/png']]
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'write', 'Follower')
  await page.goto(new URL('media', s.base).href)
  await page.getByRole('button', { name: 'Get files from others' }).click()
  const dialog = page.getByRole('dialog')
  const field = dialog.getByLabel('Link of the folder')
  const follow = dialog.getByRole('button', { name: 'Follow', exact: true })
  await field.fill('https://files.example/article')
  await follow.click()
  await see(page.locator('.toast'), 'This is not the link of a shared folder or album')
  await field.fill(spring)
  await follow.click()
  await see(page.locator('.toast'), 'Following Spring')
  await see(dialog.getByRole('link', { name: 'Spring' }))
  // Another link of the same folder is not another one.
  await field.fill('https://drive.google.com/drive/u/0/folders/team')
  await follow.click()
  await see(page.locator('.toast', { hasText: 'followed already' }))
  await shot(page, 'files-follow')
  await page.setViewportSize({ width: 360, height: 740 })
  expect(await cutOff(page, 360)).toEqual([])
  await shot(page, 'files-follow-phone')
  await page.setViewportSize({ width: 1280, height: 900 })

  const names = async () => (await c.ok('media.list')).items.map((m: any): string => m.name)
  const look = async () => {
    up.clear()
    serverDb(s).run("UPDATE jobs SET run_at = 0 WHERE kind = 'folders' AND status = 'pending'")
    await until(async () => up.find((x) => x.path === '/embeddedfolderview').length > 0)
    await until(async () => {
      const q = serverDb(s).query(
        "SELECT run_at FROM jobs WHERE kind = 'folders' AND status = 'pending'",
      )
      return !!(q.get() as { run_at: number } | null)?.run_at
    })
  }
  const before = await names()
  // What was there stays there. What is new comes, once, and one that is not shared is named.
  up.state.folders.team.push(
    ['shared4', 'New.png', 'image/png'],
    ['private', 'Mine.png', 'image/png'],
  )
  await look()
  expect(await names()).toEqual(['plain.png', ...before])
  expect(await until(async () => heard('folder')[0])).toMatchObject({
    title: 'A new file from Spring',
    url: expect.stringMatching(/\/media$/),
  })
  await page.reload()
  await page.getByRole('button', { name: 'Get files from others' }).click()
  await see(dialog, 'Is it shared with anyone who has the link?')
  for (let i = 0; i < 3; i++) await look()
  expect(await names()).toEqual(['plain.png', ...before])
  expect(up.find((x) => x.path.includes('id=private'))).toHaveLength(0)
  expect(await c.ok('followedFolders.list')).toMatchObject([{ title: 'Spring', error: null }])

  const log = (await c.ok('audit.list', { action: 'media.upload' })).map(
    (x: any): string => x.summary,
  )
  expect(log).toContainEqual(
    expect.stringMatching(
      /^Left out a new file in Spring: .*Is it shared with anyone who has the link\?$/,
    ),
  )
  expect(log.join()).not.toContain('https:')

  // One that cannot be read for a day is told of once.
  up.fail['/embeddedfolderview'] = { status: 404, body: {}, times: 9 }
  await look()
  expect(heard('folder')).toEqual([])
  serverDb(s).run(
    `UPDATE settings SET value = json_set(value, '$[0].badSince', 1000) WHERE key = 'folders'`,
  )
  await look()
  expect(await until(async () => heard('folder')[0])).toMatchObject({
    title: 'No new files from Spring for a day',
    body: 'It could not be read: Is this folder shared with anyone who has the link?',
  })
  await look()
  expect(heard('folder')).toEqual([])
  delete up.fail['/embeddedfolderview']

  await dialog.getByRole('button', { name: 'Stop', exact: true }).click()
  await dialog.getByRole('button', { name: 'Click again to stop' }).click({ delay: 500 })
  await see(page.locator('.toast'), 'Followed no more.')
  expect(await c.ok('followedFolders.list')).toEqual([])
  expect(await names()).toContain('plain.png')
  await page.close()
})
