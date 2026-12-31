#!/usr/bin/env bun
import {
  accessSync,
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { Command, InvalidArgumentError, Option } from 'commander'

import { wingpostApp } from './app'
import { appRoutes, exportAll, exported } from './app/http'
import { MAX_UPLOAD } from './app/platforms/count'
import { router } from './app/router'
import { titleOf } from './app/services/link-titles'
import { setPublicUrl } from './app/services/settings'
import { BRAND } from './brand'
import { Cancelled, canPrompt, confirm, password, select, text } from './cli/prompt'
import { DEFAULT_DATA, readConfig } from './config'
import { sessionActor, SingleUserProvider } from './core/auth/provider'
import { backUp, backupTar, connect, listRemote, storage } from './core/backup'
import { errMsg } from './core/errors'
import { shellArg } from './core/files'
import { allMigrations, Instance } from './core/instance'
import {
  dropOpened,
  filesToGet,
  getFiles,
  openBackup,
  restoreBackup,
  rollback,
  rollbackCopy,
} from './core/restore'
import { diskFull, lockData, makeDataDir } from './core/running'
import { type Scope, SCOPE_LABEL, SCOPES } from './core/scopes'
import { createFetchHandler } from './core/server'
import { loadWebAssets } from './web/assets'

/** A path typed at a prompt, as a shell would read it: no spaces around it or quotes (a file dropped
 * into the terminal), and ~ for the home folder. */
const asPath = (v: string) => {
  const t = v.trim()
  // Quoted, or with each space as "\ " (Terminal and iTerm2).
  const q = /^(['"])(.*)\1$/.exec(t)
  return (q ? q[2] : t.replace(/\\(.)/g, '$1')).replace(/^~(?=$|\/)/, () => homedir())
}

const COMMANDS = [
  { value: 'serve', label: 'Start the server' },
  { value: 'access-code', label: 'Make a sign-in code' },
  { value: 'sessions', label: 'List signed-in sessions' },
  { value: 'backup', label: 'Back up now' },
  { value: 'restore', label: 'Restore a backup' },
  { value: 'export', label: 'Export posts, replies, analytics and media' },
  { value: 'reset-access', label: 'Sign out everyone' },
  { value: 'migrate', label: 'Migrate the database' },
  { value: 'rollback', label: 'Undo the last upgrade' },
] as const

type Flags = Record<string, string | boolean | undefined>

/** The command line: commander parses it and prints help; each command then runs `run`. */
export function cli() {
  const program = new Command(BRAND.bin)
    .description(`${BRAND.name} ${BRAND.version}: a self-hosted social media scheduler`)
    .usage('[options] [command]')
    .version(`${BRAND.name} ${BRAND.version}`, '-v, --version', 'Print the version')
    .helpOption('-h, --help', 'Show help')
    .helpCommand(false)
    .option(
      '--data <dir>',
      `Data folder. Everything ${BRAND.name} keeps lives here (default ./data, /data in Docker)`,
    )
    .option('--port <n>', 'Port to listen on (default 8080)', port)
    .option('--host <addr>', 'Address to listen on (default 0.0.0.0)')
    .option('-y, --yes', 'Never ask; use flags and defaults')
    .showHelpAfterError(`(run ${BRAND.bin} --help for every command)`)
    .addHelpText(
      'after',
      `
In a terminal, commands ask for what they need (scope, name, data folder, backup file,
confirmations) and options become optional. Pass --yes to never ask.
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
      new Option(
        '--scope <scope>',
        'What the new session may do (asked in a terminal, else full)',
      ).choices(SCOPES),
    )
    .option('--name <name>', 'Name for the session, e.g. "iPhone"')
    .action(go('access-code'))
  program.command('sessions').description('List signed-in sessions').action(go('sessions'))
  program
    .command('reset-access')
    .description('Sign out every session, and end every MCP token and unused sign-in code')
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
  program
    .command('rollback')
    .description(
      'Put back the database from before the last upgrade (run it with the older version)',
    )
    .action(go('rollback'))
  program
    .command('backup')
    .argument('[file.tar]', 'Save to this file instead of the backup storage')
    .description('Back up to the backup storage set in Settings, or to a file')
    .action(go('backup'))
  program
    .command('restore')
    .argument('[backup]', 'Backup name in the storage, or a file (asked in a terminal)')
    .description('Replace the data folder with a backup (stop the server first)')
    .action(go('restore'))
  program
    .command('export')
    .argument('[file.tar]', 'Where to save it')
    .description('Export posts, replies, analytics and media to a tar file')
    .action(go('export'))
  // commander's own help command shows all the help for a name it does not know.
  program
    .command('help')
    .argument('[command]')
    .description('Show help for a command')
    .action((name: string | undefined, _o: unknown, c: Command) => {
      const cmd = name ? program.commands.find((x) => x.name() === name) : program
      if (!cmd) c.error(`error: unknown command '${name}'`, { exitCode: 2 })
      cmd.help()
    })
  return program
}

/** What a container was started with (`serve --port 9000`), for its health check, which is given nothing. */
function startedWith(): Flags {
  try {
    const args = readFileSync('/proc/1/cmdline', 'utf8').split('\0')
    const type = 'string'
    return parseArgs({ args, strict: false, options: { port: { type }, host: { type } } }).values
  } catch {
    return {} // not on Linux
  }
}

async function run(cmd: string, args: string[], flags: Flags) {
  const ask = canPrompt(flags)
  const picked = !cmd
  if (!cmd)
    cmd = ask
      ? await select(
          `What do you want to do?`,
          COMMANDS.map((c) => ({ ...c, hint: c.value })),
          'serve',
        )
      : 'serve'

  // Data folder: ask only when none was given and the default folder has no Wingpost in it yet
  // (health asks the running server, so it needs none). A folder typed here may be a new one.
  // `serve` typed out starts at once: a container run with a terminal (docker run -it) has no one
  // to answer.
  const def = resolve(DEFAULT_DATA)
  const askData =
    ask &&
    cmd !== 'health' &&
    (picked || cmd !== 'serve') &&
    flags.data === undefined &&
    !existsSync(join(def, BRAND.dbFile)) &&
    // An empty folder there is a new Docker volume (/data in the image): it is the one, also with
    // what a restore that failed left (its lock) or a new disk's lost+found.
    !(
      statSync(def, { throwIfNoEntry: false })?.isDirectory() &&
      readdirSync(def).every((f) => f === `${BRAND.bin}.lock` || f === 'lost+found')
    )
  if (askData) {
    flags.data = asPath(
      await text('Data folder', {
        initial: DEFAULT_DATA,
        validate: (v) => (v.trim() ? null : 'Enter a folder path'),
      }),
    )
  }
  const cfg = readConfig({ ...(cmd === 'health' && startedWith()), ...flags })
  // Tuning knobs, mostly for end-to-end tests.
  const n = (k: string) => {
    const v = env(k)
    return v ? Number(v) : undefined
  }
  // A mistyped --data would otherwise make a new workspace in any folder and act on it, or (for
  // restore) replace what is there. An empty folder is fine: a new Docker volume. `fresh`: the
  // command makes the folder when it is missing (serve, migrate, restore).
  const needData = (fresh = false) => {
    const d = cfg.dataDir
    // Made when missing; a file there is refused when it is made.
    if (fresh && (!existsSync(d) || !statSync(d).isDirectory())) return
    // One this user cannot open says so plainly (the image's user and a folder from the host).
    if (existsSync(d) && statSync(d).isDirectory()) makeDataDir(d)
    // A new disk's lost+found, or what a restore that failed or was stopped here left (its lock,
    // its unpacked files, a backups folder with only its working files), is not data.
    const other = (f: string) =>
      f !== 'lost+found' &&
      f !== `${BRAND.bin}.lock` &&
      f !== '.restore' &&
      f !== '.restore-files' &&
      !(
        f === 'backups' &&
        statSync(join(d, f)).isDirectory() &&
        readdirSync(join(d, f)).every((x) => x.startsWith('.'))
      )
    if (
      !existsSync(d) ||
      !statSync(d).isDirectory() ||
      (!existsSync(join(d, BRAND.dbFile)) && readdirSync(d).some(other))
    )
      throw new Error(
        fresh
          ? `${d} is not a ${BRAND.name} data folder, and has other files in it. Use a new or empty folder, or check --data.`
          : `There is no ${BRAND.name} data folder at ${d}. Check --data.`,
      )
  }
  // Saves to `file`, asking before replacing one (or refusing without a terminal, unless --yes).
  const saveTo = async (file: string, make: () => Response | Promise<Response>) => {
    if (!file) throw new Error(`Give a file name, like ${BRAND.bin}.tar.`)
    const there = existsSync(file)
    // "folder/" names a folder, which dirname() would drop.
    const folder = /[\\/]$/.test(file)
    const dir = folder ? file : dirname(file)
    if (!existsSync(dir)) throw new Error(`There is no folder at ${dir}.`)
    if (folder || (there && statSync(file).isDirectory()))
      throw new Error(
        `${file} is a folder. Give a file name, like ${join(file, `${BRAND.bin}.tar`)}.`,
      )
    if (there && !flags.yes && !(ask && (await confirm(`Replace ${file}?`, false))))
      throw new Error(
        `${file} is there already. Pick another name${ask ? '' : ', or pass --yes to replace it'}.`,
      )
    // Written beside it first: if that fails (a full disk, Ctrl-C), the file there stays as it was.
    // It holds every secret, so only the owner may read it, as with the database.
    const part = `${file}.part`
    try {
      writeFileSync(part, '', { mode: 0o600 })
    } catch (e) {
      // The image's working folder is /, which its user cannot write to.
      const code = (e as { code?: string }).code ?? ''
      if (!['EACCES', 'EPERM', 'EROFS'].includes(code)) throw e
      throw new Error(
        `Cannot write ${file}. Save it in a folder this user can write to, like ${join(cfg.dataDir, basename(file))}.`,
        { cause: e },
      )
    }
    // Stopped part way (Ctrl-C), the part written goes too: it holds every secret.
    const stop = (sig: NodeJS.Signals) => {
      rmSync(part, { force: true })
      process.exit(sig === 'SIGINT' ? 130 : 143)
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    try {
      chmodSync(part, 0o600)
      await Bun.write(part, await make())
      renameSync(part, file)
    } catch (e) {
      rmSync(part, { force: true })
      throw diskFull(dirname(file), e) ?? e
    } finally {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
  }
  const open = (quiet = true, restart?: () => void) => {
    // serve and migrate make the folder; the other commands need one with data in it, even one
    // typed at the prompt (a new folder there would get a code no running server knows).
    needData(['serve', 'migrate'].includes(cmd))
    return new Instance({
      restart,
      // A newer version's command never upgrades the database under a running server.
      beforeUpgrade: ['serve', 'migrate', 'restore', 'rollback'].includes(cmd)
        ? undefined
        : () => lockData(cfg.dataDir),
      dataDir: cfg.dataDir,
      defaultUrl: `http://localhost:${cfg.port}`,
      app: wingpostApp,
      quiet,
      fetch: upstreamFetch(),
      lookup: upstreamLookup(),
      socket: upstreamSocket(),
      upstreamTimeoutMs: n('UPSTREAM_TIMEOUT_MS'),
      answerWithinMs: n('ANSWER_WITHIN_MS'),
    })
  }

  switch (cmd) {
    case 'serve': {
      needData(true)
      // Before the database opens, so restore and rollback can never run beside it.
      const unlock = lockData(cfg.dataDir)
      dropOpened(cfg.dataDir)
      // Restore from Settings stops the server; Docker's restart policy starts it again.
      const inst = open(false, () => process.kill(process.pid, 'SIGTERM'))
      const provider = new SingleUserProvider(inst)
      const web = await loadWebAssets()
      const handle = createFetchHandler({ provider, router, routes: appRoutes, web, titleOf })
      const server = (() => {
        try {
          return Bun.serve({
            port: cfg.port,
            hostname: cfg.host,
            // The largest upload.
            maxRequestBodySize: MAX_UPLOAD,
            fetch: handle,
            // Never Bun's page with the stack and source paths: the log has the details.
            error: (e) => {
              inst.log.error('request failed', e)
              return new Response('Something went wrong on the server. Its log says what.', {
                status: 500,
              })
            },
            idleTimeout: 120,
          })
        } catch (e: any) {
          // Bun says "Is port 8080 in use?" itself; a bad --host is a bare ENOENT.
          if (e?.code === 'EADDRINUSE') throw e
          if (e?.code === 'EACCES')
            throw new Error(
              `No permission to listen on port ${cfg.port}. Use a port above 1023, like --port 8080.`,
              { cause: e },
            )
          throw new Error(`Cannot listen on ${cfg.host}, port ${cfg.port}. Check --host.`, {
            cause: e,
          })
        }
      })()
      inst.jobs.retryBaseMs = n('RETRY_BASE_MS') ?? inst.jobs.retryBaseMs
      inst.jobs.firstRunMs = n('FIRST_RUN_MS')
      inst.jobs.start(n('JOB_INTERVAL_MS') ?? 5000)
      inst.log.info(`${BRAND.name} ${BRAND.version} listening on ${server.url} as ${inst.baseUrl}`)
      inst.log.info(`Data folder: ${inst.dataDir}`)
      // A command to run against this server. In the image (see docs/server.md), it runs through docker
      // exec. A folder with a space or a quote is quoted, so it stays one argument when pasted.
      const dir = shellArg(cfg.dataDir)
      // From source (bun run dev) there is no `wingpost` to call.
      const bin = Bun.main.endsWith('.ts') ? 'bun src/main.ts' : BRAND.bin
      const command = (what: string) =>
        existsSync('/.dockerenv')
          ? `docker exec -it ${BRAND.bin} ${BRAND.bin} ${what}`
          : `${bin} ${what} --data ${dir}${cfg.port === 8080 ? '' : ` --port ${cfg.port}`}`
      if (inst.urlSource === 'default')
        inst.log.warn(
          `No public URL saved yet. Sign in and confirm it in the app, or run \`${command('url https://your.domain')}\`.`,
        )
      if (!inst.auth.listSessions().length)
        inst.log.info(
          `Sign in: run \`${command('access-code')}\` and enter the code at ${inst.baseUrl}`,
        )
      let stopping = false
      const stop = async () => {
        if (stopping) return
        stopping = true
        inst.log.info('Shutting down')
        // Requests in progress (a reply on its way, Back up now) and jobs finish first, for just
        // under the 60 seconds Docker is told to wait (docs/server.md, compose.yaml).
        // The server stays open until the jobs are done: Instagram and Threads fetch a post's
        // files from it while the post goes out.
        await Promise.race([inst.jobs.drain(55_000).then(() => server.stop()), Bun.sleep(55_000)])
        inst.close()
        unlock()
        process.exit(0)
      }
      // Ctrl-C again while it waits for work in progress: stop now.
      process.on('SIGINT', () => (stopping ? process.exit(130) : void stop()))
      process.on('SIGTERM', () => void stop())
      return
    }
    case 'access-code': {
      // Before any question: a wrong --data or a newer folder says so first.
      using inst = open()
      const hint: Record<Scope, string> = {
        read: 'look, change nothing',
        draft: 'also drafts',
        write: 'also schedules, publishes and replies; no settings',
        full: 'everything',
      }
      // commander already checks --scope against SCOPES.
      const scope = (flags.scope ??
        (ask
          ? await select(
              'What can this session do?',
              SCOPES.map((s) => ({ value: s, label: SCOPE_LABEL[s], hint: hint[s] })),
              'full',
            )
          : 'full')) as Scope
      // As for an MCP token: no spaces around it, at most 80 characters.
      const name =
        (typeof flags.name === 'string'
          ? flags.name
          : ask
            ? await text('Name this device (optional)', { placeholder: 'e.g. iPhone' })
            : ''
        )
          .trim()
          .slice(0, 80) || undefined
      const { code, expiresAt } = inst.auth.createCode(scope, name)
      inst.audit.add(
        CLI,
        'session.code',
        `Made a sign-in code with ${SCOPE_LABEL[scope]} access${name ? ` for “${name}”` : ''}`,
      )
      const mins = Math.round((expiresAt.getTime() - Date.now()) / 60000)
      console.log(
        `\n  ${code.slice(0, 3)} ${code.slice(3)}\n\n  One-time code for ${SCOPE_LABEL[scope]} access. Enter it at ${inst.baseUrl} within ${mins} minutes.\n`,
      )
      if (!ask) return
      // The console of Portainer closes once a command ends, and the code would be gone unread.
      console.log(
        '  Waiting for you to sign in. Enter stops the waiting, and the code still works.',
      )
      const enter = new Promise<'enter'>((ok) =>
        process.stdin.resume().once('data', () => ok('enter')),
      )
      const soon = () => Promise.race([enter, Bun.sleep(300).then(() => null)])
      let end: 'enter' | 'used' | 'ended' | null = null
      while (!end) end = inst.auth.codeOver(code) ?? (await soon())
      process.stdin.pause()
      if (end === 'used') console.log('  Signed in.')
      if (end === 'ended') console.log('  This code no longer works. Make a new one.')
      return
    }
    case 'sessions': {
      using inst = open()
      const list = inst.auth.listSessions()
      if (!list.length) console.log('No sessions yet. Run access-code to sign in.')
      // No id: nothing here takes one. Sign out one device in Settings › Access.
      for (const s of list)
        console.log(
          `${SCOPE_LABEL[s.scope].padEnd(5)}  ${s.name}  (last seen ${s.lastSeenAt.toISOString().slice(0, 16).replace('T', ' ')} UTC)`,
        )
      return
    }
    case 'reset-access': {
      const what = 'every session, MCP token and unused sign-in code'
      using inst = open()
      if (ask && !(await confirm(`End ${what}?`, false))) return console.log('Nothing changed.')
      inst.auth.revokeSessions()
      inst.audit.add(CLI, 'session.reset', `Ended ${what}`)
      console.log(`Ended ${what}. Run access-code to sign in again.`)
      return
    }
    case 'migrate': {
      needData(true)
      // Never under a running server: it would go on with a database changed beneath it.
      lockData(cfg.dataDir)
      using inst = open()
      console.log(
        inst.migrated.length ? `Applied: ${inst.migrated.join(', ')}` : 'Database is up to date.',
      )
      return
    }
    case 'health': {
      // Straight to this server, never through a proxy set for reaching the platforms.
      // Listening on every address: this machine's own. Else the address it listens on.
      const host = ['0.0.0.0', '::'].includes(cfg.host) ? '127.0.0.1' : cfg.host
      process.env.NO_PROXY = process.env.no_proxy = host
      const at = host.includes(':') ? `[${host}]` : host
      const ok = await fetch(`http://${at}:${cfg.port}/healthz`, {
        signal: AbortSignal.timeout(4000),
      })
        .then((r) => r.ok)
        .catch(() => false)
      console.log(ok ? 'ok' : `No answer on port ${cfg.port}`)
      process.exit(ok ? 0 : 1)
    }
    case 'url': {
      using inst = open()
      if (args[0]) setPublicUrl(inst, CLI, args[0])
      console.log(
        inst.urlSource === 'default' ? `${inst.baseUrl} (not saved yet)` : String(inst.baseUrl),
      )
      return
    }
    case 'backup': {
      using inst = open()
      if (args[0]) {
        await saveTo(args[0], () => new Response(backupTar(inst)))
        inst.audit.add(CLI, 'backup.download', `Saved a backup to ${args[0]}`)
        return console.log(args[0])
      }
      if (!storage(inst)) {
        if (!ask)
          throw new Error(
            `No backup storage set. Set it in Settings › Backup, or save to a file: ${BRAND.bin} backup <file.tar>`,
          )
        // No storage: a file, as Export asks.
        const out = asPath(
          await text('No backup storage set. Save the backup as', {
            initial: join(cfg.dataDir, `${BRAND.bin}.tar`),
          }),
        )
        await saveTo(out, () => new Response(backupTar(inst)))
        inst.audit.add(CLI, 'backup.download', `Saved a backup to ${out}`)
        return console.log(out)
      }
      const b = await backUp(inst)
      if (!b.joined) inst.audit.add(CLI, 'backup.create', `Backed up to S3: ${b.name}`)
      console.log(b.name)
      return
    }
    case 'rollback': {
      needData()
      // Held until the command exits, so a server cannot start while the database is replaced.
      lockData(cfg.dataDir)
      dropOpened(cfg.dataDir)
      const { copiedAt } = rollbackCopy(cfg.dataDir, knownMigrations())
      if (
        ask &&
        !(await confirm(
          `Put back the database from ${copiedAt.toISOString()}, before the last upgrade? Changes made since then are lost.`,
          false,
        ))
      )
        return console.log('Nothing changed.')
      const r = rollback(cfg.dataDir, knownMigrations())
      console.log(
        `Put back the database from ${r.copiedAt.toISOString()}. Start ${BRAND.name} ${BRAND.version} again.`,
      )
      if (r.kept) console.log(`The database it replaced is kept at ${r.kept}.`)
      return
    }
    case 'restore': {
      needData(true)
      // Held until the command exits, so a server cannot start while the database is replaced.
      lockData(cfg.dataDir)
      // Ctrl-C while a backup is opened (decrypted, downloaded) leaves no plain copy behind.
      dropOpened(cfg.dataDir)
      process.once('SIGINT', () => {
        dropOpened(cfg.dataDir)
        process.exit(130)
      })
      let from = args[0]
      const hasData = existsSync(join(cfg.dataDir, BRAND.dbFile))
      // Opened only when needed: for the storage and password saved in this data folder.
      let inst = null as Instance | null
      // A damaged database has nothing to give: the backup is restored over it all the same.
      // Why it could not be opened is said when the backup was to come from its storage.
      let unopened = ''
      const saved = () => {
        try {
          return hasData ? (inst ??= open()) : null
        } catch (e) {
          unopened = errMsg(e)
          return null
        }
      }
      let opened: { file: string; done: () => void } | null = null
      try {
        // With no backup storage set (a new machine), the backup is a file.
        if (!from && ask && !(saved() && storage(saved()!)))
          from = asPath(await text('Backup file'))
        const local = !!from && isThere(from)
        if (local && statSync(from).isDirectory())
          throw new Error(
            `${from} is a folder. Give the backup file in it, like ${join(from, `${BRAND.bin}.tar`)}.`,
          )
        if (!local) {
          const here = saved()
          if (!here && unopened) throw new Error(unopened)
          if (!here || !storage(here))
            throw new Error(
              from
                ? `${from} is not a file, and no backup storage is set in ${cfg.dataDir}.`
                : `No backup storage set. Pass a file: ${BRAND.bin} restore <file>`,
            )
          if (!from) {
            if (!ask) throw new Error(`Usage: ${BRAND.bin} restore <backup name | file>`)
            const list = await listRemote(here)
            if (!list.length) throw new Error('No backups in the storage yet.')
            from = await select(
              'Which backup?',
              list.slice(0, 15).map((b) => ({
                value: b.name,
                label: b.name,
                hint: `${(b.size / 1048576).toFixed(1)} MB`,
              })),
            )
          }
        }
        // The password saved here works for backups made here; else it is asked.
        opened = await openBackup(cfg.dataDir, local ? { file: from } : { name: from }, {
          here: saved,
          ask: ask ? () => password('Backup password') : undefined,
          // --yes asks nothing, even in a terminal.
          locked: `${from} is encrypted. ${process.stdin.isTTY && process.stdout.isTTY ? 'Run it without --yes' : 'Run it in a terminal (docker run -it ...)'} to enter the backup password.`,
        })
        const place = !local && inst ? connect(inst) : null
        inst?.close()
        inst = null
        if (
          ask &&
          hasData &&
          !(await confirm(
            `Replace everything in ${cfg.dataDir} with this backup? Stop the server first.`,
            false,
          ))
        )
          return console.log('Nothing changed.')
        const n = filesToGet(cfg.dataDir, opened.file, knownMigrations(), basename(from))
        let lost = 0
        if (n) {
          console.log(`Photos and videos to get from the backup storage: ${n}…`)
          try {
            lost = await getFiles(cfg.dataDir, opened.file, place)
          } catch (e) {
            if (!ask) throw e
            // The storage may be gone for good.
            lost = filesToGet(cfg.dataDir, opened.file, knownMigrations(), basename(from))
            if (!(await confirm(`${errMsg(e)} Restore without the missing ones (${lost})?`, false)))
              return console.log('Nothing changed.')
          }
        }
        const { kept } = restoreBackup(cfg.dataDir, opened.file, knownMigrations(), {
          name: basename(from),
          lost,
        })
        if (lost) console.log(`Restored without the missing photos and videos (${lost}).`)
        console.log(`Restored ${from} into ${cfg.dataDir}. Start ${BRAND.bin} again.`)
        if (kept) console.log(`The database it replaced is kept at ${kept}.`)
      } finally {
        inst?.close()
        opened?.done()
      }
      return
    }
    case 'export': {
      using inst = open()
      // In the data folder by default: in Docker it is the volume, the one place the app can write.
      const file = join(cfg.dataDir, `${BRAND.bin}-export.tar`)
      const out =
        args[0] ?? (ask ? asPath(await text('Save the export as', { initial: file })) : file)
      await saveTo(out, () => exportAll(inst))
      exported(inst, CLI)
      console.log(out)
      return
    }
  }
}

/** Whether there is such a file. A folder closed to this user is said: in Docker it is not root. */
function isThere(file: string) {
  try {
    accessSync(file)
    return true
  } catch (e: any) {
    // A name with no folder can be a backup in the storage.
    if (e?.code !== 'EACCES' || file === basename(file)) return false
    throw new Error(
      `Cannot look in ${dirname(file)}. Copy the file to a folder every user can open, such as /tmp, and restore it from there.`,
      { cause: e },
    )
  }
}

/** Who did it, in Activity, for changes made from the command line. */
const CLI = sessionActor({ id: 'cli', name: 'Command line', scope: 'full' })

function port(v: string) {
  const n = Number(v)
  if (!Number.isInteger(n) || n < 1 || n > 65535)
    throw new InvalidArgumentError('Use a port number from 1 to 65535.')
  return v
}

/** Tuning knobs for end-to-end tests, such as WINGPOST_UPSTREAM_OVERRIDE. */
const env = (k: string) => process.env[`${BRAND.envPrefix}_${k}`]
const knownMigrations = () => allMigrations(wingpostApp).map((m) => m.id)

/** With the upstream override every host name is the fake upstream, so names resolve to a public test address. */
function upstreamLookup(): ((host: string) => Promise<string[]>) | undefined {
  if (!env('UPSTREAM_OVERRIDE')) return undefined
  return async (host) => [
    host.endsWith('.ts.net')
      ? '100.101.102.103'
      : host.startsWith('ipv6.')
        ? '2606:4700::1111'
        : '203.0.113.10',
  ]
}

/** The same for a WebSocket. */
function upstreamSocket(): ((url: string) => WebSocket) | undefined {
  const target = env('UPSTREAM_OVERRIDE')
  if (!target) return undefined
  return (url) =>
    new WebSocket(target.replace(/^http/, 'ws'), {
      headers: { 'x-upstream-host': new URL(url).host },
    } as any)
}

/**
 * For end-to-end tests only: WINGPOST_UPSTREAM_OVERRIDE=http://127.0.0.1:9999 sends every outbound
 * request (platform APIs) to that server instead, with the original host in `x-upstream-host`.
 */
function upstreamFetch(): typeof fetch | undefined {
  const target = env('UPSTREAM_OVERRIDE')
  if (!target) return undefined
  const t = new URL(target)
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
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
      process.exit(e instanceof Cancelled || e?.cause instanceof Cancelled ? 130 : 1)
    })
}
