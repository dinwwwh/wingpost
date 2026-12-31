import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { createCipheriv, randomBytes } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'

import { version } from '../package.json'
import {
  BIN,
  connectDiscord,
  connectMastodon,
  mcpClient,
  mp4,
  photo,
  runCli,
  signIn,
  signInOn,
  startServer,
  tmp,
  until,
  waitForPost,
  X_KEYS,
} from './harness'
import { startS3, startUpstream } from './upstream'

const ROOT = resolve(import.meta.dir, '..')
const sql = (f: string) => readFileSync(join(ROOT, f), 'utf8')

/** Rollback runs with the older version: here this one stands in, with the folder made newer. */
function rollbackFromNewer(dir: string) {
  const db = new Database(join(dir, 'wingpost.sqlite'))
  db.exec("INSERT INTO _migrations VALUES ('app:9999_future', 1)")
  db.close()
  return runCli(dir, 'rollback')
}

/** A data folder as the first release left it: only the first core and app migrations. */
function firstReleaseFolder() {
  const dir = tmp('wp-old')
  const db = new Database(join(dir, 'wingpost.sqlite'))
  db.exec(sql('src/core/drizzle/0000_init.sql'))
  db.exec(sql('src/app/drizzle/0000_init.sql'))
  db.exec('CREATE TABLE _migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)')
  db.exec("INSERT INTO _migrations VALUES ('core:0000_init', 1), ('app:0000_init', 1)")
  db.exec(`INSERT INTO posts (id, status, text, created_at, updated_at)
           VALUES ('p1', 'published', 'Old post', 1, 1)`)
  db.exec(
    `INSERT INTO post_targets (post_id, channel_id, status) VALUES ('p1', 'bluesky', 'published')`,
  )
  db.exec(
    `INSERT INTO metrics (post_id, channel_id, likes, fetched_at) VALUES ('p1', 'bluesky', 7, 1)`,
  )
  // Left behind by a deleted post: there was no foreign key on metrics then.
  db.exec(`INSERT INTO metrics (post_id, channel_id, likes, fetched_at) VALUES ('gone', 'x', 1, 1)`)
  // A device still signed in, and one signed out (kept back then, marked revoked).
  db.exec(`INSERT INTO sessions (id, token_hash, scope, name, created_at, last_seen_at, revoked_at)
           VALUES ('s1', 'h1', 'full', 'Laptop', 1, 1, NULL), ('s2', 'h2', 'read', 'Old phone', 1, 1, 5)`)
  db.close()
  return dir
}

/** How releases before plain secrets stored a value: AES-256-GCM with secret.key (iv, tag, body). */
function seal(key: Buffer, value: unknown) {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), body])
}

describe('upgrading', () => {
  test('keys saved by the first release still work and are never shown; rollback still can read them', async () => {
    const dir = firstReleaseFolder()
    const key = randomBytes(32)
    writeFileSync(join(dir, 'secret.key'), key.toString('base64') + '\n', { mode: 0o600 })
    const db = new Database(join(dir, 'wingpost.sqlite'))
    const put = db.query('INSERT INTO secrets (name, value, updated_at) VALUES (?, ?, 1)')
    put.run(
      'channel:bluesky:keys',
      seal(key, { handle: 'old.bsky.social', appPassword: 'old-app-pass' }),
    )
    // Sealed with another server's key: it could not be read before either, so it is dropped.
    put.run('channel:x:keys', seal(randomBytes(32), { apiKey: 'lost' }))
    db.close()

    const s = await startServer({ dataDir: dir })
    const c = await signIn(s)
    const bsky = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'bluesky')
    expect(bsky.fields.find((f: any) => f.key === 'appPassword').set).toBe(true)
    expect(JSON.stringify(await c.ok('channels.list'))).not.toContain('old-app-pass')
    await s.stop()

    const after = new Database(join(dir, 'wingpost.sqlite'))
    expect(after.query('SELECT name, value FROM secrets').all()).toEqual([
      {
        name: 'channel:bluesky:keys',
        value: '{"handle":"old.bsky.social","appPassword":"old-app-pass"}',
      },
    ])
    after.close()
    expect(existsSync(join(dir, 'secret.key'))).toBe(false)
    expect(readFileSync(join(dir, 'backups', 'secret.key'), 'utf8').trim()).toBe(
      key.toString('base64'),
    )
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(join(dir, 'wingpost.sqlite')).mode & 0o777).toBe(0o600)

    // Rolling back to a version that seals secrets puts the key back next to the old database.
    expect((await rollbackFromNewer(dir)).code).toBe(0)
    expect(readFileSync(join(dir, 'secret.key'), 'utf8').trim()).toBe(key.toString('base64'))
  })

  test('a channel from before several accounts keeps its keys, posts and stats, and X asks for its new sign-in', async () => {
    const dir = firstReleaseFolder()
    const key = randomBytes(32)
    writeFileSync(join(dir, 'secret.key'), key.toString('base64') + '\n', { mode: 0o600 })
    const db = new Database(join(dir, 'wingpost.sqlite'))
    const put = db.query('INSERT INTO secrets (name, value, updated_at) VALUES (?, ?, 1)')
    put.run(
      'channel:x:keys',
      seal(key, { apiKey: 'ck', apiSecret: 'cs', accessToken: 'at', accessSecret: 'ats' }),
    )
    put.run('channel:x:token', seal(key, { userId: '42', username: 'me_x' }))
    put.run('channel:facebook:keys', seal(key, { appId: '123', appSecret: 'fb-secret' }))
    db.exec(`INSERT INTO channels (id, enabled, status, account_name, account_handle, updated_at)
             VALUES ('x', 1, 'ok', 'Me on X', '@me_x', 1), ('facebook', 1, 'need', NULL, NULL, 1),
                    ('mastodon', 0, 'off', NULL, NULL, 1)`)
    db.close()

    const up = startUpstream()
    const s = await startServer({ dataDir: dir, upstream: up.url })
    try {
      const c = await signIn(s)
      const list = await c.ok<any[]>('channels.list')
      // Never set up: no longer listed. Bluesky stays, for its old post and stats.
      expect(list.map((x) => [x.id, x.platform, x.app?.id ?? null])).toEqual([
        ['x', 'x', 'x'],
        ['facebook', 'facebook', 'facebook'],
        ['bluesky', 'bluesky', null],
      ])
      // X ended the sign-in it used: its old keys are gone, and it says what to do.
      const x = list.find((ch) => ch.id === 'x')
      expect(x).toMatchObject({ status: 'expired', name: 'X', connected: false })
      expect(x.fields.map((f: any) => [f.key, f.set])).toEqual([
        ['clientId', false],
        ['clientSecret', false],
      ])
      expect(x.lastError).toContain('paste its Client ID and Client Secret and connect')
      const early = await c.ok('posts.save', { channels: ['x'], text: 'Hi', action: 'now' })
      expect((await waitForPost(c, early.id, 'failed')).targets[0].error).toBe(
        'Connect your X account first',
      )
      await c.ok('channels.saveKeys', { id: 'x', keys: X_KEYS })
      await signInOn(c, 'x')
      expect((await c.ok('channels.test', { id: 'x' })).ok).toBe(true)
      expect(list.find((ch) => ch.id === 'facebook').fields[0]).toMatchObject({
        key: 'appId',
        app: true,
        value: '123',
      })
      expect((await c.ok('posts.get', { id: 'p1' })).channels).toEqual(['bluesky'])
      expect(JSON.stringify(list)).not.toContain('fb-secret')
    } finally {
      await s.stop()
      void up.stop()
    }
    const after = new Database(join(dir, 'wingpost.sqlite'))
    expect(after.query('SELECT name, value FROM secrets ORDER BY name').all()).toEqual([
      { name: 'app:facebook:keys', value: '{"appId":"123","appSecret":"fb-secret"}' },
      { name: 'app:x:keys', value: '{"clientId":"x-id","clientSecret":"x-secret"}' },
      { name: 'channel:x:token', value: expect.stringContaining('"username":"me_x"') },
    ])
    after.close()
  })

  test.each(['as tested', 'never tested'])(
    'a Mastodon account whose access token was pasted stays connected (%s)',
    async (was) => {
      const up = startUpstream()
      const first = await startServer({ upstream: up.url })
      await connectMastodon(await signIn(first))
      await first.stop()
      // As the version before kept it: the token beside the server, not in the sign-in.
      const db = new Database(join(first.dataDir, 'wingpost.sqlite'))
      db.exec(`UPDATE secrets SET value = json_set(value, '$.token', 'masto-token') WHERE name = 'channel:mastodon:keys';
             UPDATE secrets SET value = json_remove(value, '$.access') WHERE name = 'channel:mastodon:token';
             DELETE FROM _migrations WHERE id = 'app:0046_mastodon_sign_in'`)
      if (was === 'never tested')
        db.exec("DELETE FROM secrets WHERE name = 'channel:mastodon:token'")
      db.close()
      const s = await startServer({ dataDir: first.dataDir, upstream: up.url })
      try {
        const c = await signIn(s)
        expect((await c.ok<any[]>('channels.list'))[0]).toMatchObject({
          status: 'ok',
          connected: true,
        })
        const p = await c.ok('posts.save', { channels: ['mastodon'], text: 'Hi', action: 'now' })
        await waitForPost(c, p.id, 'published')
      } finally {
        await s.stop()
        void up.stop()
      }
    },
  )

  test('an old data folder upgrades in place, keeps its data and a copy from before', async () => {
    const dir = firstReleaseFolder()
    const s = await startServer({ dataDir: dir })
    const c = await signIn(s)
    const p = await c.ok('posts.get', { id: 'p1' })
    expect(p.text).toBe('Old post')
    // Times stored as epoch ms come back as the same instant.
    expect(p.createdAt).toEqual(new Date(1))
    await s.stop()

    expect(readdirSync(join(dir, 'backups')).some((f) => f.startsWith('pre-migrate-'))).toBe(true)
    const db = new Database(join(dir, 'wingpost.sqlite'))
    db.exec('PRAGMA foreign_keys = ON')
    const ids = db
      .query<{ id: string }, []>('SELECT id FROM _migrations')
      .all()
      .map((r) => r.id)
    expect(ids).toContain('app:0002_metrics_post_fk')
    // The orphan is gone, the real row stayed, and deleting a post now removes its metrics.
    expect(db.query('SELECT post_id, likes FROM metrics').all()).toEqual([
      { post_id: 'p1', likes: 7 },
    ])
    // The signed-out device is gone; the signed-in one stays.
    expect(db.query('SELECT id FROM sessions WHERE id IN (?, ?)').all('s1', 's2')).toEqual([
      { id: 's1' },
    ])
    db.exec("DELETE FROM posts WHERE id = 'p1'")
    expect(db.query('SELECT count(*) AS n FROM metrics').get()).toEqual({ n: 0 })
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
    db.close()
  })

  test('a failed upgrade changes nothing and says which version to run again', async () => {
    const dir = firstReleaseFolder()
    const file = join(dir, 'wingpost.sqlite')
    const db = new Database(file)
    db.exec(
      "CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO _meta VALUES ('version', '0.0.9')",
    )
    // Something in the way of a later migration makes it fail halfway through the upgrade.
    db.exec('CREATE TABLE `__new_metrics` (x)')
    const before = () => db.query('SELECT id FROM _migrations ORDER BY id').all()
    const rows = before()
    const cols = () => db.query("SELECT name FROM pragma_table_info('post_targets')").all()
    const colsBefore = cols()
    // The copy an earlier upgrade kept for rollback.
    mkdirSync(join(dir, 'backups'))
    writeFileSync(join(dir, 'backups', 'pre-migrate-1.sqlite'), 'the copy from before')

    const r = await runCli(dir, 'migrate')
    expect(r.code).toBe(1)
    expect(r.err).toContain('Could not upgrade the database to Wingpost')
    expect(r.err).toContain('Nothing was changed')
    expect(r.err).toContain('ghcr.io/dinwwwh/wingpost:0.0.9')
    // Every migration of this upgrade was rolled back, including the ones before the failing one.
    expect(before()).toEqual(rows)
    expect(cols()).toEqual(colsBefore)
    expect(db.query("SELECT value FROM _meta WHERE key = 'version'").get()).toEqual({
      value: '0.0.9',
    })
    db.close()
    // Nothing changed, so rollback still goes to the copy from before the earlier upgrade.
    expect(readdirSync(join(dir, 'backups'))).toEqual(['pre-migrate-1.sqlite'])
  })

  test('backup storage keys set up after the upgrade survive a rollback and the next start', async () => {
    const dir = firstReleaseFolder()
    const key = randomBytes(32)
    writeFileSync(join(dir, 'secret.key'), key.toString('base64') + '\n', { mode: 0o600 })
    const s3 = startS3()
    let s = await startServer({ dataDir: dir })
    let c = await signIn(s)
    await c.ok('backup.saveStorage', {
      endpoint: s3.endpoint,
      bucket: s3.bucket,
      region: '',
      prefix: '',
      accessKeyId: s3.accessKeyId,
      secretAccessKey: 's3-secret-value',
      password: 'correct horse battery',
    })
    await s.stop()
    expect((await rollbackFromNewer(dir)).code).toBe(0)

    // Upgraded again: the database from before plain secrets gets today's backup setup.
    s = await startServer({ dataDir: dir })
    c = await signIn(s)
    const st = await c.ok('backup.state')
    expect(st.secretUpdatedAt).toBeTruthy()
    expect(st.passwordUpdatedAt).toBeTruthy()
    const made = await c.ok<{ name: string }>('backup.now')
    expect(made.name).toEndWith('.tar.age')
    await s.stop()
    void s3.stop()
  })

  test('restoring a first-release backup keeps which device made each agent token, so signing that device out still ends them', async () => {
    const old = firstReleaseFolder()
    writeFileSync(join(old, 'secret.key'), randomBytes(32).toString('base64'))
    Bun.spawnSync(['tar', '-cf', 'old.tar', 'wingpost.sqlite', 'secret.key'], { cwd: old })
    const dir = tmp('wp-now')
    let s = await startServer({ dataDir: dir })
    const phone = await signIn(s, 'write', 'Phone')
    const { token } = await phone.ok('tokens.create', { name: 'On the phone', scope: 'write' })
    await s.stop()
    expect((await runCli(dir, 'restore', join(old, 'old.tar'), '--yes')).code).toBe(0)
    // Copies of the database hold every saved key: for the owner only.
    const backups = join(dir, 'backups')
    for (const f of [
      backups,
      join(dir, 'wingpost.sqlite'),
      join(dir, 'secret.key'),
      ...readdirSync(backups)
        .filter((f) => f.endsWith('.sqlite'))
        .map((f) => join(backups, f)),
    ])
      expect([f, statSync(f).mode & 0o077]).toEqual([f, 0])
    // Whoever was signed in when the backup was made is not signed in here.
    const db = new Database(join(dir, 'wingpost.sqlite'))
    expect(db.query('SELECT id FROM sessions').all()).toEqual([])
    db.close()
    s = await startServer({ dataDir: dir })
    try {
      expect((await mcpClient(s.base, token)('ping')).status).toBe(200)
      // The phone is lost.
      const desk = await signIn(s, 'full', 'Desk')
      await desk.ok('access.revokeOthers')
      expect((await mcpClient(s.base, token)('ping')).status).toBe(401)
      // The next start leaves it at that: the phone stays out, and the restore is noted once.
      await s.stop()
      s = await startServer({ dataDir: dir })
      expect((await mcpClient(s.base, token)('ping')).status).toBe(401)
      const log = await (await signIn(s)).ok<{ summary: string }[]>('audit.list', {})
      expect(log.filter((e) => e.summary.startsWith('Restored '))).toHaveLength(1)
    } finally {
      await s.stop()
    }
  })

  test('rollback puts back the database from before the upgrade; who is signed out stays out', async () => {
    const dir = firstReleaseFolder()
    const s = await startServer({ dataDir: dir })
    const c = await signIn(s)
    const later = await c.ok('posts.save', {
      channels: [],
      text: 'Written after the upgrade',
      action: 'draft',
    })
    await s.stop()
    // The old laptop is lost after the upgrade: everyone is signed out.
    expect((await runCli(dir, 'reset-access', '--yes')).code).toBe(0)
    // The upgrade kept one copy of the old database.
    expect(
      readdirSync(join(dir, 'backups')).filter((f) => f.startsWith('pre-migrate-')).length,
    ).toBe(1)

    // This version opens the folder as it is: there is nothing to undo, and the old copy stays.
    const none = await runCli(dir, 'rollback', '--yes')
    expect(none.code).not.toBe(0)
    expect(none.err).toContain('already opens this data folder: there is no upgrade to undo.')

    // Pretend this version is older than the folder: a newer one upgraded it.
    const file = join(dir, 'wingpost.sqlite')
    const db = new Database(file)
    db.exec("INSERT INTO _migrations VALUES ('app:9999_future', 1)")
    db.exec("UPDATE _meta SET value = '9.9.9' WHERE key = 'version'")
    db.close()
    const refused = await runCli(dir, 'migrate')
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('upgraded by Wingpost 9.9.9')
    // Outside Docker it names this binary and this folder.
    expect(refused.err).toContain(`run: wingpost rollback --data ${dir}.`)

    // If the copy cannot be made (here a folder is in its way; a full disk does the same),
    // the current database stays where it is.
    const before = readFileSync(file)
    mkdirSync(`${file}.rollback`)
    expect((await runCli(dir, 'rollback')).code).not.toBe(0)
    expect(readFileSync(file).equals(before)).toBe(true)
    rmSync(`${file}.rollback`, { recursive: true })

    // A restore asked for in Settings that still waits for the start: the rollback replaces it.
    const pending = join(dir, 'backups', 'restore-pending.tar')
    writeFileSync(pending, 'a backup')
    const rb = await runCli(dir, 'rollback')
    expect(rb.code).toBe(0)
    expect(existsSync(pending)).toBe(false)
    // The copy is used up: the next upgrade makes its own.
    expect(readdirSync(join(dir, 'backups')).some((f) => f.startsWith('pre-migrate-'))).toBe(false)
    expect(rb.out).toContain('Put back the database from')
    expect(rb.out).toContain('pre-rollback-')
    expect(readdirSync(join(dir, 'backups')).some((f) => f.startsWith('pre-rollback-'))).toBe(true)
    // The copy still had the laptop signed in; it is not signed in again.
    const back = new Database(file)
    expect(back.query("SELECT id FROM sessions WHERE id = 's1'").all()).toEqual([])
    back.close()
    // It opens again: the old data is there, what was written after the upgrade is not.
    const s2 = await startServer({ dataDir: dir })
    const c2 = await signIn(s2)
    expect((await c2.ok('posts.get', { id: 'p1' })).text).toBe('Old post')
    expect((await c2.call('posts.get', { id: later.id })).status).toBe(404)
    const log = await c2.ok<{ summary: string }[]>('audit.list', {})
    expect(log.map((e) => e.summary).join('\n')).toMatch(
      /Restored the database from before the upgrade \(\d{4}-\d\d-\d\d \d\d:\d\d UTC\) from the command line\./,
    )
    await s2.stop()
  })

  test('a post that went out after the upgrade is not posted again after a rollback, and comments read since stay', async () => {
    const up = startUpstream()
    let s = await startServer({ upstream: up.url })
    const dir = s.dataDir
    let c = await signIn(s)
    await connectDiscord(c)
    const post = await c.ok('posts.save', {
      channels: ['discord'],
      text: 'Planned before the upgrade',
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 86400_000),
    })
    await s.stop()
    const file = join(dir, 'wingpost.sqlite')
    mkdirSync(join(dir, 'backups'), { recursive: true })
    copyFileSync(file, join(dir, 'backups', `pre-migrate-${Date.now()}.sqlite`))

    s = await startServer({ dataDir: dir, upstream: up.url })
    c = await signIn(s)
    await c.ok('posts.save', {
      id: post.id,
      channels: ['discord'],
      text: 'Planned before the upgrade',
      action: 'now',
    })
    const { targets } = await waitForPost(c, post.id, 'published')
    await s.stop()
    // The newer version keeps more about each thing than the older one knows of.
    const db = new Database(file)
    db.exec(`INSERT INTO inbox (id, channel_id, remote_id, thread_key, author_name, text, created_at)
             VALUES ('i1', 'discord', 'r1', 'k1', 'Ana', 'Lovely!', 1)`)
    for (const t of ['inbox', 'metrics', 'followers', 'secrets', 'settings', 'push_subs'])
      db.exec(`ALTER TABLE ${t} ADD COLUMN newer TEXT NOT NULL DEFAULT 'x'`)
    db.close()
    expect((await rollbackFromNewer(dir)).code).toBe(0)

    s = await startServer({ dataDir: dir, upstream: up.url })
    try {
      c = await signIn(s)
      const back = await c.ok('posts.get', { id: post.id })
      expect(back.status).toBe('published')
      expect(back.targets[0].url).toBe(targets[0].url)
      expect(JSON.stringify(await c.ok('inbox.threads', {}))).toContain('Lovely!')
    } finally {
      await s.stop()
      void up.stop()
    }
  })

  test('a rollback cut off right after it put the old database back still keeps out who is signed out', async () => {
    const dir = firstReleaseFolder()
    await (await startServer({ dataDir: dir })).stop()
    expect((await runCli(dir, 'reset-access', '--yes')).code).toBe(0)
    const file = join(dir, 'wingpost.sqlite')
    const db = new Database(file)
    db.exec("INSERT INTO _migrations VALUES ('app:9999_future', 1)")
    db.close()
    const p = Bun.spawn([...BIN, 'rollback', '--yes', '--data', dir], {
      env: process.env,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    })
    // It kept the current one, and the old one made ready beside it has moved into its place.
    const backups = join(dir, 'backups')
    await until(
      async () =>
        readdirSync(backups).some((f) => f.startsWith('pre-rollback-')) &&
        !existsSync(`${file}.rollback`),
      20_000,
      0,
    )
    p.kill('SIGKILL')
    await p.exited
    const s = await startServer({ dataDir: dir })
    try {
      const c = await signIn(s, 'full', 'Me')
      const devices = (await c.ok<any[]>('access.sessions')).map((x) => x.name)
      expect(devices).toEqual(['Me'])
    } finally {
      await s.stop()
    }
  })

  test('files from before the upgrade get the same checks as new ones', async () => {
    const dir = firstReleaseFolder()
    const logo = photo(40, 40, true)
    const clip = mp4(300) // 5 minutes
    mkdirSync(join(dir, 'media', '2026-01'), { recursive: true })
    writeFileSync(join(dir, 'media/2026-01/old-logo.png'), logo)
    writeFileSync(join(dir, 'media/2026-01/old-clip.mp4'), clip)
    const db = new Database(join(dir, 'wingpost.sqlite'))
    db.exec(`INSERT INTO media (id, name, kind, mime, size, width, height, alt, file_key, created_at) VALUES
      ('m1', 'logo.png', 'image', 'image/png', ${logo.length}, 40, 40, 'Logo', '2026-01/old-logo.png', 1),
      ('m2', 'clip.mp4', 'video', 'video/mp4', ${clip.length}, NULL, NULL, '', '2026-01/old-clip.mp4', 1)`)
    db.close()
    const up = startUpstream()
    const s = await startServer({ upstream: up.url, dataDir: dir })
    try {
      const c = await signIn(s)
      // Measured once, soon after the first start.
      const items = await until(async () => {
        const { items } = await c.ok('media.list')
        return items.find((m: any) => m.id === 'm2')?.seconds && items
      })
      expect(items.find((m: any) => m.id === 'm1').seeThrough).toBe(true)
      expect(items.find((m: any) => m.id === 'm2').seconds).toBe(300)
    } finally {
      await s.stop()
      void up.stop()
    }
  })

  test('a data folder from a newer Wingpost is refused, unchanged', async () => {
    const dir = tmp('wp-new')
    expect((await runCli(dir, 'migrate')).code).toBe(0)
    const file = join(dir, 'wingpost.sqlite')
    const db = new Database(file)
    db.exec("INSERT INTO _migrations VALUES ('app:9999_future', 1)")
    const rows = () => db.query('SELECT id FROM _migrations ORDER BY id').all()
    const before = rows()

    const r = await runCli(dir, 'migrate')
    expect(r.code).toBe(1)
    expect(r.out + r.err).toContain('upgraded by a newer Wingpost (app:9999_future)')
    expect(rows()).toEqual(before)
    db.close()
  })
})

test('the README, the docs and compose.yaml pin the current version', () => {
  for (const f of ['compose.yaml', 'README.md', 'docs/server.md']) {
    const tags = [...sql(f).matchAll(/ghcr\.io\/dinwwwh\/wingpost:(\d[\w.-]*)/g)].map((m) => m[1])
    expect(tags.length).toBeGreaterThan(0)
    expect(tags.filter((t) => t !== version)).toEqual([])
  }
})
