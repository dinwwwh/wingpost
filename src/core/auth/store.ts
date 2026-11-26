import type { Database } from "bun:sqlite";
import { isScope, type Scope } from "../scopes";
import { newCode, newId, newToken, normalizeCode, sha256 } from "./tokens";

export const CODE_TTL_MS = 10 * 60 * 1000;

export type SessionRow = {
  id: string; scope: Scope; name: string; user_agent: string | null;
  created_at: number; last_seen_at: number; revoked_at: number | null;
};
export type ApiTokenRow = {
  id: string; name: string; scope: Scope; created_at: number; last_used_at: number | null; revoked_at: number | null;
};

/** Access codes, browser sessions and API (MCP) tokens for one instance. */
export class AuthStore {
  private failures: number[] = [];
  constructor(private db: Database, private now: () => number = Date.now) {}

  /** At most 10 wrong codes per minute per instance. */
  tooManyAttempts(): boolean {
    const t = this.now();
    this.failures = this.failures.filter((x) => t - x < 60_000);
    return this.failures.length >= 10;
  }
  private fail() { this.failures.push(this.now()); }

  createCode(scope: Scope, name?: string): { code: string; expiresAt: number } {
    if (!isScope(scope)) throw new Error(`Unknown scope: ${scope}`);
    const code = newCode();
    const t = this.now();
    this.db.query("DELETE FROM access_codes WHERE expires_at < ?").run(t - 86_400_000);
    this.db.query("INSERT INTO access_codes (code_hash, scope, name, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run(sha256(code), scope, name ?? null, t, t + CODE_TTL_MS);
    return { code, expiresAt: t + CODE_TTL_MS };
  }

  /** Consumes a code and returns a new session token, or null when the code is wrong, used or expired. */
  redeemCode(input: string, userAgent?: string): { token: string; session: SessionRow } | null {
    const hash = sha256(normalizeCode(input));
    const t = this.now();
    return this.db.transaction(() => {
      const row = this.db.query<{ scope: Scope; name: string | null; expires_at: number; used_at: number | null }, [string]>(
        "SELECT scope, name, expires_at, used_at FROM access_codes WHERE code_hash = ?").get(hash);
      if (!row || row.used_at || row.expires_at < t) { this.fail(); return null; }
      this.db.query("UPDATE access_codes SET used_at = ? WHERE code_hash = ?").run(t, hash);
      const token = newToken("wps_");
      const id = newId();
      const name = row.name || guessDevice(userAgent);
      this.db.query("INSERT INTO sessions (id, token_hash, scope, name, user_agent, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(id, sha256(token), row.scope, name, userAgent ?? null, t, t);
      return { token, session: this.session(id)! };
    })();
  }

  session(id: string) {
    return this.db.query<SessionRow, [string]>("SELECT id, scope, name, user_agent, created_at, last_seen_at, revoked_at FROM sessions WHERE id = ?").get(id);
  }

  sessionByToken(token: string): SessionRow | null {
    const s = this.db.query<SessionRow, [string]>(
      "SELECT id, scope, name, user_agent, created_at, last_seen_at, revoked_at FROM sessions WHERE token_hash = ? AND revoked_at IS NULL").get(sha256(token));
    if (!s) return null;
    const t = this.now();
    if (t - s.last_seen_at > 60_000) this.db.query("UPDATE sessions SET last_seen_at = ? WHERE id = ?").run(t, s.id);
    return s;
  }

  listSessions(): SessionRow[] {
    return this.db.query<SessionRow, []>("SELECT id, scope, name, user_agent, created_at, last_seen_at, revoked_at FROM sessions WHERE revoked_at IS NULL ORDER BY last_seen_at DESC").all();
  }

  revokeSession(id: string) { this.db.query("UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(this.now(), id); }
  revokeOtherSessions(keepId: string) { this.db.query("UPDATE sessions SET revoked_at = ? WHERE id != ? AND revoked_at IS NULL").run(this.now(), keepId); }
  revokeAllSessions() { this.db.query("UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL").run(this.now()); }

  createApiToken(name: string, scope: Scope): { token: string; row: ApiTokenRow } {
    const token = newToken("wpt_");
    const id = newId();
    this.db.query("INSERT INTO api_tokens (id, token_hash, name, scope, created_at) VALUES (?, ?, ?, ?, ?)").run(id, sha256(token), name, scope, this.now());
    return { token, row: this.db.query<ApiTokenRow, [string]>("SELECT id, name, scope, created_at, last_used_at, revoked_at FROM api_tokens WHERE id = ?").get(id)! };
  }

  apiTokenByToken(token: string): ApiTokenRow | null {
    const r = this.db.query<ApiTokenRow, [string]>("SELECT id, name, scope, created_at, last_used_at, revoked_at FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL").get(sha256(token));
    if (r) this.db.query("UPDATE api_tokens SET last_used_at = ? WHERE id = ?").run(this.now(), r.id);
    return r;
  }

  listApiTokens(): ApiTokenRow[] {
    return this.db.query<ApiTokenRow, []>("SELECT id, name, scope, created_at, last_used_at, revoked_at FROM api_tokens WHERE revoked_at IS NULL ORDER BY created_at DESC").all();
  }

  revokeApiToken(id: string) { this.db.query("UPDATE api_tokens SET revoked_at = ? WHERE id = ?").run(this.now(), id); }
}

function guessDevice(ua?: string): string {
  if (!ua) return "Unknown device";
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  const br = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "";
  return [br, os].filter(Boolean).join(" on ") || "Unknown device";
}
