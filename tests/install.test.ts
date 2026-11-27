import { afterAll, describe, expect, test } from 'bun:test'
import { copyFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

import { BRAND } from '../src/brand'
import { BIN, tmp } from './harness'
import { startReleases } from './upstream'

const ROOT = join(import.meta.dir, '..')
const NAMES = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'].map((p) => `wingpost-${p}`)
// A stand-in binary: enough to see which version got installed.
const fake = (v: string) => `#!/bin/sh\necho "Wingpost ${v}"\n`
const sha = (s: string) => new Bun.CryptoHasher('sha256').update(s).digest('hex')
const release = (tag: string, body = fake(tag.slice(1)), sumsOf = body) =>
  startReleases(tag, {
    ...Object.fromEntries(NAMES.map((n) => [n, body])),
    SHA256SUMS: NAMES.map((n) => `${sha(sumsOf)}  ${n}\n`).join(''),
  })

async function sh(cmd: string[], env: Record<string, string>) {
  const p = Bun.spawn(cmd, {
    env: { ...process.env, GITHUB_TOKEN: '', ...env },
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

describe('install.sh', () => {
  const r = release('v9.9.9')
  afterAll(() => r.stop())

  test('installs the latest release and checks its checksum', async () => {
    const dir = tmp('install')
    const { out, code } = await sh(['sh', join(ROOT, 'install.sh')], {
      ...r.env,
      WINGPOST_DIR: dir,
    })
    expect(code).toBe(0)
    expect(out).toContain(`Installed Wingpost 9.9.9 to ${dir}/wingpost`)
  })

  test('reads a private repository through the API with GITHUB_TOKEN', async () => {
    const dir = tmp('install')
    const { out, code } = await sh(['sh', join(ROOT, 'install.sh')], {
      ...r.env,
      WINGPOST_DIR: dir,
      WINGPOST_VERSION: 'v9.9.9',
      GITHUB_TOKEN: r.token,
    })
    expect(code).toBe(0)
    expect(out).toContain('Installed Wingpost 9.9.9')
  })

  test('installs nothing when the checksum does not match', async () => {
    const bad = release('v9.9.9', fake('6.6.6'), fake('9.9.9'))
    const dir = tmp('install')
    const { err, code } = await sh(['sh', join(ROOT, 'install.sh')], {
      ...bad.env,
      WINGPOST_DIR: dir,
    })
    await bad.stop()
    expect(code).toBe(1)
    expect(err).toContain('Checksum does not match. Nothing was installed.')
    expect(existsSync(join(dir, 'wingpost'))).toBe(false)
  })
})

describe('wingpost update', () => {
  const compiled = !!process.env.WINGPOST_BIN
  // Work on a copy, so the binary under test stays as it is.
  const copy = () => {
    const bin = join(tmp('update'), 'wingpost')
    if (compiled) copyFileSync(BIN[0]!, bin)
    return bin
  }

  test.skipIf(compiled)('refuses to run from source', async () => {
    const { err, code } = await sh([...BIN, 'update'], {})
    expect(code).toBe(1)
    expect(err).toContain('From source, run git pull instead.')
  })

  test.if(compiled)('says so when it is up to date', async () => {
    const r = release(`v${BRAND.version}`)
    const bin = copy()
    const { out, code } = await sh([bin, 'update'], r.env)
    await r.stop()
    expect(code).toBe(0)
    expect(out).toContain(`Wingpost ${BRAND.version} is up to date.`)
  })

  test.if(compiled)('keeps the binary when the checksum does not match', async () => {
    const r = release('v99.0.0', fake('6.6.6'), fake('99.0.0'))
    const bin = copy()
    const { err, code } = await sh([bin, 'update'], r.env)
    await r.stop()
    expect(code).toBe(1)
    expect(err).toContain('Checksum does not match. Nothing was changed.')
    expect((await sh([bin, 'version'], {})).out.trim()).toBe(`Wingpost ${BRAND.version}`)
  })

  test.if(compiled)('swaps in the newer release, with GITHUB_TOKEN', async () => {
    const r = release('v99.0.0')
    const bin = copy()
    const { out, code } = await sh([bin, 'update'], { ...r.env, GITHUB_TOKEN: r.token })
    await r.stop()
    expect(code).toBe(0)
    expect(out).toContain(`Updated Wingpost ${BRAND.version} to 99.0.0.`)
    expect((await sh([bin, 'version'], {})).out.trim()).toBe('Wingpost 99.0.0')
    expect(existsSync(`${bin}.new`)).toBe(false)
  })
})
