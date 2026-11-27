#!/usr/bin/env bun
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { Command, Option } from 'commander'

import { startRecurring, wingpostApp } from './app'
import { appRoutes, exportAll } from './app/http'
import { appRouter } from './app/router'
import { BRAND } from './brand'
import { canPrompt, confirm, select, text } from './cli/prompt'
import { readConfig } from './config'
import { SingleUserProvider } from './core/auth/provider'
import { createBackup, listBackups, restoreBackup } from './core/backup'
import { openDatabase, pendingMigrations } from './core/db'
import { Instance } from './core/instance'
import { coreMigrations } from './core/migrations'
import { coreRouter } from './core/router'
import { isScope, SCOPE_LABEL } from './core/scopes'
import { createFetchHandler } from './core/server'
import { loadWebAssets } from './web/assets'

export const router = { ...coreRouter, ...appRouter }
export type AppRouter = typeof router

const COMMANDS = [
  { value: 'serve', label: 'Start the server', hint: 'serve' },
  { value: 'access-code', label: 'Make a sign-in code', hint: 'access-code' },
  { value: 'sessions', label: 'List signed-in sessions', hint: 'sessions' },
  { value: 'backup', label: 'Back up the data folder', hint: 'backup' },
  { value: 'restore', label: 'Restore a backup', hint: 'restore' },
  { value: 'export', label: 'Export posts and media', hint: 'export' },
  { value: 'reset-access', label: 'Sign out everyone', hint: 'reset-access' },
  { value: 'migrate', label: 'Migrate the database', hint: 'migrate' },
] as const

type Flags = Record<string, string | boolean | undefined>

/** The command line: commander parses it and prints help; each command then runs `run`. */
export function cli() {
  const program = new Command(BRAND.bin)
    .description(`${BRAND.name} ${BRAND.version}: a self-hosted social media scheduler`)
    .usage('[options] [command]')
    .version(`${BRAND.name} ${BRAND.version}`, '-v, --version', 'Print the version')
    .helpOption('-h, --help', 'Show help')
    .helpCommand('help [command]', 'Show help for a command')
    .option(
      '--data <dir>',
      `Data folder. Everything ${BRAND.name} keeps lives here (default ./data, /data in Docker)`,
    )
    .option('--port <n>', 'Port to listen on (default 8080)')
    .option('--host <addr>', 'Address to listen on (default 0.0.0.0)')
    .option('-y, --yes', 'Never ask; use flags and defaults')
    .option('--no-input', 'Same as --yes')
    .showHelpAfterError(`(run ${BRAND.bin} --help for every command)`)
    .addHelpText(
      'after',
      `
In a terminal, commands ask for what they need (scope, name, data folder, backup file,
confirmations) and options become optional. Pass --yes or --no-input to never ask.
Run with no command in a terminal to pick one from a menu.`,
    )
  const go =
    (cmd: string) =>
    async (...a: any[]) => {
      const c = a[a.length - 1] as Command
      await run(cmd, c.args, c.optsWithGlobals())
    }
  program
    .argument('[command]')
    .action(async (name: string | undefined, _o: unknown, c: Command) => {
      if (name) c.error(`error: unknown command '${name}'`, { exitCode: 2 })
      await run('', [], c.opts())
    })
  program
    .command('version', { hidden: true })
    .action(() => console.log(`${BRAND.name} ${BRAND.version}`))
  program.command('serve').description('Start the server (default)').action(go('serve'))
  program
    .command('access-code')
    .description('Print a one-time sign-in code')
    .addOption(
      new Option('--scope <scope>', 'What the new session may do (asked, or full)').choices([
        'read',
        'draft',
        'write',
        'full',
      ]),
    )
    .option('--name <name>', 'Name for the session, e.g. "iPhone"')
    .action(go('access-code'))
  program.command('sessions').description('List signed-in sessions').action(go('sessions'))
  program
    .command('reset-access')
    .description('Sign out every session and revoke every MCP token')
    .action(go('reset-access'))
  program
    .command('health')
    .description('Exit 0 if the server on --port answers (for Docker HEALTHCHECK)')
    .action(go('health'))
  program
    .command('url')
    .argument('[url]', 'New public URL, e.g. https://post.example.com/wingpost')
    .description('Show or set the public URL (also in Settings)')
    .action(go('url'))
  program.command('migrate').description('Apply database migrations and exit').action(go('migrate'))
  program.command('backup').description('Write a backup to <data>/backups').action(go('backup'))
  program
    .command('restore')
    .argument('[file.tar]', 'Backup to restore (asked in a terminal)')
    .description('Replace the data folder with a backup (stop the server first)')
    .action(go('restore'))
  program
    .command('export')
    .argument('[file.tar]', 'Where to save it')
    .description('Export posts, replies and media')
    .action(go('export'))
  return program
}

async function run(cmd: string, args: string[], flags: Flags) {
  const ask = canPrompt(flags)
  if (!cmd) cmd = ask ? await select(`What do you want to do?`, [...COMMANDS], 'serve') : 'serve'

  // Data folder: ask only when none was given and the default folder has no Wingpost in it yet.
  if (ask && flags.data === undefined && !existsSync(resolve('./data', BRAND.dbFile))) {
    flags.data = await text('Data folder', {
      initial: './data',
      validate: (v) => (v.trim() ? null : 'Enter a folder path'),
    })
  }
  const cfg = readConfig(flags as Record<string, string | boolean>)
  // Tuning knobs, mostly for end-to-end tests.
  const n = (k: string) =>
    process.env[`${BRAND.envPrefix}_${k}`]
      ? Number(process.env[`${BRAND.envPrefix}_${k}`])
      : undefined
  const open = (quiet = true) =>
    new Instance({
      dataDir: cfg.dataDir,
      defaultUrl: `http://localhost:${cfg.port}`,
      app: wingpostApp,
      quiet,
      fetch: upstreamFetch(),
      lookup: upstreamLookup(),
      upstreamTimeoutMs: n('UPSTREAM_TIMEOUT_MS'),
    })

  switch (cmd) {
    case 'serve': {
      const inst = open(false)
      const provider = new SingleUserProvider(inst)
      const web = await loadWebAssets()
      const handle = createFetchHandler({ provider, router, routes: appRoutes, web })
      const server = Bun.serve({
        port: cfg.port,
        hostname: cfg.host,
        maxRequestBodySize: 600 * 1024 * 1024,
        // /healthz answers outside any sub-path, for `wingpost health` (the image's HEALTHCHECK).
        fetch: (req) =>
          new URL(req.url).pathname === '/healthz' ? new Response('ok') : handle(req),
        idleTimeout: 120,
      })
      inst.jobs.retryBaseMs = n('RETRY_BASE_MS') ?? inst.jobs.retryBaseMs
      inst.jobs.start(n('JOB_INTERVAL_MS') ?? 5000)
      startRecurring(inst)
      inst.log.info(`${BRAND.name} ${BRAND.version} listening on ${server.url} as ${inst.baseUrl}`)
      inst.log.info(`Data folder: ${inst.dataDir}`)
      if (inst.urlSource === 'default')
        inst.log.warn(
          `No public URL saved yet. Sign in and confirm it in the app, or run \`${BRAND.bin} url https://your.domain\`.`,
        )
      if (!inst.auth.listSessions().length) {
        // In the image (see README), the command runs through docker or podman exec.
        const rt = existsSync('/.dockerenv')
          ? 'docker'
          : existsSync('/run/.containerenv')
            ? 'podman'
            : null
        const cmd = rt
          ? `${rt} exec -it ${BRAND.bin} ${BRAND.bin} access-code`
          : `${BRAND.bin} access-code --data ${cfg.dataDir}`
        inst.log.info(`Sign in: run \`${cmd}\` and enter the code at ${inst.baseUrl}`)
      }
      let stopping = false
      const stop = async () => {
        if (stopping) return
        stopping = true
        inst.log.info('Shutting down')
        void server.stop()
        await inst.jobs.drain()
        inst.close()
        process.exit(0)
      }
      process.on('SIGINT', () => void stop())
      process.on('SIGTERM', () => void stop())
      return
    }
    case 'access-code': {
      const scope = String(
        flags.scope ??
          (ask
            ? await select(
                'What can this session do?',
                [
                  { value: 'read', label: 'Read', hint: 'look, change nothing' },
                  { value: 'draft', label: 'Draft', hint: 'also drafts' },
                  {
                    value: 'write',
                    label: 'Write',
                    hint: 'also schedules, publishes and replies; no settings',
                  },
                  { value: 'full', label: 'Full', hint: 'everything' },
                ],
                'full',
              )
            : 'full'),
      )
      if (!isScope(scope)) throw new Error(`--scope must be read, draft or full`)
      const name =
        typeof flags.name === 'string'
          ? flags.name
          : ask
            ? (await text('Name this device (optional)', { placeholder: 'e.g. iPhone' })) ||
              undefined
            : undefined
      const inst = open()
      const { code, expiresAt } = inst.auth.createCode(scope, name)
      inst.audit.add(
        null,
        'session.code',
        `Made a sign-in code with ${SCOPE_LABEL[scope]} access${name ? ` for “${name}”` : ''}`,
      )
      const mins = Math.round((expiresAt.getTime() - Date.now()) / 60000)
      console.log(
        `\n  ${code.slice(0, 3)} ${code.slice(3)}\n\n  One-time code for ${SCOPE_LABEL[scope]} access. Enter it at ${inst.baseUrl} within ${mins} minutes.\n`,
      )
      inst.close()
      return
    }
    case 'sessions': {
      const inst = open()
      for (const s of inst.auth.listSessions())
        console.log(
          `${s.id}  ${SCOPE_LABEL[s.scope].padEnd(5)} ${s.name}  (last seen ${s.lastSeenAt.toISOString()})`,
        )
      inst.close()
      return
    }
    case 'reset-access': {
      if (ask && !(await confirm('Sign out every session and revoke every MCP token?', false)))
        return console.log('Nothing changed.')
      const inst = open()
      inst.auth.revokeAllSessions()
      for (const t of inst.auth.listApiTokens()) inst.auth.revokeApiToken(t.id)
      inst.audit.add(
        null,
        'session.reset',
        'Every session and MCP token was revoked from the server',
      )
      console.log(
        'Signed out every session and revoked every MCP token. Run access-code to sign in again.',
      )
      inst.close()
      return
    }
    case 'migrate': {
      const db = openDatabase(join(cfg.dataDir, BRAND.dbFile))
      const pending = pendingMigrations(db, [...coreMigrations, ...wingpostApp.migrations])
      db.close()
      open().close()
      console.log(pending.length ? `Applied: ${pending.join(', ')}` : 'Database is up to date.')
      return
    }
    case 'health': {
      const ok = await fetch(`http://127.0.0.1:${cfg.port}/healthz`, {
        signal: AbortSignal.timeout(4000),
      })
        .then((r) => r.ok)
        .catch(() => false)
      console.log(ok ? 'ok' : `No answer on port ${cfg.port}`)
      process.exit(ok ? 0 : 1)
    }
    case 'url': {
      const inst = open()
      try {
        if (args[0]) {
          const u = inst.setPublicUrl(args[0])
          inst.audit.add(
            null,
            'settings.url',
            `Changed the public URL to ${u} from the command line`,
          )
        }
        console.log(
          inst.urlSource === 'default' ? `${inst.baseUrl} (not saved yet)` : String(inst.baseUrl),
        )
      } finally {
        inst.close()
      }
      return
    }
    case 'backup': {
      const inst = open()
      const b = await createBackup(inst, 'manual')
      inst.audit.add(null, 'backup.create', `Made a backup from the command line: ${b.name}`)
      console.log(join(inst.dataDir, 'backups', b.name))
      inst.close()
      return
    }
    case 'restore': {
      let file = args[0]
      if (!file && ask) {
        const list = listBackups(cfg.dataDir)
        if (!list.length)
          throw new Error(
            `No backups in ${join(cfg.dataDir, 'backups')}. Pass a file: ${BRAND.bin} restore <file.tar>`,
          )
        file = join(
          cfg.dataDir,
          'backups',
          await select(
            'Which backup?',
            list.slice(0, 15).map((b) => ({
              value: b.name,
              label: b.name,
              hint: `${b.kind} · ${(b.size / 1048576).toFixed(1)} MB`,
            })),
          ),
        )
      }
      if (!file) throw new Error(`Usage: ${BRAND.bin} restore <file.tar>`)
      if (
        ask &&
        existsSync(join(cfg.dataDir, BRAND.dbFile)) &&
        !(await confirm(
          `Replace everything in ${cfg.dataDir} with this backup? Stop the server first.`,
          false,
        ))
      )
        return console.log('Nothing changed.')
      const { kept } = restoreBackup(cfg.dataDir, file)
      console.log(`Restored ${file} into ${cfg.dataDir}. Start ${BRAND.bin} again.`)
      if (kept) console.log(`The database it replaced is kept at ${kept}.`)
      return
    }
    case 'export': {
      const inst = open()
      const res = exportAll(inst, {
        kind: 'session',
        id: 'cli',
        name: 'Command line',
        scope: 'full',
      })
      const out =
        args[0] ??
        (ask
          ? await text('Save the export as', { initial: `${BRAND.bin}-export.tar` })
          : `${BRAND.bin}-export.tar`)
      await Bun.write(out, res)
      console.log(out)
      inst.close()
      return
    }
  }
}

/**
 * For end-to-end tests only: WINGPOST_UPSTREAM_OVERRIDE=http://127.0.0.1:9999 sends every outbound
 * request (platform APIs) to that server instead, with the original host in `x-upstream-host`.
 */
/** With the upstream override every host name is the fake upstream, so names resolve to a public test address. */
function upstreamLookup(): ((host: string) => Promise<string[]>) | undefined {
  return process.env[`${BRAND.envPrefix}_UPSTREAM_OVERRIDE`]
    ? async () => ['203.0.113.10']
    : undefined
}

function upstreamFetch(): typeof fetch | undefined {
  const target = process.env[`${BRAND.envPrefix}_UPSTREAM_OVERRIDE`]
  if (!target) return undefined
  const t = new URL(target)
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input as any, init)
    const u = new URL(req.url)
    const host = u.host
    const addr = u.hostname
    u.protocol = t.protocol
    u.host = t.host
    const headers = new Headers(req.headers)
    // A request pinned to a checked address (fetchPublicOnce) names the host in Host.
    headers.set('x-upstream-host', req.headers.get('host') ?? host)
    headers.set('x-upstream-addr', addr)
    headers.delete('host')
    return fetch(
      new Request(u, {
        method: req.method,
        headers,
        body: req.body,
        redirect: 'manual',
        duplex: 'half',
        signal: req.signal,
      } as any),
    )
  }) as typeof fetch
}

if (import.meta.main) {
  cli()
    .parseAsync(Bun.argv.slice(2), { from: 'user' })
    .catch((e) => {
      console.error(e instanceof Error ? e.message : e)
      process.exit(1)
    })
}
