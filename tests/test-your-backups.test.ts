// Once a week the newest backup is opened, to see that it can be restored.
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, phoneKeys, serverDb, signIn, until, uploadPng } from './harness'
import { startS3 } from './upstream'

openBrowser()

let c: Client
const s3 = startS3()
const phone = phoneKeys()
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
  await c.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
  await uploadPng(c, 'bread.png')
  await c.ok('backup.saveStorage', {
    endpoint: s3.endpoint,
    bucket: s3.bucket,
    accessKeyId: s3.accessKeyId,
    secretAccessKey: 's3-secret-value',
  })
})
afterAll(() => void s3.stop())

const tried = async () => (await c.ok('backup.state')).tried
const told = () =>
  up
    .find((x) => x.path === '/phone')
    .map((x) => phone.read(x.body))
    .filter((x) => x.title.includes('failed its test'))
/** The next hourly look, so many days after the last test. */
const look = async (days: number) => {
  using db = serverDb(s)
  db.run(
    `UPDATE settings SET value = json_set(value, '$.at', ${Date.now() - days * 86400_000}) WHERE key = 'backupTried'`,
  )
  const pending = "FROM jobs WHERE kind = 'backup.try' AND status = 'pending' AND run_at > 0"
  await until(async () => db.query(`SELECT 1 ${pending}`).get())
  db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'backup.try'")
  await until(async () => db.query(`SELECT 1 ${pending}`).get())
  return tried()
}

test('the newest backup is opened once a week, and Settings says that it can be restored', async () => {
  expect(await look(0)).toBeNull()
  await c.ok('backup.now')
  const first = await look(0)
  expect(first).toMatchObject({ error: null })
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'full', 'Desk')
  await page.goto(`${s.base}settings/backup`)
  await see(page.getByText(/Last tested .*: it can be restored\./))
  await shot(page, 'backup-tested')
  await page.close()
  expect(errors).toEqual([])
  // Not again within a week.
  const at = (await look(6)).at
  expect(Date.now() - at.getTime()).toBeGreaterThan(5 * 86400_000)
  expect(Date.now() - (await look(8)).at.getTime()).toBeLessThan(60_000)
})

test('one that lacks a photo, or is damaged, says so, and your phone tells you the day after', async () => {
  const photo = [...s3.objects.keys()].find((k) => k.includes('media/'))!
  s3.objects.delete(photo)
  expect((await look(8)).error).toContain('A photo or video it needs is not in the storage')
  expect(told()).toEqual([])
  expect((await look(2)).error).toContain('A photo or video')
  expect(told()).toHaveLength(1)
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'full', 'Desk 2')
  await page.goto(`${s.base}settings/backup`)
  await see(page.getByText('The newest backup failed its test'))
  await shot(page, 'backup-tested-bad')
  await page.close()
  // Once, not each day.
  await look(2)
  expect(told()).toHaveLength(1)
  // The next backup sends the photo again.
  await c.ok('backup.now')
  expect(s3.objects.has(photo)).toBe(true)
  expect(await look(2)).toMatchObject({ error: null })

  const { name } = (await c.ok('backup.state')).last!
  const whole = s3.objects.get(name)!
  s3.objects.set(name, whole.slice(0, whole.length / 2))
  expect((await look(8)).error).toContain('damaged')
  s3.objects.set(name, whole)
  expect(await look(2)).toMatchObject({ error: null })
  // What was fetched for it is gone from this server.
  expect(readdirSync(join(s.dataDir, 'backups'))).toEqual([])
})

test('one made with an older password is not tested with the new one', async () => {
  await c.ok('backup.saveStorage', { password: 'first long password' })
  await c.ok('backup.now')
  expect(Date.now() - (await look(8)).at.getTime()).toBeLessThan(60_000)
  await c.ok('backup.saveStorage', { password: 'another long password' })
  const { at } = await look(8)
  expect(Date.now() - at.getTime()).toBeGreaterThan(7 * 86400_000)
  await c.ok('backup.now')
  expect(Date.now() - (await look(8)).at.getTime()).toBeLessThan(60_000)
})

test('while backups fail, only that is told', async () => {
  s3.state.fail = 1000
  expect((await c.call('backup.now')).status).not.toBe(200)
  const { at } = await look(8)
  expect(Date.now() - at.getTime()).toBeGreaterThan(7 * 86400_000)
  s3.state.fail = 0
})
