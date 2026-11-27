/** An error whose message is meant for the person: procedures turn it into an oRPC error with the same text. */
export class UserError extends Error {
  constructor(
    message: string,
    readonly code: 'BAD_REQUEST' | 'NOT_FOUND' | 'CONFLICT' | 'FORBIDDEN' = 'BAD_REQUEST',
  ) {
    super(message)
  }
}

export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** An http(s) URL with no user name or password in it, or null. */
export function httpUrl(raw: string): URL | null {
  const u = URL.parse(raw.trim())
  if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password)
    return null
  return u
}
