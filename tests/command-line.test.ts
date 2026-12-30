import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { Encrypter } from 'age-encryption'

import {
  BIN,
  client,
  freePort,
  KEY,
  pty,
  runCli,
  type Server,
  serverDb,
  signIn,
  startServer,
  tmp,
  uploadPng,
  waitFor,
} from './harness'
import { startS3 } from './upstream'

const CODE = /\b([A-Z2-9]{3}) ([A-Z2-9]{3})\b/

describe('the command line asks for what it needs in a terminal', () => {
  let s: Server
  beforeAll(async () => {
    s = await startServer()
  })
  afterAll(() => s.stop())

  test('access-code asks for the scope and a name', async () => {
    const t = pty(['access-code', '--data', s.dataDir])
    await t.see('What can this session do?')
    t.send(KEY.up) // Full -> Write
    t.send(KEY.enter)
    await t.see('Name this device')
    t.send('iPad')
    t.send(KEY.enter)
    const w = (await t.see(CODE)).match(CODE)!
    // It stays open until then: some consoles close with the command, and take the code along.
    await t.see('Waiting for you to sign in.')
    expect((await client(s.base).call('auth.redeem', { code: w[1] + w[2] })).data).toEqual({
      scope: 'write',
      name: 'iPad',
    })
    await t.see('Signed in.')
    expect(await t.exit()).toBe(0)

    const t2 = pty(['access-code', '--data', s.dataDir])
    await t2.see('What can this session do?')
    t2.send(KEY.up)
    t2.send(KEY.up) // Full -> Draft
    t2.send(KEY.enter)
    await t2.see('Name this device')
    t2.send('iPad')
    t2.send(KEY.enter)
    const out = await t2.see(CODE)
    await t2.see('Waiting for you to sign in.')
    t2.send(KEY.enter)
    expect(await t2.exit()).toBe(0)
    const m = out.match(CODE)!
    const r = await client(s.base).call('auth.redeem', { code: m[1] + m[2] })
    expect(r.data).toEqual({ scope: 'draft', name: 'iPad' })
  })

  test('the name can be skipped', async () => {
    const t = pty(['access-code', '--data', s.dataDir])
    await t.see('What can this session do?')
    t.send(KEY.up)
    t.send(KEY.up)
    t.send(KEY.up) // Full -> Read
    t.send(KEY.enter)
    await t.see('Name this device')
    t.send(KEY.enter)
    const m = (await t.see(CODE)).match(CODE)!
    await t.see('Waiting for you to sign in.')
    // Every unused code ends: nothing is left to wait for.
    await s.cli('reset-access')
    await t.see('This code no longer works.')
    expect(await t.exit()).toBe(0)
    expect((await client(s.base).call('auth.redeem', { code: m[1] + m[2] })).status).toBe(400)
  })

  test('flags and --yes skip the questions', async () => {
    const t = pty(['access-code', '--yes', '--data', s.dataDir])
    const out = await t.see(CODE)
    expect(await t.exit()).toBe(0)
    expect(out).not.toContain('What can this session do?')
    const m = out.match(CODE)!
    expect((await client(s.base).call('auth.redeem', { code: m[1] + m[2] })).data).toMatchObject({
      scope: 'full',
    })
  })

  test('reset-access asks first and does nothing on no', async () => {
    const admin = client(s.base)
    await admin.ok('auth.redeem', { code: await s.code('full', 'Keeper') })
    const t = pty(['reset-access', '--data', s.dataDir])
    await t.see('End every session')
    t.send('n')
    await t.see('Nothing changed.')
    expect(await t.exit()).toBe(0)
    expect((await admin.call('state')).status).toBe(200)
  })
})

test('without a command a menu opens and asks for the data folder; one with no Wingpost in it is refused', async () => {
  const cwd = tmp('wp-cwd')
  const t = pty([], { cwd })
  await t.see('What do you want to do?')
  t.send(KEY.down)
  t.send(KEY.down) // List signed-in sessions
  t.send(KEY.enter)
  await t.see('Data folder')
  t.send('mine')
  t.send(KEY.enter)
  await t.see('There is no Wingpost data folder at')
  expect(await t.exit()).toBe(1)
  // Run away from the server's folder, access-code would make a code no running server knows.
  expect(existsSync(join(cwd, 'mine'))).toBe(false)
})

test('health in a terminal checks the server without asking for a data folder', async () => {
  const s = await startServer()
  const t = pty(['health', '--port', new URL(s.base).port], { cwd: tmp('wp-cwd') })
  expect(await t.exit()).toBe(0)
  expect(t.text).not.toContain('Data folder')
  // A proxy set for reaching the platforms is not used to reach this server.
  const proxy = 'http://127.0.0.1:9'
  const behind = pty(['health', '--port', new URL(s.base).port], {
    env: { HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: undefined, no_proxy: undefined },
  })
  expect(await behind.exit()).toBe(0)
  await s.stop()
})

test('restore asks before it replaces the data folder, and no leaves it as it was', async () => {
  const dataDir = tmp('wp-data')
  expect((await runCli(dataDir, 'access-code')).code).toBe(0)
  const file = join(tmp('wp-file'), 'b.tar')
  expect((await runCli(dataDir, 'backup', file)).code).toBe(0)
  const db = () => Bun.hash(readFileSync(join(dataDir, 'wingpost.sqlite')))
  const before = db()
  const no = pty(['restore', file, '--data', dataDir])
  await no.see('Replace everything')
  no.send('n')
  await no.see('Nothing changed.')
  expect(await no.exit()).toBe(0)
  expect(db()).toBe(before)
  const t = pty(['restore', file, '--data', dataDir])
  await t.see('Replace everything')
  t.send('y')
  await t.see('Restored')
  expect(await t.exit()).toBe(0)
})

test('restore from the menu on a new machine asks for the backup file', async () => {
  const old = tmp('wp-data')
  expect((await runCli(old, 'access-code')).code).toBe(0)
  const file = join(tmp('wp-file'), 'b.tar')
  expect((await runCli(old, 'backup', file)).code).toBe(0)
  const cwd = tmp('wp-cwd')
  const t = pty([], { cwd })
  await t.see('What do you want to do?')
  for (let i = 0; i < 4; i++) t.send(KEY.down) // Restore a backup
  t.send(KEY.enter)
  await t.see('Data folder')
  t.send(KEY.enter)
  await t.see('Backup file')
  // Dropped into the terminal: a space after it.
  t.send(`${file} `)
  t.send(KEY.enter)
  await t.see('Restored')
  expect(await t.exit()).toBe(0)
  expect(existsSync(join(cwd, 'data', 'wingpost.sqlite'))).toBe(true)
})

test('stopping a restore at its question leaves no opened copy of an encrypted backup', async () => {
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
    password: 'correct horse battery',
  })
  const made = await c.ok<{ name: string }>('backup.now')
  const file = join(tmp('wp-file'), made.name)
  await Bun.write(file, s3.objects.get(made.name)!)
  await s.stop()
  void s3.stop()
  const t = pty(['restore', file, '--data', s.dataDir])
  await t.see('Replace everything')
  t.send('\x1b') // Esc
  await t.see('Nothing changed.')
  expect(await t.exit()).toBe(130)
  // The opened (decrypted) backup holds every key: it is removed, not left in the folder.
  expect(readdirSync(join(s.dataDir, 'backups')).filter((f) => f.startsWith('.open-'))).toEqual([])
})

test('restore lets you pick a backup in the storage, and asks when its photos cannot be had', async () => {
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
    password: '',
  })
  await uploadPng(c)
  const post = await c.ok('posts.save', { channels: [], text: 'In the backup', action: 'draft' })
  const { name } = await c.ok<{ name: string }>('backup.now')
  await c.ok('posts.remove', { id: post.id })
  // A backup is named after the second it was made in.
  await Bun.sleep(1000)
  const newer = await c.ok<{ name: string }>('backup.now')
  await s.stop()
  rmSync(join(s.dataDir, 'media'), { recursive: true })

  const pick = async () => {
    s3.state.fail = 0
    const t = pty(['restore', '--data', s.dataDir])
    await t.see('Which backup?')
    await t.see(newer.name)
    t.send(KEY.down) // The newest comes first.
    t.send(KEY.enter)
    await t.see('Replace everything')
    // The storage has trouble from here on.
    s3.state.fail = 1000
    t.send('y')
    await t.see(/Restore without the missing ones \(\d+\)\?/)
    return t
  }
  const no = await pick()
  no.send('n')
  await no.see('Nothing changed.')
  expect(await no.exit()).toBe(0)
  const yes = await pick()
  yes.send('y')
  await yes.see('Restored without the missing photos and videos')
  await yes.see(`Restored ${name}`)
  expect(await yes.exit()).toBe(0)
  void s3.stop()
  const again = await startServer({ dataDir: s.dataDir })
  expect((await (await signIn(again)).ok('posts.get', { id: post.id })).text).toBe('In the backup')
  await again.stop()
})

test('restore --yes in a terminal with an encrypted backup says to leave out --yes', async () => {
  const src = tmp('wp-src')
  expect((await runCli(src, 'access-code')).code).toBe(0)
  const plain = join(tmp('wp-plain'), 'b.tar')
  expect((await runCli(src, 'backup', plain)).code).toBe(0)
  const e = new Encrypter()
  e.setPassphrase('correct horse battery')
  e.setScryptWorkFactor(12)
  const enc = join(tmp('wp-enc'), 'b.tar.age')
  writeFileSync(enc, await e.encrypt(readFileSync(plain)))
  const dir = tmp('wp-dst')
  expect((await runCli(dir, 'access-code')).code).toBe(0)
  // In a terminal (docker run -it), skipping the "Replace everything?" question.
  const t = pty(['restore', enc, '--yes', '--data', dir])
  expect(await t.exit()).toBe(1)
  expect(t.text).toContain(
    'b.tar.age is encrypted. Run it without --yes to enter the backup password.',
  )
})

test('a mistyped data folder is refused before any question', async () => {
  const dir = join(tmp('wp-cli'), 'dta')
  for (const cmd of ['access-code', 'reset-access']) {
    const t = pty([cmd, '--data', dir])
    expect(await t.exit()).toBe(1)
    expect(t.text).toContain(`There is no Wingpost data folder at ${dir}.`)
    expect(t.text).not.toMatch(/What can this session do|End every session/)
  }
})

test('without a terminal nothing is asked', async () => {
  const dataDir = tmp('wp-data')
  const r = await runCli(dataDir, 'access-code')
  expect(r.code).toBe(0)
  expect(r.out).toMatch(CODE)
  expect(r.out).not.toContain('?')
  const restore = await runCli(dataDir, 'restore')
  expect(restore.code).not.toBe(0)
  expect(restore.err).toContain('restore <file>')
})

test('Ctrl-C in a question changes nothing', async () => {
  const dataDir = tmp('wp-data')
  const t = pty(['access-code', '--data', dataDir])
  await t.see('What can this session do?')
  t.send('\x03')
  await t.see('Nothing changed.')
  expect(await t.exit()).toBe(130)
})

test('help lists every command, and an unknown command fails', async () => {
  const dataDir = tmp('wp-data')
  const help = await runCli(dataDir, '--help')
  expect(help.code).toBe(0)
  for (const c of [
    'serve',
    'access-code',
    'sessions',
    'reset-access',
    'migrate',
    'backup',
    'restore',
    'export',
  ])
    expect(help.out).toContain(c)
  expect(help.out).toContain('--yes')
  const scope = await runCli(dataDir, 'access-code', '--scope', 'admin')
  expect(scope.code).not.toBe(0)
  expect(scope.err).toContain('read, draft, write, full')
  const port = await runCli(dataDir, 'serve', '--port', 'abc')
  expect(port.code).not.toBe(0)
  expect(port.err).toContain('Use a port number')
  const bad = await runCli(dataDir, 'bogus')
  expect(bad.code).toBe(2)
  expect(bad.err).toContain("unknown command 'bogus'")
})

test('export from the command line saves your posts in a file', async () => {
  const dir = tmp('wp-cli-export')
  const s = await startServer({ dataDir: dir })
  const c = await signIn(s)
  await c.ok('posts.save', { channels: [], text: 'Exported from the terminal', action: 'draft' })
  await s.stop()
  const out = join(tmp('wp-cli-out'), 'mine.tar')
  const r = await runCli(dir, 'export', out)
  expect(r.code).toBe(0)
  expect(r.out.trim()).toBe(out)
  const json = Bun.spawnSync(['tar', '-xOf', 'mine.tar', 'export.json'], { cwd: dirname(out) })
  expect(JSON.parse(json.stdout.toString()).posts.map((p: any) => p.text)).toEqual([
    'Exported from the terminal',
  ])
  // A file that is there already is not replaced unasked; a folder is not a file.
  const again = await runCli(dir, 'export', out)
  expect(again.code).not.toBe(0)
  expect(again.err).toContain(
    `${out} is there already. Pick another name, or pass --yes to replace it.`,
  )
  expect((await runCli(dir, 'export', out, '--yes')).code).toBe(0)
  expect((await runCli(dir, 'export', dirname(out))).err).toContain(
    `${dirname(out)} is a folder. Give a file name, like ${join(dirname(out), 'wingpost.tar')}.`,
  )
  // Without a file it goes in the data folder: in Docker, the volume.
  const plain = await runCli(dir, 'export')
  expect(plain.out.trim()).toBe(join(dir, 'wingpost-export.tar'))
  expect(existsSync(join(dir, 'wingpost-export.tar'))).toBe(true)
  // Stopped at its question, nothing is exported, and Activity does not say it was.
  const t = pty(['export', '--data', dir])
  await t.see('Save the export as')
  t.send('\x1b') // Esc
  expect(await t.exit()).toBe(130)
  const s2 = await startServer({ dataDir: dir })
  const log = await (await signIn(s2)).ok<{ summary: string }[]>('audit.list', {})
  expect(log.filter((e) => e.summary.startsWith('Exported'))).toHaveLength(3)
  await s2.stop()
})

test('migrate and reset-access work from the command line', async () => {
  const dir = tmp('wp-cli')
  expect((await runCli(dir, 'migrate')).out).toContain('Applied: core:0000_init')
  expect((await runCli(dir, 'migrate')).out).toContain('up to date')
  const s = await startServer({ dataDir: dir })
  const c = await signIn(s)
  expect((await c.call('auth.me')).status).toBe(200)
  // One line per device: access, name and when it was last seen.
  expect((await s.cli('sessions')).out).toMatch(
    /^Full {3}\S.* \(last seen \d{4}-\d\d-\d\d \d\d:\d\d UTC\)$/m,
  )
  await s.cli('reset-access')
  expect((await c.call('auth.me')).data?.actor ?? null).toBeNull()
  await s.stop()
})

test('a mistyped data folder is refused, not made into a new empty workspace', async () => {
  const dir = join(tmp('wp-cli'), 'dta')
  for (const cmd of ['access-code', 'sessions', 'export', 'url', 'rollback']) {
    const r = await runCli(dir, cmd)
    expect(r.code).not.toBe(0)
    expect(r.err).toContain(`There is no Wingpost data folder at ${dir}. Check --data.`)
  }
  expect(existsSync(dir)).toBe(false)
  // A folder that is there but holds something else is left as it was.
  const other = tmp('wp-cli-other')
  writeFileSync(join(other, 'notes.txt'), 'mine')
  const r = await runCli(other, 'access-code')
  expect(r.err).toContain(`There is no Wingpost data folder at ${other}. Check --data.`)
  // Nor is it made into one, or replaced by a backup.
  const backup = join(tmp('wp-cli-out'), 'wingpost.tar')
  const src = tmp('wp-cli')
  await runCli(src, 'migrate')
  await runCli(src, 'backup', backup)
  for (const args of [['serve', '--port', String(freePort())], ['migrate'], ['restore', backup]]) {
    const r = await runCli(other, ...args)
    expect(r.code).not.toBe(0)
    expect(r.err).toContain(
      `${other} is not a Wingpost data folder, and has other files in it. Use a new or empty folder, or check --data.`,
    )
  }
  expect(readdirSync(other)).toEqual(['notes.txt'])
  // A file called backups is a file of yours too, not what a failed restore left.
  const files = tmp('wp-cli-other')
  writeFileSync(join(files, 'backups'), 'mine')
  expect((await runCli(files, 'migrate')).err).toContain(
    `${files} is not a Wingpost data folder, and has other files in it.`,
  )
  // A backup into a folder that is not there, or a folder given as the backup, says so plainly.
  expect((await runCli(src, 'backup', join(other, 'nope', 'x.tar'))).err).toContain(
    `There is no folder at ${join(other, 'nope')}.`,
  )
  expect((await runCli(src, 'restore', dirname(backup))).err).toContain(
    `${dirname(backup)} is a folder. Give the backup file in it, like ${backup}.`,
  )
})

test('a restore stopped part way can be run again; one by name says why the folder cannot be opened', async () => {
  const src = tmp('wp-cli')
  await runCli(src, 'migrate')
  const backup = join(tmp('wp-cli-out'), 'wingpost.tar')
  await runCli(src, 'backup', backup)
  // Stopped while unpacking into a new volume: what it left is not data, so it runs again.
  const dir = tmp('wp-cli-stopped')
  mkdirSync(join(dir, '.restore', 'media'), { recursive: true })
  mkdirSync(join(dir, 'backups'))
  writeFileSync(join(dir, 'backups', '.open-1.tar'), 'part')
  writeFileSync(join(dir, 'wingpost.lock'), '')
  const again = await runCli(dir, 'restore', backup, '--yes')
  expect([again.code, again.err]).toEqual([0, ''])
  expect(existsSync(join(dir, '.restore'))).toBe(false)
  expect((await runCli(dir, 'migrate')).out).toContain('Database is up to date.')
  // A folder a newer version upgraded: that is said, not "no backup storage is set".
  const db = new Database(join(src, 'wingpost.sqlite'))
  db.exec("INSERT INTO _migrations VALUES ('app:9999_future', 1)")
  db.close()
  const r = await runCli(src, 'restore', 'wingpost-20261127-030000.tar', '--yes')
  expect(r.code).not.toBe(0)
  expect(r.err).toContain('This data folder was upgraded by')
})

test('a file given as the data folder, a bad --host or port 0 says so in plain words', async () => {
  const file = join(tmp('wp-cli'), 'notes.txt')
  writeFileSync(file, 'mine')
  for (const cmd of ['serve', 'access-code', 'migrate']) {
    const r = await runCli(file, cmd)
    expect(r.code).not.toBe(0)
    expect(r.err).not.toMatch(/EEXIST|ENOTDIR/)
    expect(r.err).toMatch(/is a file|There is no Wingpost data folder/)
  }
  const dir = tmp('wp-cli')
  const host = await runCli(dir, 'serve', '--port', String(freePort()), '--host', 'bogus.invalid')
  expect(host.err).toContain('Cannot listen on bogus.invalid')
  const zero = await runCli(dir, 'serve', '--port', '0')
  expect(zero.err).toContain('Use a port number from 1 to 65535.')
})

test('migrate refuses while the server runs on the same folder', async () => {
  const s = await startServer()
  const r = await runCli(s.dataDir, 'migrate')
  expect(r.code).not.toBe(0)
  expect(r.err).toContain('Wingpost is already running on')
  await s.stop()
  expect((await runCli(s.dataDir, 'migrate')).code).toBe(0)
})

test('a lock file a power cut left damaged does not make the folder look in use', async () => {
  const dir = tmp('wp-lock')
  expect((await runCli(dir, 'migrate')).code).toBe(0)
  // As XFS leaves a file being written: zeros. Nothing runs on the folder.
  writeFileSync(join(dir, 'wingpost.lock'), new Uint8Array(4096))
  const r = await runCli(dir, 'migrate')
  expect([r.code, r.err]).toEqual([0, ''])
  const s = await startServer({ dataDir: dir })
  await s.stop()
})

test('a damaged database, or one this user cannot open, says which file and what to do', async () => {
  const data = tmp('wp-dmg')
  expect((await runCli(data, 'migrate')).code).toBe(0)
  const db = join(data, 'wingpost.sqlite')
  truncateSync(db, Math.floor(statSync(db).size / 2))
  const r = await runCli(data, 'access-code')
  expect(r.code).not.toBe(0)
  expect(r.err).toContain(`The database ${db} is damaged`)
  // Its storage is saved in it, so only a file can be restored: said, by name or with none.
  expect(r.err).toContain('Restore a backup file: wingpost restore <file>.')
  for (const args of [['restore', 'wingpost-20261127-030000.tar'], ['restore']]) {
    const x = await runCli(data, ...args)
    expect(x.code).toBe(1)
    expect(x.err).toContain('Restore a backup file: wingpost restore <file>.')
  }

  // A folder from the host opened up with chmod 777 instead of chown: its database is still not
  // this user's. Root can open anything, so there it runs as the image's user.
  const home = tmp('wp-home')
  const other = join(home, 'data')
  mkdirSync(other)
  expect((await runCli(other, 'migrate')).code).toBe(0)
  chmodSync(other, 0o777)
  let err: string
  if (process.getuid?.() === 0) {
    const bun = join(home, 'bun')
    copyFileSync(process.execPath, bun)
    chmodSync(bun, 0o755)
    chmodSync(home, 0o755)
    const main = join(import.meta.dir, '..', 'src/main.ts')
    const p = Bun.spawnSync(
      [
        'setpriv',
        '--reuid=65532',
        '--regid=65532',
        '--clear-groups',
        bun,
        main,
        'access-code',
        '--data',
        other,
      ],
      { env: { ...process.env, HOME: home }, cwd: '/' },
    )
    err = p.stderr.toString()
  } else {
    chmodSync(join(other, 'wingpost.sqlite'), 0)
    err = (await runCli(other, 'access-code')).err
  }
  expect(err).toContain(`Cannot use ${join(other, 'wingpost.sqlite')}. Give user `)
})

test('a command from a newer version never upgrades the database under a running server', async () => {
  const s = await startServer()
  // The running server is a version behind: its database lacks the newest change.
  const db = serverDb(s)
  db.exec(
    "DROP INDEX posts_saveKey_unique; ALTER TABLE posts DROP COLUMN save_key; DELETE FROM _migrations WHERE id = 'app:0012_post_save_key'",
  )
  db.close()
  const r = await runCli(s.dataDir, 'sessions')
  expect(r.code).not.toBe(0)
  expect(r.err).toContain('Wingpost is already running on')
  const after = serverDb(s)
  const ids = after.query<{ id: string }, []>('SELECT id FROM _migrations').all()
  after.close()
  await s.stop()
  expect(ids.map((x) => x.id)).not.toContain('app:0012_post_save_key')
  // Once it stopped, the same command upgrades it.
  expect((await runCli(s.dataDir, 'sessions')).code).toBe(0)
})

test('a data folder typed as ~/name at the prompt is in the home folder', async () => {
  const home = tmp('wp-home')
  const cwd = tmp('wp-cwd')
  const t = pty(['--port', String(freePort())], { cwd, env: { HOME: home } })
  await t.see('What do you want to do?')
  t.send(KEY.enter) // Start the server
  await t.see('Data folder')
  t.send('~/wingpost-data')
  t.send(KEY.enter)
  await t.see('listening on')
  t.proc.kill()
  await t.proc.exited
  expect(existsSync(join(cwd, '~'))).toBe(false)
  expect(existsSync(join(home, 'wingpost-data', 'wingpost.sqlite'))).toBe(true)
})

test('a data folder it cannot write to says so, and how to fix it', async () => {
  // /sys refuses new folders, even to root.
  for (const cmd of ['serve', 'migrate']) {
    const r = await runCli('/sys/wingpost-data', cmd)
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('Cannot use the data folder /sys/wingpost-data. Give user ')
  }
})

test('serve in a terminal on a new, empty data folder starts at once (docker run -it)', async () => {
  // As in the image: working directory /, an empty /data volume.
  const root = tmp('wp-root')
  mkdirSync(join(root, 'data'))
  const port = freePort()
  const t = pty(['serve', '--port', String(port)], { cwd: root })
  try {
    await t.see('listening on')
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200)
    expect(t.text).not.toContain('Data folder ./data')
  } finally {
    t.proc.kill()
    await t.proc.exited
  }
})

test('a backup over an older one keeps the older one until the new one is whole', async () => {
  const dir = tmp('wp-keep')
  expect((await runCli(dir, 'access-code')).code).toBe(0)
  const file = join(tmp('wp-dest'), 'wingpost.tar')
  expect((await runCli(dir, 'backup', file)).code).toBe(0)
  const good = readFileSync(file)
  // A large library, so the next backup takes a while (sparse: it takes no space here).
  mkdirSync(join(dir, 'media'), { recursive: true })
  writeFileSync(join(dir, 'media', 'big.bin'), '')
  truncateSync(join(dir, 'media', 'big.bin'), 4 * 1024 ** 3)
  // Stopped halfway (Ctrl-C, a reboot, a full disk), as soon as it starts writing.
  const p = Bun.spawn([...BIN, 'backup', file, '--yes', '--data', dir], {
    stdout: 'ignore',
    stderr: 'ignore',
  })
  const end = Date.now() + 20_000
  while (Date.now() < end && !existsSync(`${file}.part`) && statSync(file).size === good.length)
    await Bun.sleep(1)
  p.kill(9)
  await p.exited
  expect(readFileSync(file).equals(good)).toBe(true)
})

test('an encrypted backup cut short says so, and changes nothing', async () => {
  const src = tmp('wp-src')
  expect((await runCli(src, 'access-code')).code).toBe(0)
  const plain = join(tmp('wp-plain'), 'b.tar')
  expect((await runCli(src, 'backup', plain)).code).toBe(0)
  const e = new Encrypter()
  e.setPassphrase('correct horse battery')
  e.setScryptWorkFactor(12)
  const enc = await e.encrypt(readFileSync(plain))
  const cut = join(tmp('wp-cut'), 'cut.tar.age')
  writeFileSync(cut, enc.subarray(0, Math.floor(enc.length * 0.6)))
  const dir = tmp('wp-dst')
  expect((await runCli(dir, 'access-code')).code).toBe(0)
  const t = pty(['restore', cut, '--data', dir])
  await t.see('password')
  t.send('correct horse battery\r')
  await t.see('The backup is cut short or damaged. Nothing was changed.')
  expect(await t.exit()).toBe(1)
  // The database here was not set aside for the backup's.
  expect(readdirSync(join(dir, 'backups')).filter((f) => f.startsWith('pre-restore-'))).toEqual([])
})

test('the commands the server prints work as pasted, even from a folder with a space in its name', async () => {
  const dir = join(tmp('wp-cli'), "Ann's posts")
  const s = await startServer({ dataDir: dir, noUrl: true })
  try {
    const log = readFileSync(join(dir, 'logs', 'wingpost.log'), 'utf8')
    const quoted = `'${dir.replace("'", `'\\''`)}'`
    expect(log).toContain(`wingpost access-code --data ${quoted} --port ${s.port}\``)
    expect(log).toContain(`wingpost url https://your.domain --data ${quoted} --port ${s.port}\``)
    // Pasted into a shell, the folder is one argument.
    const pasted = Bun.spawnSync(['sh', '-c', `printf '%s\\n' ${quoted}`]).stdout.toString()
    expect(pasted.trim()).toBe(dir)
  } finally {
    await s.stop()
  }
})

test('restore on a new server in Docker (an empty /data volume) asks no data folder, and asks when ./data holds other things', async () => {
  const src = tmp('wp-src')
  expect((await runCli(src, 'access-code')).code).toBe(0)
  const file = join(tmp('wp-in'), 'b.tar')
  expect((await runCli(src, 'backup', file)).code).toBe(0)
  // As in the image: working directory /, an empty /data volume, docker run -it.
  const root = tmp('wp-root')
  mkdirSync(join(root, 'data'))
  const t = pty(['restore', file], { cwd: root })
  expect(await t.exit()).toBe(0)
  expect(t.text).not.toContain('Data folder')
  expect(existsSync(join(root, 'data', 'wingpost.sqlite'))).toBe(true)
  // A ./data with other things in it is not replaced without asking: the folder can be picked.
  const other = tmp('wp-root')
  mkdirSync(join(other, 'data'))
  writeFileSync(join(other, 'data', 'notes.txt'), 'mine')
  const t2 = pty(['restore', file], { cwd: other })
  await t2.see('Data folder')
  t2.send('mine')
  t2.send(KEY.enter)
  expect(await t2.exit()).toBe(0)
  expect(existsSync(join(other, 'mine', 'wingpost.sqlite'))).toBe(true)
})

test('a backup file or folder this user cannot use says so, and how to fix it', async () => {
  const src = tmp('wp-src')
  expect((await runCli(src, 'access-code')).code).toBe(0)
  // /sys refuses new files, even to root (the image's working folder / is like it for its user).
  for (const cmd of ['backup', 'export']) {
    const r = await runCli(src, cmd, '/sys/mine.tar')
    expect(r.code).toBe(1)
    expect(r.err).toContain(
      `Cannot write /sys/mine.tar. Save it in a folder this user can write to, like ${join(src, 'mine.tar')}.`,
    )
  }
  // A backup only its owner may read (as `backup` makes it), copied to where another user restores.
  const inDir = tmp('wp-in')
  chmodSync(inDir, 0o755)
  const file = join(inDir, 'b.tar')
  expect((await runCli(src, 'backup', file)).code).toBe(0)
  const data = tmp('wp-data')
  // Root can open anything, so there it runs as the image's user.
  const root = process.getuid?.() === 0
  let as: string[] = []
  if (root) {
    const home = tmp('wp-home')
    const bun = join(home, 'bun')
    copyFileSync(process.execPath, bun)
    chmodSync(bun, 0o755)
    chmodSync(home, 0o755)
    Bun.spawnSync(['chown', '65532:65532', data])
    const main = join(import.meta.dir, '..', 'src/main.ts')
    as = ['setpriv', '--reuid=65532', '--regid=65532', '--clear-groups', bun, main]
  } else chmodSync(file, 0o000)
  const restore = () => {
    const p = Bun.spawnSync([...(root ? as : BIN), 'restore', file, '--data', data], {
      env: { ...process.env, ...(root && { HOME: dirname(as[4]) }) },
      cwd: root ? '/' : undefined,
      stdin: 'ignore',
    })
    expect(p.exitCode).toBe(1)
    return p.stderr.toString()
  }
  const err = restore()
  expect(err).toContain(`Cannot read ${file}. Give user `)
  if (root)
    expect(err).toContain(
      `(on the host, in the file's folder: sudo chown 65532:65532 ${basename(file)})`,
    )
  // Its folder is closed to others too, as /root is.
  chmodSync(inDir, root ? 0o700 : 0)
  try {
    expect(restore()).toContain(
      `Cannot look in ${inDir}. Copy the file to a folder every user can `,
    )
  } finally {
    chmodSync(inDir, 0o755)
  }
})

test('Ctrl-C during a backup to a file leaves no part of it behind', async () => {
  const dir = tmp('wp-keep')
  expect((await runCli(dir, 'access-code')).code).toBe(0)
  // A big file (sparse, so quick to make) keeps the backup going long enough to stop it.
  mkdirSync(join(dir, 'media'), { recursive: true })
  writeFileSync(join(dir, 'media', 'big.bin'), '')
  truncateSync(join(dir, 'media', 'big.bin'), 4 * 1024 ** 3)
  const file = join(tmp('wp-dest'), 'wingpost.tar')
  const p = Bun.spawn([...BIN, 'backup', file, '--data', dir], {
    stdout: 'ignore',
    stderr: 'ignore',
  })
  const end = Date.now() + 20_000
  while (Date.now() < end && !existsSync(`${file}.part`)) await Bun.sleep(5)
  await Bun.sleep(200)
  p.kill('SIGINT')
  expect(await p.exited).toBe(130)
  expect(existsSync(`${file}.part`)).toBe(false)
  expect(existsSync(file)).toBe(false)
})

describe('the command line with odd input', () => {
  test('a backup or export to a folder that is not there, or with no file name, says so in plain words', async () => {
    const dir = tmp('wp-odd')
    expect((await runCli(dir, 'migrate')).code).toBe(0)
    const missing = `${join(tmp('wp-odd-out'), 'backups')}/`
    for (const cmd of ['backup', 'export']) {
      const r = await runCli(dir, cmd, missing)
      expect(r.code).toBe(1)
      expect(r.err.trim()).toBe(`There is no folder at ${missing}.`)
    }
    // As `wingpost export "$OUT"` with OUT unset: nothing saved, and Activity does not say it was.
    const r = await runCli(dir, 'export', '')
    expect(r.code).toBe(1)
    expect(r.err.trim()).toBe('Give a file name, like wingpost.tar.')
    const db = new Database(join(dir, 'wingpost.sqlite'), { readonly: true })
    try {
      expect(db.query("SELECT 1 FROM audit WHERE action = 'data.export'").all()).toEqual([])
    } finally {
      db.close()
    }
  })

  test('a backup file dropped into a macOS terminal, with its spaces as "\\ ", is found', async () => {
    const old = tmp('wp-odd')
    expect((await runCli(old, 'access-code')).code).toBe(0)
    const folder = join(tmp('wp-odd-file'), 'My Backups')
    mkdirSync(folder)
    const file = join(folder, 'b.tar')
    expect((await runCli(old, 'backup', file)).code).toBe(0)
    const data = join(tmp('wp-odd-new'), 'data')
    const t = pty(['restore', '--data', data])
    await t.see('Backup file')
    // Terminal and iTerm2 put a backslash before each space, and a space after.
    t.send(`${file.replaceAll(' ', '\\ ')} `)
    t.send(KEY.enter)
    expect(await t.exit()).toBe(0)
    expect(existsSync(join(data, 'wingpost.sqlite'))).toBe(true)
  })

  test('help for a command that does not exist says so', async () => {
    const r = await runCli(tmp('wp-odd'), 'help', 'bogus')
    expect(r.code).toBe(2)
    expect(r.err).toContain("error: unknown command 'bogus'")
    const ok = await runCli(tmp('wp-odd'), 'help', 'backup')
    expect(ok.code).toBe(0)
    expect(ok.out).toContain('Usage: wingpost backup')
  })

  test('CI=false in a terminal still asks', async () => {
    const dir = tmp('wp-odd')
    expect((await runCli(dir, 'migrate')).code).toBe(0)
    // pty() leaves CI out, so the terminal is started here.
    let screen = ''
    const proc = Bun.spawn([...BIN, 'access-code', '--data', dir], {
      env: { ...process.env, CI: 'false' },
      terminal: { cols: 100, rows: 30, data: (_t, d) => (screen += new TextDecoder().decode(d)) },
    })
    const end = Date.now() + 15_000
    while (!/What can this session do|One-time code/.test(screen) && Date.now() < end)
      await Bun.sleep(30)
    proc.kill()
    await proc.exited
    expect(screen).toContain('What can this session do')
  })
})

describe('the command line in less usual places', () => {
  test('Back up now from the menu with no storage asks where to save the backup', async () => {
    const cwd = tmp('wp-menu')
    expect((await runCli(join(cwd, 'data'), 'migrate')).code).toBe(0)
    const t = pty([], { cwd })
    await t.see('What do you want to do?')
    t.send(KEY.down) // Make a sign-in code
    t.send(KEY.down) // List signed-in sessions
    t.send(KEY.down) // Back up now
    t.send(KEY.enter)
    await t.see('No backup storage set. Save the backup as')
    t.send(KEY.enter)
    expect(await t.exit()).toBe(0)
    expect(existsSync(join(cwd, 'data', 'wingpost.tar'))).toBe(true)
  })

  test('a data folder from a newer version is told to roll back that folder', async () => {
    const dir = tmp('wp-newer')
    expect((await runCli(dir, 'migrate')).code).toBe(0)
    expect((await runCli(dir, 'sessions')).out).toStartWith('No sessions yet.')
    const db = new Database(join(dir, 'wingpost.sqlite'))
    db.exec("INSERT INTO _migrations VALUES ('app:9999_future', 1)")
    db.close()
    const r = await runCli(dir, 'sessions')
    expect(r.code).toBe(1)
    expect(r.err).toContain(`run: wingpost rollback --data ${dir}.`)
  })

  test('health asks the server on the address given with --host', async () => {
    const dir = tmp('wp-host')
    const port = freePort()
    const host = '127.0.0.2'
    const p = Bun.spawn([...BIN, 'serve', '--data', dir, '--port', String(port), '--host', host], {
      stdout: 'ignore',
      stderr: 'ignore',
    })
    try {
      await waitFor(`http://${host}:${port}/healthz`)
      const r = await runCli(dir, 'health', '--port', String(port), '--host', host)
      expect(r.code).toBe(0)
      expect(r.out.trim()).toBe('ok')
    } finally {
      p.kill()
      await p.exited
    }
  })

  test('a restore that failed on a new Docker volume does not make the next one ask for the data folder', async () => {
    const src = tmp('wp-vol-src')
    expect((await runCli(src, 'access-code')).code).toBe(0)
    const file = join(tmp('wp-vol-in'), 'b.tar')
    expect((await runCli(src, 'backup', file)).code).toBe(0)
    // As in the image: working directory /, an empty /data volume, docker run -it.
    const root = tmp('wp-vol-root')
    mkdirSync(join(root, 'data'))
    const wrong = pty(['restore', 'wingpost-typo.tar'], { cwd: root })
    expect(await wrong.exit()).toBe(1)
    const t = pty(['restore', file], { cwd: root })
    expect(await t.exit()).toBe(0)
    expect(t.text).toContain('Restored')
    expect(t.text).not.toContain('Data folder')
  })
})
