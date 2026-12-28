// Moving to another computer with a backup that was downloaded, all in the browser.
import { expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

import { browser, gone, openBrowser, s, see, shot, track, up } from './browser'
import { connectAll, type Server, signIn, startServer, tmp, until, uploadPng } from './harness'
import { startS3 } from './upstream'

openBrowser()

/** Signs in on a server just started, which shows its first screen. */
async function first(at: Server) {
  const page = track(await (await browser.newContext()).newPage())
  await page.goto(at.base)
  await page.locator('#code-in').fill(await at.code('full', 'New laptop'))
  await page.getByRole('button', { name: 'Unlock workspace' }).click()
  await gone(page.locator('#code-in'))
  return page
}

/** The server went down to restore: Docker starts it again at the same address. */
async function backUp(at: Server) {
  expect(await at.proc.exited).toBe(0)
  return startServer({ upstream: up.url, dataDir: at.dataDir, port: at.port, noUrl: true })
}

test('a downloaded backup brings everything to a new server, from its first screen', async () => {
  const c = await signIn(s, 'full', 'Old computer')
  await c.ok('settings.finishSetup')
  await connectAll(c)
  const photo = await uploadPng(c, 'beach.png')
  await c.ok('posts.save', {
    channels: ['x'],
    text: 'Written on the old computer',
    media: [{ id: photo.id }],
    action: 'draft',
  })
  const file = join(tmp('wp-download'), 'wingpost-2026-12-28.tar')
  await Bun.write(file, await (await c.fetch('api/backup')).bytes())

  let own = await startServer({ upstream: up.url, noUrl: true })
  try {
    const page = await first(own)
    await see(page.getByText('Moving from another server?'))
    await page.getByRole('button', { name: 'Restore a backup' }).click()
    const button = page.getByRole('button', { name: 'Restore a file' })
    await see(button)
    // Far down that page: it is in view.
    await until(() => button.evaluate((b) => b.getBoundingClientRect().bottom < innerHeight))
    await page.getByLabel('Backup file').setInputFiles(file)
    await see(page.locator('.bk-file'), 'wingpost-2026-12-28.tar')
    await see(page.locator('.bk-file'), 'stop it first')
    // Not encrypted: no password to enter.
    expect(await page.getByLabel('Its backup password').count()).toBe(0)
    await shot(page, 'restore-a-file')
    // Changed your mind: nothing happens.
    await page.getByRole('button', { name: 'Cancel' }).click()
    await gone(page.locator('.bk-file'))
    await page.getByLabel('Backup file').setInputFiles(file)
    // The old server says it is well, and is gone a moment later: too early to reload.
    await page.route('**/healthz', (r) => r.fulfill({ body: 'ok' }))
    await page.getByRole('button', { name: 'Restore this file' }).click()
    await see(page.locator('.bk-status'), 'Restoring…')
    await own.proc.exited
    await Bun.sleep(1500)
    await see(page.locator('.bk-status'), 'Restoring…')
    own = await backUp(own)
    // The page reloads by itself, still signed in.
    await gone(page.locator('.bk-status'))
    await see(page.getByRole('button', { name: 'Restore a file' }))
    await page.goto(`${own.base}queue`)
    await page.getByRole('button', { name: /^Drafts/ }).click()
    await see(page.getByText('Written on the old computer'))
    await page.goto(`${own.base}settings/activity`)
    await see(page.getByText('Restored wingpost-2026-12-28.tar, asked by New laptop.'))
    const now = await signIn(own, 'full', 'API')
    expect((await now.fetch(photo.path)).status).toBe(200)
    expect((await now.ok<any[]>('channels.list')).filter((x) => x.status === 'ok')).toHaveLength(3)
    // Both servers would send: the queue waits until you say so.
    expect((await now.ok('state')).queuePaused).toBe(true)
    // The file held every key: no copy of it stays.
    for (const dir of ['media', 'backups'])
      expect(
        readdirSync(join(own.dataDir, dir)).filter((f) => /\.part$|\.tar$|^\./.test(f)),
      ).toEqual([])
    await page.context().close()
  } finally {
    await own.stop()
  }
})

test('an encrypted backup asks for its password, and a wrong one can be corrected without sending the file again', async () => {
  const s3 = startS3()
  const old = await startServer({ upstream: up.url })
  let own = await startServer({ upstream: up.url, noUrl: true })
  try {
    const c = await signIn(old, 'full', 'Old computer')
    await c.ok('backup.saveStorage', {
      endpoint: s3.endpoint,
      bucket: s3.bucket,
      region: '',
      prefix: '',
      accessKeyId: s3.accessKeyId,
      secretAccessKey: 's3-secret-value',
      password: 'correct horse battery',
    })
    const photo = await uploadPng(c, 'in-the-storage.png')
    const { name } = await c.ok('backup.now')
    const file = join(tmp('wp-download'), name)
    await Bun.write(file, s3.objects.get(name)!)

    const page = await first(own)
    let sent = 0
    page.on('request', (r) => {
      if (r.url().includes('api/media?')) sent++
    })
    await page.getByRole('button', { name: 'Restore a backup' }).click()
    await page.getByLabel('Backup file').setInputFiles(file)
    await page.getByRole('button', { name: 'Restore this file' }).click()
    await see(page.locator('.toast'), 'This backup is encrypted. Enter its password.')
    await page.getByLabel('Its backup password').fill('wrong horse')
    await page.getByRole('button', { name: 'Restore this file' }).click()
    await see(page.locator('.toast'), 'Wrong backup password. Nothing was changed.')
    await page.getByLabel('Its backup password').fill('correct horse battery')
    await page.getByRole('button', { name: 'Restore this file' }).click()
    await see(page.locator('.bk-status'), 'Restoring…')
    expect(sent).toBe(1)
    own = await backUp(own)
    // The photo was only in the storage, which the backup names.
    const now = await signIn(own, 'full', 'API')
    expect((await now.fetch(photo.path)).status).toBe(200)
    // The password is told to nobody.
    expect(JSON.stringify(await now.ok('audit.list', {}))).not.toContain('horse')
    await page.context().close()
  } finally {
    await own.stop()
    await old.stop()
    void s3.stop()
  }
})

test('a backup in the storage, made with another password, asks for that one', async () => {
  const s3 = startS3()
  const storage = {
    endpoint: s3.endpoint,
    bucket: s3.bucket,
    region: '',
    prefix: '',
    accessKeyId: s3.accessKeyId,
    secretAccessKey: 's3-secret-value',
  }
  const old = await startServer({ upstream: up.url })
  let own = await startServer({ upstream: up.url })
  try {
    const c = await signIn(old, 'full', 'Old computer')
    await c.ok('backup.saveStorage', { ...storage, password: 'correct horse battery' })
    const photo = await uploadPng(c, 'encrypted-too.png')
    const { name } = await c.ok('backup.now')

    const api = await signIn(own, 'full', 'API')
    await api.ok('settings.finishSetup')
    await api.ok('backup.saveStorage', { ...storage, password: 'a new one for here' })
    const page = await first(own)
    await page.goto(`${own.base}settings/backup`)
    await page.getByRole('button', { name: `Restore ${name}` }).click()
    const password = page.getByLabel('Its backup password')
    // The one saved here is tried first.
    expect(await password.count()).toBe(0)
    await page.getByRole('button', { name: 'Restore this backup' }).click()
    await see(page.locator('.toast'), 'needs a password other than the one saved here')
    await password.fill('correct horse battery')
    await shot(page, 'restore-with-password')
    await password.press('Enter')
    await see(page.locator('.bk-status'), 'Restoring…')
    own = await backUp(own)
    const now = await signIn(own, 'full', 'API')
    expect((await now.fetch(photo.path)).status).toBe(200)
    await page.context().close()
  } finally {
    await own.stop()
    await old.stop()
    void s3.stop()
  }
})

test('a file that is no backup changes nothing, and only full access can restore one', async () => {
  const own = await startServer({ upstream: up.url })
  try {
    const c = await signIn(own, 'full', 'API')
    await c.ok('settings.finishSetup')
    await c.ok('posts.save', { channels: [], text: 'Still here', action: 'draft' })
    const file = join(tmp('wp-download'), 'holiday.tar')
    await Bun.write(file, 'not a backup at all')
    const page = await first(own)
    await page.goto(`${own.base}settings/backup`)
    await page.getByLabel('Backup file').setInputFiles(file)
    await page.getByRole('button', { name: 'Restore this file' }).click()
    await see(
      page.locator('.toast'),
      'holiday.tar is not a Wingpost backup or is damaged. Nothing was changed.',
    )
    // Pressed again, it is sent again: the server did not keep it.
    const again = page.waitForResponse((r) => r.url().includes('api/media?'))
    await page.getByRole('button', { name: 'Restore this file' }).click()
    expect((await again).status()).toBe(200)
    await see(page.getByRole('button', { name: 'Restore this file' }))
    expect(await page.getByText('not here any more').count()).toBe(0)
    expect(readdirSync(join(own.dataDir, 'backups'))).toEqual([])
    expect(readdirSync(join(own.dataDir, 'media'))).toEqual([])
    expect(await c.ok<any[]>('posts.list')).toHaveLength(1)
    expect(own.proc.exitCode).toBeNull()

    const phone = await signIn(own, 'write', 'Phone')
    const id = 'a'.repeat(20)
    expect((await phone.call('backup.restore', { name: 'x.tar', sent: id })).status).toBe(403)
    expect(await c.err('backup.restore', { name: 'x.tar', sent: id })).toContain(
      'The file is not here any more. Pick it again.',
    )
    await page.context().close()
  } finally {
    await own.stop()
  }
})
