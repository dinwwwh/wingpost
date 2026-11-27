import { chmodSync, existsSync, renameSync, rmSync } from 'node:fs'
import { basename } from 'node:path'

import { BRAND, env } from './brand'

const REPO = 'dinwwwh/wingpost'

type Release = {
  tag_name: string
  assets: { name: string; url: string; browser_download_url: string }[]
}

/**
 * `wingpost update`: replaces this binary with the latest release (or WINGPOST_VERSION) after
 * checking its SHA256SUMS entry. GITHUB_TOKEN reads a private repository. WINGPOST_API points at
 * another releases API, for tests.
 */
export async function update() {
  if (existsSync('/.dockerenv')) {
    console.log(`In Docker, update the image instead:
  docker pull ghcr.io/${REPO}:latest
  docker rm -f ${BRAND.bin}
Then run your docker run command again. The data volume stays as it is.`)
    return
  }
  // From source, the running program is bun itself.
  if (/^bun(\.exe)?$/i.test(basename(process.execPath))) {
    throw new Error(`update replaces the installed binary. From source, run git pull instead.`)
  }
  const win = process.platform === 'win32'
  const asset = `${BRAND.bin}-${win ? 'windows' : process.platform}-${process.arch}${win ? '.exe' : ''}`
  const token = process.env.GITHUB_TOKEN
  const auth: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {}
  const api = env('API') ?? `https://api.github.com/repos/${REPO}/releases`
  const tag = env('VERSION')

  const res = await fetch(`${api}/${tag ? `tags/${tag}` : 'latest'}`, {
    headers: { accept: 'application/vnd.github+json', ...auth },
  })
  if (!res.ok) {
    throw new Error(
      res.status === 404
        ? `No release found${token ? '' : '. While the repository is private, set GITHUB_TOKEN'}.`
        : `GitHub answered ${res.status}. Try again later.`,
    )
  }
  const rel = (await res.json()) as Release
  const next = rel.tag_name.replace(/^v/, '')
  if (next === BRAND.version || (!tag && Bun.semver.order(next, BRAND.version) < 0)) {
    console.log(`${BRAND.name} ${BRAND.version} is up to date.`)
    return
  }

  const download = async (name: string) => {
    const a = rel.assets.find((x) => x.name === name)
    if (!a) throw new Error(`Release ${rel.tag_name} has no ${name}.`)
    // With a token, assets come through the API, which redirects to storage that must not get the token.
    let r = token
      ? await fetch(a.url, {
          headers: { accept: 'application/octet-stream', ...auth },
          redirect: 'manual',
        })
      : await fetch(a.browser_download_url)
    const to = r.headers.get('location')
    if (r.status >= 300 && r.status < 400 && to) r = await fetch(new URL(to, a.url))
    if (!r.ok) throw new Error(`Could not download ${name} (${r.status}).`)
    return new Uint8Array(await r.arrayBuffer())
  }

  console.log(`Downloading ${asset} ${rel.tag_name}...`)
  const bin = await download(asset)
  const sums = new TextDecoder().decode(await download('SHA256SUMS'))
  const want = sums
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .find((p) => p[1] === asset)?.[0]
  if (!want || want !== new Bun.CryptoHasher('sha256').update(bin).digest('hex')) {
    throw new Error('Checksum does not match. Nothing was changed.')
  }

  // Write next to the binary, then rename over it: the swap is atomic and a running server keeps going.
  // Windows can't replace a running .exe but can rename it, so it moves aside to .old first.
  const path = process.execPath
  const tmp = `${path}.new`
  const old = `${path}.old`
  try {
    await Bun.write(tmp, bin)
    chmodSync(tmp, 0o755)
    if (win) {
      // The .old from the last update may still be running; then the rename below says so.
      try {
        rmSync(old, { force: true })
      } catch {}
      renameSync(path, old)
    }
    renameSync(tmp, path)
  } catch (e) {
    rmSync(tmp, { force: true })
    if (win && existsSync(old) && !existsSync(path)) renameSync(old, path)
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'EACCES' || code === 'EPERM') {
      throw new Error(
        `Can't write ${path}. Run it again ${win ? 'as administrator' : 'with sudo'}.`,
        {
          cause: e,
        },
      )
    }
    throw e
  }
  console.log(`Updated ${BRAND.name} ${BRAND.version} to ${next}.
Restart the server to use it. It backs up the data folder before upgrading the database.`)
}
