// Measures a built binary: size, cold start, idle memory and memory under load. Linux only (reads /proc).
//   bun scripts/footprint.ts dist/wingpost
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const bin = resolve(Bun.argv[2] ?? 'dist/wingpost')
const data = mkdtempSync(join(tmpdir(), 'wingpost-footprint-'))
const port = 18000 + Math.floor(Math.random() * 1000)
const base = `http://127.0.0.1:${port}/`
const mb = (kb: number) => `${(kb / 1024).toFixed(0)} MB`
const rss = (pid: number, field = 'VmRSS') =>
  Number(new RegExp(`${field}:\\s+(\\d+)`).exec(readFileSync(`/proc/${pid}/status`, 'utf8'))![1])

// Cold start: from spawn to the first answer on /, on an empty data folder.
const t0 = performance.now()
const proc = Bun.spawn([bin, 'serve', '--data', data, '--port', String(port), '--url', base], {
  stdout: 'ignore',
  stderr: 'ignore',
})
for (;;) {
  try {
    if ((await fetch(base)).ok) break
  } catch {}
  await Bun.sleep(5)
}
const coldStart = performance.now() - t0

try {
  // Idle: settle for 10 seconds after start.
  await Bun.sleep(10_000)
  const idle = rss(proc.pid)

  // Typical load: sign in once, then 2,000 requests (app shell, assets, calendar and channel
  // lists), 20 at a time.
  const out = Bun.spawnSync([
    bin,
    'access-code',
    '--data',
    data,
    '--scope',
    'read',
  ]).stdout.toString()
  const m = /\b([A-Z2-9]{3}) ([A-Z2-9]{3})\b/.exec(out)!
  const res = await fetch(base + 'api/rpc/auth/redeem', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ json: { code: m[1] + m[2] } }),
  })
  const cookie = res.headers.get('set-cookie')!.split(';')[0]!
  const rpc = (p: string) =>
    fetch(base + 'api/rpc/' + p, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ json: {} }),
    })
  const html = await (await fetch(base)).text()
  const assets = [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].map((x) => x[1]!)
  const calls = [
    () => fetch(base),
    ...assets.map((a) => () => fetch(new URL(a, base))),
    () => rpc('posts/list'),
    () => rpc('channels/list'),
  ]
  let i = 0
  let failed = 0
  await Promise.all(
    Array.from({ length: 20 }, async () => {
      while (i < 2000) {
        const r = await calls[i++ % calls.length]!()
        if (!r.ok) failed++
        await r.arrayBuffer()
      }
    }),
  )
  if (failed) throw new Error(`${failed} requests failed`)
  const peak = rss(proc.pid, 'VmHWM')
  await Bun.sleep(5_000)
  const after = rss(proc.pid)

  console.log(`binary      ${(statSync(bin).size / 1024 / 1024).toFixed(0)} MB`)
  console.log(`cold start  ${coldStart.toFixed(0)} ms`)
  console.log(`idle RSS    ${mb(idle)}`)
  console.log(`peak RSS    ${mb(peak)} (2,000 requests, 20 at a time)`)
  console.log(`after load  ${mb(after)}`)
} finally {
  proc.kill()
  await proc.exited
  rmSync(data, { recursive: true, force: true })
}
