import { Database } from 'bun:sqlite'
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'

import { RPCSerializer } from '@orpc/client'
import type { Page } from 'playwright'

export { listFiles } from '../src/core/files'
import type { Scope } from '../src/core/scopes'

// Bun gives the tests this zone; the server and the browser would take the computer's own.
process.env.TZ ??= 'UTC'

const ROOT = resolve(import.meta.dir, '..')
/** Run against a compiled binary with WINGPOST_BIN=dist/wingpost, else the source. */
export const BIN = process.env.WINGPOST_BIN
  ? [resolve(ROOT, process.env.WINGPOST_BIN)]
  : ['bun', join(ROOT, 'src/main.ts')]

// Every temp folder made here, removed when the tests are done.
const made = new Set<string>()
export const tmp = (name = 'wp') => {
  const dir = mkdtempSync(join(tmpdir(), `${name}-`))
  made.add(dir)
  return dir
}

// Test files run side by side, each worker with its own ports, below the ones the system hands out
// (32768 on): so a port stays free until its server starts, and while that one starts again.
const PORTS = 5000
const FIRST = 11_000 + (Number(process.env.BUN_TEST_WORKER_ID ?? 0) % 4) * PORTS
let turn = Math.floor(Math.random() * PORTS)
export function freePort(): number {
  for (;;) {
    const port = FIRST + (turn++ % PORTS)
    try {
      void Bun.serve({ port, fetch: () => new Response() }).stop(true)
      return port
    } catch (e) {
      if ((e as { code?: string }).code !== 'EADDRINUSE') throw e
    }
  }
}

export type Server = Awaited<ReturnType<typeof startServer>>
export type Client = ReturnType<typeof client>

export async function waitFor(url: string, ms = 20_000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    try {
      const r = await fetch(url)
      if (r.status < 500) return
    } catch {}
    await Bun.sleep(100)
  }
  throw new Error(`Server did not start: ${url}`)
}

/** Runs a CLI command against a data folder. */
export async function runCli(dataDir: string, ...args: string[]) {
  const p = Bun.spawn([...BIN, ...args, '--data', dataDir], {
    env: process.env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = [
    await new Response(p.stdout).text(),
    await new Response(p.stderr).text(),
    await p.exited,
  ]
  return { out, err, code }
}

/** The photos in the backup storage that the next backup does not need are over a day old by then. */
export function ageStoredFiles(s: { dataDir: string }) {
  using db = new Database(join(s.dataDir, 'wingpost.sqlite'))
  db.run("UPDATE stored_files SET backup = 'wingpost-2020' || substr(backup, 14)")
}

/** Runs a CLI command in a pseudo-terminal, the way a person types it. */
export function pty(
  args: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  let screen = ''
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries({ ...process.env, ...opts.env }))
    if (v !== undefined && k !== 'CI') env[k] = v
  const proc = Bun.spawn([...BIN, ...args], {
    cwd: opts.cwd,
    env,
    terminal: {
      cols: 100,
      rows: 30,
      data(_t, d) {
        screen += new TextDecoder().decode(d)
      },
    },
  })
  const plain = () => screen.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
  return {
    proc,
    get text() {
      return plain()
    },
    /** Waits until the output shows `s` (after the last mark), then returns everything so far. */
    async see(s: string | RegExp, ms = 15_000) {
      const end = Date.now() + ms
      while (Date.now() < end) {
        const t = plain()
        if (typeof s === 'string' ? t.includes(s) : s.test(t)) return t
        await Bun.sleep(30)
      }
      throw new Error(`Never saw ${s} in:\n${plain()}`)
    },
    send(keys: string) {
      proc.terminal!.write(keys)
    },
    async exit() {
      const c = await proc.exited
      await Bun.sleep(20)
      return c
    },
  }
}
export const KEY = { up: '\x1b[A', down: '\x1b[B', enter: '\r' }

/** Servers still running. A test that fails before it stops its server would leave it running. */
const running = new Set<Bun.Subprocess>()
/** Stops every server left running (tests/preload.ts calls it once all tests are done). */
export function stopAll() {
  for (const p of running) p.kill(9)
  // A run leaves nothing in the temp folder: some tests fill gigabytes.
  for (const dir of made) rmSync(dir, { recursive: true, force: true })
  made.clear()
}

/** The data folder of the server started last. */
let newest = ''

/** Starts the real server as a child process on a temp data folder. */
export async function startServer(
  opts: {
    path?: string
    upstream?: string
    dataDir?: string
    env?: Record<string, string>
    cmd?: string[]
    /** Leave the public URL unsaved, as on a new server. */
    noUrl?: boolean
    /** Start again where a stopped server was: same port, so open pages and cookies carry over. */
    port?: number
    tries?: number
  } = {},
): Promise<{
  base: string
  port: number
  dataDir: string
  proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>
  cli: (...args: string[]) => Promise<{ out: string; err: string; code: number }>
  code: (scope?: Scope, name?: string) => Promise<string>
  stop: (now?: boolean) => Promise<void>
}> {
  const port = opts.port ?? freePort()
  const dataDir = opts.dataDir ?? tmp('wp-data')
  newest = dataDir
  const url = `http://127.0.0.1:${port}${opts.path ?? ''}`
  const env = {
    ...process.env,
    WINGPOST_JOB_INTERVAL_MS: '200',
    WINGPOST_RETRY_BASE_MS: '50',
    // Background looks start only when a test asks: one at a chance moment takes what the test set up.
    WINGPOST_FIRST_RUN_MS: String(3600_000),
    ...(opts.upstream ? { WINGPOST_UPSTREAM_OVERRIDE: opts.upstream } : {}),
    ...opts.env,
  }
  const flags = ['--data', dataDir, '--port', String(port), '--host', '127.0.0.1']
  if (!opts.noUrl) {
    const set = Bun.spawnSync([...BIN, 'url', url, '--data', dataDir], { env })
    if (set.exitCode !== 0)
      throw new Error(
        `url failed (${set.signalCode ?? set.exitCode}): ${set.stdout.toString()}${set.stderr.toString()}`,
      )
  }
  const proc = Bun.spawn(opts.cmd ?? [...BIN, 'serve', ...flags], {
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  running.add(proc)
  void proc.exited.then(() => running.delete(proc))
  // Read what it prints, so a full pipe never stalls it, and to know it is this server that listens.
  let log = ''
  for (const stream of [proc.stdout, proc.stderr])
    void (async () => {
      for await (const text of stream.pipeThrough(new TextDecoderStream()))
        log = (log + text).slice(-20_000)
    })()
  const base = url.endsWith('/') ? url : url + '/'
  if (!opts.cmd) {
    // The port was free a moment ago, but another program may take it first: then that one would
    // answer here. Start again on another port.
    const until = Date.now() + 20_000
    while (!log.includes(' listening on ') && proc.exitCode === null && Date.now() < until)
      await Bun.sleep(20)
    if (proc.exitCode !== null && !opts.port && (opts.tries ?? 0) < 3)
      return startServer({ ...opts, dataDir, tries: (opts.tries ?? 0) + 1 })
  }
  await waitFor((opts.noUrl ? `http://127.0.0.1:${port}/` : base) + 'manifest.webmanifest')
  const cli = async (...args: string[]) => {
    const p = Bun.spawn([...BIN, ...args, '--data', dataDir], {
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [out, err, code] = [
      await new Response(p.stdout).text(),
      await new Response(p.stderr).text(),
      await p.exited,
    ]
    return { out, err, code }
  }
  return {
    base,
    port,
    dataDir,
    proc,
    cli,
    async code(scope: Scope = 'full', name?: string) {
      const r = await cli('access-code', '--scope', scope, ...(name ? ['--name', name] : []))
      const m = r.out.match(/\b([A-Z2-9]{3}) ([A-Z2-9]{3})\b/)
      if (!m) throw new Error(`no code in: ${r.out}${r.err}`)
      return m[1] + m[2]
    },
    /** Stops it like Docker does; `now` kills it without waiting for work in progress. */
    async stop(now = false) {
      proc.kill(now ? 9 : undefined)
      await proc.exited
    },
  }
}

// The web app's wire format, so dates go both ways as Date.
const rpc = new RPCSerializer()

/** Like a browser tab: keeps the session cookie and calls oRPC procedures. */
export function client(base: string, init: { cookie?: string; bearer?: string } = {}) {
  let cookie = init.cookie ?? ''
  const headers = () => ({
    ...(cookie ? { cookie } : {}),
    ...(init.bearer ? { authorization: `Bearer ${init.bearer}` } : {}),
  })
  return {
    get cookie() {
      return cookie
    },
    async call<T = any>(
      proc: string,
      input: unknown = {},
    ): Promise<{ status: number; data: T; error: any }> {
      const res = await fetch(new URL(`api/rpc/${proc.replace(/\./g, '/')}`, base), {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers() },
        body: JSON.stringify(rpc.serializeJson(input)),
      })
      const set = res.headers.get('set-cookie')
      if (set) cookie = set.split(';')[0]
      // With files in it, an answer is a form.
      if (res.headers.get('content-type')?.startsWith('multipart/'))
        return { status: res.status, data: rpc.deserialize(await res.formData()) as T, error: null }
      const body: any = await res.json().catch(() => ({}))
      const data = res.ok ? (rpc.deserializeJson(body) as T) : body.json
      return { status: res.status, data, error: res.ok ? null : body.json }
    },
    /** Calls something that should be refused, and returns what the person is told: "400 Why". */
    async err(proc: string, input: unknown = {}): Promise<string> {
      const r = await this.call(proc, input)
      return `${r.status} ${r.error?.message}`
    },
    async ok<T = any>(proc: string, input: unknown = {}): Promise<T> {
      const r = await this.call<T>(proc, input)
      if (r.status !== 200) throw new Error(`${proc} -> ${r.status} ${JSON.stringify(r.error)}`)
      return r.data
    },
    fetch: (path: string, init2: RequestInit = {}) =>
      fetch(new URL(path, base), {
        ...init2,
        headers: { ...headers(), ...(init2.headers as any) },
      }),
  }
}

export async function signIn(s: Server, scope: Scope = 'full', name?: string) {
  const c = client(s.base)
  await c.ok('auth.redeem', { code: await s.code(scope, name) })
  return c
}

/** Waits until a post has this status (published, failed...) and returns it. */
export const waitForPost = (c: Client, id: string, status: string, ms?: number) =>
  until(async () => {
    const p = await c.ok('posts.get', { id })
    return p.status === status && p
  }, ms)

/** The last warnings of the newest server: often why something never came. */
function warned() {
  const log = join(newest, 'logs', 'wingpost.log')
  if (!newest || !existsSync(log)) return ''
  const lines = readFileSync(log, 'utf8').split('\n')
  const last = lines.filter((l) => / (WARN|ERROR) /.test(l)).slice(-5)
  return last.length ? `\nThe server said:\n${last.join('\n').slice(0, 2000)}` : ''
}

export async function until<T>(
  fn: () => Promise<T | undefined | false | null>,
  // More than anything needs: a busy CI machine may stand still for seconds.
  ms = 20_000,
  step = 100,
): Promise<T> {
  const end = Date.now() + ms
  let last: any
  while (Date.now() < end) {
    last = await fn()
    if (last) return last
    await Bun.sleep(step)
  }
  throw new Error(`Timed out; last value: ${JSON.stringify(last)}${warned()}`)
}

// Tests about dates use ones still to come, worked out from today, so they pass in any year.

/** The day a time falls on in `zone`, as YYYY-MM-DD. */
export const dayIn = (zone: string, t: Date | number) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(t)

/**
 * When the clocks in `zone` next go forward (or back), at least two days from now: a time of
 * the day itself may have passed already.
 */
export function nextClockChange(zone: string, forward: boolean): Date {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' })
  const offset = (t: number) => {
    const m = f.format(t).match(/GMT([+-])(\d\d):(\d\d)/)
    return m ? (m[1] === '-' ? -1 : 1) * (+m[2] * 60 + +m[3]) : 0
  }
  // Clocks change on the hour or the half hour, so steps of 15 minutes land on the change.
  const step = 15 * 60_000
  let t = Math.ceil((Date.now() + 2 * 86400_000) / step) * step
  for (const end = t + 400 * 86400_000; t < end; t += step) {
    const d = offset(t + step) - offset(t)
    if (d && d > 0 === forward) return new Date(t + step)
  }
  throw new Error(`The clocks in ${zone} do not change`)
}

/** A year still to come whose calendar is the same as `year`'s: each date on the same weekday. */
export function yearLike(year: number) {
  const leap = (y: number) => new Date(Date.UTC(y, 1, 29)).getUTCDate() === 29
  const jan1 = (y: number) => new Date(Date.UTC(y, 0, 1)).getUTCDay()
  for (let y = new Date().getUTCFullYear() + 1; ; y++)
    if (jan1(y) === jan1(year) && leap(y) === leap(year)) return y
}

/** Adds the first account on a platform, unless it is there already. */
async function have(c: Client, platform: string) {
  if (!(await c.ok<any[]>('channels.list')).some((x) => x.id === platform))
    await c.ok('channels.add', { platform })
}

/** Clicks Connect and gets through the platform's sign-in page, as a person would. */
export async function signInOn(c: Client, id: string, platform = id, code = 'good-code') {
  const { url } = await c.ok('channels.connect', { id })
  const state = new URL(url).searchParams.get('state')
  return c.fetch(`oauth/${platform}/callback?code=${code}&state=${state}`, { redirect: 'manual' })
}

export const X_KEYS = { clientId: 'x-id', clientSecret: 'x-secret' }

/** Connects the three mock channels the way a person would in Settings › Channels. */
export async function connectAll(c: Client) {
  await have(c, 'bluesky')
  await c.ok('channels.saveKeys', {
    id: 'bluesky',
    keys: { handle: 'me.bsky.social', appPassword: 'app-pass-1234' },
  })
  await c.ok('channels.test', { id: 'bluesky' })
  await have(c, 'x')
  await c.ok('channels.saveKeys', { id: 'x', keys: X_KEYS })
  await signInOn(c, 'x')
  await have(c, 'facebook')
  await c.ok('channels.saveKeys', { id: 'facebook', keys: { appId: '123', appSecret: 'sec' } })
  await signInOn(c, 'facebook')
}

/** Connects the mock Mastodon account: its server, then signing in there. */
export async function connectMastodon(c: Client) {
  await have(c, 'mastodon')
  await c.ok('channels.saveKeys', { id: 'mastodon', keys: { server: 'social.example' } })
  const back = await signInOn(c, 'mastodon')
  if (!back.headers.get('location')?.includes('connected=1'))
    throw new Error(`Mastodon sign-in refused: ${back.headers.get('location')}`)
  return c.ok('channels.test', { id: 'mastodon' })
}

/** Connects the mock Pixelfed account: its server, then signing in there. */
export async function connectPixelfed(c: Client) {
  await have(c, 'pixelfed')
  await c.ok('channels.saveKeys', { id: 'pixelfed', keys: { server: 'pixels.example' } })
  const back = await signInOn(c, 'pixelfed')
  if (!back.headers.get('location')?.includes('connected=1'))
    throw new Error(`Pixelfed sign-in refused: ${back.headers.get('location')}`)
}

/** Connects the mock Misskey account: its server, then letting Wingpost in there. */
export async function connectMisskey(c: Client) {
  await have(c, 'misskey')
  await c.ok('channels.saveKeys', { id: 'misskey', keys: { server: 'misskey.example' } })
  const back = await backFromMisskey(c)
  if (!back.headers.get('location')?.includes('connected=1'))
    throw new Error(`Misskey sign-in refused: ${back.headers.get('location')}`)
}
/** Starts a sign-in on Misskey and comes back from its page, as the browser does. */
export async function backFromMisskey(c: Client, id = 'misskey') {
  const { url } = await c.ok('channels.connect', { id })
  const back = new URL(new URL(url).searchParams.get('callback')!)
  back.searchParams.set('session', new URL(url).pathname.split('/').at(-1)!)
  return c.fetch(`oauth/misskey/callback${back.search}`, { redirect: 'manual' })
}

/** Connects the mock Threads account: its app's keys, then signing in on Threads. */
export async function connectThreads(c: Client) {
  await have(c, 'threads')
  await c.ok('channels.saveKeys', { id: 'threads', keys: { appId: '55', appSecret: 'th-secret' } })
  await signInOn(c, 'threads')
}

/** Connects the mock Instagram account: its app's keys, then signing in on Instagram. */
export async function connectInstagram(c: Client) {
  await have(c, 'instagram')
  await c.ok('channels.saveKeys', {
    id: 'instagram',
    keys: { appId: '66', appSecret: 'ig-secret' },
  })
  await signInOn(c, 'instagram')
}

/** Connects the mock Instagram account linked to the Facebook Page: signing in with Facebook. */
export async function connectInstagramFb(c: Client) {
  await have(c, 'instagram-fb')
  await c.ok('channels.saveKeys', {
    id: 'instagram-fb',
    keys: { appId: '123', appSecret: 'sec' },
  })
  await signInOn(c, 'instagram-fb')
}

/** Connects the mock LinkedIn profile: its app's keys, then signing in on LinkedIn. */
export async function connectLinkedIn(c: Client) {
  await have(c, 'linkedin')
  await c.ok('channels.saveKeys', {
    id: 'linkedin',
    keys: { clientId: 'li-app', clientSecret: 'li-secret' },
  })
  await signInOn(c, 'linkedin')
}

/** Connects the mock YouTube channel: its app's keys, then signing in at Google. */
export async function connectYouTube(c: Client) {
  await have(c, 'youtube')
  await c.ok('channels.saveKeys', {
    id: 'youtube',
    keys: { clientId: 'g-app', clientSecret: 'g-secret' },
  })
  return signInOn(c, 'youtube')
}

/** Connects the mock blog that takes Micropub. */
export async function connectMicropub(c: Client) {
  await have(c, 'micropub')
  const keys = { site: 'https://micro.example/', token: 'mp-token' }
  await c.ok('channels.saveKeys', { id: 'micropub', keys })
  return c.ok('channels.test', { id: 'micropub' })
}

/** Connects the mock blog at Blogger: its app's keys, then signing in with Google. */
export async function connectBlogger(c: Client) {
  await have(c, 'blogger')
  const keys = { clientId: 'g-app', clientSecret: 'g-secret' }
  await c.ok('channels.saveKeys', { id: 'blogger', keys })
  return signInOn(c, 'blogger', 'blogger', 'blog-code')
}

/** Connects the mock blog at WordPress.com: its app's keys, then signing in there. */
export async function connectWordPressCom(c: Client) {
  await have(c, 'wordpress-com')
  const keys = { clientId: 'wc-app', clientSecret: 'wc-secret' }
  await c.ok('channels.saveKeys', { id: 'wordpress-com', keys })
  return signInOn(c, 'wordpress-com')
}

/** Connects the mock Tumblr blog: its app's keys, then signing in at Tumblr. */
export async function connectTumblr(c: Client) {
  await have(c, 'tumblr')
  const keys = { clientId: 'tb-app', clientSecret: 'tb-secret' }
  await c.ok('channels.saveKeys', { id: 'tumblr', keys })
  return signInOn(c, 'tumblr')
}

/** Connects the mock Telegram channel @mychannel with the bot token. */
export async function connectTelegram(c: Client) {
  await have(c, 'telegram')
  await c.ok('channels.saveKeys', {
    id: 'telegram',
    keys: { botToken: '42:tg-secret', chat: '@mychannel' },
  })
  return c.ok('channels.test', { id: 'telegram' })
}

/** Connects a mock Zernio channel (zernio-x, zernio-linkedin...) with the Zernio API key. */
export async function connectZernio(c: Client, platform = 'zernio-x') {
  await have(c, platform)
  await c.ok('channels.saveKeys', { id: platform, keys: { apiKey: 'sk_test' } })
  return c.ok('channels.test', { id: platform })
}

/** Connects a mock Buffer channel (buffer-x, buffer-linkedin...) with the Buffer API key. */
export async function connectBuffer(c: Client, platform = 'buffer-x') {
  const here = (await c.ok<any[]>('channels.list')).some((x) => x.appOf === 'Buffer')
  const { id } = await c.ok('channels.add', { platform, ...(here && { app: 'buffer' }) })
  if (!here) await c.ok('channels.saveKeys', { id, keys: { apiKey: 'buffer-key' } })
  return c.ok('channels.test', { id })
}

export const DISCORD_HOOK = 'https://discord.com/api/webhooks/111/dc-secret'

/** Connects the mock Discord webhook. */
export async function connectDiscord(c: Client) {
  await have(c, 'discord')
  await c.ok('channels.saveKeys', { id: 'discord', keys: { webhook: DISCORD_HOOK } })
  return c.ok('channels.test', { id: 'discord' })
}

export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM45MgDAALYARBHDarQAAAAAElFTkSuQmCC',
  'base64',
)

/** The smallest GIF: one pixel. */
export const GIF = Buffer.from('GIF89a\x01\0\x01\0\0\0\0;', 'latin1')
/** The PNG as a WebP. */
export const WEBP = await new Bun.Image(PNG).webp().blob()

/**
 * A real PNG photo of random noise, w x h: about 3 bytes a pixel, as noise does not compress.
 * `clear` makes its left half see-through. `plain` makes it all black: tiny on disk at any size.
 */
export function photo(w: number, h: number, clear = false, plain = false) {
  const bpp = clear ? 4 : 3
  const rows = plain ? Buffer.alloc((w * bpp + 1) * h) : randomBytes((w * bpp + 1) * h)
  for (let y = 0; y < h; y++) {
    rows[y * (w * bpp + 1)] = 0 // no filter
    if (clear)
      for (let x = 0; x < w; x++) rows[y * (w * 4 + 1) + 1 + x * 4 + 3] = x < w / 2 ? 0 : 255
  }
  const chunk = (type: string, data: Buffer) => {
    const b = Buffer.alloc(12 + data.length)
    b.writeUInt32BE(data.length)
    b.write(type, 4)
    data.copy(b, 8)
    b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length)
    return b
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(w)
  head.writeUInt32BE(h, 4)
  head.set([8, clear ? 6 : 2], 8) // 8-bit RGB, or RGBA
  return Buffer.concat([
    PNG.subarray(0, 8),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(rows, { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** The running server's database, to set up a test: waits out the server's writes, not fails. */
export function serverDb(s: { dataDir: string }) {
  const db = new Database(join(s.dataDir, 'wingpost.sqlite'))
  db.run('PRAGMA busy_timeout = 5000')
  return db
}

/**
 * A JPEG as a phone saves one taken upright: 300 x 200 pixels on their side, with an EXIF note
 * (orientation 6) to turn it to 200 x 300.
 */
export async function phonePhoto() {
  const jpg = await new Bun.Image(photo(300, 200)).jpeg().blob()
  const tiff = [0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0]
  const exif = [...new TextEncoder().encode('Exif\0\0'), ...tiff, 0, 0, 0, 0]
  const app1 = [0xff, 0xe1, 0, exif.length + 2, ...exif]
  return new Blob([jpg.slice(0, 2), new Uint8Array(app1), jpg.slice(2)], { type: 'image/jpeg' })
}

/**
 * Starts watching the server's memory (Linux): the returned function says by how many MB its
 * peak rose since. The peak is reset first, so earlier work cannot hide a rise.
 */
export function memoryRise(s: Server) {
  const status = () => readFileSync(`/proc/${s.proc.pid}/status`, 'utf8')
  const mb = (k: string) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(status())![1]) / 1024
  writeFileSync(`/proc/${s.proc.pid}/clear_refs`, '5')
  const base = mb('VmRSS')
  return () => mb('VmHWM') - base
}

/**
 * Starts counting the server's work (Linux): the returned function says how many ms of processor
 * time it used since, so other tests running at the same time do not count.
 */
export function cpuUsed(s: Server) {
  // User and system time are fields 14 and 15, in hundredths of a second; the name may have spaces.
  const ms = () => {
    const f = readFileSync(`/proc/${s.proc.pid}/stat`, 'utf8').split(') ')[1].split(' ')
    return (Number(f[11]) + Number(f[12])) * 10
  }
  const base = ms()
  return () => ms() - base
}

/** Sends a file to the media library the way the app does: the file as the body. */
export const sendFile = (c: Client, data: BlobPart, name: string, alt = '') =>
  c.fetch(`api/media?name=${encodeURIComponent(name)}&alt=${encodeURIComponent(alt)}`, {
    method: 'POST',
    body: new Blob([data]),
  })

/** Adds a file to the media library and returns it. */
export async function upload(c: Client, data: BlobPart, name: string, alt = '') {
  const r = await sendFile(c, data, name, alt)
  if (r.status !== 200) throw new Error(`upload ${r.status} ${await r.text()}`)
  return r.json()
}

export const uploadPng = (c: Client, name = 'shot.png', alt = 'A tiny test image') =>
  upload(c, PNG, name, alt)

/** Sends a video's still, as the browser does after uploading it. */
export const sendStill = (c: Client, id: string, picture: BlobPart, at: number | null = 1) =>
  c.fetch(`api/media/${id}/still${at === null ? '' : `?at=${at}`}`, {
    method: 'POST',
    body: new Blob([picture]),
  })

/** An upright MP4 a browser plays (VP9): 4 seconds, the first two red, then green. */
export const FILM = Buffer.from(
  'AAAAHGZ0eXBpc29tAAACAGlzb21pc28ybXA0MQAAA89tb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoAAAPoAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAC+XRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAPoAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAWgAAAKAAAAAAACRlZHRzAAAAHGVsc3QAAAAAAAAAAQAAD6AAAAAAAAEAAAAAAnFtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAACgAAACgAFXEAAAAAAAtaGRscgAAAAAAAAAAdmlkZQAAAAAAAAAAAAAAAFZpZGVvSGFuZGxlcgAAAAIcbWluZgAAABR2bWhkAAAAAQAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAB3HN0YmwAAACoc3RzZAAAAAAAAAABAAAAmHZwMDkAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAWgCgAEgAAABIAAAAAAAAAAEYTGF2YzYwLjMxLjEwMiBsaWJ2cHgtdnA5AAAAAAAAAAAY//8AAAAUdnBjQwEAAAAACoICAgIAAAAAAApmaWVsAQAAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAAAHYAAAB2AAAAAYc3R0cwAAAAAAAAABAAAAKAAABAAAAAAwc3RzcwAAAAAAAAAIAAAAAQAAAAYAAAALAAAAEAAAABUAAAAaAAAAHwAAACQAAAAcc3RzYwAAAAAAAAABAAAAAQAAACgAAAABAAAAtHN0c3oAAAAAAAAAAAAAACgAAAAuAAAAEgAAABIAAAASAAAAEgAAAC4AAAASAAAAEgAAABIAAAASAAAALgAAABIAAAASAAAAEgAAABIAAAAuAAAAEgAAABIAAAASAAAAEgAAAC4AAAASAAAAEgAAABIAAAASAAAALgAAABIAAAASAAAAEgAAABIAAAAuAAAAEgAAABIAAAASAAAAEgAAAC4AAAASAAAAEgAAABIAAAASAAAAFHN0Y28AAAAAAAAAAQAAA/sAAABidWR0YQAAAFptZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAAC1pbHN0AAAAJal0b28AAAAdZGF0YQAAAAEAAAAATGF2ZjYwLjE2LjEwMAAAAAhmcmVlAAADuG1kYXSCSYNCAAWQCfYAOCQcGEoAADBgAAATv//4cxAACP////cU2/////6sdZH0vDGQhgBAkpwAUAAAAyAAAFk5RtAAhgBAkpwATuAAAyAAAFk5RtAAhgBAkpwAUAAAAyAAAFk5RtAAhgBAkpwATUAAAyAAAFk5RtAAgkmDQgAFkAn2ADgkHBhKAAAwYAAAE7//+HMQAAj////3FNv////+rHWR9LwxkIYAQJKcAE7gAAMgAABZOUbQAIYAQJKcAFAAAAMgAABZOUbQAIYAQJKcAEogAAMgAABZOUbQAIYAQJKcAFAAAAMgAABZOUbQAIJJg0IABZAJ9gA4JBwYSgAAMGAAABO///hzEAAI////9xTb/////qx1kfS8MZCGAECSnABQAAADIAAAWTlG0ACGAECSnABNQAADIAAAWTlG0ACGAECSnABQAAADIAAAWTlG0ACGAECSnABO4AADIAAAWTlG0ACCSYNCAAWQCfYAOCQcGEoAADBgAAATv//4cxAACP////cU2/////6sdZH0vDGQhgBAkpwASiAAAyAAAFk5RtAAhgBAkpwAUAAAAyAAAFk5RtAAhgBAkpwATuAAAyAAAFk5RtAAhgBAkpwAUAAAAyAAAFk5RtAAgkmDQgAFkAn2ADgkHBhKAAAwYAAAHN///DmIAAR////7im3////+IiI+l4YyAIYAQJKcAFAAAAMgAABZOUbQAIYAQJKcAE7gAAMgAABZOUbQAIYAQJKcAFAAAAMgAABZOUbQAIYAQJKcAEogAAMgAABZOUbQAIJJg0IABZAJ9gA4JBwYSgAAMGAAABzf//w5iAAEf///+4pt/////iIiPpeGMgCGAECSnABO4AADIAAAWTlG0ACGAECSnABQAAADIAAAWTlG0ACGAECSnABNQAADIAAAWTlG0ACGAECSnABQAAADIAAAWTlG0ACCSYNCAAWQCfYAOCQcGEoAADBgAAAc3//8OYgABH////uKbf////4iIj6XhjIAhgBAkpwAUAAAAyAAAFk5RtAAhgBAkpwASiAAAyAAAFk5RtAAhgBAkpwAUAAAAyAAAFk5RtAAhgBAkpwATuAAAyAAAFk5RtAAgkmDQgAFkAn2ADgkHBhKAAAwYAAAHN///DmIAAR////7im3////+IiI+l4YyAIYAQJKcAE1AAAMgAABZOUbQAIYAQJKcAFAAAAMgAABZOUbQAIYAQJKcAE7gAAMgAABZOUbQAIYAQJKcAFAAAAMgAABZOUbQAA==',
  'base64',
)

/**
 * A film as a phone saves one: with where it was filmed, in each of the three ways they write it, and
 * a GoPro's track of the way it went.
 */
export function filmWithPlace() {
  const box = (type: string, inside: Buffer) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(8 + inside.length)
    head.write(type, 4, 'latin1')
    return Buffer.concat([head, inside])
  }
  /** With its size in 64 bits, as a file may have it. */
  const largeBox = (type: string, inside: Buffer) => {
    const head = Buffer.alloc(16)
    head.writeUInt32BE(1, 0)
    head.write(type, 4, 'latin1')
    head.writeBigUInt64BE(BigInt(inside.length + 16), 8)
    return Buffer.concat([head, inside])
  }
  // Android's, then an iPhone's beside the camera's name, then an older one in numbers.
  const text = box('\xa9xyz', Buffer.from('\0\x12\x15\xc7+51.5005-000.1246/', 'latin1'))
  const apple = box(
    'meta',
    Buffer.from('com.apple.quicktime.make Apple +51.5005-000.1246+017.250/'),
  )
  const numbers = box('loci', Buffer.from('\0\0\0\0\x15\xc7Westminster\0', 'latin1'))
  const film = readFileSync(join(import.meta.dir, 'film.mp4'))
  const at = film.lastIndexOf('moov') - 4 // the last box, so nothing behind it moves
  const kind = box(
    'stsd',
    Buffer.concat([
      Buffer.from([0, 0, 0, 0, 0, 0, 0, 2]),
      box('text', Buffer.alloc(8)),
      box('gpmd', Buffer.alloc(8)),
    ]),
  )
  const way = largeBox('trak', box('mdia', box('minf', box('stbl', kind))))
  const note = Buffer.concat([way, box('udta', Buffer.concat([text, apple, numbers]))])
  film.writeUInt32BE(film.readUInt32BE(at) + note.length, at)
  return Buffer.concat([film, note])
}

/**
 * A proxy in front of the server at `base`: `answers` may answer a request itself. Returns its
 * address and how to stop it.
 */
export function proxyTo(
  base: string,
  answers: (path: string, bytes: number) => Response | 'lost' | void,
) {
  const proxy = Bun.serve({
    port: 0,
    async fetch(req) {
      const { pathname, search } = new URL(req.url)
      const body = await req.arrayBuffer()
      const own = answers(pathname, body.byteLength)
      if (own instanceof Response) return own
      const theirs = await fetch(new URL(pathname + search, base), {
        method: req.method,
        headers: req.headers,
        body: body.byteLength ? body : undefined,
        decompress: false,
      })
      // Done there, but its answer never comes back.
      return own === 'lost' ? new Response('Bad gateway', { status: 502 }) : theirs
    },
  })
  return {
    // The server's own host name, so a sign-in there holds here.
    base: `http://${new URL(base).hostname}:${proxy.port}/`,
    stop: () => proxy.stop(true),
  }
}

/** Uploads a tiny MP4, its length and size not known, as clip.mp4. */
export const uploadMp4 = (c: Client) => upload(c, mp4(0), 'clip.mp4')

/**
 * A small MP4 that says it is `seconds` long, with its header (moov) after the video data, as many
 * cameras write it, and that data in a box with a 64-bit size. With `size`, a sound track and then
 * a picture track of that size (`turned`: stored sideways, as phones film upright video). `bytes`:
 * how big the file is. `format`: how the picture is written ('hvc1' for HEVC).
 */
export function mp4(
  seconds: number,
  size?: { width: number; height: number; turned?: boolean; format?: string },
  bytes = 0,
) {
  const box = (type: string, ...parts: Uint8Array[]) => {
    const body = Buffer.concat(parts)
    const head = Buffer.alloc(8)
    head.writeUInt32BE(8 + body.length)
    head.write(type, 4, 'latin1')
    return Buffer.concat([head, body])
  }
  const mvhd = Buffer.alloc(100) // version 0: times, then the time scale and length at 12 and 16
  mvhd.writeUInt32BE(600, 12)
  mvhd.writeUInt32BE(Math.round(seconds * 600), 16)
  // A track header (version 0): its matrix at 40, then width and height at 76 and 80 (16.16).
  const track = (w: number, h: number, turned = false, format = 'avc1') => {
    const tkhd = Buffer.alloc(84)
    tkhd.writeInt32BE(turned ? 0 : 0x10000, 40)
    tkhd.writeInt32BE(turned ? 0x10000 : 0, 44)
    tkhd.writeInt32BE(turned ? -0x10000 : 0, 52)
    tkhd.writeInt32BE(turned ? 0 : 0x10000, 56)
    tkhd.writeUInt32BE(w * 65536, 76)
    tkhd.writeUInt32BE(h * 65536, 80)
    const stsd = box('stsd', Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), box(format, Buffer.alloc(78)))
    const mdia = box('mdia', box('minf', box('stbl', stsd)))
    return box('trak', box('tkhd', tkhd), mdia)
  }
  const tracks = size ? [track(0, 0), track(size.width, size.height, size.turned, size.format)] : []
  const ftyp = box('ftyp', Buffer.from('isom\0\0\0\0'))
  const moov = box('moov', box('mvhd', mvhd), ...tracks)
  const mdat = Buffer.alloc(bytes ? bytes - ftyp.length - moov.length : 1016)
  mdat.writeUInt32BE(1)
  mdat.write('mdat', 4, 'latin1')
  mdat.writeBigUInt64BE(BigInt(mdat.length), 8)
  return new Uint8Array(Buffer.concat([ftyp, mdat, moov]))
}

/** Calls the MCP endpoint with a bearer token. */
export function mcpClient(base: string, token: string) {
  let id = 0
  return async (method: string, params: unknown = {}) => {
    const r = await fetch(new URL('mcp', base), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'accept': 'application/json, text/event-stream',
        'authorization': `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    })
    return { status: r.status, body: await r.json().catch((): any => null) }
  }
}

/**
 * What is cut off on a screen `width` wide: what sticks out past its edge, and words clipped by
 * their box without a "…". A row made to scroll sideways may hold more than fits.
 * (Measured against the screen's width: the page grows wider when something sticks out.)
 */
export function cutOff(page: Page, width: number) {
  return page.evaluate((width) => {
    // A row made to scroll sideways is narrower than the screen and does not scroll down. A sheet
    // or a dialog that scrolls down is not one: what sticks out of it is cut off.
    const sideways = (p: Element) =>
      ['auto', 'scroll'].includes(getComputedStyle(p).overflowX) &&
      p.clientWidth < width - 1 &&
      p.scrollHeight <= p.clientHeight + 1
    const clips = (p: Element) => ['hidden', 'clip'].includes(getComputedStyle(p).overflowX)
    const name = (e: Element) => `${e.tagName.toLowerCase()}.${e.className}`
    const out = []
    for (const e of document.querySelectorAll('body *')) {
      const r = e.getBoundingClientRect()
      let free = false
      for (let p = e.parentElement; p && !free; p = p.parentElement) free = sideways(p) || clips(p)
      if (r.width > 0 && r.right > width + 1 && !free) out.push(name(e))
    }
    const words = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    for (let t = words.nextNode(); t; t = words.nextNode()) {
      range.selectNodeContents(t)
      const r = range.getBoundingClientRect()
      if (!r.width || !t.textContent!.trim()) continue
      // The right edge it must stay within: the screen's, or that of a box that clips it.
      let edge = width
      let free = false
      for (let p = t.parentElement; p && !free; p = p.parentElement) {
        const s = getComputedStyle(p)
        // Cut on purpose: with a "…", or hidden for screen readers only (a 1px box).
        free = sideways(p) || s.textOverflow === 'ellipsis' || (clips(p) && p.clientWidth <= 1)
        if (clips(p))
          edge = Math.min(edge, p.getBoundingClientRect().left + p.clientLeft + p.clientWidth)
      }
      if (r.right > edge + 1 && !free)
        out.push(`"${t.textContent!.trim().slice(0, 30)}" in ${name(t.parentElement!)}`)
    }
    return out
  }, width)
}

/** A phone's push keys, and how it reads a notification sent to it (RFC 8291, as browsers do). */
export function phoneKeys() {
  const ua = createECDH('prime256v1')
  const uaPub = ua.generateKeys()
  const auth = randomBytes(16)
  const keys = { p256dh: uaPub.toString('base64url'), auth: auth.toString('base64url') }
  const read = (sent: unknown) => {
    const body = Buffer.from(sent as Uint8Array)
    const salt = body.subarray(0, 16)
    const idlen = body[20]
    const asPub = body.subarray(21, 21 + idlen)
    const ct = body.subarray(21 + idlen)
    // A browser drops one longer than it says it is.
    if (body.readUInt32BE(16) < ct.length) throw new Error('The record size is too small')
    const shared = ua.computeSecret(asPub)
    const info = Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub])
    const ikm = Buffer.from(hkdfSync('sha256', shared, auth, info, 32))
    const derive = (label: string, n: number) =>
      Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from(`Content-Encoding: ${label}\0`), n))
    const dec = createDecipheriv('aes-128-gcm', derive('aes128gcm', 16), derive('nonce', 12))
    dec.setAuthTag(ct.subarray(ct.length - 16))
    const plain = Buffer.concat([dec.update(ct.subarray(0, ct.length - 16)), dec.final()])
    const said = JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString())
    // What Safari asks of one it is to show even when the service worker does not.
    const { title, body: text, tag, navigate } = said.notification
    if (said.web_push !== 8030 || !title || !URL.canParse(navigate))
      throw new Error(`Safari cannot show this by itself: ${JSON.stringify(said)}`)
    return { title, body: text, tag, url: navigate, badge: said.app_badge }
  }
  return { keys, read }
}
