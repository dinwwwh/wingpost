import { desc, eq, getTableColumns, isNull, lt, ne } from 'drizzle-orm'

import type { DB } from '../db'
import { accessCodes, apiTokens, sessions } from '../schema'
import { isScope, type Scope } from '../scopes'
import { shift } from '../time'
import { newCode, newId, newToken, normalizeCode, sha256 } from './tokens'

const CODE_TTL_MS = 10 * 60 * 1000

// Rows as the app sees them: never the token hash.
const { tokenHash: _s, ...sessionCols } = getTableColumns(sessions)
const { tokenHash: _t, ...tokenCols } = getTableColumns(apiTokens)
type SessionRow = Omit<typeof sessions.$inferSelect, 'tokenHash'>
type ApiTokenRow = Omit<typeof apiTokens.$inferSelect, 'tokenHash'>

/** One home or office network: an IPv6 address's /64 (one line gets a whole /64), else the address. */
function network(ip: string): string {
  if (!ip.includes(':') || ip.includes('.')) return ip
  const [head, tail] = ip.split('::')
  const a = head ? head.split(':') : []
  const b = tail ? tail.split(':') : []
  const all = tail === undefined ? a : [...a, ...Array(8 - a.length - b.length).fill('0'), ...b]
  return `${all.slice(0, 4).join(':').toLowerCase()}::/64`
}

/** Access codes, browser sessions and API (MCP) tokens for one instance. */
export class AuthStore {
  private failures: { at: number; client: string }[] = []
  constructor(
    private db: DB,
    private now: () => Date = () => new Date(),
  ) {}

  /**
   * At most 10 wrong codes a minute from one network, so a stranger guessing cannot lock you out.
   * Over 100 a minute from all of them, someone is guessing from many: each network then gets one
   * try a minute, and you still sign in with the right code from yours.
   */
  tooManyAttempts(client: string): boolean {
    const t = this.now().getTime()
    this.failures = this.failures.filter((x) => t - x.at < 60_000)
    const mine = this.failures.filter((x) => x.client === network(client)).length
    return mine >= (this.failures.length >= 100 ? 1 : 10)
  }
  private fail(client: string) {
    this.failures.push({ at: this.now().getTime(), client: network(client) })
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
  redeemCode(
    input: string,
    client: string,
    userAgent?: string,
  ): { token: string; session: SessionRow } | null {
    const hash = sha256(normalizeCode(input))
    const t = this.now()
    return this.db.transaction((tx) => {
      const row = tx.select().from(accessCodes).where(eq(accessCodes.codeHash, hash)).get()
      if (!row || row.usedAt || row.expiresAt < t) {
        this.fail(client)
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
      .where(eq(sessions.tokenHash, sha256(token)))
      .get()
    if (!s) return null
    const t = this.now()
    if (t.getTime() - s.lastSeenAt.getTime() > 60_000)
      this.db.update(sessions).set({ lastSeenAt: t }).where(eq(sessions.id, s.id)).run()
    return s
  }

  listSessions(): SessionRow[] {
    return this.db.select(sessionCols).from(sessions).orderBy(desc(sessions.lastSeenAt)).all()
  }

  // Signing out deletes the session: nothing reads it after that.
  revokeSession(id: string) {
    this.db.delete(sessions).where(eq(sessions.id, id)).run()
  }
  /** Signs out every session, or every one but `keepId`. */
  revokeSessions(keepId?: string) {
    this.db
      .delete(sessions)
      .where(keepId ? ne(sessions.id, keepId) : undefined)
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
      .where(eq(apiTokens.tokenHash, sha256(token)))
      .get()
    if (!r) return null
    // Like sessions: write "last used" at most once a minute, not on every MCP call.
    const t = this.now()
    if (!r.lastUsedAt || t.getTime() - r.lastUsedAt.getTime() > 60_000)
      this.db.update(apiTokens).set({ lastUsedAt: t }).where(eq(apiTokens.id, r.id)).run()
    return r
  }

  listApiTokens(): ApiTokenRow[] {
    return this.db.select(tokenCols).from(apiTokens).orderBy(desc(apiTokens.createdAt)).all()
  }

  revokeApiToken(id: string) {
    this.db.delete(apiTokens).where(eq(apiTokens.id, id)).run()
  }

  revokeApiTokens() {
    this.db.delete(apiTokens).run()
  }

  /** Ends every sign-in code not used yet. */
  revokeCodes() {
    this.db.delete(accessCodes).where(isNull(accessCodes.usedAt)).run()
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
