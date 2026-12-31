// Photos and videos in the backup storage: each sent once, kept while a backup needs it, and back
// again after a restore.
import { expect, test } from 'bun:test'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { indexTar, tarStream } from '../src/core/tar'
import {
  ageStoredFiles,
  photo,
  runCli,
  serverDb,
  signIn,
  startServer,
  tmp,
  upload,
  uploadPng,
} from './harness'
import { holdNext, startS3 } from './upstream'

const PASSWORD = 'correct horse battery'

const tarList = (file: string) => indexTar(file).map((e) => e.name)

/** A server with its backup storage set. */
async function setUp(password = '') {
  const s3 = startS3()
  const s = await startServer()
  const c = await signIn(s, 'full', 'Owner')
  const storage = {
    endpoint: s3.endpoint,
    bucket: s3.bucket,
    region: '',
    prefix: '',
    accessKeyId: s3.accessKeyId,
    secretAccessKey: 's3-secret-value',
    password,
  }
  await c.ok('backup.saveStorage', storage)
  /** Names carry the second. */
  const backUp = async () => {
    await Bun.sleep(1100)
    return (await c.ok('backup.now')).name as string
  }
  const stored = () => [...s3.objects.keys()].filter((k) => k.startsWith('media/'))
  return { s3, s, c, storage, backUp, stored }
}

/** Presses Restore, and starts the server again. */
async function restore(t: Awaited<ReturnType<typeof setUp>>, name: string) {
  await t.c.ok('backup.restore', { name })
  await t.s.proc.exited
  const s = await startServer({ dataDir: t.s.dataDir })
  return { s, c: await signIn(s, 'full', 'Again') }
}

test('each photo is sent once, and stays until no kept backup needs it', async () => {
  const { s3, s, c, backUp, stored } = await setUp()
  try {
    await c.ok('backup.saveSchedule', { every: 24, keep: 2 })
    const one = await uploadPng(c, 'one.png')
    await backUp()
    expect(stored()).toEqual([one.path])
    const two = await uploadPng(c, 'two.png')
    const before = s3.state.writes
    const second = await backUp()
    // The new photo and the backup itself.
    expect(s3.state.writes - before).toBe(2)
    await c.ok('media.remove', { id: one.id })
    await backUp()
    // The backup before still has it.
    expect(stored().toSorted((a, b) => a.localeCompare(b))).toEqual(
      [one.path, two.path].toSorted((a, b) => a.localeCompare(b)),
    )
    // A day after no backup needs it, it goes. One the storage does not delete at first goes with a
    // later backup.
    ageStoredFiles(s)
    s3.state.failDeletes = 9
    await backUp()
    s3.state.failDeletes = 0
    await backUp()
    expect(stored()).toEqual([two.path])
    expect(s3.objects.has(second)).toBe(false)
    // One lost in the storage (a rule that deletes old files) is sent again.
    s3.objects.delete(two.path)
    await backUp()
    expect(stored()).toEqual([two.path])
  } finally {
    await s.stop()
    void s3.stop()
  }
})

test('a photo sent for a backup that then failed goes too, once it is deleted here', async () => {
  const { s3, s, c, backUp, stored } = await setUp()
  try {
    const all = [await uploadPng(c, 'one.png'), await uploadPng(c, 'two.png')]
    // One photo is up, the other is refused.
    const { came, go } = holdNext(s3, 'PUT', /^media/)
    const failed = c.err('backup.now')
    await came
    go()
    const second = holdNext(s3, 'PUT', /^media/)
    await second.came
    s3.state.deny = 'write'
    second.go()
    expect(await failed).toContain('Access denied')
    s3.state.deny = null
    expect(stored()).toHaveLength(1)
    for (const { id } of all) await c.ok('media.remove', { id })
    ageStoredFiles(s)
    await backUp()
    expect(stored()).toEqual([])
  } finally {
    await s.stop()
    void s3.stop()
  }
})

test('a backup someone else made up puts no file outside media', async () => {
  const t = await setUp()
  const { s3, s, backUp } = t
  let started = s
  try {
    const name = await backUp()
    s3.objects.set('media/planted', new Uint8Array([1]))
    const as = 'media/planted'
    const files = ['../../planted', '../logs/planted', '/planted', 'ok/planted'].map((file) => ({
      file,
      as,
    }))
    const db = new Uint8Array(readFileSync(join(s.dataDir, 'wingpost.sqlite')))
    const made = tarStream([
      { name: 'wingpost.sqlite', data: db },
      { name: 'files.json', data: new TextEncoder().encode(JSON.stringify({ files })) },
    ])
    s3.objects.set(name, new Uint8Array(await new Response(made).arrayBuffer()))
    started = (await restore(t, name)).s
    const all = [...new Bun.Glob('**/planted').scanSync({ cwd: s.dataDir, dot: true })]
    expect(all).toEqual(['media/ok/planted'])
    expect(existsSync(join(s.dataDir, '..', 'planted'))).toBe(false)
  } finally {
    await started.stop()
    void s3.stop()
  }
})

test('a photo deleted since the backup is back after Restore, and the others stay', async () => {
  const t = await setUp(PASSWORD)
  let { s } = t
  try {
    const gone = await upload(t.c, photo(60, 40), 'gone.png')
    const kept = await upload(t.c, photo(50, 50), 'kept.png')
    const bytes = async (c: typeof t.c, m: any) =>
      Buffer.from(await (await c.fetch(m.path)).arrayBuffer())
    const was = [await bytes(t.c, gone), await bytes(t.c, kept)]
    const name = await t.backUp()
    // With a password, nobody who reads the storage sees them.
    for (const [k, v] of t.s3.objects) {
      expect(k).toEndWith('.age')
      expect(Buffer.from(v).toString('latin1')).not.toContain('\x89PNG\r\n\x1a\n')
    }
    await t.c.ok('media.remove', { id: gone.id })
    // A line cut while it gets them back: nothing changes, and it says why.
    t.s3.state.deny = 'read'
    expect(await t.c.err('backup.restore', { name })).toContain('Check that its key may read')
    t.s3.state.deny = null
    expect((await t.c.ok('media.list')).items).toHaveLength(1)
    const after = await restore(t, name)
    s = after.s
    expect([await bytes(after.c, gone), await bytes(after.c, kept)]).toEqual(was)
    expect((await after.c.ok('media.list')).items).toHaveLength(2)
    // Backups go on without sending them again.
    const writes = t.s3.state.writes
    await Bun.sleep(1100)
    await after.c.ok('backup.now')
    expect(t.s3.state.writes - writes).toBe(1)
  } finally {
    await s.stop()
    void t.s3.stop()
  }
})

test('a photo the storage lost does not stop a restore, and Activity says so', async () => {
  const t = await setUp()
  let { s } = t
  try {
    const lost = await uploadPng(t.c, 'lost.png')
    const name = await t.backUp()
    await t.c.ok('media.remove', { id: lost.id })
    t.s3.objects.delete(lost.path)
    const after = await restore(t, name)
    s = after.s
    expect((await after.c.ok<any[]>('audit.list', { action: 'backup.restore' }))[0].summary).toBe(
      `Restored ${name}, asked by Owner. Photos and videos the storage no longer had: 1.`,
    )
  } finally {
    await s.stop()
    void t.s3.stop()
  }
})

test('on a new server, a backup file gets its photos from the storage it names', async () => {
  const { s3, s, c, backUp } = await setUp()
  const m = await uploadPng(c, 'moves.png')
  const name = await backUp()
  await s.stop()
  const file = join(tmp('wp-file'), name)
  await Bun.write(file, s3.objects.get(name)!)
  expect(tarList(file)).not.toContain(m.path)
  const dir = tmp('wp-new-server')
  // The storage cannot be reached: nothing is changed.
  s3.state.refuse = ['AccessDenied', 'Access Denied']
  const no = await runCli(dir, 'restore', file)
  expect(no.code).toBe(1)
  expect(no.err).toContain('Access denied')
  expect(existsSync(join(dir, 'wingpost.sqlite'))).toBe(false)
  expect(existsSync(join(dir, 'media'))).toBe(false)
  s3.state.refuse = null
  const yes = await runCli(dir, 'restore', file)
  expect(yes.err).toBe('')
  expect(yes.out).toContain('Photos and videos to get from the backup storage: 1')
  expect(existsSync(join(dir, '.restore-files'))).toBe(false)
  const s2 = await startServer({ dataDir: dir })
  try {
    expect((await (await signIn(s2)).fetch(m.path)).status).toBe(200)
  } finally {
    await s2.stop()
    void s3.stop()
  }
})

test('with another backup password, photos are sent again with a new key, and the old copies go', async () => {
  const t = await setUp(PASSWORD)
  let { s } = t
  try {
    await t.c.ok('backup.saveSchedule', { every: 24, keep: 2 })
    const m = await uploadPng(t.c, 'secret.png')
    await t.backUp()
    const [first] = t.stored()
    await t.c.ok('backup.saveStorage', { ...t.storage, password: 'another long password' })
    const name = await t.backUp()
    expect(t.stored()).toHaveLength(2)
    ageStoredFiles(s)
    await t.backUp()
    expect(t.stored()).toHaveLength(1)
    expect(t.stored()).not.toContain(first)
    // The key is never shown.
    const shown = JSON.stringify([await t.c.ok('backup.state'), await t.c.ok('audit.list', {})])
    expect(shown).not.toContain('AGE-SECRET-KEY')
    await t.c.ok('media.remove', { id: m.id })
    const after = await restore(t, name)
    s = after.s
    expect((await after.c.fetch(m.path)).status).toBe(200)
  } finally {
    await s.stop()
    void t.s3.stop()
  }
})

test('Download backup is one file with every photo in it, for a server without storage', async () => {
  const { s3, s, c } = await setUp()
  try {
    const m = await uploadPng(c, 'inside.png')
    const file = join(tmp('wp-file'), 'b.tar')
    await Bun.write(file, await (await c.fetch('api/backup')).bytes())
    expect(tarList(file)).toContain(m.path)
    void s3.stop()
    const dir = tmp('wp-new-server')
    expect((await runCli(dir, 'restore', file)).err).toBe('')
    expect(existsSync(join(dir, m.path))).toBe(true)
    rmSync(dir, { recursive: true, force: true })
  } finally {
    await s.stop()
  }
})

test('the storage folder is changed while a backup runs: its photos are where it says', async () => {
  const { s3, s, c, storage } = await setUp()
  const m = await uploadPng(c, 'first.png')
  const { came, go } = holdNext(s3, 'PUT', /^media/)
  const made = c.ok('backup.now')
  await came
  await c.ok('backup.saveStorage', { ...storage, prefix: 'new' })
  go()
  const { name } = await made
  await s.stop()
  expect([...s3.objects.keys()].filter((k) => k.includes('.tar'))).toEqual([`new/${name}`])
  const file = join(tmp('wp-file'), name)
  await Bun.write(file, s3.objects.get(`new/${name}`)!)
  const dir = tmp('wp-new-server')
  expect((await runCli(dir, 'restore', file)).out).not.toContain('Restored without')
  expect(existsSync(join(dir, m.path))).toBe(true)
  void s3.stop()
})

test('a photo deleted while a restore waits for another one comes back too', async () => {
  const t = await setUp()
  let { s } = t
  try {
    const [here, gone] = [await uploadPng(t.c, 'here.png'), await uploadPng(t.c, 'gone.png')]
    const name = await t.backUp()
    await t.c.ok('media.remove', { id: gone.id })
    const { came, go } = holdNext(t.s3, 'GET', /^media/)
    const restoring = t.c.ok('backup.restore', { name })
    await came
    await t.c.ok('media.remove', { id: here.id })
    go()
    await restoring
    await t.s.proc.exited
    s = await startServer({ dataDir: t.s.dataDir })
    const c = await signIn(s, 'full', 'Again')
    for (const m of [here, gone]) expect((await c.fetch(m.path)).status).toBe(200)
  } finally {
    await s.stop()
    void t.s3.stop()
  }
})

test('two backups at once: the photos of the one that ends last are kept', async () => {
  const { s3, s, c, backUp, stored } = await setUp()
  try {
    await c.ok('backup.saveSchedule', { every: 24, keep: 1 })
    const m = await uploadPng(c, 'shared.png')
    await backUp()
    await Bun.sleep(1100)
    ageStoredFiles(s)
    const { came, go } = holdNext(s3, 'PUT', /[.]tar$/)
    const slow = s.cli('backup')
    await came
    await c.ok('media.remove', { id: m.id })
    await backUp()
    go()
    const { code, out } = await slow
    expect(code).toBe(0)
    expect([...s3.objects.keys()]).toContain(out.trim())
    expect(stored()).toEqual([m.path])
  } finally {
    await s.stop()
    void s3.stop()
  }
})

test('once the backup password is removed, a backup does not hold what opens the encrypted photos', async () => {
  const { s3, s, c, backUp, stored } = await setUp(PASSWORD)
  try {
    await uploadPng(c, 'secret.png')
    await backUp()
    const key = serverDb(s).query("SELECT value v FROM secrets WHERE name = 'backup.filesKey'")
    const { v } = key.get() as { v: string }
    await c.ok('backup.removePassword')
    const plain = Buffer.from(s3.objects.get(await backUp())!)
    expect(plain.includes('AGE-SECRET-KEY')).toBe(false)
    expect(plain.includes(JSON.parse(v))).toBe(false)
    expect(stored()).toHaveLength(2)
  } finally {
    await s.stop()
    void s3.stop()
  }
})
