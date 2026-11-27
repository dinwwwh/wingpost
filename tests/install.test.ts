import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { copyFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

import { BRAND } from '../src/brand'
import { BIN, freePort, tmp } from './harness'
import { startReleases } from './upstream'

const ROOT = join(import.meta.dir, '..')
const win = process.platform === 'win32'
const compiled = !!process.env.WINGPOST_BIN
const NAMES = [
  'wingpost-linux-x64',
  'wingpost-linux-arm64',
  'wingpost-darwin-x64',
  'wingpost-darwin-arm64',
  'wingpost-windows-x64.exe',
]
// With WINGPOST_BIN the release holds that real binary; from source, a stand-in script that prints a version.
const real = compiled ? await Bun.file(BIN[0]!).bytes() : undefined
const VERSION = compiled ? BRAND.version : '9.9.9'
const fake = (v: string) => `#!/bin/sh\n[ "$1" = serve ] && exec sleep 30\necho "Wingpost ${v}"\n`
const sha = (b: string | Uint8Array) => new Bun.CryptoHasher('sha256').update(b).digest('hex')
const release = (
  tag: string,
  body: string | Uint8Array = real ?? fake(tag.slice(1)),
  sumsOf: string | Uint8Array = body,
) =>
  startReleases(tag, {
    ...Object.fromEntries(NAMES.map((n) => [n, body])),
    SHA256SUMS: NAMES.map((n) => `${sha(sumsOf)}  ${n}\n`).join(''),
  })

async function run(cmd: string[], env: Record<string, string> = {}) {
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

const ps = (shell: string) => [shell, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File']
const INSTALLERS = win
  ? [
      {
        name: 'install.ps1 (Windows PowerShell)',
        cmd: [...ps('powershell'), join(ROOT, 'install.ps1')],
      },
      { name: 'install.ps1 (PowerShell 7)', cmd: [...ps('pwsh'), join(ROOT, 'install.ps1')] },
    ]
  : [{ name: 'install.sh', cmd: ['sh', join(ROOT, 'install.sh')] }]
const EXE = win ? 'wingpost.exe' : 'wingpost'
// PowerShell starts slowly, and with WINGPOST_BIN each download is the real ~100 MB binary.
setDefaultTimeout(60_000)

for (const { name, cmd } of INSTALLERS) {
  describe(name, () => {
    const r = release(`v${VERSION}`)
    afterAll(() => r.stop())

    test('installs the latest release and checks its checksum', async () => {
      const dir = tmp('install')
      const { out, err, code } = await run(cmd, { ...r.env, WINGPOST_DIR: dir })
      expect(err).toBe('')
      expect(code).toBe(0)
      expect(out).toContain(`Installed Wingpost ${VERSION} to ${join(dir, EXE)}`)
      expect((await run([join(dir, EXE), 'version'])).out.trim()).toBe(`Wingpost ${VERSION}`)
    })

    test('replaces a copy that is running', async () => {
      const dir = tmp('install')
      expect((await run(cmd, { ...r.env, WINGPOST_DIR: dir })).code).toBe(0)
      const port = String(freePort())
      const server = Bun.spawn([join(dir, EXE), 'serve', '--port', port, '--data', tmp('data')], {
        stdout: 'ignore',
        stderr: 'ignore',
      })
      await Bun.sleep(1000)
      const { out, code } = await run(cmd, { ...r.env, WINGPOST_DIR: dir })
      server.kill()
      await server.exited
      expect(code).toBe(0)
      expect(out).toContain(`Installed Wingpost ${VERSION}`)
    })

    test('reads a private repository through the API with GITHUB_TOKEN', async () => {
      const dir = tmp('install')
      const { out, code } = await run(cmd, {
        ...r.env,
        WINGPOST_DIR: dir,
        WINGPOST_VERSION: `v${VERSION}`,
        GITHUB_TOKEN: r.token,
      })
      expect(code).toBe(0)
      expect(out).toContain(`Installed Wingpost ${VERSION}`)
    })

    test('installs nothing when the checksum does not match', async () => {
      const bad = release(`v${VERSION}`, fake('6.6.6'), fake(VERSION))
      const dir = tmp('install')
      const { out, err, code } = await run(cmd, { ...bad.env, WINGPOST_DIR: dir })
      await bad.stop()
      expect(code).toBe(1)
      expect(out + err).toContain('Checksum does not match. Nothing was installed.')
      expect(existsSync(join(dir, EXE))).toBe(false)
    })
  })
}

describe('wingpost update', () => {
  // Work on a copy, so the binary under test stays as it is.
  const copy = () => {
    const bin = join(tmp('update'), EXE)
    copyFileSync(BIN[0]!, bin)
    return bin
  }

  test.skipIf(compiled)('refuses to run from source', async () => {
    const { err, code } = await run([...BIN, 'update'])
    expect(code).toBe(1)
    expect(err).toContain('From source, run git pull instead.')
  })

  test.if(compiled)('says so when it is up to date', async () => {
    const r = release(`v${BRAND.version}`)
    const { out, code } = await run([copy(), 'update'], r.env)
    await r.stop()
    expect(code).toBe(0)
    expect(out).toContain(`Wingpost ${BRAND.version} is up to date.`)
  })

  test.if(compiled)('keeps the binary when the checksum does not match', async () => {
    const r = release('v99.0.0', fake('6.6.6'), fake('99.0.0'))
    const bin = copy()
    const { err, code } = await run([bin, 'update'], r.env)
    await r.stop()
    expect(code).toBe(1)
    expect(err).toContain('Checksum does not match. Nothing was changed.')
    expect((await run([bin, 'version'])).out.trim()).toBe(`Wingpost ${BRAND.version}`)
  })

  test.if(compiled)('swaps in the newer release, with GITHUB_TOKEN', async () => {
    // Windows can't run the stand-in script, so it gets the real binary under a newer tag.
    const r = release('v99.0.0', win ? real : fake('99.0.0'))
    const bin = copy()
    const { out, code } = await run([bin, 'update'], { ...r.env, GITHUB_TOKEN: r.token })
    await r.stop()
    expect(code).toBe(0)
    expect(out).toContain(`Updated Wingpost ${BRAND.version} to 99.0.0.`)
    expect((await run([bin, 'version'])).out.trim()).toBe(
      `Wingpost ${win ? BRAND.version : '99.0.0'}`,
    )
    expect(existsSync(`${bin}.new`)).toBe(false)
    // A second update finds the running .exe's leftover .old and replaces it.
    if (win) {
      const again = release('v99.0.1', real)
      expect((await run([bin, 'update'], again.env)).code).toBe(0)
      await again.stop()
    }
  })
})
