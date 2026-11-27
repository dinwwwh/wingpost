import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

import { indexTar, type TarSource, tarStream } from '../src/core/tar'
import {
  client,
  connectAll,
  freePort,
  listFiles,
  runCli,
  signIn,
  startServer,
  tmp,
  until,
  uploadPng,
  waitFor,
} from './harness'
import { startUpstream } from './upstream'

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
  'secret.key',
  'media',
  'backups',
  'logs',
])

describe('one data folder', () => {
  test('backup, export and restore move everything with one folder', async () => {
    const up = startUpstream()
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

    // Backups from the CLI while the server runs, and from the API.
    const cli = await s.cli('backup')
    expect(cli.code).toBe(0)
    const file = cli.out.trim()
    expect(file).toStartWith(join(s.dataDir, 'backups'))
    expect(tarList(file).toSorted()).toEqual(
      ['secret.key', 'wingpost.sqlite', m.path as string].toSorted(),
    )
    const b = await c.ok('backup.now')
    const st = await c.ok('backup.state')
    expect(st.backups.map((x: any) => x.name)).toContain(b.name)
    // A second backup in the same minute keeps the first.
    expect(b.name).not.toBe(basename(file))
    expect(existsSync(file)).toBe(true)
    // Only finished backups are left behind: no temporary database copies or partial archives.
    expect(readdirSync(join(s.dataDir, 'backups')).filter((f) => f.startsWith('.'))).toEqual([])
    // The system tar reads what we stream, media included.
    expect(tarCat(join(s.dataDir, 'backups', b.name), m.path).length).toBeGreaterThan(0)
    expect(st.parts.map((p: any) => p.path)).toEqual([
      'wingpost.sqlite',
      'secret.key',
      'media/',
      'backups/',
      'logs/',
    ])
    const dl = await c.fetch(`api/backups/${b.name}`)
    expect(dl.status).toBe(200)
    expect(dl.headers.get('cache-control')).toBe('private, no-store')
    // A download leaves out secret.key, so it can't decrypt the saved keys.
    const dlFile = join(tmp('wp-dl'), 'dl.tar')
    await Bun.write(dlFile, dl)
    expect(tarList(dlFile).toSorted()).toEqual(['wingpost.sqlite', m.path as string].toSorted())
    expect(tar('-tf', dlFile).exitCode).toBe(0)
    const r = await signIn(s, 'read', 'Viewer')
    expect((await r.fetch(`api/backups/${b.name}`)).status).toBe(403)
    expect((await c.fetch('api/backups/..%2Fsecret.key')).status).toBe(404)

    // Export: readable JSON plus media, never secrets.
    const ex = await c.fetch('api/export')
    expect(ex.status).toBe(200)
    expect(ex.headers.get('cache-control')).toBe('private, no-store')
    const exFile = join(tmp('wp-ex'), 'export.tar')
    await Bun.write(exFile, ex)
    expect(tarList(exFile)).toContain('export.json')
    const json = tarCat(exFile, 'export.json')
    expect(JSON.parse(json).posts.map((p: any) => p.text)).toContain('Kept across restore')
    for (const secret of ['app-pass-1234', 'page-token', 'ats', 'wps_', 'wpt_'])
      expect(json).not.toContain(secret)
    const cliEx = await s.cli('export', join(tmp('wp-ex2'), 'out.tar'))
    expect(tarList(cliEx.out.trim())).toContain('export.json')

    await s.stop()

    // Restore into a brand new folder on another "machine".
    const fresh = tmp('wp-restored')
    const rs = await runCli(fresh, 'restore', file)
    expect(rs.code).toBe(0)
    const s2 = await startServer({ upstream: up.url, dataDir: fresh })
    const c2 = await signIn(s2, 'full', 'New laptop')
    const back = await c2.ok('posts.get', { id: draft.id })
    expect(back.text).toBe('Kept across restore')
    expect((await c2.fetch(m.path)).status).toBe(200)
    // Keys still decrypt because secret.key came along.
    expect((await c2.ok('channels.test', { id: 'bluesky' })).ok).toBe(true)
    // Old sessions came along too, the restored db is the source of truth.
    expect((await c2.ok('access.sessions')).some((x: any) => x.name === 'Laptop')).toBe(true)
    await s2.stop()

    // A downloaded backup restores everything but the keys, which show as not set.
    const other = tmp('wp-restored-dl')
    expect((await runCli(other, 'restore', dlFile)).code).toBe(0)
    const s3 = await startServer({ upstream: up.url, dataDir: other })
    const c3 = await signIn(s3, 'full')
    expect((await c3.ok('posts.get', { id: draft.id })).text).toBe('Kept across restore')
    const bsky = (await c3.ok<any[]>('channels.list')).find((x) => x.id === 'bluesky')
    expect(bsky.fields.find((f: any) => f.key === 'appPassword').set).toBe(false)
    expect((await c3.ok('channels.test', { id: 'bluesky' })).ok).toBe(false)
    await s3.stop()
    void up.stop()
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
    expect((await runCli(src, 'backup')).code).toBe(0)
    const real = join(
      src,
      'backups',
      readdirSync(join(src, 'backups')).find((f) => f.endsWith('.tar'))!,
    )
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
  )

  test('migrate and reset-access work from the command line', async () => {
    const dir = tmp('wp-cli')
    expect((await runCli(dir, 'migrate')).out).toContain('Applied: core:0000_init')
    expect((await runCli(dir, 'migrate')).out).toContain('up to date')
    const s = await startServer({ dataDir: dir })
    const c = await signIn(s)
    expect((await c.call('auth.me')).status).toBe(200)
    expect((await s.cli('sessions')).out).toContain('Full access')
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
      // And secrets are encrypted at rest with a per-tenant key.
      expect(
        readFileSync(join(root, 'a', 'secret.key')).equals(
          readFileSync(join(root, 'b', 'secret.key')),
        ),
      ).toBe(false)
    } finally {
      proc.kill()
      await proc.exited
    }
  })
})
