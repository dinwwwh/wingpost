import { isIP } from 'node:net'

import { isPrivateAddress } from '../../core/public-fetch'
import {
  ApiError,
  AuthExpiredError,
  jsonOrThrow,
  type MediaFile,
  peekJson,
  SetupError,
} from './types'

/**
 * The JSON answer of Meta's Graph API (Facebook, Threads), or the error to throw. Its error codes:
 * 190 is a lost sign-in (`expired` says what to do). 4, 17, 32 and 613 are rate limits, sent as
 * 400 or 403 and treated as a 429, so background work rests instead of trying every few minutes.
 * 368 ("temporarily blocked from posting") and 1390008 ("posting too fast") pass with time.
 */
export async function graphJson(res: Response, what: string, expired: string): Promise<any> {
  if (!res.ok) {
    const err = (await peekJson(res))?.error ?? {}
    if (err.code === 190 || (err.type === 'OAuthException' && res.status === 401))
      throw new AuthExpiredError(expired)
    const limited = [4, 17, 32, 613].includes(err.code)
    const blocked = [368, 1390008].includes(err.code) || [368, 1390008].includes(err.error_subcode)
    if (limited || blocked) {
      const e: ApiError = await jsonOrThrow(res, what).catch((x) => x)
      if (limited) e.status = 429
      e.retryable = true
      e.retryAfterMs = Math.max(e.retryAfterMs ?? 0, (limited ? 15 : 10) * 60_000)
      throw e
    }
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
