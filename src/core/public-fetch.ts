import { isIP } from 'node:net'

import type { Instance } from './instance'

/** True for loopback, private, link-local (cloud metadata), CGNAT, multicast and other non-public addresses. */
export function isPrivateAddress(ip: string): boolean {
  const v4 = ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip
  if (isIP(v4) === 4) {
    const [a, b] = v4.split('.').map(Number)
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19))
    )
  }
  const x = ip.toLowerCase()
  return (
    x === '::' ||
    x === '::1' ||
    /^f[cd]/.test(x) ||
    /^fe[89ab]/.test(x) ||
    x.startsWith('ff') ||
    x.startsWith('::ffff:')
  )
}

/**
 * Downloads a URL someone gave us (say an agent asking to add an image by link), refusing
 * anything that is not a public http(s) address, at every redirect, and stopping at `maxBytes`.
 */
export async function fetchPublic(
  inst: Instance,
  url: string,
  maxBytes: number,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; type: string | null }> {
  let u = new URL(url)
  for (let hop = 0; ; hop++) {
    if (u.protocol !== 'https:' && u.protocol !== 'http:')
      throw new Error('Only http and https links can be downloaded.')
    const host = u.hostname.replace(/^\[|\]$/g, '')
    const addrs = isIP(host) ? [host] : await inst.lookup(host).catch(() => [])
    if (!addrs.length) throw new Error(`Could not find ${host}.`)
    if (addrs.some(isPrivateAddress))
      throw new Error(`${host} is a private address, so it cannot be downloaded.`)
    const r = await inst.fetch(u, { redirect: 'manual' })
    const to = r.headers.get('location')
    if (r.status >= 300 && r.status < 400 && to) {
      if (hop >= 4) throw new Error('Too many redirects.')
      u = new URL(to, u)
      continue
    }
    if (!r.ok) throw new Error(`Could not download ${url} (${r.status}).`)
    if (Number(r.headers.get('content-length') ?? 0) > maxBytes)
      throw new Error('The file is too large.')
    const parts: Uint8Array[] = []
    let size = 0
    if (r.body) {
      const reader = r.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new Error('The file is too large.')
        }
        parts.push(value)
      }
    }
    return {
      bytes: Buffer.concat(parts) as unknown as Uint8Array<ArrayBuffer>,
      type: r.headers.get('content-type'),
    }
  }
}
