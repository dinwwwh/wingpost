import type { Database } from 'bun:sqlite'
import { chmodSync, existsSync, renameSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { BRAND } from '../brand'
import { Audit } from './audit'
import { AuthStore } from './auth/store'
import {
  type DB,
  dropDatabase,
  migrate,
  type Migration,
  openDatabase,
  orm,
  upgradedCopy,
} from './db'
import { errMsg, httpUrl, noAccess, Unreached, UserError } from './errors'
import { Files } from './files'
import { Jobs } from './jobs'
import { createLogger, type Logger } from './log'
import { coreMigrations } from './migrations'
import {
  applyPendingRestore,
  backupsDir,
  copyDatabase,
  dropOlderCopies,
  dropRestoreNote,
  restoreNote,
} from './restore'
import { diskFull, hasRoom, makeDataDir } from './running'
import { Secrets } from './secrets'
import { Settings } from './settings'

/**
 * An app plugs into the core with migrations and a setup hook. The core never imports app code.
 */
export type AppModule = {
  migrations: Migration[]
  setup?: (inst: Instance) => void
  /** Settings that stay as they are now when a backup or rollback is put back, like sign-ins. */
  keep?: string[]
}

type InstanceOptions = {
  dataDir: string
  /** A fixed public URL (for a server that hosts many folders). Without it, the URL saved in the app is used. */
  baseUrl?: string
  /** Used until a public URL is saved, e.g. http://localhost:8080. */
  defaultUrl?: string
  app?: AppModule
  quiet?: boolean
  now?: () => Date
  fetch?: typeof fetch
  /** Opens a WebSocket to another server (Nostr's relays). */
  socket?: (url: string) => WebSocket
  /** Outbound requests (platform APIs) give up after this long. Default 2 minutes. */
  upstreamTimeoutMs?: number
  /** Longer work is answered in steps (see `longWork`). Default 25 seconds. */
  answerWithinMs?: number
  /** Resolves a host name to its addresses (used to refuse private addresses). Default: system DNS. */
  lookup?: (host: string) => Promise<string[]>
  /** Stops the server so its supervisor (Docker's restart policy) starts it again. Only `serve` sets it. */
  restart?: () => void
  /** Runs before the database is upgraded, e.g. to make sure no server runs on it. */
  beforeUpgrade?: () => void
}

/** Every migration this version knows: a backup or copy with others was made by a newer one. */
export const allMigrations = (app?: AppModule) => [...coreMigrations, ...(app?.migrations ?? [])]

/**
 * Everything that belongs to one data folder. A single-user server has one; a multi-tenant
 * server would open one per tenant folder. Nothing in here touches global state.
 */
export class Instance {
  readonly dataDir: string
  readonly #fixedUrl: URL | null
  readonly #defaultUrl: URL
  /** Raw SQLite handle: migrations, backups, PRAGMAs. Queries go through `db`. */
  readonly sqlite: Database
  readonly db: DB
  readonly settings: Settings
  readonly secrets: Secrets
  readonly files: Files
  readonly jobs: Jobs
  readonly auth: AuthStore
  readonly audit: Audit
  readonly log: Logger
  readonly now: () => Date
  readonly fetch: typeof fetch
  /** How long an outside service may go without answering before a call to it fails. */
  readonly upstreamTimeoutMs: number
  readonly answerWithinMs: number
  readonly lookup: (host: string) => Promise<string[]>
  readonly socket: (url: string) => WebSocket
  readonly restart?: () => void
  /** Every migration this version knows, to refuse a backup from a newer one. */
  readonly migrationIds: string[]
  /** Migration ids this start applied. */
  readonly migrated: string[]
  /** Started on a backup just restored: what went out since it was made may be due again. */
  readonly restored: boolean
  /** The database that restore replaced, in today's layout, while this starts: it knows what went out since. */
  readonly replaced: string | null

  constructor(opts: InstanceOptions) {
    this.dataDir = resolve(opts.dataDir)
    makeDataDir(this.dataDir)
    // Saved keys and tokens are in the database as plain values: only the owner may read the folder.
    ownerOnly(this.dataDir, 0o700)
    this.#fixedUrl = opts.baseUrl ? normalizeBaseUrl(opts.baseUrl) : null
    this.#defaultUrl = normalizeBaseUrl(opts.defaultUrl ?? 'http://localhost:8080')
    this.now = opts.now ?? (() => new Date())
    this.upstreamTimeoutMs = opts.upstreamTimeoutMs ?? 120_000
    this.answerWithinMs = opts.answerWithinMs ?? 25_000
    this.fetch = withTimeout(opts.fetch ?? fetch, this.upstreamTimeoutMs)
    this.socket = opts.socket ?? ((url) => new WebSocket(url))
    this.lookup =
      opts.lookup ?? (async (host) => (await Bun.dns.lookup(host)).map((a) => a.address))
    this.log = createLogger(this.dataDir, `${BRAND.bin}.log`, opts.quiet)
    this.restart = opts.restart
    const all = allMigrations(opts.app)
    this.migrationIds = all.map((m) => m.id)
    // A restore asked for in Settings goes in before the database opens, and only in the server
    // (the one with `restart`, which holds the folder's lock): a command run beside a server that
    // is still stopping must not swap the database under it.
    const why = opts.restart && applyPendingRestore(this.dataDir, this.migrationIds)
    if (why) this.log.error('Could not restore the backup asked for in Settings', why)
    const file = join(this.dataDir, BRAND.dbFile)
    // Keep a copy of the database before changing its schema, for `rollback`. Older copies go only
    // once the upgrade is done: a failed one changed nothing, so the last copy is still the one.
    let copy = ''
    try {
      this.sqlite = openDatabase(file)
      ownerOnly(file, 0o600)
      this.migrated = migrate(this.sqlite, all, () => {
        opts.beforeUpgrade?.()
        copy = copyDatabase(this.dataDir, this.sqlite, 'pre-migrate', this.now().getTime())
      })
    } catch (e: any) {
      if (copy) rmSync(copy, { force: true })
      throw plainDbError(file, e)
    }
    if (copy) dropOlderCopies(this.dataDir, 'pre-migrate', copy)
    const restored = restoreNote(this.dataDir, this.sqlite, opts.app?.keep)
    this.db = orm(this.sqlite)
    this.settings = new Settings(this.db)
    // No longer used since secrets are plain (core:0001). Kept in backups/ so `rollback` to an
    // older version can read the copy made before the upgrade.
    const oldKey = join(this.dataDir, 'secret.key')
    if (existsSync(oldKey)) {
      renameSync(oldKey, join(backupsDir(this.dataDir), 'secret.key'))
    }
    this.secrets = new Secrets(this.db)
    this.files = new Files(this.dataDir)
    this.jobs = new Jobs(this.db, this.now, this.log)
    this.jobs.ready = (again) => this.#room(again)
    this.auth = new AuthStore(this.db, this.now)
    this.audit = new Audit(this.db, this.now, this.log)
    this.jobs.every('audit.prune', 60 * 60_000, 60_000, async () => this.audit.prune())
    this.jobs.every('jobs.prune', 86400_000, 60_000, async () => this.jobs.prune())
    this.jobs.every('files.sweep', 60 * 60_000, 60_000, async () => this.files.sweep())
    this.restored = !!restored?.restored
    let old = restored?.replaced ?? null
    const oldCopy = join(this.dataDir, '.replaced.sqlite')
    try {
      if (old) {
        upgradedCopy(old, oldCopy, all)
        old = oldCopy
      }
    } catch (e) {
      this.log.warn('could not upgrade a copy of the database the restore replaced', errMsg(e))
    }
    this.replaced = old
    if (restored) this.audit.add(null, 'backup.restore', restored.text)
    opts.app?.setup?.(this)
    // Only now: a start stopped before this does what a restore needs again.
    if (restored) {
      dropDatabase(oldCopy)
      dropRestoreNote(this.dataDir)
    }
  }

  /** The disk has no room left: jobs wait, as what they did could not be saved. */
  diskFull = false
  onDiskFull?: () => void
  #lookedAt = -Infinity

  /** Looks at the disk once a minute, and more often while it is full. */
  #room(again: boolean): boolean {
    const t = performance.now()
    if (!again && t - this.#lookedAt < (this.diskFull ? 15_000 : 60_000)) return !this.diskFull
    this.#lookedAt = t
    const full = !hasRoom(this.dataDir)
    if (full !== this.diskFull) {
      this.diskFull = full
      if (full) this.log.error('The disk is full: nothing is published until there is room')
      else this.log.info('The disk has room again')
      if (full) this.onDiskFull?.()
    }
    return !full
  }

  /** The public URL: fixed, else saved in Settings, else the default. Read each time, so a change from the CLI applies at once. */
  get baseUrl(): URL {
    if (this.#fixedUrl) return this.#fixedUrl
    const saved = this.settings.get<string | null>('publicUrl', null)
    return saved ? new URL(saved) : this.#defaultUrl
  }

  get urlSource(): 'fixed' | 'saved' | 'default' {
    if (this.#fixedUrl) return 'fixed'
    return this.settings.get<string | null>('publicUrl', null) ? 'saved' : 'default'
  }

  /** Saves the public URL. Callback URLs and links use it from then on. */
  setPublicUrl(raw: string): URL {
    if (this.#fixedUrl) throw new UserError('The public URL is set by the server.')
    const u = httpUrl(raw)
    if (!u) throw new UserError('Enter a full URL like https://post.example.com')
    const url = normalizeBaseUrl(u.toString())
    this.settings.set('publicUrl', url.toString())
    return url
  }

  /** Absolute URL for a path inside the app, honouring a sub-path base like https://x.com/wingpost/. */
  url(path = ''): string {
    return new URL(path.replace(/^\//, ''), this.baseUrl).toString()
  }

  get basePath(): string {
    return this.baseUrl.pathname
  }

  close() {
    this.jobs.stop()
    this.sqlite.close()
  }

  /** `using inst = new Instance(...)` closes it at the end of the block. */
  [Symbol.dispose]() {
    this.close()
  }
}

function normalizeBaseUrl(raw: string): URL {
  const u = new URL(raw)
  // "//wp" would read as another host in a link, and a cookie path cannot hold a ";".
  u.pathname = u.pathname.replace(/\/{2,}/g, '/').replaceAll(';', '%3B')
  if (!u.pathname.endsWith('/')) u.pathname += '/'
  u.search = ''
  u.hash = ''
  return u
}

/** Bytes in a request body we can measure (a file or bytes). */
function bodySize(b: unknown): number {
  if (b instanceof Blob) return b.size
  if (b instanceof ArrayBuffer || ArrayBuffer.isView(b)) return b.byteLength
  return 0
}

/** An upload gets one more second for every 64 KB: a home connection's uplink is slow. */
const UPLOAD_BYTES_PER_SEC = 64 * 1024

/** What fetch fails with before anything is sent. */
const NO_CONNECTION = new Set([
  'ConnectionRefused',
  'ECONNREFUSED',
  'FailedToOpenSocket',
  'ENOTFOUND',
  'EAI_AGAIN', // no DNS server answers: the usual one when the internet is down
  'ENETUNREACH',
  'ENETDOWN',
  'EHOSTUNREACH',
  'EAFNOSUPPORT',
])

/**
 * A stuck platform API must not hold the job queue forever. The answer must start in time; its
 * body (a big download) may take longer, as long as it keeps coming.
 */
function withTimeout(f: typeof fetch, base: number): typeof fetch {
  // Uploads under way share the line (a video going to six channels at once), so each may take as
  // long as all of them together.
  const uploads = new Set<{ size: number; shared: number }>()
  return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    // A streamed body (a form with files) says its size in content-length.
    const size = Number(new Headers(init.headers).get('content-length')) || bodySize(init.body)
    const mine = { size, shared: 0 }
    if (size) uploads.add(mine)
    const all = [...uploads].reduce((sum, x) => sum + x.size, 0)
    for (const x of uploads) x.shared = Math.max(x.shared, all)
    // A request to an address checked first (fetchPublicOnce) has the name in its Host header.
    const host =
      new Headers(init.headers).get('host') ??
      URL.parse(input instanceof Request ? input.url : String(input))?.host ??
      'the server'
    const stop = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const giveUpIn = (t: number, why: string) => {
      clearTimeout(timer)
      timer = setTimeout(() => stop.abort(new Error(why)), t)
    }
    // Race as well as abort, in case the underlying fetch ignores the signal.
    const gaveUp = new Promise<never>((_, reject) =>
      stop.signal.addEventListener('abort', () => reject(stop.signal.reason as Error), {
        once: true,
      }),
    )
    const start = Date.now()
    const waitOn = () => {
      const ms = base + Math.ceil(mine.shared / UPLOAD_BYTES_PER_SEC) * 1000
      const left = start + ms - Date.now()
      if (left > 0) timer = setTimeout(waitOn, left)
      else stop.abort(new Error(`No answer from ${host} after ${Math.round(ms / 1000)} s`))
    }
    waitOn()
    let res: Response
    try {
      res = await Promise.race([
        f(input, {
          ...init,
          signal: init.signal ? AbortSignal.any([init.signal, stop.signal]) : stop.signal,
        }),
        gaveUp,
      ])
    } catch (e) {
      clearTimeout(timer)
      if (stop.signal.aborted) throw new Error((stop.signal.reason as Error).message, { cause: e })
      const code = String((e as { code?: unknown } | null)?.code)
      if (NO_CONNECTION.has(code)) throw new Unreached(`Could not reach ${host}`, { cause: e })
      if (code === 'ECONNRESET') throw new Error(`The connection to ${host} was cut`, { cause: e })
      throw e
    } finally {
      uploads.delete(mine)
    }
    if (!res.body) {
      clearTimeout(timer)
      return res
    }
    const stalled = `${host} stopped sending for ${Math.round(base / 1000)} s`
    giveUpIn(base, stalled)
    const body = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        start(c) {
          stop.signal.addEventListener('abort', () => c.error(stop.signal.reason), { once: true })
        },
        transform(chunk, c) {
          giveUpIn(base, stalled)
          c.enqueue(chunk)
        },
        flush: () => clearTimeout(timer),
      }),
    )
    return new Response(body, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    })
  }) as typeof fetch
}

function ownerOnly(path: string, mode: number) {
  try {
    chmodSync(path, mode)
  } catch {}
}

/** SQLite's own words for a database this user cannot open, or a damaged one, made plain. */
function plainDbError(file: string, e: any) {
  const code = String(e?.code ?? '')
  if (code.startsWith('SQLITE_CANTOPEN') || code.startsWith('SQLITE_READONLY'))
    return noAccess(file, e)
  const full = diskFull(dirname(file), e)
  if (full) return full
  if (code.startsWith('SQLITE_CORRUPT') || code.startsWith('SQLITE_NOTADB'))
    return new Error(
      `The database ${file} is damaged (${e.message}). Restore a backup file: ${BRAND.bin} restore <file>.`,
      { cause: e },
    )
  return e
}
