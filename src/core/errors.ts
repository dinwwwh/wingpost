import { shown } from './words'

/** An error whose message is meant for the person: procedures turn it into an oRPC error with the same text. */
export class UserError extends Error {
  constructor(
    message: string,
    readonly code: 'BAD_REQUEST' | 'NOT_FOUND' | 'CONFLICT' | 'FORBIDDEN' = 'BAD_REQUEST',
    /** What the app does about it, if it can. */
    readonly data?: object,
    /** What the platform said, once it is told in plain words. */
    cause?: unknown,
  ) {
    super(message, { cause })
  }
}

/** The request never left: no internet, no such host, or nothing listening there. Safe to send again. */
export class Unreached extends Error {}

export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** An error in JavaScript's or the database's own words, for a developer. (A failed fetch has a code.) */
export function isFault(e: unknown) {
  const code = (e as { code?: unknown } | null)?.code
  return code
    ? typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT')
    : e instanceof TypeError || e instanceof RangeError || e instanceof ReferenceError
}

/** Says plainly that this process cannot read and write `what`, and how to fix it. */
export function noAccess(what: string, cause: unknown) {
  const uid = process.getuid?.()
  const who = uid === undefined ? 'this user' : `user ${uid}`
  // The Docker image runs as 65532: a folder from the host belongs to someone else.
  const host =
    uid === 65532 ? ' (a folder from the host: sudo chown -R 65532:65532 <that folder>)' : ''
  return new Error(`Cannot use ${what}. Give ${who} read and write access to it${host}.`, {
    cause,
  })
}

/** What the person is told about an error that is not theirs to fix, such as a full disk. */
export function serverError(e: unknown): string {
  const { code, path } = (e ?? {}) as { code?: unknown; path?: string }
  if (code === 'ENOSPC' || code === 'SQLITE_FULL')
    return "The server's disk is full, so nothing can be saved. Free some space on it, then try again."
  if (String(code).startsWith('SQLITE_CORRUPT'))
    return 'The database is damaged, most often by a failing disk. Restore the newest good backup in Settings › Backup.'
  // Photos copied into the data folder by root, say.
  if ((code === 'EACCES' || code === 'EPERM') && path) return noAccess(path, e).message
  return 'Something went wrong on the server. Its log says what.'
}

/** An http(s) URL with no user name or password in it, or null. */
export function httpUrl(raw: string): URL | null {
  const u = URL.parse(shown(raw))
  if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password)
    return null
  return u
}
