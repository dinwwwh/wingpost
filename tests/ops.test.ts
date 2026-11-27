import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

import { indexTar, type TarSource, tarStream } from '../src/core/tar'
import {
  client,
  connectAll,
  freePort,
  listFiles,
  pty,
  runCli,
  signIn,
  startServer,
  tmp,
  until,
  uploadPng,
  waitFor,
} from './harness'
import { startS3, startUpstream } from './upstream'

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
const DATA_TOP = new Set([
  'wingpost.sqlite',
  'wingpost.sqlite-wal',
  'wingpost.sqlite-shm',
  'media',
  'backups',
  'logs',
])

describe('one data folder', () => {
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
    expect((await c.call('backup.now')).status).toBe(400)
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
    expect((await c.ok('backup.state')).storage).toBe(null)
    const saved = await c.ok('backup.saveStorage', storage)
    expect(saved.storage.prefix).toBe('wingpost/')
    expect(saved.secretUpdatedAt).not.toBe(null)
    expect(saved.passwordUpdatedAt).toBe(null)
    expect([...s3.objects.keys()]).toEqual([]) // the test file is cleaned up
    expect((await c.ok('backup.test')).ok).toBe(true)

    // Without a password: a plain tar of the database and media.
    const plain = await c.ok('backup.now')
    expect(plain.name).toMatch(/^wingpost-\d{8}-\d{6}\.tar$/)
    const plainFile = join(tmp('wp-s3'), plain.name)
    await Bun.write(plainFile, s3.objects.get(`wingpost/${plain.name}`)!)
    expect(tarList(plainFile).toSorted()).toEqual(['wingpost.sqlite', m.path as string].toSorted())
    expect(tarCat(plainFile, m.path).length).toBeGreaterThan(0)

    // With a password: encrypted on the way out (age format), and the password is never shown.
    await c.ok('backup.saveStorage', {
      ...storage,
      secretAccessKey: '',
      password: 'correct horse battery',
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

    // A failed backup is kept and shown everywhere until one works again.
    s3.state.fail = 100
    expect((await c.call('backup.now')).status).toBe(400)
    st = await c.ok('backup.state')
    expect(st.error.message).toContain('InternalError')
    expect(st.last.name).toBe(enc.name)
    expect((await c.ok('state')).backupFailing.lastAt).toEqual(st.last.at)
    s3.state.fail = 0

    // Keeping the last 1 deletes older backups after the next one.
    await c.ok('backup.saveSchedule', { every: 24, keep: 1 })
    await Bun.sleep(1100)
    const cliB = await s.cli('backup')
    expect(cliB.code).toBe(0)
    const latest = cliB.out.trim()
    expect([...s3.objects.keys()]).toEqual([`wingpost/${latest}`])
    st = await c.ok('backup.state')
    expect(st.error).toBe(null)
    expect((await c.ok('state')).backupFailing).toBe(null)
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
    expect(tarList(dlFile).toSorted()).toEqual(['wingpost.sqlite', m.path as string].toSorted())

    // Export: readable JSON plus media, never secrets.
    const ex = await c.fetch('api/export')
    expect(ex.status).toBe(200)
    const exFile = join(tmp('wp-ex'), 'export.tar')
    await Bun.write(exFile, ex)
    const json = tarCat(exFile, 'export.json')
    expect(JSON.parse(json).posts.map((p: any) => p.text)).toContain('Kept across restore')
    for (const secret of ['app-pass-1234', 'page-token', 'ats', 'wps_', 'wpt_', 's3-secret-value'])
      expect(json).not.toContain(secret)
    await c.ok('posts.remove', { id: draft.id })
    await s.stop()

    // Restore from storage by name on the same server: the saved password opens it, keys still work.
    const rs = await runCli(s.dataDir, 'restore', latest)
    expect(rs.code).toBe(0)
    expect(readdirSync(join(s.dataDir, 'backups')).filter((f) => f.startsWith('.'))).toEqual([])
    const s2 = await startServer({ upstream: up.url, dataDir: s.dataDir })
    const c2 = await signIn(s2, 'full', 'Again')
    expect((await c2.ok('posts.get', { id: draft.id })).text).toBe('Kept across restore')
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
    t.send('correct horse battery\r')
    await t.see('Restored')
    expect(await t.exit()).toBe(0)
    const s3s = await startServer({ upstream: up.url, dataDir: fresh })
    const c3 = await signIn(s3s, 'full')
    expect((await c3.ok('posts.get', { id: draft.id })).text).toBe('Kept across restore')
    // Keys come along, so nothing needs reconnecting, and they are still never shown.
    const bsky = (await c3.ok<any[]>('channels.list')).find((x) => x.id === 'bluesky')
    expect(bsky.fields.find((f: any) => f.key === 'appPassword').set).toBe(true)
    expect((await c3.ok('channels.test', { id: 'bluesky' })).ok).toBe(true)
    expect((await c3.ok('backup.test')).ok).toBe(true)
    expect(
      JSON.stringify([await c3.ok('channels.list'), await c3.ok('backup.state')]),
    ).not.toContain('s3-secret-value')
    await s3s.stop()

    // A plain file restores without a password.
    const other = tmp('wp-restored-dl')
    expect((await runCli(other, 'restore', plainFile)).code).toBe(0)
    void up.stop()
    void s3.stop()
  }, 60_000)

  test('restore from Settings while running: checked first, then in place after a restart', async () => {
    const s3 = startS3()
    const s = await startServer({})
    const c = await signIn(s, 'full', 'Owner')
    await c.ok('backup.saveStorage', {
      endpoint: s3.endpoint,
      bucket: s3.bucket,
      region: '',
      prefix: '',
      accessKeyId: s3.accessKeyId,
      secretAccessKey: 's3-secret-value',
      password: 'first password!',
    })
    const kept = await c.ok('posts.save', { channels: [], text: 'In the backup', action: 'draft' })
    const b = await c.ok('backup.now')
    const later = await c.ok('posts.save', { channels: [], text: 'After it', action: 'draft' })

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
    await c.ok('backup.saveStorage', {
      endpoint: s3.endpoint,
      bucket: s3.bucket,
      region: '',
      prefix: '',
      accessKeyId: s3.accessKeyId,
      secretAccessKey: '',
      password: 'second password!',
    })
    const wrong = await c.call('backup.restore', { name: b.name })
    expect(JSON.stringify(wrong.error)).toContain('needs a password other than')
    expect(readdirSync(join(s.dataDir, 'backups')).filter((f) => !f.startsWith('pre-'))).toEqual([])

    // With the right password it is staged, the server stops, and the next start puts it in place.
    await c.ok('backup.saveStorage', {
      endpoint: s3.endpoint,
      bucket: s3.bucket,
      region: '',
      prefix: '',
      accessKeyId: s3.accessKeyId,
      secretAccessKey: '',
      password: 'first password!',
    })
    expect((await c.ok('backup.restore', { name: b.name })).ok).toBe(true)
    expect(await s.proc.exited).toBe(0)
    const s2 = await startServer({ dataDir: s.dataDir })
    const c2 = await signIn(s2, 'full', 'Again')
    expect((await c2.ok('posts.get', { id: kept.id })).text).toBe('In the backup')
    expect((await c2.call('posts.get', { id: later.id })).status).toBe(404)
    const texts = (await c2.ok<any[]>('audit.list', {})).map((e) => e.summary)
    expect(texts).toContain(`Restored ${b.name}, asked by Owner.`)
    const left = readdirSync(join(s2.dataDir, 'backups'))
    expect(left.some((f) => f.startsWith('pre-restore-'))).toBe(true)
    expect(left.filter((f) => f.includes('restore-pending') || f.startsWith('.'))).toEqual([])
    await s2.stop()
    void s3.stop()
  }, 60_000)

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
    const r2 = await runCli(dir, 'restore', tricky)
    expect(r2.code).toBe(0)
    expect(r2.out).toContain('pre-restore-')
    expect(listFiles(dir).some((f) => f.includes('planted') || f.includes('escape'))).toBe(false)
    expect(readdirSync(join(dir, '..')).includes('escape.txt')).toBe(false)
    // The replaced database is kept and still opens.
    const kept = r2.out.match(/kept at (\S+\.sqlite)/)![1]
    expect(readFileSync(kept).subarray(0, 15).toString()).toBe('SQLite format 3')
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

  test('migrate and reset-access work from the command line', async () => {
    const dir = tmp('wp-cli')
    expect((await runCli(dir, 'migrate')).out).toContain('Applied: core:0000_init')
    expect((await runCli(dir, 'migrate')).out).toContain('up to date')
    const s = await startServer({ dataDir: dir })
    const c = await signIn(s)
    expect((await c.call('auth.me')).status).toBe(200)
    expect((await s.cli('sessions')).out).toContain('Full')
    await s.cli('reset-access')
    expect((await c.call('auth.me')).data?.actor ?? null).toBeNull()
    await s.stop()
  })
})

describe('served under a sub-path', () => {
  test('everything lives under /wp/ and links use the configured URL', async () => {
    const s = await startServer({ path: '/wp' })
    const origin = s.base.replace(/\/wp\/$/, '')
    expect(s.base).toEndWith('/wp/')

    const html = await (await fetch(s.base)).text()
    expect(html).toContain('<base href="/wp/"')
    expect(html).toContain('manifest.webmanifest')
    expect((await fetch(origin + '/wp')).status).toBe(200)
    expect((await fetch(origin + '/')).status).toBe(404)
    expect((await fetch(origin + '/api/rpc/state', { method: 'POST' })).status).toBe(404)

    const man = await (await fetch(s.base + 'manifest.webmanifest')).json()
    expect(man).toMatchObject({
      start_url: '/wp/',
      scope: '/wp/',
      id: '/wp/',
      display: 'standalone',
    })
    for (const i of man.icons)
      expect((await fetch(new URL(i.src, s.base + 'manifest.webmanifest'))).status).toBe(200)
    const sw = await fetch(s.base + 'sw.js')
    expect(sw.headers.get('content-type')).toContain('javascript')
    expect((await fetch(s.base + 'apple-touch-icon.png')).headers.get('content-type')).toBe(
      'image/png',
    )
    // The logo: an SVG favicon that follows dark mode, and an .ico fallback.
    expect(html).toContain('href="favicon.svg"')
    expect(await (await fetch(s.base + 'favicon.svg')).text()).toContain('prefers-color-scheme')
    expect((await fetch(s.base + 'favicon.ico')).status).toBe(200)
    expect(man.icons.some((i: any) => i.purpose === 'maskable')).toBe(true)

    // A deep link is the app shell, so a reload on /wp/inbox works.
    expect(await (await fetch(s.base + 'inbox')).text()).toContain('<base href="/wp/"')

    const code = await s.code('full')
    const res = await fetch(s.base + 'api/rpc/auth/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: { code } }),
    })
    const cookie = res.headers.get('set-cookie')!
    expect(cookie).toContain('Path=/wp/')
    expect(cookie).toContain('HttpOnly')
    const authed = client(s.base, { cookie: cookie.split(';')[0] })

    // Callback URLs come from --url, not from the Host header a caller sends.
    const r = await authed.fetch('api/rpc/channels/list', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'host': 'evil.example' },
      body: JSON.stringify({ json: {} }),
    })
    const chans = (await r.json()).json
    expect(chans.find((x: any) => x.id === 'facebook').callbackUrl).toBe(
      s.base + 'oauth/facebook/callback',
    )
    expect((await authed.ok('mcp.state')).url).toBe(s.base + 'mcp')

    // Cross-site POSTs are refused.
    const csrf = await authed.fetch('api/rpc/settings/setQueuePaused', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'origin': 'https://evil.example' },
      body: JSON.stringify({ json: { paused: true } }),
    })
    expect(csrf.status).toBe(403)
    await s.stop()
  })
})

describe('multi-tenant by swapping the provider', () => {
  test('two tenants on one process never see each other', async () => {
    const root = tmp('wp-mt')
    const port = freePort()
    const proc = Bun.spawn(['bun', resolve(import.meta.dir, 'multi-tenant-server.ts')], {
      env: { ...process.env, MT_ROOT: root, MT_PORT: String(port) },
      stdout: 'pipe',
      stderr: 'inherit',
    })
    const origin = `http://127.0.0.1:${port}`
    try {
      await waitFor(`${origin}/t/a/manifest.webmanifest`)
      const login = async (t: string) => {
        const { code } = await (await fetch(`${origin}/_admin/code?tenant=${t}`)).json()
        const c = client(`${origin}/t/${t}/`)
        await c.ok('auth.redeem', { code })
        return c
      }
      const a = await login('a')
      const b = await login('b')
      await a.ok('settings.saveGeneral', {
        workspaceName: 'Tenant A',
        timezone: 'UTC',
        defaultTime: '09:00',
      })
      await a
        .ok('posts.save', { channels: [], text: "A's secret plan", action: 'draft' })
        .catch(() => {})
      await a.ok('channels.setEnabled', { id: 'bluesky', enabled: true })
      await a.ok('channels.saveKeys', {
        id: 'bluesky',
        keys: { handle: 'a.bsky.social', appPassword: 'tenant-a-pass' },
      })
      const tokA = (await a.ok('tokens.create', { name: 'A agent', scope: 'full' })).token

      expect(
        (await b.ok('state')).general?.workspaceName ?? (await b.ok('state')).workspaceName,
      ).not.toBe('Tenant A')
      expect((await b.ok('channels.list')).find((x: any) => x.id === 'bluesky').enabled).toBe(false)
      expect(await b.ok('audit.list', { q: 'A agent' })).toHaveLength(0)

      // A's cookie and token are worthless at B.
      const aAtB = client(`${origin}/t/b/`, { cookie: a.cookie })
      expect((await aAtB.call('state')).status).toBe(401)
      const mcpB = await fetch(`${origin}/t/b/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'authorization': `Bearer ${tokA}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      })
      expect(mcpB.status).toBe(401)
      const mcpA = await fetch(`${origin}/t/a/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'authorization': `Bearer ${tokA}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      })
      expect(mcpA.status).toBe(200)

      // URLs are per tenant.
      expect((await a.ok('mcp.state')).url).toBe(`${origin}/t/a/mcp`)
      // Each tenant's state is in its own folder, and nothing else is written.
      expect(readdirSync(root).toSorted()).toEqual(['a', 'b'])
      for (const t of ['a', 'b'])
        for (const f of readdirSync(join(root, t))) expect(DATA_TOP.has(f)).toBe(true)
      expect(listFiles(root).every((f) => f.startsWith('a/') || f.startsWith('b/'))).toBe(true)
      // And A's keys are not in B's folder.
      for (const f of listFiles(join(root, 'b')))
        expect(readFileSync(join(root, 'b', f)).includes('tenant-a-pass')).toBe(false)
    } finally {
      proc.kill()
      await proc.exited
    }
  })
})
