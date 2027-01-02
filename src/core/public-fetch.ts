import { isIP } from 'node:net'

import { BRAND } from '../brand'
import { Unreached } from './errors'
import type { Instance } from './instance'

/** True for loopback, private, link-local (cloud metadata), CGNAT, multicast and other non-public addresses. */
export function isPrivateAddress(ip: string): boolean {
  const v4 = ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip
  if (isIP(v4) === 4) {
    const [a, b, c] = v4.split('.').map(Number)
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && c === 0))) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19))
    )
  }
  const x = ip.toLowerCase()
  // NAT64 (64:ff9b::/96, and the local 64:ff9b:1::/48) reaches the IPv4 address in its last 32
  // bits: judge that one.
  const nat = /^64:ff9b:(?:1:[\d:a-f]*)?:(?:([\d.]+)|([\da-f]{1,4}):([\da-f]{1,4}))$/.exec(x)
  if (nat) {
    const n = nat[1] ? 0 : (parseInt(nat[2], 16) << 16) + parseInt(nat[3], 16)
    return isPrivateAddress(
      nat[1] ?? [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'),
    )
  }
  // The rest of public IPv6 is 2000::/3. In it, 6to4 (2002:) and Teredo (2001:0:) also stand for an
  // IPv4 address, and nobody uses them any more.
  return !/^[23][\da-f]{3}:/.test(x) || /^(2002:|2001:0?:)/.test(x)
}

/** A header's words. They are read one byte a letter, but often sent as UTF-8: "Bánh mì.jpg". */
export function headerText(s: string) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(s, 'latin1'))
  } catch {
    return s
  }
}

export class PrivateAddress extends Error {}
/** What is there has not changed since it was read last (`since`). */
export class Unchanged extends Error {}

/**
 * One request to a URL someone gave us, refusing anything that is not a public http(s)
 * address. It connects to the address it checked, so a name that resolves to a public
 * address once and a private one the next time (DNS rebinding) cannot slip past. Redirects
 * are returned, not followed. The server at `home` (an origin) may be on the person's own network.
 */
export async function fetchPublicOnce(
  inst: Instance,
  u: URL,
  init: RequestInit = {},
  home?: string,
) {
  if (u.protocol !== 'https:' && u.protocol !== 'http:')
    throw new Error('Only http and https links can be downloaded.')
  const host = u.hostname.replace(/^\[|\]$/g, '')
  const addrs = isIP(host) ? [host] : await inst.lookup(host).catch(() => [])
  if (!addrs.length) throw new Error(`Could not find ${host}.`)
  if (u.origin !== home && addrs.some(isPrivateAddress))
    throw new PrivateAddress(`${host} is a private address, so it cannot be downloaded.`)
  const headers = new Headers(init.headers)
  headers.set('host', u.host)
  // Some sites refuse a program that does not say its own name.
  if (!headers.has('user-agent')) headers.set('user-agent', BRAND.name)
  // In Europe YouTube first asks about cookies, as Google may. This answers: only those it needs.
  if (/(^|\.)(youtube|google)\.com$/.test(host)) headers.set('cookie', 'SOCS=CAI')
  const ask = (addr: string) => {
    const to = new URL(u)
    to.hostname = isIP(addr) === 6 ? `[${addr}]` : addr
    return inst.fetch(to, {
      ...init,
      headers,
      redirect: 'manual',
      // The certificate is still checked against the name, not the address.
      ...(isIP(host) ? {} : { tls: { serverName: host } }),
    })
  }
  // One may be out of reach, say an IPv6 address from a network without IPv6: on to the next.
  for (const addr of addrs.slice(0, -1)) {
    try {
      return await ask(addr)
    } catch (e) {
      if (!(e instanceof Unreached)) throw e
    }
  }
  return ask(addrs.at(-1)!)
}

/** The same, following redirects. A sign-in stays with the server it was meant for. */
export async function followPublic(
  inst: Instance,
  from: URL,
  init: RequestInit = {},
  home?: string,
) {
  let u = from
  const headers = new Headers(init.headers)
  for (let hop = 0; ; hop++) {
    const res = await fetchPublicOnce(inst, u, { ...init, headers }, home)
    const to = res.headers.get('location')
    const follow = (init.method ?? 'GET') === 'GET' && init.redirect !== 'manual'
    if (res.status < 300 || res.status >= 400 || !to || !follow) return { res, u }
    if (hop >= 4) throw new Error('Too many redirects.')
    const next = new URL(headerText(to), u)
    if (next.origin !== u.origin) headers.delete('authorization')
    u = next
  }
}

/**
 * Opens a URL someone gave us (say an agent asking to add an image by link), refusing anything
 * that is not a public http(s) address, at every redirect. The body stops with an error past
 * `maxBytes`, so it can be streamed to disk; with `cut`, it just ends there (a page's head is
 * enough for its link card).
 */
export async function openPublic(inst: Instance, url: string, maxBytes: number, cut = false) {
  return (await openFinal(inst, url, maxBytes, cut)).res
}

/** The body as text, or null past `max` bytes (stops reading there). */
export async function readCapped(req: Request | Response, max: number): Promise<string | null> {
  const parts: Uint8Array[] = []
  let size = 0
  for await (const part of req.body ?? []) {
    size += part.byteLength
    if (size > max) return null
    parts.push(part)
  }
  return Buffer.concat(parts).toString()
}

/** What a server answered, unless that is far too long. */
export async function shortText(res: Response) {
  const text = await readCapped(res, 10_000_000)
  if (text === null) throw new Error('The answer is too long.')
  return text
}

type Opts = {
  withinMs?: number
  /** An origin that may be on the person's own network. */
  home?: string
  /** The version read last: throws `Unchanged` when it is still that one. */
  since?: Version
}
/** What a server tells a file's versions apart by. */
export type Version = { etag?: string; modified?: string }

/** openPublic, with the URL it ended at after redirects. Past `withinMs`, a cut read ends there
 * and any other fails: a page that keeps sending a byte at a time never holds a post. */
async function openFinal(
  inst: Instance,
  url: string,
  maxBytes: number,
  cut: boolean,
  { withinMs = Infinity, home, since }: Opts = {},
) {
  const end = performance.now() + withinMs
  const headers = {
    ...(since?.etag && { 'if-none-match': since.etag }),
    ...(since?.modified && { 'if-modified-since': since.modified }),
  }
  const { res: r, u } = await followPublic(inst, new URL(url), { headers }, home)
  if (since && r.status === 304) throw new Unchanged()
  if (!r.ok)
    throw Object.assign(new Error(`${u.host} answered with an error (${r.status}).`), {
      noPage: r.status === 404 || r.status === 410,
    })
  if (!cut && Number(r.headers.get('content-length') ?? 0) > maxBytes)
    throw new Error('The file is too large.')
  let size = 0
  const capped = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, out) {
      if (performance.now() > end) {
        if (!cut) throw new Error(`${u.host} took too long to send the file.`)
        return out.terminate()
      }
      size += chunk.byteLength
      if (size <= maxBytes) return out.enqueue(chunk)
      if (!cut) throw new Error('The file is too large.')
      out.enqueue(chunk.subarray(0, chunk.byteLength - (size - maxBytes)))
      out.terminate()
    },
  })
  return { res: new Response(r.body?.pipeThrough(capped), { headers: r.headers }), url: u.href }
}

/** A downloaded file, and the URL it came from after redirects. */
export type PublicFile = Blob & { url: string; version: Version; disposition: string }

/** Downloads a small public file (a link preview page, an image for a card) into memory. */
export async function fetchPublic(
  inst: Instance,
  url: string,
  maxBytes: number,
  cut = false,
  opts: Opts = {},
): Promise<PublicFile> {
  const { res, url: at } = await openFinal(inst, url, maxBytes, cut, {
    withinMs: cut ? 10_000 : 30_000,
    ...opts,
  })
  // Set by hand: a Blob read from a stream has no type in Bun.
  const blob = new Blob([await res.arrayBuffer()], { type: res.headers.get('content-type') ?? '' })
  const said = (h: string) => res.headers.get(h) ?? undefined
  return Object.assign(blob, {
    url: at,
    version: { etag: said('etag'), modified: said('last-modified') },
    disposition: said('content-disposition') ?? '',
  })
}

/** Whether a site says it has no such page. Any other answer, or none within 10 seconds, is a no. */
export const noSuchPage = (inst: Instance, url: string) =>
  Promise.race([
    openFinal(inst, url, 0, true).then(
      async ({ res }) => {
        await res.body?.cancel()
        return false
      },
      (e) => e?.noPage === true,
    ),
    Bun.sleep(10_000).then(() => false),
  ])
