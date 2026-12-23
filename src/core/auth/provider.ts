import type { Instance } from '../instance'
import type { Scope } from '../scopes'
import { SESSION_IDLE_MS } from './store'

export type Actor = { kind: 'session' | 'token'; id: string; name: string; scope: Scope }

const SESSION_COOKIE = 'wingpost_session'

/**
 * Maps a request to an Instance (one data folder + base URL) and an Actor. v1 has one
 * instance; handlers only use what this gives them, so a different provider could serve more.
 */
export interface AuthProvider {
  /** Finds the instance a request belongs to and the path inside it, or null for 404. */
  route(req: Request): { inst: Instance; path: string } | null
  /** Identifies the caller within that instance. */
  actor(inst: Instance, req: Request): Actor | null
  /** Where the app is now for a page outside every instance (its path moved), if anywhere. */
  home?(req: Request): string | null
}

/**
 * The session cookie: an empty value signs out. Kept 400 days, the most browsers allow. Secure
 * when the browser came over https (its Origin), so signing in at a plain-http address on the
 * local network still works once an https public URL is saved.
 */
export const sessionCookie = (baseUrl: URL, req: Request, token: string) =>
  new Bun.Cookie(SESSION_COOKIE, token, {
    path: baseUrl.pathname,
    httpOnly: true,
    sameSite: 'lax',
    secure: (req.headers.get('origin') ?? baseUrl.origin).startsWith('https:'),
    maxAge: token ? SESSION_IDLE_MS / 1000 : 0,
  }).serialize()

export const sessionActor = (s: { id: string; name: string; scope: Scope }): Actor => ({
  kind: 'session',
  id: s.id,
  name: s.name,
  scope: s.scope,
})

/** The session token a browser sent, if any. */
export const sessionToken = (req: Request) =>
  new Bun.CookieMap(req.headers.get('cookie') ?? '').get(SESSION_COOKIE)

/** Resolves a browser session cookie or an `Authorization: Bearer` API token. */
export function actorFromRequest(inst: Instance, req: Request): Actor | null {
  const bearer = req.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]
  if (bearer) {
    const t = inst.auth.apiTokenByToken(bearer.trim())
    return t ? { kind: 'token', id: t.id, name: t.name, scope: t.scope } : null
  }
  const cookie = sessionToken(req)
  const s = cookie ? inst.auth.sessionByToken(cookie) : null
  return s ? sessionActor(s) : null
}

/** One data folder, served at the base URL's path. The v1 default. */
export class SingleUserProvider implements AuthProvider {
  constructor(readonly inst: Instance) {}
  route(req: Request) {
    const p = new URL(req.url).pathname
    const base = this.inst.basePath
    // Read at the host's root, whatever path the app is under (RFC 8414, 9728).
    if (p.startsWith('/.well-known/')) return { inst: this.inst, path: p.slice(1) }
    // "/wp" (no last slash) is outside the app's scope and its service worker: it goes to "/wp/".
    if (!p.startsWith(base)) return null
    return { inst: this.inst, path: p.slice(base.length) }
  }
  actor(inst: Instance, req: Request) {
    return actorFromRequest(inst, req)
  }
  home() {
    return this.inst.basePath
  }
}
