import type { Instance } from "../instance";
import type { Scope } from "../scopes";

export type Actor = { kind: "session" | "token"; id: string; name: string; scope: Scope };

export const SESSION_COOKIE = "wingpost_session";

/**
 * The only seam between "who and where" and the rest of the app. Swap this to go multi-tenant:
 * a provider maps a request to an Instance (one data folder + base URL) and an Actor.
 */
export interface AuthProvider {
  /** Finds the instance a request belongs to and the path inside it, or null for 404. */
  route(req: Request): { inst: Instance; path: string } | null;
  /** Identifies the caller within that instance. */
  actor(inst: Instance, req: Request): Actor | null;
  /** All instances this process serves (for job workers, migrations, backups). */
  instances(): Iterable<Instance>;
}

export function readCookie(req: Request, name: string): string | undefined {
  const raw = req.headers.get("cookie");
  if (!raw) return;
  for (const part of raw.split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) { try { return decodeURIComponent(part.slice(i + 1)); } catch { return; } }
  }
}

/** Resolves a browser session cookie or an `Authorization: Bearer` API token. */
export function actorFromRequest(inst: Instance, req: Request): Actor | null {
  const bearer = req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (bearer) {
    const t = inst.auth.apiTokenByToken(bearer.trim());
    return t ? { kind: "token", id: t.id, name: t.name, scope: t.scope } : null;
  }
  const cookie = readCookie(req, SESSION_COOKIE);
  if (cookie) {
    const s = inst.auth.sessionByToken(cookie);
    return s ? { kind: "session", id: s.id, name: s.name, scope: s.scope } : null;
  }
  return null;
}

/** One data folder, served at the base URL's path. The v1 default. */
export class SingleUserProvider implements AuthProvider {
  constructor(readonly inst: Instance) {}
  route(req: Request) {
    const p = new URL(req.url).pathname;
    const base = this.inst.basePath;
    if (p === base.slice(0, -1)) return { inst: this.inst, path: "" };
    if (!p.startsWith(base)) return null;
    return { inst: this.inst, path: p.slice(base.length) };
  }
  actor(inst: Instance, req: Request) { return actorFromRequest(inst, req); }
  *instances() { yield this.inst; }
}
