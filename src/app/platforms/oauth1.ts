import { createHmac, randomBytes } from 'node:crypto'

const pct = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())

export type OAuth1Keys = {
  consumerKey: string
  consumerSecret: string
  token: string
  tokenSecret: string
}

/** Builds an OAuth 1.0a HMAC-SHA1 Authorization header. `params` are extra signed params (query or form). */
export function oauth1Header(
  method: string,
  url: string,
  keys: OAuth1Keys,
  params: Record<string, string> = {},
  nonce = randomBytes(16).toString('hex'),
  timestamp = Math.floor(Date.now() / 1000).toString(),
): string {
  const u = new URL(url)
  const oauth: Record<string, string> = {
    oauth_consumer_key: keys.consumerKey,
    oauth_nonce: nonce,
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: timestamp,
    oauth_token: keys.token,
    oauth_version: '1.0',
  }
  const all: [string, string][] = [
    ...Object.entries(oauth),
    ...Object.entries(params),
    ...u.searchParams.entries(),
  ]
  const norm = all
    .map(([k, v]) => [pct(k), pct(v)] as const)
    .toSorted((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
  const base = [method.toUpperCase(), pct(`${u.origin}${u.pathname}`), pct(norm)].join('&')
  const sig = createHmac('sha1', `${pct(keys.consumerSecret)}&${pct(keys.tokenSecret)}`)
    .update(base)
    .digest('base64')
  oauth.oauth_signature = sig
  return (
    'OAuth ' +
    Object.entries(oauth)
      .map(([k, v]) => `${pct(k)}="${pct(v)}"`)
      .join(', ')
  )
}
