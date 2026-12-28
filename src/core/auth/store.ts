import {
  and,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNull,
  lt,
  ne,
  notInArray,
  or,
} from 'drizzle-orm'

import type { DB } from '../db'
import { accessCodes, apiTokens, sessions } from '../schema'
import { isScope, type Scope } from '../scopes'
import { shift } from '../time'
import { newCode, newId, newToken, normalizeCode, sha256 } from './tokens'

const CODE_TTL_MS = 10 * 60 * 1000
/** As long as the session cookie lasts (400 days, the most browsers allow). */
export const SESSION_IDLE_MS = 400 * 86400_000

// Rows as the app sees them: never the token hash.
const { tokenHash: _s, ...sessionCols } = getTableColumns(sessions)
const { tokenHash: _t, ...tokenCols } = getTableColumns(apiTokens)
type SessionRow = Omit<typeof sessions.$inferSelect, 'tokenHash'>
type ApiTokenRow = Omit<typeof apiTokens.$inferSelect, 'tokenHash'>

/**
 * One home or office network: an IPv6 address's /48 (a line or a free tunnel gets a whole /48, so
 * its /64s are not each a network of their own), else the address.
 */
function network(raw: string): string {
  // Some proxies add the port ("203.0.113.9:51234", "[2001:db8::1]:443"): it changes every time.
  const ip = raw.replace(/^\[(.+)\](?::\d+)?$/, '$1').replace(/^([\d.]+):\d+$/, '$1')
  if (!ip.includes(':') || ip.includes('.')) return ip
  // An IPv4 address carried in IPv6 (NAT64 64:ff9b::/96, or ::ffff:c000:201) is that address.
  const v4 = /^(?:64:ff9b:|:):(?:ffff:)?([\da-f]{1,4}):([\da-f]{1,4})$/i.exec(ip)
  if (v4) return `v4 ${v4[1]}:${v4[2]}`.toLowerCase()
  const [head, tail] = ip.split('::')
  const a = head ? head.split(':') : []
  const b = tail ? tail.split(':') : []
  const all = tail === undefined ? a : [...a, ...Array(8 - a.length - b.length).fill('0'), ...b]
  return `${all.slice(0, 3).join(':').toLowerCase()}::/48`
}

/** Access codes, browser sessions and API (MCP) tokens for one instance. */
export class AuthStore {
  private failures: { at: number; client: string }[] = []
  /** When wrong codes last ended every unused code: only later ones count toward the next time. */
  private wipedAt = 0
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
    this.failures = this.failures.filter((x) => t - x.at < 600_000)
    const minute = this.failures.filter((x) => t - x.at < 60_000)
    const mine = minute.filter((x) => x.client === network(client)).length
    return mine >= (minute.length >= 100 ? 1 : 10)
  }
  /**
   * A wrong code. 200 in 10 minutes is someone guessing from more networks than any limit per
   * network can stop: every unused code ends, so no guess can win, and true is returned. A new
   * code works as before.
   */
  private fail(client: string): boolean {
    const t = this.now().getTime()
    this.failures.push({ at: t, client: network(client) })
    // Each network's count stays: ending the codes must not give it its tries back.
    if (this.failures.filter((x) => t - x.at < 600_000 && x.at > this.wipedAt).length < 200)
      return false
    this.wipedAt = t
    this.revokeCodes()
    return true
  }
  /** Set when wrong codes ended every unused code, until read. */
  guessed = false

  createCode(scope: Scope, name?: string): { code: string; createdAt: Date; expiresAt: Date } {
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
    return { code, createdAt: t, expiresAt }
  }

  /** What became of a code: null while someone can still sign in with it. */
  codeOver(code: string): 'used' | 'ended' | null {
    const row = this.db
      .select()
      .from(accessCodes)
      .where(eq(accessCodes.codeHash, sha256(normalizeCode(code))))
      .get()
    if (row?.usedAt) return 'used'
    return row && row.expiresAt > this.now() ? null : 'ended'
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
        if (this.fail(client)) this.guessed = true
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
    // Not used for longer than its cookie lasts: signed out here too.
    if (t.getTime() - s.lastSeenAt.getTime() > SESSION_IDLE_MS) {
      this.db.delete(sessions).where(eq(sessions.id, s.id)).run()
      return null
    }
    if (t.getTime() - s.lastSeenAt.getTime() > 60_000)
      this.db.update(sessions).set({ lastSeenAt: t }).where(eq(sessions.id, s.id)).run()
    return s
  }

  /** The sign-in or token is still there (not revoked while a long request ran). */
  active(actor: { kind: 'session' | 'token'; id: string }): boolean {
    const table = actor.kind === 'session' ? sessions : apiTokens
    return !!this.db.select({ id: table.id }).from(table).where(eq(table.id, actor.id)).get()
  }

  listSessions(): SessionRow[] {
    return this.db.select(sessionCols).from(sessions).orderBy(desc(sessions.lastSeenAt)).all()
  }

  // Signing out deletes the session: nothing reads it after that. Your own sign-out keeps the MCP
  // tokens it made, for your agents.
  revokeSession(id: string) {
    this.db.delete(sessions).where(eq(sessions.id, id)).run()
  }
  /** The same browser signed in again: the MCP tokens it made go with its new session. */
  moveTokens(from: string, to: string) {
    this.db.update(apiTokens).set({ sessionId: to }).where(eq(apiTokens.sessionId, from)).run()
  }
  /**
   * Signs out every session, or every one but `keepId`, or just `id`, and ends the MCP tokens
   * they made: a lost phone's agents go with it, and so does every unused sign-in code, as it may
   * have made one. Returns how many sessions and tokens ended.
   */
  revokeSessions(opts: { keepId?: string; id?: string } = {}): {
    sessions: number
    tokens: number
  } {
    return this.db.transaction((tx) => {
      const ids = tx
        .select({ id: sessions.id })
        .from(sessions)
        .where(
          and(
            opts.keepId ? ne(sessions.id, opts.keepId) : undefined,
            opts.id ? eq(sessions.id, opts.id) : undefined,
          ),
        )
        .all()
        .map((s) => s.id)
      if (!ids.length && opts.id) return { sessions: 0, tokens: 0 }
      tx.delete(accessCodes).where(isNull(accessCodes.usedAt)).run()
      tx.delete(sessions).where(inArray(sessions.id, ids)).run()
      const tokens = tx
        .delete(apiTokens)
        .where(
          opts.id
            ? eq(apiTokens.sessionId, opts.id)
            : // Every device signed out, so every token a device made, including those of devices
              // that signed themselves out: a stolen phone could make one, sign out and keep it
              // otherwise.
              notInArray(apiTokens.sessionId, tx.select({ id: sessions.id }).from(sessions)),
        )
        .returning({ id: apiTokens.id })
        .all().length
      return { sessions: ids.length, tokens }
    })
  }

  createApiToken(
    name: string,
    scope: Scope,
    sessionId: string,
  ): { token: string; row: ApiTokenRow } | null {
    const token = newToken('wpt_')
    // Its session revoked while this request was on its way: no token that revoking missed.
    if (!this.session(sessionId)) return null
    const row = this.db
      .insert(apiTokens)
      .values({
        id: newId(),
        tokenHash: sha256(token),
        name,
        scope,
        sessionId,
        createdAt: this.now(),
      })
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
    return r ?? null
  }

  /** Marks a token used once a request with it was let in. Like sessions: at most once a minute. */
  touchApiToken(id: string) {
    const t = this.now()
    this.db
      .update(apiTokens)
      .set({ lastUsedAt: t })
      .where(
        and(
          eq(apiTokens.id, id),
          or(
            isNull(apiTokens.lastUsedAt),
            lt(apiTokens.lastUsedAt, new Date(t.getTime() - 60_000)),
          ),
        ),
      )
      .run()
  }

  listApiTokens(): ApiTokenRow[] {
    return this.db.select(tokenCols).from(apiTokens).orderBy(desc(apiTokens.createdAt)).all()
  }

  revokeApiToken(id: string) {
    this.db.delete(apiTokens).where(eq(apiTokens.id, id)).run()
  }

  /** Ends every sign-in code not used yet. */
  private revokeCodes() {
    this.db.delete(accessCodes).where(isNull(accessCodes.usedAt)).run()
  }
}
const OS: [RegExp, string][] = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android'],
  [/CrOS/, 'ChromeOS'],
  [/Mac OS X/, 'Mac'],
  [/Windows/, 'Windows'],
  [/Linux/, 'Linux'],
]
const BROWSER: [RegExp, string][] = [
  // On an iPhone every browser is Safari underneath, with its own name added.
  [/Edg\/|EdgiOS\/|EdgA\//, 'Edge'],
  [/SamsungBrowser\//, 'Samsung Internet'],
  [/OPR\/|OPT\//, 'Opera'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
]

function guessDevice(ua?: string): string {
  const pick = (l: [RegExp, string][]) => (ua && l.find(([re]) => re.test(ua))?.[1]) || ''
  return [pick(BROWSER), pick(OS)].filter(Boolean).join(' on ') || 'Unknown device'
}
