import { isIP } from 'node:net'

import { isPrivateAddress } from '../../core/public-fetch'
import {
  ApiError,
  AuthExpiredError,
  jsonOrThrow,
  type MediaFile,
  peekJson,
  type PlatformCtx,
  pollWait,
  REPLY_PAGES,
  SetupError,
} from './types'

/**
 * The JSON answer of Meta's Graph API (Facebook, Instagram, Threads), or the error to throw. Its
 * error codes:
 * - 190 is a lost sign-in (`expired` says what to do).
 * - 4, 17, 32, 341, 613 and 80000-80099 (per Page or Instagram account) are rate limits, sent as
 *   400 or 403 and treated as a 429, so background work rests instead of trying every few minutes.
 *   Not Instagram's 4/2207051: that publish looks like spam, and sending it again makes it worse.
 * - 368 ("temporarily blocked from posting") and 1390008 ("posting too fast") pass with time.
 * - Instagram's 2207042 is its 24-hour publishing limit: tried again some hours later.
 * - Instagram's "try again" errors (Meta slow to fetch the file, a container not made) are tried
 *   again, except on a call that `creates` what people see (a post, a comment), which may have
 *   gone out all the same.
 */
export async function graphJson(
  res: Response,
  what: string,
  expired: string,
  creates = false,
): Promise<any> {
  if (!res.ok) {
    const err = (await peekJson(res))?.error ?? {}
    const sub = err.error_subcode
    if (err.code === 190 || (err.type === 'OAuthException' && res.status === 401))
      throw new AuthExpiredError(expired)
    const limited =
      sub !== 2207051 &&
      ([4, 17, 32, 341, 613].includes(err.code) || (err.code >= 80000 && err.code < 80100))
    const wait = limited
      ? 15
      : [368, 1390008].includes(err.code) || [368, 1390008].includes(sub)
        ? 10
        : sub === 2207042
          ? 180
          : !creates && [2207001, 2207003, 2207008, 2207032, 2207053].includes(sub)
            ? 10
            : 0
    if (wait) {
      const e: ApiError = await jsonOrThrow(res, what).catch((x) => x)
      if (limited) e.status = 429
      e.retryable = true
      e.retryAfterMs = Math.max(e.retryAfterMs ?? 0, wait * 60_000)
      throw e
    }
    // Meta's "unexpected error" (a 500) on making a post or comment often comes after it went
    // out: no answer, so it is "not sure", not sent again. A gateway error (502-504) never reached
    // Meta's servers, so it is tried again.
    if (creates && res.status === 500)
      throw new Error((await jsonOrThrow(res, what).catch((x) => x)).message)
  }
  return jsonOrThrow(res, what)
}

/** A stats error that stops the whole sync (a setup problem, a rate limit), not just one post. */
export const stopsSync = (e: unknown) =>
  e instanceof SetupError || (e instanceof ApiError && e.status === 429)

/** A name only this machine or network can reach. */
const LOCAL_NAME = /^(localhost|.+\.(local|localhost|internal|lan|home))$/i

/** Whether the internet can reach this address: not a private IP, nor a name only this network knows. */
export function reachable(url: string | URL): boolean {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '')
  return isIP(host) ? !isPrivateAddress(host) : !LOCAL_NAME.test(host) && host.includes('.')
}

/** What to fix when a platform that downloads media (Threads, Instagram) cannot reach this server. */
export const needsPublicUrl = (platform: string) =>
  `${platform} downloads images and video from this server, so it needs a public address. Set the public URL in Settings, General.`

/**
 * The link Meta downloads a file from (Threads, Instagram), so this server must be reachable from
 * the internet. `jpeg`: a JPEG copy of the photo.
 */
export function mediaLink(m: MediaFile, platform: string, jpeg = false): string {
  const url = m.publicUrl(jpeg)
  if (!reachable(url)) throw new ApiError(needsPublicUrl(platform), 400)
  return url
}

/** The long-lived token (60 days, renewed weekly while in use) and who it posts as. */
export type MetaToken = {
  token: string
  userId: string
  username: string
  at: number
  /** What the sign-in asked for, so a feature turned on later asks to connect again. */
  scopes?: string[]
}

const DAY = 24 * 3600_000

/**
 * Sign-in and calls for Threads and Instagram, which work the same way: an OAuth code traded at
 * `tokenUrl`, then for a 60-day token (`exchange`) renewed weekly (`refresh`), Bearer calls to
 * `api`, and media containers that Meta fetches by link and that must be ready before posting.
 */
export function metaApi(o: {
  name: string
  graph: string
  api: string
  authorizeUrl: string
  tokenUrl: string
  exchange: string
  refresh: string
  /** The fields that say how a container is doing (Threads and Instagram name them differently). */
  statusFields: string
  /** How many times to ask: after 1, 2, 4, then every 5 seconds. */
  tries: number
}) {
  const expired = `The ${o.name} sign-in expired. Reconnect ${o.name}.`
  // One renewal a run (a publish, an inbox check), shared by its calls, even those at once: one
  // that failed is not asked again before the next run.
  const renewing = new WeakMap<PlatformCtx, Promise<MetaToken>>()

  function tokenOf(ctx: PlatformCtx): MetaToken {
    const t = ctx.token as MetaToken | undefined
    if (!t?.token) throw new SetupError(`Connect your ${o.name} account first`)
    return t
  }

  /** Renews the token when it is a week old, so it never reaches its 60 days while in use. */
  function fresh(ctx: PlatformCtx): Promise<MetaToken> {
    const t = tokenOf(ctx)
    if (Date.now() - t.at < 7 * DAY) return Promise.resolve(t)
    let p = renewing.get(ctx)
    if (!p) renewing.set(ctx, (p = renew(ctx, t)))
    return p
  }
  async function renew(ctx: PlatformCtx, t: MetaToken): Promise<MetaToken> {
    const q = new URLSearchParams({ grant_type: o.refresh, access_token: t.token })
    const res = await ctx.fetch(`${o.graph}/refresh_access_token?${q}`)
    if (!res.ok) {
      // Past 60 days it can only be signed in again; anything else waits for the next run.
      if ((await peekJson(res))?.error?.code === 190) throw new AuthExpiredError(expired)
      return t
    }
    const token = (await res.json().catch(() => ({})))?.access_token
    // An answer with no token keeps the one that works.
    if (!token) return t
    const next = { ...t, token, at: Date.now() }
    ctx.saveToken(next)
    return next
  }

  /** GET with `params` in the URL, or POST with them as a form. */
  async function api(
    ctx: PlatformCtx,
    path: string,
    params: Record<string, string | undefined> = {},
    method: 'GET' | 'POST' = 'GET',
    what = o.name,
  ): Promise<any> {
    const t = await fresh(ctx)
    const url = new URL(`${o.api}/${path}`)
    const set = Object.entries(params).filter((e): e is [string, string] => e[1] !== undefined)
    if (method === 'GET') for (const [k, v] of set) url.searchParams.set(k, v)
    // The token goes in a header, never in the URL, where proxies and logs would keep it.
    const res = await ctx.fetch(url, {
      method,
      body: method === 'POST' ? new URLSearchParams(set) : undefined,
      headers: { authorization: `Bearer ${t.token}` },
    })
    // Publishing, a comment or a reply shows at once; a container (Instagram, Threads) does not.
    const creates = method === 'POST' && /(_publish|\/comments|\/replies)$/.test(path)
    return graphJson(res, what, expired, creates)
  }

  /** A list that comes newest first, in pages: until one reaches back past `since`. */
  async function newest(
    ctx: PlatformCtx,
    path: string,
    params: Record<string, string>,
    since: Date,
  ): Promise<any[]> {
    const out: any[] = []
    let after: string | undefined
    for (let page = 0; page < REPLY_PAGES; page++) {
      const r = await api(ctx, path, { ...params, after })
      const list: any[] = r.data ?? []
      out.push(...list)
      const next = r.paging?.next && r.paging.cursors?.after
      // The same cursor again would read the same page over and over.
      if (!next || next === after || !list.length || new Date(list.at(-1).timestamp) < since) break
      after = next
    }
    return out
  }

  /**
   * Waits until Meta has fetched and processed a media container (a video takes a while). `file`
   * names it in the error, so the one to replace in a carousel is known.
   */
  async function ready(ctx: PlatformCtx, id: string, file = 'the file') {
    for (let n = 0; n < o.tries; n++) {
      const c = await api(ctx, id, { fields: o.statusFields }, 'GET', `${o.name} upload`)
      const code = c.status_code ?? c.status
      if (code === 'FINISHED' || code === 'PUBLISHED') return
      if (code === 'ERROR' || code === 'EXPIRED')
        throw new ApiError(
          `${o.name} could not use ${file}: ${c.error_message ?? c.status ?? code}`,
          400,
        )
      await pollWait(n)
    }
    throw new Error(`${o.name} is still processing the file. Try again later.`)
  }

  /** Where the person signs in, asking for `ctx.scopes`. */
  async function authorize(ctx: PlatformCtx, redirectUri: string, state: string) {
    if (!ctx.keys.appId) throw new SetupError(`Add the ${o.name} App ID first`)
    const u = new URL(o.authorizeUrl)
    u.searchParams.set('client_id', ctx.keys.appId.trim())
    u.searchParams.set('redirect_uri', redirectUri)
    u.searchParams.set('scope', ctx.scopes.join(','))
    u.searchParams.set('response_type', 'code')
    u.searchParams.set('state', state)
    return { url: u.toString() }
  }

  /** Trades the code from the sign-in for a 60-day token, and keeps it. */
  async function signIn(ctx: PlatformCtx, params: URLSearchParams, redirectUri: string) {
    if (params.get('error'))
      throw new Error(params.get('error_description') ?? params.get('error')!)
    // Instagram adds "#_" to the code.
    const code = params.get('code')?.replace(/#_$/, '')
    if (!code) throw new Error(`${o.name} did not return a code`)
    const secret = ctx.keys.appSecret.trim()
    const short = await jsonOrThrow(
      await ctx.fetch(o.tokenUrl, {
        method: 'POST',
        body: new URLSearchParams({
          client_id: ctx.keys.appId.trim(),
          client_secret: secret,
          grant_type: 'authorization_code',
          redirect_uri: redirectUri,
          code,
        }),
      }),
      `${o.name} sign-in`,
    )
    // Instagram may wrap its answer in `data`.
    const q = new URLSearchParams({
      grant_type: o.exchange,
      client_secret: secret,
      access_token: (short.data?.[0] ?? short).access_token,
    })
    const long = await jsonOrThrow(
      await ctx.fetch(`${o.graph}/access_token?${q}`),
      `${o.name} long-lived token`,
    )
    if (!long.access_token) throw new Error(`${o.name} did not send a sign-in token. Try again.`)
    ctx.saveToken({
      token: long.access_token,
      userId: '',
      username: '',
      at: Date.now(),
      scopes: ctx.scopes,
    })
  }

  return { tokenOf, fresh, api, newest, ready, authorize, signIn }
}
