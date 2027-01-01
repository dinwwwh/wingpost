import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { indexTar, type TarSource, tarStream } from '../src/core/tar'
import {
  ageStoredFiles,
  BIN,
  client,
  connectAll,
  connectDiscord,
  connectLinkedIn,
  connectMastodon,
  freePort,
  listFiles,
  mcpClient,
  memoryRise,
  phoneKeys,
  photo,
  pty,
  runCli,
  type Server,
  serverDb,
  signIn,
  signInOn,
  startServer,
  tmp,
  until,
  upload,
  uploadPng,
  waitForPost,
} from './harness'
import { holdNext, startS3, startUpstream } from './upstream'

const writeTar = (entries: TarSource[]) => new Response(tarStream(entries))

// The system tar, run next to the file: GNU tar on Windows reads C:\... as a remote host.
const tar = (...args: string[]) => {
  const file = args.pop()!
  return Bun.spawnSync(['tar', ...args, basename(file)], { cwd: dirname(file) })
}
const tarList = (file: string) => tar('-tf', file).stdout.toString().trim().split('\n')
const tarCat = (file: string, name: string) => {
  const p = Bun.spawnSync(['tar', '-xOf', basename(file), name], { cwd: dirname(file) })
  return p.stdout.toString()
}
/** What Settings › Backup saves for the test storage; `extra` sets the secret and password. */
const storageOf = (s3: ReturnType<typeof startS3>, extra: object) => ({
  endpoint: s3.endpoint,
  bucket: s3.bucket,
  region: '',
  prefix: '',
  accessKeyId: s3.accessKeyId,
  ...extra,
})
const DATA_TOP = new Set([
  'wingpost.sqlite',
  'wingpost.sqlite-wal',
  'wingpost.sqlite-shm',
  'wingpost.lock',
  'media',
  'backups',
  'logs',
])

describe('backups', () => {
  test('backups go to S3 storage, plain or encrypted, and restore from there or a file', async () => {
    const up = startUpstream()
    const s3 = startS3()
    const s = await startServer({ upstream: up.url })
    const c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    const m = await uploadPng(c, 'cover.png')
    const draft = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Kept across restore',
      media: [{ id: m.id }],
      action: 'draft',
    })
    // Nothing is written outside the data folder.
    for (const f of readdirSync(s.dataDir)) expect(DATA_TOP.has(f)).toBe(true)

    let st = await c.ok('backup.state')
    expect(st.storage).toBe(null)
    expect(st.parts.map((p: any) => p.path)).toEqual([
      'wingpost.sqlite',
      'media/',
      'backups/',
      'logs/',
    ])
    expect(await c.err('backup.now')).toBe('400 Set up backup storage first')
    // Saving checks the storage first; a wrong key or bucket is refused with a plain reason.
    const storage = {
      endpoint: s3.endpoint,
      bucket: s3.bucket,
      region: '',
      prefix: '/wingpost/',
      accessKeyId: s3.accessKeyId,
      secretAccessKey: 's3-secret-value',
    }
    const bad = await c.call('backup.saveStorage', { ...storage, accessKeyId: 'WRONG' })
    expect(bad.status).toBe(400)
    expect(JSON.stringify(bad.error)).toContain('access key ID is not valid')
    const nob = await c.call('backup.saveStorage', { ...storage, bucket: 'nope' })
    expect(JSON.stringify(nob.error)).toContain('bucket does not exist')
    expect(await c.err('backup.saveStorage', { ...storage, endpoint: 's3 amazon' })).toBe(
      '400 Enter the endpoint as a full URL, like https://s3.us-east-1.amazonaws.com',
    )
    expect(await c.err('backup.saveStorage', { ...storage, bucket: ' ' })).toBe(
      '400 Enter the bucket and access key ID',
    )
    expect(await c.err('backup.saveStorage', { ...storage, secretAccessKey: '' })).toBe(
      '400 Enter the secret access key',
    )
    expect(await c.err('backup.saveStorage', { ...storage, password: 'short' })).toBe(
      '400 Use a backup password of at least 10 characters, or leave it empty',
    )
    expect((await c.ok('backup.state')).storage).toBe(null)
    // Test connection checks what is typed, before anything is saved.
    expect((await c.ok('backup.test', storage)).ok).toBe(true)
    expect(
      JSON.stringify((await c.call('backup.test', { ...storage, bucket: 'nope' })).error),
    ).toContain('bucket does not exist')
    expect((await c.ok('backup.state')).storage).toBe(null)
    // Copied from a page, with signs around it that nobody sees.
    const saved = await c.ok('backup.saveStorage', {
      ...storage,
      endpoint: `\u2068${storage.endpoint}\u2069`,
      accessKeyId: `${storage.accessKeyId}\u200B`,
      secretAccessKey: `${storage.secretAccessKey}\u200B`,
    })
    expect(saved.storage).toMatchObject({
      endpoint: storage.endpoint,
      accessKeyId: storage.accessKeyId,
      prefix: 'wingpost/',
    })
    expect(saved.secretUpdatedAt).not.toBe(null)
    expect(saved.passwordUpdatedAt).toBe(null)
    expect([...s3.objects.keys()]).toEqual([]) // the test file is cleaned up
    // Once saved, the secret need not be typed again.
    expect((await c.ok('backup.test', { ...saved.storage })).ok).toBe(true)

    // Without a password: a plain tar of the database, and the photo beside it.
    const plain = await c.ok('backup.now')
    expect(plain.name).toMatch(/^wingpost-\d{8}-\d{6}\.tar$/)
    const plainFile = join(tmp('wp-s3'), plain.name)
    await Bun.write(plainFile, s3.objects.get(`wingpost/${plain.name}`)!)
    // Inside is the photo's small copy, made when it was uploaded.
    expect(tarList(plainFile).toSorted()).toEqual(
      ['wingpost.sqlite', 'files.json', `${m.path}.thumb.webp`].toSorted(),
    )
    expect(s3.objects.get(`wingpost/${m.path}`)!.length).toBeGreaterThan(0)

    // With a password: encrypted on the way out (age format), and the password is never shown.
    await c.ok('backup.saveStorage', {
      ...storage,
      secretAccessKey: '',
      password: 'Ngựa đúng, cà phê'.normalize('NFD'),
    })
    await Bun.sleep(1100) // names carry the second
    const enc = await c.ok('backup.now')
    expect(enc.name).toEndWith('.tar.age')
    const encBytes = s3.objects.get(`wingpost/${enc.name}`)!
    expect(Buffer.from(encBytes.subarray(0, 21)).toString()).toBe('age-encryption.org/v1')
    expect(Buffer.from(encBytes).includes(Buffer.from('Kept across restore'))).toBe(false)
    st = await c.ok('backup.state')
    expect(st.backups.map((b: any) => b.name)).toEqual([enc.name, plain.name])
    expect(st.passwordUpdatedAt).not.toBe(null)
    const shown = JSON.stringify([st, await c.ok('audit.list', {}), await c.ok('state')])
    for (const secret of ['s3-secret-value', 'correct horse battery'])
      expect(shown).not.toContain(secret)

    // Only Full may change or run backups; others can look.
    const r = await signIn(s, 'write', 'Phone')
    expect((await r.call('backup.now')).status).toBe(403)
    expect((await r.call('backup.saveStorage', storage)).status).toBe(403)
    expect((await r.ok('backup.state')).backups.length).toBe(2)
    expect((await r.fetch('api/backup')).status).toBe(403)

    // A failed backup is kept and shown until one works again.
    s3.state.fail = 100
    expect((await c.call('backup.now')).status).toBe(400)
    st = await c.ok('backup.state')
    expect(st.error.message).toContain('InternalError')
    expect(st.last.name).toBe(enc.name)
    expect((await c.ok('state')).backupFailing.lastAt).toEqual(st.last.at)
    // Only Full sessions, who can fix it, are told.
    expect((await r.ok('state')).backupFailing).toBe(null)
    s3.state.fail = 0

    // Keeping the last 1 deletes older backups after the next one.
    await c.ok('backup.saveSchedule', { every: 24, keep: 1 })
    await Bun.sleep(1100)
    ageStoredFiles(s)
    const cliB = await s.cli('backup')
    expect(cliB.code).toBe(0)
    const latest = cliB.out.trim()
    // The photo as sent before there was a password goes too.
    expect([...s3.objects.keys()]).toEqual([
      expect.stringMatching(/^wingpost\/media\/.+\.png\.\w{8}\.age$/),
      `wingpost/${latest}`,
    ])
    st = await c.ok('backup.state')
    expect(st.error).toBe(null)
    expect((await c.ok('state')).backupFailing).toBe(null)
    // The next one is a day after this one, and none when automatic backups are off.
    expect(st.nextAt.getTime() - st.last.at.getTime()).toBe(24 * 3600_000)
    await c.ok('backup.saveSchedule', { every: 0, keep: 1 })
    expect((await c.ok('backup.state')).nextAt).toBe(null)
    await c.ok('backup.saveSchedule', { every: 24, keep: 1 })
    const texts = (await c.ok<any[]>('audit.list', {})).map((e) => e.summary)
    expect(texts).toContain(`Saved the backup storage: ${s3.bucket} at ${s3.endpoint}`)
    expect(texts).toContain('Set a backup password')
    expect(texts).toContain(`Backed up to S3: ${enc.name}`)
    expect(texts).toContain('Set backups to run every day, keeping the last 1')

    // Download works without storage: a plain tar.
    const dl = await c.fetch('api/backup')
    expect(dl.status).toBe(200)
    expect(dl.headers.get('cache-control')).toBe('private, no-store')
    const dlFile = join(tmp('wp-dl'), 'dl.tar')
    await Bun.write(dlFile, dl)
    expect(tarList(dlFile).toSorted()).toEqual(
      ['wingpost.sqlite', m.path as string, `${m.path}.thumb.webp`].toSorted(),
    )

    // Export: readable JSON plus media, never secrets.
    const ex = await c.fetch('api/export')
    expect(ex.status).toBe(200)
    const exFile = join(tmp('wp-ex'), 'export.tar')
    await Bun.write(exFile, ex)
    const json = tarCat(exFile, 'export.json')
    const data = JSON.parse(json)
    expect(data.posts.map((p: any) => p.text)).toContain('Kept across restore')
    // Says which account each channel id in posts, replies and analytics is.
    expect(data.channels.find((x: any) => x.id === 'bluesky')).toEqual({
      id: 'bluesky',
      platform: 'bluesky',
      name: 'Bluesky',
      account: expect.objectContaining({ handle: expect.any(String) }),
    })
    for (const secret of [
      'app-pass-1234',
      'page-token',
      'x-acc-',
      'x-secret',
      'wps_',
      'wpt_',
      's3-secret-value',
    ])
      expect(json).not.toContain(secret)
    // Both files hold your data, so taking one is in Activity.
    const took = (await c.ok<any[]>('audit.list', { limit: 2 })).map((e) => e.summary)
    expect(took).toEqual(['Exported posts, replies, analytics and media', 'Downloaded a backup'])
    await c.ok('posts.remove', { id: draft.id })
    await s.stop()

    // Restore from storage by name on the same server: the saved password opens it, keys still work.
    const rs = await runCli(s.dataDir, 'restore', latest)
    expect(rs.code).toBe(0)
    expect(readdirSync(join(s.dataDir, 'backups')).filter((f) => f.startsWith('.'))).toEqual([])
    const s2 = await startServer({ upstream: up.url, dataDir: s.dataDir })
    const c2 = await signIn(s2, 'full', 'Again')
    expect((await c2.ok('posts.get', { id: draft.id })).text).toBe('Kept across restore')
    // Activity says what was put back, though the restored database never saw it.
    expect((await c2.ok<any[]>('audit.list', { action: 'backup.restore' }))[0].summary).toBe(
      `Restored ${latest} from the command line.`,
    )
    expect((await c2.fetch(m.path)).status).toBe(200)
    expect((await c2.ok('channels.test', { id: 'bluesky' })).ok).toBe(true)
    await s2.stop()

    // On a new server: an encrypted file needs the password, typed in a terminal.
    const encFile = join(tmp('wp-enc'), latest)
    await Bun.write(encFile, s3.objects.get(`wingpost/${latest}`)!)
    const fresh = tmp('wp-restored')
    const noTty = await runCli(fresh, 'restore', encFile)
    expect(noTty.code).not.toBe(0)
    expect(noTty.err).toContain('is encrypted')
    const t = pty(['restore', encFile, '--data', fresh])
    await t.see('Backup password')
    // Another keyboard writes the accents another way: it is the same password.
    t.send('Ngựa đúng, cà phê\r')
    await t.see('Restored')
    expect(await t.exit()).toBe(0)
    const s3s = await startServer({ upstream: up.url, dataDir: fresh })
    const c3 = await signIn(s3s, 'full')
    expect((await c3.ok('posts.get', { id: draft.id })).text).toBe('Kept across restore')
    // Keys come along, so nothing needs reconnecting, and they are still never shown.
    const bsky = (await c3.ok<any[]>('channels.list')).find((x) => x.id === 'bluesky')
    expect(bsky.fields.find((f: any) => f.key === 'appPassword').set).toBe(true)
    expect((await c3.ok('channels.test', { id: 'bluesky' })).ok).toBe(true)
    expect((await c3.ok('backup.test', (await c3.ok('backup.state')).storage)).ok).toBe(true)
    expect(
      JSON.stringify([await c3.ok('channels.list'), await c3.ok('backup.state')]),
    ).not.toContain('s3-secret-value')
    await s3s.stop()

    // A plain file restores without a password.
    const other = tmp('wp-restored-dl')
    expect((await runCli(other, 'restore', plainFile)).code).toBe(0)
    void up.stop()
    void s3.stop()
  })

  test('the export holds every post, however many there are', async () => {
    const s = await startServer({})
    const c = await signIn(s, 'full', 'Owner')
    const n = 1201
    for (let i = 0; i < n; i += 100)
      await Promise.all(
        Array.from({ length: Math.min(100, n - i) }, (_, j) =>
          c.ok('posts.save', { channels: [], text: `Post ${i + j}`, action: 'draft' }),
        ),
      )
    const file = join(tmp('wp-ex'), 'export.tar')
    await Bun.write(file, await c.fetch('api/export'))
    const texts = new Set(JSON.parse(tarCat(file, 'export.json')).posts.map((p: any) => p.text))
    expect(texts.size).toBe(n)
    expect(texts.has(`Post ${n - 1}`)).toBe(true)
    await s.stop()
  })

  test('exporting years of posts, replies and numbers keeps the app answering', async () => {
    const s = await startServer({})
    try {
      const c = await signIn(s, 'full', 'Owner')
      // 20,000 posts on 5 channels each, their numbers, and 50,000 replies.
      const db = serverDb(s)
      const now = Date.now()
      db.transaction(() => {
        for (let i = 0; i < 20_000; i++) {
          const at = now - (20_000 - i) * 3600_000
          db.run(
            `INSERT INTO posts (id, status, text, thread, scheduled_at, published_at, attempts, created_at, updated_at)
             VALUES (?, 'published', ?, '[]', ?, ?, 0, ?, ?)`,
            [`p${i}`, `Post number ${i} about something`, at, at, at, at],
          )
          for (const ch of ['x', 'facebook', 'bluesky', 'mastodon', 'threads']) {
            db.run(
              `INSERT INTO post_targets (post_id, channel_id, status, remote_id, remote_parts, published_at)
               VALUES (?, ?, 'published', ?, ?, ?)`,
              [`p${i}`, ch, `r${i}`, JSON.stringify([`r${i}`]), at],
            )
            db.run(
              `INSERT INTO metrics (post_id, channel_id, impressions, likes, reposts, replies, clicks, fetched_at)
               VALUES (?, ?, 100, 5, 1, 2, 0, ?)`,
              [`p${i}`, ch, now],
            )
          }
        }
        for (let i = 0; i < 50_000; i++)
          db.run(
            `INSERT INTO inbox (id, channel_id, remote_id, thread_key, post_id, post_text, author_name,
               author_handle, text, mine, reply_ref, created_at, read, done)
             VALUES (?, 'x', ?, ?, ?, 'Post text', 'Ann', 'ann', 'A reply with some words in it', 0, ?, ?, 1, 1)`,
            [`i${i}`, `m${i}`, `x:t${i % 12_000}`, `p${i % 20_000}`, `ref${i}`, now - i * 60_000],
          )
      })()
      db.close()
      // Another tab asks the server something over and over while the export is made.
      let worst = 0
      const done = new AbortController()
      const other = (async () => {
        while (!done.signal.aborted) {
          const t = performance.now()
          await c.ok('state')
          worst = Math.max(worst, performance.now() - t)
          await Bun.sleep(5)
        }
      })()
      const rise = memoryRise(s)
      const file = join(tmp('wp-ex'), 'export.tar')
      const start = performance.now()
      await Bun.write(file, await c.fetch('api/export'))
      const took = performance.now() - start
      done.abort()
      await other
      // An export that kept the server busy would hold an answer for as long as it takes.
      expect(worst).toBeLessThan(took / 3)
      expect(rise()).toBeLessThan(200)
      const out = JSON.parse(tarCat(file, 'export.json'))
      expect([out.posts.length, out.inbox.length, out.metrics.length]).toEqual([
        20_000, 50_000, 100_000,
      ])
      // In id order, which edits do not change.
      expect(out.posts.map((p: any) => p.id)).toEqual(out.posts.map((p: any) => p.id).toSorted())
      expect(out.posts.find((p: any) => p.id === 'p19999')).toMatchObject({
        text: 'Post number 19999 about something',
      })
      expect(out.channels).toEqual([])
    } finally {
      await s.stop()
    }
  })

  test('a wrong password restores nothing; removing the password or the storage leaves no secret', async () => {
    const s3 = startS3()
    const s = await startServer()
    const c = await signIn(s, 'full')
    const secrets = { secretAccessKey: 's3-secret-value', password: 'correct horse battery' }
    await c.ok('backup.saveStorage', storageOf(s3, secrets))
    const enc = await c.ok('backup.now')
    expect(enc.name).toEndWith('.tar.age')
    // A wrong password is refused, and nothing is written.
    const encFile = join(tmp('wp-enc'), enc.name)
    await Bun.write(encFile, s3.objects.get(enc.name)!)
    const fresh = tmp('wp-wrong')
    const t = pty(['restore', encFile, '--data', fresh])
    await t.see('Backup password')
    t.send('not the password\r')
    await t.see('Wrong backup password. Nothing was changed.')
    expect(await t.exit()).not.toBe(0)
    // No data, only the lock the command took.
    expect(readdirSync(fresh, { recursive: true }).filter((f) => f !== 'wingpost.lock')).toEqual([
      'backups',
    ])
    // Without the password, new backups are plain. It can be removed while storage is down.
    s3.state.fail = 100
    await c.ok('backup.removePassword')
    s3.state.fail = 0
    expect((await c.ok('backup.state')).passwordUpdatedAt).toBe(null)
    await Bun.sleep(1100) // names carry the second
    expect((await c.ok('backup.now')).name).toMatch(/\.tar$/)
    // Removing the storage forgets its secret; the backups in it stay there.
    await c.ok('backup.removeStorage')
    const st = await c.ok('backup.state')
    expect([st.storage, st.secretUpdatedAt, st.passwordUpdatedAt]).toEqual([null, null, null])
    expect(s3.objects.size).toBe(2)
    const texts = (await c.ok<any[]>('audit.list', { action: 'backup.storage' })).map(
      (e) => e.summary,
    )
    expect(texts.slice(0, 3)).toEqual([
      'Removed the backup storage. Backups already in it are left there.',
      'Removed the backup password. New backups are not encrypted.',
      'Set a backup password',
    ])
    await s.stop()
    void s3.stop()
  })

  test('automatic backups run on their own and say so in Activity', async () => {
    const s3 = startS3()
    // The hourly check first runs 5 s after start, so the storage is saved by then.
    const s = await startServer({ env: { WINGPOST_FIRST_RUN_MS: '5000' } })
    const c = await signIn(s, 'full', 'Owner')
    await c.ok(
      'backup.saveStorage',
      storageOf(s3, { secretAccessKey: 's3-secret-value', password: '' }),
    )
    // The upload lands before the backup is logged, so wait for the log line.
    const log = await until(
      async () => (await c.ok<any[]>('audit.list', { q: 'automatic backup' }))[0],
      20_000,
    )
    const name = [...s3.objects.keys()].find((k) => k.endsWith('.tar'))
    expect(log).toMatchObject({ actor: 'System', summary: `Made the automatic backup: ${name}` })
    expect((await c.ok('backup.state')).error).toBe(null)
    // Moved to another folder: it has no backup yet, so the next one is due now, not in a day.
    await c.ok(
      'backup.saveStorage',
      storageOf(s3, { prefix: 'new/', secretAccessKey: '', password: '' }),
    )
    const moved = await c.ok('backup.state')
    expect(moved.last).toBe(null)
    expect(new Date(moved.nextAt).getTime()).toBeLessThanOrEqual(Date.now())
    await s.stop()
    void s3.stop()
  })

  test('old backups are pruned among this server’s own, never another server’s or the one just made', async () => {
    const s3 = startS3()
    const a = await startServer()
    const b = await startServer()
    try {
      const ca = await signIn(a, 'full')
      const cb = await signIn(b, 'full')
      for (const c of [ca, cb])
        await c.ok('backup.saveStorage', storageOf(s3, { secretAccessKey: 'x-secret' }))
      const a1 = await ca.ok('backup.now')
      await Bun.sleep(1100) // names carry the second
      const a2 = await ca.ok('backup.now')
      // Server B shares the bucket and keeps only its last one.
      await cb.ok('backup.saveSchedule', { every: 24, keep: 1 })
      await Bun.sleep(1100)
      const b1 = await cb.ok('backup.now')
      await Bun.sleep(1100)
      const b2 = await cb.ok('backup.now')
      expect([...s3.objects.keys()].toSorted((x, y) => x.localeCompare(y))).toEqual(
        [a1.name, a2.name, b2.name].toSorted((x, y) => x.localeCompare(y)),
      )
      expect(s3.objects.has(b1.name)).toBe(false)
      // A backup named while the clock was ahead does not push out the one just made.
      s3.objects.set('wingpost-20990101-000000.tar', new Uint8Array([1]))
      await Bun.sleep(1100)
      const b3 = await cb.ok('backup.now')
      expect(s3.objects.has(b3.name)).toBe(true)
      expect(s3.objects.has(b2.name)).toBe(false)
    } finally {
      await a.stop()
      await b.stop()
      void s3.stop()
    }
  })

  test('a backup is kept even when old ones are slow to delete, and a refused delete is tried again', async () => {
    const s3 = startS3()
    const s = await startServer({ env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '400' } })
    try {
      const c = await signIn(s, 'full')
      await c.ok('backup.saveStorage', storageOf(s3, { secretAccessKey: 'x-secret' }))
      await c.ok('backup.saveSchedule', { every: 24, keep: 1 })
      const b1 = await c.ok('backup.now')
      // The storage refuses to delete the old one for a moment: the next backup deletes it.
      s3.state.failDeletes = 1
      await Bun.sleep(1100) // names carry the second
      const b2 = await c.ok('backup.now')
      expect(s3.objects.has(b1.name)).toBe(true)
      await Bun.sleep(1100)
      const b3 = await c.ok('backup.now')
      expect([...s3.objects.keys()]).toEqual([b3.name])
      // Deleting takes longer than the storage may: the new backup is still stored and shown.
      s3.state.deleteMs = 2500
      await Bun.sleep(1100)
      const b4 = await c.ok('backup.now')
      const st = await c.ok('backup.state')
      expect(st.error).toBe(null)
      expect(st.last.name).toBe(b4.name)
      expect(b2.name).not.toBe(b4.name)
    } finally {
      await s.stop()
      void s3.stop()
    }
  })

  test('a backup from the command line made while the server prunes old ones is pruned later too', async () => {
    const s3 = startS3()
    const s = await startServer()
    try {
      const c = await signIn(s, 'full')
      await c.ok('backup.saveStorage', storageOf(s3, { secretAccessKey: 'x-secret' }))
      await c.ok('backup.saveSchedule', { every: 24, keep: 1 })
      await c.ok('backup.now')
      // The storage is slow to delete: a backup from the command line (a cron job) is made while
      // the server's is still pruning.
      s3.state.deleteMs = 3000
      await Bun.sleep(1100) // names carry the second
      const fromServer = c.ok('backup.now')
      await Bun.sleep(1100)
      expect((await s.cli('backup')).code).toBe(0)
      await fromServer
      s3.state.deleteMs = 0
      await Bun.sleep(1100)
      await c.ok('backup.now')
      await Bun.sleep(1100)
      const last = await c.ok('backup.now')
      expect([...s3.objects.keys()]).toEqual([last.name])
    } finally {
      await s.stop()
      void s3.stop()
    }
  })

  test('a backup still going up when the storage changes says nothing about the new storage', async () => {
    const s3 = startS3()
    const s = await startServer()
    try {
      const c = await signIn(s, 'full')
      await c.ok('backup.saveStorage', storageOf(s3, { secretAccessKey: 'x-secret' }))
      const first = holdNext(s3, 'PUT', /[.]tar$/)
      const going = c.call('backup.now')
      await first.came
      await c.ok('backup.saveStorage', storageOf(s3, { prefix: 'new/', secretAccessKey: '' }))
      first.go()
      await going
      expect([(await c.ok('backup.state')).last, (await c.ok('backup.state')).error]).toEqual([
        null,
        null,
      ])
      // Back up now then goes to the new storage, not the backup still going to the old one.
      const second = holdNext(s3, 'PUT', /[.]tar$/)
      const old = c.call('backup.now')
      await second.came
      await c.ok('backup.saveStorage', storageOf(s3, { prefix: 'newer/', secretAccessKey: '' }))
      const next = c.ok('backup.now')
      await Bun.sleep(100)
      second.go()
      const made = await next
      await old
      expect([...s3.objects.keys()]).toContain(`newer/${made.name}`)
      expect((await c.ok('backup.state')).last?.name).toBe(made.name)
    } finally {
      await s.stop()
      void s3.stop()
    }
  })

  test('a last backup dated in the future (the clock was ahead) does not stop automatic backups', async () => {
    const s3 = startS3()
    const s = await startServer()
    const c = await signIn(s, 'full')
    await c.ok('backup.saveStorage', storageOf(s3, { secretAccessKey: 'x-secret' }))
    await c.ok('backup.now')
    await s.stop()
    const db = serverDb(s)
    const row = db.query("SELECT value FROM settings WHERE key = 'backupStatus'").get() as any
    const v = JSON.parse(row.value)
    v.last.at = Date.now() + 365 * 86400_000
    db.query("UPDATE settings SET value = ? WHERE key = 'backupStatus'").run(JSON.stringify(v))
    // The hourly check is due now.
    db.query("UPDATE jobs SET run_at = 0 WHERE kind = 'backup.auto'").run()
    db.close()
    const before = s3.state.writes
    const s2 = await startServer({ dataDir: s.dataDir })
    try {
      await until(async () => s3.state.writes > before, 10_000)
    } finally {
      await s2.stop()
      void s3.stop()
    }
  })

  test('a large media library goes up to the storage without filling the server memory', async () => {
    const s3 = startS3()
    const s = await startServer()
    const c = await signIn(s, 'full', 'Owner')
    await c.ok('backup.saveStorage', storageOf(s3, { secretAccessKey: 's3-secret-value' }))
    // 300 MB of video in the library.
    const dir = join(s.dataDir, 'media', '2026-11')
    mkdirSync(dir, { recursive: true })
    const clip = randomBytes(30 * 1024 * 1024)
    for (let i = 0; i < 10; i++) writeFileSync(join(dir, `clip${i}.mp4`), clip)
    const rise = memoryRise(s)
    await c.ok('backup.now')
    expect([...s3.objects.values()].reduce((n, o) => n + o.length, 0)).toBeGreaterThan(
      300 * 1024 * 1024,
    )
    expect(rise()).toBeLessThan(150)
    await s.stop()
    void s3.stop()
  })

  test('clicking Back up now twice makes one backup', async () => {
    const s3 = startS3()
    const s = await startServer()
    const c = await signIn(s, 'full', 'Owner')
    await c.ok('backup.saveStorage', storageOf(s3, { secretAccessKey: 's3-secret-value' }))
    const before = s3.state.writes
    // On a slow line the second click lands while the first backup is still going up.
    s3.state.slowMs = 300
    const [a, b] = await Promise.all([c.ok('backup.now'), c.ok('backup.now')])
    expect(b.name).toBe(a.name)
    expect(s3.state.writes - before).toBe(1)
    // And Activity says so once.
    expect((await c.ok<any[]>('audit.list', { q: a.name })).length).toBe(1)
    await s.stop()
    void s3.stop()
  })

  test('an endpoint pasted with the bucket in it, as Cloudflare shows it, works; a bucket in another AWS region says so', async () => {
    const s3 = startS3()
    const s = await startServer()
    try {
      const c = await signIn(s, 'full', 'Owner')
      const storage = storageOf(s3, { secretAccessKey: 's3-secret-value' })
      await c.ok('backup.saveStorage', {
        ...storage,
        endpoint: `${storage.endpoint}/${storage.bucket}/`,
      })
      expect((await c.ok('backup.state')).storage.endpoint).toBe(storage.endpoint)
      s3.state.refuse = [
        'PermanentRedirect',
        'The bucket you are attempting to access must be addressed using the specified endpoint.',
      ]
      expect(await c.err('backup.test', storage)).toBe(
        '400 The bucket is in another region. Use the endpoint of its region, such as https://s3.eu-west-1.amazonaws.com.',
      )
    } finally {
      await s.stop()
      void s3.stop()
    }
  })

  test('storage in a region: the wrong region says so, and the right one works', async () => {
    const s3 = startS3('AKTEST', 'eu-west-1')
    const s = await startServer()
    const c = await signIn(s, 'full', 'Owner')
    const storage = storageOf(s3, { secretAccessKey: 's3-secret-value' })
    expect(await c.err('backup.saveStorage', { ...storage, region: 'us-east-1' })).toBe(
      '400 Wrong region. Enter the bucket’s region, such as eu-west-1.',
    )
    await c.ok('backup.saveStorage', { ...storage, region: 'eu-west-1' })
    expect((await c.ok('backup.now')).name).toStartWith('wingpost-')
    await s.stop()
    void s3.stop()
  })

  test('storage that stops answering fails the backup, and the next one works', async () => {
    const s3 = startS3()
    const s = await startServer({ env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '400' } })
    const c = await signIn(s, 'full', 'Owner')
    await c.ok('backup.saveStorage', storageOf(s3, { secretAccessKey: 's3-secret-value' }))
    // The line drops and never answers: after a while the backup fails and says why.
    s3.state.slowMs = 600_000
    expect(await c.err('backup.now')).toBe(
      '400 The backup storage stopped answering. Try again later.',
    )
    const st = await c.ok('backup.state')
    expect(st.error.message).toContain('stopped answering')
    expect((await c.ok('state')).backupFailing).toBeTruthy()
    // The Backup page still opens, so the storage can be fixed or removed, and Test and Restore
    // say so too rather than wait on it.
    expect(st.listError).toBe('The backup storage stopped answering. Try again later.')
    const stopped = '400 The backup storage stopped answering. Try again later.'
    expect(await c.err('backup.test', storageOf(s3, { secretAccessKey: 's3-secret-value' }))).toBe(
      stopped,
    )
    expect(await c.err('backup.restore', { name: 'wingpost-20300101-000000.tar' })).toBe(stopped)
    // Once it answers again, Back up now works instead of waiting on the stuck one.
    s3.state.slowMs = 0
    expect((await c.ok('backup.now')).name).toStartWith('wingpost-')
    await s.stop()
    void s3.stop()
  })

  test('a failing automatic backup tells your phone, and again each week while it keeps failing', async () => {
    // Twice: the first failure notifies; after a failed "Back up now", the automatic one does not.
    for (const failedBefore of [false, true]) {
      const up = startUpstream()
      const s3 = startS3()
      const s = await startServer({ upstream: up.url, env: { WINGPOST_FIRST_RUN_MS: '4000' } })
      const c = await signIn(s, 'full', 'Owner')
      const phone = phoneKeys()
      await c.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
      await c.ok(
        'backup.saveStorage',
        storageOf(s3, { secretAccessKey: 's3-secret-value', password: '' }),
      )
      s3.state.fail = 1000
      const failedAt = async () => (await c.ok('backup.state')).error?.at?.getTime()
      if (failedBefore) expect((await c.call('backup.now')).status).toBe(400)
      const manual = (await failedAt()) ?? 0
      await until(async () => ((await failedAt()) ?? 0) > manual, 20_000)
      const pushes = () => up.find((x) => x.path === '/phone').length
      if (failedBefore) {
        await Bun.sleep(500)
        expect(pushes()).toBe(0)
      } else {
        await until(async () => pushes() === 1)
        /** Fails again, after failing for `days` with the last try two days ago. */
        const after = async (days: number) => {
          const db = serverDb(s)
          const ago = (n: number) => Date.now() - n * 86400_000
          const n = up.find((x) => x.path === '/phone').length
          db.run(
            `UPDATE settings SET value = json_set(value, '$.error.since', ${ago(days)}, '$.error.at', ${ago(2)}) WHERE key = 'backupStatus'`,
          )
          // The phone is told before the job is set for its next time.
          const next =
            "UPDATE jobs SET run_at = 0 WHERE kind = 'backup.auto' AND status = 'pending'"
          await until(async () => db.run(next).changes)
          db.close()
          await until(async () => ((await failedAt()) ?? 0) > ago(1))
          await Bun.sleep(300)
          return up
            .find((x) => x.path === '/phone')
            .slice(n)
            .map((x) => phone.read(x.body).title)
        }
        expect(await after(5)).toEqual([])
        expect(await after(8)).toEqual(['Backups have failed for a week'])
        expect(await after(12)).toEqual([])
        expect(await after(22)).toEqual(['Backups have failed for 3 weeks'])
      }
      expect((await c.ok('state')).backupFailing).toEqual({ lastAt: null })
      // The server log says why, for whoever looks after the server (written just after the push).
      const log = () => Bun.file(`${s.dataDir}/logs/wingpost.log`).text()
      await until(async () => (await log()).includes('backup.auto failed'))
      await s.stop()
      void up.stop()
      void s3.stop()
    }
  })

  test('a command run while a restore waits for the restart leaves the database alone', async () => {
    const s3 = startS3()
    const s = await startServer()
    const c = await signIn(s, 'full', 'Owner')
    await c.ok('backup.saveStorage', storageOf(s3, { secretAccessKey: 'x-secret' }))
    const b = await c.ok('backup.now')
    // What Restore in Settings leaves for the restart, while the server is still stopping.
    const file = join(s.dataDir, 'backups', 'restore-pending.tar')
    await Bun.write(file, s3.objects.get(b.name)!)
    await Bun.write(`${file}.json`, JSON.stringify({ name: b.name, by: 'Owner' }))
    const preRestore = () =>
      readdirSync(join(s.dataDir, 'backups')).some((f) => f.startsWith('pre-restore-'))
    expect((await s.cli('access-code', '--name', 'Phone')).code).toBe(0)
    expect(preRestore()).toBe(false)
    expect(existsSync(file)).toBe(true)
    // The server puts it in place when it starts again.
    await s.stop()
    const s2 = await startServer({ dataDir: s.dataDir })
    expect(preRestore()).toBe(true)
    expect(existsSync(file)).toBe(false)
    await s2.stop()
    void s3.stop()
  })

  test('a backup restored from the command line wins over a restore from Settings still waiting for the start', async () => {
    const s3 = startS3()
    const s = await startServer()
    const c = await signIn(s, 'full', 'Owner')
    await c.ok('backup.saveStorage', storageOf(s3, { secretAccessKey: 'x-secret' }))
    await c.ok('settings.saveGeneral', { workspaceName: 'Old one' })
    const b = await c.ok('backup.now')
    await c.ok('settings.saveGeneral', { workspaceName: 'Wanted' })
    const file = join(tmp('wp-file'), 'wanted.tar')
    expect((await s.cli('backup', file)).code).toBe(0)
    // Restore in Settings stops the server; with no restart policy it stays down.
    await c.ok('backup.restore', { name: b.name })
    await s.proc.exited
    expect((await runCli(s.dataDir, 'restore', file, '--yes')).code).toBe(0)
    const s2 = await startServer({ dataDir: s.dataDir })
    try {
      expect((await (await signIn(s2)).ok('state')).general.workspaceName).toBe('Wanted')
    } finally {
      await s2.stop()
      void s3.stop()
    }
  })

  test('a restore from Settings that fails at the restart says so in Activity', async () => {
    const s = await startServer()
    const c = await signIn(s, 'full', 'Owner')
    // What Restore in Settings leaves for the restart, but damaged on the way (a bad disk).
    const file = join(s.dataDir, 'backups', 'restore-pending.tar')
    await Bun.write(file, 'not a backup at all')
    await Bun.write(`${file}.json`, JSON.stringify({ name: 'wingpost-1.tar', by: 'Owner' }))
    await s.stop()
    const s2 = await startServer({ dataDir: s.dataDir })
    const c2 = client(s2.base, { cookie: c.cookie })
    const [last] = await c2.ok<any[]>('audit.list', { action: 'backup.restore' })
    expect(last.summary).toStartWith('Could not restore wingpost-1.tar: ')
    expect(last.summary).toContain('is not a Wingpost backup or is damaged')
    // Nothing was restored, so the queue goes on.
    expect((await c2.ok('state')).queuePaused).toBe(false)
    expect(existsSync(file)).toBe(false)
    await s2.stop()
  })

  test('restoring from Settings checks the backup, then puts it in place after a restart, keeping the backup setup', async () => {
    const s3 = startS3()
    const s = await startServer({})
    const c = await signIn(s, 'full', 'Owner')
    await c.ok(
      'backup.saveStorage',
      storageOf(s3, { secretAccessKey: 's3-secret-value', password: 'first password!' }),
    )
    const kept = await c.ok('posts.save', { channels: [], text: 'In the backup', action: 'draft' })
    const lost = await signIn(s, 'full', 'Lost laptop')
    const b = await c.ok('backup.now')
    const later = await c.ok('posts.save', { channels: [], text: 'After it', action: 'draft' })
    // Access changed after the backup: a session revoked, an agent token made.
    const lostId = (await lost.ok<any[]>('access.sessions')).find((x) => x.current).id
    await c.ok('access.revoke', { id: lostId })
    const agent = (await c.ok('tokens.create', { name: 'Agent', scope: 'draft' })).token

    // Only Full may restore.
    const w = await signIn(s, 'write', 'Phone')
    expect((await w.call('backup.restore', { name: b.name })).status).toBe(403)
    // A backup from a newer Wingpost is refused before anything changes.
    const dir = tmp('wp-newer')
    const db = join(dir, 'wingpost.sqlite')
    await Bun.write(db, Bun.file(join(s.dataDir, 'wingpost.sqlite')))
    const { Database } = await import('bun:sqlite')
    const d = new Database(db)
    d.exec("INSERT INTO _migrations VALUES ('app:9999_future', 1)")
    d.close()
    const newer = new Uint8Array(
      await writeTar([{ name: 'wingpost.sqlite', data: readFileSync(db) }]).arrayBuffer(),
    )
    s3.objects.set('wingpost-20990101-000000.tar', newer)
    const refused = await c.call('backup.restore', { name: 'wingpost-20990101-000000.tar' })
    expect(JSON.stringify(refused.error)).toContain('made by a newer Wingpost')
    // A backup the saved password can't open is refused too.
    await c.ok(
      'backup.saveStorage',
      storageOf(s3, { secretAccessKey: '', password: 'second password!' }),
    )
    const wrong = await c.call('backup.restore', { name: b.name })
    expect(JSON.stringify(wrong.error)).toContain('needs a password other than')
    expect(readdirSync(join(s.dataDir, 'backups')).filter((f) => !f.startsWith('pre-'))).toEqual([])

    // With the right password it is staged, the server stops, and the next start puts it in place.
    await c.ok(
      'backup.saveStorage',
      storageOf(s3, { secretAccessKey: '', password: 'first password!' }),
    )
    await c.ok('backup.saveSchedule', { every: 6, keep: 3 })
    const setup = await c.ok('backup.state')
    expect((await c.ok('backup.restore', { name: b.name })).ok).toBe(true)
    expect(await s.proc.exited).toBe(0)
    const s2 = await startServer({ dataDir: s.dataDir })
    // The backup setup stays as it is now, not as it was in the backup: the same password and
    // schedule, and the backup just restored is the last one made.
    const after = await client(s2.base, { cookie: c.cookie }).ok('backup.state')
    expect(after.schedule).toEqual({ every: 6, keep: 3 })
    expect(after.passwordUpdatedAt).toEqual(setup.passwordUpdatedAt)
    expect(after.secretUpdatedAt).toEqual(setup.secretUpdatedAt)
    expect(after.last.name).toBe(b.name)
    // Who can sign in stays as it was before the restore: you stay signed in, the revoked laptop
    // stays out, and the new agent token still works.
    const c2 = client(s2.base, { cookie: c.cookie })
    expect((await client(s2.base, { cookie: lost.cookie }).call('posts.list')).status).toBe(401)
    expect((await c2.ok<any[]>('tokens.list')).map((t) => t.name)).toEqual(['Agent'])
    expect((await mcpClient(s2.base, agent)('tools/list')).status).toBe(200)
    expect((await c2.ok('posts.get', { id: kept.id })).text).toBe('In the backup')
    expect((await c2.call('posts.get', { id: later.id })).status).toBe(404)
    const texts = (await c2.ok<any[]>('audit.list', {})).map((e) => e.summary)
    expect(texts).toContain(`Restored ${b.name}, asked by Owner.`)
    // Posts in the backup may have gone out since it was made: the queue waits for you.
    expect((await c2.ok('state')).queuePaused).toBe(true)
    expect(texts).toContain(
      'Paused the queue after the restore. Posts that went out since the backup are marked as published, so none goes out twice.',
    )
    const left = readdirSync(join(s2.dataDir, 'backups'))
    expect(left.some((f) => f.startsWith('pre-restore-'))).toBe(true)
    expect(left.filter((f) => f.includes('restore-pending') || f.startsWith('.'))).toEqual([])
    await s2.stop()
    void s3.stop()
  })

  test('restore, rollback and a second server refuse while the server is running, and work once it stops', async () => {
    const s = await startServer({})
    const file = join(tmp('wp-run'), 'b.tar')
    expect((await runCli(s.dataDir, 'backup', file)).code).toBe(0)
    for (const cmd of [['restore', file], ['rollback'], ['serve', '--port', String(freePort())]]) {
      const r = await runCli(s.dataDir, ...cmd)
      expect(r.code).not.toBe(0)
      expect(r.err).toContain('Wingpost is already running on')
      expect(r.err).toContain('Stop it first (docker stop wingpost)')
    }
    await s.stop()
    expect((await runCli(s.dataDir, 'restore', file)).code).toBe(0)
  })

  test('a backup saved from the command line is for its owner only, and restores over a damaged database', async () => {
    const dir = tmp('wp-damaged')
    expect((await runCli(dir, 'access-code', '--name', 'Before')).code).toBe(0)
    const file = join(tmp('wp-file'), 'b.tar')
    expect((await runCli(dir, 'backup', file)).code).toBe(0)
    // It holds every saved key, like the database.
    expect(statSync(file).mode & 0o077).toBe(0)
    // A bad disk or a copy cut short: the first pages are overwritten.
    const db = join(dir, 'wingpost.sqlite')
    const bytes = readFileSync(db)
    bytes.fill(7, 0, 8192)
    writeFileSync(db, bytes)
    for (const f of [`${db}-wal`, `${db}-shm`]) rmSync(f, { force: true })
    const r = await runCli(dir, 'restore', file, '--yes')
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect((await runCli(dir, 'migrate')).out).toContain('Database is up to date.')
    // The damaged file is kept, as it was.
    expect(readdirSync(join(dir, 'backups')).some((f) => f.startsWith('damaged-'))).toBe(true)
  })

  test('a database a failing disk damaged is not backed up, so the good backups stay', async () => {
    const s3 = startS3()
    let s = await startServer()
    try {
      let c = await signIn(s, 'full', 'Owner')
      await c.ok(
        'backup.saveStorage',
        storageOf(s3, { secretAccessKey: 's3-secret-value', password: '' }),
      )
      await c.ok('backup.saveSchedule', { every: 24, keep: 1 })
      const good = await c.ok('backup.now')
      await s.stop()
      // One page of a table that is not read at the start: the app still works.
      const file = join(s.dataDir, 'wingpost.sqlite')
      const db = new Database(file)
      db.run('PRAGMA wal_checkpoint(TRUNCATE)')
      const { rootpage } = db
        .query<{ rootpage: number }, []>(
          "SELECT rootpage FROM sqlite_master WHERE name = 'mcp_log'",
        )
        .get()!
      const { page_size } = db.query<{ page_size: number }, []>('PRAGMA page_size').get()!
      db.close()
      const bytes = readFileSync(file)
      bytes.fill(7, (rootpage - 1) * page_size, rootpage * page_size)
      writeFileSync(file, bytes)

      s = await startServer({ dataDir: s.dataDir })
      c = await signIn(s, 'full', 'Owner')
      // What cannot be read says why, not only that something went wrong.
      expect(await c.err('mcp.state')).toContain('The database is damaged')
      const refused = await c.call('backup.now')
      expect(refused.status).toBe(400)
      expect(refused.error.message).toStartWith('The database is damaged')
      expect([...s3.objects.keys()]).toEqual([good.name])
      const download = await c.fetch('api/backup')
      expect(download.status).toBe(409)
      const cli = await runCli(s.dataDir, 'backup', join(tmp('wp-file'), 'b.tar'))
      expect(cli.code).toBe(1)
      expect(cli.err).toContain('The database is damaged')
      // As it says: the good one is restored from Settings, and backups work again.
      await c.ok('backup.restore', { name: good.name })
      await s.proc.exited
      s = await startServer({ dataDir: s.dataDir })
      c = await signIn(s, 'full', 'Owner')
      expect((await c.ok('backup.now')).size).toBeGreaterThan(0)
    } finally {
      await s.stop()
      void s3.stop()
    }
  })

  test('a restore over a damaged database signs everyone out, so a revoked token stays revoked', async () => {
    const dir = tmp('wp-revoked')
    let s = await startServer({ dataDir: dir })
    const made = await (
      await signIn(s, 'full', 'Owner')
    ).ok('tokens.create', {
      name: 'Leaked',
      scope: 'full',
    })
    await s.stop()
    const file = join(tmp('wp-file'), 'b.tar')
    expect((await runCli(dir, 'backup', file)).code).toBe(0)
    // The token leaks and is revoked; later the disk damages the database.
    s = await startServer({ dataDir: dir })
    await (await signIn(s, 'full', 'Owner again')).ok('tokens.revoke', { id: made.row.id })
    await s.stop()
    const db = join(dir, 'wingpost.sqlite')
    const bytes = readFileSync(db)
    bytes.fill(7, 0, 8192)
    writeFileSync(db, bytes)
    for (const f of [`${db}-wal`, `${db}-shm`]) rmSync(f, { force: true })
    expect((await runCli(dir, 'restore', file, '--yes')).code).toBe(0)
    s = await startServer({ dataDir: dir })
    try {
      expect((await mcpClient(s.base, made.token)('ping')).status).toBe(401)
    } finally {
      await s.stop()
    }
  })

  test('restoring an older backup keeps the MCP server off and a blocked tool blocked, and the owner signed in, also after a wrong backup first and a move of the folder', async () => {
    let dir = tmp('wp-mcp-off')
    let s = await startServer({ dataDir: dir })
    const { cookie } = await signIn(s, 'full', 'Owner')
    await s.stop()
    const file = join(tmp('wp-file'), 'b.tar')
    expect((await runCli(dir, 'backup', file)).code).toBe(0)
    const wrong = join(tmp('wp-file'), 'wrong.tar')
    expect((await runCli(dir, 'backup', wrong)).code).toBe(0)
    // An agent misbehaves: the owner blocks publish_now and turns the MCP server off.
    s = await startServer({ dataDir: dir })
    const c = client(s.base, { cookie })
    const { token } = await c.ok('tokens.create', { name: 'Agent', scope: 'write' })
    await c.ok('mcp.setTool', { id: 'publish_now', on: false })
    await c.ok('mcp.setEnabled', { enabled: false })
    await s.stop()
    // The wrong backup first, then the right one, before the start.
    expect((await runCli(dir, 'restore', wrong, '--yes')).code).toBe(0)
    expect((await runCli(dir, 'restore', file, '--yes')).code).toBe(0)
    // Then the folder moves (mounted into Docker, say).
    renameSync(dir, `${dir}-moved`)
    dir = `${dir}-moved`
    s = await startServer({ dataDir: dir })
    try {
      expect((await client(s.base, { cookie }).call('state')).status).toBe(200)
      expect((await mcpClient(s.base, token)('ping')).status).toBe(503)
      const st = await client(s.base, { cookie }).ok('mcp.state')
      expect(st.enabled).toBe(false)
      expect(st.tools.find((t: any) => t.id === 'publish_now').on).toBe(false)
    } finally {
      await s.stop()
    }
  })

  test('restoring an older backup leaves your channels connected and your phone told', async () => {
    const up = startUpstream()
    let s = await startServer({ upstream: up.url })
    let c = await signIn(s, 'full', 'Owner')
    await connectAll(c)
    const { id } = await c.ok('posts.save', { channels: ['x'], text: 'Hi', action: 'now' })
    await waitForPost(c, id, 'published')
    await s.stop()
    const file = join(tmp('wp-file'), 'b.tar')
    expect((await runCli(s.dataDir, 'backup', file)).code).toBe(0)
    s = await startServer({ upstream: up.url, dataDir: s.dataDir, port: s.port })
    c = client(s.base, { cookie: c.cookie })
    try {
      // Since then X renewed its sign-in (each renewal ends the one before), and Bluesky got a new
      // app password.
      await signInOn(c, 'x')
      up.state.blueskyPassword = 'app-pass-5678'
      const keys = { handle: 'me.bsky.social', appPassword: up.state.blueskyPassword }
      await c.ok('channels.saveKeys', { id: 'bluesky', keys })
      expect((await c.ok('channels.test', { id: 'bluesky' })).ok).toBe(true)
      const numbers = await c.ok('analytics.report', { days: 7, channels: ['x'] })
      expect(numbers.followers[0].count).toBeGreaterThan(0)
      const phone = phoneKeys()
      await c.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
      await c.ok('push.saveHook', { url: 'https://hooks.slack.com/services/T0/B0/xyz' })
      await s.stop()
      expect((await runCli(s.dataDir, 'restore', file, '--yes')).code).toBe(0)

      s = await startServer({ upstream: up.url, dataDir: s.dataDir, port: s.port })
      c = client(s.base, { cookie: c.cookie })
      up.clear()
      // X charges for each read: numbers it gave since the backup are not asked again.
      expect(await c.ok('analytics.report', { days: 7, channels: ['x'] })).toEqual(numbers)
      expect(up.find((x) => x.path.startsWith('/2/'))).toEqual([])
      for (const ch of ['x', 'bluesky'])
        expect(await c.ok('channels.test', { id: ch })).toMatchObject({ ok: true })
      await c.ok('push.test')
      expect(phone.read(up.find((x) => x.path === '/phone')[0].body).title).toBe('Wingpost')
      expect((await c.ok('push.hook')).updatedAt).toBeTruthy()
    } finally {
      await s.stop()
      void up.stop()
    }
  })

  test('restoring an older backup still says which channel to connect again', async () => {
    const up = startUpstream()
    let s = await startServer({ upstream: up.url })
    let c = await signIn(s, 'full', 'Owner')
    try {
      await connectMastodon(c)
      const file = join(tmp('wp-file'), 'b.tar')
      expect((await s.cli('backup', file)).code).toBe(0)
      // Since then you took its access away on Mastodon.
      up.fail['/api/v1/accounts/verify_credentials'] = {
        status: 401,
        body: { error: 'The access token was revoked' },
      }
      expect((await c.ok('channels.test', { id: 'mastodon' })).ok).toBe(false)
      const told = async () =>
        (await c.ok<any[]>('channels.list')).map((x) => [x.id, x.status, x.lastError])
      const was = await told()
      expect(was[0][1]).toBe('expired')
      await s.stop()
      expect((await runCli(s.dataDir, 'restore', file, '--yes')).code).toBe(0)
      s = await startServer({ upstream: up.url, dataDir: s.dataDir })
      c = client(s.base, { cookie: c.cookie })
      expect(await told()).toEqual(was)
    } finally {
      await s.stop()
      void up.stop()
    }
  })

  test('the backup of another server, restored over one you use, keeps its published posts published', async () => {
    const up = startUpstream()
    let s = await startServer({ upstream: up.url })
    const here = await startServer({ upstream: up.url })
    try {
      let c = await signIn(s, 'full', 'Owner')
      await connectMastodon(c)
      const { id } = await c.ok('posts.save', { channels: ['mastodon'], text: 'Hi', action: 'now' })
      const { targets } = await waitForPost(c, id, 'published')
      const file = join(tmp('wp-file'), 'b.tar')
      expect((await s.cli('backup', file)).code).toBe(0)
      await s.stop()
      const mine = await signIn(here, 'full', 'Owner')
      await mine.ok('posts.save', { channels: [], text: 'Mine', action: 'draft' })
      await here.stop()
      expect((await runCli(here.dataDir, 'restore', file, '--yes')).code).toBe(0)
      s = await startServer({ upstream: up.url, dataDir: here.dataDir })
      c = client(s.base, { cookie: mine.cookie })
      expect(await c.ok('posts.list', {})).toMatchObject([
        { text: 'Hi', status: 'published', targets: [{ remoteUrl: targets[0].remoteUrl }] },
      ])
    } finally {
      await s.stop()
      await here.stop()
      void up.stop()
    }
  })

  test('a channel you moved to another account since the backup is back on the first, and posts there', async () => {
    const up = startUpstream()
    let s = await startServer({ upstream: up.url })
    let c = await signIn(s, 'full', 'Owner')
    const signedInAs = async (handle: string) => {
      const keys = { handle, appPassword: up.state.blueskyPassword }
      await c.ok('channels.saveKeys', { id: 'bluesky', keys })
      expect((await c.ok('channels.test', { id: 'bluesky' })).ok).toBe(true)
    }
    try {
      await connectAll(c)
      const file = join(tmp('wp-file'), 'b.tar')
      expect((await s.cli('backup', file)).code).toBe(0)
      await signedInAs('work.bsky.social')
      await s.stop()
      expect((await runCli(s.dataDir, 'restore', file, '--yes')).code).toBe(0)
      s = await startServer({ upstream: up.url, dataDir: s.dataDir })
      c = client(s.base, { cookie: c.cookie })
      await c.ok('settings.setQueuePaused', { paused: false })
      up.clear()
      const post = { channels: ['bluesky'], text: 'As me', action: 'now' }
      await waitForPost(c, (await c.ok('posts.save', post)).id, 'published')
      const sent = up.find((x) => x.method === 'POST' && x.path.endsWith('repo.createRecord'))
      expect(sent.map((x) => x.body.repo)).toEqual(['did:plc:me'])
    } finally {
      await s.stop()
      void up.stop()
    }
  })

  test('a post you made by hand since the backup does not wait for you again', async () => {
    let s = await startServer({})
    let c = await signIn(s, 'full', 'Owner')
    const { id: channel } = await c.ok('channels.add', { platform: 'reminder' })
    await c.ok('channels.saveKeys', { id: channel, keys: { name: 'TikTok' } })
    await c.ok('channels.test', { id: channel })
    const due = async (text: string) => {
      const { id } = await c.ok('posts.save', { channels: [channel], text, action: 'now' })
      await waitForPost(c, id, 'published')
      return id
    }
    const posted = await due('Fresh bread')
    await due('Cold soup')
    await s.stop()
    const file = join(tmp('wp-file'), 'b.tar')
    expect((await runCli(s.dataDir, 'backup', file)).code).toBe(0)
    s = await startServer({ dataDir: s.dataDir })
    c = client(s.base, { cookie: c.cookie })
    try {
      await c.ok('posts.posted', { id: posted, channel })
      await s.stop()
      expect((await runCli(s.dataDir, 'restore', file, '--yes')).code).toBe(0)
      s = await startServer({ dataDir: s.dataDir })
      const { waiting } = await client(s.base, { cookie: c.cookie }).ok('state')
      expect(waiting.map((w: any) => w.text)).toEqual(['Cold soup'])
    } finally {
      await s.stop()
    }
  })

  test('restoring an older backup opens no link you turned off since, and keeps the ones you made', async () => {
    let s = await startServer({})
    let c = await signIn(s, 'full', 'Owner')
    const draft = (text: string) => c.ok('posts.save', { channels: [], text, action: 'draft' })
    const share = async (p: { id: string }, on = true) =>
      (await c.ok('posts.share', { id: p.id, on })).link
    const [closed, opened] = [await draft('For the client'), await draft('For a friend')]
    await c.ok('channels.add', { platform: 'reminder' })
    const group = (name: string) => c.ok('groups.save', { name, channels: ['reminder'] })
    const [ended, begun, kept] = [
      await group('Bakery'),
      await group('Florist'),
      await group('Shoes'),
    ]
    const plan = async ({ id }: { id: string }, on = true) =>
      (await c.ok('groups.share', { id, on })).link
    const numbers = async (id: string, on = true) =>
      (await c.ok('analytics.share', { id, on })).link
    const off = [
      (await c.ok('calendarLink.make')).link,
      await share(closed),
      await plan(ended),
      await numbers('all'),
    ]
    // What they like goes on the schedule: turned off for one since, on for another.
    await plan(kept)
    await c.ok('groups.setLikedGoOut', { id: kept.id, on: true })
    await s.stop()
    const file = join(tmp('wp-file'), 'b.tar')
    expect((await runCli(s.dataDir, 'backup', file)).code).toBe(0)
    s = await startServer({ dataDir: s.dataDir, port: s.port })
    c = client(s.base, { cookie: c.cookie })
    try {
      await share(closed, false)
      await plan(ended, false)
      await numbers('all', false)
      const on = [
        (await c.ok('calendarLink.make')).link,
        await share(opened),
        await plan(begun),
        await numbers(kept.id),
      ]
      await c.ok('groups.setLikedGoOut', { id: kept.id, on: false })
      await c.ok('groups.setLikedGoOut', { id: begun.id, on: true })
      await s.stop()
      expect((await runCli(s.dataDir, 'restore', file, '--yes')).code).toBe(0)
      s = await startServer({ dataDir: s.dataDir, port: s.port })
      const visitor = client(s.base)
      const works = async (link: string) =>
        link.endsWith('.ics')
          ? (await fetch(link)).ok
          : (
              await visitor.call(link.includes('report-') ? 'analytics.shared' : 'posts.shared', {
                key: link.split('/p/')[1],
              })
            ).status === 200
      expect(await Promise.all(on.map(works))).toEqual([true, true, true, true])
      expect(await Promise.all(off.map(works))).toEqual([false, false, false, false])
      const { groups } = await c.ok('state')
      expect(groups.map((g: any) => [g.name, g.likedGoOut])).toEqual([
        ['Bakery', undefined],
        ['Florist', true],
        ['Shoes', false],
      ])
    } finally {
      await s.stop()
    }
  })

  test('a comment sent, a link given and what a client said since the backup are still there', async () => {
    const up = startUpstream()
    let s = await startServer({ upstream: up.url })
    let c = await signIn(s, 'full', 'Owner')
    await connectAll(c)
    await c.ok('settings.savePublicUrl', { url: 'https://wingpost.example.com/' })
    await c.ok('settings.saveGeneral', { sites: 'shop.example', countClicks: true })
    const { id: byHand } = await c.ok('channels.add', { platform: 'reminder' })
    await c.ok('channels.saveKeys', { id: byHand, keys: { name: 'TikTok' } })
    await c.ok('channels.test', { id: byHand })
    const save = (text: string, channel: string, action: string) =>
      c.ok('posts.save', { channels: [channel], text, action })
    const out = async (text: string, channel: string) => {
      const { id } = await save(text, channel, 'now')
      await waitForPost(c, id, 'published')
      return id
    }
    const [bread, video] = [await out('Fresh bread', 'bluesky'), await out('A dance', byHand)]
    await c.ok('posts.posted', { id: video, channel: byHand })
    const draft = await save('For the client', 'bluesky', 'draft')
    await c.ok('settings.saveLinks', { on: true, about: '', links: [] })
    const key = (await c.ok('posts.share', { id: draft.id, on: true })).link.split('/p/')[1]
    await s.stop()
    const file = join(tmp('wp-file'), 'b.tar')
    expect((await runCli(s.dataDir, 'backup', file)).code).toBe(0)
    s = await startServer({ upstream: up.url, dataDir: s.dataDir, port: s.port })
    c = client(s.base, { cookie: c.cookie })
    const noon = 'Until noon: https://shop.example/bread'
    try {
      await c.ok('posts.comment', { id: bread, channels: ['bluesky'], text: noon })
      const sent = JSON.stringify(up.find((x) => x.path.endsWith('createRecord')).at(-1)?.body)
      const link = sent.match(/go\/\w{8}/)![0]
      const url = 'https://www.tiktok.com/@me/video/1'
      await c.ok('posts.setLink', { id: video, channel: byHand, url })
      await c.ok('posts.setBioLink', { id: video, url: 'https://dance.example' })
      const [seen] = (await client(s.base).ok('posts.shared', { key })).posts
      const said = { key, id: draft.id, seen: seen.version, ok: true, text: 'Lovely' }
      await client(s.base).ok('posts.remark', said)
      const all = async () =>
        (await c.ok('posts.list', {})).map((p: any) => ({
          text: p.text,
          comment: p.firstComment,
          leads: p.bioLink,
          said: p.remarks.map((r: any) => r.text),
          on: p.targets.map((t: any) => [t.parts, t.remoteUrl]),
        }))
      const before = await all()
      await client(s.base).fetch('links', { headers: { 'user-agent': 'Mozilla/5.0 (iPhone)' } })
      await s.stop()
      expect((await runCli(s.dataDir, 'restore', file, '--yes')).code).toBe(0)
      s = await startServer({ upstream: up.url, dataDir: s.dataDir, port: s.port })
      c = client(s.base, { cookie: c.cookie })
      expect(await all()).toEqual(before)
      expect((await c.ok('analytics.report', { days: 7 })).linksPage.opened).toBe(1)
      // A counted link goes on to its page, as it is out there.
      const to = await client(s.base).fetch(link, { redirect: 'manual' })
      expect(to.headers.get('location')).toStartWith('https://shop.example/bread?')
      expect(before).toContainEqual(expect.objectContaining({ said: ['Lovely'] }))
      expect(before).toContainEqual(
        expect.objectContaining({ on: [[0, url]], leads: 'https://dance.example' }),
      )
      expect(before).toContainEqual(
        expect.objectContaining({ comment: noon, on: [[2, expect.any(String)]] }),
      )
    } finally {
      await s.stop()
      void up.stop()
    }
  })

  test('a deleted post that a restore brought back, and that is out now, stays out after the next restore', async () => {
    const up = startUpstream()
    let s = await startServer({ upstream: up.url })
    let c = await signIn(s, 'full', 'Owner')
    await connectAll(c)
    const post = { channels: ['bluesky'], text: 'Fresh bread' }
    const { id } = await c.ok('posts.save', { ...post, action: 'now' })
    await waitForPost(c, id, 'published')
    const file = (name: string) => join(tmp('wp-file'), name)
    const restore = async (from: string) => {
      await s.stop()
      expect((await runCli(s.dataDir, 'restore', from, '--yes')).code).toBe(0)
      s = await startServer({ upstream: up.url, dataDir: s.dataDir, port: s.port })
      c = client(s.base, { cookie: c.cookie })
      return c.ok('posts.get', { id })
    }
    try {
      const [first, second] = [file('1.tar'), file('2.tar')]
      expect((await s.cli('backup', first)).code).toBe(0)
      await c.ok('posts.remove', { id })
      await until(async () => (await c.call('posts.get', { id })).status === 404)
      expect((await restore(first)).status).toBe('draft')
      await c.ok('settings.setQueuePaused', { paused: false })
      await c.ok('posts.save', { ...post, id, action: 'now' })
      const { targets } = await waitForPost(c, id, 'published')
      expect((await s.cli('backup', second)).code).toBe(0)
      const now = await restore(second)
      expect(now.status).toBe('published')
      expect(now.targets).toMatchObject([{ remoteUrl: targets[0].remoteUrl }])
      expect(now.targets[0].remoteUrl).toBeTruthy()
    } finally {
      await s.stop()
      void up.stop()
    }
  })

  test('a post you were taking down when you restored goes on being taken down', async () => {
    const up = startUpstream()
    let s = await startServer({ upstream: up.url })
    let c = await signIn(s, 'full', 'Owner')
    await connectAll(c)
    const { id } = await c.ok('posts.save', { channels: ['bluesky'], text: 'Oops', action: 'now' })
    await waitForPost(c, id, 'published')
    const file = join(tmp('wp-file'), 'b.tar')
    expect((await s.cli('backup', file)).code).toBe(0)
    try {
      const path = '/xrpc/com.atproto.repo.deleteRecord'
      up.fail[path] = { status: 400, body: { message: 'Not today' } }
      await c.ok('posts.remove', { id })
      const failed = () =>
        until(async () => {
          const p = await c.ok('posts.get', { id })
          return p.targets[0].takedown === 'failed' && p
        })
      const before = await failed()
      await s.stop()
      expect((await runCli(s.dataDir, 'restore', file, '--yes')).code).toBe(0)
      s = await startServer({ upstream: up.url, dataDir: s.dataDir, port: s.port })
      c = client(s.base, { cookie: c.cookie })
      const after = await c.ok('posts.get', { id })
      expect(after).toMatchObject({ status: 'deleting', targets: before.targets })
      delete up.fail[path]
      await c.ok('posts.remove', { id })
      await until(async () => (await c.call('posts.get', { id })).status === 404)
    } finally {
      await s.stop()
      void up.stop()
    }
  })

  test('a file deleted from Media while an export downloads is left out, and the rest arrives whole', async () => {
    const s = await startServer()
    try {
      const c = await signIn(s)
      const files = []
      for (let i = 0; i < 4; i++) files.push(await upload(c, photo(1500, 1500), `p${i}.png`))
      const r = await c.fetch('api/export')
      const reader = r.body!.getReader()
      const parts = [(await reader.read()).value!]
      for (const f of files) await c.ok('media.remove', { id: f.id })
      for (let x = await reader.read(); !x.done; x = await reader.read()) parts.push(x.value)
      // A whole tar ends with two empty blocks.
      const tar = Buffer.concat(parts)
      expect(tar.subarray(-1024).every((b) => b === 0)).toBe(true)
    } finally {
      await s.stop()
    }
  })

  test('restore checks the backup first and only puts back data', async () => {
    const dir = tmp('wp-restore')
    expect((await runCli(dir, 'access-code', '--name', 'Before')).code).toBe(0)
    const before = readFileSync(join(dir, 'wingpost.sqlite'))
    // A damaged database: nothing changes.
    const bad = join(tmp('wp-bad'), 'bad.tar')
    await Bun.write(
      bad,
      writeTar([
        { name: 'wingpost.sqlite', data: new TextEncoder().encode('not a database at all') },
      ]),
    )
    const r1 = await runCli(dir, 'restore', bad)
    expect(r1.code).not.toBe(0)
    expect(r1.err).toContain('Nothing was changed')
    expect(readFileSync(join(dir, 'wingpost.sqlite')).equals(before)).toBe(true)

    // A real backup with extra entries: only the database, key and media come back.
    const src = tmp('wp-src')
    expect((await runCli(src, 'access-code')).code).toBe(0)
    const real = join(tmp('wp-real'), 'real.tar')
    expect((await runCli(src, 'backup', real)).code).toBe(0)
    const tricky = join(tmp('wp-tricky'), 'tricky.tar')
    await Bun.write(
      tricky,
      writeTar([
        ...indexTar(real).map((e) => ({
          name: e.name,
          data: new Uint8Array(readFileSync(real).subarray(e.offset, e.offset + e.size)),
        })),
        { name: 'logs/planted.log', data: new Uint8Array([1]) },
        { name: 'media/../../escape.txt', data: new Uint8Array([1]) },
      ]),
    )
    // A backup cut short (a copy that stopped halfway): nothing changes either.
    const cut = join(tmp('wp-cut'), 'cut.tar')
    await Bun.write(cut, readFileSync(real).subarray(0, 2048))
    const r0 = await runCli(dir, 'restore', cut)
    expect(r0.code).not.toBe(0)
    expect(r0.err).toContain('Nothing was changed')
    expect(readFileSync(join(dir, 'wingpost.sqlite')).equals(before)).toBe(true)
    // Cut just after a whole file, so the files that came after it are missing: refused too.
    const last = indexTar(real).at(-1)!
    const between = join(tmp('wp-between'), 'between.tar')
    await Bun.write(
      between,
      readFileSync(real).subarray(0, last.offset + Math.ceil(last.size / 512) * 512),
    )
    const rb = await runCli(dir, 'restore', between)
    expect(rb.code).not.toBe(0)
    expect(rb.err).toContain('Nothing was changed')
    expect(readFileSync(join(dir, 'wingpost.sqlite')).equals(before)).toBe(true)
    // Another app's database, sound but not Wingpost's.
    const { Database } = await import('bun:sqlite')
    const other = join(tmp('wp-other'), 'other.sqlite')
    const odb = new Database(other)
    odb.exec('CREATE TABLE notes (id)')
    odb.close()
    await Bun.write(bad, writeTar([{ name: 'wingpost.sqlite', data: readFileSync(other) }]))
    const ro = await runCli(dir, 'restore', bad)
    expect(ro.code).not.toBe(0)
    expect(ro.err).toContain('bad.tar is not a Wingpost backup or is damaged. Nothing was changed.')
    expect(readFileSync(join(dir, 'wingpost.sqlite')).equals(before)).toBe(true)
    // A backup from a newer Wingpost: refused here too, not only in Settings.
    const future = join(tmp('wp-future'), 'wingpost.sqlite')
    await Bun.write(future, Bun.file(join(src, 'wingpost.sqlite')))
    const fdb = new Database(future)
    fdb.exec("INSERT INTO _migrations VALUES ('app:9999_future', 1)")
    fdb.close()
    const newer = join(dirname(future), 'newer.tar')
    await Bun.write(newer, writeTar([{ name: 'wingpost.sqlite', data: readFileSync(future) }]))
    const rn = await runCli(dir, 'restore', newer)
    expect(rn.code).not.toBe(0)
    expect(rn.err).toContain('made by a newer Wingpost')
    expect(readFileSync(join(dir, 'wingpost.sqlite')).equals(before)).toBe(true)
    // A backup that cannot be unpacked (a file where a folder must go): nothing changes,
    // the files here included.
    mkdirSync(join(dir, 'media'), { recursive: true })
    writeFileSync(join(dir, 'media', 'mine.png'), 'mine')
    const clash = join(tmp('wp-clash'), 'clash.tar')
    await Bun.write(
      clash,
      writeTar([
        ...indexTar(real)
          .filter((e) => e.name === 'wingpost.sqlite')
          .map((e) => ({
            name: e.name,
            data: new Uint8Array(readFileSync(real).subarray(e.offset, e.offset + e.size)),
          })),
        { name: 'media/a', data: new Uint8Array([1]) },
        { name: 'media/a/b', data: new Uint8Array([1]) },
      ]),
    )
    expect((await runCli(dir, 'restore', clash)).code).not.toBe(0)
    expect(readFileSync(join(dir, 'wingpost.sqlite')).equals(before)).toBe(true)
    expect(readFileSync(join(dir, 'media', 'mine.png'), 'utf8')).toBe('mine')
    expect(existsSync(join(dir, '.restore'))).toBe(false)
    const r2 = await runCli(dir, 'restore', tricky)
    expect(r2.code).toBe(0)
    expect(r2.out).toContain('pre-restore-')
    expect(listFiles(dir).some((f) => f.includes('planted') || f.includes('escape'))).toBe(false)
    expect(readdirSync(join(dir, '..')).includes('escape.txt')).toBe(false)
    // The replaced database is kept and still opens.
    const kept = r2.out.match(/kept at (\S+\.sqlite)/)![1]
    expect(readFileSync(kept).subarray(0, 15).toString()).toBe('SQLite format 3')
    // Only the last replaced database is kept, or they would fill the disk.
    await (await startServer({ dataDir: dir })).stop()
    const again = (await runCli(dir, 'restore', real)).out.match(/kept at (\S+\.sqlite)/)![1]
    expect(again).not.toBe(kept)
    expect(readdirSync(join(dir, 'backups')).filter((f) => f.startsWith('pre-restore-'))).toEqual([
      basename(again),
    ])
  })

  // Windows has no SIGTERM: stopping a process there always kills it at once.
  test.skipIf(process.platform === 'win32')(
    'stopping the server lets a publish in flight finish, so it is not posted twice',
    async () => {
      const up = startUpstream()
      const s = await startServer({ upstream: up.url })
      const c = await signIn(s)
      await connectAll(c)
      up.fail['com.atproto.repo.createRecord'] = {
        status: 200,
        body: { uri: 'at://did:plc:me/app.bsky.feed.post/slow', cid: 'c1' },
        hangMs: 1500,
        times: 1,
      }
      const p = await c.ok('posts.save', {
        channels: ['bluesky'],
        text: 'Mid-deploy',
        action: 'now',
      })
      await until(async () => up.seen.some((x) => x.path.endsWith('createRecord')))
      await s.stop() // SIGTERM while Bluesky is still answering
      const s2 = await startServer({ upstream: up.url, dataDir: s.dataDir })
      const c2 = await signIn(s2)
      expect((await c2.ok('posts.get', { id: p.id })).status).toBe('published')
      await Bun.sleep(1000)
      expect(up.seen.filter((x) => x.path.endsWith('createRecord')).length).toBe(1)
      await s2.stop()
      void up.stop()
    },
    // Two server starts plus 2.5 s of waiting: the default 5 s is too tight on a busy runner.
    20_000,
  )

  test.skipIf(process.platform === 'win32')(
    'Ctrl-C twice stops the server at once, and a decrypted copy left by a cut-off restore is gone at the next start',
    async () => {
      const s3 = startS3()
      const s = await startServer()
      const c = await signIn(s)
      await c.ok('backup.saveStorage', {
        endpoint: s3.endpoint,
        bucket: s3.bucket,
        region: '',
        prefix: '',
        accessKeyId: s3.accessKeyId,
        secretAccessKey: 's3-secret-value',
      })
      // A backup going up to slow storage: the first Ctrl-C waits for it.
      s3.state.slowMs = 50_000
      void c.call('backup.now').catch(() => {})
      await Bun.sleep(500)
      s.proc.kill('SIGINT')
      // Two at once count as one: the second comes when the first was heard.
      await until(() =>
        fetch(s.base).then(
          () => false,
          () => true,
        ),
      )
      expect(s.proc.exitCode).toBe(null)
      s.proc.kill('SIGINT')
      const how = await Promise.race([
        s.proc.exited.then(() => 'stopped'),
        Bun.sleep(8000).then(() => 'still running'),
      ])
      await s.stop(true)
      void s3.stop()
      expect(how).toBe('stopped')
      // A restore cut off (Ctrl-C, a crash) while it opened an encrypted backup left it in plain.
      mkdirSync(join(s.dataDir, 'backups'), { recursive: true })
      writeFileSync(join(s.dataDir, 'backups', '.open-1.tar'), 'every key and token')
      const s2 = await startServer({ dataDir: s.dataDir })
      await s2.stop()
      expect(readdirSync(join(s.dataDir, 'backups')).filter((f) => f.startsWith('.open-'))).toEqual(
        [],
      )
    },
  )

  test.skipIf(process.platform === 'win32')(
    'stopping the server lets a reply on its way finish, so it shows in the conversation',
    async () => {
      const up = startUpstream()
      const s = await startServer({ upstream: up.url })
      const c = await signIn(s)
      await connectAll(c)
      up.state.fbComments = [
        {
          id: '555_1_g1',
          from: { id: '79', name: 'Gia' },
          message: 'Hello?',
          created_time: new Date(Date.now() - 60_000).toISOString(),
        },
      ]
      await c.ok('inbox.sync')
      const key = (await c.ok('inbox.threads', {})).threads[0].key
      up.fail['555_1_g1/comments'] = {
        status: 200,
        body: { id: 'c-late' },
        hangMs: 1500,
        method: 'POST',
        times: 1,
      }
      const sent = c.call('inbox.reply', { key, text: 'Hi Gia' })
      await until(async () => up.seen.some((x) => x.path.endsWith('555_1_g1/comments')))
      await s.stop() // SIGTERM while Facebook is still answering
      expect((await sent).status).toBe(200)
      const s2 = await startServer({ upstream: up.url, dataDir: s.dataDir })
      const c2 = await signIn(s2)
      const t = await c2.ok('inbox.thread', { key })
      expect(t.messages.map((m: any) => m.text)).toEqual(['Hello?', 'Hi Gia'])
      await s2.stop()
      void up.stop()
    },
  )
})

test('restoring an older backup keeps the activity log since then, and the public URL saved since', async () => {
  const dir = tmp('wp-restore-keeps')
  let s = await startServer({ dataDir: dir })
  const { cookie } = await signIn(s, 'full', 'Owner')
  await s.stop()
  const file = join(tmp('wp-file'), 'b.tar')
  expect((await runCli(dir, 'backup', file)).code).toBe(0)
  s = await startServer({ dataDir: dir })
  const c = client(s.base, { cookie })
  // Made after the backup: the token stays (sign-ins are not part of a restore), and so must the
  // record of who made it.
  const { token } = await c.ok('tokens.create', { name: 'Back door', scope: 'full' })
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  await s.stop()
  expect((await runCli(dir, 'restore', file, '--yes')).code).toBe(0)
  s = await startServer({ dataDir: dir, noUrl: true })
  try {
    const after = client(`http://127.0.0.1:${s.port}/`, { cookie })
    expect((await mcpClient(`http://127.0.0.1:${s.port}/`, token)('ping')).status).toBe(200)
    expect(
      (await after.ok<any[]>('audit.list', { q: 'Back door' })).map((e) => e.summary),
    ).toContain('Created the MCP token “Back door” (Full)')
    expect((await after.ok('state')).baseUrl).toBe('https://post.example.com/')
  } finally {
    await s.stop()
  }
})

test('a post already days late in a restored backup waits for you after the queue is resumed', async () => {
  const up = startUpstream()
  let s = await startServer({ upstream: up.url })
  try {
    let c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Flash sale today only',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 3600_000),
    })
    await s.stop()
    // In the backup, the post was due 3 days ago: the old server dealt with it, or should have.
    const db = serverDb(s)
    const t = Date.now() - 3 * 86400_000
    db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [t, p.id])
    db.run(`UPDATE jobs SET run_at = ? WHERE kind = 'post.publish' AND status = 'pending'`, [t])
    db.close()
    const file = join(tmp('wp-late'), 'old.tar')
    expect((await runCli(s.dataDir, 'backup', file)).code).toBe(0)
    expect((await runCli(s.dataDir, 'restore', file, '--yes')).code).toBe(0)
    s = await startServer({ upstream: up.url, dataDir: s.dataDir })
    c = await signIn(s, 'full', 'Laptop')
    expect((await c.ok('state')).queuePaused).toBe(true)
    await c.ok('settings.setQueuePaused', { paused: false })
    // As if Wingpost had been off: it waits for Retry, not sent (maybe a second time) on resume.
    const got = await until(async () => {
      const r = await c.ok('posts.get', { id: p.id })
      return (r.status === 'failed' || r.status === 'published') && r
    })
    expect(got.failReason).toStartWith('Missed its time')
    expect(up.find((x) => x.body?.record?.text === 'Flash sale today only')).toHaveLength(0)
  } finally {
    await s.stop()
    void up.stop()
  }
})

describe('posts due since the backup a restore puts back', () => {
  // It says which channel it is on, as the settings in the backup ask.
  const LINK = 'https://shop.com/two'
  // The backup is made as these come due; the old server then sends all but the two "Never out". It
  // is restored on a new one, which does not know that.
  const old = async () => {
    const up = startUpstream()
    let s = await startServer({ upstream: up.url })
    const c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    await connectMastodon(c)
    await connectDiscord(c)
    const plan = (text: string, channels: string[], thread: string[] = []) =>
      c.ok('posts.save', {
        channels,
        text,
        thread,
        action: 'schedule',
        scheduledAt: new Date(Date.now() + 3600_000),
      })
    await c.ok('settings.saveGeneral', { sites: 'shop.com' })
    const ids = {
      thread: (await plan('One', ['bluesky', 'mastodon'], [`Two ${LINK}`, 'Three'])).id,
      discord: (await plan('On Discord', ['discord'])).id,
      never: (await plan('Never out', ['bluesky', 'mastodon'])).id,
      unsure: (await plan('Never out on Discord', ['discord'])).id,
    }
    await s.stop()
    const db = serverDb(s)
    const t = Date.now()
    db.run('UPDATE posts SET scheduled_at = ?', [t])
    db.run(`UPDATE jobs SET run_at = ? WHERE kind = 'post.publish' AND status = 'pending'`, [t])
    const file = join(tmp('wp-due'), 'old.tar')
    expect((await runCli(s.dataDir, 'backup', file)).code).toBe(0)
    db.run('DELETE FROM posts WHERE id IN (?, ?)', [ids.never, ids.unsure])
    db.close()
    s = await startServer({ upstream: up.url, dataDir: s.dataDir })
    const was = client(s.base, { cookie: c.cookie })
    for (const id of [ids.thread, ids.discord]) await out(was, id)
    await s.stop()
    const dataDir = tmp('wp-new')
    expect((await runCli(dataDir, 'restore', file, '--yes')).code).toBe(0)
    s = await startServer({ upstream: up.url, dataDir })
    return { up, s, c: client(s.base, { cookie: c.cookie }), ids }
  }
  const done = (c: any, id: string) =>
    until(async () => {
      const p = await c.ok('posts.get', { id })
      return (p.status === 'published' || p.status === 'failed') && p
    })
  const out = async (c: any, id: string) => expect((await done(c, id)).failReason).toBeNull()
  const sent = (up: ReturnType<typeof startUpstream>) => {
    const bluesky: string[] = [...up.state.bskyRecords.values()].map((r: any) => r.value.text)
    const mastodon: string[] = up
      .find((x) => x.method === 'POST' && x.path === '/api/v1/statuses')
      .map((x) => x.body.status)
    const hooks = up.find((x) => x.method === 'POST' && x.path.startsWith('/api/webhooks/'))
    return { bluesky: bluesky.toSorted(), mastodon: mastodon.toSorted(), discord: hooks.length }
  }
  const once = (link: string) => ['Never out', 'One', 'Three', `Two ${link}`]
  const all = {
    bluesky: once('shop.com/two'),
    mastodon: once(`${LINK}?utm_source=mastodon&utm_medium=social`),
  }

  test('go out once: what is out already is found, what is not is sent, and Discord cannot say', async () => {
    const { up, s, c, ids } = await old()
    try {
      expect(await c.ok('settings.setQueuePaused', { paused: false })).toMatchObject({ due: 4 })
      await out(c, ids.thread)
      await out(c, ids.never)
      for (const id of [ids.discord, ids.unsure])
        expect((await done(c, id)).failReason).toBe(
          'Discord: Not sure Discord got the post: it may have gone out before the restore. If you see it on Discord, mark it as published. If not, use Retry.',
        )
      expect(sent(up)).toEqual({ ...all, discord: 1 })
      await c.ok('posts.retry', { id: ids.unsure })
      await out(c, ids.unsure)
      expect(sent(up).discord).toBe(2)
    } finally {
      await s.stop()
      void up.stop()
    }
  })

  test('on the same server are known at once: out with their links, or a draft if you deleted them', async () => {
    const up = startUpstream()
    let s = await startServer({ upstream: up.url })
    try {
      let c = await signIn(s, 'full', 'Laptop')
      await connectAll(c)
      await connectDiscord(c)
      const at = new Date(Date.now() + 3600_000)
      const plan = (text: string, more = {}) =>
        c.ok('posts.save', {
          channels: ['discord'],
          text,
          action: 'schedule',
          scheduledAt: at,
          ...more,
        })
      const both = { channels: ['bluesky', 'discord'], text: 'Early', thread: ['Second'] }
      const ids = {
        early: (await plan('Early', both)).id,
        weekly: (await plan('Weekly', { repeat: 'week' })).id,
        gone: (await plan('Gone')).id,
        waits: (await plan('Waits')).id,
        typo: (await c.ok('posts.save', { channels: ['discord'], text: 'Teh plan', action: 'now' }))
          .id,
      }
      await out(c, ids.typo)
      const regret = { channels: ['bluesky'], text: 'Regret', action: 'now' }
      const { id: regretted } = await c.ok('posts.save', regret)
      await out(c, regretted)
      await connectLinkedIn(c)
      const again = { channels: ['linkedin'], text: 'Again', repost: 24, action: 'now' }
      await out(c, (await c.ok('posts.save', again)).id)
      const onLinkedIn = () =>
        up.find((x) => x.method === 'POST' && x.path === '/rest/posts').length
      const day = () => {
        const db = serverDb(s)
        db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'post.repost' AND status = 'pending'")
        db.close()
      }
      const file = join(tmp('wp-same'), 'old.tar')
      expect((await s.cli('backup', file)).code).toBe(0)
      day()
      await until(async () => onLinkedIn() === 2)
      const early = await c.ok('posts.save', {
        id: ids.early,
        ...both,
        overrides: { discord: 'Early here' },
        repost: 24,
        action: 'now',
      })
      const link = await until(async () => {
        const p = await c.ok('posts.get', { id: early.id })
        return p.status === 'published' && p.targets.map((t: any) => [t.remoteUrl, t.publishedAt])
      })
      const { publishedAt } = await c.ok('posts.get', { id: early.id })
      await c.ok('posts.save', {
        id: ids.weekly,
        channels: ['discord'],
        text: 'Weekly',
        repeat: 'week',
        action: 'now',
      })
      await out(c, ids.weekly)
      await c.ok('posts.remove', { id: ids.gone })
      await c.ok('posts.remove', { id: regretted })
      await until(async () => (await c.call('posts.get', { id: regretted })).status === 404)
      await c.ok('posts.reword', { id: ids.typo, channels: ['discord'], text: 'The plan' })
      up.state.xMentions = [
        {
          id: '9001',
          text: '@me_x When?',
          author_id: 'u2',
          created_at: new Date().toISOString(),
          conversation_id: '9001',
        },
      ]
      await c.ok('inbox.sync')
      const [asked] = (await c.ok('inbox.threads', {})).threads
      await c.ok('inbox.reply', { key: asked.key, text: 'At noon' })
      await c.ok('inbox.setDone', { key: asked.key, done: true })
      await s.stop()
      // As a version before this one left it: a restore may come together with an upgrade.
      const older = new Database(join(s.dataDir, 'wingpost.sqlite'))
      older.run('ALTER TABLE post_targets DROP COLUMN as_sent')
      older.run("DELETE FROM _migrations WHERE id = 'app:0044_as_sent'")
      older.close()
      expect((await runCli(s.dataDir, 'restore', file, '--yes')).code).toBe(0)

      s = await startServer({ upstream: up.url, dataDir: s.dataDir })
      c = client(s.base, { cookie: c.cookie })
      const now = await c.ok('posts.get', { id: ids.early })
      expect(now).toMatchObject({ status: 'published', publishedAt })
      expect(now.targets.map((t: any) => [t.remoteUrl, t.publishedAt])).toEqual(link)
      expect(now.overrides).toEqual({ discord: 'Early here' })
      expect((await c.ok('posts.get', { id: ids.typo })).text).toBe('The plan')
      // Answered since: still answered, and finished.
      const [kept] = (await c.ok('inbox.threads', { filter: 'done' })).threads
      expect(kept).toMatchObject({ key: asked.key, done: true })
      expect(
        (await c.ok('inbox.thread', { key: asked.key })).messages.map((m: any) => m.text),
      ).toEqual(['@me_x When?', 'At noon'])
      expect(await c.ok('posts.get', { id: ids.gone })).toMatchObject({
        status: 'draft',
        scheduledAt: null,
      })
      // Out in the backup, and taken down since: nothing says it is still out.
      const back = await c.ok('posts.get', { id: regretted })
      expect(back).toMatchObject({ status: 'draft', publishedAt: null, channels: ['bluesky'] })
      expect(back.targets).toMatchObject([{ status: 'pending', remoteUrl: null }])
      expect((await c.ok('posts.get', { id: ids.waits })).status).toBe('scheduled')
      const [said] = await c.ok('audit.list', { action: 'queue.pause' })
      expect(said.summary).toContain('Posts that went out since the backup are marked as published')

      // The one that repeats is not sent again at its time, a day late even, and goes on after that.
      const db = serverDb(s)
      const late = Date.now() - 86400_000
      db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [late, ids.weekly])
      db.run("UPDATE jobs SET run_at = ? WHERE json_extract(payload, '$.postId') = ?", [
        late,
        ids.weekly,
      ])
      db.close()
      await c.ok('settings.setQueuePaused', { paused: false })
      await out(c, ids.weekly)
      const next = await c.ok<any[]>('posts.list', { status: ['scheduled'] })
      expect(new Set(next.map((p) => p.text))).toEqual(new Set(['Waits', 'Weekly']))
      const hooks = up.find((x) => x.method === 'POST' && x.path.startsWith('/api/webhooks/'))
      const texts = hooks.map((x) => JSON.parse(String(x.body.payload_json)).content)
      expect(texts).toEqual(['Teh plan', 'Early here', 'Second', 'Weekly'])
      // The repost it was given since the backup still comes.
      expect(up.state.reposts.size).toBe(0)
      day()
      await until(async () => up.state.reposts.size === 1)
      // On LinkedIn, where it would be a second one, it is known to be out.
      expect(onLinkedIn()).toBe(2)
    } finally {
      await s.stop()
      void up.stop()
    }
  })

  test('on the same server go on where they stopped; what was only a draft is as in the backup', async () => {
    const up = startUpstream()
    const servers: Awaited<ReturnType<typeof startServer>>[] = []
    const start = async (dataDir?: string) => {
      const s = await startServer({ upstream: up.url, dataDir })
      servers.push(s)
      return s
    }
    const files = tmp('wp-partly')
    const backup = async (dataDir: string, name: string) =>
      expect((await runCli(dataDir, 'backup', join(files, name))).code).toBe(0)
    const restore = async (dataDir: string, name: string) =>
      expect((await runCli(dataDir, 'restore', join(files, name), '--yes')).code).toBe(0)
    const refuse = (after = 0) => {
      up.fail['discord.com/api/webhooks/'] = {
        status: 400,
        body: { message: 'No' },
        method: 'POST',
        after,
      }
    }
    const hooks = () =>
      up
        .find((x) => x.method === 'POST' && x.path.startsWith('/api/webhooks/'))
        .map((x) => JSON.parse(String(x.body.payload_json)).content)
    try {
      let s = await start()
      let c = await signIn(s, 'full', 'Laptop')
      await connectAll(c)
      await connectDiscord(c)
      const save = (text: string, action: string, more = {}) =>
        c.ok('posts.save', {
          channels: ['discord'],
          text,
          action,
          scheduledAt: action === 'schedule' ? new Date(Date.now() + 3600_000) : null,
          ...more,
        })
      const both = { channels: ['bluesky', 'discord'] }
      const parts = { thread: ['Part two', 'Part three'] }
      const half = await save('Half', 'schedule', both)
      const thread = await save('Part one', 'schedule', parts)
      const idea = await save('Idea', 'draft')
      const lost = await save('Early words', 'schedule', { channels: ['bluesky'] })
      const wordAnswer = { word: 'guide', answer: 'Here it is' }
      const typo = await save('Teh plan', 'now', { ...both, wordAnswer })
      await out(c, typo.id)
      refuse()
      const weekly = await save('Weekly', 'now', { repeat: 'week' })
      expect((await done(c, weekly.id)).status).toBe('failed')
      const root = { uri: (await c.ok('posts.get', { id: typo.id })).targets[0].remoteId, cid: 'c' }
      up.state.bskyNotifications = [
        {
          uri: 'at://did:plc:ann/app.bsky.feed.post/r1',
          cid: 'rc1',
          reason: 'reply',
          indexedAt: new Date().toISOString(),
          author: { did: 'did:plc:ann', handle: 'ann.bsky.social', displayName: 'Ann' },
          record: {
            text: 'Congrats!',
            createdAt: new Date().toISOString(),
            reply: { root, parent: root },
          },
        },
      ]
      await c.ok('inbox.sync')
      await backup(s.dataDir, 'first.tar')

      const now = { action: 'now', scheduledAt: null }
      refuse()
      await save('Half', 'now', { id: half.id, ...both, ...now })
      expect((await done(c, half.id)).status).toBe('failed')
      refuse(1)
      await save('Part one', 'now', { id: thread.id, ...parts, ...now })
      expect((await done(c, thread.id)).status).toBe('failed')
      await c.ok('posts.retry', { id: weekly.id })
      await out(c, weekly.id)
      await save('Idea, longer', 'draft', { id: idea.id, overrides: { discord: 'Here' } })
      // Changed since the backup, and on Bluesky, which does not say so.
      up.fail['repo.createRecord'] = { status: 502, body: {}, done: true, times: 1 }
      up.fail['repo.getRecord'] = { status: 503, body: {}, times: 1000 }
      await c.ok('settings.saveGeneral', { sites: 'shop.com' })
      const late = 'Late words https://shop.com/new'
      await save(late, 'now', { id: lost.id, channels: ['bluesky'] })
      expect((await done(c, lost.id)).status).toBe('failed')
      const [asked] = (await c.ok('inbox.threads', {})).threads
      const { messages } = await c.ok('inbox.thread', { key: asked.key })
      await c.ok('inbox.like', { id: messages[0].id, on: true })
      // Someone says the word of a post, and Bluesky asks to wait with the answer.
      up.fail['repo.createRecord'] = { status: 429, body: {}, times: 1 }
      const [said] = up.state.bskyNotifications
      up.state.bskyNotifications = [
        {
          ...said,
          uri: 'at://did:plc:bo/app.bsky.feed.post/r2',
          author: { did: 'did:plc:bo', handle: 'bo.bsky.social', displayName: 'Bo' },
          record: { ...said.record, text: 'Guide' },
        },
      ]
      await c.ok('inbox.sync')
      const waits =
        "SELECT 1 FROM jobs WHERE kind = 'inbox.answer' AND status = 'pending' AND waits"
      const db = serverDb(s)
      await until(async () => !!db.query(waits).get())
      db.close()
      await s.stop()
      await backup(s.dataDir, 'second.tar')
      const { dataDir } = s
      const other = tmp('wp-other')
      await restore(other, 'second.tar')

      await restore(dataDir, 'first.tar')
      s = await start(dataDir)
      c = client(s.base, { cookie: c.cookie })
      expect(await c.ok('posts.get', { id: idea.id })).toMatchObject({
        text: 'Idea',
        overrides: {},
      })
      expect((await c.ok('posts.get', { id: weekly.id })).status).toBe('published')
      const { threads: unread } = await c.ok('inbox.threads', { filter: 'unread' })
      expect(unread.map((x: any) => x.author)).toEqual(['Bo'])
      const read = await c.ok('inbox.thread', { key: asked.key })
      expect(read.messages[0]).toMatchObject({ text: 'Congrats!', liked: true })
      // Out in part: still to come at their time, and only what is missing goes out then.
      up.clear()
      await c.ok('settings.setQueuePaused', { paused: false })
      delete up.fail['repo.getRecord']
      for (const id of [half.id, thread.id, lost.id]) {
        expect((await c.ok('posts.get', { id })).status).toBe('scheduled')
        const db = serverDb(s)
        db.run('UPDATE jobs SET run_at = ? WHERE dedupe_key = ?', [Date.now(), `post:${id}`])
        db.close()
        await out(c, id)
      }
      expect(hooks()).toEqual(['Half', 'Part two', 'Part three'])
      // Known by the words it went out with, though the backup has the old ones.
      expect((await c.ok('posts.get', { id: lost.id })).text).toBe(late)
      expect(up.find((x) => x.path.endsWith('createRecord'))).toEqual([])
      // The answer still goes to who said the word since.
      const jobs = serverDb(s)
      jobs.run("UPDATE jobs SET run_at = ? WHERE kind = 'inbox.answer'", [Date.now()])
      jobs.run("DELETE FROM settings WHERE key = 'rest:bluesky'")
      jobs.close()
      await until(async () => up.find((x) => x.body?.record?.text === 'Here it is').length === 1)
      await c.ok('posts.reword', { id: typo.id, channels: ['discord'], text: 'The plan' })
      const last = await c.ok('posts.get', { id: thread.id })
      await s.stop()
      await backup(dataDir, 'third.tar')

      // A newer backup over an older folder: the folder's older news changes nothing.
      await restore(other, 'third.tar')
      s = await start(other)
      c = client(s.base, { cookie: c.cookie })
      expect(await c.ok('posts.get', { id: typo.id })).toMatchObject({
        text: 'The plan',
        overrides: { bluesky: 'Teh plan' },
      })
      expect((await c.ok('posts.get', { id: thread.id })).targets).toEqual(last.targets)
    } finally {
      for (const s of servers) await s.stop()
      void up.stop()
    }
  })

  test('are looked for before they are moved or given the next posting times', async () => {
    const { up, s, c, ids } = await old()
    try {
      const at = new Date(Date.now() + 2 * 3600_000)
      await c.ok('posts.move', { id: ids.never, at })
      const r = await c.ok('settings.setQueuePaused', { paused: false, held: 'later' })
      // The thread is out: it is done at once, not moved.
      expect(r.moved).toBe(2)
      await out(c, ids.thread)
      expect((await c.ok('posts.get', { id: ids.never })).status).toBe('scheduled')
      const early = (list: string[]) => list.filter((x) => x !== 'Never out')
      expect(sent(up)).toEqual({
        bluesky: early(all.bluesky),
        mastodon: early(all.mastodon),
        discord: 1,
      })
    } finally {
      await s.stop()
      void up.stop()
    }
  })

  test('articles of a blog posted since the backup come back as drafts, not in the queue', async () => {
    const up = startUpstream()
    let s = await startServer({ upstream: up.url })
    try {
      let c = await signIn(s, 'full', 'Laptop')
      await connectAll(c)
      const url = 'https://files.example/feed.xml'
      const rss = (...titles: string[]) =>
        (up.state.feeds['/feed.xml'] =
          `<rss><channel><title>Notes</title>${titles.map((t) => `<item><title>${t}</title><pubDate>${new Date().toUTCString()}</pubDate></item>`).join('')}</channel></rss>`)
      const became = async (title: string) => {
        const db = serverDb(s)
        db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'feeds' AND status = 'pending'")
        db.close()
        return until(async () =>
          (await c.ok<any[]>('posts.list', {})).find((p) => p.text === title),
        )
      }
      rss()
      await c.ok('feeds.add', { url, channels: ['x'], become: 'queue', text: '{title}' })
      await s.stop()
      const file = join(tmp('wp-blog'), 'old.tar')
      expect((await runCli(s.dataDir, 'backup', file)).code).toBe(0)
      s = await startServer({ upstream: up.url, dataDir: s.dataDir })
      c = client(s.base, { cookie: c.cookie })
      rss('Before')
      expect((await became('Before')).status).toBe('scheduled')
      await s.stop()
      expect((await runCli(s.dataDir, 'restore', file, '--yes')).code).toBe(0)
      s = await startServer({ upstream: up.url, dataDir: s.dataDir })
      c = client(s.base, { cookie: c.cookie })
      expect((await became('Before')).status).toBe('draft')
      await Bun.sleep(1100) // Feeds count in whole seconds.
      rss('After', 'Before')
      expect((await became('After')).status).toBe('scheduled')
    } finally {
      await s.stop()
      void up.stop()
    }
  })

  test('are taken down where they are out, every part, when they are deleted', async () => {
    const { up, s, c, ids } = await old()
    try {
      expect(up.state.bskyRecords.size).toBe(3)
      for (const id of [ids.thread, ids.never]) {
        await c.ok('posts.remove', { id })
        await until(async () => (await c.call('posts.get', { id })).status === 404)
      }
      expect(up.state.bskyRecords.size).toBe(0)
      expect(up.find((x) => x.method === 'DELETE' && x.host === 'social.example')).toHaveLength(3)
    } finally {
      await s.stop()
      void up.stop()
    }
  })
})

test.each([
  ['while it is put in place', 'copy'],
  ['just after', 'note'],
])('a restore from Settings stopped %s is finished at the next start', async (_, when) => {
  const s = await startServer()
  const c = await signIn(s, 'full', 'Owner')
  await uploadPng(c, 'in-the-backup.png')
  await c.ok('settings.saveGeneral', { workspaceName: 'In the backup' })
  const file = join(tmp('wp-b'), 'b.tar')
  expect((await s.cli('backup', file)).code).toBe(0)
  await uploadPng(c, 'after-it.png')
  await c.ok('settings.saveGeneral', { workspaceName: 'After it' })
  await s.stop()
  // What Restore in Settings leaves for the restart.
  const backups = join(s.dataDir, 'backups')
  await Bun.write(join(backups, 'restore-pending.tar'), Bun.file(file))
  await Bun.write(
    join(backups, 'restore-pending.tar.json'),
    JSON.stringify({ name: 'b.tar', by: 'Owner' }),
  )
  const p = Bun.spawn(
    [...BIN, 'serve', '--data', s.dataDir, '--port', String(freePort()), '--host', '127.0.0.1'],
    { env: process.env, stdout: 'ignore', stderr: 'ignore' },
  )
  // The power goes while it keeps a copy of the data from before, or the moment nothing is left of
  // the restore: neither what was asked for, nor its unpacked files, nor its note.
  const left = ['restore-pending.tar', '../.restore', 'restored.json']
  await until(
    async () =>
      when === 'copy'
        ? readdirSync(backups).some((f) => f.startsWith('pre-restore-'))
        : !left.some((f) => existsSync(join(backups, f))),
    20_000,
    0,
  )
  p.kill('SIGKILL')
  await p.exited
  const s2 = await startServer({ dataDir: s.dataDir })
  try {
    const c2 = client(s2.base, { cookie: c.cookie })
    expect((await c2.ok('state')).general.workspaceName).toBe('In the backup')
    expect((await c2.ok('media.list', {})).items.map((m: any) => m.name)).toEqual([
      'in-the-backup.png',
    ])
    const texts = (await c2.ok<any[]>('audit.list', {})).map((e) => e.summary)
    expect(texts).toContain('Restored b.tar, asked by Owner.')
    expect(existsSync(join(s2.dataDir, '.restore'))).toBe(false)
  } finally {
    await s2.stop()
  }
})

test('after a restore only your own user can read the files with your keys, and no old sign-in is in them', async () => {
  const s = await startServer()
  await signIn(s, 'full', 'Owner')
  const file = join(tmp('wp-b'), 'b.tar')
  expect((await s.cli('backup', file)).code).toBe(0)
  await s.stop()
  // A folder others can look into: the files have to be closed themselves.
  chmodSync(s.dataDir, 0o755)
  expect((await runCli(s.dataDir, 'restore', file)).code).toBe(0)
  const backups = join(s.dataDir, 'backups')
  const kept = readdirSync(backups).filter((f) => f.endsWith('.sqlite'))
  expect(kept).toHaveLength(1)
  const now = join(s.dataDir, 'wingpost.sqlite')
  for (const f of [now, join(backups, kept[0])])
    expect([f, statSync(f).mode & 0o077]).toEqual([f, 0])
  const db = new Database(now)
  expect(db.query('SELECT count(*) AS n FROM sessions').get()).toEqual({ n: 0 })
  db.close()
  // Nor does the first start leave a copy of the database from before lying around.
  await (await startServer({ dataDir: s.dataDir })).stop()
  expect(readdirSync(s.dataDir).filter((f) => f.includes('replaced'))).toEqual([])
})

test('the power goes while a restore is put in place: the next start finishes it', async () => {
  const s = await startServer()
  const c = await signIn(s, 'full', 'Owner')
  await c.ok('settings.saveGeneral', { workspaceName: 'In the backup' })
  const { id, path } = await upload(c, photo(40, 40), 'kept.png')
  const file = join(tmp('wp-b'), 'b.tar')
  expect((await s.cli('backup', file)).code).toBe(0)
  await c.ok('media.remove', { id })
  await c.ok('settings.saveGeneral', { workspaceName: 'After the backup' })
  await s.stop()
  // Unpacked and ready, as it is a moment before its files are moved into place.
  const stage = join(s.dataDir, '.restore')
  mkdirSync(stage)
  expect(Bun.spawnSync(['tar', '-xf', file, '-C', stage]).exitCode).toBe(0)
  writeFileSync(join(stage, 'restored.json'), JSON.stringify({ name: 'b.tar', by: 'Owner' }))
  const s2 = await startServer({ dataDir: s.dataDir })
  try {
    const c2 = await signIn(s2, 'full', 'Owner')
    expect((await c2.ok('state')).general.workspaceName).toBe('In the backup')
    expect((await c2.fetch(path)).status).toBe(200)
    expect(existsSync(stage)).toBe(false)
  } finally {
    await s2.stop()
  }
})

test('a restore from Settings stopped while it clears the old media keeps your data from before, and leaves nothing behind', async () => {
  const s = await startServer()
  const c = await signIn(s, 'full', 'Owner')
  await c.ok('settings.saveGeneral', { workspaceName: 'In the backup' })
  const file = join(tmp('wp-b'), 'b.tar')
  expect((await s.cli('backup', file)).code).toBe(0)
  await c.ok('settings.saveGeneral', { workspaceName: 'Mine, after the backup' })
  // What Restore in Settings leaves for the restart.
  const pending = join(s.dataDir, 'backups', 'restore-pending.tar')
  await Bun.write(pending, Bun.file(file))
  await Bun.write(`${pending}.json`, JSON.stringify({ name: 'b.tar', by: 'Owner' }))
  await s.stop()
  // A large library, not in the backup: it takes a while to delete.
  const dir = join(s.dataDir, 'media', '2026-01')
  mkdirSync(dir, { recursive: true })
  for (let i = 0; i < 60_000; i++) writeFileSync(join(dir, `f${i}.jpg`), 'x')
  // The start puts the restore in place, and `docker stop` comes while the old media goes.
  const p = Bun.spawn(
    [...BIN, 'serve', '--data', s.dataDir, '--port', String(freePort()), '--host', '127.0.0.1'],
    { env: process.env, stdout: 'ignore', stderr: 'ignore' },
  )
  const note = join(s.dataDir, 'backups', 'restored.json')
  const old = join(s.dataDir, '.restore', '.old-media')
  await until(async () => existsSync(note) && existsSync(old), 20_000, 1)
  p.kill('SIGTERM')
  await p.exited
  const s2 = await startServer({ dataDir: s.dataDir })
  try {
    // The copy of the database the restore replaced holds your data from before it.
    const { Database } = await import('bun:sqlite')
    const copies = readdirSync(join(s2.dataDir, 'backups'))
      .filter((f) => f.startsWith('pre-restore-'))
      .map((f) => {
        const d = new Database(join(s2.dataDir, 'backups', f), { readonly: true })
        const r = d.query("SELECT value FROM settings WHERE key = 'workspaceName'").get() as any
        d.close()
        return r?.value
      })
    expect(copies).toEqual(['"Mine, after the backup"'])
    // What the cut restore left (the old media, a half-unpacked backup with its keys) is gone.
    expect(existsSync(join(s2.dataDir, '.restore'))).toBe(false)
  } finally {
    await s2.stop()
  }
})

test('a session signed out while its restore or storage change runs changes nothing', async () => {
  const s3 = startS3()
  const theirs = startS3()
  const s = await startServer()
  try {
    const owner = await signIn(s, 'full', 'Owner')
    await owner.ok('backup.saveStorage', storageOf(s3, { secretAccessKey: 's3-secret-value' }))
    const b = await owner.ok('backup.now')
    const thief = await signIn(s, 'full', 'Stolen laptop')
    const id = (await thief.ok<any[]>('access.sessions')).find((x) => x.current).id
    // A restore whose backup downloads slowly, and the laptop is signed out meanwhile.
    s3.state.slowMs = 1500
    const restoring = thief.call('backup.restore', { name: b.name })
    await Bun.sleep(400)
    s3.state.slowMs = 0
    expect((await owner.call('access.revoke', { id })).status).toBe(200)
    const r = await restoring
    expect(r.status).toBe(403)
    expect(existsSync(join(s.dataDir, 'backups', 'restore-pending.tar'))).toBe(false)
    expect((await owner.call('state')).status).toBe(200)
    // Other backup storage, checked slowly, and the laptop is signed out meanwhile.
    const thief2 = await signIn(s, 'full', 'Stolen laptop')
    const id2 = (await thief2.ok<any[]>('access.sessions')).find((x) => x.current).id
    theirs.state.slowMs = 700
    const saving = thief2.call(
      'backup.saveStorage',
      storageOf(theirs, { secretAccessKey: 'their-secret' }),
    )
    await Bun.sleep(300)
    expect((await owner.call('access.revoke', { id: id2 })).status).toBe(200)
    expect((await saving).status).toBe(403)
    expect((await owner.ok('backup.state')).storage.endpoint).toBe(s3.endpoint)
  } finally {
    await s.stop()
    void s3.stop?.()
    void theirs.stop?.()
  }
})

describe('backup storage that goes wrong', () => {
  const where = (s3: ReturnType<typeof startS3>, extra: object = {}) => ({
    endpoint: s3.endpoint,
    bucket: s3.bucket,
    region: '',
    prefix: '',
    accessKeyId: s3.accessKeyId,
    ...extra,
  })

  test('removing the storage takes its backup password with it, and leaves the backups there', async () => {
    const s3 = startS3()
    const s = await startServer()
    try {
      const c = await signIn(s, 'full', 'Owner')
      await c.ok(
        'backup.saveStorage',
        where(s3, { secretAccessKey: 's3-secret-value', password: 'correct horse battery' }),
      )
      const old = await c.ok('backup.now')
      expect(old.name).toEndWith('.age')
      await c.ok('backup.removeStorage')
      const texts = (await c.ok<any[]>('audit.list', { action: 'backup.storage' })).map(
        (e) => e.summary,
      )
      expect(texts[0]).toBe(
        'Removed the backup storage and its backup password. Backups already in it are left there.',
      )
      // Set up again without a password, the new backup is a plain one, and the old one stays.
      expect(await c.ok('backup.state')).toMatchObject({
        storage: null,
        secretUpdatedAt: null,
        passwordUpdatedAt: null,
        last: null,
      })
      // Nor is the key kept that opens the photos sent with that password.
      const db = serverDb(s)
      expect(db.query("SELECT name FROM secrets WHERE name LIKE 'backup%'").all()).toEqual([])
      db.close()
      await c.ok('backup.saveSchedule', { every: 24, keep: 1 })
      await c.ok('backup.saveStorage', where(s3, { secretAccessKey: 's3-secret-value' }))
      const plain = await c.ok('backup.now')
      expect(plain.name).toEndWith('.tar')
      expect([...s3.objects.keys()].filter((k) => k.endsWith('.age'))).toEqual([old.name])
    } finally {
      await s.stop()
      void s3.stop()
    }
  })

  test('an encrypted backup restored from Settings with no password saved says none is saved', async () => {
    const s3 = startS3()
    const s = await startServer()
    try {
      const c = await signIn(s, 'full', 'Owner')
      await c.ok(
        'backup.saveStorage',
        where(s3, { secretAccessKey: 's3-secret-value', password: 'correct horse battery' }),
      )
      const enc = await c.ok('backup.now')
      await c.ok('backup.removePassword')
      expect(await c.err('backup.restore', { name: enc.name })).toBe(
        '400 This backup is encrypted. Enter its password.',
      )
    } finally {
      await s.stop()
      void s3.stop()
    }
  })

  test('an endpoint that is a web page, not storage, says so instead of showing the page', async () => {
    const page = '<!doctype html><html><body>Sign in</body></html>'
    let status = 200
    const web = Bun.serve({
      port: 0,
      fetch: () => new Response(page, { status, headers: { 'content-type': 'text/html' } }),
    })
    const s = await startServer()
    try {
      const c = await signIn(s, 'full', 'Owner')
      const typed = {
        endpoint: `http://127.0.0.1:${web.port}`,
        bucket: 'b',
        region: '',
        prefix: '',
        accessKeyId: 'a',
        secretAccessKey: 'b',
      }
      for (status of [200, 404, 405])
        expect(await c.err('backup.test', typed)).toBe(
          '400 The endpoint did not answer as S3 storage does. Check it.',
        )
    } finally {
      await s.stop()
      void web.stop(true)
    }
  })

  test('storage whose key may not write, read, list or delete is not saved, and says what it needs; every backup there is listed', async () => {
    const s3 = startS3()
    const s = await startServer()
    try {
      const c = await signIn(s, 'full', 'Owner')
      const storage = where(s3, { secretAccessKey: 's3-secret-value' })
      for (const deny of ['write', 'read', 'list', 'delete'] as const) {
        s3.state.deny = deny
        expect(await c.err('backup.saveStorage', storage), deny).toBe(
          '400 Access denied. Give the key permission to read, write, list and delete.',
        )
      }
      s3.state.deny = null
      expect((await c.ok('backup.state')).storage).toBeNull()
      await c.ok('backup.saveStorage', storage)
      expect([...s3.objects.keys()], 'the test file is gone').toEqual([])
      // Many backups come from the storage in pages: Settings lists them all, newest first.
      const names = [1, 2, 3, 4, 5].map((day) => `wingpost-2026010${day}-000000.tar`)
      for (const name of names) s3.objects.set(name, new Uint8Array([1]))
      const { backups } = await c.ok('backup.state')
      expect(backups.map((b: any) => b.name)).toEqual(names.toReversed())
    } finally {
      await s.stop()
      void s3.stop()
    }
  })

  test('storage that refuses says why, in its own words or in plain ones', async () => {
    const s3 = startS3()
    const s = await startServer()
    try {
      const c = await signIn(s, 'full', 'Owner')
      await c.ok('backup.saveStorage', where(s3, { secretAccessKey: 's3-secret-value' }))
      s3.state.fail = 100
      expect(await c.err('backup.now')).toBe('400 The storage answered InternalError.')
      s3.state.fail = 0
      // Why it refused: a full free plan (Backblaze) is no fault of the key.
      for (const [code, words, said] of [
        [
          'AccessDenied',
          'Cannot upload files, storage cap exceeded.',
          'The storage refused: Cannot upload files, storage cap exceeded. If its key is the reason, let it read, write, list and delete.',
        ],
        [
          'AccessDenied',
          'Access Denied.',
          'Access denied. Give the key permission to read, write, list and delete.',
        ],
        [
          'RequestTimeTooSkewed',
          'The difference between the request time and the current time is too large.',
          'This server’s clock is wrong. Set its time, then try again.',
        ],
      ]) {
        s3.state.refuse = [code, words]
        expect(await c.err('backup.now')).toBe(`400 ${said}`)
      }
    } finally {
      await s.stop()
      void s3.stop()
    }
  })

  test('a restore whose download stops answering gives up as a backup does, and changes nothing', async () => {
    const s3 = startS3()
    // Storage that stops answering is given 5 × 400 ms.
    const s = await startServer({ env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '400' } })
    try {
      const c = await signIn(s, 'full', 'Owner')
      await c.ok('backup.saveStorage', where(s3, { secretAccessKey: 's3-secret-value' }))
      const b = await c.ok('backup.now')
      // The check that it is there answers (in 1 s), then the download stalls.
      s3.state.slowMs = 1000
      const before = s3.state.requests
      const t0 = Date.now()
      const restoring = c.call('backup.restore', { name: b.name })
      await until(async () => s3.state.requests > before, 5000, 1)
      s3.state.slowMs = 10 * 60_000
      const r = await restoring
      expect(r.error?.message).toBe('The backup storage stopped answering. Nothing was changed.')
      expect(Date.now() - t0).toBeLessThan(9000)
      s3.state.slowMs = 0
      expect((await c.ok('state')).counts).toBeDefined()
    } finally {
      await s.stop(true)
      void s3.stop()
    }
  })

  test('an encrypted backup whose download stops answering says so, not that it is damaged', async () => {
    const s3 = startS3()
    // Storage that stops answering is given 5 × 400 ms.
    const s = await startServer({ env: { WINGPOST_UPSTREAM_TIMEOUT_MS: '400' } })
    try {
      const c = await signIn(s, 'full', 'Owner')
      await c.ok(
        'backup.saveStorage',
        where(s3, { secretAccessKey: 's3-secret-value', password: 'correct horse battery' }),
      )
      const b = await c.ok('backup.now')
      // The check that it is there answers (in 1 s), then the download stalls.
      s3.state.slowMs = 1000
      const before = s3.state.requests
      const t0 = Date.now()
      const restoring = c.call('backup.restore', { name: b.name })
      await until(async () => s3.state.requests > before, 5000, 1)
      s3.state.slowMs = 10 * 60_000
      const r = await restoring
      expect(r.error?.message).toBe('The backup storage stopped answering. Nothing was changed.')
      expect(Date.now() - t0).toBeLessThan(9000)
      s3.state.slowMs = 0
      expect((await c.ok('state')).counts).toBeDefined()
    } finally {
      await s.stop(true)
      void s3.stop()
    }
  })
})

describe('an export made while things change', () => {
  const tarCat = (file: string, name: string) =>
    Bun.spawnSync(['tar', '-xOf', basename(file), name], { cwd: dirname(file) }).stdout.toString()
  let s: Server
  beforeAll(async () => {
    s = await startServer({})
  })
  afterAll(async () => {
    await s.stop()
  })

  test('drafts edited on another device while an export is made are each in it once, and no other post goes missing', async () => {
    const c = await signIn(s, 'full', 'Owner')
    const n = 20_000
    const db = serverDb(s)
    const now = Date.now()
    db.transaction(() => {
      for (let i = 0; i < n; i++) {
        const at = now - (n - i) * 60_000
        db.run(
          `INSERT INTO posts (id, status, text, thread, attempts, created_at, updated_at)
           VALUES (?, 'draft', ?, '[]', 0, ?, ?)`,
          [`d${String(i).padStart(5, '0')}`, `Draft ${i}`, at, at],
        )
      }
    })()
    db.close()
    // Another device keeps editing the oldest drafts while the export is made.
    const done = new AbortController()
    let edited = 0
    const other = (async () => {
      while (!done.signal.aborted && edited < 2000) {
        const id = `d${String(edited).padStart(5, '0')}`
        await c.ok('posts.save', {
          id,
          channels: [],
          text: `Draft ${edited} edited`,
          action: 'draft',
        })
        edited++
      }
    })()
    const file = join(tmp('wp-ex'), 'export.tar')
    await Bun.write(file, await c.fetch('api/export'))
    done.abort()
    await other
    expect(edited).toBeGreaterThan(0)
    const ids: string[] = JSON.parse(tarCat(file, 'export.json')).posts.map((p: any) => p.id)
    const counts = new Map<string, number>()
    for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1)
    const twice = [...counts].filter(([, k]) => k > 1).map(([id]) => id)
    const missing = Array.from({ length: n }, (_, i) => `d${String(i).padStart(5, '0')}`).filter(
      (id) => !counts.has(id),
    )
    expect({ twice: twice.length, missing: missing.length }).toEqual({ twice: 0, missing: 0 })
  })
})

const KEY = { secretAccessKey: 's3-secret-value' }

describe('backup storage errors in plain words', () => {
  test('a mistyped endpoint host, or https to storage that only speaks http, says what is wrong', async () => {
    const s3 = startS3()
    const s = await startServer()
    try {
      const c = await signIn(s, 'full', 'Owner')
      // A typo in the host name.
      const typo = await c.err(
        'backup.test',
        storageOf(s3, { ...KEY, endpoint: 'http://wingpost-s3.invalid' }),
      )
      // https for a MinIO on plain http.
      const tls = await c.err(
        'backup.test',
        storageOf(s3, { ...KEY, endpoint: s3.endpoint.replace('http:', 'https:') }),
      )
      // Backblaze shows the endpoint without https://: it is added.
      const bare = await c.err(
        'backup.test',
        storageOf(s3, { ...KEY, endpoint: s3.endpoint.replace('http://', '') }),
      )
      expect(bare).toBe(tls)
      expect([typo, tls]).toEqual([
        '400 Could not find the endpoint’s host. Check the endpoint.',
        '400 Could not open a secure connection. Check the endpoint, and whether it starts with http:// or https://.',
      ])
    } finally {
      await s.stop()
      void s3.stop()
    }
  })
})

describe('restoring a backup that is not whole', () => {
  test('a damaged backup in storage is named in the message, not a temporary file', async () => {
    const s3 = startS3()
    const s = await startServer()
    try {
      const c = await signIn(s, 'full', 'Owner')
      await c.ok('backup.saveStorage', storageOf(s3, KEY))
      // Not a backup at all, and a tar with no database in it (an export uploaded by mistake).
      const junk = 'wingpost-20260101-000000.tar'
      const noDb = 'wingpost-20260102-000000.tar'
      s3.objects.set(junk, new TextEncoder().encode('not a backup at all'))
      s3.objects.set(
        noDb,
        new Uint8Array(
          await writeTar([
            { name: 'export.json', data: new TextEncoder().encode('{}') },
          ]).arrayBuffer(),
        ),
      )
      for (const name of [junk, noDb]) {
        const msg = await c.err('backup.restore', { name })
        expect(msg).toContain(name)
        expect(msg).not.toContain('.open-')
      }
      await s.stop()
      // The command line restores by name the same way.
      const r = await runCli(s.dataDir, 'restore', junk, '--yes')
      expect(r.code).not.toBe(0)
      expect(r.err).toContain(junk)
      expect(r.err).not.toContain('.open-')
    } finally {
      await s.stop()
      void s3.stop()
    }
  })
})
