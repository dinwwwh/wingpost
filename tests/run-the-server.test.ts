import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  chownSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'

import {
  BIN,
  client,
  connectAll,
  connectThreads,
  freePort,
  listFiles,
  mp4,
  phoneKeys,
  PNG,
  runCli,
  serverDb,
  signIn,
  startServer,
  tmp,
  until,
  uploadPng,
  waitFor,
  waitForPost,
} from './harness'
import { startUpstream } from './upstream'

// Everything the server writes stays in these few names at the top of a data folder.
const DATA_TOP = new Set([
  'wingpost.sqlite',
  'wingpost.sqlite-wal',
  'wingpost.sqlite-shm',
  'media',
  'backups',
  'logs',
])

describe('serving under a sub-path', () => {
  test('the app works under /wp/, and links use the public URL', async () => {
    const s = await startServer({ path: '/wp' })
    const origin = s.base.replace(/\/wp\/$/, '')
    expect(s.base).toEndWith('/wp/')

    const html = await (await fetch(s.base)).text()
    expect(html).toContain('<base href="/wp/"')
    // Uptime monitors and curl -I ask with HEAD.
    expect((await fetch(s.base + 'inbox', { method: 'HEAD' })).status).toBe(200)
    expect(html).toContain('manifest.webmanifest')
    // Without the last slash it goes to the app's own address, where its service worker works.
    const bare = await fetch(origin + '/wp', { redirect: 'manual' })
    expect([bare.status, bare.headers.get('location')]).toEqual([302, '/wp/'])
    // A page at the old address (a bookmark, an app installed before the move) goes to the app.
    // As a path, so the browser stays on the address it used (https, behind a proxy).
    for (const old of ['/', '/settings']) {
      const r = await fetch(origin + old, {
        redirect: 'manual',
        headers: { 'host': 'wingpost:8080', 'x-forwarded-proto': 'https' },
      })
      expect([r.status, r.headers.get('location')]).toEqual([302, '/wp/'])
    }
    // An app still open at the old address is told where the app is now.
    const call = await fetch(origin + '/api/rpc/state', { method: 'POST' })
    expect([call.status, await call.json()]).toEqual([
      404,
      { json: expect.objectContaining({ code: 'MOVED', data: { home: '/wp/' } }) },
    ])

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

    // The restore page knows the server is back through the sub-path too (a proxy may pass only it).
    expect(await (await fetch(s.base + 'healthz')).text()).toBe('ok')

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

    // Callback URLs come from the saved public URL, not from the Host header a caller sends.
    await authed.ok('channels.add', { platform: 'facebook' })
    await authed.ok('channels.add', { platform: 'x' })
    const r = await authed.fetch('api/rpc/channels/list', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'host': 'evil.example' },
      body: JSON.stringify({ json: {} }),
    })
    const chans = (await r.json()).json
    expect(chans.find((x: any) => x.id === 'x').callbackUrl).toBe(s.base + 'oauth/x/callback')
    expect((await authed.ok('mcp.state')).url).toBe(s.base + 'mcp')
    // Facebook takes no http callback: the person pastes back where it sent them.
    const fb = async () =>
      (await authed.ok<any[]>('channels.list')).find((x) => x.id === 'facebook')
    expect(await fb()).toMatchObject({ pastesBack: true })
    await authed.ok('settings.savePublicUrl', { url: 'https://home.example.com/wp/' })
    expect(await fb()).toMatchObject({
      pastesBack: false,
      callbackUrl: 'https://home.example.com/wp/oauth/facebook/callback',
    })
    await authed.ok('settings.savePublicUrl', { url: 'http://192.168.1.5:8080/wp/' })
    // X takes 127.0.0.1 but not localhost.
    const x = async () => (await authed.ok<any[]>('channels.list')).find((c) => c.id === 'x')
    expect((await x()).callbackUrl).toBe('http://192.168.1.5:8080/wp/oauth/x/callback')
    await authed.ok('settings.savePublicUrl', { url: 'http://localhost:8080/wp/' })
    expect((await x()).callbackUrl).toBe('http://127.0.0.1:8080/wp/oauth/x/callback')

    // Cross-site POSTs are refused.
    const csrf = await authed.fetch('api/rpc/settings/setQueuePaused', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'origin': 'https://evil.example' },
      body: JSON.stringify({ json: { paused: true } }),
    })
    expect(csrf.status).toBe(403)
    // Nor can a link on another page change anything: it would come with the sign-in cookie.
    const pause = encodeURIComponent(JSON.stringify({ json: { paused: true } }))
    const link = await authed.fetch(`api/rpc/settings/setQueuePaused?data=${pause}`)
    expect(link.status).toBe(404)
    expect((await authed.ok('state')).queuePaused).toBe(false)
    await s.stop()
  })
})

describe('loading the app', () => {
  test('the app and its answers arrive compressed, and its code is cached for good', async () => {
    const s = await startServer()
    const get = (path: string) =>
      fetch(s.base + path, { headers: { 'accept-encoding': 'gzip' }, decompress: false })
    const html = await get('')
    expect(html.headers.get('content-encoding')).toBe('gzip')
    const page = new TextDecoder().decode(Bun.gunzipSync(await html.bytes()))
    const js = page.match(/assets\/[^"]+\.js/)![0]
    const zipped = await get(js)
    expect(zipped.headers.get('content-encoding')).toBe('gzip')
    expect(zipped.headers.get('cache-control')).toContain('immutable')
    const plain = await (await fetch(s.base + js, { headers: { 'accept-encoding': '' } })).bytes()
    const z = await zipped.bytes()
    expect(z.length).toBeLessThan(plain.length / 2)
    expect(Bun.gunzipSync(z)).toEqual(plain)
    // Smaller still for browsers on https, which say that they take it.
    const br = await fetch(s.base + js, {
      headers: { 'accept-encoding': 'gzip, deflate, br' },
      decompress: false,
    })
    expect(br.headers.get('content-encoding')).toBe('br')
    const small = await br.bytes()
    expect(small.length).toBeLessThan(z.length)
    expect(new Uint8Array(brotliDecompressSync(small))).toEqual(plain)
    const notBr = await fetch(s.base + js, {
      headers: { 'accept-encoding': 'gzip, br;q=0' },
      decompress: false,
    })
    expect(notBr.headers.get('content-encoding')).toBe('gzip')
    // The service worker and icons keep their names, so a new version must reach the browser.
    expect((await get('sw.js')).headers.get('cache-control')).toBe('no-cache')
    // Cloudflare must not rewrite the page either: its Rocket Loader would leave it blank.
    expect((await get('')).headers.get('cache-control')).toBe('no-cache, no-transform')
    // Images are already compressed.
    expect((await get('apple-touch-icon.png')).headers.get('content-encoding')).toBeNull()
    // Answers from the API are compressed too.
    const me = await fetch(s.base + 'api/rpc/auth/me', {
      method: 'POST',
      headers: { 'accept-encoding': 'gzip', 'content-type': 'application/json' },
      body: '{}',
      decompress: false,
    })
    expect(me.headers.get('content-encoding')).toBe('gzip')
    expect(
      JSON.parse(new TextDecoder().decode(Bun.gunzipSync(await me.bytes()))).json.signedIn,
    ).toBe(false)
    await s.stop()
  })
})

describe('several people on one server', () => {
  test('two people on one server never see each other’s data', async () => {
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
      await a.ok('posts.save', { channels: [], text: "A's secret plan", action: 'draft' })
      await a.ok('channels.add', { platform: 'bluesky' })
      await a.ok('channels.saveKeys', {
        id: 'bluesky',
        keys: { handle: 'a.bsky.social', appPassword: 'tenant-a-pass' },
      })
      const tokA = (await a.ok('tokens.create', { name: 'A agent', scope: 'full' })).token

      expect((await b.ok('state')).general.workspaceName).not.toBe('Tenant A')
      expect(await b.ok('posts.list', { status: ['draft'] })).toHaveLength(0)
      expect((await b.ok('channels.list')).find((x: any) => x.id === 'bluesky')).toBeUndefined()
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
      // The host sets each tenant's address and restarts; a tenant can do neither.
      expect(await a.err('settings.savePublicUrl', { url: 'https://elsewhere.example' })).toBe(
        '400 The public URL is set by the server.',
      )
      expect(await a.err('backup.restore', { name: 'any.tar' })).toBe(
        '400 This server can’t restart itself. Use the command.',
      )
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

describe('keeping the data folder small', () => {
  test('finished background work is forgotten after a week, uploads left unfinished after an hour, and Activity after 90 days', async () => {
    const s = await startServer()
    await s.stop()
    // Half-written files: one left two hours ago, one being written now.
    const media = join(s.dataDir, 'media')
    writeFileSync(join(media, 'cut.part'), 'x')
    utimesSync(
      join(media, 'cut.part'),
      new Date(Date.now() - 2 * 3600_000),
      new Date(Date.now() - 2 * 3600_000),
    )
    writeFileSync(join(media, 'now.part'), 'x')
    const db = serverDb(s)
    const old = Date.now() - 8 * 86400_000
    const add = db.prepare(
      `INSERT INTO jobs (kind, payload, run_at, status, created_at, updated_at) VALUES ('post.publish', '{}', ?, ?, ?, ?)`,
    )
    for (const [status, at] of [
      ['done', old],
      ['failed', old],
      ['done', Date.now()],
    ] as const)
      add.run(at, status, at, at)
    for (const days of [91, 89])
      db.run(
        "INSERT INTO audit (at, actor_kind, actor_label, action, summary) VALUES (?, 'system', 'System', 'x', ?)",
        [Date.now() - days * 86400_000, `${days} days ago`],
      )
    // The clean-ups are due.
    db.run(
      `UPDATE jobs SET run_at = 0 WHERE kind IN ('jobs.prune', 'files.sweep', 'audit.prune') AND status = 'pending'`,
    )
    db.close()

    const s2 = await startServer({ dataDir: s.dataDir })
    const ask = (sql: string) =>
      new Database(join(s.dataDir, 'wingpost.sqlite'), { readonly: true }).query(sql).all()
    const left = () => ask(`SELECT status FROM jobs WHERE kind = 'post.publish'`)
    const lines = () => ask(`SELECT summary FROM audit WHERE action = 'x'`)
    await until(async () => left().length === 1)
    expect(left()).toEqual([{ status: 'done' }])
    await until(async () => readdirSync(media).length === 1)
    expect(readdirSync(media)).toEqual(['now.part'])
    await until(async () => lines().length === 1)
    expect(lines()).toEqual([{ summary: '89 days ago' }])
    await s2.stop()
  })

  test('background work set a month ahead by a wrong clock runs soon after the clock is right and the server restarts', async () => {
    const env = { WINGPOST_FIRST_RUN_MS: '1000' }
    const s = await startServer({ env })
    await s.stop()
    // What runs leave behind while the clock reads a month ahead: every next run a month out.
    const db = serverDb(s)
    const farOff = `SELECT count(*) n FROM jobs WHERE status = 'pending' AND dedupe_key = kind AND run_at > ?`
    db.run(`UPDATE jobs SET run_at = ? WHERE status = 'pending' AND dedupe_key = kind`, [
      Date.now() + 30 * 86400_000,
    ])
    expect((db.query(farOff).get(Date.now() + 2 * 86400_000) as { n: number }).n).toBeGreaterThan(3)
    db.close()
    const s2 = await startServer({ dataDir: s.dataDir, env })
    const left = () =>
      new Database(join(s.dataDir, 'wingpost.sqlite'), { readonly: true })
        .query(farOff)
        .get(Date.now() + 2 * 86400_000)
    await until(async () => (left() as { n: number }).n === 0)
    await s2.stop()
  })

  test('the server log never grows past 10 MB, and keeps the full one before as .1', async () => {
    const s = await startServer()
    await s.stop()
    const log = join(s.dataDir, 'logs', 'wingpost.log')
    writeFileSync(log, 'x'.repeat(10_000_000))
    const s2 = await startServer({ dataDir: s.dataDir })
    await until(async () => statSync(log).size > 0 && statSync(log).size < 10_000)
    expect(statSync(log + '.1').size).toBe(10_000_000)
    await s2.stop()
  })
})

describe('after the clock ran ahead and was put right', () => {
  const MONTH = 30 * 86400_000

  test('X is checked for replies again, not left alone for a month', async () => {
    const up = startUpstream()
    const s = await startServer({ upstream: up.url })
    try {
      const c = await signIn(s)
      await connectAll(c)
      await c.ok('inbox.sync')
      // X asked to slow down (15 minutes) while the clock read a month ahead.
      const db = serverDb(s)
      db.query('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
        'rest:x',
        JSON.stringify(Date.now() + MONTH + 15 * 60_000),
      )
      db.close()
      const ch = (await c.ok<any[]>('channels.list')).find((x) => x.id === 'x')
      // "Next check" is not a month away.
      expect(ch.inbox.nextAt.getTime()).toBeLessThan(Date.now() + 86400_000)
      up.clear()
      expect((await c.ok('inbox.sync')).failed).toEqual([])
    } finally {
      await s.stop()
      void up.stop()
    }
  })

  test('Analytics asks for new numbers again', async () => {
    const up = startUpstream()
    const s = await startServer({ upstream: up.url })
    try {
      const c = await signIn(s)
      await connectAll(c)
      const p = await c.ok('posts.save', { channels: ['x'], text: 'Numbers', action: 'now' })
      await waitForPost(c, p.id, 'published')
      await c.ok('analytics.report', { days: 7 })
      // Those numbers were fetched while the clock read a month ahead.
      const db = serverDb(s)
      db.run('UPDATE metrics SET fetched_at = ?', [Date.now() + MONTH])
      db.close()
      up.clear()
      await c.ok('analytics.report', { days: 7 })
      expect(
        up.find((x) => x.method === 'GET' && /^\/2\/users\/\d+\/tweets$/.test(x.path)),
      ).toHaveLength(1)
    } finally {
      await s.stop()
      void up.stop()
    }
  })

  test('a post whose next try was set then goes out soon after a restart', async () => {
    const up = startUpstream()
    const env = { WINGPOST_RETRY_BASE_MS: '600000' }
    let s = await startServer({ upstream: up.url, env })
    try {
      let c = await signIn(s)
      await connectAll(c)
      // X is down for a moment: the post waits to try again (30 s on a right clock).
      up.fail['api.x.com/2/tweets'] = {
        status: 503,
        body: { title: 'Service Unavailable' },
        method: 'POST',
      }
      const p = await c.ok('posts.save', {
        channels: ['x'],
        text: 'Late by a month?',
        action: 'now',
      })
      await until(async () => (await c.ok('posts.get', { id: p.id })).targets[0].error)
      await s.stop()
      delete up.fail['api.x.com/2/tweets']
      // The clock read a month ahead then: the next try was stored a month out.
      const db = serverDb(s)
      db.run(
        `UPDATE jobs SET run_at = ? WHERE kind = 'post.publish' AND status IN ('pending', 'running')`,
        [Date.now() + MONTH],
      )
      db.close()
      s = await startServer({ upstream: up.url, dataDir: s.dataDir })
      c = await signIn(s)
      await waitForPost(c, p.id, 'published')
    } finally {
      await s.stop()
      void up.stop()
    }
  })

  test('a post more than a day late after a restart still waits for you, though the queue was resumed then', async () => {
    const up = startUpstream()
    let s = await startServer({ upstream: up.url })
    try {
      let c = await signIn(s)
      await connectAll(c)
      const p = await c.ok('posts.save', {
        channels: ['bluesky'],
        text: 'Sale ends today',
        action: 'schedule',
        scheduledAt: new Date(Date.now() + 3600_000),
      })
      await s.stop()
      const db = serverDb(s)
      // Resumed while the clock read a month ahead.
      db.query('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
        'queueResumedAt',
        JSON.stringify(Date.now() + MONTH),
      )
      // Off for two days past its time.
      const t = Date.now() - 2 * 86400_000
      db.run('UPDATE posts SET scheduled_at = ? WHERE id = ?', [t, p.id])
      db.run(`UPDATE jobs SET run_at = ? WHERE kind = 'post.publish' AND status = 'pending'`, [t])
      db.close()
      s = await startServer({ upstream: up.url, dataDir: s.dataDir })
      c = await signIn(s)
      const done = await until(async () => {
        const r = await c.ok('posts.get', { id: p.id })
        return (r.status === 'failed' || r.status === 'published') && r
      })
      expect(done.status).toBe('failed')
      expect(up.find((x) => x.body?.record?.text === 'Sale ends today')).toHaveLength(0)
    } finally {
      await s.stop()
      void up.stop()
    }
  })
})

describe('the public URL', () => {
  test('a public URL typed with a doubled slash still opens the app on this server', async () => {
    const s = await startServer()
    try {
      const c = await signIn(s, 'full')
      const origin = s.base.slice(0, -1)
      // The address and the sub-path pasted together: http://host//wp
      await c.call('settings.savePublicUrl', { url: `${origin}//wp` })
      // Saved or refused, the browser at the server's address still reaches the app here, not
      // a host named "wp".
      const r = await fetch(origin + '/', { redirect: 'manual' })
      const lands =
        r.status === 302 ? new URL(r.headers.get('location')!, origin + '/').origin : origin
      expect(lands).toBe(origin)
    } finally {
      await s.stop()
    }
  })

  test('a public URL with a ; in its path still lets people sign in there', async () => {
    const s = await startServer()
    try {
      const c = await signIn(s, 'full')
      const origin = s.base.slice(0, -1)
      await c.call('settings.savePublicUrl', { url: `${origin}/team;one` })
      // Saved or refused, signing in works where the app is now.
      const at = (await s.cli('url')).out.trim()
      const res = await fetch(at + 'api/rpc/auth/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ json: { code: await s.code('full', 'Phone') } }),
      })
      expect(res.status).toBe(200)
    } finally {
      await s.stop()
    }
  })

  test('Threads is refused at once at a home network name (home.arpa)', async () => {
    const up = startUpstream()
    const s = await startServer({ upstream: up.url })
    try {
      const c = await signIn(s, 'full')
      await connectThreads(c)
      const img = await uploadPng(c)
      // The name RFC 8375 sets aside for home networks: the internet cannot reach it.
      await c.ok('settings.savePublicUrl', { url: 'http://wingpost.home.arpa:8080' })
      const { problems } = await c.ok('posts.check', {
        channels: ['threads'],
        text: 'Hello',
        media: [{ id: img.id }],
        action: 'now',
      })
      expect(problems).toContain(
        'Photos and videos for Threads are downloaded from this server, so it needs a public address. Set the public URL in Settings, General. Without one, save storage in Settings, Backup: they go through that.',
      )
    } finally {
      await s.stop()
      void up.stop()
    }
  })
})

// A data folder on a disk in trouble, or with backups/ made by another user.
describe('starting on a disk in trouble', () => {
  const ROOT = resolve(import.meta.dir, '..')
  const root = process.getuid?.() === 0

  /** Runs a command, stopped after `ms` (a server that starts when it should not still ends). */
  async function cli(dir: string, args: string[], ms = 20_000) {
    const p = Bun.spawn([...BIN, ...args, '--data', dir], { stdout: 'pipe', stderr: 'pipe' })
    const timer = setTimeout(() => p.kill(9), ms)
    const [out, err, code] = [
      await new Response(p.stdout).text(),
      await new Response(p.stderr).text(),
      await p.exited,
    ]
    clearTimeout(timer)
    return { out, err, code }
  }

  /** A small disk of its own (a tmpfs), as a home server's data disk or a NAS share. */
  const mounted: string[] = []
  function smallDisk(mb: number) {
    const dir = tmp('wp-disk')
    const r = Bun.spawnSync(['mount', '-t', 'tmpfs', '-o', `size=${mb}m`, 'tmpfs', dir])
    if (r.exitCode !== 0) throw new Error(`mount: ${r.stderr.toString()}`)
    mounted.push(dir)
    return {
      dir,
      /** Fills it up but for `kb`, as a disk full of downloads or logs. */
      fill: (kb = 0) => {
        const file = join(dir, 'fill')
        Bun.spawnSync(['dd', 'if=/dev/zero', `of=${file}`, 'bs=4k'])
        if (kb) truncateSync(file, statSync(file).size - kb * 1024)
      },
      /** As the system does to a disk with errors (errors=remount-ro). */
      readOnly: () => {
        const x = Bun.spawnSync(['mount', '-o', 'remount,ro', dir])
        if (x.exitCode !== 0) throw new Error(`remount: ${x.stderr.toString()}`)
      },
    }
  }
  afterEach(() => {
    for (const d of mounted.splice(0)) Bun.spawnSync(['umount', '-l', d])
  })

  /** A data folder as the first release left it: it upgrades at the next start. */
  function firstReleaseFolder(dir: string) {
    const sql = (f: string) => readFileSync(join(ROOT, f), 'utf8')
    const db = new Database(join(dir, 'wingpost.sqlite'))
    db.exec(sql('src/core/drizzle/0000_init.sql'))
    db.exec(sql('src/app/drizzle/0000_init.sql'))
    db.exec('CREATE TABLE _migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)')
    db.exec("INSERT INTO _migrations VALUES ('core:0000_init', 1), ('app:0000_init', 1)")
    db.exec(`INSERT INTO posts (id, status, text, created_at, updated_at)
           VALUES ('p1', 'published', 'Old post', 1, 1)`)
    db.close()
  }

  describe('the data folder when its disk is in trouble', () => {
    test.skipIf(!root)('a server started on a full disk says the disk is full', async () => {
      const disk = smallDisk(8)
      const data = join(disk.dir, 'data')
      expect((await cli(data, ['migrate'])).code).toBe(0)
      disk.fill()
      for (const args of [
        ['serve', '--port', String(freePort()), '--host', '127.0.0.1'],
        ['access-code'],
      ]) {
        const r = await cli(data, args)
        expect(r.code).not.toBe(0)
        // Not SQLite's "disk I/O error", which reads as a failing disk.
        expect(r.err).not.toContain('disk I/O error')
        expect(r.err).toContain(`The disk holding ${data} is full. Free some space`)
      }
    })

    test.skipIf(!root)(
      'a data folder whose disk turned read-only says so, not to give this user write access',
      async () => {
        const disk = smallDisk(8)
        const data = join(disk.dir, 'data')
        expect((await cli(data, ['migrate'])).code).toBe(0)
        disk.readOnly()
        const r = await cli(data, ['serve', '--port', String(freePort()), '--host', '127.0.0.1'])
        expect(r.code).not.toBe(0)
        // chown and chmod cannot fix a read-only disk.
        expect(r.err).toMatch(/read-only/i)
        expect(r.err).not.toContain('read and write access')
      },
    )

    test.skipIf(!root)(
      'a backup restored or saved on a full disk says the disk is full, not that the backup is damaged',
      async () => {
        const disk = smallDisk(8)
        const data = join(disk.dir, 'data')
        const good = join(tmp('wp-backup'), 'good.tar')
        expect((await cli(data, ['migrate'])).code).toBe(0)
        expect((await cli(data, ['backup', good])).code).toBe(0)
        // Room for part of the backup's database, not all of it.
        disk.fill(100)
        for (const [args, full] of [
          [['restore', good, '--yes'], data],
          [['backup', join(disk.dir, 'new.tar')], disk.dir],
        ] as const) {
          const r = await cli(data, [...args])
          expect(r.code).toBe(1)
          expect(r.err).toBe(`The disk holding ${full} is full. Free some space, then try again.\n`)
        }
        expect(readdirSync(disk.dir).toSorted()).toEqual(['data', 'fill'])
        // With space again, the same backup restores.
        rmSync(join(disk.dir, 'fill'))
        expect((await cli(data, ['restore', good, '--yes'])).code).toBe(0)
      },
    )

    // As with `docker run --read-only`: only the data folder can be written to, not /tmp.
    test.skipIf(!root)('posts are saved where only the data folder can be written to', async () => {
      const dataDir = join(smallDisk(100).dir, 'data')
      expect((await cli(dataDir, ['migrate'])).code).toBe(0)
      const port = freePort()
      const closed =
        'for d in /tmp /var/tmp; do mount --rbind $d $d && mount -o remount,bind,ro $d || exit 1; done; cd /proc; exec "$@"'
      const serve = ['serve', '--data', dataDir, '--port', `${port}`, '--host', '127.0.0.1']
      const up = startUpstream()
      const s = await startServer({
        dataDir,
        port,
        upstream: up.url,
        env: { TMPDIR: '/tmp' },
        cmd: ['unshare', '-m', 'sh', '-c', closed, 'sh', ...BIN, ...serve],
      })
      const c = await signIn(s, 'full', 'Desk')
      await connectAll(c)
      const media = [{ id: (await uploadPng(c)).id }]
      const scheduledAt = new Date(Date.now() + 86400_000)
      // The first ones are small enough to need no temporary file.
      for (let i = 0; i < 60; i++)
        await c.ok('posts.save', {
          channels: ['x', 'bluesky', 'facebook'],
          text: `Post ${i}`,
          media,
          action: 'schedule',
          scheduledAt,
        })
      await s.stop()
      void up.stop()
    })

    test.skipIf(!root)('a video that would fill the disk is refused at once', async () => {
      const dataDir = join(smallDisk(700).dir, 'data')
      expect((await cli(dataDir, ['migrate'])).code).toBe(0)
      const s = await startServer({ dataDir })
      const c = await signIn(s, 'full', 'Desk')
      // Sent in pieces, as the app sends a large file: refused at the first one.
      const first = await c.fetch(
        'api/media?name=long.mp4&whole=0123456789abcdef&from=0&size=3e9',
        {
          method: 'POST',
          body: new Blob([mp4(1)]),
        },
      )
      expect((await first.json()).error).toMatch(
        /^The server has no room for this file: it is 3000 MB, and the disk has 7\d\d MB left/,
      )
      // A small one still fits.
      await uploadPng(c)
      // Not so behind a link others have to send files: many small ones fill a disk too.
      const { link } = await c.ok('media.setLink', { on: true })
      const send = () =>
        fetch(`${s.base}api/media?name=a.png&pass=${link.split('/').pop()}`, {
          method: 'POST',
          body: PNG,
        })
      expect((await send()).status).toBe(200)
      await Bun.write(join(dataDir, 'big'), new Uint8Array(250_000_000))
      expect(await (await send()).text()).toContain('has no room for this file')
      await uploadPng(c)
      await s.stop()
    })

    test.skipIf(!root)(
      'an export that could not be saved (a full disk) is not in Activity as exported',
      async () => {
        const dir = tmp('wp-export')
        expect((await runCli(dir, 'migrate')).code).toBe(0)
        const disk = smallDisk(1)
        disk.fill()
        const r = await runCli(dir, 'export', join(disk.dir, 'mine.tar'))
        expect(r.code).toBe(1)
        const db = new Database(join(dir, 'wingpost.sqlite'), { readonly: true })
        try {
          expect(db.query("SELECT summary FROM audit WHERE action = 'data.export'").all()).toEqual(
            [],
          )
        } finally {
          db.close()
        }
      },
    )

    test.skipIf(!root)(
      'while the disk has a little room left, your phone says so once, and Media how much',
      async () => {
        const disk = smallDisk(300)
        const dataDir = join(disk.dir, 'data')
        expect((await cli(dataDir, ['migrate'])).code).toBe(0)
        const up = startUpstream()
        const s = await startServer({ upstream: up.url, dataDir })
        const c = await signIn(s)
        const phone = phoneKeys()
        const heard = () => up.find((x) => x.path === '/phone').map((x) => phone.read(x.body))
        /** The hourly look, now. */
        const look = async () => {
          const db = serverDb(s)
          try {
            const at = () =>
              db
                .query<{ run_at: number }, []>(
                  "SELECT run_at FROM jobs WHERE kind = 'disk' AND status = 'pending'",
                )
                .get()?.run_at ?? 0
            db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'disk' AND status = 'pending'")
            await until(async () => at() > 0)
          } finally {
            db.close()
          }
        }
        const resize = (mb: number) =>
          Bun.spawnSync(['mount', '-o', `remount,size=${mb}m`, disk.dir])
        try {
          // Nobody to tell yet: told once there is.
          await look()
          await c.ok('push.publicKey')
          await c.ok('push.subscribe', { endpoint: 'https://push.example/phone', keys: phone.keys })
          await look()
          await look()
          expect(heard()).toMatchObject([
            {
              title: 'The disk is nearly full',
              body: expect.stringMatching(/^The server has 3\d\d MB left/),
              url: expect.stringMatching(/\/media$/),
            },
          ])
          expect((await c.ok('media.list')).free).toBeLessThan(320e6)
          // Plenty again, then low again: told again.
          resize(1500)
          await look()
          expect(heard()).toHaveLength(1)
          resize(300)
          await look()
          expect(heard()).toHaveLength(2)
        } finally {
          await s.stop()
          void up.stop()
        }
      },
    )

    test.skipIf(!root)(
      'when the disk fills up while the server runs, your phone (or the address you gave) and the app say so, and posts that came due go out once there is room, once each',
      async () => {
        // Full before the post is due, or with just enough room left to begin it.
        const one = async (kb: number, hears: 'phone' | 'address' = 'phone') => {
          const disk = smallDisk(8)
          const dataDir = join(disk.dir, 'data')
          expect((await cli(dataDir, ['migrate'])).code).toBe(0)
          const up = startUpstream()
          const s = await startServer({ upstream: up.url, dataDir })
          try {
            const c = await signIn(s)
            await connectAll(c)
            const phone = phoneKeys()
            const endpoint = 'https://push.example/phone'
            if (hears === 'phone') {
              await c.ok('push.publicKey')
              await c.ok('push.subscribe', { endpoint, keys: phone.keys })
            } else await c.ok('push.saveHook', { url: endpoint })
            up.clear()
            const p = await c.ok('posts.save', {
              channels: ['bluesky', 'x'],
              text: 'Fresh bread',
              action: 'schedule',
              scheduledAt: new Date(Date.now() + 2000),
            })
            disk.fill(kb)
            await until(async () => (await c.ok('state')).diskFull)
            await until(async () => up.find((x) => x.path === '/phone').length > 0)
            const heard = up.find((x) => x.path === '/phone')
            if (hears === 'phone')
              expect(heard.map((x) => phone.read(x.body))).toMatchObject([
                { title: 'The disk is full' },
              ])
            else
              expect(heard.map((x) => Buffer.from(x.body).toString().split('\n')[0])).toEqual([
                'The disk is full',
              ])
            expect((await c.ok('posts.get', { id: p.id })).status).not.toBe('published')
            rmSync(join(disk.dir, 'fill'))
            // Looked at again within 15 seconds: no restart needed.
            await waitForPost(c, p.id, 'published')
            expect((await c.ok('state')).diskFull).toBe(false)
            for (const path of ['/2/tweets', '/xrpc/com.atproto.repo.createRecord'])
              expect(up.find((x) => x.path === path && x.method === 'POST')).toHaveLength(1)
          } finally {
            await s.stop()
            void up.stop()
          }
        }
        await Promise.all([one(0), one(8), one(40), one(0, 'address')])
      },
    )
  })

  describe('upgrading a data folder', () => {
    test.skipIf(!root)(
      'an upgrade that cannot write its copy in backups/ says in plain words that backups/ is the folder to fix',
      async () => {
        // backups/ made by a command once run with sudo (as Wingpost makes it, 0700, or 0755); the
        // rest is the server user's.
        for (const mode of [0o700, 0o755]) {
          const home = tmp('wp-home')
          chmodSync(home, 0o755)
          const dir = join(home, 'data')
          mkdirSync(dir)
          firstReleaseFolder(dir)
          chownSync(dir, 1000, 1000)
          chownSync(join(dir, 'wingpost.sqlite'), 1000, 1000)
          mkdirSync(join(dir, 'backups'))
          chmodSync(join(dir, 'backups'), mode)
          const bun = join(home, 'bun')
          copyFileSync(process.execPath, bun)
          chmodSync(bun, 0o755)
          const p = Bun.spawnSync(
            [
              'setpriv',
              '--reuid=1000',
              '--regid=1000',
              '--clear-groups',
              bun,
              join(ROOT, 'src/main.ts'),
              'migrate',
              '--data',
              dir,
            ],
            { env: { ...process.env, HOME: home }, cwd: '/' },
          )
          const err = p.stderr.toString()
          expect(p.exitCode).toBe(1)
          // Not Node's "EACCES: permission denied, rm ..." for a copy that was never made.
          expect(err).not.toContain('EACCES')
          // The database is this user's and writable: the folder in the way is backups/.
          expect(err).not.toContain(`Cannot use ${join(dir, 'wingpost.sqlite')}.`)
          expect(err).toContain(join(dir, 'backups'))
          expect(err).toContain('Give user 1000 read and write access')
          // Nothing was changed.
          const db = new Database(join(dir, 'wingpost.sqlite'), { readonly: true })
          expect(db.query('SELECT count(*) AS n FROM _migrations').get()).toEqual({ n: 2 })
          db.close()
        }
      },
    )
  })
})
