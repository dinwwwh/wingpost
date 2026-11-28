import { and, desc, eq, getTableColumns, isNull, lt, ne } from 'drizzle-orm'

import type { DB } from '../db'
import { accessCodes, apiTokens, sessions } from '../schema'
import { isScope, type Scope } from '../scopes'
import { shift } from '../time'
import { newCode, newId, newToken, normalizeCode, sha256 } from './tokens'

const CODE_TTL_MS = 10 * 60 * 1000

// Rows as the app sees them: never the token hash.
const { tokenHash: _s, ...sessionCols } = getTableColumns(sessions)
const { tokenHash: _t, ...tokenCols } = getTableColumns(apiTokens)
export type SessionRow = Omit<typeof sessions.$inferSelect, 'tokenHash'>
export type ApiTokenRow = Omit<typeof apiTokens.$inferSelect, 'tokenHash'>

/** Access codes, browser sessions and API (MCP) tokens for one instance. */
export class AuthStore {
  private failures: number[] = []
  constructor(
    private db: DB,
    private now: () => Date = () => new Date(),
  ) {}

  /** At most 10 wrong codes per minute per instance. */
  tooManyAttempts(): boolean {
    const t = this.now().getTime()
    this.failures = this.failures.filter((x) => t - x < 60_000)
    return this.failures.length >= 10
  }
  private fail() {
    this.failures.push(this.now().getTime())
  }

  createCode(scope: Scope, name?: string): { code: string; expiresAt: Date } {
    if (!isScope(scope)) throw new Error(`Unknown scope: ${String(scope)}`)
    const code = newCode()
    const t = this.now()
    const expiresAt = shift(t, CODE_TTL_MS)
    this.db
      .delete(accessCodes)
      .where(lt(accessCodes.expiresAt, shift(t, -86_400_000)))
      .run()
    this.db
      .insert(accessCodes)
      .values({
        codeHash: sha256(code),
        scope,
        name: name ?? null,
        createdAt: t,
        expiresAt,
      })
      .run()
    return { code, expiresAt }
  }

  /** Consumes a code and returns a new session token, or null when the code is wrong, used or expired. */
  redeemCode(input: string, userAgent?: string): { token: string; session: SessionRow } | null {
    const hash = sha256(normalizeCode(input))
    const t = this.now()
    return this.db.transaction((tx) => {
      const row = tx.select().from(accessCodes).where(eq(accessCodes.codeHash, hash)).get()
      if (!row || row.usedAt || row.expiresAt < t) {
        this.fail()
        return null
      }
      tx.update(accessCodes).set({ usedAt: t }).where(eq(accessCodes.codeHash, hash)).run()
      const token = newToken('wps_')
      const session = tx
        .insert(sessions)
        .values({
          id: newId(),
          tokenHash: sha256(token),
          scope: row.scope,
          name: row.name || guessDevice(userAgent),
          userAgent: userAgent ?? null,
          createdAt: t,
          lastSeenAt: t,
        })
        .returning(sessionCols)
        .get()
      return { token, session }
    })
  }

  session(id: string) {
    return this.db.select(sessionCols).from(sessions).where(eq(sessions.id, id)).get()
  }

  sessionByToken(token: string): SessionRow | null {
    const s = this.db
      .select(sessionCols)
      .from(sessions)
      .where(and(eq(sessions.tokenHash, sha256(token)), isNull(sessions.revokedAt)))
      .get()
    if (!s) return null
    const t = this.now()
    if (t.getTime() - s.lastSeenAt.getTime() > 60_000)
      this.db.update(sessions).set({ lastSeenAt: t }).where(eq(sessions.id, s.id)).run()
    return s
  }

  listSessions(): SessionRow[] {
    return this.db
      .select(sessionCols)
      .from(sessions)
      .where(isNull(sessions.revokedAt))
      .orderBy(desc(sessions.lastSeenAt))
      .all()
  }

  revokeSession(id: string) {
    this.db
      .update(sessions)
      .set({ revokedAt: this.now() })
      .where(and(eq(sessions.id, id), isNull(sessions.revokedAt)))
      .run()
  }
  /** Signs out every session, or every one but `keepId`. */
  revokeSessions(keepId?: string) {
    this.db
      .update(sessions)
      .set({ revokedAt: this.now() })
      .where(and(isNull(sessions.revokedAt), keepId ? ne(sessions.id, keepId) : undefined))
      .run()
  }

  createApiToken(name: string, scope: Scope): { token: string; row: ApiTokenRow } {
    const token = newToken('wpt_')
    const row = this.db
      .insert(apiTokens)
      .values({ id: newId(), tokenHash: sha256(token), name, scope, createdAt: this.now() })
      .returning(tokenCols)
      .get()
    return { token, row }
  }

  apiTokenByToken(token: string): ApiTokenRow | null {
    const r = this.db
      .select(tokenCols)
      .from(apiTokens)
      .where(and(eq(apiTokens.tokenHash, sha256(token)), isNull(apiTokens.revokedAt)))
      .get()
    if (!r) return null
    // Like sessions: write "last used" at most once a minute, not on every MCP call.
    const t = this.now()
    if (!r.lastUsedAt || t.getTime() - r.lastUsedAt.getTime() > 60_000)
      this.db.update(apiTokens).set({ lastUsedAt: t }).where(eq(apiTokens.id, r.id)).run()
    return r
  }

  listApiTokens(): ApiTokenRow[] {
    return this.db
      .select(tokenCols)
      .from(apiTokens)
      .where(isNull(apiTokens.revokedAt))
      .orderBy(desc(apiTokens.createdAt))
      .all()
  }

  revokeApiToken(id: string) {
    this.db.update(apiTokens).set({ revokedAt: this.now() }).where(eq(apiTokens.id, id)).run()
  }

  revokeApiTokens() {
    this.db
      .update(apiTokens)
      .set({ revokedAt: this.now() })
      .where(isNull(apiTokens.revokedAt))
      .run()
  }
}
const OS: [RegExp, string][] = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android'],
  [/Mac OS X/, 'Mac'],
  [/Windows/, 'Windows'],
  [/Linux/, 'Linux'],
]
const BROWSER: [RegExp, string][] = [
  [/Edg\//, 'Edge'],
  [/Firefox\//, 'Firefox'],
  [/Chrome\//, 'Chrome'],
  [/Safari\//, 'Safari'],
]

function guessDevice(ua?: string): string {
  const pick = (l: [RegExp, string][]) => (ua && l.find(([re]) => re.test(ua))?.[1]) || ''
  return [pick(BROWSER), pick(OS)].filter(Boolean).join(' on ') || 'Unknown device'
}
