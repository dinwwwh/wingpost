import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { client, KEY, pty, runCli, type Server, startServer, tmp } from './harness'

const CODE = /\b([A-Z2-9]{3}) ([A-Z2-9]{3})\b/

describe('the command line asks for what it needs in a terminal', () => {
  let s: Server
  beforeAll(async () => {
    s = await startServer()
  })
  afterAll(() => s.stop())
  const env = () => ({ WINGPOST_DATA: s.dataDir, WINGPOST_URL: s.base })

  test('access-code asks for the scope and a name', async () => {
    const t = pty(['access-code'], { env: env() })
    await t.see('What can this session do?')
    t.send(KEY.up) // Full access -> Write
    t.send(KEY.enter)
    await t.see('Name this device')
    t.send('iPad')
    t.send(KEY.enter)
    const w = (await t.see(CODE)).match(CODE)!
    expect(await t.exit()).toBe(0)
    expect((await client(s.base).call('auth.redeem', { code: w[1] + w[2] })).data).toEqual({
      scope: 'write',
      name: 'iPad',
    })

    const t2 = pty(['access-code'], { env: env() })
    await t2.see('What can this session do?')
    t2.send(KEY.up)
    t2.send(KEY.up) // Full access -> Read and draft
    t2.send(KEY.enter)
    await t2.see('Name this device')
    t2.send('iPad')
    t2.send(KEY.enter)
    const out = await t2.see(CODE)
    expect(await t2.exit()).toBe(0)
    const m = out.match(CODE)!
    const r = await client(s.base).call('auth.redeem', { code: m[1] + m[2] })
    expect(r.data).toEqual({ scope: 'draft', name: 'iPad' })
  })

  test('the name can be skipped', async () => {
    const t = pty(['access-code'], { env: env() })
    await t.see('What can this session do?')
    t.send(KEY.up)
    t.send(KEY.up)
    t.send(KEY.up) // Full access -> Read only
    t.send(KEY.enter)
    await t.see('Name this device')
    t.send(KEY.enter)
    const m = (await t.see(CODE)).match(CODE)!
    expect(await t.exit()).toBe(0)
    expect((await client(s.base).call('auth.redeem', { code: m[1] + m[2] })).data).toMatchObject({
      scope: 'read',
    })
  })

  test('flags and --yes skip the questions', async () => {
    const t = pty(['access-code', '--yes'], { env: env() })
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
    const t = pty(['reset-access'], { env: env() })
    await t.see('Sign out every session')
    t.send('n')
    await t.see('Nothing changed.')
    expect(await t.exit()).toBe(0)
    expect((await admin.call('state')).status).toBe(200)
  })
})

test('without a command a menu opens, and a new data folder is asked for', async () => {
  const cwd = tmp('wp-cwd')
  const t = pty([], { cwd, env: { WINGPOST_DATA: undefined, WINGPOST_URL: undefined } })
  await t.see('What do you want to do?')
  t.send(KEY.down)
  t.send(KEY.down) // List signed-in sessions
  t.send(KEY.enter)
  await t.see('Data folder')
  t.send('mine')
  t.send(KEY.enter)
  expect(await t.exit()).toBe(0)
  expect(existsSync(join(cwd, 'mine', 'wingpost.sqlite'))).toBe(true)
})

test('restore lets you pick a backup and confirm', async () => {
  const dataDir = tmp('wp-data')
  expect((await runCli(dataDir, 'access-code')).code).toBe(0)
  expect((await runCli(dataDir, 'backup')).code).toBe(0)
  const t = pty(['restore'], { env: { WINGPOST_DATA: dataDir } })
  await t.see('Which backup?')
  t.send(KEY.enter)
  await t.see('Replace everything')
  t.send('y')
  await t.see('Restored')
  expect(await t.exit()).toBe(0)
})

test('without a terminal nothing is asked', async () => {
  const dataDir = tmp('wp-data')
  const r = await runCli(dataDir, 'access-code')
  expect(r.code).toBe(0)
  expect(r.out).toMatch(CODE)
  expect(r.out).not.toContain('?')
  const restore = await runCli(dataDir, 'restore')
  expect(restore.code).not.toBe(0)
  expect(restore.err).toContain('restore <file.tar>')
})

test('Ctrl-C in a question changes nothing', async () => {
  const dataDir = tmp('wp-data')
  const t = pty(['access-code'], { env: { WINGPOST_DATA: dataDir } })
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
  expect(help.out).toContain('--no-input')
  const scope = await runCli(dataDir, 'access-code', '--scope', 'admin')
  expect(scope.code).not.toBe(0)
  expect(scope.err).toContain('read, draft, write, full')
  const bad = await runCli(dataDir, 'bogus')
  expect(bad.code).toBe(2)
  expect(bad.err).toContain("unknown command 'bogus'")
})
